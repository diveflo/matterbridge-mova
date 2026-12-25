import { deflateSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { MovaMapReader, parseRoomsFromMapData } from '../src/mapParser.js';

import { frame, savedMap } from './mapFrame.js';

function compressedBase64(value: string | Buffer): string {
  return deflateSync(value).toString('base64');
}

describe('MOVA map parser formats', () => {
  it('parses plain JSON and ignores invalid segment records', () => {
    const payload = JSON.stringify({
      seg_inf: {
        '1': { type: 99, name: '' },
        'invalid': { type: 4 },
        '2': null,
      },
    });

    expect(parseRoomsFromMapData(payload)).toEqual([{ id: 1, name: 'Room', roomType: 99 }]);
    expect(parseRoomsFromMapData([])).toEqual([]);
    expect(parseRoomsFromMapData('')).toEqual([]);
    expect(parseRoomsFromMapData(JSON.stringify([]))).toEqual([]);
  });

  it('parses directly compressed JSON maps', () => {
    const payload = compressedBase64(JSON.stringify({ seg_inf: { '3': { type: 6 } } }));

    expect(parseRoomsFromMapData(payload)).toEqual([{ id: 3, name: 'Bathroom', roomType: 6 }]);
  });

  it('parses JSON and compressed nested rism payloads', () => {
    const segmentInfo = { seg_inf: { '4': { type: 7 } } };
    const jsonRism = Buffer.from(JSON.stringify(segmentInfo)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
    const compressedRism = compressedBase64(JSON.stringify(segmentInfo));

    expect(parseRoomsFromMapData({ rism: jsonRism })).toEqual([{ id: 4, name: 'Balcony', roomType: 7 }]);
    expect(parseRoomsFromMapData({ rism: compressedRism })).toEqual([{ id: 4, name: 'Balcony', roomType: 7 }]);
  });

  it('extracts embedded JSON from noisy compressed map layers', () => {
    const rism = Buffer.from(JSON.stringify({ seg_inf: { '5': { type: 8 } } })).toString('base64');
    const outerPayload = compressedBase64(Buffer.concat([Buffer.alloc(1_200, 0), Buffer.from(JSON.stringify({ rism }))]));
    const embeddedRism = compressedBase64(`binary-prefix ${JSON.stringify({ note: 'escaped "} brace', seg_inf: { '6': { type: 9 } } })} trailing-data`);

    expect(parseRoomsFromMapData(outerPayload)).toEqual([{ id: 5, name: 'Corridor', roomType: 8 }]);
    expect(parseRoomsFromMapData({ rism: embeddedRism })).toEqual([{ id: 6, name: 'Utility Room', roomType: 9 }]);
  });

  it('returns an empty room list for incomplete and corrupt encoded payloads', () => {
    const corruptZlib = Buffer.from([0x78, 0x00]).toString('base64');

    expect(parseRoomsFromMapData(corruptZlib)).toEqual([]);
    expect(parseRoomsFromMapData({ rism: corruptZlib })).toEqual([]);
    expect(parseRoomsFromMapData({ rism: 42 })).toEqual([]);
    expect(parseRoomsFromMapData({ other: 'data' })).toEqual([]);
    expect(parseRoomsFromMapData({ seg_inf: [] })).toEqual([]);
  });
});

describe('MOVA live room tracking', () => {
  it('uses the live position with the embedded grid, then handles position-only delta frames', () => {
    const reader = new MovaMapReader();
    const first = frame({ mapId: 90, pixels: [0, 0, 0, 0], tail: { rism: savedMap, curid: '7', combinenotcleanedarea: [[3], [2]] } });
    expect(reader.read(Buffer.from(first), 10)).toMatchObject({
      rooms: [{ id: 1 }, { id: 2 }, { id: 3 }],
      tracking: { receivedAt: 10, currentArea: 3, pending: [3, 2] },
    });
    const second = frame({
      mapId: 90,
      type: 'P',
      sequence: 2,
      pixels: [],
      x: 25,
      tail: { combinecleanedarea: [[3], [3], [1, 2, 3, 4], ['5'], [0]], combinenotcleanedarea: [[2]] },
    });
    expect(reader.read(Buffer.from(second, 'base64url'), 20)).toMatchObject({ rooms: [], tracking: { currentArea: 2, completed: [3], pending: [2] } });
    expect(reader.read(second, 21)?.stale).toBe(true);
    expect(reader.read(first, 22)?.stale).toBe(true);
    expect(reader.read(frame({ mapId: 14 }), 19)?.stale).toBe(true);
  });

  it('uses startup frames for room geometry only and rejects coordinates from another map', () => {
    const reader = new MovaMapReader();
    expect(reader.read(savedMap)?.tracking).toBeUndefined();
    expect(reader.read(frame({ type: 'P', mapId: 8, tail: { curid: '7' } }), 1)?.tracking?.currentArea).toBe(3);
    expect(reader.read(frame({ type: 'P', mapId: 9, tail: { curid: 20 } }), 2)?.tracking?.currentArea).toBeNull();
    expect(reader.read(frame({ type: 'P', mapId: 10 }), 3)?.tracking?.currentArea).toBeNull();
  });

  it.each([
    [{ fsm: 1 }, 3 << 2, 3],
    [{ fsm: 1 }, 62 << 2, null],
    [{ cover: 1 }, 0x80 | 3, 3],
    [{ diff: [] }, 0x60 | 2, null],
    [{}, 0x40 | 3, 3],
    [{}, 0, null],
    [{ nr: 1 }, 3, null],
    [{ origin: [0, 0] }, 3, null],
  ] as const)('reads layout %j and pixel %i', (tail, pixel, expected) => {
    const map = frame({ tail: { ...tail, seg_inf: { 3: {} } }, pixels: [0, 0, pixel, 0] });
    expect(new MovaMapReader().read(map, 1)?.tracking?.currentArea).toBe(expected);
  });

  it('accepts completion-only frames, ignores unavailable positions and rejects malformed frames', () => {
    const reader = new MovaMapReader();
    expect(reader.read({ combinecleanedarea: [[3]] }, 10)?.tracking).toEqual({ receivedAt: 10, completed: [3] });
    expect(reader.read(frame({ x: 32767, tail: { rism: savedMap } }), 11)?.tracking?.currentArea).toBeNull();
    expect(reader.read(frame({ x: 125, sequence: 2, type: 'P' }), 12)?.tracking?.currentArea).toBeNull();
    expect(reader.read(savedMap + ',unavailable', 13)).toBeUndefined();
    const raw = Buffer.alloc(27);
    raw[4] = 0x49;
    raw.writeUInt32LE(0xffffffff, 19);
    expect(reader.read(compressedBase64(raw), 13)).toBeUndefined();
    raw.writeUInt32LE(0, 19);
    expect(reader.read(compressedBase64(Buffer.concat([raw, Buffer.from('bad')])), 14)).toBeUndefined();
  });
});
