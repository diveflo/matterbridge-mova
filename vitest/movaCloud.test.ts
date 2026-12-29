import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { MIOT_ACTIONS, MIOT_ACTION_PARAMS, MIOT_PROPERTIES, MOVA_DEVICE_LIST_ENDPOINT, MOVA_STATUS_VALUES } from '../src/constants.js';
import { MovaCloudProtocol } from '../src/movaCloud.js';
import { parseRoomsFromMapData } from '../src/mapParser.js';
import { MovaCleaningMode, MovaErrorCode, MovaFanSpeed, MovaState, MovaStatus, MovaWaterFlow } from '../src/types.js';

const connect = vi.hoisted(() => vi.fn());
vi.mock('mqtt', () => ({ connect }));

function createLog() {
  return {
    fatal: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    notice: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  };
}

function createCloud() {
  return new MovaCloudProtocol(createLog() as never);
}

function prop(siid: number, piid: number, value: unknown, code = 0) {
  return { siid, piid, value, code };
}

describe('MOVA cloud response parsing', () => {
  it('discovers only supported MOVA vacuums and preserves cloud metadata needed later', async () => {
    const cloud = createCloud();
    const apiCall = vi
      .fn()
      .mockResolvedValueOnce({ code: 0, data: { page: {} } })
      .mockResolvedValueOnce({
        code: 0,
        data: {
          page: {
            records: [
              {
                did: 'vacuum-1',
                model: 'mova.vacuum.s70',
                mac: '00:11:22:33:44:55',
                localip: '192.168.1.5',
                online: true,
                masterUid: 'owner-1',
                bindDomain: 'us.iot.mova-tech.com',
                property: 'primary',
                customName: 'Downstairs',
              },
              {
                did: 'lamp-1',
                model: 'mova.light.foo',
                mac: 'aa:bb:cc:dd:ee:ff',
                online: true,
                masterUid: 'owner-2',
              },
            ],
          },
        },
      });
    (cloud as any).apiCall = apiCall;

    const devices = await cloud.getDevices();

    expect(apiCall).toHaveBeenNthCalledWith(1, MOVA_DEVICE_LIST_ENDPOINT, 'read', { page: 1, pageSize: 100 }, expect.any(AbortSignal));
    expect(apiCall).toHaveBeenNthCalledWith(2, MOVA_DEVICE_LIST_ENDPOINT, 'read', undefined, apiCall.mock.calls[0][3]);
    expect(devices).toEqual([
      {
        did: 'vacuum-1',
        name: 'Downstairs',
        model: 'mova.vacuum.s70',
        mac: '00:11:22:33:44:55',
        localIp: '192.168.1.5',
        online: true,
        ownerId: 'owner-1',
        bindDomain: 'us.iot.mova-tech.com',
        property: 'primary',
      },
    ]);
  });

  it('parses wrapped get_properties responses into a complete DeviceStatus', async () => {
    const cloud = createCloud();
    (cloud as any).sendCloudCommand = vi.fn(async () => ({
      result: [
        prop(MIOT_PROPERTIES.operatingMode.siid, MIOT_PROPERTIES.operatingMode.piid, MovaState.Cleaning),
        prop(MIOT_PROPERTIES.deviceStatus.siid, MIOT_PROPERTIES.deviceStatus.piid, MovaStatus.Sweeping),
        prop(MIOT_PROPERTIES.batteryLevel.siid, MIOT_PROPERTIES.batteryLevel.piid, 81),
        prop(MIOT_PROPERTIES.suctionLevel.siid, MIOT_PROPERTIES.suctionLevel.piid, MovaFanSpeed.Max),
        prop(MIOT_PROPERTIES.waterFlow.siid, MIOT_PROPERTIES.waterFlow.piid, MovaWaterFlow.High),
        prop(MIOT_PROPERTIES.cleaningMode.siid, MIOT_PROPERTIES.cleaningMode.piid, MovaCleaningMode.Sweeping),
        prop(MIOT_PROPERTIES.deviceFault.siid, MIOT_PROPERTIES.deviceFault.piid, MovaErrorCode.None),
        prop(MIOT_PROPERTIES.waterTankInstalled.siid, MIOT_PROPERTIES.waterTankInstalled.piid, 1),
        prop(MIOT_PROPERTIES.mopPadInstalled.siid, MIOT_PROPERTIES.mopPadInstalled.piid, 0),
        prop(MIOT_PROPERTIES.dustCollectionStatus.siid, MIOT_PROPERTIES.dustCollectionStatus.piid, 2),
        prop(MIOT_PROPERTIES.cleanWaterTankStatus.siid, MIOT_PROPERTIES.cleanWaterTankStatus.piid, 3),
        prop(MIOT_PROPERTIES.dirtyWaterTankStatus.siid, MIOT_PROPERTIES.dirtyWaterTankStatus.piid, 4),
      ],
    }));

    await expect(cloud.getDeviceProperties('vacuum-1')).resolves.toEqual({
      state: MovaState.Cleaning,
      status: MovaStatus.Sweeping,
      battery: 81,
      fanSpeed: MovaFanSpeed.Max,
      waterFlow: MovaWaterFlow.High,
      cleaningMode: MovaCleaningMode.Sweeping,
      errorCode: MovaErrorCode.None,
      waterTankInstalled: true,
      mopPadInstalled: false,
      dustCollectionStatus: 2,
      cleanWaterTankStatus: 3,
      dirtyWaterTankStatus: 4,
    });
  });

  it('ignores failed property entries and falls back to safe defaults', async () => {
    const cloud = createCloud();
    (cloud as any).sendCloudCommand = vi.fn(async () => [
      prop(MIOT_PROPERTIES.batteryLevel.siid, MIOT_PROPERTIES.batteryLevel.piid, 75, -1),
      prop(MIOT_PROPERTIES.deviceStatus.siid, MIOT_PROPERTIES.deviceStatus.piid, MovaStatus.Charging),
    ]);

    await expect(cloud.getDeviceProperties('vacuum-1')).resolves.toEqual({
      state: MovaState.Unknown,
      status: MovaStatus.Charging,
      battery: 0,
      fanSpeed: MovaFanSpeed.Standard,
      waterFlow: MovaWaterFlow.Medium,
      cleaningMode: undefined,
      errorCode: MovaErrorCode.None,
      waterTankInstalled: undefined,
      mopPadInstalled: undefined,
      dustCollectionStatus: undefined,
      cleanWaterTankStatus: undefined,
      dirtyWaterTankStatus: undefined,
    });
  });

  it('returns cached rooms from MQTT without reaching cloud storage', async () => {
    const cloud = createCloud();
    (cloud as any).cachedRooms.set('vacuum-1', [
      { id: 11, name: 'Kitchen', roomType: 4 },
      { id: 12, name: 'Hallway', roomType: 8 },
    ]);

    await expect(cloud.getRoomInfo('vacuum-1')).resolves.toEqual([
      { id: 11, name: 'Kitchen', roomType: 4 },
      { id: 12, name: 'Hallway', roomType: 8 },
    ]);

    const rooms = cloud.getCachedRooms('vacuum-1');
    const firstRoom = rooms[0];
    expect(firstRoom).toBeDefined();
    if (!firstRoom) throw new Error('Expected a cached room');
    firstRoom.name = 'Mutated outside the cache';
    expect(cloud.getCachedRooms('vacuum-1')[0]?.name).toBe('Kitchen');
  });
});

describe('MOVA MQTT status updates', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const device = { did: 'vacuum-1', name: 'S70', model: 'mova.vacuum.s70', bindDomain: 'eu.iot.mova-tech.com:19974', mac: '', ownerId: 'owner-1', online: true };
  const login = (token: string) => Response.json({ access_token: token, expires_in: 3600, uid: 'owner-1' });

  function mockClient() {
    const client = Object.assign(new EventEmitter(), {
      connected: true,
      subscribe: vi.fn(),
      publish: vi.fn(),
      end: vi.fn(),
    });
    connect.mockReturnValueOnce(client);
    return client;
  }

  async function startMqtt(connected = true) {
    vi.useFakeTimers();
    const log = createLog();
    const cloud = new MovaCloudProtocol(log as never);
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(login('original-secret-token-value'));
    vi.stubGlobal('fetch', fetch);
    await cloud.login('test', 'password', 'eu');
    fetch.mockClear();
    const client = mockClient();
    const onConnectionChange = vi.fn();
    const result = cloud.connectMqtt(device, onConnectionChange);
    await vi.advanceTimersByTimeAsync(0);
    if (connected) client.emit('connect');
    return { cloud, log, fetch, client, onConnectionChange, result };
  }

  it('switches back from polling only after a grant and accepts partial wildcard denial', async () => {
    const { cloud, client, onConnectionChange, result } = await startMqtt();
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ port: 19974, reconnectPeriod: 0, resubscribe: false }));
    expect(onConnectionChange).not.toHaveBeenCalled();
    client.subscribe.mock.calls[0][2](null, [{ qos: 0 }]);
    await expect(result).resolves.toBe(true);
    expect(onConnectionChange).toHaveBeenLastCalledWith(true);

    client.emit('offline');
    client.emit('close');
    client.emit('end');
    expect(onConnectionChange.mock.calls).toEqual([[true], [false]]);
    expect(client.end).toHaveBeenCalledOnce();
    const next = mockClient();
    await vi.advanceTimersByTimeAsync(5000);
    expect(connect).toHaveBeenCalledTimes(2);
    next.emit('connect');
    expect(onConnectionChange).toHaveBeenLastCalledWith(false);
    next.subscribe.mock.calls[0][2](new Error('wildcard denied'), [], { granted: [0, 128, 128] });
    expect(onConnectionChange).toHaveBeenLastCalledWith(true);
    await cloud.disconnect();
    expect(next.end).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['connect', 'subscribe', 'denied'])('recovers after the first %s failure and ignores late grants', async (failure) => {
    const { cloud, client, onConnectionChange, result } = await startMqtt(failure !== 'connect');
    if (failure === 'denied') client.subscribe.mock.calls[0][2](new Error('denied'), [], { granted: [128, 128, 128] });
    else await vi.advanceTimersByTimeAsync(20_000);
    await expect(result).resolves.toBe(false);
    expect(client.end).toHaveBeenCalledWith(true);
    expect(onConnectionChange).toHaveBeenLastCalledWith(false);
    expect(client.publish).not.toHaveBeenCalled();

    const next = mockClient();
    await vi.advanceTimersByTimeAsync(5000);
    client.emit('connect');
    client.subscribe.mock.calls[0]?.[2](null, [{ qos: 0 }]);
    expect(onConnectionChange).not.toHaveBeenCalledWith(true);
    next.emit('connect');
    next.subscribe.mock.calls[0][2](null, [{ qos: 0 }]);
    expect(onConnectionChange).toHaveBeenLastCalledWith(true);
    await cloud.disconnect();
  });

  it('backs off to five minutes, resets after a grant and cancels pending retries on shutdown', async () => {
    const { cloud, client, result } = await startMqtt(false);
    let current = client;
    for (const delay of [5, 10, 20, 40, 80, 160, 300, 300]) {
      const count = connect.mock.calls.length;
      current.emit('error', new Error('unreachable'));
      current.emit('close');
      current = mockClient();
      await vi.advanceTimersByTimeAsync(delay * 1000 - 1);
      expect(connect).toHaveBeenCalledTimes(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(connect).toHaveBeenCalledTimes(count + 1);
    }
    await expect(result).resolves.toBe(false);
    current.emit('connect');
    current.subscribe.mock.calls[0][2](null, [{ qos: 0 }]);
    current.emit('close');
    connect.mockImplementationOnce(() => {
      throw new Error('socket setup failed');
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(connect).toHaveBeenCalledTimes(10);
    await cloud.disconnect();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(connect).toHaveBeenCalledTimes(10);
  });

  it('uses the latest cloud session when a previously healthy connection drops', async () => {
    const { cloud, client, fetch, result } = await startMqtt();
    client.subscribe.mock.calls[0][2](null, [{ qos: 0 }]);
    await result;
    fetch.mockResolvedValueOnce(login('rotated'));
    await cloud.login('test', 'password', 'eu');
    client.emit('close');
    mockClient();
    await vi.advanceTimersByTimeAsync(5000);
    expect(connect).toHaveBeenLastCalledWith(expect.objectContaining({ password: 'rotated' }));
    expect(fetch).toHaveBeenCalledOnce();
    await cloud.disconnect();
  });

  it('refreshes an expiring token before reconnecting and retries failed login without sending stale credentials', async () => {
    const { cloud, client, fetch } = await startMqtt();
    client.subscribe.mock.calls[0][2](null, [{ qos: 0 }]);
    await vi.advanceTimersByTimeAsync(56 * 60_000);
    client.emit('close');
    fetch.mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(login('renewed'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(connect).toHaveBeenCalledOnce();
    mockClient();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(connect).toHaveBeenLastCalledWith(expect.objectContaining({ password: 'renewed' }));
    await cloud.disconnect();
  });

  it('shares one forced refresh across refused clients and avoids repeated login and credential logging', async () => {
    const { cloud, client, log, fetch } = await startMqtt(false);
    const other = mockClient();
    const otherResult = cloud.connectMqtt({ ...device, did: 'vacuum-2' });
    await vi.advanceTimersByTimeAsync(0);
    const refused = Object.assign(new Error('Connection refused: Not authorized original-secret-token-value'), { code: 5 });
    client.emit('error', refused);
    other.emit('error', refused);
    await expect(otherResult).resolves.toBe(false);
    fetch.mockResolvedValueOnce(login('replacement'));
    const next = mockClient();
    mockClient();
    await vi.advanceTimersByTimeAsync(5000);
    expect(connect.mock.calls.slice(2).map(([options]) => options.password)).toEqual(['replacement', 'replacement']);
    next.emit('error', refused);
    mockClient();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetch).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledTimes(5);
    expect(JSON.stringify(Object.values(log).map((method) => method.mock.calls))).not.toContain('original-secret');
    await cloud.disconnect();
  });

  it('does not open a client when shutdown interrupts an authentication refresh', async () => {
    const { cloud, client, fetch } = await startMqtt(false);
    client.emit('error', Object.assign(new Error('bad password'), { code: 4 }));
    let finish!: (response: Response) => void;
    fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    await cloud.disconnect();
    finish(login('too-late'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels a superseded connection, its pending map work and any late messages or errors', async () => {
    const { cloud, client, onConnectionChange, result } = await startMqtt();
    client.subscribe.mock.calls[0][2](null, [{ qos: 0 }]);
    await result;
    const publish = vi.fn();
    cloud.onDeviceStatus(device.did, publish);
    const download = vi.spyOn(cloud as any, 'fetchMapFromCloudStorage').mockResolvedValue(undefined);
    const report = (...params: unknown[]) => client.emit('message', '/status/vacuum-1/', Buffer.from(JSON.stringify({ data: { params } })));
    report(prop(6, 3, 'map'));
    const signal = download.mock.calls[0][3] as AbortSignal;
    expect(signal.aborted).toBe(false);
    const next = mockClient();
    const pending = cloud.connectMqtt(device, onConnectionChange);
    await vi.advanceTimersByTimeAsync(0);
    expect(signal.aborted).toBe(true);
    expect(client.end).toHaveBeenCalledOnce();
    report(prop(2, 1, 1), prop(4, 1, 18));
    client.emit('error', new Error('late'));
    client.emit('close');
    await vi.advanceTimersByTimeAsync(5000);
    expect(client.publish).toHaveBeenCalledTimes(2);
    expect(publish).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledTimes(2);
    next.emit('connect');
    await cloud.disconnect();
    await expect(pending).resolves.toBe(false);
    next.subscribe.mock.calls[0][2](null, [{ qos: 0 }]);
    expect(onConnectionChange.mock.calls).toEqual([[true]]);
  });

  it('merges partial suction and battery reports into the cached state without cloud requests', async () => {
    const { cloud, client, result } = await startMqtt();
    client.subscribe.mock.calls[0][2](null, [{ qos: 0 }]);
    await result;
    const getStatus = vi.spyOn(cloud, 'getDeviceProperties');
    const publish = vi.fn();
    cloud.onDeviceStatus('vacuum-1', publish);
    const report = (...params: unknown[]) => client.emit('message', '/status/vacuum-1/', Buffer.from(JSON.stringify({ data: { params } })));
    report(prop(4, 4, MovaFanSpeed.Max));
    expect(publish).not.toHaveBeenCalled();
    report(prop(2, 1, MovaState.Cleaning), prop(4, 1, MovaStatus.Sweeping));
    report(prop(4, 4, MovaFanSpeed.Max));
    report(prop(3, 1, 81));
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ state: MovaState.Cleaning, status: MovaStatus.Sweeping, fanSpeed: MovaFanSpeed.Max, battery: 81 }));
    publish.mockClear();
    report(prop(4, 4, MovaFanSpeed.Max));
    report(prop(3, 1, 81));
    expect(publish).not.toHaveBeenCalled();
    expect(getStatus).not.toHaveBeenCalled();
    await cloud.disconnect();
  });
});

describe('MOVA cloud request safety', () => {
  it('shares one authentication request between concurrent token refreshes', async () => {
    const cloud = createCloud();
    (cloud as any).loginCredentials = { username: 'user@example.com', password: 'secret', country: 'eu' };

    let finishLogin: ((result: { success: boolean }) => void) | undefined;
    const login = vi.spyOn(cloud, 'login').mockImplementation(
      async () =>
        new Promise((resolve) => {
          finishLogin = resolve;
        }),
    );

    const firstRefresh = (cloud as any).refreshToken();
    const secondRefresh = (cloud as any).refreshToken();

    expect(login).toHaveBeenCalledOnce();
    finishLogin?.({ success: true });
    await expect(Promise.all([firstRefresh, secondRefresh])).resolves.toEqual([true, true]);
  });

  it('rejects cloud commands when the API reports failure or no response', async () => {
    const cloud = createCloud();
    const apiCall = vi.fn().mockResolvedValueOnce({ code: 403, msg: 'denied' }).mockResolvedValueOnce(null);
    (cloud as any).apiCall = apiCall;

    await expect(cloud.sendCommand('vacuum-1', 'action', [])).rejects.toThrow('code=403, msg=denied');
    await expect(cloud.sendCommand('vacuum-1', 'action', [])).rejects.toThrow('returned no response');
  });

  it('clears credentials and cached state on disconnect', async () => {
    const cloud = createCloud();
    (cloud as any).loginCredentials = { username: 'user@example.com', password: 'secret', country: 'eu' };
    (cloud as any).cachedRooms.set('vacuum-1', [{ id: 1, name: 'Kitchen' }]);

    await cloud.disconnect();

    expect((cloud as any).loginCredentials).toBeNull();
    expect(cloud.getCachedRooms('vacuum-1')).toEqual([]);
  });
});

describe('MOVA cloud command payloads', () => {
  it('sets clean mode and suction before starting whole-home cleaning', async () => {
    const cloud = createCloud();
    const sendCommand = vi.fn(async () => ({ ok: true }));
    cloud.sendCommand = sendCommand;

    await expect(cloud.startCleaning('vacuum-1', MovaCleaningMode.MoppingAfterSweeping, MovaFanSpeed.Max)).resolves.toBe(true);

    expect(sendCommand).toHaveBeenNthCalledWith(1, 'vacuum-1', 'set_properties', [
      {
        siid: MIOT_PROPERTIES.cleaningMode.siid,
        piid: MIOT_PROPERTIES.cleaningMode.piid,
        value: MovaCleaningMode.MoppingAfterSweeping,
      },
    ]);
    expect(sendCommand).toHaveBeenNthCalledWith(2, 'vacuum-1', 'set_properties', [
      {
        siid: MIOT_PROPERTIES.suctionLevel.siid,
        piid: MIOT_PROPERTIES.suctionLevel.piid,
        value: MovaFanSpeed.Max,
      },
    ]);
    expect(sendCommand).toHaveBeenNthCalledWith(3, 'vacuum-1', 'action', [MIOT_ACTIONS.startClean.siid, MIOT_ACTIONS.startClean.aiid, []]);
  });

  it('builds the MOVA segment-cleaning payload with repeat, suction, water level, and order', async () => {
    const cloud = createCloud();
    const sendCommand = vi.fn(async () => ({ ok: true }));
    cloud.sendCommand = sendCommand;

    await expect(cloud.cleanRooms('vacuum-1', [12, 11], 2, MovaCleaningMode.SweepingAndMopping, MovaFanSpeed.Intense)).resolves.toBe(true);

    expect(sendCommand).toHaveBeenNthCalledWith(1, 'vacuum-1', 'set_properties', [
      {
        siid: MIOT_PROPERTIES.cleaningMode.siid,
        piid: MIOT_PROPERTIES.cleaningMode.piid,
        value: MovaCleaningMode.SweepingAndMopping,
      },
    ]);
    expect(sendCommand).toHaveBeenNthCalledWith(2, 'vacuum-1', 'set_properties', [
      {
        siid: MIOT_PROPERTIES.suctionLevel.siid,
        piid: MIOT_PROPERTIES.suctionLevel.piid,
        value: MovaFanSpeed.Intense,
      },
    ]);
    expect(sendCommand).toHaveBeenNthCalledWith(3, 'vacuum-1', 'action', [
      MIOT_ACTIONS.startCustom.siid,
      MIOT_ACTIONS.startCustom.aiid,
      [
        { piid: MIOT_ACTION_PARAMS.status, value: MOVA_STATUS_VALUES.segmentCleaning },
        {
          piid: MIOT_ACTION_PARAMS.cleaningProperties,
          value: JSON.stringify({
            selects: [
              [12, 2, MovaFanSpeed.Intense, 0, 1],
              [11, 2, MovaFanSpeed.Intense, 0, 2],
            ],
          }),
        },
      ],
    ]);
  });

  it('uses mop water level for mop-only segment cleaning', async () => {
    const cloud = createCloud();
    const sendCommand = vi.fn(async () => ({ ok: true }));
    cloud.sendCommand = sendCommand;

    await cloud.cleanRooms('vacuum-1', [12], 1, MovaCleaningMode.Mopping);

    expect(sendCommand).toHaveBeenLastCalledWith('vacuum-1', 'action', [
      MIOT_ACTIONS.startCustom.siid,
      MIOT_ACTIONS.startCustom.aiid,
      [
        { piid: MIOT_ACTION_PARAMS.status, value: MOVA_STATUS_VALUES.segmentCleaning },
        {
          piid: MIOT_ACTION_PARAMS.cleaningProperties,
          value: JSON.stringify({ selects: [[12, 1, MovaFanSpeed.Standard, 2, 1]] }),
        },
      ],
    ]);
  });
});

describe('MOVA cloud map parsing', () => {
  it('extracts custom and generated room names from seg_inf map data', () => {
    const rooms = parseRoomsFromMapData({
      seg_inf: {
        '11': { type: 4, name: Buffer.from('Kitchen Island').toString('base64') },
        '12': { type: 2 },
        '13': { type: 2 },
      },
    });

    expect(rooms).toEqual([
      { id: 11, name: 'Kitchen Island', roomType: 4 },
      { id: 12, name: 'Primary Bedroom', roomType: 2 },
      { id: 13, name: 'Primary Bedroom 2', roomType: 2 },
    ]);
  });

  it('parses base64 JSON map payloads and safely rejects malformed data', () => {
    const payload = Buffer.from(
      JSON.stringify({
        seg_inf: {
          '7': { type: 12 },
        },
      }),
    ).toString('base64');

    expect(parseRoomsFromMapData(payload)).toEqual([{ id: 7, name: 'Office', roomType: 12 }]);
    expect(parseRoomsFromMapData('not a map')).toEqual([]);
    expect(parseRoomsFromMapData({ seg_inf: { invalid: null } })).toEqual([]);
  });

  it('logs only changed room samples at info level while forwarding every update', async () => {
    const log = createLog();
    const cloud = new MovaCloudProtocol(log as never);
    const callback = vi.fn();
    cloud.onRoomUpdate('vacuum-1', callback);
    const send = (did: string, id: number) =>
      (cloud as any).handleMqttMessage(
        did,
        '',
        JSON.stringify({
          params: [{ siid: 6, piid: 1, value: { combinecleanedarea: [[id]] } }],
        }),
      );
    send('vacuum-1', 2);
    send('vacuum-1', 2);
    send('vacuum-2', 2);
    send('vacuum-1', 3);
    expect(log.info).toHaveBeenCalledTimes(3);
    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('completed=[2]'));
    expect(callback).toHaveBeenCalledTimes(3);
    await cloud.disconnect();
    send('vacuum-1', 3);
    expect(log.info).toHaveBeenCalledTimes(4);
    expect(callback).toHaveBeenCalledTimes(3);
  });

  it('stores rooms found during proactive map fetch and calls room update callbacks', async () => {
    const cloud = createCloud();
    const rooms = [{ id: 11, name: 'Kitchen', roomType: 4 }];
    const roomCallback = vi.fn();
    (cloud as any).deviceOwnerIds.set('vacuum-1', 'owner-1');
    (cloud as any).fetchMapFromCloudStorage = vi.fn(async (did: string, path: string) => {
      if (path.endsWith('/1')) {
        (cloud as any).cachedRooms.set(did, rooms);
        roomCallback(rooms);
      }
    });
    cloud.onRoomUpdate('vacuum-1', roomCallback);

    await expect(cloud.tryFetchMapOnStartup('vacuum-1')).resolves.toBe(true);
    expect((cloud as any).fetchMapFromCloudStorage).toHaveBeenCalledWith('vacuum-1', 'ali_dreame/owner-1/vacuum-1/1', undefined, expect.any(AbortSignal));
    expect(cloud.getCachedRooms('vacuum-1')).toEqual(rooms);
    expect(roomCallback).toHaveBeenCalledWith(rooms);
  });
});
