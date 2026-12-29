/**
 * Mova vacuum device implementation with Matter 1.4 RVC clusters.
 *
 * @file mova.ts
 * @license Apache-2.0
 */

import type { Agent } from 'matterbridge/matter';
import { ModeBase, OperationalState, PowerSource } from 'matterbridge/matter/clusters';
import { RoboticVacuumCleaner, MatterbridgeRvcCleanModeServer, MatterbridgeRvcRunModeServer, MatterbridgeRvcOperationalStateServer } from 'matterbridge/devices';
import { MatterbridgePowerSourceServer, MatterbridgeServiceAreaServer } from 'matterbridge/behaviors';

import { RoomProgress, serviceAreas, type AreaReport } from './serviceArea.js';
import type { MovaPlatform } from './platform.js';
import type { MovaCloudProtocol } from './movaCloud.js';
import type { MovaDevice, DeviceStatus, RoomCleaningResult, RoomInfo, RoomTracking } from './types.js';
import { MovaStatus, MovaCleaningMode } from './types.js';
import { getOperationalStateFromMova, getOperationalErrorFromMova } from './constants.js';
import {
  BatChargeState,
  RvcOperationalStateValue as Operational,
  RvcRunModeValue as RunMode,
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

const Battery = MatterbridgePowerSourceServer.with(PowerSource.Feature.Battery, PowerSource.Feature.Rechargeable);
const ModeStatus = ModeBase.ModeChangeStatus;
// Keep Home outside MOVA's real segment ID range.
const HOME_AREA = 0xfffffffe;

// Serialize incoming reports and commands on the same cluster state. Acquiring
// the resources together makes a concurrent Start check the first one's result.
async function lockVacuum(agent: Agent) {
  const runMode = agent.get(MatterbridgeRvcRunModeServer);
  const operational = agent.get(MatterbridgeRvcOperationalStateServer);
  const clean = agent.get(MatterbridgeRvcCleanModeServer);
  const battery = agent.get(Battery);
  const tx = agent.context.transaction;
  await tx.addResources(runMode, operational, clean, battery);
  await tx.begin();
  return { runMode, operational, clean, battery, tx };
}

function operationFailed(errorStateId = OperationalState.ErrorState.UnableToCompleteOperation): OperationalState.OperationalCommandResponse {
  return { commandResponseState: { errorStateId } };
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

  const supportedAreas = serviceAreas(rooms.length ? rooms : [{ id: HOME_AREA, name: 'Home' }]);
  const roomProgress = new RoomProgress(supportedAreas.map((area) => area.areaId));

  // Determine initial operational state
  const initialOperationalState = initialStatus ? getOperationalStateFromMova(initialStatus.state, initialStatus.status) : Operational.Docked;

  // Determine initial run mode from status (must match logic in updateStatus)
  const initialRunMode = initialStatus ? getRunModeFromMova(initialStatus.state, initialStatus.status) : RunMode.Idle;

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

  // Matterbridge invokes addCommandHandler before it validates requests. Override the
  // command methods instead, and let the base servers commit only accepted actions.
  let pendingCleanMode: number | undefined;
  let invalidSelection = false;
  let latestStatus: { status: DeviceStatus; run: number; op: number; error: number | null } | undefined;
  let latestMap: RoomTracking | undefined;

  function selection(): number[] {
    return [...roomProgress.controllerSelection(rvc.stateOf(MatterbridgeServiceAreaServer).selectedAreas)];
  }

  type AreaPatch = Partial<AreaReport> & { supportedAreas?: ReturnType<typeof serviceAreas> };
  // An MQTT packet can publish status and map changes before the first write commits.
  // Compare against in-flight changes, then use the real endpoint again (controllers can edit it).
  let pendingAreas: AreaPatch | undefined;
  function areaState() {
    const { selectedAreas, supportedAreas, progress, currentArea } = rvc.stateOf(MatterbridgeServiceAreaServer);
    return { selectedAreas, supportedAreas, progress, currentArea, ...pendingAreas };
  }

  function publishAreas(report: AreaPatch | undefined): void {
    if (!report) return;
    const current = areaState();
    // These are ordered Matter lists of fields with fixed schemas. Ignore the
    // prototypes and optional undefined fields added by the endpoint.
    const fields = Object.entries(report).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(current[key as keyof AreaPatch]));
    if (!fields.length) return;
    const changes: AreaPatch = Object.fromEntries(fields);
    const pending = { ...pendingAreas, ...changes };
    pendingAreas = pending;
    log.debug(`ServiceArea for ${device.name}: ${JSON.stringify({ ...changes, supportedAreas: changes.supportedAreas?.length })}`);
    void rvc
      .setStateOf(MatterbridgeServiceAreaServer, changes)
      .catch((error) => log.error(`Failed to update ServiceArea: ${error}`))
      .finally(() => {
        if (pendingAreas === pending) pendingAreas = undefined;
      });
  }

  async function send(description: string, command: () => Promise<boolean>): Promise<boolean> {
    try {
      if (await command()) return true;
      log.warn(`${description} failed for ${device.name}`);
    } catch (error) {
      log.error(`${description} failed for ${device.name}: ${error}`);
    }
    return false;
  }

  rvc.addCommandHandler('identify', async () => {
    if (await cloud.locate(device.did)) platform.refreshAfterCommand(device.did);
  });

  class CleanModeServer extends MatterbridgeRvcCleanModeServer {
    override async changeToMode(request: ModeBase.ChangeToModeRequest) {
      const { runMode } = await lockVacuum(this.agent);
      const result = await super.changeToMode(request);
      if (result.status === ModeStatus.Success && runMode.state.currentMode === RunMode.Idle) {
        pendingCleanMode = request.newMode;
      }
      return result;
    }
  }

  class RunModeServer extends MatterbridgeRvcRunModeServer {
    override async changeToMode(request: ModeBase.ChangeToModeRequest): Promise<ModeBase.ChangeToModeResponse> {
      const { newMode } = request;
      if (newMode !== RunMode.Cleaning && newMode !== RunMode.Idle) {
        return { status: ModeStatus.UnsupportedMode, statusText: 'Only Idle and Cleaning can be requested' };
      }

      const { operational, clean, battery, tx } = await lockVacuum(this.agent);
      if (this.state.currentMode === newMode) return { status: ModeStatus.Success, statusText: 'Already in requested mode' };
      if (newMode === RunMode.Idle) {
        tx.onFinalize(refresh);
        if (!(await send('Stop', () => cloud.stopCleaning(device.did)))) return { status: ModeStatus.GenericFailure, statusText: 'MOVA command failed' };
        const result = await super.changeToMode(request);
        publishAreas(roomProgress.finish(true));
        return result;
      }

      if (this.state.currentMode !== RunMode.Idle || operational.state.operationalState === Operational.Error || invalidSelection) {
        return { status: ModeStatus.InvalidInMode, statusText: invalidSelection ? 'Select rooms again or clear the selection' : 'Cannot start cleaning now' };
      }

      const targetAreas = selection();
      const wholeHome = !targetAreas.length || targetAreas.length === rvc.stateOf(MatterbridgeServiceAreaServer).supportedAreas.length;
      const mode = pendingCleanMode ?? clean.state.currentMode;
      const movaMode = rvcToMovaCleanMode(mode, vacuumAndMopMode);
      if (movaMode === undefined) return { status: ModeStatus.InvalidInMode, statusText: 'Unknown cleaning mode' };
      const fan = rvcToMovaFanSpeed(mode, suctionLevel);
      const beforeStart = latestStatus;
      const beforeMap = latestMap;
      const startedAt = Date.now();
      tx.onFinalize(refresh);
      const started = await send('Start', () => (wholeHome ? cloud.startCleaning(device.did, movaMode, fan) : cloud.cleanRooms(device.did, targetAreas, 1, movaMode, fan)));
      if (!started) return { status: ModeStatus.GenericFailure, statusText: 'MOVA command failed' };

      const result = await super.changeToMode(request);
      pendingCleanMode = undefined;
      const pending = roomProgress.start(targetAreas, startedAt);
      if (latestMap && latestMap !== beforeMap) roomProgress.observeMap(latestMap);
      // A live report can beat the cloud acknowledgement.
      if (latestStatus && latestStatus !== beforeStart) {
        const { status, run, op, error } = latestStatus;
        publishAreas({ ...pending, ...roomProgress.update(status, run, op, error !== null, targetAreas) });
      } else {
        publishAreas(pending);
        battery.state.batChargeState = BatChargeState.IsNotCharging;
      }
      return result;
    }
  }

  function refresh(): void {
    platform.refreshAfterCommand(device.did);
  }

  class OperationalServer extends MatterbridgeRvcOperationalStateServer {
    override async pause() {
      const { runMode, tx } = await lockVacuum(this.agent);
      const op = this.state.operationalState;
      if (op !== Operational.Running && op !== Operational.SeekingCharger) return super.pause();
      tx.onFinalize(refresh);
      if (!(await send('Pause', () => cloud.pauseCleaning(device.did)))) return operationFailed();
      const response = await super.pause();
      runMode.state.currentMode = RunMode.Idle;
      publishAreas(roomProgress.pause());
      return response;
    }

    override async resume() {
      const { runMode, operational, tx } = await lockVacuum(this.agent);
      if (this.state.operationalState !== Operational.Paused) return super.resume();
      tx.onFinalize(refresh);
      if (!(await send('Resume', () => cloud.resumeCleaning(device.did)))) return operationFailed(OperationalState.ErrorState.UnableToStartOrResume);
      const response = await super.resume();
      runMode.state.currentMode = operational.state.operationalState === Operational.SeekingCharger ? RunMode.Idle : RunMode.Cleaning;
      return response;
    }

    override async goHome() {
      const { runMode, tx } = await lockVacuum(this.agent);
      const op = this.state.operationalState;
      if (op !== Operational.Running && op !== Operational.Paused && op !== Operational.Stopped) return super.goHome();
      tx.onFinalize(refresh);
      if (op !== Operational.Stopped) {
        if (!(await send('Stop', () => cloud.stopCleaning(device.did)))) return operationFailed();
        runMode.state.currentMode = RunMode.Idle;
        this.state.operationalState = Operational.Stopped;
        this.completeOperation();
        publishAreas(roomProgress.finish(true));
      }
      if (!(await send('GoHome', () => cloud.goHome(device.did)))) return operationFailed();
      return super.goHome();
    }
  }

  rvc.behaviors.inject(RunModeServer);
  rvc.behaviors.inject(CleanModeServer);
  rvc.behaviors.inject(OperationalServer);

  async function updateStatus(status: DeviceStatus): Promise<void> {
    const op = getOperationalStateFromMova(status.state, status.status);
    const run = getRunModeFromMova(status.state, status.status);
    const error = getOperationalErrorFromMova(status.errorCode);
    latestStatus = { status, run, op, error };
    const report = roomProgress.update(status, run, op, error !== null, selection());
    publishAreas(report);
    log.info(
      `Status mapping for ${device.name}: MOVA state=${status.state}, status=${status.status} -> Matter operationalState=${operationalStateName(op)}(${op}), runMode=${runModeName(run)}(${run}), currentArea=${report?.currentArea ?? 'null'}`,
    );

    // Publish a coherent snapshot. The endpoint also changes in command transactions,
    // so comparing with a private copy of the previous report can suppress corrections.
    try {
      await rvc.act(async (agent) => {
        const { runMode, operational, clean, battery } = await lockVacuum(agent);
        runMode.state.currentMode = run;
        operational.state.operationalState = error === null ? op : Operational.Error;
        if (operational.state.operationalError.errorStateId !== (error ?? 0)) operational.state.operationalError = { errorStateId: error ?? 0 };
        if (op === Operational.Running) pendingCleanMode = undefined;
        if (pendingCleanMode === undefined && status.cleaningMode !== undefined) clean.state.currentMode = movaToRvcCleanMode(status.cleaningMode, status.fanSpeed);

        if (status.battery > 0) battery.state.batPercentRemaining = status.battery * 2;
        if (status.battery > 0 || op === Operational.Running || op === Operational.SeekingCharger) {
          const charging = op === Operational.Charging || (op === Operational.Docked && status.status === MovaStatus.ChargingComplete);
          const full = status.battery >= 100 && (charging || op === Operational.Docked);
          battery.state.batChargeState = full ? BatChargeState.IsAtFullCharge : charging ? BatChargeState.IsCharging : BatChargeState.IsNotCharging;
        }
      });
    } catch (error) {
      log.error(`Failed to update vacuum status: ${error}`);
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
    const previous = areaState();
    if (roomProgress.controllerSelection(previous.selectedAreas).some((id) => !ids.includes(id))) invalidSelection = true;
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
    publishAreas({ supportedAreas, ...filtered, ...report });
  }

  // ============================================================================
  // Register Device
  // ============================================================================

  try {
    await platform.registerDevice(rvc);
    // This event fires for successful SelectAreas only, including an explicit clear.
    rvc.subscribeCommand(MatterbridgeServiceAreaServer, 'selectAreas', () => {
      roomProgress.selectionChanged();
      invalidSelection = false;
    });
    log.info(`Registered ${device.name} as Matter RVC device with full cluster support`);

    // Override persisted values before accepting commands.
    await rvc.setStateOf(MatterbridgeRvcCleanModeServer, { currentMode: initialCleanMode });
    if (initialStatus) {
      await updateStatus(initialStatus);
    } else {
      await rvc.setStateOf(MatterbridgeRvcRunModeServer, { currentMode: initialRunMode });
      await rvc.setStateOf(MatterbridgeRvcOperationalStateServer, { operationalState: initialOperationalState, operationalError: { errorStateId: 0 } });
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
