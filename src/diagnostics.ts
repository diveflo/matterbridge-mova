/**
 * Opt-in MOVA diagnostics. Only selected numeric properties and decoded
 * transitions are safe to include in a trace shared for troubleshooting.
 *
 * @license Apache-2.0
 */

import type { AnsiLogger } from 'matterbridge/logger';

import { MIOT_PROPERTIES } from './constants.js';
import type { RoomTracking } from './types.js';

// Keep experimental addresses out of the normal status decoder and requests.
export const diagnosticProperties = [
  ...Object.values(MIOT_PROPERTIES),
  { siid: 4, piid: 35 }, // Warning candidates
  { siid: 4, piid: 41 },
  { siid: 4, piid: 58 }, // Task type
  { siid: 4, piid: 63 }, // Cleaning progress
  { siid: 4, piid: 64 }, // Drying progress
  { siid: 28, piid: 1 }, // Roller wetness
];
const addresses = new Set(diagnosticProperties.map(({ siid, piid }) => `${siid}.${piid}`));

type PropertySource = 'POLL' | 'MQTT' | 'MQTT-RESULT';
type ChangeSource = PropertySource | 'MAP' | 'MATTER' | 'LINK';

export class MovaDiagnostics {
  private readonly devices = new Map<string, DeviceTrace>();

  constructor(private readonly log: Pick<AnsiLogger, 'info'>) {}

  clear(): void {
    this.devices.clear();
  }

  forDevice(did: string): DeviceTrace {
    let trace = this.devices.get(did);
    if (!trace) {
      trace = new DeviceTrace(this.log, did, this.devices.size + 1);
      this.devices.set(did, trace);
    }
    return trace;
  }
}

export class DeviceTrace {
  private readonly start = performance.now();
  private readonly previous = new Map<string, string>();

  constructor(
    private readonly log: Pick<AnsiLogger, 'info'>,
    private readonly did: string,
    private readonly index: number,
  ) {}

  event(source: ChangeSource | 'CMD' | 'ACK' | 'FAILED' | 'RESULT' | 'COMPLETE', message: string): void {
    const elapsed = ((performance.now() - this.start) / 1000).toFixed(3);
    this.log.info(`[MOVA-DIAG] #${this.index} +${elapsed}s ${source} ${message}`);
  }

  changes(source: ChangeSource, fields: Record<string, string | number | null | undefined>): void {
    const changed: string[] = [];
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined || this.previous.get(key) === String(value)) continue;
      this.previous.set(key, String(value));
      changed.push(`${key}=${value}`);
    }
    if (changed.length) this.event(source, changed.join(' '));
  }

  // Observe the actual reply before partial reports inherit cached values.
  // Never stringify a payload, a text value, a device ID or a vendor error.
  properties(source: PropertySource, input: unknown): void {
    if (source === 'POLL' && input == null) {
      this.changes('POLL', { read: 'failed' });
      return;
    }
    const list = input && typeof input === 'object' && 'result' in input ? input.result : input;
    const fields: Record<string, string> = {};
    if (Array.isArray(list)) {
      for (const item of list) {
        if (!item || !Number.isSafeInteger(item.siid) || !Number.isSafeInteger(item.piid)) continue;
        const key = `${item.siid}.${item.piid}`;
        const did = Number.isSafeInteger(item.did) ? String(item.did) : item.did;
        if (!addresses.has(key) || (did !== undefined && did !== this.did)) continue;
        const { code, value } = item;
        if (item.error != null || (code !== undefined && code !== 0)) {
          fields[key] = Number.isSafeInteger(code) && code !== 0 ? `error(${code})` : 'error';
        } else if (source === 'POLL' && code === undefined) {
          fields[key] = 'no-code';
        } else {
          fields[key] = Number.isSafeInteger(value) || typeof value === 'boolean' ? String(value) : 'invalid';
        }
      }
    }
    if (source === 'POLL') {
      for (const key of addresses) fields[key] ??= 'missing';
      if (this.previous.has('read')) fields.read = 'ok';
    }
    this.changes(source, fields);
  }

  map({ currentArea, completed, pending }: RoomTracking): void {
    this.changes('MAP', { current: currentArea, completed: completed && `[${completed.join(',')}]`, pending: pending && `[${pending.join(',')}]` });
  }
}
