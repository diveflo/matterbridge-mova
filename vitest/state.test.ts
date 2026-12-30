import { describe, expect, it } from 'vitest';

import { BatChargeState, RvcOperationalStateValue as Op, RvcRunModeValue as Run } from '../src/rvcModes.js';
import { resolveState } from '../src/state.js';
import type { DeviceStatus } from '../src/types.js';

function resolve(state: number, status: number, fields: Partial<DeviceStatus> = {}) {
  return resolveState({ state, status, battery: 80, errorCode: 0, fanSpeed: 1, waterFlow: 1, ...fields });
}

describe('MOVA state resolution', () => {
  // Use wire numbers here so an enum edit cannot silently change the fixtures.
  it.each([
    [1, 'cleaning', Op.Running],
    [2, 'idle', Op.Stopped],
    [3, 'paused', Op.Paused],
    [4, 'failed', Op.Error],
    [5, 'returning', Op.SeekingCharger],
    [6, 'idle', Op.Charging],
    [7, 'cleaning', Op.Running],
    [8, 'idle', Op.Docked],
    [9, 'dockBreak', Op.CleaningMop],
    [10, 'dockBreak', Op.SeekingCharger],
    [11, 'mapping', Op.Running],
    [12, 'cleaning', Op.Running],
    [13, 'idle', Op.Docked],
    [22, 'idle', Op.EmptyingDustBin],
    [28, 'dockBreak', Op.SeekingCharger],
    [999, 'unknown', Op.Stopped],
    [-1, 'unknown', Op.Stopped],
  ] as const)('resolves state %i when activity is missing', (state, phase, op) => {
    expect(resolve(state, -1)).toMatchObject({ phase, op });
  });

  it('resolves delayed physical states from activity and never infers a new job from an unknown code', () => {
    expect(resolve(3, 18)).toMatchObject({ phase: 'cleaning', run: Run.Cleaning, op: Op.Running, active: true });
    expect(resolve(1, 1)).toMatchObject({ phase: 'paused', run: undefined, op: Op.Paused });
    expect(resolve(1, 3)).toMatchObject({ phase: 'returning', run: Run.Idle, op: Op.SeekingCharger });
    expect(resolve(2, 17)).toMatchObject({ phase: 'idle', run: Run.Idle, op: Op.Stopped });
    expect(resolve(999, 999)).toMatchObject({ phase: 'unknown', run: undefined, active: false });
    expect(resolve(2, -1, { chargingState: 1 })).toMatchObject({ op: Op.Docked });
  });

  it('keeps the task open only with evidence of a temporary station visit', () => {
    expect(resolve(1, 3, { taskStatus: 3 })).toMatchObject({ phase: 'returning' });
    expect(resolve(1, 3, { taskStatus: 3, autoEmptyStatus: 3 })).toMatchObject({ phase: 'dockBreak', active: true });
    expect(resolve(6, 6, { taskStatus: 3, autoEmptyStatus: 1 })).toMatchObject({ phase: 'dockBreak', active: true });
    expect(resolve(6, 6, { taskStatus: 0, autoEmptyStatus: 1 })).toMatchObject({ phase: 'idle', active: true });
    expect(resolve(6, 6, { taskStatus: 0, autoEmptyStatus: 0 })).toMatchObject({ phase: 'idle', active: false });
    expect(resolve(22, 18, { taskStatus: 3, autoEmptyStatus: 3 })).toMatchObject({ phase: 'cleaning', op: Op.Running });
  });

  it('distinguishes a wash trip from a final return before physical state catches up', () => {
    const task = { taskStatus: 3, chargingState: 5 };
    expect(resolve(7, 3, { ...task, selfWashBaseStatus: 3 })).toMatchObject({ phase: 'dockBreak', op: Op.SeekingCharger });
    expect(resolve(7, 3, { ...task, selfWashBaseStatus: 0 })).toMatchObject({ phase: 'returning', run: Run.Idle });
    expect(resolve(10, 6, { ...task, selfWashBaseStatus: 0 })).toMatchObject({ phase: 'dockBreak' });
    expect(resolve(9, 6, { taskStatus: 0, selfWashBaseStatus: 1 })).toMatchObject({ phase: 'idle', op: Op.CleaningMop, active: true });
    expect(resolve(9, 18, { taskStatus: 3, selfWashBaseStatus: 0 })).toMatchObject({ phase: 'cleaning', op: Op.Running });
    expect(resolve(4, 6, { selfWashBaseStatus: 1 })).toMatchObject({ phase: 'failed', op: Op.Error });
  });

  it('reports battery charging independently of dock service', () => {
    expect(resolve(7, 18, { selfWashBaseStatus: 1, chargingState: 1 })).toMatchObject({ phase: 'preparing', op: Op.CleaningMop, charge: BatChargeState.IsCharging });
    expect(resolve(6, 6, { autoEmptyStatus: 1, chargingState: 3, battery: 100 })).toMatchObject({ op: Op.EmptyingDustBin, charge: BatChargeState.IsAtFullCharge });
    expect(resolve(22, 6, { autoEmptyStatus: 0 })).toMatchObject({ op: Op.Charging });
  });

  it('recognizes drying from base status 4.25=2 and robot state 2.1=8 without opening a cycle', () => {
    expect(resolve(6, 6, { selfWashBaseStatus: 2, chargingState: 1 })).toMatchObject({ phase: 'idle', op: Op.Charging, active: true });
    expect(resolve(8, 6, { selfWashBaseStatus: 2, chargingState: 3 })).toMatchObject({ phase: 'idle', op: Op.Docked, active: true });
    expect(resolve(8, 6, { chargingState: 3 })).toMatchObject({ phase: 'idle', op: Op.Docked, active: true });
    expect(resolve(6, 6, { selfWashBaseStatus: 0 })).toMatchObject({ phase: 'idle', active: false });
  });

  it('distinguishes charging, full capacity and missing battery updates', () => {
    expect(resolve(5, 6)).toMatchObject({ charge: BatChargeState.IsCharging });
    expect(resolve(6, 18, { battery: 0 })).toMatchObject({ charge: BatChargeState.IsNotCharging });
    expect(resolve(6, 6, { battery: 0 })).toMatchObject({ charge: undefined });
    expect(resolve(13, 6, { battery: 90, chargingState: 3 })).toMatchObject({ charge: BatChargeState.IsNotCharging });
    expect(resolve(13, 14, { battery: 100 })).toMatchObject({ charge: BatChargeState.IsAtFullCharge });
  });
});
