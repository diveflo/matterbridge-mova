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

    expect(apiCall).toHaveBeenNthCalledWith(1, MOVA_DEVICE_LIST_ENDPOINT, 'POST', { page: 1, pageSize: 100 });
    expect(apiCall).toHaveBeenNthCalledWith(2, MOVA_DEVICE_LIST_ENDPOINT, 'POST');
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
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  async function startMqtt() {
    vi.useFakeTimers();
    const cloud = createCloud();
    (cloud as any).session = { userId: 'owner-1', mqttKey: 'key', token: 'token', country: 'eu' };
    const client = Object.assign(new EventEmitter(), {
      connected: true,
      subscribe: vi.fn(),
      publish: vi.fn(),
      end: vi.fn(),
    });
    connect.mockReturnValueOnce(client);
    const onConnectionChange = vi.fn();
    const result = cloud.connectMqtt(
      { did: 'vacuum-1', name: 'S70', model: 'mova.vacuum.s70', bindDomain: 'eu.iot.mova-tech.com', mac: '', ownerId: 'owner-1', online: true },
      onConnectionChange,
    );
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    client.emit('connect');
    return { cloud, client, onConnectionChange, result };
  }

  it('requires a granted subscription on each connection and stops reconnecting clients on shutdown', async () => {
    const { cloud, client, onConnectionChange, result } = await startMqtt();
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ resubscribe: false }));
    expect(onConnectionChange).not.toHaveBeenCalled();
    client.subscribe.mock.calls[0][2](null, [{ qos: 0 }]);
    await expect(result).resolves.toBe(true);
    expect(onConnectionChange).toHaveBeenLastCalledWith(true);

    client.connected = false;
    client.emit('offline');
    expect(onConnectionChange).toHaveBeenLastCalledWith(false);
    client.emit('close');
    client.connected = true;
    client.emit('connect');
    expect(onConnectionChange).toHaveBeenLastCalledWith(false);
    client.subscribe.mock.calls[1][2](new Error('wildcard denied'), [], { granted: [0, 128, 128] });
    expect(onConnectionChange).toHaveBeenLastCalledWith(true);
    client.connected = false;
    client.emit('close');
    expect(onConnectionChange).toHaveBeenLastCalledWith(false);
    await cloud.disconnect();
    expect(client.end).toHaveBeenCalledOnce();
  });

  it('keeps fallback polling when subscriptions fail and ignores late grants after shutdown', async () => {
    const { cloud, client, onConnectionChange, result } = await startMqtt();
    client.subscribe.mock.calls[0][2](new Error('denied'), [], { granted: [128, 128, 128] });
    await expect(result).resolves.toBe(false);
    expect(onConnectionChange).toHaveBeenLastCalledWith(false);
    client.emit('connect');
    await cloud.disconnect();
    client.subscribe.mock.calls[1][2](null, [{ qos: 0 }]);
    expect(onConnectionChange).not.toHaveBeenCalledWith(true);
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

  it('keeps a segment clean received during a slower charging poll, including for the next partial MQTT packet', async () => {
    const { cloud, client, result } = await startMqtt();
    client.subscribe.mock.calls[0][2](null, [{ qos: 0 }]);
    await result;
    const publish = vi.fn();
    cloud.onDeviceStatus('vacuum-1', publish);
    const report = (...params: unknown[]) => client.emit('message', '/status/vacuum-1/', Buffer.from(JSON.stringify({ data: { params } })));
    const dock = [prop(2, 1, MovaState.Charging), prop(4, 1, MovaStatus.Charging)];
    report(...dock);
    (cloud as any).sendCloudCommand = vi.fn(async () => [...dock, prop(3, 1, 90)]);
    const poll = cloud.getDeviceProperties('vacuum-1');
    report(prop(2, 1, MovaState.ManualCleaning), prop(4, 1, MovaStatus.SegmentCleaning));
    const cleaning = { state: MovaState.ManualCleaning, status: MovaStatus.SegmentCleaning };
    await expect(poll).resolves.toMatchObject({ ...cleaning, battery: 90 });
    report(prop(3, 1, 89));
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ ...cleaning, battery: 89 }));

    // The second MQTT transition includes only the state. The poll supplies the status.
    report(...dock);
    (cloud as any).sendCloudCommand.mockResolvedValueOnce([prop(2, 1, MovaState.Charging), prop(4, 1, MovaStatus.SegmentCleaning)]);
    const partial = cloud.getDeviceProperties('vacuum-1');
    report(prop(2, 1, MovaState.ManualCleaning));
    await expect(partial).resolves.toMatchObject(cleaning);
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
    expect((cloud as any).fetchMapFromCloudStorage).toHaveBeenCalledWith('vacuum-1', 'ali_dreame/owner-1/vacuum-1/1');
    expect(cloud.getCachedRooms('vacuum-1')).toEqual(rooms);
    expect(roomCallback).toHaveBeenCalledWith(rooms);
  });
});
