import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getMovaApiUrl,
  getMovaSendCommandEndpoint,
  getMovaTenantId,
  getMovaUserAgent,
  getOperationalErrorFromMova,
  getOperationalStateFromMova,
  isSupportedModel,
} from '../src/constants.js';
import { discoverAndRegisterDevices } from '../src/mova.js';
import { MovaCleaningMode, MovaErrorCode, MovaFanSpeed, MovaState, MovaStatus, MovaWaterFlow, type DeviceStatus, type MovaDevice, type RoomInfo } from '../src/types.js';

type CommandHandler = (data?: unknown) => Promise<void>;

const rvcMock = vi.hoisted(() => {
  class FakeRoboticVacuumCleaner {
    static instances: FakeRoboticVacuumCleaner[] = [];

    public uniqueId = '';
    public readonly handlers = new Map<string, CommandHandler>();
    public readonly attributes: Array<{ cluster: string; attribute: string; value: unknown }> = [];
    public readonly constructorArgs: unknown[];
    public readonly options: Record<string, unknown>;
    public readonly serviceArea: Record<string, unknown> = {};

    stateOf() {
      return this.serviceArea;
    }

    async setStateOf(_server: unknown, values: Record<string, unknown>) {
      Object.assign(this.serviceArea, values);
      for (const [attribute, value] of Object.entries(values)) this.setAttribute('ServiceArea', attribute, value);
    }

    constructor(...args: unknown[]) {
      this.constructorArgs = args;
      this.options = args[2] as Record<string, unknown>;
      Object.assign(this.serviceArea, this.options);
      FakeRoboticVacuumCleaner.instances.push(this);
    }

    addCommandHandler(command: string, handler: CommandHandler): void {
      this.handlers.set(command, handler);
    }

    setAttribute(cluster: string, attribute: string, value: unknown): void {
      this.attributes.push({ cluster, attribute, value });
    }

    async execute(command: string, data?: unknown): Promise<void> {
      if (command === 'selectAreas') {
        // The real server validates and writes this value. No plugin handler is needed.
        this.serviceArea.selectedAreas = (data as { request: { newAreas: number[] } }).request.newAreas;
        return;
      }
      const handler = this.handlers.get(command);
      if (!handler) {
        throw new Error(`Missing command handler: ${command}`);
      }
      await handler(data);
    }

    lastAttribute(cluster: string, attribute: string): unknown {
      if (cluster === 'ServiceArea') return this.serviceArea[attribute];
      const matches = this.attributes.filter((entry) => entry.cluster === cluster && entry.attribute === attribute);
      return matches.at(-1)?.value;
    }
  }

  return { FakeRoboticVacuumCleaner };
});

vi.mock('matterbridge/devices', () => ({
  RoboticVacuumCleaner: rvcMock.FakeRoboticVacuumCleaner,
}));

const RvcOperationalState = {
  Running: 1,
  Paused: 2,
  UnableToCompleteOperation: 2,
  Stuck: 65,
  SeekingCharger: 64,
  Charging: 65,
  Docked: 66,
} as const;

const rooms: RoomInfo[] = [
  { id: 11, name: 'Kitchen', roomType: 4, floorNumber: 0 },
  { id: 12, name: 'Hallway', roomType: 8 },
];

const movaDevice: MovaDevice = {
  did: 'vacuum-1',
  name: 'MOVA S70',
  model: 'mova.vacuum.s70',
  mac: '00:11:22:33:44:55',
  online: true,
  ownerId: 'owner-1',
};

function status(overrides: Partial<DeviceStatus> = {}): DeviceStatus {
  return {
    state: MovaState.Idle,
    status: MovaStatus.Charging,
    battery: 87,
    fanSpeed: MovaFanSpeed.Standard,
    waterFlow: MovaWaterFlow.Medium,
    cleaningMode: MovaCleaningMode.SweepingAndMopping,
    errorCode: MovaErrorCode.None,
    ...overrides,
  };
}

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
  return {
    locate: vi.fn(async () => true),
    stopCleaning: vi.fn(async () => true),
    startCleaning: vi.fn(async () => true),
    cleanRooms: vi.fn(async () => true),
    pauseCleaning: vi.fn(async () => true),
    resumeCleaning: vi.fn(async () => true),
    goHome: vi.fn(async () => true),
  };
}

async function createRegisteredVacuum(options: { config?: Record<string, unknown>; initialStatus?: DeviceStatus | null; roomList?: RoomInfo[] } = {}) {
  const log = createLog();
  const cloud = createCloud();
  const registerDevice = vi.fn(async () => {});
  const platform = {
    log,
    config: options.config ?? {},
    refreshAfterCommand: vi.fn(),
    registerDevice,
  };

  const registered = await discoverAndRegisterDevices(platform as never, cloud as never, movaDevice, options.roomList ?? rooms, options.initialStatus ?? status());
  const endpoint = rvcMock.FakeRoboticVacuumCleaner.instances.at(-1);

  if (!registered || !endpoint) {
    throw new Error('Expected test vacuum to be registered');
  }

  return { registered, endpoint, cloud, log, registerDevice, refreshAfterCommand: platform.refreshAfterCommand };
}

async function waitForCommandSideEffects(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('MOVA to Matter status mapping', () => {
  it('builds stable MOVA API identifiers used by cloud requests', () => {
    expect(getMovaApiUrl('eu')).toBe('https://eu.iot.mova-tech.com:13267');
    expect(getMovaSendCommandEndpoint()).toBe('/dreame-iot-com-eu/device/sendCommand');
    expect(getMovaSendCommandEndpoint('us.iot.mova-tech.com')).toBe('/dreame-iot-com-us/device/sendCommand');
    expect(getMovaTenantId()).toBe('000002');
    expect(getMovaUserAgent()).toContain('Mova_Smarthome');
    expect(isSupportedModel('mova.vacuum.s70')).toBe(true);
    expect(isSupportedModel('dreame.vacuum.r20')).toBe(false);
  });

  it('treats definitive dock statuses as authoritative when stale state still says cleaning', () => {
    expect(getOperationalStateFromMova(MovaState.ManualCleaning, MovaStatus.Charging)).toBe(RvcOperationalState.Charging);
    expect(getOperationalStateFromMova(MovaState.ZonedCleaning, MovaStatus.ChargingComplete)).toBe(RvcOperationalState.Docked);
  });

  it('uses active states, known statuses, known states, and safe fallbacks in priority order', () => {
    expect(getOperationalStateFromMova(MovaState.FastMapping, MovaStatus.Unknown)).toBe(RvcOperationalState.Running);
    expect(getOperationalStateFromMova(MovaState.Unknown, MovaStatus.BackHome)).toBe(RvcOperationalState.SeekingCharger);
    expect(getOperationalStateFromMova(MovaState.Dormant, MovaStatus.Unknown)).toBe(RvcOperationalState.Docked);
    expect(getOperationalStateFromMova(999 as MovaState, MovaStatus.Unknown)).toBe(RvcOperationalState.Running);
    expect(getOperationalStateFromMova(MovaState.Unknown, MovaStatus.Unknown)).toBe(0);
    expect(getOperationalStateFromMova(-999 as MovaState, MovaStatus.Unknown)).toBe(RvcOperationalState.Docked);
  });

  it('keeps paused status higher priority than active states', () => {
    expect(getOperationalStateFromMova(MovaState.Cleaning, MovaStatus.Paused)).toBe(RvcOperationalState.Paused);
  });

  it('maps unknown real error codes to a generic Matter operational error but ignores device-specific non-errors', () => {
    expect(getOperationalErrorFromMova(42 as MovaErrorCode)).toBe(RvcOperationalState.UnableToCompleteOperation);
    expect(getOperationalErrorFromMova(43 as MovaErrorCode)).toBeNull();
    expect(getOperationalErrorFromMova(150 as MovaErrorCode)).toBe(RvcOperationalState.UnableToCompleteOperation);
  });

  it('maps physical blockage errors to Matter stuck so controllers can show actionable failures', () => {
    expect(getOperationalErrorFromMova(MovaErrorCode.MainBrushJammed)).toBe(RvcOperationalState.Stuck);
  });
});

describe('MOVA robotic vacuum endpoint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rvcMock.FakeRoboticVacuumCleaner.instances = [];
  });

  it('registers a Matter RVC with service areas generated from rooms', async () => {
    const { registered, endpoint, registerDevice } = await createRegisteredVacuum();

    expect(registerDevice).toHaveBeenCalledWith(endpoint);
    expect(registered.did).toBe(movaDevice.did);
    expect(endpoint.uniqueId).toBe(movaDevice.did);

    expect(endpoint.constructorArgs[0]).toBe('MOVA S70');
    expect(endpoint.options.mode).toBe('server');
    expect(endpoint.handlers.has('selectAreas')).toBe(false);
    expect(endpoint.options.supportedAreas).toEqual([
      {
        areaId: 11,
        mapId: null,
        areaInfo: {
          locationInfo: { locationName: 'Kitchen', floorNumber: 0, areaType: 47 },
          landmarkInfo: null,
        },
      },
      {
        areaId: 12,
        mapId: null,
        areaInfo: {
          locationInfo: { locationName: 'Hallway', floorNumber: null, areaType: 16 },
          landmarkInfo: null,
        },
      },
    ]);
    expect(endpoint.options.selectedAreas).toEqual([]);
    expect(endpoint.options.progress).toEqual([]);
    expect(endpoint.options.supportedMaps).toEqual([]);
  });

  it('returns null and logs when Matterbridge rejects device registration', async () => {
    const log = createLog();
    const registerError = new Error('registration failed');
    const platform = {
      log,
      config: {},
      registerDevice: vi.fn(async () => {
        throw registerError;
      }),
    };

    await expect(discoverAndRegisterDevices(platform as never, createCloud() as never, movaDevice, rooms, status())).resolves.toBeNull();
    expect(log.error).toHaveBeenCalledWith(`Failed to register device ${movaDevice.name}: ${registerError}`);
  });

  it('uses a whole-home fallback area when the cloud has not supplied rooms yet', async () => {
    const { endpoint } = await createRegisteredVacuum({ roomList: [] });

    expect(endpoint.options.supportedAreas).toEqual([
      {
        areaId: 1,
        mapId: null,
        areaInfo: {
          locationInfo: { locationName: 'Home', floorNumber: null, areaType: null },
          landmarkInfo: null,
        },
      },
    ]);
    expect(endpoint.options.selectedAreas).toEqual([]);
  });

  it('starts whole-home cleaning with the configured suction and vacuum/mop mode', async () => {
    const { endpoint, refreshAfterCommand, cloud } = await createRegisteredVacuum({
      config: { suctionLevel: 'max', vacuumAndMopMode: 'vac-then-mop' },
    });

    await endpoint.execute('changeToMode', { cluster: 'rvcCleanMode', request: { newMode: 7 } });
    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: 2 } });

    expect(cloud.startCleaning).toHaveBeenCalledWith(movaDevice.did, MovaCleaningMode.MoppingAfterSweeping, MovaFanSpeed.Max);
    expect(cloud.cleanRooms).not.toHaveBeenCalled();
    expect(refreshAfterCommand).toHaveBeenCalledExactlyOnceWith(movaDevice.did);
  });

  it('exposes suction variants as Matter clean modes', async () => {
    const { endpoint, cloud } = await createRegisteredVacuum();

    expect(endpoint.options.supportedCleanModes).toEqual([
      { label: 'Vacuum Quiet', mode: 0, modeTags: [{ value: 16385 }, { value: 2 }] },
      { label: 'Vacuum Standard', mode: 1, modeTags: [{ value: 16385 }, { value: 6 }] },
      { label: 'Vacuum Intense', mode: 2, modeTags: [{ value: 16385 }, { value: 7 }] },
      { label: 'Vacuum Max', mode: 3, modeTags: [{ value: 16385 }, { value: 16384 }] },
      { label: 'Vacuum & Mop Quiet', mode: 4, modeTags: [{ value: 16385 }, { value: 16386 }, { value: 2 }] },
      { label: 'Vacuum & Mop Standard', mode: 5, modeTags: [{ value: 16385 }, { value: 16386 }, { value: 6 }] },
      { label: 'Vacuum & Mop Intense', mode: 6, modeTags: [{ value: 16385 }, { value: 16386 }, { value: 7 }] },
      { label: 'Vacuum & Mop Max', mode: 7, modeTags: [{ value: 16385 }, { value: 16386 }, { value: 16384 }] },
      { label: 'Mop Only', mode: 8, modeTags: [{ value: 16386 }] },
    ]);

    await endpoint.execute('changeToMode', { cluster: 'rvcCleanMode', request: { newMode: 3 } });
    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: 2 } });

    expect(cloud.startCleaning).toHaveBeenCalledWith(movaDevice.did, MovaCleaningMode.SweepingAndMopping, MovaFanSpeed.Max);
  });

  it('ignores malformed, unsupported, and app-only mode changes without sending cloud commands', async () => {
    const { endpoint, cloud, log } = await createRegisteredVacuum();

    await endpoint.execute('changeToMode');
    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: {} });
    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: '2' } });
    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: 3 } });
    await endpoint.execute('changeToMode', { cluster: 'rvcCleanMode', request: { newMode: 99 } });

    expect(log.warn).toHaveBeenCalledWith('changeToMode: newMode is undefined, cannot process command');
    expect(log.warn).toHaveBeenCalledWith('Mapping mode (3) cannot be started via Matter - use the Mova app to initiate mapping');
    expect(log.warn).toHaveBeenCalledWith('Unsupported clean mode 99');
    expect(cloud.startCleaning).not.toHaveBeenCalled();
    expect(cloud.cleanRooms).not.toHaveBeenCalled();
    expect(cloud.stopCleaning).not.toHaveBeenCalled();
  });

  it('optimistically updates Matter state and rolls back when a cloud command fails', async () => {
    const { endpoint, refreshAfterCommand, cloud, log } = await createRegisteredVacuum();
    cloud.startCleaning.mockResolvedValueOnce(false);

    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: 2 } });

    expect(cloud.startCleaning).toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(`Start cleaning for ${movaDevice.name} failed; reverting optimistic Matter state`);
    expect(endpoint.lastAttribute('RvcRunMode', 'currentMode')).toBe(1);
    expect(endpoint.lastAttribute('RvcOperationalState', 'operationalState')).toBe(RvcOperationalState.Charging);
    expect(refreshAfterCommand).not.toHaveBeenCalled();
  });

  it('logs rejected cloud commands and rolls back optimistic state', async () => {
    const { endpoint, cloud, log } = await createRegisteredVacuum();
    cloud.startCleaning.mockRejectedValueOnce(new Error('network unavailable'));

    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: 2 } });
    await waitForCommandSideEffects();

    expect(log.error).toHaveBeenCalledWith(`Start cleaning for ${movaDevice.name} failed: Error: network unavailable`);
    expect(endpoint.lastAttribute('RvcRunMode', 'currentMode')).toBe(1);
    expect(endpoint.lastAttribute('RvcOperationalState', 'operationalState')).toBe(RvcOperationalState.Charging);
  });

  it('cleans only selected rooms when the service-area selection is narrower than the whole home', async () => {
    const { registered, endpoint, refreshAfterCommand, cloud } = await createRegisteredVacuum();

    await endpoint.execute('selectAreas', { request: { newAreas: [12] } });
    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: 2 } });

    expect(cloud.cleanRooms).toHaveBeenCalledWith(movaDevice.did, [12], 1, MovaCleaningMode.SweepingAndMopping, MovaFanSpeed.Standard);
    expect(cloud.startCleaning).not.toHaveBeenCalled();
    expect(endpoint.lastAttribute('ServiceArea', 'selectedAreas')).toEqual([12]);
    expect(endpoint.serviceArea.progress).toEqual([{ areaId: 12, status: 0, totalOperationalTime: null }]);
    registered.updateStatus(status({ state: MovaState.ZonedCleaning, status: MovaStatus.SegmentCleaning }));
    expect(endpoint.serviceArea.progress).toEqual([{ areaId: 12, status: 1, totalOperationalTime: null }]);
    expect(refreshAfterCommand).toHaveBeenCalledExactlyOnceWith(movaDevice.did);
  });

  it('does not invent a current room from selection order', async () => {
    const { endpoint, cloud } = await createRegisteredVacuum();

    await endpoint.execute('selectAreas', { request: { newAreas: [12, 11] } });
    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: 2 } });

    expect(cloud.startCleaning).toHaveBeenCalledWith(movaDevice.did, MovaCleaningMode.SweepingAndMopping, MovaFanSpeed.Standard);
    await waitForCommandSideEffects();
    expect(endpoint.lastAttribute('ServiceArea', 'currentArea')).toBeNull();
  });

  it('treats an empty service-area selection as all rooms, matching Matter controller semantics', async () => {
    const { endpoint, cloud } = await createRegisteredVacuum();

    await endpoint.execute('selectAreas', { request: { newAreas: [] } });
    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: 2 } });

    expect(endpoint.lastAttribute('ServiceArea', 'selectedAreas')).toEqual([]);
    expect(cloud.startCleaning).toHaveBeenCalledWith(movaDevice.did, MovaCleaningMode.SweepingAndMopping, MovaFanSpeed.Standard);
    await waitForCommandSideEffects();
    expect(endpoint.lastAttribute('ServiceArea', 'currentArea')).toBeNull();
  });

  it('does not change cleaning mode while the vacuum is actively running', async () => {
    const { endpoint, cloud, log } = await createRegisteredVacuum();

    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: 2 } });
    await endpoint.execute('changeToMode', { cluster: 'rvcCleanMode', request: { newMode: 2 } });
    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: 2 } });

    expect(log.warn).toHaveBeenCalledWith('Cannot change clean mode while actively cleaning - pause or stop first');
    expect(cloud.startCleaning).toHaveBeenLastCalledWith(movaDevice.did, MovaCleaningMode.SweepingAndMopping, MovaFanSpeed.Standard);
  });

  it('pauses, resumes, stops, identifies, and returns home through the expected cloud commands', async () => {
    const { endpoint, refreshAfterCommand, cloud } = await createRegisteredVacuum();

    await endpoint.execute('identify');
    await endpoint.execute('pause');
    await endpoint.execute('resume');
    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: 1 } });
    await endpoint.execute('goHome');

    expect(cloud.locate).toHaveBeenCalledWith(movaDevice.did);
    expect(cloud.pauseCleaning).toHaveBeenCalledWith(movaDevice.did);
    expect(cloud.resumeCleaning).toHaveBeenCalledWith(movaDevice.did);
    expect(cloud.stopCleaning).toHaveBeenCalledTimes(2);
    expect(cloud.goHome).toHaveBeenCalledWith(movaDevice.did);
    await waitForCommandSideEffects();
    expect(endpoint.lastAttribute('ServiceArea', 'currentArea')).toBeNull();
    expect(refreshAfterCommand).toHaveBeenCalledTimes(5);
  });

  it('rolls back Matter state when stopping fails after an optimistic idle update', async () => {
    const { endpoint, cloud, log } = await createRegisteredVacuum();
    cloud.stopCleaning.mockResolvedValueOnce(false);

    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: 1 } });
    await waitForCommandSideEffects();

    expect(cloud.stopCleaning).toHaveBeenCalledWith(movaDevice.did);
    expect(log.warn).toHaveBeenCalledWith(`Stop cleaning for ${movaDevice.name} failed; reverting optimistic Matter state`);
    expect(endpoint.lastAttribute('RvcRunMode', 'currentMode')).toBe(1);
    expect(endpoint.lastAttribute('RvcOperationalState', 'operationalState')).toBe(RvcOperationalState.Charging);
  });

  it('rolls back Matter state when returning to dock fails', async () => {
    const { endpoint, cloud, log } = await createRegisteredVacuum({
      initialStatus: status({ state: MovaState.Cleaning, status: MovaStatus.Sweeping, currentArea: 12 }),
    });
    cloud.goHome.mockResolvedValueOnce(false);

    await endpoint.execute('goHome');
    await waitForCommandSideEffects();

    expect(cloud.stopCleaning).toHaveBeenCalledWith(movaDevice.did);
    expect(cloud.goHome).toHaveBeenCalledWith(movaDevice.did);
    expect(log.warn).toHaveBeenCalledWith(`Return to dock for ${movaDevice.name} failed; reverting optimistic Matter state`);
    expect(endpoint.attributes).toContainEqual({ cluster: 'RvcRunMode', attribute: 'currentMode', value: 2 });
    expect(endpoint.attributes).toContainEqual({ cluster: 'RvcOperationalState', attribute: 'operationalState', value: RvcOperationalState.Running });
    expect(endpoint.attributes).toContainEqual({ cluster: 'ServiceArea', attribute: 'currentArea', value: 12 });
  });

  it('updates Matter attributes from cloud status without letting stale cleaning states override docked status', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();

    registered.updateStatus(
      status({
        state: MovaState.ManualCleaning,
        status: MovaStatus.Charging,
        battery: 100,
        currentArea: 12,
      }),
    );

    expect(endpoint.lastAttribute('RvcOperationalState', 'operationalState')).toBe(RvcOperationalState.Charging);
    expect(endpoint.lastAttribute('RvcRunMode', 'currentMode')).toBe(1);
    expect(endpoint.lastAttribute('PowerSource', 'batPercentRemaining')).toBe(200);
    expect(endpoint.lastAttribute('PowerSource', 'batChargeState')).toBe(2);
    expect(endpoint.lastAttribute('ServiceArea', 'currentArea')).toBe(12);
  });

  it('does not let stale charging status override high-confidence cleaning state', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();

    registered.updateStatus(
      status({
        state: MovaState.Cleaning,
        status: MovaStatus.Charging,
      }),
    );

    expect(endpoint.lastAttribute('RvcOperationalState', 'operationalState')).toBe(RvcOperationalState.Running);
    expect(endpoint.lastAttribute('RvcRunMode', 'currentMode')).toBe(2);
  });

  it('clears stale charging at start and prioritizes BackHome through the S70 return trip', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();
    await endpoint.execute('changeToMode', { request: { newMode: 2 } });
    expect(endpoint.lastAttribute('PowerSource', 'batChargeState')).toBe(3);
    registered.updateStatus(status({ state: MovaState.Charging, status: MovaStatus.SegmentCleaning, battery: 0 }));
    expect(endpoint.lastAttribute('PowerSource', 'batChargeState')).toBe(3);
    expect(endpoint.lastAttribute('PowerSource', 'batPercentRemaining')).toBe(174);
    for (const state of [1, 5]) {
      registered.updateStatus(status({ state, status: MovaStatus.BackHome }));
      expect(endpoint.lastAttribute('RvcOperationalState', 'operationalState')).toBe(RvcOperationalState.SeekingCharger);
      expect(endpoint.lastAttribute('RvcRunMode', 'currentMode')).toBe(1);
      expect(endpoint.lastAttribute('PowerSource', 'batChargeState')).toBe(3);
    }
    registered.updateStatus(status({ state: MovaState.Charging }));
    expect(endpoint.lastAttribute('PowerSource', 'batChargeState')).toBe(1);
  });

  it('keeps run mode cleaning when MOVA reports a generic cleaning status with a stale paused state', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();

    registered.updateStatus(
      status({
        state: MovaState.Paused,
        status: MovaStatus.Cleaning,
      }),
    );

    expect(endpoint.lastAttribute('RvcOperationalState', 'operationalState')).toBe(RvcOperationalState.Running);
    expect(endpoint.lastAttribute('RvcRunMode', 'currentMode')).toBe(2);
  });

  it('reflects active cleaning, mapping, clean-mode, battery, and error changes from cloud status', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();

    registered.updateStatus(
      status({
        state: MovaState.Cleaning,
        status: MovaStatus.Sweeping,
        battery: 50,
        cleaningMode: MovaCleaningMode.Mopping,
        errorCode: MovaErrorCode.MainBrushJammed,
      }),
    );
    registered.updateStatus(status({ state: MovaState.FastMapping, status: MovaStatus.FastMapping, battery: 100 }));
    registered.updateStatus(status({ state: MovaState.Idle, status: MovaStatus.Idle, battery: 100 }));

    expect(endpoint.attributes).toContainEqual({ cluster: 'RvcOperationalState', attribute: 'operationalState', value: RvcOperationalState.Running });
    expect(endpoint.attributes).toContainEqual({ cluster: 'RvcRunMode', attribute: 'currentMode', value: 2 });
    expect(endpoint.attributes).toContainEqual({ cluster: 'RvcRunMode', attribute: 'currentMode', value: 3 });
    expect(endpoint.attributes).toContainEqual({ cluster: 'RvcCleanMode', attribute: 'currentMode', value: 8 });
    expect(endpoint.attributes).toContainEqual({ cluster: 'RvcOperationalState', attribute: 'operationalError', value: { errorStateId: RvcOperationalState.Stuck } });
    expect(endpoint.attributes).toContainEqual({ cluster: 'PowerSource', attribute: 'batChargeState', value: 2 });
    expect(endpoint.attributes).toContainEqual({ cluster: 'PowerSource', attribute: 'batChargeState', value: 3 });
  });

  it('keeps the previous battery attributes when MQTT sends a partial zero-battery update', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();

    registered.updateStatus(status({ battery: 73 }));
    registered.updateStatus(status({ battery: 0 }));

    expect(endpoint.lastAttribute('PowerSource', 'batPercentRemaining')).toBe(146);
  });

  it('reports the single requested service for generic cleaning without inventing a position', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();
    await endpoint.execute('selectAreas', { request: { newAreas: [12] } });
    await endpoint.execute('changeToMode', { request: { newMode: 2 } });
    registered.updateStatus(status({ state: MovaState.Cleaning, status: MovaStatus.Sweeping }));
    expect(endpoint.serviceArea).toMatchObject({ currentArea: null, progress: [{ areaId: 12, status: 1 }] });
    registered.updateStatus(status({ state: MovaState.Returning, status: MovaStatus.BackHome, currentArea: 11 }));
    expect(endpoint.serviceArea).toMatchObject({ currentArea: 11, progress: [{ areaId: 12, status: 3 }] });
    registered.updateStatus(status({ state: MovaState.Cleaning, status: MovaStatus.Sweeping }));
    expect(endpoint.serviceArea).toMatchObject({ currentArea: null, progress: [{ areaId: 12, status: 0 }] });
  });

  it('keeps MQTT progress when the start command acknowledgement arrives later', async () => {
    const { registered, endpoint, cloud } = await createRegisteredVacuum();
    await endpoint.execute('selectAreas', { request: { newAreas: [12] } });
    cloud.cleanRooms.mockImplementationOnce(async () => {
      registered.updateStatus(status({ state: MovaState.ZonedCleaning, status: MovaStatus.SegmentCleaning }));
      return true;
    });
    await endpoint.execute('changeToMode', { request: { newMode: 2 } });
    expect(endpoint.serviceArea).toMatchObject({ currentArea: 12, progress: [{ areaId: 12, status: 1 }] });
  });

  it('keeps a map that arrives before the cloud acknowledgement and cleaning confirmation', async () => {
    const { registered, endpoint, cloud } = await createRegisteredVacuum();
    await endpoint.execute('selectAreas', { request: { newAreas: [11, 12] } });
    cloud.startCleaning.mockImplementationOnce(async () => {
      registered.updateRooms([], { receivedAt: Date.now(), currentArea: 12, pending: [11, 12] });
      return true;
    });
    await endpoint.execute('changeToMode', { request: { newMode: 2 } });
    expect(endpoint.serviceArea.currentArea).toBeNull();
    registered.updateStatus(status({ state: MovaState.Paused, status: MovaStatus.SegmentCleaning }));
    expect(endpoint.serviceArea).toMatchObject({ currentArea: 12, progress: [{ status: 0 }, { status: 1 }] });
  });

  it('requires explicit completion, preserves it on stop and ignores maps from other jobs', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();
    const cleaning = status({ state: MovaState.Paused, status: MovaStatus.SegmentCleaning });
    await endpoint.execute('selectAreas', { request: { newAreas: [11, 12] } });
    await endpoint.execute('changeToMode', { request: { newMode: 2 } });
    registered.updateStatus(cleaning);
    registered.updateRooms([], { receivedAt: 0, currentArea: 12, completed: [11] });
    expect(endpoint.serviceArea).toMatchObject({ currentArea: null, progress: [{ status: 0 }, { status: 0 }] });
    registered.updateRooms([], { receivedAt: Date.now(), currentArea: 11 });
    registered.updateRooms([], { receivedAt: Date.now(), currentArea: 12 });
    expect(endpoint.serviceArea).toMatchObject({ currentArea: 12, progress: [{ status: 0 }, { status: 1 }] });
    registered.updateRooms([], { receivedAt: Date.now(), completed: [12], pending: [11] });
    expect(endpoint.serviceArea).toMatchObject({ currentArea: null, progress: [{ status: 0 }, { status: 3 }] });
    await endpoint.execute('goHome');
    registered.updateRooms([], { receivedAt: Date.now(), currentArea: 11, completed: [11, 12] });
    expect(endpoint.serviceArea).toMatchObject({ currentArea: null, progress: [{ status: 2 }, { status: 3 }] });
    await endpoint.execute('changeToMode', { request: { newMode: 2 } });
    registered.updateStatus(cleaning);
    expect(endpoint.serviceArea).toMatchObject({ currentArea: null, progress: [{ status: 0 }, { status: 0 }] });
  });

  it('builds unrestricted progress from known rooms only and filters conflicting evidence', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();
    registered.updateStatus(status({ state: MovaState.Cleaning, status: MovaStatus.Cleaning }));
    registered.updateRooms(rooms, { receivedAt: Date.now(), currentArea: 99, completed: [11, 12, 99], pending: [12] });
    expect(endpoint.serviceArea).toMatchObject({
      selectedAreas: [],
      currentArea: null,
      progress: [
        { areaId: 11, status: 3 },
        { areaId: 12, status: 0 },
      ],
    });
    registered.updateRooms([], { receivedAt: Date.now(), currentArea: 12 });
    expect(endpoint.serviceArea).toMatchObject({
      currentArea: 12,
      progress: [
        { areaId: 11, status: 3 },
        { areaId: 12, status: 1 },
      ],
    });
    registered.updateStatus(status({ state: MovaState.Washing, status: MovaStatus.Washing }));
    registered.updateRooms([], { receivedAt: Date.now(), currentArea: 11, completed: [12] });
    expect(endpoint.serviceArea).toMatchObject({
      currentArea: null,
      progress: [
        { areaId: 11, status: 3 },
        { areaId: 12, status: 0 },
      ],
    });
  });

  it('keeps the last reported room across partial updates, clears unknown IDs and never assumes a route', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();
    const cleaning = status({ state: MovaState.Cleaning, status: MovaStatus.Sweeping });
    await endpoint.execute('selectAreas', { request: { newAreas: [12, 11] } });
    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: 2 } });
    registered.updateStatus(cleaning);
    expect(endpoint.serviceArea).toMatchObject({
      currentArea: null,
      progress: [
        { areaId: 12, status: 0 },
        { areaId: 11, status: 0 },
      ],
    });
    registered.updateStatus({ ...cleaning, currentArea: 11 });
    registered.updateStatus({ ...cleaning, battery: 79 });
    expect(endpoint.serviceArea).toMatchObject({
      currentArea: 11,
      progress: [
        { areaId: 12, status: 0 },
        { areaId: 11, status: 1 },
      ],
    });
    registered.updateStatus({ ...cleaning, currentArea: 12 });
    expect(endpoint.serviceArea).toMatchObject({
      currentArea: 12,
      progress: [
        { areaId: 12, status: 1 },
        { areaId: 11, status: 0 },
      ],
    });
    registered.updateStatus({ ...cleaning, currentArea: 99 });
    expect(endpoint.serviceArea.currentArea).toBeNull();
    registered.updateStatus({ ...cleaning, currentArea: 12 });
    registered.updateRooms([{ id: 11, name: 'Kitchen' }]);
    expect(endpoint.serviceArea).toMatchObject({ currentArea: null, selectedAreas: [11], progress: [{ areaId: 11, status: 0 }] });
    registered.updateStatus(cleaning);
    expect(endpoint.serviceArea.currentArea).toBeNull();
    registered.updateStatus(status());
    expect(endpoint.serviceArea.progress).toMatchObject([{ areaId: 11, status: 3 }]);
  });

  it('keeps an unrestricted job dynamic and retains its final progress until the next run', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();
    const cleaning = status({ state: MovaState.Cleaning, status: MovaStatus.Sweeping });
    registered.updateStatus(cleaning);
    expect(endpoint.serviceArea.progress).toEqual([]);
    registered.updateStatus({ ...cleaning, currentArea: 11 });
    registered.updateStatus({ ...cleaning, currentArea: null });
    expect(endpoint.serviceArea.currentArea).toBeNull();
    registered.updateStatus({ ...cleaning, currentArea: 12 });
    expect(endpoint.serviceArea).toMatchObject({
      selectedAreas: [],
      currentArea: 12,
      progress: [
        { areaId: 11, status: 0 },
        { areaId: 12, status: 1 },
      ],
    });
    registered.updateStatus(status({ state: MovaState.Returning, status: MovaStatus.BackHome }));
    registered.updateStatus(status());
    expect(endpoint.serviceArea).toMatchObject({
      currentArea: null,
      progress: [
        { areaId: 11, status: 3 },
        { areaId: 12, status: 3 },
      ],
    });
    registered.updateStatus(cleaning);
    expect(endpoint.serviceArea.progress).toEqual([]);
  });

  it('distinguishes travel, dock breaks and paused work from a confirmed segment clean', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();
    const cleaning = status({ state: MovaState.ZonedCleaning, status: MovaStatus.SegmentCleaning });
    await endpoint.execute('selectAreas', { request: { newAreas: [12] } });
    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: 2 } });
    registered.updateStatus(status());
    registered.updateStatus({ ...cleaning, currentArea: 11 });
    expect(endpoint.serviceArea).toMatchObject({ currentArea: 11, progress: [{ areaId: 12, status: 0 }] });
    registered.updateStatus({ ...cleaning, currentArea: 12 });
    registered.updateStatus(status({ state: MovaState.Paused, status: MovaStatus.Paused }));
    expect(endpoint.serviceArea).toMatchObject({ currentArea: 12, progress: [{ areaId: 12, status: 0 }] });
    registered.updateStatus(status({ state: MovaState.Washing, status: MovaStatus.Washing }));
    expect(endpoint.serviceArea).toMatchObject({ currentArea: null, progress: [{ areaId: 12, status: 0 }] });
    registered.updateStatus(cleaning);
    expect(endpoint.serviceArea).toMatchObject({ currentArea: 12, progress: [{ areaId: 12, status: 1 }] });
    registered.updateStatus({ ...cleaning, currentArea: null });
    expect(endpoint.serviceArea.currentArea).toBeNull();
  });

  it.each(['stop', 'goHome', 'fault'])('marks unfinished work skipped on %s', async (action) => {
    const { registered, endpoint } = await createRegisteredVacuum();
    await endpoint.execute('selectAreas', { request: { newAreas: [12, 11] } });
    await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: 2 } });
    registered.updateStatus(status({ state: MovaState.Cleaning, status: MovaStatus.Sweeping, currentArea: 12 }));
    if (action === 'fault') registered.updateStatus(status({ state: MovaState.Error, status: MovaStatus.Error, errorCode: MovaErrorCode.MainBrushJammed }));
    else if (action === 'stop') await endpoint.execute('changeToMode', { cluster: 'rvcRunMode', request: { newMode: 1 } });
    else await endpoint.execute('goHome');
    expect(endpoint.serviceArea).toMatchObject({
      currentArea: null,
      progress: [
        { areaId: 12, status: 2 },
        { areaId: 11, status: 2 },
      ],
    });
  });

  it('does not attach a stale single-room request to an external clean', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    await endpoint.execute('selectAreas', { request: { newAreas: [11] } });
    await endpoint.execute('changeToMode', { request: { newMode: 2 } });
    now.mockReturnValue(180_000);
    registered.updateStatus(status({ state: MovaState.ZonedCleaning, status: MovaStatus.SegmentCleaning }));
    expect(endpoint.serviceArea).toMatchObject({ currentArea: null, progress: [{ areaId: 11, status: 0 }] });
  });

  it('logs failed progress writes without rejecting a successful command', async () => {
    const { endpoint, log, refreshAfterCommand } = await createRegisteredVacuum();
    vi.spyOn(endpoint, 'setStateOf').mockRejectedValueOnce(new Error('endpoint offline'));
    await endpoint.execute('changeToMode', { request: { newMode: 2 } });
    expect(log.error).toHaveBeenCalledWith('Failed to update ServiceArea: Error: endpoint offline');
    expect(refreshAfterCommand).toHaveBeenCalledOnce();
  });

  it('updates rooms while preserving still-valid user selections', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();

    await endpoint.execute('selectAreas', { request: { newAreas: [12] } });
    registered.updateRooms([
      { id: 12, name: 'Hallway', roomType: 8 },
      { id: 13, name: 'Bedroom' },
    ]);

    expect(endpoint.lastAttribute('ServiceArea', 'supportedAreas')).toEqual([
      {
        areaId: 12,
        mapId: null,
        areaInfo: {
          locationInfo: { locationName: 'Hallway', floorNumber: null, areaType: 16 },
          landmarkInfo: null,
        },
      },
      {
        areaId: 13,
        mapId: null,
        areaInfo: {
          locationInfo: { locationName: 'Bedroom', floorNumber: null, areaType: null },
          landmarkInfo: null,
        },
      },
    ]);
    expect(endpoint.lastAttribute('ServiceArea', 'selectedAreas')).toEqual([12]);
  });

  it('ignores empty room updates and resets selection when all previously selected rooms disappear', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();

    const supportedAreasBefore = endpoint.lastAttribute('ServiceArea', 'supportedAreas');
    registered.updateRooms([]);
    expect(endpoint.lastAttribute('ServiceArea', 'supportedAreas')).toBe(supportedAreasBefore);

    await endpoint.execute('selectAreas', { request: { newAreas: [11] } });
    registered.updateRooms([{ id: 12, name: 'Hallway' }]);
    expect(endpoint.lastAttribute('ServiceArea', 'selectedAreas')).toEqual([]);

    registered.updateRooms([{ id: 13, name: 'Bedroom' }]);
    expect(endpoint.lastAttribute('ServiceArea', 'selectedAreas')).toEqual([]);
  });

  it('logs and keeps running when ServiceArea room updates cannot be written', async () => {
    const { registered, endpoint, log } = await createRegisteredVacuum();
    const serviceAreaError = new Error('service area unavailable');
    vi.spyOn(endpoint, 'setStateOf').mockRejectedValueOnce(serviceAreaError);
    registered.updateRooms([{ id: 14, name: 'Office' }]);
    await Promise.resolve();
    expect(log.error).toHaveBeenCalledWith(`Failed to update ServiceArea: ${serviceAreaError}`);
  });
});
