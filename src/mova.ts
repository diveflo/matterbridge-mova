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
  cyclePhase,
  type CyclePhase,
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
  readonly startConfirmationDeadline?: number;
  updateStatus: (status: DeviceStatus) => Promise<void>;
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
  const trace = cloud.diagnostics?.forDevice(device.did);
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
  let acceptedStarts = 0;
  let latestStatus: { status: DeviceStatus; phase: CyclePhase } | undefined;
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

  async function send(description: 'Start' | 'Pause' | 'Resume' | 'Stop' | 'GoHome', command: () => Promise<boolean>, details = ''): Promise<boolean> {
    trace?.event('CMD', description + details);
    try {
      if (await command()) {
        trace?.event('ACK', description);
        return true;
      }
      log.warn(`${description} failed for ${device.name}`);
    } catch (error) {
      log.error(`${description} failed for ${device.name}: ${error}`);
    }
    trace?.event('FAILED', description);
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
      const started = await send(
        'Start',
        () => (wholeHome ? cloud.startCleaning(device.did, movaMode, fan) : cloud.cleanRooms(device.did, targetAreas, 1, movaMode, fan)),
        trace && ` rooms=${wholeHome ? 'all' : JSON.stringify(targetAreas)} mode=${movaMode} fan=${fan}`,
      );
      if (!started) return { status: ModeStatus.GenericFailure, statusText: 'MOVA command failed' };

      const result = await super.changeToMode(request);
      acceptedStarts++;
      pendingCleanMode = undefined;
      battery.state.batChargeState = BatChargeState.IsNotCharging;
      const pending = roomProgress.start(targetAreas, startedAt);
      if (latestMap && latestMap !== beforeMap) roomProgress.observeMap(latestMap);
      // A live report can beat the cloud acknowledgement.
      if (latestStatus && latestStatus !== beforeStart && latestStatus.phase !== 'idle') {
        publishAreas({ ...pending, ...roomProgress.update(latestStatus.status, latestStatus.phase, targetAreas) });
      } else {
        publishAreas(pending);
      }
      return result;
    }
  }

  function refresh(): void {
    platform.refreshAfterCommand(device.did);
  }

  class OperationalServer extends MatterbridgeRvcOperationalStateServer {
    // Command-driven starts/stops already call the base timer methods. They
    // are idempotent, so telemetry can also bracket app and scheduled runs.
    syncCycle(phase: CyclePhase, op: number, failure?: number): void {
      const timing = this.internal;
      // Station breaks keep a cycle open, but only Paused contributes to PausedTime.
      if (op === Operational.Paused && phase === 'paused') {
        if (this.state.operationalState !== Operational.Paused) {
          timing.operationalStateBeforePause = this.state.operationalState === Operational.SeekingCharger ? Operational.SeekingCharger : Operational.Running;
        }
        if (timing.operationStartedAt !== undefined) timing.pausedSinceMs ??= Date.now();
        return;
      }
      if (timing.pausedSinceMs !== undefined) {
        timing.pausedAccumulatedMs += Date.now() - timing.pausedSinceMs;
        timing.pausedSinceMs = undefined;
      }
      if (phase === 'paused' || phase === 'dockBreak') return;
      if (failure !== undefined && timing.operationStartedAt !== undefined) {
        // Matterbridge's completeOperation always reports NoError.
        this.events.operationCompletion.emit(
          {
            completionErrorCode: failure,
            totalOperationalTime: Math.round((Date.now() - timing.operationStartedAt) / 1000),
            pausedTime: Math.round(timing.pausedAccumulatedMs / 1000),
          },
          this.context,
        );
        timing.operationStartedAt = undefined;
        timing.pausedAccumulatedMs = 0;
      }
      if (phase === 'cleaning' || phase === 'mapping') this.beginOperation();
      else if (failure === undefined) this.completeOperation();
    }

    override async pause() {
      const { tx } = await lockVacuum(this.agent);
      const op = this.state.operationalState;
      if (op !== Operational.Running && op !== Operational.SeekingCharger) return super.pause();
      tx.onFinalize(refresh);
      if (!(await send('Pause', () => cloud.pauseCleaning(device.did)))) return operationFailed();
      const response = await super.pause();
      publishAreas(roomProgress.pause());
      return response;
    }

    override async resume() {
      const { runMode, operational, tx } = await lockVacuum(this.agent);
      if (this.state.operationalState !== Operational.Paused) return super.resume();
      tx.onFinalize(refresh);
      if (!(await send('Resume', () => cloud.resumeCleaning(device.did)))) return operationFailed(OperationalState.ErrorState.UnableToStartOrResume);
      const response = await super.resume();
      if (runMode.state.currentMode === RunMode.Idle && operational.state.operationalState === Operational.Running) {
        runMode.state.currentMode = RunMode.Cleaning;
        this.beginOperation();
      }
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
    const startsAtReceipt = acceptedStarts;
    const rawRun = getRunModeFromMova(status.state, status.status);
    const error = getOperationalErrorFromMova(status.errorCode);
    const op = error === null ? getOperationalStateFromMova(status.state, status.status) : Operational.Error;
    const phase = cyclePhase(status, rawRun, op);
    latestStatus = { status, phase };
    const deadline = roomProgress.startConfirmationDeadline;
    if (phase === 'unknown' || (phase === 'idle' && deadline !== undefined && Date.now() < deadline)) return;
    const newExternalJob = phase === 'cleaning' && roomProgress.staleStart;
    if (newExternalJob) roomProgress.finish(true);
    const unconfirmed = (phase === 'idle' && deadline !== undefined) || newExternalJob;
    const report = roomProgress.update(status, phase, selection());
    publishAreas(report);

    try {
      await rvc.act(async (agent) => {
        const { runMode, clean, battery } = await lockVacuum(agent);
        // A pre-acknowledgement dock report may have waited behind Start's lock.
        if (phase === 'idle' && startsAtReceipt !== acceptedStarts) return;
        const operational = agent.get(OperationalServer);
        const interrupted = phase === 'paused' || phase === 'dockBreak';
        const run = interrupted ? runMode.state.currentMode : phase === 'returning' ? RunMode.Idle : rawRun;
        const failure = unconfirmed
          ? OperationalState.ErrorState.UnableToStartOrResume
          : phase === 'failed'
            ? (error ?? OperationalState.ErrorState.UnableToCompleteOperation)
            : undefined;
        operational.syncCycle(phase, op, failure);
        log.info(
          `Status mapping for ${device.name}: MOVA state=${status.state}, status=${status.status} -> Matter operationalState=${operationalStateName(op)}(${op}), runMode=${runModeName(run)}(${run}), currentArea=${report?.currentArea ?? 'null'}`,
        );
        runMode.state.currentMode = run;
        operational.state.operationalState = op;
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
    trace?.event('RESULT', `outcome=${result.outcome} blocked=[${result.blocked.join(',')}] applied=${!!report}`);
    if (report) log.info(`Room cleaning result for ${device.name}: outcome=${result.outcome}`);
    publishAreas(report);
  }

  function updateRooms(newRooms: RoomInfo[], tracking?: RoomTracking): void {
    if (tracking) {
      trace?.map(tracking);
      latestMap = tracking;
    }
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
    if (trace) {
      // Observe committed attributes, including command changes before the next MOVA report.
      const run = rvc.eventsOf(RunModeServer);
      const ops = rvc.eventsOf(OperationalServer);
      const clean = rvc.eventsOf(CleanModeServer);
      const areas = rvc.eventsOf(MatterbridgeServiceAreaServer);
      const battery = rvc.eventsOf(Battery);
      const snapshot = () => {
        const state = rvc.stateOf(OperationalServer);
        const area = rvc.stateOf(MatterbridgeServiceAreaServer);
        trace.changes('MATTER', {
          run: runModeName(rvc.stateOf(RunModeServer).currentMode),
          op: operationalStateName(state.operationalState),
          error: state.operationalError.errorStateId,
          clean: rvc.stateOf(CleanModeServer).currentMode,
          charge: rvc.stateOf(Battery).batChargeState,
          selected: `[${area.selectedAreas.join(',')}]`,
          area: area.currentArea,
          progress: `[${area.progress?.map((entry) => `${entry.areaId}:${entry.status}`).join(',') ?? ''}]`,
        });
      };
      run.currentMode$Changed.on(snapshot);
      ops.operationalState$Changed.on(snapshot);
      ops.operationalError$Changed.on(snapshot);
      clean.currentMode$Changed.on(snapshot);
      battery.batChargeState$Changed.on(snapshot);
      areas.selectedAreas$Changed.on(snapshot);
      areas.currentArea$Changed?.on(snapshot);
      areas.progress$Changed.on(snapshot);
      ops.operationCompletion.on(({ completionErrorCode, totalOperationalTime, pausedTime }) => {
        trace.event('COMPLETE', `error=${completionErrorCode} totalSeconds=${totalOperationalTime} pausedSeconds=${pausedTime}`);
      });
      snapshot();
    }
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
      get startConfirmationDeadline() {
        return roomProgress.startConfirmationDeadline;
      },
      updateStatus,
      updateRooms,
      updateRoomCleaningResult,
    };
  } catch (error) {
    log.error(`Failed to register device ${device.name}: ${error}`);
    return null;
  }
}
