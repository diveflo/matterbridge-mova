/**
 * Pure parsing helpers for MOVA map payloads.
 *
 * MOVA maps may be plain JSON, base64-encoded JSON, or nested zlib/base64
 * payloads containing a `seg_inf` object.
 *
 * @file mapParser.ts
 * @license Apache-2.0
 */

import { inflateSync } from 'node:zlib';

import type { RoomInfo, RoomTracking } from './types.js';

const ROOM_TYPE_NAMES: Readonly<Record<number, string>> = {
  0: 'Room',
  1: 'Living Room',
  2: 'Primary Bedroom',
  3: 'Study',
  4: 'Kitchen',
  5: 'Dining Hall',
  6: 'Bathroom',
  7: 'Balcony',
  8: 'Corridor',
  9: 'Utility Room',
  10: 'Closet',
  11: 'Meeting Room',
  12: 'Office',
  13: 'Fitness Area',
  14: 'Recreation Area',
  15: 'Secondary Bedroom',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonRecord(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function findContainingJson(source: string, property: string): Record<string, unknown> | null {
  const propertyIndex = source.indexOf(`"${property}"`);
  if (propertyIndex === -1) return null;

  for (let start = propertyIndex; start >= 0; start--) {
    if (source[start] !== '{') continue;

    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let end = start; end < source.length; end++) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (source[end] === '\\' && inString) {
        escaped = true;
        continue;
      }
      if (source[end] === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;

      if (source[end] === '{') depth++;
      if (source[end] === '}') depth--;
      if (depth !== 0) continue;

      const candidate = source.slice(start, end + 1);
      if (candidate.length >= 50_000 || !candidate.includes(`"${property}"`)) break;

      const parsed = parseJsonRecord(candidate);
      if (parsed) return parsed;
      break;
    }
  }

  return null;
}

// MOVA I/P frames are a little-endian header, a rectangular byte array and a
// JSON tail. The live robot position and the saved room grid can be in separate
// frames. See https://github.com/JustAnotherPU/mova-local-ha/blob/main/docs/ENTITIES.md (section 6).
const HEADER = 27;
const MAX_FRAME = 8 * 1024 * 1024;
export const MAX_MAP_BYTES = MAX_FRAME * 2; // Allow for encoded map payloads.

interface Layer {
  tail: Record<string, unknown>;
  frame?: {
    id: number;
    sequence: number;
    full: boolean;
    x: number;
    y: number;
    angle: number;
    left: number;
    top: number;
    step: number;
    width: number;
    height: number;
    pixels: Buffer;
  };
}

function decodeLayer(input: unknown, marker: 'rism' | 'seg_inf'): Layer | undefined {
  if (Buffer.isBuffer(input) && input.length > MAX_MAP_BYTES) return;
  if (Buffer.isBuffer(input) && input[0] !== 0x78) input = input.toString('utf8');
  if (isRecord(input) && !Buffer.isBuffer(input)) return { tail: input };
  if (!Buffer.isBuffer(input) && typeof input !== 'string') return;
  if (!input.length || input.length > MAX_MAP_BYTES) return;
  if (typeof input === 'string') {
    const json = parseJsonRecord(input);
    if (json) return { tail: json };
    if (input.includes(',')) return; // Unsupported encrypted frame.
  }

  try {
    const bytes = typeof input === 'string' ? Buffer.from(input, 'base64') : input;
    const raw = bytes[0] === 0x78 ? inflateSync(bytes, { maxOutputLength: MAX_FRAME }) : bytes;
    if (raw[0] === 0x7b) {
      const json = parseJsonRecord(raw.toString('utf8'));
      if (json) return { tail: json };
    }
    if (raw.length >= HEADER && (raw[4] === 0x49 || raw[4] === 0x50)) {
      const width = raw.readUInt16LE(19);
      const height = raw.readUInt16LE(21);
      const end = HEADER + width * height;
      if (end > raw.length) return;
      const tailText = raw.toString('utf8', end).replace(/\0+$/, '').trim();
      const tail = tailText ? parseJsonRecord(tailText) : {};
      if (!tail) return;
      return {
        tail,
        frame: {
          id: raw.readUInt16LE(0),
          sequence: raw.readUInt16LE(2),
          full: raw[4] === 0x49,
          x: raw.readInt16LE(5),
          y: raw.readInt16LE(7),
          angle: raw.readInt16LE(9),
          step: raw.readUInt16LE(17),
          width,
          height,
          left: raw.readInt16LE(23),
          top: raw.readInt16LE(25),
          pixels: raw.subarray(HEADER, end),
        },
      };
    }
    const tail = parseJsonRecord(raw.toString('utf8')) ?? findContainingJson(raw.subarray(-50_000).toString('utf8'), marker);
    if (tail) return { tail };
  } catch {
    return;
  }
}

function areaIds(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return;
  // A single item denotes a room. Longer arrays describe zones or coordinates.
  const ids = new Set<number>();
  for (const entry of value) {
    if (Array.isArray(entry) && entry.length === 1 && Number.isSafeInteger(entry[0]) && entry[0] > 0 && entry[0] <= 63) ids.add(entry[0]);
  }
  return [...ids];
}

interface Grid {
  id: number;
  width: number;
  height: number;
  left: number;
  top: number;
  step: number;
  pixels: Buffer;
  layout: 'frame' | 'v3' | 'saved';
}

interface MapUpdate {
  rooms: RoomInfo[];
  tracking?: RoomTracking;
  stale?: boolean;
  hasPosition?: boolean;
  hasRoomGrid?: boolean;
}

function roomGrid({ frame, tail }: Layer): Grid | undefined {
  if (!frame?.full || !frame.step || !frame.pixels.length) return;
  const { id, width, height, step } = frame;
  const origin = tail.origin;
  const [left, top] = Array.isArray(origin) && Number.isSafeInteger(origin[0]) && Number.isSafeInteger(origin[1]) ? origin : [frame.left, frame.top];
  const layout = tail.fsm === 1 ? 'frame' : ['saveMapId', 'cover', 'diff', 'curtain'].some((key) => key in tail) ? 'v3' : 'saved';
  return { id, width, height, step, left, top, layout, pixels: Buffer.from(frame.pixels) };
}

function roomAt(grid: Grid, x: number, y: number): number | null {
  const col = Math.floor((x - grid.left) / grid.step);
  const row = Math.floor((y - grid.top) / grid.step);
  if (col < 0 || row < 0 || col >= grid.width || row >= grid.height) return null;
  const pixel = grid.pixels[row * grid.width + col];
  if (grid.layout === 'frame') {
    const id = pixel >> 2;
    return id > 0 && id <= 60 ? id : null;
  }
  if (grid.layout === 'v3') {
    const id = pixel & 31;
    return id > 0 && id < 31 && (pixel & 96) !== 96 ? id : null;
  }
  return pixel & 63 || null;
}

function parseSegmentInfo(value: unknown): RoomInfo[] {
  if (!isRecord(value)) return [];

  const rooms: RoomInfo[] = [];
  const typeCounters = new Map<number, number>();

  for (const [segmentId, segmentValue] of Object.entries(value)) {
    const id = Number.parseInt(segmentId, 10);
    if (!Number.isInteger(id) || !isRecord(segmentValue)) continue;

    const roomType = typeof segmentValue.type === 'number' ? segmentValue.type : 0;
    let name: string | undefined;

    if (typeof segmentValue.name === 'string' && segmentValue.name.length > 0) {
      const decoded = Buffer.from(segmentValue.name, 'base64').toString('utf-8').trim();
      if (decoded.length > 0) name = decoded;
    }

    if (!name) {
      const count = (typeCounters.get(roomType) ?? 0) + 1;
      typeCounters.set(roomType, count);
      const typeName = ROOM_TYPE_NAMES[roomType] ?? 'Room';
      name = count === 1 ? typeName : `${typeName} ${count}`;
    }

    rooms.push({ id, name, roomType });
  }

  return rooms;
}

/** One reader per vacuum. Keep the saved grid in memory for position-only P frames. */
export class MovaMapReader {
  private grid?: Grid;
  private session?: number;
  private lastFrame?: { id: number; sequence: number };
  private lastReceivedAt = -1;

  read(input: unknown, receivedAt?: number): MapUpdate | undefined {
    const live = decodeLayer(input, 'rism');
    if (!live) return;
    const { frame, tail } = live;
    if (receivedAt !== undefined) {
      // The /0 and /1 object downloads can finish in reverse order.
      if (receivedAt < this.lastReceivedAt) return { rooms: [], stale: true };
      if (frame && this.lastFrame?.id === frame.id) {
        const distance = (frame.sequence - this.lastFrame.sequence) & 0xffff;
        if (distance === 0 || distance > 0x7fff) return { rooms: [], stale: true };
      }
      if (frame) this.lastFrame = { id: frame.id, sequence: frame.sequence };
      this.lastReceivedAt = receivedAt;
    }

    const saved = decodeLayer(tail.rism, 'seg_inf');
    const rooms = parseSegmentInfo(tail.seg_inf ?? saved?.tail.seg_inf);
    // An occupancy/delta image is not a room grid. Prefer the embedded saved map.
    const grid = saved ? roomGrid(saved) : tail.seg_inf ? roomGrid(live) : undefined;
    if (grid) {
      this.grid = grid;
      this.session = frame?.id;
    }
    if (receivedAt === undefined) return { rooms };

    const completed = areaIds(tail.combinecleanedarea);
    const pending = areaIds(tail.combinenotcleanedarea);
    if (!frame && !completed && !pending) return { rooms };
    const tracking: RoomTracking = { receivedAt, completed, pending };
    if (frame) {
      const usable = !tail.nr && frame.angle !== 32767 && frame.x !== 32767 && frame.y !== 32767;
      const sameMap = tail.curid === undefined ? frame.id === this.session : Number(tail.curid) === this.grid?.id;
      if (sameMap && this.grid) tracking.currentArea = usable ? roomAt(this.grid, frame.x, frame.y) : null;
      else if (this.grid) tracking.currentArea = null;
      return { rooms, tracking, hasPosition: usable, hasRoomGrid: sameMap && !!this.grid };
    }
    return { rooms, tracking };
  }
}

/** Parse room definitions from any supported MOVA map representation. */
export function parseRoomsFromMapData(mapData: unknown): RoomInfo[] {
  return new MovaMapReader().read(mapData)?.rooms ?? [];
}
