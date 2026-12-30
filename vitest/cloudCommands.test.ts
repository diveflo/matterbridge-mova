import { describe, expect, it, vi } from 'vitest';

import { MovaCloudProtocol } from '../src/movaCloud.js';
import { type DeviceStatus, MovaCleaningMode, MovaFanSpeed } from '../src/types.js';

// Skip the two-second confirmation intervals. The shutdown tests exercise real timers.
vi.mock('node:timers/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:timers/promises')>()),
  setTimeout: async () => {},
}));

const did = 'vacuum-1';
function report(state: number, status: number): DeviceStatus {
  return { state, status, battery: 70, errorCode: 0, fanSpeed: 1, waterFlow: 1 };
}

function setup() {
  const cloud = new MovaCloudProtocol({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as never);
  const send = vi.spyOn(cloud, 'sendCommand').mockResolvedValue({});
  const poll = vi.spyOn(cloud, 'getDeviceProperties').mockResolvedValue(null);
  return { cloud, send, poll };
}

describe('MOVA command confirmation', () => {
  it.each([
    ['pauseCleaning', 2, 2, report(3, 1)],
    ['resumeCleaning', 2, 1, report(7, 18)],
    ['stopCleaning', 4, 2, report(5, 3)],
    ['goHome', 3, 1, report(5, 3)],
    ['goHome', 3, 1, report(9, 6)],
    ['goHome', 3, 1, report(22, 6)],
  ] as const)('confirms %s only after matching telemetry', async (command, siid, aiid, expected) => {
    const { cloud, send, poll } = setup();
    poll.mockResolvedValueOnce(null).mockResolvedValueOnce(report(4, 12)).mockResolvedValueOnce(expected);
    expect(await cloud[command](did, true)).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith(did, 'action', [siid, aiid, []]);
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it('skips suction for a whole-home mop even if a fan speed is supplied', async () => {
    const { cloud, send } = setup();
    expect(await cloud.startCleaning(did, MovaCleaningMode.MopOnly, MovaFanSpeed.Standard)).toBe(true);
    expect(send.mock.calls).toEqual([
      [did, 'set_properties', [{ siid: 4, piid: 23, value: 1 }]],
      [did, 'action', [2, 1, []]],
    ]);
  });

  it('accepts a mop wash at the start of cleaning', async () => {
    const { cloud, poll } = setup();
    poll.mockResolvedValueOnce({ ...report(9, 18), selfWashBaseStatus: 1 });
    expect(await cloud.startCleaning(did, 1, undefined, true)).toBe(true);
    expect(poll).toHaveBeenCalledOnce();
  });

  it('limits confirmation reads without repeating the action', async () => {
    const { cloud, send, poll } = setup();
    poll.mockResolvedValue(report(6, 6));
    expect(await cloud.resumeCleaning(did, true)).toBe(false);
    expect(send).toHaveBeenCalledOnce();
    expect(poll).toHaveBeenCalledTimes(5);
  });

  it.each(['resumeCleaning', 'goHome', 'stopCleaning', 'locate'] as const)('does not poll for %s by default', async (command) => {
    const { cloud, send, poll } = setup();
    expect(await cloud[command](did)).toBe(true);
    send.mockRejectedValueOnce(new Error('offline'));
    expect(await cloud[command](did)).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    expect(poll).not.toHaveBeenCalled();
  });
});
