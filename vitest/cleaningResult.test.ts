import { expect, it } from 'vitest';

import { parseRoomCleaningResult } from '../src/cleaningResult.js';

const start = 1_798_000_000;
function event(outcome: unknown, details?: unknown, startedAt: unknown = start, status = 18) {
  const args = [
    { piid: 1, value: status },
    { piid: 8, value: startedAt },
    { piid: 13, value: outcome },
  ];
  if (details !== undefined) args.push({ piid: 10, value: details });
  return { siid: 4, eiid: 1, arguments: args };
}

it.each([0, 1, 2, 3])('reads segment outcome %i and converts seconds to milliseconds', (outcome) => {
  expect(parseRoomCleaningResult(event(outcome))).toEqual({ startedAt: start * 1000, outcome, blocked: [] });
});

it('reads nested details without treating every area as blocked', () => {
  const details = JSON.stringify({ abnormal_end: '[0]', area_clean_detail: '[[3,3,12,10],[2,0],[1,5]]' });
  expect(parseRoomCleaningResult([event(true, details)])).toEqual({ startedAt: start * 1000, outcome: 1, blocked: [3, 1] });
  const args = event('0').arguments.map(({ piid, value }) => ({ piid: String(piid), val: value }));
  expect(parseRoomCleaningResult({ siid: '4', eiid: '1', arguments: JSON.stringify(args) })).toMatchObject({ outcome: 0 });
});

it('ignores unrelated events, invalid times, unknown outcomes and unsafe success records', () => {
  for (const invalid of [
    null,
    {},
    { ...event(1), siid: 2 },
    { ...event(1), eiid: 4 },
    { ...event(1), arguments: {} },
    event(1, undefined, start, 2),
    event(1, undefined, 0),
    event(1, undefined, -1),
    event(1, undefined, start * 1000),
    event(1, undefined, null),
    event(undefined),
    event(''),
    event(4),
    event(null),
    event(1, '{'),
    event(1, ' '.repeat(65537)),
    event(1, { abnormal_end: '[12]' }),
    event(1, { abnormal_end: 'bad' }),
    event(1, { area_clean_detail: 'bad' }),
    event(1, { area_clean_detail: [null] }),
    event(1, { area_clean_detail: [[2]] }),
  ])
    expect(parseRoomCleaningResult(invalid)).toBeUndefined();
});
