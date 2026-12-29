/**
 * Bounded MOVA map storage reads.
 *
 * @file mapStorage.ts
 * @license Apache-2.0
 */

import { MAX_MAP_BYTES } from './mapParser.js';

// The response may be chunked or compressed. Enforce the limit on the bytes
// actually delivered by fetch as well as rejecting oversized headers early.
export async function readMapBody(response: Response): Promise<Buffer | undefined> {
  if (!response.body) return;
  if (!response.ok || Number(response.headers.get('content-length')) > MAX_MAP_BYTES) {
    await response.body.cancel();
    return;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > MAX_MAP_BYTES) {
        await reader.cancel();
        return;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export const MAP_METHODS = ['/map', '/seg_inf', '', 'OSS', 'Download'] as const;
export type MapMethod = (typeof MAP_METHODS)[number];

interface MapNotice {
  path: string;
  receivedAt: number;
  signal: AbortSignal;
}

// Run one lookup per device at a time. A path is a mutable slot, so a newer
// notification for the same path still needs a fresh read after this one.
export class MapDownloads {
  private active = new Map<string, { pending?: MapNotice }>();

  async enqueue(did: string, notice: MapNotice, download: (next: MapNotice) => Promise<void>): Promise<void> {
    const active = this.active.get(did);
    if (active) {
      active.pending = notice;
      return;
    }
    const queue: { pending?: MapNotice } = { pending: notice };
    this.active.set(did, queue);
    try {
      while (queue.pending) {
        const next = queue.pending;
        queue.pending = undefined;
        if (!next.signal.aborted) await download(next);
      }
    } finally {
      if (this.active.get(did) === queue) this.active.delete(did);
    }
  }

  clear(): void {
    for (const queue of this.active.values()) queue.pending = undefined;
    this.active.clear();
  }
}
