/**
 * Mova vacuum device implementation with Matter 1.4 RVC clusters.
 *
 * @file mova.ts
 * @license Apache-2.0
 */

import { RoboticVacuumCleaner } from 'matterbridge/devices';
import { MatterbridgeServiceAreaServer } from 'matterbridge/behaviors';

import { RoomProgress, serviceAreas, type AreaReport } from './serviceArea.js';
import type { CommandVerification, MovaPlatform } from './platform.js';
import type { MovaCloudProtocol } from './movaCloud.js';
import type { MovaDevice, DeviceStatus, RoomInfo } from './types.js';
import { MovaState, MovaStatus, MovaCleaningMode } from './types.js';
import { getOperationalStateFromMova, getOperationalErrorFromMova } from './constants.js';
import {
  BatChargeState,
  RvcOperationalStateValue,
  RvcRunModeValue,
  RVC_OPERATIONAL_STATES,
  RVC_RUN_MODES,
  RVC_SUPPORTED_CLEAN_MODES,
  configuredSuctionLevel,
  configuredVacuumAndMopMode,
  defaultRvcCleanMode,
  getRunModeFromMova,
  movaToRvcCleanMode,
  operationalStateName,
  runModeName,
  rvcToMovaCleanMode,
  rvcToMovaFanSpeed,
} from './rvcModes.js';

export interface MovaVacuumDevice {
  did: string;
  name: string;
  model: string;
  device: RoboticVacuumCleaner;
  updateStatus: (status: DeviceStatus) => void;
  updateRooms: (rooms: RoomInfo[]) => void;
}

type MatterCommandData = Record<string, unknown>;

// MOVA can acknowledge Start before its status leaves the dock.
const START_REFRESH_DELAY_MS = 5_000;

function asCommandData(value: unknown): MatterCommandData | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as MatterCommandData) : undefined;
}

function commandField(data: unknown, field: string): unknown {
  const command = asCommandData(data);
  const request = asCommandData(command?.request);
  return request?.[field] ?? command?.[field];
}

function commandCluster(data: unknown): string | undefined {
  const cluster = asCommandData(data)?.cluster;
  return typeof cluster === 'string' ? cluster : undefined;
}

function commandMode(data: unknown): number | undefined {
  const mode = commandField(data, 'newMode');
  return typeof mode === 'number' && Number.isSafeInteger(mode) ? mode : undefined;
}

/**
 * Discover and register Mova vacuum as Matter RVC device.
 *
 * @param platform
 * @param cloud
 * @param device
 * @param rooms
 * @param initialStatus
 */
export async function discoverAndRegisterDevices(
  platform: MovaPlatform,
  cloud: MovaCloudProtocol,
  device: MovaDevice,
  rooms: RoomInfo[],
  initialStatus: DeviceStatus | null,
): Promise<MovaVacuumDevice | null> {
  const { log } = platform;
  const suctionLevel = configuredSuctionLevel(platform.config.suctionLevel);
  const vacuumAndMopMode = configuredVacuumAndMopMode(platform.config.vacuumAndMopMode);
  const initialCleanMode = initialStatus
    ? movaToRvcCleanMode(initialStatus.cleaningMode ?? MovaCleaningMode.SweepingAndMopping, initialStatus.fanSpeed)
    : defaultRvcCleanMode(suctionLevel);

  log.info(`Creating Matter RVC device for ${device.name} (${device.model})`);

  const supportedAreas = serviceAreas(rooms.length ? rooms : [{ id: 1, name: 'Home' }]);
  const roomProgress = new RoomProgress(supportedAreas.map((area) => area.areaId));

  // Determine initial operational state
  const initialOperationalState = initialStatus ? getOperationalStateFromMova(initialStatus.state, initialStatus.status) : RvcOperationalStateValue.Docked;

  // Determine initial run mode from status (must match logic in updateStatus)
  const initialRunMode = initialStatus ? getRunModeFromMova(initialStatus.state, initialStatus.status) : RvcRunModeValue.Idle;

  const rvc = new RoboticVacuumCleaner(device.name, device.did, {
    mode: 'server',
    currentRunMode: initialRunMode,
    supportedRunModes: RVC_RUN_MODES,
    currentCleanMode: initialCleanMode,
    supportedCleanModes: RVC_SUPPORTED_CLEAN_MODES,
    operationalState: initialOperationalState,
    operationalStateList: RVC_OPERATIONAL_STATES,
    supportedAreas,
    selectedAreas: [],
    currentArea: null,
    supportedMaps: [],
    progress: [], // Enable ServiceArea.ProgressReporting.
  });

  // Set additional identifiers
  rvc.uniqueId = device.did;

  // State tracking for updates
  let trackedRunMode = initialRunMode;
  let trackedCleanMode = initialCleanMode;
  let trackedOperationalState = initialOperationalState;
  let trackedError: number | null | undefined = undefined; // undefined = not yet set
  let latestStatus: DeviceStatus | undefined;
  let awaitingDepartureUntil = 0;
  let commandPending = false;

  // Matterbridge validates SelectAreas and commits the selection in its own transaction.
  // Read the accepted value instead of writing to the cluster from the command handler.
  function selection(): number[] {
    return [...rvc.stateOf(MatterbridgeServiceAreaServer).selectedAreas];
  }

  function publishAreas(report: AreaReport | undefined): void {
    if (!report) return;
    log.debug(`ServiceArea for ${device.name}: ${JSON.stringify(report)}`);
    rvc.setStateOf(MatterbridgeServiceAreaServer, report).catch((error) => log.error(`Failed to update ServiceArea: ${error}`));
  }

  async function runOptimisticCloudCommand(
    description: string,
    command: () => Promise<boolean>,
    rollback: () => void,
    onSuccess: () => AreaReport | undefined,
    verification?: CommandVerification,
  ): Promise<void> {
    commandPending = true;
    try {
      const success = await command();
      if (success) {
        publishAreas(onSuccess());
        platform.refreshAfterCommand(device.did, verification);
        return;
      }
      log.warn(`${description} failed; reverting optimistic Matter state`);
    } catch (error) {
      log.error(`${description} failed: ${error}`);
    } finally {
      commandPending = false;
    }

    try {
      rollback();
    } catch (error) {
      log.error(`${description} rollback failed: ${error}`);
    }
  }

  // ============================================================================
  // Command Handlers
  // ============================================================================

  // Identify command (locate vacuum)
  rvc.addCommandHandler('identify', async () => {
    log.info(`Identify command for ${device.name}`);
    if (await cloud.locate(device.did)) platform.refreshAfterCommand(device.did);
  });

  // changeToMode command handler - shared by RvcRunMode and RvcCleanMode clusters
  // Matterbridge passes the cluster name (e.g., "rvcRunMode", "rvcCleanMode") to distinguish
  rvc.addCommandHandler('changeToMode', async (data: unknown) => {
    const newMode = commandMode(data);
    const clusterName = commandCluster(data);

    log.debug(`changeToMode: cluster=${clusterName}, newMode=${newMode}`);

    if (newMode === undefined) {
      log.warn(`changeToMode: newMode is undefined, cannot process command`);
      return;
    }

    // Matterbridge passes cluster name as string: "rvcRunMode" or "rvcCleanMode"
    const isRunMode = clusterName === 'rvcRunMode' || clusterName === undefined;
    const isCleanMode = clusterName === 'rvcCleanMode';

    if (isRunMode) {
      // RvcRunMode: Change running mode (Idle=1, Cleaning=2, Mapping=3)
      log.info(`RvcRunMode.changeToMode for ${device.name}: mode=${newMode}`);

      if (newMode === RvcRunModeValue.Idle) {
        // Idle - Stop cleaning
        awaitingDepartureUntil = 0;
        const previousRunMode = trackedRunMode;
        const previousOperationalState = trackedOperationalState;

        trackedRunMode = RvcRunModeValue.Idle;
        trackedOperationalState = RvcOperationalStateValue.Docked;

        await runOptimisticCloudCommand(
          `Stop cleaning for ${device.name}`,
          () => cloud.stopCleaning(device.did),
          () => {
            trackedRunMode = previousRunMode;
            rvc.setAttribute('RvcRunMode', 'currentMode', trackedRunMode, log);
            trackedOperationalState = previousOperationalState;
            rvc.setAttribute('RvcOperationalState', 'operationalState', trackedOperationalState, log);
          },
          () => roomProgress.finish(true),
        );
      } else if (newMode === RvcRunModeValue.Cleaning) {
        // Cleaning - Start cleaning
        const movaCleanMode = rvcToMovaCleanMode(trackedCleanMode, vacuumAndMopMode) ?? MovaCleaningMode.SweepingAndMopping;
        const movaFanSpeed = rvcToMovaFanSpeed(trackedCleanMode, suctionLevel);
        const beforeStart = latestStatus;
        const targetAreas = selection();
        const cleanWholeHome = !targetAreas.length || targetAreas.length === rvc.stateOf(MatterbridgeServiceAreaServer).supportedAreas.length;
        const previousRunMode = trackedRunMode;
        const previousOperationalState = trackedOperationalState;
        log.info(`Starting ${cleanWholeHome ? 'cleaning' : `rooms ${targetAreas.join(', ')}`} with mode=${trackedCleanMode}, suction=${movaFanSpeed}`);

        trackedRunMode = RvcRunModeValue.Cleaning;
        trackedOperationalState = RvcOperationalStateValue.Running;
        awaitingDepartureUntil = Date.now() + START_REFRESH_DELAY_MS;

        await runOptimisticCloudCommand(
          `Start cleaning for ${device.name}`,
          () => (!cleanWholeHome ? cloud.cleanRooms(device.did, targetAreas, 1, movaCleanMode, movaFanSpeed) : cloud.startCleaning(device.did, movaCleanMode, movaFanSpeed)),
          () => {
            awaitingDepartureUntil = 0;
            trackedRunMode = previousRunMode;
            rvc.setAttribute('RvcRunMode', 'currentMode', trackedRunMode, log);
            trackedOperationalState = previousOperationalState;
            rvc.setAttribute('RvcOperationalState', 'operationalState', trackedOperationalState, log);
          },
          () => {
            const pending = roomProgress.start(targetAreas);
            // MQTT can confirm cleaning before the cloud acknowledges the start command.
            if (latestStatus && latestStatus !== beforeStart) {
              return roomProgress.update(latestStatus, trackedRunMode, trackedOperationalState, trackedError != null, targetAreas) ?? pending;
            }
            awaitingDepartureUntil = Date.now() + START_REFRESH_DELAY_MS;
            rvc.setAttribute('PowerSource', 'batChargeState', BatChargeState.IsNotCharging, log);
            return pending;
          },
          {
            delayMs: START_REFRESH_DELAY_MS,
            confirmed: () =>
              latestStatus !== beforeStart &&
              trackedOperationalState === RvcOperationalStateValue.Running &&
              trackedRunMode === RvcRunModeValue.Cleaning &&
              rvc.getAttribute('RvcOperationalState', 'operationalState') === trackedOperationalState &&
              rvc.getAttribute('RvcRunMode', 'currentMode') === trackedRunMode,
          },
        );
      } else if (newMode === RvcRunModeValue.Mapping) {
        // Mapping - Not directly controllable via MIOT
        // Fast mapping must be initiated from the Mova app
        log.warn(`Mapping mode (${RvcRunModeValue.Mapping}) cannot be started via Matter - use the Mova app to initiate mapping`);
      }
    } else if (isCleanMode) {
      // RvcCleanMode: Change cleaning mode (vacuum/mop selection)
      log.info(`RvcCleanMode.changeToMode for ${device.name}: mode=${newMode}`);

      if (rvcToMovaCleanMode(newMode, vacuumAndMopMode) === undefined) {
        log.warn(`Unsupported clean mode ${newMode}`);
        return;
      }

      // Reject mode changes while actively cleaning - Mova vacuums can't change mode mid-operation
      if (trackedOperationalState === RvcOperationalStateValue.Running) {
        log.warn(`Cannot change clean mode while actively cleaning - pause or stop first`);
        return; // Reject the mode change
      }

      // Update the tracked mode - will be applied when cleaning starts via cleanRooms()
      trackedCleanMode = newMode;
    }
  });

  // RvcOperationalState: Pause command
  rvc.addCommandHandler('pause', async () => {
    log.info(`Pause command for ${device.name}`);
    const success = await cloud.pauseCleaning(device.did);
    if (success) {
      awaitingDepartureUntil = 0;
      // Set run mode to Idle and operational state to Paused
      trackedRunMode = RvcRunModeValue.Idle;
      rvc.setAttribute('RvcRunMode', 'currentMode', trackedRunMode, log);
      // Matterbridge owns the operational-state write during Pause and Resume.
      trackedOperationalState = RvcOperationalStateValue.Paused;
      publishAreas(roomProgress.pause());
      platform.refreshAfterCommand(device.did);
    }
  });

  // RvcOperationalState: Resume command
  rvc.addCommandHandler('resume', async () => {
    log.info(`Resume command for ${device.name}`);
    const success = await cloud.resumeCleaning(device.did);
    if (success) {
      // Set run mode to Cleaning and operational state to Running
      trackedRunMode = RvcRunModeValue.Cleaning;
      rvc.setAttribute('RvcRunMode', 'currentMode', trackedRunMode, log);
      trackedOperationalState = RvcOperationalStateValue.Running;
      platform.refreshAfterCommand(device.did);
    }
  });

  // RvcOperationalState: GoHome command
  // Acts as a stop operation: stops cleaning first, then sends vacuum home
  rvc.addCommandHandler('goHome', async () => {
    log.info(`GoHome command for ${device.name} - stopping cleaning and returning to dock`);
    awaitingDepartureUntil = 0;

    const previousRunMode = trackedRunMode;
    const previousOperationalState = trackedOperationalState;

    trackedRunMode = RvcRunModeValue.Idle;
    trackedOperationalState = RvcOperationalStateValue.SeekingCharger;

    await runOptimisticCloudCommand(
      `Return to dock for ${device.name}`,
      async () => {
        // Stop cleaning first (this halts any active cleaning operation), then send to dock.
        await cloud.stopCleaning(device.did);
        return cloud.goHome(device.did);
      },
      () => {
        trackedRunMode = previousRunMode;
        rvc.setAttribute('RvcRunMode', 'currentMode', trackedRunMode, log);
        trackedOperationalState = previousOperationalState;
        rvc.setAttribute('RvcOperationalState', 'operationalState', trackedOperationalState, log);
      },
      () => roomProgress.finish(true),
    );
  });

  // ============================================================================
  // Status Update Handler
  // ============================================================================

  /**
   *
   * @param status
   */
  function updateStatus(status: DeviceStatus): void {
    const newOperationalState = getOperationalStateFromMova(status.state, status.status);
    const newRunMode = getRunModeFromMova(status.state, status.status);
    const newError = getOperationalErrorFromMova(status.errorCode);
    const charging =
      newOperationalState === RvcOperationalStateValue.Charging || (newOperationalState === RvcOperationalStateValue.Docked && status.status === MovaStatus.ChargingComplete);
    if (charging && newError === null && status.state !== MovaState.Error && Date.now() < awaitingDepartureUntil) {
      log.debug(`Ignoring stale charging report during start for ${device.name}`);
      return;
    }
    awaitingDepartureUntil = 0;
    latestStatus = status;
    const report = roomProgress.update(status, newRunMode, newOperationalState, newError !== null, selection());
    publishAreas(report);
    // The command server also writes these attributes. An optimistic local value
    // alone cannot tell us what controllers actually see after a transaction.
    const patch: Record<string, Record<string, number>> = {};
    const changed = newOperationalState !== trackedOperationalState || newRunMode !== trackedRunMode;
    const outOfSync = newOperationalState !== rvc.getAttribute('RvcOperationalState', 'operationalState') || newRunMode !== rvc.getAttribute('RvcRunMode', 'currentMode');
    if (changed || (!commandPending && outOfSync)) {
      patch.rvcOperationalState = { operationalState: newOperationalState };
      patch.rvcRunMode = { currentMode: newRunMode };
    }
    trackedOperationalState = newOperationalState;
    trackedRunMode = newRunMode;

    // Update error state (Matter requires operationalError to always be set)
    if (newError !== trackedError) {
      trackedError = newError;
      // errorStateId 0 = NoError, always set this attribute
      const errorStateId = trackedError ?? 0;
      rvc.setAttribute('RvcOperationalState', 'operationalError', { errorStateId }, log);
    }

    // Partial MQTT packets can lack a percentage or carry one stale dock field.
    // Never advertise a charging battery while the RVC is running.
    if (status.battery > 0 || newOperationalState === RvcOperationalStateValue.Running || charging) {
      const full = status.battery >= 100 && (charging || newOperationalState === RvcOperationalStateValue.Docked);
      patch.powerSource = { batChargeState: full ? BatChargeState.IsAtFullCharge : charging ? BatChargeState.IsCharging : BatChargeState.IsNotCharging };
      if (status.battery > 0) patch.powerSource.batPercentRemaining = status.battery * 2;
    }

    // Apply the run and battery attributes in a single Matter transaction.
    rvc
      .set(patch)
      .then(() => {
        const operational = rvc.getAttribute('RvcOperationalState', 'operationalState');
        const mode = rvc.getAttribute('RvcRunMode', 'currentMode');
        const charge = rvc.getAttribute('PowerSource', 'batChargeState');
        return log.info(
          `Status for ${device.name}: MOVA state=${status.state}, status=${status.status} -> Matter endpoint operationalState=${operationalStateName(operational)}(${operational}), runMode=${runModeName(mode)}(${mode}), batChargeState=${charge}, currentArea=${rvc.stateOf(MatterbridgeServiceAreaServer).currentArea ?? 'null'}`,
        );
      })
      .catch((error) => log.error(`Failed to update RVC state for ${device.name}: ${error}`));

    if (status.cleaningMode !== undefined) {
      const newCleanMode = movaToRvcCleanMode(status.cleaningMode, status.fanSpeed);
      if (newCleanMode !== trackedCleanMode) {
        trackedCleanMode = newCleanMode;
        rvc.setAttribute('RvcCleanMode', 'currentMode', trackedCleanMode, log);
      }
    } else if (trackedCleanMode === undefined) {
      trackedCleanMode = defaultRvcCleanMode(suctionLevel);
      rvc.setAttribute('RvcCleanMode', 'currentMode', trackedCleanMode, log);
    }
  }

  function updateRooms(newRooms: RoomInfo[]): void {
    if (!newRooms.length) return;

    const supportedAreas = serviceAreas(newRooms);
    const ids = supportedAreas.map((area) => area.areaId);
    const previous = rvc.stateOf(MatterbridgeServiceAreaServer);
    const selectedAreas = previous.selectedAreas.filter((id) => ids.includes(id));
    const currentArea = previous.currentArea != null && ids.includes(previous.currentArea) ? previous.currentArea : null;
    const progress = previous.progress.filter(({ areaId }) => ids.includes(areaId));
    roomProgress.updateRooms(ids);

    // All references must remain valid when the room list changes.
    rvc.setStateOf(MatterbridgeServiceAreaServer, { supportedAreas, selectedAreas, currentArea, progress }).catch((error) => log.error(`Failed to update ServiceArea: ${error}`));
  }

  // ============================================================================
  // Register Device
  // ============================================================================

  try {
    await platform.registerDevice(rvc);
    log.info(`Registered ${device.name} as Matter RVC device with full cluster support`);

    // Force-set operational state and run mode to override any persisted values from previous sessions
    // This is critical because matterbridge persists attribute values, and our tracking
    // variables won't know about stale persisted values
    rvc.setAttribute('RvcOperationalState', 'operationalState', initialOperationalState, log);
    log.info(`Set initial operational state to ${initialOperationalState} (0=Stopped, 1=Running, 2=Paused, 3=Error, 64=SeekingCharger, 65=Charging, 66=Docked)`);

    rvc.setAttribute('RvcRunMode', 'currentMode', initialRunMode, log);
    log.info(`Set initial run mode to ${initialRunMode} (1=Idle, 2=Cleaning, 3=Mapping)`);

    rvc.setAttribute('RvcCleanMode', 'currentMode', trackedCleanMode, log);
    log.info(`Set initial clean mode to ${trackedCleanMode} (0-3=Vacuum suction, 4-7=Vacuum&Mop suction, 8=MopOnly)`);

    // Set initial error state (required by Matter - must always be set)
    const initialError = initialStatus ? getOperationalErrorFromMova(initialStatus.errorCode) : null;
    rvc.setAttribute('RvcOperationalState', 'operationalError', { errorStateId: initialError ?? 0 }, log);

    // Set initial status AFTER device is registered (endpoint must be active)
    if (initialStatus) {
      updateStatus(initialStatus);
    }

    return {
      did: device.did,
      name: device.name,
      model: device.model,
      device: rvc,
      updateStatus,
      updateRooms,
    };
  } catch (error) {
    log.error(`Failed to register device ${device.name}: ${error}`);
    return null;
  }
}
