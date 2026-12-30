import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MovaState, MovaStatus, MovaFanSpeed, MovaWaterFlow, MovaErrorCode, type DeviceStatus, type MovaDevice, type RoomInfo } from '../src/types.js';

const mocks = vi.hoisted(() => {
  const cloudInstances: FakeMovaCloudProtocol[] = [];
  const discoverAndRegisterDevices = vi.fn();
  let matterbridgeVersionSupported = true;

  class FakeMatterbridgeDynamicPlatform {
    public matterbridge: unknown;
    public log: unknown;
    public config: Record<string, unknown>;
    public ready = Promise.resolve();
    public context?: {
      get<T>(key: string): Promise<T | undefined>;
      set<T>(key: string, value: T): Promise<void>;
    };
    public unregisterAllDevices = vi.fn(async () => {});
    public verifyMatterbridgeVersion = vi.fn(() => matterbridgeVersionSupported);

    constructor(matterbridge: unknown, log: unknown, config: Record<string, unknown>) {
      this.matterbridge = matterbridge;
      this.log = log;
      this.config = config;
    }

    async onConfigure(): Promise<void> {}

    async onShutdown(_reason?: string): Promise<void> {}
  }

  class FakeMovaCloudProtocol {
    public login = vi.fn(async () => ({ success: true }));
    public getDevices = vi.fn(async () => []);
    public getRoomInfo = vi.fn(async () => []);
    public tryFetchMapOnStartup = vi.fn(async () => false);
    public getCachedRooms = vi.fn(() => []);
    public getDeviceProperties = vi.fn(async (_did: string): Promise<DeviceStatus | null> => null);
    public connectMqtt = vi.fn(async (_device: MovaDevice, _onConnectionChange: (ready: boolean) => void) => false);
    public onDeviceStatus = vi.fn();
    public onRoomUpdate = vi.fn();
    public onRoomCleaningResult = vi.fn();
    public disconnect = vi.fn(async () => {});

    constructor(
      _log: unknown,
      readonly diagnostics: boolean,
    ) {
      cloudInstances.push(this);
    }
  }

  return {
    FakeMatterbridgeDynamicPlatform,
    FakeMovaCloudProtocol,
    cloudInstances,
    discoverAndRegisterDevices,
    setMatterbridgeVersionSupported: (supported: boolean) => {
      matterbridgeVersionSupported = supported;
    },
  };
});

vi.mock('matterbridge', () => ({
  MatterbridgeDynamicPlatform: mocks.FakeMatterbridgeDynamicPlatform,
}));

vi.mock('../src/movaCloud.js', () => ({
  MovaCloudProtocol: mocks.FakeMovaCloudProtocol,
}));

vi.mock('../src/mova.js', () => ({
  discoverAndRegisterDevices: mocks.discoverAndRegisterDevices,
}));

const { default: initializePlugin } = await import('../src/module.js');

const matterbridge = {
  matterbridgeVersion: '3.11.9',
};

const cloudDevice: MovaDevice = {
  did: 'vacuum-1',
  name: 'MOVA S70',
  model: 'mova.vacuum.s70',
  mac: '00:11:22:33:44:55',
  online: true,
  ownerId: 'owner-1',
  bindDomain: 'us.iot.mova-tech.com',
};

const discoveredDevice = {
  did: cloudDevice.did,
  name: cloudDevice.name,
  model: cloudDevice.model,
  updateStatus: vi.fn(),
  updateRooms: vi.fn(),
  updateRoomCleaningResult: vi.fn(),
};

const activeStatus: DeviceStatus = {
  state: MovaState.Sweeping,
  status: MovaStatus.Cleaning,
  battery: 80,
  fanSpeed: MovaFanSpeed.Standard,
  waterFlow: MovaWaterFlow.Medium,
  errorCode: MovaErrorCode.None,
};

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

function createPlatform(config: Record<string, unknown> = {}) {
  const log = createLog();
  const platform = initializePlugin(matterbridge as never, log as never, config as never);
  const cloud = mocks.cloudInstances.at(-1);

  if (!cloud) {
    throw new Error('Expected cloud protocol instance');
  }

  return { platform, cloud, log };
}

describe('MOVA platform lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.cloudInstances.length = 0;
    mocks.discoverAndRegisterDevices.mockReset();
    mocks.setMatterbridgeVersionSupported(true);
    discoveredDevice.updateStatus.mockReset();
    discoveredDevice.updateRooms.mockReset();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('enables diagnostics only for an explicit boolean opt-in', () => {
    expect(createPlatform().cloud.diagnostics).toBe(false);
    expect(createPlatform({ diagnostics: 'true' }).cloud.diagnostics).toBe(false);
    expect(createPlatform({ diagnostics: true }).cloud.diagnostics).toBe(true);
  });

  it('clamps too-low refresh intervals and validates the Matterbridge version', () => {
    const { platform, log } = createPlatform({ refreshInterval: 5 });

    expect(platform.verifyMatterbridgeVersion).toHaveBeenCalledWith('3.10.12');
    expect((platform as any).refreshInterval).toBe(30);
    expect(log.warn).toHaveBeenCalledWith('Refresh interval too low, setting to 30 seconds');
  });

  it('uses a safe default for invalid refresh intervals', () => {
    const { platform, log } = createPlatform({ refreshInterval: 'soon' });

    expect((platform as any).refreshInterval).toBe(120);
    expect(log.warn).toHaveBeenCalledWith('Invalid refresh interval, using 120 seconds');
  });

  it('rejects unsupported Matterbridge versions', () => {
    mocks.setMatterbridgeVersionSupported(false);

    expect(() => createPlatform()).toThrow('This plugin requires Matterbridge version >= "3.10.12"');
  });

  it('does not login when required credentials are missing', async () => {
    const { platform, cloud, log } = createPlatform({ username: 'user@example.com', country: 'eu' });

    await platform.onStart('test');

    expect(log.error).toHaveBeenCalledWith('Missing username or password in configuration');
    expect(cloud.login).not.toHaveBeenCalled();
  });

  it('does not login when country is missing', async () => {
    const { platform, cloud, log } = createPlatform({ username: 'user@example.com', password: 'secret' });

    await platform.onStart('test');

    expect(log.error).toHaveBeenCalledWith('Missing or unsupported country/region in configuration');
    expect(cloud.login).not.toHaveBeenCalled();
  });

  it('does not login when country is unsupported', async () => {
    const { platform, cloud, log } = createPlatform({ username: 'user@example.com', password: 'secret', country: 'invalid' });

    await platform.onStart('test');

    expect(log.error).toHaveBeenCalledWith('Missing or unsupported country/region in configuration');
    expect(cloud.login).not.toHaveBeenCalled();
  });

  it('logs failed cloud login and does not discover devices', async () => {
    const { platform, cloud, log } = createPlatform({ username: 'user@example.com', password: 'secret', country: 'eu' });
    cloud.login.mockResolvedValueOnce({ success: false, error: 'bad credentials' } as never);

    await platform.onStart('test');

    expect(cloud.login).toHaveBeenCalledWith('user@example.com', 'secret', 'eu');
    expect(log.error).toHaveBeenCalledWith('Failed to login to Mova Cloud: bad credentials');
    expect(cloud.getDevices).not.toHaveBeenCalled();
  });

  it('handles an empty cloud account and logger-level changes', async () => {
    const { platform, cloud, log } = createPlatform({ username: 'user@example.com', password: 'secret', country: 'eu' });

    await platform.onStart();
    await platform.onChangeLoggerLevel('debug' as never);

    expect(cloud.getDevices).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith('No Mova vacuums found');
    expect(log.info).toHaveBeenCalledWith('onChangeLoggerLevel called with: debug');
  });

  it('discovers devices, prefers cloud-fetched rooms, saves rooms, and registers the Matter device', async () => {
    const { platform, cloud } = createPlatform({ username: 'user@example.com', password: 'secret', country: 'eu' });
    const rooms: RoomInfo[] = [{ id: 11, name: 'Kitchen' }];
    const status = activeStatus;
    const stored = new Map<string, unknown>();
    (platform as any).context = {
      get: vi.fn(async (key: string) => stored.get(key)),
      set: vi.fn(async (key: string, value: unknown) => {
        stored.set(key, value);
      }),
    };
    cloud.getDevices.mockResolvedValueOnce([cloudDevice] as never);
    cloud.getRoomInfo.mockResolvedValueOnce([]);
    cloud.tryFetchMapOnStartup.mockResolvedValueOnce(true);
    cloud.getCachedRooms.mockReturnValueOnce(rooms as never);
    cloud.getDeviceProperties.mockResolvedValueOnce(status);
    mocks.discoverAndRegisterDevices.mockResolvedValueOnce(discoveredDevice);

    await platform.onStart('test');

    expect(cloud.login).toHaveBeenCalledWith('user@example.com', 'secret', 'eu');
    expect(cloud.tryFetchMapOnStartup).toHaveBeenCalledWith(cloudDevice.did);
    expect((platform as any).context.set).toHaveBeenCalledWith('rooms_vacuum-1', rooms);
    expect(mocks.discoverAndRegisterDevices).toHaveBeenCalledWith(platform, cloud, cloudDevice, rooms, status);
    expect((platform as any).devices.get(cloudDevice.did)).toBe(discoveredDevice);
  });

  it('falls back to persisted rooms when MQTT and proactive cloud fetch have no rooms', async () => {
    const { platform, cloud } = createPlatform({ username: 'user@example.com', password: 'secret', country: 'eu' });
    const cachedRooms: RoomInfo[] = [{ id: 12, name: 'Hallway' }];
    (platform as any).context = {
      get: vi.fn(async () => [{ ...cachedRooms[0], floorId: 8 }]),
      set: vi.fn(async () => {}),
    };
    cloud.getDevices.mockResolvedValueOnce([cloudDevice] as never);
    cloud.getRoomInfo.mockResolvedValueOnce([]);
    cloud.tryFetchMapOnStartup.mockResolvedValueOnce(false);
    mocks.discoverAndRegisterDevices.mockResolvedValueOnce(discoveredDevice);

    await platform.onStart('test');

    expect((platform as any).context.get).toHaveBeenCalledWith('rooms_vacuum-1');
    expect(mocks.discoverAndRegisterDevices).toHaveBeenCalledWith(platform, cloud, cloudDevice, [{ ...cachedRooms[0], roomType: 8 }], null);
  });

  it('skips matching cache writes, preserves changes in order and retries failed saves', async () => {
    const { platform } = createPlatform();
    const old = [{ id: 11, name: 'Kitchen', roomType: 4 }];
    const renamed = [{ ...old[0], name: 'Office' }];
    const changed = [{ ...renamed[0], roomType: 12 }];
    let finish!: () => void;
    const set = vi.fn().mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    (platform as any).context = { set, get: vi.fn(async () => old) };
    const save = (rooms: RoomInfo[], did = 'a') => (platform as any).saveCachedRooms(did, rooms);
    const pending = [save(old), save([{ ...old[0] }]), save(renamed), save(changed)];
    expect(set).toHaveBeenCalledOnce();
    finish();
    await Promise.all(pending);
    await save(changed);
    expect(set.mock.calls).toEqual([
      ['rooms_a', old],
      ['rooms_a', renamed],
      ['rooms_a', changed],
    ]);
    await (platform as any).loadCachedRooms('b');
    await save(old, 'b');
    expect(set).toHaveBeenCalledTimes(3);
    set.mockRejectedValueOnce(new Error('temporary'));
    await save(changed, 'b');
    await save(changed, 'b');
    expect(set).toHaveBeenCalledTimes(5);
    expect(set).toHaveBeenLastCalledWith('rooms_b', changed);
    await platform.onShutdown();
  });

  it('tolerates missing and failing persistent room storage', async () => {
    const { platform, log } = createPlatform();
    const storedRooms: RoomInfo[] = [{ id: 11, name: 'Kitchen' }];

    await expect((platform as any).loadCachedRooms(cloudDevice.did)).resolves.toEqual([]);
    await expect((platform as any).saveCachedRooms(cloudDevice.did, storedRooms)).resolves.toBeUndefined();

    (platform as any).context = {
      get: vi.fn(async () => {
        throw new Error('read failed');
      }),
      set: vi.fn(async () => {
        throw new Error('write failed');
      }),
    };
    await expect((platform as any).loadCachedRooms(cloudDevice.did)).resolves.toEqual([]);
    await expect((platform as any).saveCachedRooms(cloudDevice.did, storedRooms)).resolves.toBeUndefined();
    await expect((platform as any).saveCachedRooms(cloudDevice.did, [])).resolves.toBeUndefined();

    expect(log.debug).toHaveBeenCalledWith('Failed to load cached rooms: Error: read failed');
    expect(log.debug).toHaveBeenCalledWith('Failed to save cached rooms: Error: write failed');
  });

  it('warns when no rooms are available and continues after device registration errors', async () => {
    const { platform, cloud, log } = createPlatform({ username: 'user@example.com', password: 'secret', country: 'eu' });
    cloud.getDevices.mockResolvedValueOnce([cloudDevice] as never);
    cloud.getRoomInfo.mockResolvedValueOnce([]);
    cloud.tryFetchMapOnStartup.mockResolvedValueOnce(false);
    mocks.discoverAndRegisterDevices.mockRejectedValueOnce(new Error('registration failed'));

    await platform.onStart('test');

    expect(log.warn).toHaveBeenCalledWith(`No rooms found for ${cloudDevice.name}. Device may be sleeping.`);
    expect(log.warn).toHaveBeenCalledWith('Tip: Start a cleaning cycle to wake the device and fetch room data.');
    expect(log.error).toHaveBeenCalledWith(`Failed to register device ${cloudDevice.name}: Error: registration failed`);
    expect(log.info).toHaveBeenCalledWith('Registered 0 Mova vacuum(s)');
  });

  it('configures MQTT callbacks to update status, rooms, and persistent room cache', async () => {
    const { platform, cloud, log } = createPlatform({ refreshInterval: 120 });
    const saved = new Map<string, unknown>();
    (platform as any).context = {
      get: vi.fn(async (key: string) => saved.get(key)),
      set: vi.fn(async (key: string, value: unknown) => {
        saved.set(key, value);
      }),
    };
    (platform as any).devices.set(cloudDevice.did, discoveredDevice);
    (platform as any).cloudDevices.set(cloudDevice.did, cloudDevice);
    cloud.connectMqtt.mockImplementationOnce(async (_, onConnectionChange) => {
      onConnectionChange(true);
      return true;
    });

    await platform.onConfigure();
    const statusCallback = cloud.onDeviceStatus.mock.calls[0]?.[1] as (status: DeviceStatus) => void;
    const roomCallback = cloud.onRoomUpdate.mock.calls[0]?.[1] as (rooms: RoomInfo[]) => void;
    const rooms: RoomInfo[] = [{ id: 11, name: 'Kitchen' }];

    statusCallback(activeStatus);
    roomCallback(rooms);
    await Promise.resolve();

    expect(cloud.connectMqtt).toHaveBeenCalledWith(cloudDevice, expect.any(Function));
    expect(log.info).toHaveBeenCalledWith(`MQTT connected for ${discoveredDevice.name}, polling every 900s`);
    expect(discoveredDevice.updateStatus).toHaveBeenCalledWith(activeStatus);
    expect(discoveredDevice.updateRooms).toHaveBeenCalledWith(rooms, undefined);
    const tracking = { receivedAt: Date.now(), currentArea: 11 };
    cloud.onRoomUpdate.mock.calls[0][1]([], tracking);
    expect(discoveredDevice.updateRooms).toHaveBeenLastCalledWith([], tracking);
    expect(saved.get('rooms_vacuum-1')).toEqual(rooms);
    const result = { startedAt: Date.now(), outcome: 1, blocked: [] };
    cloud.onRoomCleaningResult.mock.calls[0][1](result);
    expect(discoveredDevice.updateRoomCleaningResult).toHaveBeenCalledWith(result);

    vi.spyOn(platform as any, 'saveCachedRooms').mockRejectedValueOnce(new Error('cache failed'));
    roomCallback(rooms);
    await Promise.resolve();
    await Promise.resolve();
    expect(log.debug).toHaveBeenCalledWith('Failed to save rooms: Error: cache failed');
  });

  it('limits active MQTT devices to 96 scheduled checks per day while other devices poll independently', async () => {
    const { platform, cloud } = createPlatform();
    (platform as any).devices.set(cloudDevice.did, discoveredDevice);
    (platform as any).cloudDevices.set(cloudDevice.did, cloudDevice);
    (platform as any).devices.set('vacuum-2', { ...discoveredDevice, did: 'vacuum-2', updateStatus: vi.fn() });
    cloud.getDeviceProperties.mockImplementation(async (did) => (did === cloudDevice.did ? activeStatus : null));
    cloud.connectMqtt.mockImplementationOnce(async (_, onConnectionChange) => {
      onConnectionChange(true);
      return true;
    });

    await platform.onConfigure();
    cloud.onDeviceStatus.mock.calls[0][1](activeStatus);
    await vi.advanceTimersByTimeAsync(899_999);
    expect(cloud.getDeviceProperties).toHaveBeenCalledWith('vacuum-2');
    expect(cloud.getDeviceProperties).not.toHaveBeenCalledWith(cloudDevice.did);
    await vi.advanceTimersByTimeAsync(1);
    expect(cloud.getDeviceProperties).toHaveBeenCalledWith(cloudDevice.did);
    await vi.advanceTimersByTimeAsync(86_400_000 - 900_000);
    expect(cloud.getDeviceProperties.mock.calls.filter(([did]) => did === cloudDevice.did)).toHaveLength(96);
  });

  it.each([
    [13, 14, 120],
    [13, 6, 120],
    [1, 18, 15],
    [1, 3, 15],
    [5, 3, 15],
    [6, 6, 120],
    [22, 6, 15],
  ])('polls the S70 on fallback for state %i and status %i every %i seconds', async (state, status, seconds) => {
    const { platform, cloud } = createPlatform();
    const device = { ...cloudDevice, model: 'mova.vacuum.r5769a' };
    (platform as any).devices.set(device.did, discoveredDevice);
    (platform as any).cloudDevices.set(device.did, device);
    const snapshot = { ...activeStatus, state, status };
    cloud.getDeviceProperties.mockResolvedValue(snapshot);
    await platform.onConfigure();
    cloud.onDeviceStatus.mock.calls[0][1](snapshot);
    await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
    expect(cloud.getDeviceProperties).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(cloud.getDeviceProperties).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(seconds * 1000);
    expect(cloud.getDeviceProperties).toHaveBeenCalledTimes(2);
  });

  it('uses the same sleeping cadence on a V50 as on the S70', async () => {
    const { platform, cloud } = createPlatform();
    (platform as any).devices.set(cloudDevice.did, discoveredDevice);
    (platform as any).cloudDevices.set(cloudDevice.did, { ...cloudDevice, model: 'mova.vacuum.r2582a' });
    await platform.onConfigure();
    cloud.onDeviceStatus.mock.calls[0][1]({ ...activeStatus, state: 13, status: 14 });
    await vi.advanceTimersByTimeAsync(119_999);
    expect(cloud.getDeviceProperties).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(cloud.getDeviceProperties).toHaveBeenCalledOnce();
  });

  it('reconciles once on recovery, including after an initial MQTT failure, and resumes the normal timer', async () => {
    const { platform, cloud } = createPlatform({ refreshInterval: 300 });
    (platform as any).devices.set(cloudDevice.did, discoveredDevice);
    (platform as any).cloudDevices.set(cloudDevice.did, cloudDevice);
    await platform.onConfigure();
    const connectionChanged = cloud.connectMqtt.mock.calls[0][1];
    cloud.getDeviceProperties.mockResolvedValue(activeStatus);
    connectionChanged(true);
    connectionChanged(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(cloud.getDeviceProperties).toHaveBeenCalledOnce();
    expect(discoveredDevice.updateStatus).toHaveBeenCalledExactlyOnceWith(activeStatus);
    connectionChanged(false);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(cloud.getDeviceProperties).toHaveBeenCalledOnce();
    connectionChanged(false); // close after offline must not postpone the poll
    await vi.advanceTimersByTimeAsync(1);
    expect(cloud.getDeviceProperties).toHaveBeenCalledTimes(2);

    const docked = { ...activeStatus, state: MovaState.Charging, status: MovaStatus.Charging };
    cloud.getDeviceProperties.mockResolvedValue(docked);
    connectionChanged(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(cloud.getDeviceProperties).toHaveBeenCalledTimes(3);
    expect(discoveredDevice.updateStatus).toHaveBeenLastCalledWith(docked);
    await vi.advanceTimersByTimeAsync(899_998);
    expect(cloud.getDeviceProperties).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(cloud.getDeviceProperties).toHaveBeenCalledTimes(4);
    connectionChanged(false);
    await vi.advanceTimersByTimeAsync(299_999);
    expect(cloud.getDeviceProperties).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(cloud.getDeviceProperties).toHaveBeenCalledTimes(5);
    await platform.onShutdown();
    connectionChanged(true);
    platform.refreshAfterCommand(cloudDevice.did);
    await vi.advanceTimersByTimeAsync(900_000);
    expect(cloud.getDeviceProperties).toHaveBeenCalledTimes(5);
  });

  it.each([true, false])('only checks an unconfirmed start once at its deadline (live confirmation: %s)', async (confirmed) => {
    const { platform, cloud } = createPlatform();
    const device = {
      ...discoveredDevice,
      startConfirmationDeadline: undefined as number | undefined,
      updateStatus: (report: DeviceStatus) => {
        if (report.status === MovaStatus.SegmentCleaning) device.startConfirmationDeadline = undefined;
      },
    };
    (platform as any).devices.set(cloudDevice.did, device);
    (platform as any).cloudDevices.set(cloudDevice.did, cloudDevice);
    cloud.connectMqtt.mockImplementationOnce(async (_, changed) => {
      changed(true);
      return true;
    });
    cloud.getDeviceProperties.mockResolvedValue({ ...activeStatus, state: 13, status: 6 });
    await platform.onConfigure();
    device.startConfirmationDeadline = Date.now() + 15_000;
    platform.refreshAfterCommand(cloudDevice.did);
    await vi.advanceTimersByTimeAsync(3794);
    if (confirmed) cloud.onDeviceStatus.mock.calls[0][1]({ ...activeStatus, state: 1, status: 18 });
    await vi.advanceTimersByTimeAsync(15_000 - 3794 - 1);
    expect(cloud.getDeviceProperties).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(cloud.getDeviceProperties).toHaveBeenCalledTimes(confirmed ? 1 : 2);
    await vi.advanceTimersByTimeAsync(880_000);
    expect(cloud.getDeviceProperties).toHaveBeenCalledTimes(confirmed ? 1 : 2);
  });

  it('refreshes immediately after commands and queues a single fresh read behind an in-flight poll', async () => {
    const { platform, cloud } = createPlatform();
    (platform as any).devices.set(cloudDevice.did, discoveredDevice);
    (platform as any).cloudDevices.set(cloudDevice.did, cloudDevice);
    await platform.onConfigure();
    const connectionChanged = cloud.connectMqtt.mock.calls[0][1];
    connectionChanged(true);
    let finishPoll!: (status: DeviceStatus) => void;
    const pending = new Promise<DeviceStatus>((resolve) => {
      finishPoll = resolve;
    });
    cloud.getDeviceProperties.mockReturnValueOnce(pending).mockResolvedValue(activeStatus);
    platform.refreshAfterCommand(cloudDevice.did);
    await vi.advanceTimersByTimeAsync(1);
    expect(cloud.getDeviceProperties).toHaveBeenCalledExactlyOnceWith(cloudDevice.did);
    platform.refreshAfterCommand(cloudDevice.did);
    platform.refreshAfterCommand(cloudDevice.did);
    connectionChanged(false);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(cloud.getDeviceProperties).toHaveBeenCalledOnce();
    connectionChanged(true);
    finishPoll({ ...activeStatus, state: MovaState.Idle });
    await vi.advanceTimersByTimeAsync(1);
    expect(cloud.getDeviceProperties).toHaveBeenCalledTimes(2);
    expect(discoveredDevice.updateStatus).toHaveBeenCalledExactlyOnceWith(activeStatus);
    await vi.advanceTimersByTimeAsync(899_998);
    expect(cloud.getDeviceProperties).toHaveBeenCalledTimes(2);
  });

  it.each([null, { ...activeStatus, state: MovaState.Charging, status: MovaStatus.Charging }])(
    'keeps the latest live report and active polling when an older read resolves to %j',
    async (oldStatus) => {
      const { platform, cloud } = createPlatform();
      (platform as any).devices.set(cloudDevice.did, discoveredDevice);
      let finishPoll!: (value: DeviceStatus | null) => void;
      cloud.getDeviceProperties.mockReturnValueOnce(
        new Promise((resolve) => {
          finishPoll = resolve;
        }),
      );
      await platform.onConfigure();
      const publish = cloud.onDeviceStatus.mock.calls[0][1];
      publish(activeStatus);
      platform.refreshAfterCommand(cloudDevice.did);
      await vi.advanceTimersByTimeAsync(1);
      expect(cloud.getDeviceProperties).toHaveBeenCalledOnce();
      publish({ ...activeStatus, battery: 79 });
      finishPoll(oldStatus);
      await vi.advanceTimersByTimeAsync(1);
      expect(discoveredDevice.updateStatus).toHaveBeenCalledTimes(2);
      expect(discoveredDevice.updateStatus).toHaveBeenLastCalledWith({ ...activeStatus, battery: 79 });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(cloud.getDeviceProperties).toHaveBeenCalledTimes(2);
    },
  );

  it('uses polling when MQTT is unavailable and repairs a missing device timer', async () => {
    const { platform, cloud, log } = createPlatform({ refreshInterval: 120 });
    (platform as any).devices.set(cloudDevice.did, discoveredDevice);
    (platform as any).cloudDevices.set(cloudDevice.did, cloudDevice);
    cloud.connectMqtt.mockResolvedValueOnce(false);

    await platform.onConfigure();
    await platform.onConfigure();

    expect(log.info).toHaveBeenCalledWith(`Using cloud polling for ${discoveredDevice.name}`);
    const existingTimer = (platform as any).devicePollingTimers.get(cloudDevice.did);
    clearTimeout(existingTimer);
    (platform as any).devicePollingTimers.delete(cloudDevice.did);

    await vi.advanceTimersByTimeAsync(120_000);

    expect((platform as any).devicePollingTimers.has(cloudDevice.did)).toBe(true);
    (platform as any).scheduleDevicePoll(cloudDevice.did);
    expect((platform as any).devicePollingTimers.has(cloudDevice.did)).toBe(true);

    (platform as any).handleDeviceStatus('unknown-device', activeStatus);
    expect(discoveredDevice.updateStatus).not.toHaveBeenCalled();
  });

  it('polls active devices more frequently and idle devices less frequently', async () => {
    const { platform, cloud, log } = createPlatform({ refreshInterval: 120 });
    (platform as any).devices.set(cloudDevice.did, discoveredDevice);
    cloud.getDeviceProperties.mockResolvedValueOnce(activeStatus).mockResolvedValueOnce({ ...activeStatus, state: MovaState.Idle, status: MovaStatus.Idle });

    await platform.onConfigure();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(discoveredDevice.updateStatus).toHaveBeenCalledWith(activeStatus);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(discoveredDevice.updateStatus).toHaveBeenCalledWith({ ...activeStatus, state: MovaState.Idle, status: MovaStatus.Idle });
    expect(log.info).toHaveBeenCalledWith('Device vacuum-1 state changed: polling interval now 120s (idle)');
  });

  it('reschedules polling after empty responses and request failures', async () => {
    const { platform, cloud, log } = createPlatform({ refreshInterval: 120 });
    (platform as any).devices.set(cloudDevice.did, discoveredDevice);
    cloud.getDeviceProperties.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('offline'));

    await platform.onConfigure();
    await vi.advanceTimersByTimeAsync(120_000);
    expect((platform as any).devicePollingTimers.has(cloudDevice.did)).toBe(true);

    await vi.advanceTimersByTimeAsync(120_000);

    expect(log.error).toHaveBeenCalledWith('Failed to get status for vacuum-1: Error: offline');
    expect((platform as any).devicePollingTimers.has(cloudDevice.did)).toBe(true);
  });

  it('disconnects cloud, clears timers, and unregisters devices on shutdown when configured', async () => {
    const { platform, cloud } = createPlatform({ unregisterOnShutdown: true });
    (platform as any).devices.set(cloudDevice.did, discoveredDevice);

    await platform.onConfigure();
    expect((platform as any).statusInterval).not.toBeNull();
    expect((platform as any).devicePollingTimers.size).toBe(1);

    await platform.onShutdown('test');

    expect(cloud.disconnect).toHaveBeenCalled();
    expect(platform.unregisterAllDevices).toHaveBeenCalled();
    expect((platform as any).statusInterval).toBeNull();
    expect((platform as any).devicePollingTimers.size).toBe(0);
  });

  it('does not publish or reschedule an in-flight poll after shutdown', async () => {
    const { platform, cloud } = createPlatform({ refreshInterval: 120 });
    (platform as any).devices.set(cloudDevice.did, discoveredDevice);

    let resolveStatus: (status: DeviceStatus | null) => void = () => {};
    const pendingStatus = new Promise<DeviceStatus | null>((resolve) => {
      resolveStatus = resolve;
    });
    cloud.getDeviceProperties.mockReturnValueOnce(pendingStatus);

    await platform.onConfigure();
    vi.advanceTimersByTime(120_000);
    await platform.onShutdown('test');
    resolveStatus(activeStatus);
    await Promise.resolve();
    await Promise.resolve();

    expect(discoveredDevice.updateStatus).not.toHaveBeenCalled();
    expect((platform as any).devicePollingTimers.size).toBe(0);
    (platform as any).scheduleDevicePoll(cloudDevice.did);
    expect((platform as any).devicePollingTimers.size).toBe(0);
  });
});
