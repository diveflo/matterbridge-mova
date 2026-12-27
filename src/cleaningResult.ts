/**
 * Decode the room cleaning record from MOVA event 4.1.
 *
 * @file cleaningResult.ts
 * @license Apache-2.0
 */

import { MovaStatus, type RoomCleaningResult } from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decode(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (value.length > 65_536) return;
  try {
    return JSON.parse(value);
  } catch {
    return;
  }
}

function integer(value: unknown): number | undefined {
  if (typeof value === 'string' && /^\d{1,10}$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

// CleaningHistory fields: https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/types.py
export function parseRoomCleaningResult(params: unknown): RoomCleaningResult | undefined {
  const event = decode(Array.isArray(params) ? params[0] : params);
  if (!isRecord(event) || integer(event.siid) !== 4 || integer(event.eiid) !== 1) return;
  const args = decode(event.arguments);
  if (!Array.isArray(args)) return;
  const fields = new Map(args.filter(isRecord).map((arg) => [integer(arg.piid), arg.value ?? arg.val]));
  if (integer(fields.get(1)) !== MovaStatus.SegmentCleaning) return;
  const start = integer(fields.get(8));
  if (!start || start < 0 || start > 0xffffffff) return;
  const raw = fields.get(13);
  const outcome = typeof raw === 'boolean' ? Number(raw) : integer(raw);
  if (outcome !== 0 && outcome !== 1 && outcome !== 2 && outcome !== 3) return;

  const result: RoomCleaningResult = { startedAt: start * 1000, outcome, blocked: [] };
  if (outcome !== 1 || !fields.has(10)) return result;

  // A successful job can still have inaccessible rooms. Do not infer success
  // when supplied details are unreadable or indicate an abnormal end.
  const details = decode(fields.get(10));
  if (!isRecord(details)) return;
  if (details.abnormal_end) {
    const end = decode(details.abnormal_end);
    if (!Array.isArray(end) || (end.length && end[0] !== 0)) return;
  }
  if (details.area_clean_detail) {
    const areas = decode(details.area_clean_detail);
    if (!Array.isArray(areas)) return;
    for (const row of areas) {
      if (!Array.isArray(row)) return;
      const id = integer(row[0]);
      const reason = integer(row[1]);
      if (id === undefined || reason === undefined) return;
      if (reason >= 2) result.blocked.push(id);
    }
  }
  return result;
}
