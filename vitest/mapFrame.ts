import { deflateSync } from 'node:zlib';

interface Options {
  mapId?: number;
  sequence?: number;
  type?: 'I' | 'P';
  x?: number;
  y?: number;
  pixels?: number[];
  tail?: Record<string, unknown>;
}

// Synthetic 2x2 grid with a negative origin. No real floor plan data.
export function frame({ mapId = 7, sequence = 1, type = 'I', x = -25, y = 25, pixels = [0, 0, 3, 2], tail = {} }: Options = {}) {
  const header = Buffer.alloc(27);
  header.writeUInt16LE(mapId, 0);
  header.writeUInt16LE(sequence, 2);
  header.write(type, 4);
  header.writeInt16LE(x, 5);
  header.writeInt16LE(y, 7);
  header.writeUInt16LE(50, 17);
  header.writeUInt16LE(pixels.length ? 2 : 0, 19);
  header.writeUInt16LE(pixels.length ? 2 : 0, 21);
  header.writeInt16LE(-50, 23);
  header.writeInt16LE(-50, 25);
  return deflateSync(Buffer.concat([header, Buffer.from(pixels), Buffer.from(JSON.stringify(tail))])).toString('base64url');
}

export const savedMap = frame({ tail: { seg_inf: { '1': { type: 8 }, '2': { type: 15 }, '3': { type: 6 } } } });
