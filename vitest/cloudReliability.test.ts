import { afterEach, describe, expect, it, vi } from 'vitest';

import { MovaCloudProtocol } from '../src/movaCloud.js';
import { MovaCleaningMode, MovaFanSpeed } from '../src/types.js';

const did = 'vacuum-1';
const prop = (siid: number, piid: number, value: unknown, code = 0) => ({ siid, piid, value, code });
const reply = (result: unknown, id = 1) => Response.json({ code: 0, data: { id, result } });
const login = () => Response.json({ access_token: 'test', expires_in: 3600, uid: 'user' });
function setup() {
  const cloud = new MovaCloudProtocol({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as never);
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  return { cloud, fetch };
}
async function loggedIn() {
  const { cloud, fetch } = setup();
  fetch.mockResolvedValueOnce(login());
  await cloud.login('test', 'password', 'eu');
  fetch.mockClear();
  const publish = vi.fn();
  cloud.onDeviceStatus(did, publish);
  const mqtt = (...params: unknown[]) => (cloud as any).handleMqttMessage(did, '', JSON.stringify({ data: { method: 'properties_changed', params } }));
  return { cloud, fetch, publish, mqtt };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('device acknowledgments', () => {
  it('accepts S70 setup and action replies with successful nested results', async () => {
    const { cloud, fetch, mqtt } = await loggedIn();
    fetch
      .mockResolvedValueOnce(reply([{ did, siid: 4, piid: 23, code: 0 }]))
      .mockResolvedValueOnce(reply([{ did, siid: 4, piid: 4, code: 0 }], 2))
      .mockResolvedValueOnce(reply({ did, siid: 4, aiid: 1, out: [], code: 0 }, 3));
    mqtt(prop(2, 1, 6), prop(4, 4, MovaFanSpeed.Max));
    expect(await cloud.cleanRooms(did, [2, 3], 1, MovaCleaningMode.VacuumAndMop, MovaFanSpeed.Standard)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
    const commands = fetch.mock.calls.map(([, options]) => JSON.parse(String(options?.body)).data);
    expect(commands).toEqual([
      { did, id: 1, method: 'set_properties', params: [{ did, siid: 4, piid: 23, value: 0 }] },
      { did, id: 2, method: 'set_properties', params: [{ did, siid: 4, piid: 4, value: 1 }] },
      {
        did,
        id: 3,
        method: 'action',
        params: {
          did,
          siid: 4,
          aiid: 1,
          in: [
            { piid: 1, value: 18 },
            {
              piid: 10,
              value: JSON.stringify({
                selects: [
                  [2, 1, 1, 2, 1],
                  [3, 1, 1, 2, 2],
                ],
              }),
            },
          ],
        },
      },
    ]);
  });

  it.each([MovaFanSpeed.Max, MovaFanSpeed.Quiet, undefined])('keeps suction in the mop-only room tuple without writing 4.4 (reported=%s)', async (reported) => {
    const { cloud, fetch, mqtt } = await loggedIn();
    mqtt(prop(2, 1, 6), prop(4, 1, 6));
    if (reported !== undefined) mqtt(prop(4, 4, reported));
    mqtt(prop(3, 1, 85), prop(4, 4, 99));
    fetch.mockResolvedValueOnce(reply([{ did, siid: 4, piid: 23, code: 0 }])).mockResolvedValueOnce(reply({ did, siid: 4, aiid: 1, code: 0 }, 2));
    expect(await cloud.cleanRooms(did, [3], 1, MovaCleaningMode.MopOnly)).toBe(true);
    const commands = fetch.mock.calls.map(([, options]) => JSON.parse(String(options?.body)).data);
    expect(commands).toEqual([
      { did, id: 1, method: 'set_properties', params: [{ did, siid: 4, piid: 23, value: 1 }] },
      {
        did,
        id: 2,
        method: 'action',
        params: {
          did,
          siid: 4,
          aiid: 1,
          in: [
            { piid: 1, value: 18 },
            { piid: 10, value: JSON.stringify({ selects: [[3, 1, reported ?? MovaFanSpeed.Standard, 2, 1]] }) },
          ],
        },
      },
    ]);
  });
  it.each([
    { result: { code: -1 } },
    { result: { code: 0, did: 'other' } },
    { result: { code: 0, siid: 4, aiid: 1 } },
    { result: { out: [] } },
    { result: undefined },
    { result: { code: 0 }, error: { code: -1 } },
    { id: 99, result: { code: 0 } },
  ])('does not confirm a rejected, missing or mismatched Stop reply %j', async (data) => {
    const { cloud, fetch } = await loggedIn();
    fetch.mockResolvedValueOnce(Response.json({ code: 0, data }));
    expect(await cloud.stopCleaning(did)).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });
  it.each([[], [{ siid: 4, piid: 23, code: -1 }], [{ siid: 4, piid: 4, code: 0 }]].map((result) => ({ result })))(
    'stops before starting when mode setup is unconfirmed %j',
    async ({ result }) => {
      const { cloud, fetch } = await loggedIn();
      fetch.mockResolvedValueOnce(reply(result));
      expect(await cloud.startCleaning(did, MovaCleaningMode.MopOnly)).toBe(false);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );
  it('does not start room cleaning when only the suction write fails', async () => {
    const { cloud, fetch } = await loggedIn();
    fetch.mockResolvedValueOnce(Response.json({ code: 0, data: [{ siid: 4, piid: 23, code: 0 }] })).mockResolvedValueOnce(reply([{ siid: 4, piid: 4, code: -1 }], 2));
    expect(await cloud.cleanRooms(did, [1], 1, MovaCleaningMode.VacuumAndMop, MovaFanSpeed.Standard)).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('requires an acknowledgment for every property, in any order', async () => {
    const { cloud, fetch } = await loggedIn();
    const writes = [prop(4, 23, 1), prop(4, 4, 2)];
    fetch
      .mockResolvedValueOnce(reply([writes[1], writes[0]]))
      .mockResolvedValueOnce(reply([writes[0], writes[0]], 2))
      .mockResolvedValueOnce(reply([writes[0], prop(4, 4, 2, -1)], 3));
    await expect(cloud.sendCommand(did, 'set_properties', writes)).resolves.toBeDefined();
    await expect(cloud.sendCommand(did, 'set_properties', writes)).rejects.toThrow();
    await expect(cloud.sendCommand(did, 'set_properties', writes)).rejects.toThrow();
  });
});

describe('status ordering and partial properties', () => {
  it('discards an old charging poll before it can leak into the next battery update', async () => {
    const { cloud, fetch, mqtt, publish } = await loggedIn();
    fetch.mockResolvedValueOnce(reply([prop(2, 1, 6), prop(4, 1, 6)]));
    const poll = cloud.getDeviceProperties(did);
    await Promise.resolve();
    expect(fetch).toHaveBeenCalledOnce();
    mqtt(prop(2, 1, 1), prop(4, 1, 18));
    expect(await poll).toBeNull();
    mqtt(prop(3, 1, 92));
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ state: 1, status: 18, battery: 92 }));
  });
  it('never applies an older poll that finishes after a newer one for the same robot', async () => {
    const { cloud, fetch, mqtt, publish } = await loggedIn();
    let finish!: (response: Response) => void;
    fetch
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce(reply([prop(2, 1, 1), prop(4, 1, 18)], 2));
    const old = cloud.getDeviceProperties(did);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(await cloud.getDeviceProperties(did)).toMatchObject({ state: 1, status: 18 });
    finish(reply([prop(2, 1, 6), prop(4, 1, 6)]));
    expect(await old).toBeNull();
    mqtt(prop(3, 1, 84));
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ state: 1, status: 18, battery: 84 }));
  });

  it('keeps new activity and fault when a partial poll contains failures or malformed values', async () => {
    const { cloud, fetch, mqtt, publish } = await loggedIn();
    mqtt(prop(2, 1, 1), prop(4, 1, 18), prop(2, 2, 14), prop(4, 23, 1), prop(4, 4, 2), prop(4, 7, 3));
    fetch
      .mockResolvedValueOnce(reply([prop(3, 1, 86), prop(2, 1, 6, -1), prop(4, 1, null), prop(2, 2, 0, -1), prop(4, 23, 999), prop(4, 4, 'bad'), null]))
      .mockResolvedValueOnce(reply([prop(2, 2, 0)], 2));
    const kept = { state: 1, status: 18, battery: 86, errorCode: 14, cleaningMode: 1, fanSpeed: 2, taskStatus: 3 };
    expect(await cloud.getDeviceProperties(did)).toMatchObject(kept);
    mqtt(prop(2, 2, 0, -1), prop(3, 1, 101), prop(4, 1, 'bad'));
    expect(publish).toHaveBeenCalledOnce();
    expect(await cloud.getDeviceProperties(did)).toMatchObject({ ...kept, errorCode: 0 });
  });
  it('merges task and dock reports, retaining missing or invalid fields and accepting explicit zeros', async () => {
    const { cloud, fetch, mqtt, publish } = await loggedIn();
    mqtt(prop(2, 1, 1), prop(4, 1, 18), prop(4, 7, 3), prop(4, 17, 1), prop(28, 47, 90));
    mqtt(prop(3, 2, 1), prop(4, 25, 2), prop(15, 5, 1));
    const previous = { taskStatus: 3, cleaningPaused: 1, chargingState: 1, selfWashBaseStatus: 2, autoEmptyStatus: 1, batteryChargeLevel: 90 };
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining(previous));
    mqtt(prop(5, 1, 1), prop(5, 2, '12:00'), prop(9, 1, 287), prop(9, 2, 95), prop(9, 3, 1));
    expect(publish).toHaveBeenCalledTimes(2);
    fetch.mockResolvedValueOnce(reply([prop(3, 1, 75), prop(4, 7, 0, -1), prop(4, 17, 2), prop(15, 5, -1), prop(28, 47, 101)]));
    expect(await cloud.getDeviceProperties(did)).toMatchObject({ ...previous, battery: 75 });
    mqtt(prop(4, 7, 0), prop(4, 17, 0), prop(4, 25, 0), prop(15, 5, 0), prop(28, 47, 0));
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ ...previous, taskStatus: 0, cleaningPaused: 0, selfWashBaseStatus: 0, autoEmptyStatus: 0 }));
  });

  it('ignores empty reads, unrelated map packets and failed properties', async () => {
    const { cloud, fetch, mqtt } = await loggedIn();
    fetch
      .mockResolvedValueOnce(reply([]))
      .mockResolvedValueOnce(reply([prop(3, 1, 76, -1)], 2))
      .mockResolvedValueOnce(reply([prop(4, 1, 18)], 3));
    expect(await cloud.getDeviceProperties(did)).toBeNull();
    expect(await cloud.getDeviceProperties(did)).toBeNull();
    const poll = cloud.getDeviceProperties(did);
    mqtt(prop(6, 2, 'no map'));
    expect(await poll).toMatchObject({ status: 18 });
  });
  it('discards a poll superseded by a command, without disturbing another device', async () => {
    const { cloud, fetch, mqtt, publish } = await loggedIn();
    mqtt(prop(2, 1, 1), prop(4, 1, 18));
    fetch.mockImplementation(async (_url, options) => {
      const { id, data } = JSON.parse(String(options?.body));
      return reply(data.method === 'action' ? { code: 0 } : [prop(2, 1, 6), prop(4, 1, 6)], id);
    });
    const first = cloud.getDeviceProperties(did);
    const second = cloud.getDeviceProperties('vacuum-2');
    expect(await cloud.pauseCleaning(did)).toBe(true);
    expect(await first).toBeNull();
    expect(await second).toMatchObject({ state: 6, status: 6 });
    mqtt(prop(3, 1, 40));
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ state: 1, status: 18 }));
  });
});

// Simulate fetch observing a real abort signal, without waiting for a network timeout.
function stalled(_url: unknown, options?: RequestInit): Promise<Response> {
  const signal = options?.signal;
  if (!signal) throw new Error('Missing cancellation signal');
  return new Promise((_resolve, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

describe('cloud request lifetime', () => {
  it('bounds a stalled login and permits the next login', async () => {
    const { cloud, fetch } = setup();
    const timeout = new AbortController();
    const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal);
    fetch.mockImplementationOnce(stalled).mockResolvedValueOnce(login());
    const pending = cloud.login('user', 'password', 'eu');
    expect(deadline).toHaveBeenCalledWith(15_000);
    timeout.abort();
    expect((await pending).success).toBe(false);
    expect((await cloud.login('user', 'password', 'eu')).success).toBe(true);
  });

  it('cancels stalled reads and actions on shutdown and starts cleanly after login', async () => {
    const { cloud, fetch } = await loggedIn();
    fetch.mockImplementation(stalled);
    const poll = cloud.getDeviceProperties(did);
    const stop = cloud.stopCleaning('vacuum-2');
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await cloud.disconnect();
    expect(await poll).toBeNull();
    expect(await stop).toBe(false);
    expect(fetch.mock.calls.every(([, options]) => options?.signal?.aborted)).toBe(true);
    fetch.mockResolvedValueOnce(login()).mockResolvedValueOnce(reply({ code: 0 }, 3));
    expect((await cloud.login('test', 'password', 'eu')).success).toBe(true);
    expect(await cloud.pauseCleaning(did)).toBe(true);
  });

  it('drops a late authentication response after shutdown', async () => {
    const { cloud, fetch } = setup();
    fetch.mockResolvedValueOnce(login());
    const pending = cloud.login('user', 'password', 'eu');
    await cloud.disconnect();
    expect((await pending).success).toBe(false);
    expect(await cloud.pauseCleaning(did)).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('cancels a stalled map download without launching more fallbacks', async () => {
    const { cloud, fetch } = await loggedIn();
    (cloud as any).deviceOwnerIds.set(did, 'owner');
    (cloud as any).deviceModels.set(did, 'robot');
    fetch.mockImplementation(async (url, opts) =>
      String(url) === 'https://example.invalid/map' ? stalled(url, opts) : Response.json({ code: 0, data: 'https://example.invalid/map' }),
    );
    const map = cloud.tryFetchMapOnStartup(did);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(5));
    const signals = fetch.mock.calls.map(([, options]) => options?.signal);
    expect(new Set(signals).size).toBe(1);
    await cloud.disconnect();
    expect(await map).toBe(false);
    expect(signals[0]?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it('aborts retry backoff when a deadline expires', async () => {
    const { cloud, fetch } = await loggedIn();
    const timeout = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal);
    fetch.mockRejectedValueOnce(new Error('offline'));
    const poll = cloud.getDeviceProperties(did);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    timeout.abort();
    expect(await poll).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('aborts a confirmation wait without reporting success or polling after shutdown', async () => {
    const { cloud, fetch } = await loggedIn();
    fetch.mockResolvedValueOnce(reply({ code: 0 }));
    const pending = cloud.stopCleaning(did, true);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await cloud.disconnect();
    expect(await pending).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe('cloud transport', () => {
  it.each(['dropped', 'malformed', '503'])('does not repeat an action after a %s response', async (failure) => {
    const { cloud, fetch } = await loggedIn();
    if (failure === 'dropped') fetch.mockRejectedValueOnce(new Error('lost response'));
    else fetch.mockResolvedValueOnce(failure === '503' ? new Response('', { status: 503 }) : new Response('not json'));
    fetch.mockResolvedValueOnce(reply({ code: 0 }));
    expect(await cloud.startCleaning(did)).toBe(false);
    expect(fetch.mock.calls[0][1]?.redirect).toBe('error');
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('does not replay a write after a network error', async () => {
    const { cloud, fetch } = await loggedIn();
    fetch.mockRejectedValueOnce(new Error('lost response')).mockResolvedValueOnce(reply([prop(4, 23, 1)]));
    await expect(cloud.setCleaningMode(did, 1)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('still retries safe reads after a transient error', async () => {
    const { cloud, fetch } = await loggedIn();
    fetch.mockResolvedValueOnce(new Response('', { status: 503 })).mockResolvedValueOnce(reply([prop(4, 1, 18)]));
    expect(await cloud.getDeviceProperties(did)).toMatchObject({ status: 18 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
