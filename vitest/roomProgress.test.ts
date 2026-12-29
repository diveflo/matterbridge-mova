import { expect, it, vi } from 'vitest';

import { RoomProgress } from '../src/serviceArea.js';
import { MovaState, MovaStatus, MovaFanSpeed, MovaWaterFlow, MovaErrorCode } from '../src/types.js';
import { RvcOperationalStateValue as Operational, RvcRunModeValue as Mode } from '../src/rvcModes.js';

const start = 1_798_000_000_750;
const cleaning = {
  state: MovaState.Paused,
  status: MovaStatus.SegmentCleaning,
  battery: 85,
  errorCode: MovaErrorCode.None,
  fanSpeed: MovaFanSpeed.Standard,
  waterFlow: MovaWaterFlow.Medium,
};
const returning = { ...cleaning, status: MovaStatus.BackHome };
const success = { startedAt: start - 750, outcome: 1 as const, blocked: [] };

function setup(targets = [2, 3]) {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  const tracker = new RoomProgress([1, 2, 3, 4, 5]);
  tracker.start(targets);
  tracker.update(cleaning, Mode.Cleaning, Operational.Running, false, targets);
  const map = (currentArea: number, completed: number[] = [], pending = targets.filter((id) => !completed.includes(id))) =>
    tracker.observeMap({ currentArea, completed, pending, receivedAt: Date.now() });
  const backHome = () => tracker.update(returning, Mode.Idle, Operational.SeekingCharger, false, targets);
  return { clock, tracker, map, backHome };
}

it.each([
  { first: 2, last: 3, delay: 12, age: 1164, trip: 82, outcome: 1 as const, expected: 3 },
  { first: 3, last: 2, delay: 8, age: 636, trip: 86, outcome: 0 as const, expected: 2 },
])('matches the S70 record after a $trip second return trip', ({ first, last, delay, age, trip, outcome, expected }) => {
  const { clock, tracker, map, backHome } = setup([first, last]);
  const eventTime = start + (age + delay) * 1000;
  clock.mockReturnValue(eventTime - trip * 1000);
  map(first);
  map(last, [first]);
  expect(backHome()).toMatchObject({ currentArea: null, progress: [{ status: 3 }, { status: 0 }] });
  for (const crossed of [1, 5, 4]) expect(map(crossed, [first])).toBeUndefined();
  clock.mockReturnValue(eventTime - 2000);
  tracker.update({ ...cleaning, state: MovaState.Charging, status: MovaStatus.Charging }, Mode.Idle, Operational.Charging, false, [first, last]);
  clock.mockReturnValue(eventTime);
  const result = { startedAt: Math.floor(eventTime / 1000) * 1000 - age * 1000, outcome, blocked: [] };
  expect(tracker.applyResult(result)).toMatchObject({
    currentArea: null,
    progress: [
      { areaId: first, status: 3 },
      { areaId: last, status: expected },
    ],
  });
  expect(tracker.applyResult(result)).toBeUndefined();
  expect(map(first, [first, last])).toBeUndefined();
});

it('rejects records from another job, including after a new command, and expires the result window', () => {
  const { clock, tracker, map, backHome } = setup();
  map(2, [3]);
  expect(tracker.applyResult(success)).toBeUndefined();
  clock.mockReturnValue(start + 300_000);
  backHome();
  expect(tracker.applyResult({ ...success, startedAt: start + 250_000 })).toBeUndefined();
  expect(tracker.applyResult({ ...success, startedAt: start - 2000 })).toBeUndefined();
  tracker.start([2, 3]);
  tracker.update(cleaning, Mode.Cleaning, Operational.Running, false, [2, 3]);
  map(3, [2]);
  backHome();
  expect(tracker.applyResult(success)).toBeUndefined();
  clock.mockReturnValue(start + 901_000);
  expect(tracker.applyResult({ ...success, startedAt: start + 300_000 })).toBeUndefined();
  expect(map(1, [2, 3])).toBeUndefined();
  expect(tracker.update(cleaning, Mode.Cleaning, Operational.Running, false, [2, 3])).toMatchObject({ selectedAreas: [], progress: [] });
});

it('accepts a final explicit map after BackHome without activating rooms in transit', () => {
  const { tracker, map, backHome } = setup();
  map(3, [2]);
  backHome();
  expect(map(1, [2, 3])).toMatchObject({ currentArea: null, progress: [{ status: 3 }, { status: 3 }] });
  expect(tracker.applyResult(success)).toMatchObject({ progress: [{ status: 3 }, { status: 3 }] });
});

it('discards the previous result when a new app clean starts during the wait', () => {
  const { clock, tracker, map, backHome } = setup();
  map(2, [3]);
  backHome();
  clock.mockReturnValue(start + 60_000);
  expect(tracker.update(cleaning, Mode.Cleaning, Operational.Running, false, [2, 3])).toMatchObject({ selectedAreas: [], progress: [] });
  map(3, [2]);
  backHome();
  expect(tracker.applyResult(success)).toBeUndefined();
  expect(tracker.applyResult({ ...success, startedAt: success.startedAt + 60_000 })).toMatchObject({ progress: [{ status: 3 }, { status: 3 }] });
});

it('ignores a room first crossed on the return trip, even when it is the only one pending', () => {
  const { tracker, map, backHome } = setup();
  map(2, [2]);
  backHome();
  map(3, [2]);
  expect(tracker.applyResult(success)).toMatchObject({ currentArea: null, progress: [{ status: 3 }, { status: 0 }] });
});

it.each([0, 2, 3] as const)('keeps completed rooms and skips unfinished work on outcome %i', (outcome) => {
  const { tracker, map, backHome } = setup();
  map(3, [2]);
  backHome();
  expect(tracker.applyResult({ ...success, outcome })).toMatchObject({ progress: [{ status: 3 }, { status: 2 }] });
});

it('never promotes an unseen, blocked or ambiguous room on job success', () => {
  const { tracker, map, backHome } = setup([2, 3, 4]);
  map(3, [2]);
  backHome();
  expect(tracker.applyResult(success)).toMatchObject({ progress: [{ status: 3 }, { status: 0 }, { status: 0 }] });
  tracker.start([2, 3, 4]);
  tracker.update(cleaning, Mode.Cleaning, Operational.Running, false, [2, 3, 4]);
  map(3, [2]);
  backHome();
  expect(tracker.applyResult({ ...success, blocked: [3] })).toMatchObject({ progress: [{ status: 3 }, { status: 2 }, { status: 0 }] });
});

it('builds a stable app selection from partial task lists, even when first observed mid-clean', () => {
  vi.spyOn(Date, 'now').mockReturnValue(start);
  const tracker = new RoomProgress([1, 2, 3, 4]);
  tracker.update(cleaning, Mode.Cleaning, Operational.Running, false, []);
  expect(tracker.observeMap({ receivedAt: start - 1, pending: [4] })).toBeUndefined();
  expect(tracker.observeMap({ receivedAt: start, currentArea: 4 })).toMatchObject({ selectedAreas: [], currentArea: 4, progress: [] });
  expect(tracker.observeMap({ receivedAt: start, currentArea: 1, completed: [2, 99], pending: [3, 3, 99] })).toMatchObject({
    selectedAreas: [2, 3],
    progress: [
      { areaId: 2, status: 3 },
      { areaId: 3, status: 0 },
    ],
  });
  expect(tracker.observeMap({ receivedAt: start, currentArea: 3, pending: [] })).toMatchObject({
    selectedAreas: [2, 3],
    progress: [
      { areaId: 2, status: 3 },
      { areaId: 3, status: 1 },
    ],
  });
  tracker.updateRooms([1, 2, 4]);
  expect(tracker.observeMap({ receivedAt: start, currentArea: 4, pending: [3] })).toMatchObject({ selectedAreas: [2], progress: [{ areaId: 2, status: 3 }] });
  expect(tracker.finish(true)).toMatchObject({ selectedAreas: [], progress: [{ areaId: 2, status: 3 }] });
});

it('keeps explicit map targets and drops transit rooms when MOVA confirms a segment clean late', () => {
  vi.spyOn(Date, 'now').mockReturnValue(start);
  const tracker = new RoomProgress([1, 2, 3, 4]);
  tracker.update({ ...cleaning, status: MovaStatus.Sweeping }, Mode.Cleaning, Operational.Running, false, [4]);
  tracker.observeMap({ receivedAt: start, currentArea: 1, pending: [2, 3] });
  expect(tracker.update(cleaning, Mode.Cleaning, Operational.Running, false, [])).toMatchObject({
    selectedAreas: [2, 3],
    currentArea: 1,
    progress: [
      { areaId: 2, status: 0 },
      { areaId: 3, status: 0 },
    ],
  });
  expect(tracker.update({ ...cleaning, currentArea: 4 }, Mode.Cleaning, Operational.Running, false, [])).toMatchObject({
    selectedAreas: [2, 3],
    currentArea: 4,
    progress: [{ status: 0 }, { status: 0 }],
  });
  expect(tracker.finish(true)).toMatchObject({ selectedAreas: [4], progress: [{ status: 2 }, { status: 2 }] });
});

it('never changes Matter targets based on a conflicting map list', () => {
  const { map } = setup([4]);
  const report = map(2, [1], [2, 3]);
  expect(report).not.toHaveProperty('selectedAreas');
  expect(report).toMatchObject({ currentArea: 2, progress: [{ areaId: 4, status: 0 }] });
});
