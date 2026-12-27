/**
 * Mova vacuum device implementation with Matter 1.4 RVC clusters.
 *
 * @file mova.ts
 * @license Apache-2.0
 */

import { RoboticVacuumCleaner } from 'matterbridge/devices';
import { MatterbridgeServiceAreaServer } from 'matterbridge/behaviors';

import { RoomProgress, serviceAreas, type AreaReport } from './serviceArea.js';
import type { MovaPlatform } from './platform.js';
import type { MovaCloudProtocol } from './movaCloud.js';
import type { MovaDevice, DeviceStatus, RoomCleaningResult, RoomInfo, RoomTracking } from './types.js';
import { MovaStatus, MovaCleaningMode } from './types.js';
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
  updateRoomCleaningResult: (result: RoomCleaningResult) => void;
  updateRooms: (rooms: RoomInfo[], tracking?: RoomTracking) => void;
}

type MatterCommandData = Record<string, unknown>;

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
  let latestMap: RoomTracking | undefined;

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

  async function runOptimisticCloudCommand(description: string, command: () => Promise<boolean>, rollback: () => void, onSuccess: () => AreaReport | undefined): Promise<void> {
    try {
      const success = await command();
      if (success) {
        publishAreas(onSuccess());
        platform.refreshAfterCommand(device.did);
        return;
      }
      log.warn(`${description} failed; reverting optimistic Matter state`);
    } catch (error) {
      log.error(`${description} failed: ${error}`);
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
        const beforeMap = latestMap;
        const startedAt = Date.now();
        const targetAreas = selection();
        const cleanWholeHome = !targetAreas.length || targetAreas.length === rvc.stateOf(MatterbridgeServiceAreaServer).supportedAreas.length;
        const previousRunMode = trackedRunMode;
        const previousOperationalState = trackedOperationalState;
        log.info(`Starting ${cleanWholeHome ? 'cleaning' : `rooms ${targetAreas.join(', ')}`} with mode=${trackedCleanMode}, suction=${movaFanSpeed}`);

        trackedRunMode = RvcRunModeValue.Cleaning;
        trackedOperationalState = RvcOperationalStateValue.Running;

        await runOptimisticCloudCommand(
          `Start cleaning for ${device.name}`,
          () => (!cleanWholeHome ? cloud.cleanRooms(device.did, targetAreas, 1, movaCleanMode, movaFanSpeed) : cloud.startCleaning(device.did, movaCleanMode, movaFanSpeed)),
          () => {
            trackedRunMode = previousRunMode;
            rvc.setAttribute('RvcRunMode', 'currentMode', trackedRunMode, log);
            trackedOperationalState = previousOperationalState;
            rvc.setAttribute('RvcOperationalState', 'operationalState', trackedOperationalState, log);
          },
          () => {
            if (trackedOperationalState === RvcOperationalStateValue.Running) rvc.setAttribute('PowerSource', 'batChargeState', BatChargeState.IsNotCharging, log);
            const pending = roomProgress.start(targetAreas, startedAt);
            if (latestMap && latestMap !== beforeMap) roomProgress.observeMap(latestMap);
            // MQTT can confirm cleaning before the cloud acknowledges the start command.
            if (latestStatus && latestStatus !== beforeStart) {
              return roomProgress.update(latestStatus, trackedRunMode, trackedOperationalState, trackedError != null, targetAreas) ?? pending;
            }
            return pending;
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
    latestStatus = status;
    const newOperationalState = getOperationalStateFromMova(status.state, status.status);
    const newRunMode = getRunModeFromMova(status.state, status.status);
    const newError = getOperationalErrorFromMova(status.errorCode);
    const report = roomProgress.update(status, newRunMode, newOperationalState, newError !== null, selection());
    publishAreas(report);
    log.info(
      `Status mapping for ${device.name}: MOVA state=${status.state}, status=${status.status}, currentArea=${status.currentArea ?? 'null'} -> Matter operationalState=${operationalStateName(newOperationalState)}(${newOperationalState}), runMode=${runModeName(newRunMode)}(${newRunMode}), currentArea=${report?.currentArea ?? 'null'}`,
    );

    if (newOperationalState !== trackedOperationalState) {
      log.info(`Operational state: ${trackedOperationalState} -> ${newOperationalState} (state=${status.state}, status=${status.status})`);
      trackedOperationalState = newOperationalState;
      rvc.setAttribute('RvcOperationalState', 'operationalState', trackedOperationalState, log);
    }

    if (newRunMode !== trackedRunMode) {
      log.info(`Run mode: ${trackedRunMode} -> ${newRunMode} (state=${status.state}, status=${status.status})`);
      trackedRunMode = newRunMode;
      rvc.setAttribute('RvcRunMode', 'currentMode', trackedRunMode, log);
    }

    // Update error state (Matter requires operationalError to always be set)
    if (newError !== trackedError) {
      trackedError = newError;
      // errorStateId 0 = NoError, always set this attribute
      const errorStateId = trackedError ?? 0;
      rvc.setAttribute('RvcOperationalState', 'operationalError', { errorStateId }, log);
    }

    // State 6 can linger after status 18 confirms a segment clean. Resolve
    // charging consistently with Matter even when the update omits battery level.
    const active = newOperationalState === RvcOperationalStateValue.Running || newOperationalState === RvcOperationalStateValue.SeekingCharger;
    if (status.battery > 0 || active) {
      try {
        if (status.battery > 0) rvc.setAttribute('PowerSource', 'batPercentRemaining', status.battery * 2, log); // Matter uses 0-200
        const charging =
          newOperationalState === RvcOperationalStateValue.Charging || (newOperationalState === RvcOperationalStateValue.Docked && status.status === MovaStatus.ChargingComplete);
        const full = status.battery >= 100 && (charging || newOperationalState === RvcOperationalStateValue.Docked);
        const chargeState = full ? BatChargeState.IsAtFullCharge : charging ? BatChargeState.IsCharging : BatChargeState.IsNotCharging;
        rvc.setAttribute('PowerSource', 'batChargeState', chargeState, log);
        log.debug(`Battery: ${status.battery}%, state: ${status.state}, status: ${status.status}, chargeState: ${chargeState}`);
      } catch {
        // PowerSource may not be available
      }
    }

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

  function updateRoomCleaningResult(result: RoomCleaningResult): void {
    const report = roomProgress.applyResult(result);
    if (report) log.info(`Room cleaning result for ${device.name}: outcome=${result.outcome}`);
    publishAreas(report);
  }

  function updateRooms(newRooms: RoomInfo[], tracking?: RoomTracking): void {
    if (tracking) latestMap = tracking;
    if (!newRooms.length) {
      if (tracking) publishAreas(roomProgress.observeMap(tracking));
      return;
    }

    const supportedAreas = serviceAreas(newRooms);
    const ids = supportedAreas.map((area) => area.areaId);
    const previous = rvc.stateOf(MatterbridgeServiceAreaServer);
    roomProgress.updateRooms(ids);
    const report = tracking && roomProgress.observeMap(tracking);
    // Avoid replaying an old position or progress list over a pending status
    // write when a map in the same packet merely refreshes room definitions.
    const removed = previous.supportedAreas.some(({ areaId }) => !ids.includes(areaId));
    const filtered = removed
      ? {
          selectedAreas: previous.selectedAreas.filter((id) => ids.includes(id)),
          currentArea: previous.currentArea != null && ids.includes(previous.currentArea) ? previous.currentArea : null,
          progress: previous.progress.filter(({ areaId }) => ids.includes(areaId)),
        }
      : undefined;
    rvc.setStateOf(MatterbridgeServiceAreaServer, { supportedAreas, ...filtered, ...report }).catch((error) => log.error(`Failed to update ServiceArea: ${error}`));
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
    await rvc.setAttribute('RvcOperationalState', 'operationalState', initialOperationalState, log);
    log.info(`Set initial operational state to ${initialOperationalState} (0=Stopped, 1=Running, 2=Paused, 3=Error, 64=SeekingCharger, 65=Charging, 66=Docked)`);

    await rvc.setAttribute('RvcRunMode', 'currentMode', initialRunMode, log);
    log.info(`Set initial run mode to ${initialRunMode} (1=Idle, 2=Cleaning, 3=Mapping)`);

    await rvc.setAttribute('RvcCleanMode', 'currentMode', trackedCleanMode, log);
    log.info(`Set initial clean mode to ${trackedCleanMode} (0-3=Vacuum suction, 4-7=Vacuum&Mop suction, 8=MopOnly)`);

    // Set initial error state (required by Matter - must always be set)
    const initialError = initialStatus ? getOperationalErrorFromMova(initialStatus.errorCode) : null;
    await rvc.setAttribute('RvcOperationalState', 'operationalError', { errorStateId: initialError ?? 0 }, log);
    trackedError = initialError;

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
      updateRoomCleaningResult,
    };
  } catch (error) {
    log.error(`Failed to register device ${device.name}: ${error}`);
    return null;
  }
}
