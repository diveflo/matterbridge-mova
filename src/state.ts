/**
 * Resolve a merged MOVA report for Matter, room tracking and fallback polling.
 *
 * @license Apache-2.0
 */

import { getOperationalErrorFromMova, RvcOperationalErrorId } from './constants.js';
import { BatChargeState, RvcOperationalStateValue as Op, RvcRunModeValue as Run } from './rvcModes.js';
import { type DeviceStatus, MovaState as State, MovaStatus as Status } from './types.js';

export type CyclePhase = 'cleaning' | 'mapping' | 'paused' | 'dockBreak' | 'returning' | 'idle' | 'failed' | 'unknown';

// 3.2, 4.7 and 15.5 are separate numeric namespaces.
const Power = { Charging: 1, Discharging: 2, Complete: 3, Returning: 5 } as const;
const Task = { Completed: 0, Auto: 1, Zone: 2, Segment: 3, Spot: 4 } as const;
const AutoEmpty = { Active: 1, Returning: 3 } as const;
const cleaningTasks = new Set<number>([Task.Auto, Task.Zone, Task.Segment, Task.Spot]);

const cleaning = new Set([Status.Cleaning, Status.PartCleaning, Status.FollowWall, Status.SegmentCleaning, Status.ZoneCleaning, Status.SpotCleaning, Status.SummonClean]);
const movingToStation = new Set([State.ReturningToWash, State.ReturningAutoEmpty, State.ReturningInstallMop, State.ReturningRemoveMop, State.ReturningToDrain]);
const servicing = new Set([State.Washing, State.WashingPaused, State.CleanAddWater]);
const emptying = new Set([State.AutoEmptying, State.Emptying]);
const drying = new Set([State.Drying, State.DustBagDrying, State.DustBagDryingPaused]);

// Activity (4.1) can change a packet before physical state (2.1). On resume
// we see 3/18, and on arrival 5/6. Both are normal intermediate snapshots.
function activity({ state, status, chargingState }: DeviceStatus) {
  if (status === Status.Paused) return 'paused';
  if (status === Status.BackHome) return 'returning';
  if (status === Status.FastMapping) return 'mapping';
  if (cleaning.has(status)) return 'cleaning';
  if (status === Status.Standby || status === Status.Idle || status === Status.Sleeping) {
    // Standby can precede the trip home. It does not imply arrival at the dock.
    if (chargingState === Power.Discharging || chargingState === Power.Returning) return 'stopped';
    if (status === Status.Standby && chargingState === undefined && state !== State.Charging && state !== State.ChargingCompleted) return 'stopped';
    return 'docked';
  }
  if (status === Status.Charging) return 'charging';

  if (movingToStation.has(state)) return 'returning';
  if (servicing.has(state) || emptying.has(state) || drying.has(state)) return 'docked';
  switch (state) {
    case State.Sweeping:
    case State.Mopping:
    case State.SweepingAndMopping:
    case State.SpotCleaning:
    case State.SecondCleaning:
    case State.InitialDeepCleaning:
    case State.HeadingToExtraCleaning:
    case State.ExtraCleaning:
    case State.CleanSummon:
      return 'cleaning';
    case State.Building:
      return 'mapping';
    case State.Paused:
    case State.InitialDeepCleaningPaused:
      return 'paused';
    case State.Returning:
      return 'returning';
    case State.Charging:
    case State.SmartCharging:
      return 'charging';
    case State.ChargingCompleted:
    case State.StationCleaning:
    case State.AutoWaterDraining:
    case State.Draining:
      return 'docked';
    case State.Idle:
    case State.WaitingForTask:
      return chargingState === Power.Charging || chargingState === Power.Complete ? 'docked' : 'stopped';
    default:
      return 'unknown';
  }
}

function batteryState(op: number, battery: number, chargingState?: number) {
  // A partial MQTT report can carry a placeholder 0%. Motion still proves we left the dock.
  if (!battery && op !== Op.Running && op !== Op.SeekingCharger) return undefined;
  if (battery >= 100 && (op === Op.Charging || op === Op.Docked)) return BatChargeState.IsAtFullCharge;
  if (op === Op.Charging && chargingState !== Power.Complete) return BatChargeState.IsCharging;
  return BatChargeState.IsNotCharging;
}

export function resolveState(report: DeviceStatus) {
  const { state, battery, taskStatus, autoEmptyStatus, cleaningPaused, chargingState } = report;
  const fault = state === State.Error || report.status === Status.Error;
  const error = getOperationalErrorFromMova(report.errorCode) ?? (fault ? RvcOperationalErrorId.UnableToCompleteOperation : null);
  const current = activity(report);
  const stationActive = drying.has(state) || servicing.has(state) || emptying.has(state) || state === State.StationCleaning || autoEmptyStatus === AutoEmpty.Active;
  // 4.7 remains open on the final trip too. Only the intermediate trip
  // announces a return for dust collection (15.5 = 3), then emptying (1).
  const cleaningTask = taskStatus !== undefined && cleaningTasks.has(taskStatus);
  const stationBreak =
    cleaningPaused === 1 ||
    (taskStatus !== Task.Completed && (movingToStation.has(state) || servicing.has(state))) ||
    (cleaningTask && (autoEmptyStatus === AutoEmpty.Returning || autoEmptyStatus === AutoEmpty.Active || emptying.has(state)));

  function result(phase: CyclePhase, op: number, run: number | undefined) {
    const charge = batteryState(op, battery, chargingState);
    const active = stationActive || phase === 'cleaning' || phase === 'mapping' || phase === 'returning' || phase === 'dockBreak' || phase === 'paused';
    return { phase, op, run, error, charge, active };
  }

  // An undefined run mode preserves the operation that was interrupted.
  if (error !== null) {
    if (cleaningPaused === 1) return result('paused', Op.Error, undefined);
    return result('failed', Op.Error, current === 'cleaning' ? Run.Cleaning : Run.Idle);
  }
  switch (current) {
    case 'cleaning':
      return result('cleaning', Op.Running, Run.Cleaning);
    case 'mapping':
      return result('mapping', Op.Running, Run.Mapping);
    case 'paused':
      return result('paused', Op.Paused, undefined);
    case 'returning':
      return stationBreak ? result('dockBreak', Op.SeekingCharger, undefined) : result('returning', Op.SeekingCharger, Run.Idle);
    case 'charging':
    case 'docked': {
      const op = current === 'charging' ? Op.Charging : Op.Docked;
      return stationBreak ? result('dockBreak', op, undefined) : result('idle', op, Run.Idle);
    }
    case 'stopped':
      return result('idle', Op.Stopped, Run.Idle);
    default:
      return result('unknown', Op.Stopped, undefined);
  }
}
