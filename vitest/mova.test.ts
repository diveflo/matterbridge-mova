import { Environment, MdnsService, MockStorageService, Network, NetworkSimulator, ServerNode, StorageService, VendorId, DeviceTypeId } from 'matterbridge/matter';
import { MatterbridgeServiceAreaServer as Areas } from 'matterbridge/behaviors';
import { ModeBase, OperationalState } from 'matterbridge/matter/clusters';
import {
  MatterbridgeRvcRunModeServer as Run,
  MatterbridgeRvcOperationalStateServer as Ops,
  MatterbridgeRvcCleanModeServer as Clean,
  type RoboticVacuumCleaner,
} from 'matterbridge/devices';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { getMovaApiUrl, getMovaSendCommandEndpoint, getMovaTenantId, getMovaUserAgent, getOperationalErrorFromMova, isSupportedModel } from '../src/constants.js';
import { MovaDiagnostics } from '../src/diagnostics.js';
import { discoverAndRegisterDevices } from '../src/mova.js';
import { MovaCleaningMode, MovaErrorCode, MovaFanSpeed, MovaState, MovaStatus, MovaWaterFlow, type DeviceStatus, type MovaDevice, type RoomInfo } from '../src/types.js';

const ModeStatus = ModeBase.ModeChangeStatus;
const ErrorState = OperationalState.ErrorState;
let server: ServerNode;
let mdns: MdnsService;
let device: RoboticVacuumCleaner | undefined;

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
    cleaningMode: MovaCleaningMode.VacuumOnly,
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
  const registerDevice = vi.fn(async (rvc: RoboticVacuumCleaner) => {
    await server.add(rvc);
    device = rvc;
  });
  const platform = {
    log,
    config: options.config ?? {},
    refreshAfterCommand: vi.fn(),
    registerDevice,
  };

  const registered = await discoverAndRegisterDevices(
    platform as never,
    (options.config?.diagnostics === true ? { ...cloud, diagnostics: new MovaDiagnostics(log) } : cloud) as never,
    movaDevice,
    options.roomList ?? rooms,
    options.initialStatus === undefined ? status() : options.initialStatus,
  );
  if (!registered) throw new Error('Expected test vacuum to be registered');
  const endpoint = registered.device;
  const run = (newMode: number) => endpoint.act((agent) => agent.get(Run).changeToMode({ newMode }));
  const clean = (newMode: number) => endpoint.act((agent) => agent.get(Clean).changeToMode({ newMode }));
  const select = (newAreas: number[]) => endpoint.act((agent) => agent.get(Areas).selectAreas({ newAreas }));
  const operate = (command: 'pause' | 'resume' | 'goHome') => endpoint.act((agent) => agent.get(Ops)[command]());
  const state = () => ({ run: endpoint.stateOf(Run).currentMode, op: endpoint.stateOf(Ops).operationalState, clean: endpoint.stateOf(Clean).currentMode });
  const areas = () => endpoint.stateOf(Areas);
  return { registered, endpoint, cloud, log, registerDevice, refreshAfterCommand: platform.refreshAfterCommand, run, clean, select, operate, state, areas };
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
  beforeAll(async () => {
    const environment = new Environment('MovaTest', Environment.default);
    environment.set(Network, new NetworkSimulator().addHost(1));
    environment.set(StorageService, new MockStorageService(environment));
    mdns = new MdnsService(environment);
    server = await ServerNode.create({
      id: 'MovaTest',
      environment,
      productDescription: { name: 'Mova', deviceType: DeviceTypeId(0x74), vendorId: VendorId(0xfff1), productId: 0x8000 },
      basicInformation: { vendorName: 'Test', vendorId: VendorId(0xfff1), productId: 0x8000, productName: 'Mova', serialNumber: '123456789' },
    });
  });
  afterEach(async () => {
    await device?.delete();
    device = undefined;
  });
  afterAll(async () => {
    await server.close();
    await mdns.close();
  });

  it('traces accepted and failed commands, map deltas, committed Matter changes and completion without room names or device IDs', async () => {
    const { registered, select, run, operate, log, cloud } = await createRegisteredVacuum({ config: { diagnostics: true } });
    const trace = () =>
      log.info.mock.calls
        .map(([line]) => line as string)
        .filter((line) => line.startsWith('[MOVA-DIAG]'))
        .join('\n');
    const start = Math.floor(Date.now() / 1000) * 1000;
    vi.spyOn(Date, 'now').mockReturnValue(start);
    await select([11]);
    await run(2);
    await registered.updateStatus(status({ state: 1, status: 18 }));
    const tracking = { receivedAt: Date.now(), currentArea: 11, completed: [], pending: [11] };
    registered.updateRooms(rooms, tracking);
    registered.updateRooms(rooms, tracking);
    await vi.waitFor(() => expect(trace()).toContain('progress=[11:1]'));
    cloud.pauseCleaning.mockRejectedValueOnce(new Error('private-error'));
    await operate('pause');
    await operate('pause');
    await operate('resume');
    await registered.updateStatus(status({ state: 5, status: 3 }));
    registered.updateRoomCleaningResult({ startedAt: start, outcome: 1, blocked: [] });
    await vi.waitFor(() => expect(trace()).toContain('progress=[11:3]'));
    const lines = trace();
    expect(lines).toContain('MATTER run=Idle');
    expect(lines).toContain('CMD Start rooms=[11] mode=');
    expect(lines).toContain('ACK Start');
    expect(lines).toContain('MATTER run=Cleaning op=Running');
    expect(lines).toContain('FAILED Pause');
    expect(lines).toContain('MATTER op=Paused');
    expect(lines).toContain('ACK Resume');
    expect(lines.match(/ MAP /g)).toHaveLength(1);
    expect(lines).toContain('MAP current=11 completed=[] pending=[11]');
    expect(lines).toContain('COMPLETE error=0 totalSeconds=');
    expect(lines).toContain('RESULT outcome=1 blocked=[] applied=true');
    expect(lines).not.toMatch(/vacuum-1|MOVA S70|Kitchen|Hallway|private-error/);
  });

  it('registers a Matter RVC with service areas generated from rooms', async () => {
    const { registered, endpoint, registerDevice, areas, log } = await createRegisteredVacuum();
    expect(log.info).not.toHaveBeenCalledWith(expect.stringContaining('[MOVA-DIAG]'));

    expect(registerDevice).toHaveBeenCalledWith(endpoint);
    expect(registered.did).toBe(movaDevice.did);
    expect(endpoint.uniqueId).toBe(movaDevice.did);

    expect(registered.name).toBe(movaDevice.name);
    expect(areas().supportedAreas).toEqual([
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
    await vi.waitFor(() => expect(areas().selectedAreas).toEqual([]));
    await vi.waitFor(() => expect(areas().progress).toEqual([]));
    await vi.waitFor(() => expect(areas()).toMatchObject({ supportedMaps: [] }));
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
    const { areas } = await createRegisteredVacuum({ roomList: [] });

    expect(areas().supportedAreas).toEqual([
      {
        areaId: 0xfffffffe,
        mapId: null,
        areaInfo: {
          locationInfo: { locationName: 'Home', floorNumber: null, areaType: null },
          landmarkInfo: null,
        },
      },
    ]);
    await vi.waitFor(() => expect(areas().selectedAreas).toEqual([]));
  });

  it('starts whole-home cleaning with the selected suction and configured vacuum/mop mode', async () => {
    const { cloud, refreshAfterCommand, run, clean } = await createRegisteredVacuum({
      config: { vacuumAndMopMode: 'vac-then-mop' },
    });

    await clean(7);
    await run(2);

    expect(cloud.startCleaning).toHaveBeenCalledWith(movaDevice.did, MovaCleaningMode.VacuumThenMop, MovaFanSpeed.Max);
    expect(cloud.cleanRooms).not.toHaveBeenCalled();
    expect(refreshAfterCommand).toHaveBeenCalledExactlyOnceWith(movaDevice.did);
  });

  it('exposes suction variants as Matter clean modes', async () => {
    const { endpoint, cloud, run, clean } = await createRegisteredVacuum();

    expect(endpoint.stateOf(Clean).supportedModes).toEqual([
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

    await clean(3);
    await run(2);

    expect(cloud.startCleaning).toHaveBeenCalledWith(movaDevice.did, MovaCleaningMode.VacuumOnly, MovaFanSpeed.Max);
  });

  it('rejects unsupported modes and app-only mapping without starting an operation', async () => {
    const { run, clean, state, cloud } = await createRegisteredVacuum();
    expect((await run(99)).status).toBe(ModeStatus.UnsupportedMode);
    expect((await run(3)).status).toBe(ModeStatus.UnsupportedMode);
    expect((await clean(99)).status).toBe(ModeStatus.UnsupportedMode);
    expect(state()).toMatchObject({ run: 1, op: 65 });
    expect(cloud.startCleaning).not.toHaveBeenCalled();
    expect(cloud.stopCleaning).not.toHaveBeenCalled();
  });

  it('rejects operational commands while charging before sending anything', async () => {
    const { operate, run, cloud, refreshAfterCommand } = await createRegisteredVacuum();
    for (const cmd of ['resume', 'pause', 'goHome'] as const) expect((await operate(cmd)).commandResponseState.errorStateId).toBe(ErrorState.CommandInvalidInState);
    expect((await run(1)).status).toBe(ModeStatus.Success);
    for (const fn of Object.values(cloud)) expect(fn).not.toHaveBeenCalled();
    expect(refreshAfterCommand).not.toHaveBeenCalled();
  });

  it('keeps the selection and progress on duplicate Start and rejects active mode changes', async () => {
    const { run, clean, select, areas, cloud, registered } = await createRegisteredVacuum();
    await select([12]);
    await run(2);
    registered.updateStatus(status({ state: 1, status: 18 }));
    await vi.waitFor(() => expect(areas().progress[0].status).toBe(1));
    expect((await clean(8)).status).toBe(ModeStatus.InvalidInMode);
    expect((await run(2)).status).toBe(ModeStatus.Success);
    expect(cloud.cleanRooms).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(areas().progress[0].status).toBe(1));
  });

  it('serializes overlapping starts and checks the committed mode before sending another command', async () => {
    const { run, cloud, state } = await createRegisteredVacuum();
    const [first, second] = await Promise.all([run(2), run(2)]);
    expect([first.status, second.status]).toEqual([ModeStatus.Success, ModeStatus.Success]);
    expect(cloud.startCleaning).toHaveBeenCalledOnce();
    expect(state()).toMatchObject({ run: 2, op: 1 });
  });

  it('rejects a direct switch from app mapping to cleaning', async () => {
    const { run, cloud, state } = await createRegisteredVacuum({ initialStatus: status({ state: MovaState.Building, status: MovaStatus.FastMapping }) });
    expect((await run(2)).status).toBe(ModeStatus.InvalidInMode);
    expect(cloud.startCleaning).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ run: 3, op: 1 });
  });

  it('restores a paused return to dock without switching run mode to cleaning', async () => {
    const { operate, state } = await createRegisteredVacuum({ initialStatus: status({ state: 5, status: 3 }) });
    await operate('pause');
    expect(state()).toMatchObject({ run: 1, op: 2 });
    await operate('resume');
    expect(state()).toMatchObject({ run: 1, op: 64 });
  });

  it('preserves pending Mop Only over telemetry and a rejected start, then accepts reported mode after success', async () => {
    const { run, clean, state, cloud, registered, refreshAfterCommand } = await createRegisteredVacuum();
    expect((await clean(8)).status).toBe(ModeStatus.Success);
    registered.updateStatus(status({ battery: 78 }));
    cloud.startCleaning.mockResolvedValueOnce(false);
    expect((await run(2)).status).toBe(ModeStatus.GenericFailure);
    expect(state()).toEqual({ run: 1, op: 65, clean: 8 });
    expect(refreshAfterCommand).toHaveBeenCalledOnce();
    registered.updateStatus(status());
    expect((await run(2)).status).toBe(ModeStatus.Success);
    expect(cloud.startCleaning).toHaveBeenLastCalledWith(movaDevice.did, MovaCleaningMode.MopOnly, undefined);
    registered.updateStatus(status({ state: 1, status: 18 }));
    await vi.waitFor(() => expect(state().clean).toBe(1));
  });

  it('defaults to Vacuum Standard before telemetry and leaves suction unset for a mop-only room', async () => {
    const { run, clean, select, cloud, state } = await createRegisteredVacuum({ initialStatus: null });
    expect(state().clean).toBe(1);
    await select([12]);
    await clean(8);
    expect((await run(2)).status).toBe(ModeStatus.Success);
    expect(cloud.cleanRooms).toHaveBeenCalledExactlyOnceWith(movaDevice.did, [12], 1, MovaCleaningMode.MopOnly, undefined);
  });

  it('reports a thrown Start as a failure without mutating the endpoint', async () => {
    const { run, cloud, log, state } = await createRegisteredVacuum();
    cloud.startCleaning.mockRejectedValueOnce(new Error('network unavailable'));
    expect((await run(2)).status).toBe(ModeStatus.GenericFailure);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('network unavailable'));
    expect(state()).toMatchObject({ run: 1, op: 65 });
  });

  it('reconciles an in-flight status even when Start reports failure', async () => {
    const { registered, run, cloud, state, log } = await createRegisteredVacuum();
    cloud.startCleaning.mockImplementationOnce(async () => {
      registered.updateStatus(status({ state: 1, status: 18 }));
      return false;
    });
    expect((await run(2)).status).toBe(ModeStatus.GenericFailure);
    await vi.waitFor(() => expect(state()).toMatchObject({ run: 2, op: 1 }));
    expect(log.error).not.toHaveBeenCalled();
  });

  it('blocks Start during a fault and accepts it after the robot clears the fault', async () => {
    const { registered, run, cloud, state } = await createRegisteredVacuum({ initialStatus: status({ errorCode: MovaErrorCode.MainBrushJammed }) });
    expect((await run(2)).status).toBe(ModeStatus.InvalidInMode);
    expect(cloud.startCleaning).not.toHaveBeenCalled();
    registered.updateStatus(status());
    await vi.waitFor(() => expect(state().op).toBe(RvcOperationalState.Charging));
    expect((await run(2)).status).toBe(ModeStatus.Success);
  });

  it('requires a new accepted selection or explicit clear when a map removes the selected room', async () => {
    const { select, run, cloud, registered, areas } = await createRegisteredVacuum();
    await select([12]);
    registered.updateRooms([rooms[0]]);
    await vi.waitFor(() => expect(areas().selectedAreas).toEqual([]));
    await select([99]);
    expect((await run(2)).status).toBe(ModeStatus.InvalidInMode);
    expect(cloud.startCleaning).not.toHaveBeenCalled();
    await select([]);
    expect((await run(2)).status).toBe(ModeStatus.Success);
    expect(cloud.startCleaning).toHaveBeenCalledOnce();
  });

  it('never silently changes a selected Home placeholder into room 1', async () => {
    const { select, run, cloud, registered, areas } = await createRegisteredVacuum({ roomList: [] });
    await select([areas().supportedAreas[0].areaId]);
    registered.updateRooms([{ id: 1, name: 'Study' }, rooms[0]]);
    await vi.waitFor(() => expect(areas().supportedAreas).toHaveLength(2));
    expect((await run(2)).status).toBe(ModeStatus.InvalidInMode);
    expect(cloud.cleanRooms).not.toHaveBeenCalled();
    await select([1]);
    expect((await run(2)).status).toBe(ModeStatus.Success);
    expect(cloud.cleanRooms).toHaveBeenCalledOnce();
  });

  it('cleans only selected rooms when the service-area selection is narrower than the whole home', async () => {
    const { registered, cloud, refreshAfterCommand, run, select, areas } = await createRegisteredVacuum();

    await select([12]);
    await run(2);

    expect(cloud.cleanRooms).toHaveBeenCalledWith(movaDevice.did, [12], 1, MovaCleaningMode.VacuumOnly, MovaFanSpeed.Standard);
    expect(cloud.startCleaning).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(areas().selectedAreas).toEqual([12]));
    await vi.waitFor(() => expect(areas().progress).toEqual([{ areaId: 12, status: 0, totalOperationalTime: null }]));
    registered.updateStatus(status({ state: MovaState.Sweeping, status: MovaStatus.SegmentCleaning }));
    await vi.waitFor(() => expect(areas().progress).toEqual([{ areaId: 12, status: 1, totalOperationalTime: null }]));
    expect(refreshAfterCommand).toHaveBeenCalledExactlyOnceWith(movaDevice.did);
  });

  it('does not invent a current room from selection order', async () => {
    const { cloud, run, select, areas } = await createRegisteredVacuum();

    await select([12, 11]);
    await run(2);

    expect(cloud.startCleaning).toHaveBeenCalledWith(movaDevice.did, MovaCleaningMode.VacuumOnly, MovaFanSpeed.Standard);
    await vi.waitFor(() => expect(areas().currentArea).toBeNull());
  });

  it('treats an empty service-area selection as all rooms, matching Matter controller semantics', async () => {
    const { cloud, run, select, areas } = await createRegisteredVacuum();

    await select([]);
    await run(2);

    await vi.waitFor(() => expect(areas().selectedAreas).toEqual([]));
    expect(cloud.startCleaning).toHaveBeenCalledWith(movaDevice.did, MovaCleaningMode.VacuumOnly, MovaFanSpeed.Standard);
    await vi.waitFor(() => expect(areas().currentArea).toBeNull());
  });

  it('commits Pause and Resume only on success and ignores repeats', async () => {
    const { run, operate, state, cloud, registered, refreshAfterCommand } = await createRegisteredVacuum();
    await run(2);
    cloud.pauseCleaning.mockResolvedValueOnce(false);
    expect((await operate('pause')).commandResponseState.errorStateId).toBe(ErrorState.UnableToCompleteOperation);
    expect(state()).toMatchObject({ run: 2, op: 1 });
    registered.updateStatus(status({ state: 1, status: 18 }));
    await operate('pause');
    await operate('pause');
    expect(state()).toMatchObject({ run: 2, op: 2 });
    cloud.resumeCleaning.mockResolvedValueOnce(false);
    expect((await operate('resume')).commandResponseState.errorStateId).toBe(ErrorState.UnableToStartOrResume);
    expect(state()).toMatchObject({ run: 2, op: 2 });
    await operate('resume');
    await operate('resume');
    expect(state()).toMatchObject({ run: 2, op: 1 });
    expect(cloud.pauseCleaning).toHaveBeenCalledTimes(2);
    expect(cloud.resumeCleaning).toHaveBeenCalledTimes(2);
    expect(refreshAfterCommand).toHaveBeenCalledTimes(5);
  });

  it('stops a paused room job exactly once, including after a rejected Stop', async () => {
    const { registered, select, run, operate, state, clean, cloud, areas } = await createRegisteredVacuum();
    await select([12]);
    await run(2);
    await registered.updateStatus(status({ state: 1, status: 18 }));
    await operate('pause');
    await registered.updateStatus(status({ state: 3, status: 1 }));
    expect(state()).toMatchObject({ run: 2, op: 2 });
    expect((await clean(8)).status).toBe(ModeStatus.InvalidInMode);
    expect((await run(2)).status).toBe(ModeStatus.Success);
    expect(cloud.cleanRooms).toHaveBeenCalledOnce();
    cloud.stopCleaning.mockResolvedValueOnce(false);
    expect((await run(1)).status).toBe(ModeStatus.GenericFailure);
    expect(state()).toMatchObject({ run: 2, op: 2 });
    expect((await run(1)).status).toBe(ModeStatus.Success);
    expect((await run(1)).status).toBe(ModeStatus.Success);
    expect(cloud.stopCleaning).toHaveBeenCalledTimes(2);
    expect(state()).toMatchObject({ run: 1, op: 64 });
    await vi.waitFor(() => expect(areas().progress[0].status).toBe(2));
  });

  it('keeps mapping across Pause and Resume, including a paused status report', async () => {
    const { registered, state, operate } = await createRegisteredVacuum({ initialStatus: status({ state: MovaState.Building, status: MovaStatus.FastMapping }) });
    await operate('pause');
    await registered.updateStatus(status({ state: 3, status: 1 }));
    expect(state()).toMatchObject({ run: 3, op: 2 });
    await operate('resume');
    expect(state()).toMatchObject({ run: 3, op: 1 });
  });

  it('protects the S70 start window without losing Stop or issuing a duplicate Start', async () => {
    const { registered, select, run, cloud, state, endpoint } = await createRegisteredVacuum();
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    await select([12]);
    await run(2);
    for (const ms of [398, 823]) {
      clock.mockReturnValue(start + ms);
      await registered.updateStatus(status({ state: 13, status: 6 }));
      expect(state()).toMatchObject({ run: 2, op: 1 });
      expect(endpoint.getAttribute('PowerSource', 'batChargeState')).toBe(3);
    }
    await run(2);
    expect(cloud.cleanRooms).toHaveBeenCalledOnce();
    await run(1);
    expect(cloud.stopCleaning).toHaveBeenCalledOnce();
    expect(registered.startConfirmationDeadline).toBeUndefined();
    await registered.updateStatus(status({ state: 13, status: 6 }));
    expect(state()).toMatchObject({ run: 1, op: 65 });
  });

  it('ignores a dock report racing the Start acknowledgement and confirms the first cleaning report', async () => {
    const { registered, run, state, cloud, endpoint } = await createRegisteredVacuum();
    let pending!: Promise<void>;
    cloud.startCleaning.mockImplementationOnce(async () => {
      pending = registered.updateStatus(status({ state: 13, status: 6 }));
      return true;
    });
    await run(2);
    await pending;
    expect(state()).toMatchObject({ run: 2, op: 1 });
    expect(endpoint.getAttribute('PowerSource', 'batChargeState')).toBe(3);
    await registered.updateStatus(status({ state: 1, status: 18 }));
    expect(registered.startConfirmationDeadline).toBeUndefined();
    await registered.updateStatus(status({ state: 6, status: 6 }));
    expect(state()).toMatchObject({ run: 1, op: 65 });
  });

  it('does not complete a new cycle when both dock and cleaning reports race the Start acknowledgement', async () => {
    const { registered, run, cloud, endpoint, state } = await createRegisteredVacuum();
    const completed = vi.fn();
    endpoint.eventsOf(Ops).operationCompletion.on(completed);
    const pending: Promise<void>[] = [];
    cloud.startCleaning.mockImplementationOnce(async () => {
      pending.push(registered.updateStatus(status({ state: 13, status: 6 })));
      pending.push(registered.updateStatus(status({ state: 1, status: 18 })));
      return true;
    });
    await run(2);
    await Promise.all(pending);
    expect(registered.startConfirmationDeadline).toBeUndefined();
    expect(state()).toMatchObject({ run: 2, op: 1 });
    expect(completed).not.toHaveBeenCalled();
    await registered.updateStatus(status({ state: MovaState.Returning, status: MovaStatus.BackHome }));
    expect(state()).toMatchObject({ run: 1, op: 64 });
    expect(completed).toHaveBeenCalledOnce();
  });

  it('ends an unconfirmed start on a fresh idle report at the deadline and permits another Start', async () => {
    const { registered, run, state, select, cloud, areas, endpoint } = await createRegisteredVacuum();
    const completed = vi.fn();
    endpoint.eventsOf(Ops).operationCompletion.on(completed);
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    await select([12]);
    await run(2);
    expect(registered.startConfirmationDeadline).toBe(start + 15_000);
    clock.mockReturnValue(start + 15_000);
    await registered.updateStatus(status());
    expect(state()).toMatchObject({ run: 1, op: 65 });
    expect(completed.mock.calls[0][0].completionErrorCode).toBe(ErrorState.UnableToStartOrResume);
    await vi.waitFor(() => expect(areas().progress[0].status).toBe(2));
    await run(2);
    expect(cloud.cleanRooms).toHaveBeenCalledTimes(2);
  });

  it('times an app-initiated cycle across pauses and completes exactly once before the next start', async () => {
    const { registered, run, endpoint, state } = await createRegisteredVacuum();
    const completed = vi.fn();
    endpoint.eventsOf(Ops).operationCompletion.on(completed);
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const cleaning = status({ state: 1, status: 18 });
    await registered.updateStatus(cleaning);
    clock.mockReturnValue(start + 5_000);
    await registered.updateStatus(status({ state: 3, status: 1 }));
    expect(state()).toMatchObject({ run: 2, op: 2 });
    clock.mockReturnValue(start + 8_000);
    await registered.updateStatus(status({ state: 3, status: 1 }));
    clock.mockReturnValue(start + 10_000);
    await registered.updateStatus(cleaning);
    clock.mockReturnValue(start + 120_000);
    await registered.updateStatus(status({ state: 1, status: 3 }));
    await registered.updateStatus(status({ state: 5, status: 3 }));
    await registered.updateStatus(status());
    expect(completed).toHaveBeenCalledOnce();
    expect(completed.mock.calls[0][0]).toMatchObject({ completionErrorCode: 0, totalOperationalTime: 120, pausedTime: 5 });
    clock.mockReturnValue(start + 3_720_000);
    await run(2);
    clock.mockReturnValue(start + 3_730_000);
    await run(1);
    expect(completed).toHaveBeenCalledTimes(2);
    expect(completed.mock.calls[1][0]).toMatchObject({ totalOperationalTime: 10, pausedTime: 0 });
  });

  // Only the fields that changed in each report are supplied, in device order.
  it.each(['resume', 'auto-empty'])('retains the original room job through %s and accepts its delayed result', async (interruption) => {
    const { registered, endpoint, state, areas } = await createRegisteredVacuum();
    const completion = vi.fn();
    endpoint.eventsOf(Ops).operationCompletion.on(completion);
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    let sample = status({ state: 6, status: 6, chargingState: 1, autoEmptyStatus: 0 });
    const report = async (delta: Partial<DeviceStatus>) => {
      sample = { ...sample, ...delta };
      await registered.updateStatus(sample);
    };
    await report({ status: 18, taskStatus: 3 });
    await report({ state: 1, chargingState: 2 });
    registered.updateRooms([], { receivedAt: start, currentArea: 11, pending: [11, 12] });
    await vi.waitFor(() => expect(areas().selectedAreas).toEqual([11, 12]));
    const transitions: [seconds: number, patch: Partial<DeviceStatus>, op: number][] =
      interruption === 'resume'
        ? [
            [10, { status: 1, taskStatus: 8 }, 2],
            [11, { state: 3 }, 2],
            [44, { status: 18, taskStatus: 3 }, 1],
          ]
        : [
            [10, { status: 3, chargingState: 5, autoEmptyStatus: 3 }, 64],
            [11, { state: 28 }, 64],
            [84, { chargingState: 1 }, 64],
            [86, { state: 6, status: 6, autoEmptyStatus: 1 }, 67],
            [90, { state: 22 }, 67],
            [106, { status: 18, autoEmptyStatus: 3 }, 1],
          ];
    for (const [seconds, patch, op] of transitions) {
      clock.mockReturnValue(start + seconds * 1000);
      await report(patch);
      expect(state()).toMatchObject({ run: 2, op });
    }
    expect(areas().selectedAreas).toEqual([11, 12]);
    expect(completion).not.toHaveBeenCalled();
    await report({ state: 1, chargingState: 2, autoEmptyStatus: 0 });
    registered.updateRooms([], { receivedAt: Date.now(), currentArea: 12, completed: [11], pending: [12] });
    await vi.waitFor(() => expect(areas().progress.map((entry) => entry.status)).toEqual([3, 1]));

    // The final return also has 4.7=3, but no 15.5=3.
    clock.mockReturnValue(start + 600_000);
    await report({ status: 3, chargingState: 5 });
    expect(state()).toMatchObject({ run: 1, op: 64 });
    await report({ state: 5 });
    await report({ taskStatus: 0 });
    await report({ status: 6, state: 6, chargingState: 1, autoEmptyStatus: 1 });
    expect(state()).toMatchObject({ run: 1, op: 67 });
    registered.updateRoomCleaningResult({ startedAt: Math.floor(start / 1000) * 1000, outcome: 1, blocked: [] });
    await vi.waitFor(() => expect(areas().progress.map((entry) => entry.status)).toEqual([3, 3]));
    expect(completion).toHaveBeenCalledOnce();
    expect(completion.mock.calls[0][0]).toMatchObject({ totalOperationalTime: 600, pausedTime: interruption === 'resume' ? 34 : 0 });
  });

  it('confirms a single-room start during the initial wash without inferring an active room', async () => {
    const { registered, run, select, state, areas } = await createRegisteredVacuum();
    await select([12]);
    await run(2);
    const washing = status({ state: 9, status: 18, taskStatus: 3, selfWashBaseStatus: 1 });
    await registered.updateStatus(washing);
    registered.updateRooms([], { receivedAt: Date.now(), currentArea: 11 });
    expect(registered.startConfirmationDeadline).toBeUndefined();
    expect(state()).toMatchObject({ run: 2, op: 68 });
    await vi.waitFor(() => expect(areas()).toMatchObject({ currentArea: null, progress: [{ areaId: 12, status: 0 }] }));
    await registered.updateStatus({ ...washing, state: 7, selfWashBaseStatus: 0 });
    await vi.waitFor(() => expect(areas()).toMatchObject({ currentArea: 12, progress: [{ areaId: 12, status: 1 }] }));
  });

  it('tracks one S70 mop cycle through preparation, two wash trips and a delayed result during the final wash', async () => {
    const roomList = [1, 2, 3, 4].map((id) => ({ id, name: 'Room ' + id }));
    const { registered, endpoint, state, areas } = await createRegisteredVacuum({ roomList });
    expect(endpoint.stateOf(Ops).operationalStateList).toEqual(expect.arrayContaining([{ operationalStateId: 67 }, { operationalStateId: 68 }]));
    const completion = vi.fn();
    endpoint.eventsOf(Ops).operationCompletion.on(completion);
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    let sample = status({ state: 7, status: 18, taskStatus: 3, chargingState: 1, selfWashBaseStatus: 0 });
    const report = async (seconds: number, patch: Partial<DeviceStatus>) => {
      clock.mockReturnValue(start + seconds * 1000);
      sample = { ...sample, ...patch };
      await registered.updateStatus(sample);
    };
    const position = (currentArea: number, completed?: number[], pending?: number[]) => registered.updateRooms([], { receivedAt: Date.now(), currentArea, completed, pending });
    const progress = () => areas().progress.map((entry) => entry.status);

    await report(0, {});
    position(4);
    await vi.waitFor(() => expect(areas().currentArea).toBe(4));
    await report(1, { selfWashBaseStatus: 1 });
    expect(state()).toMatchObject({ run: 2, op: 68 });
    await report(2, { state: 9 });
    position(4);
    expect(state()).toMatchObject({ run: 2, op: 68 });
    await vi.waitFor(() => expect(areas().currentArea).toBeNull());
    await report(218, { state: 7, selfWashBaseStatus: 0, chargingState: 2 });
    position(1, [], [1, 2, 3]);
    await vi.waitFor(() => expect(progress()).toEqual([1, 0, 0]));

    for (const [returning, arrival, departure, completed, pending] of [
      [916, 978, 1233, [1], [2, 3]],
      [1850, 1922, 2177, [1, 3], [2]],
    ] as const) {
      // The first return packet also contains the just-completed room's map.
      const back = report(returning, { status: 3, chargingState: 5, selfWashBaseStatus: 3 });
      position(4, [...completed], [...pending]);
      await back;
      expect(state()).toMatchObject({ run: 2, op: 64 });
      const expected = completed.length === 1 ? [3, 0, 0] : [3, 0, 3];
      await vi.waitFor(() => expect(progress()).toEqual(expected));
      await report(returning + 1, { state: 10 });
      await report(arrival, { status: 6, chargingState: 1, selfWashBaseStatus: 0 });
      await report(arrival + 1, { state: 6, selfWashBaseStatus: 1 });
      await report(arrival + 2, { state: 9 });
      await report(arrival + 10, { state: 20, selfWashBaseStatus: 5 });
      expect(state()).toMatchObject({ run: 2, op: 68 });
      await report(arrival + 16, { state: 9, selfWashBaseStatus: 1 });
      position(4);
      expect(areas()).toMatchObject({ selectedAreas: [1, 2, 3], currentArea: null });
      expect(progress()).toEqual(expected);
      expect(completion).not.toHaveBeenCalled();
      await report(departure, { state: 7, status: 18, selfWashBaseStatus: 0, chargingState: 2 });
      expect(state()).toMatchObject({ run: 2, op: 1 });
      position(completed.length === 1 ? 3 : 2);
      await vi.waitFor(() => expect(progress()).toEqual(completed.length === 1 ? [3, 0, 1] : [3, 1, 3]));
    }

    await report(2698, { status: 3, state: 5, chargingState: 5 });
    expect(state()).toMatchObject({ run: 1, op: 64 });
    await report(2800, { taskStatus: 0, status: 6, chargingState: 1, state: 9, selfWashBaseStatus: 1 });
    expect(state()).toMatchObject({ run: 1, op: 68 });
    registered.updateRoomCleaningResult({ startedAt: Math.floor(start / 1000) * 1000, outcome: 1, blocked: [] });
    await vi.waitFor(() => expect(progress()).toEqual([3, 3, 3]));
    await report(3057, { state: 6, selfWashBaseStatus: 0 });
    await report(3060, { selfWashBaseStatus: 2 });
    await report(3061, { state: 8 });
    expect(state()).toMatchObject({ run: 1, op: 65 });
    expect(areas()).toMatchObject({ selectedAreas: [], currentArea: null });
    expect(completion).toHaveBeenCalledOnce();
    expect(completion.mock.calls[0][0]).toMatchObject({ totalOperationalTime: 2698, pausedTime: 0 });
  });

  it('keeps a cancelled room skipped through standby and arrival without starting phantom jobs', async () => {
    const { registered, endpoint, run, operate, state, select, areas } = await createRegisteredVacuum();
    const completion = vi.fn();
    endpoint.eventsOf(Ops).operationCompletion.on(completion);
    await select([11]);
    await run(2);
    await registered.updateStatus(status({ state: 1, status: 18, taskStatus: 3 }));
    await operate('pause');
    await registered.updateStatus(status({ state: 3, status: 1, taskStatus: 8 }));
    await operate('goHome');
    for (const [physical, activity, taskStatus, chargingState, op] of [
      [3, 17, 8, 2, 0],
      [3, 17, 0, 2, 0],
      [2, 17, 0, 2, 0],
      [5, 3, 0, 5, 64],
      [5, 3, 0, 1, 64],
      [5, 6, 0, 1, 67],
      [6, 6, 0, 1, 67],
      [22, 6, 0, 1, 67],
    ]) {
      await registered.updateStatus(status({ state: physical, status: activity, taskStatus, chargingState, autoEmptyStatus: activity === 6 ? 1 : 0 }));
      expect(state()).toMatchObject({ run: 1, op });
    }
    await vi.waitFor(() => expect(areas()).toMatchObject({ selectedAreas: [11], progress: [{ areaId: 11, status: 2 }] }));
    expect(completion).toHaveBeenCalledOnce();
  });

  it('counts only time spent paused and emits a terminal fault once', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();
    const completed = vi.fn();
    endpoint.eventsOf(Ops).operationCompletion.on(completed);
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    await registered.updateStatus(status({ state: 1, status: 18 }));
    clock.mockReturnValue(start + 5_000);
    await registered.updateStatus(status({ state: 3, status: 1 }));
    clock.mockReturnValue(start + 7_000);
    await registered.updateStatus(status({ state: 6, status: 6, cleaningPaused: 1 }));
    clock.mockReturnValue(start + 20_000);
    await registered.updateStatus(status({ state: 1, status: 18 }));
    clock.mockReturnValue(start + 25_000);
    const fault = status({ state: MovaState.Error, status: MovaStatus.Error, errorCode: MovaErrorCode.MainBrushJammed });
    await registered.updateStatus(fault);
    await registered.updateStatus(fault);
    await registered.updateStatus(status());
    expect(completed).toHaveBeenCalledOnce();
    expect(completed.mock.calls[0][0]).toMatchObject({ completionErrorCode: RvcOperationalState.Stuck, totalOperationalTime: 25, pausedTime: 2 });
  });

  it('keeps completed rooms through a wash, paused recharge and recoverable error', async () => {
    const { registered, run, select, endpoint, areas, state, cloud } = await createRegisteredVacuum();
    const completed = vi.fn();
    endpoint.eventsOf(Ops).operationCompletion.on(completed);
    await select([11, 12]);
    await run(2);
    const cleaning = status({ state: 1, status: 18 });
    await registered.updateStatus(cleaning);
    registered.updateRooms([], { receivedAt: Date.now(), currentArea: 12, completed: [11], pending: [12] });
    for (const sample of [
      status({ state: MovaState.Washing, status: MovaStatus.Unknown }),
      status({ state: 5, status: 3, cleaningPaused: 1 }),
      status({ state: 6, status: 6, cleaningPaused: 1 }),
      status({ state: 4, status: 12, cleaningPaused: 1, errorCode: MovaErrorCode.MainBrushJammed }),
    ]) {
      await registered.updateStatus(sample);
      expect(state().run).toBe(2);
      expect(completed).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(areas().progress.map((entry) => entry.status)).toEqual([3, 0]));
    }
    await registered.updateStatus({ ...cleaning, currentArea: 12, cleaningPaused: 0 });
    await vi.waitFor(() => expect(areas().progress.map((entry) => entry.status)).toEqual([3, 1]));
    expect(cloud.startCleaning).toHaveBeenCalledOnce();
    await registered.updateStatus(status({ state: 5, status: 3, cleaningPaused: 0 }));
    expect(completed).toHaveBeenCalledOnce();
    expect(state()).toMatchObject({ run: 1, op: 64 });
  });

  it('identifies and refreshes the robot', async () => {
    const { endpoint, cloud, refreshAfterCommand } = await createRegisteredVacuum();
    await endpoint.invokeBehaviorCommand('identify', 'identify', { identifyTime: 1 });
    expect(cloud.locate).toHaveBeenCalledWith(movaDevice.did);
    expect(refreshAfterCommand).toHaveBeenCalledOnce();
  });

  it('keeps Running if Stop fails and does not issue the second GoHome action', async () => {
    const { run, operate, cloud, state } = await createRegisteredVacuum();
    await run(2);
    cloud.stopCleaning.mockResolvedValue(false);
    expect((await run(1)).status).toBe(ModeStatus.GenericFailure);
    expect((await operate('goHome')).commandResponseState.errorStateId).toBe(ErrorState.UnableToCompleteOperation);
    expect(cloud.goHome).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ run: 2, op: 1 });
  });

  it('retains the successful Stop if only docking failed, then reconciles', async () => {
    const { run, operate, registered, cloud, state, refreshAfterCommand } = await createRegisteredVacuum();
    await run(2);
    cloud.goHome.mockResolvedValueOnce(false);
    expect((await operate('goHome')).commandResponseState.errorStateId).toBe(ErrorState.UnableToCompleteOperation);
    expect(state()).toMatchObject({ run: 1, op: 0 });
    expect(refreshAfterCommand).toHaveBeenCalledTimes(2);
    registered.updateStatus(status());
    await vi.waitFor(() => expect(state()).toMatchObject({ run: 1, op: 65 }));
  });

  it('retries only docking when the previous Stop already succeeded', async () => {
    const { run, operate, state, cloud } = await createRegisteredVacuum();
    await run(2);
    cloud.goHome.mockResolvedValueOnce(false);
    await operate('goHome');
    expect((await operate('goHome')).commandResponseState.errorStateId).toBe(ErrorState.NoError);
    expect(cloud.stopCleaning).toHaveBeenCalledOnce();
    expect(cloud.goHome).toHaveBeenCalledTimes(2);
    expect(state()).toMatchObject({ run: 1, op: 64 });
  });

  it('sets Idle on GoHome and stays Idle during return and charging', async () => {
    const { run, operate, registered, cloud, state } = await createRegisteredVacuum();
    await run(2);
    await operate('goHome');
    await operate('goHome');
    expect(cloud.goHome).toHaveBeenCalledOnce();
    expect(state()).toMatchObject({ run: 1, op: 64 });
    registered.updateStatus(status({ state: 5, status: 3 }));
    registered.updateStatus(status({ state: 6, status: 6 }));
    await vi.waitFor(() => expect(state()).toMatchObject({ run: 1, op: 65 }));
  });

  it('updates Matter attributes from cloud status without letting stale cleaning states override docked status', async () => {
    const { registered, endpoint, areas } = await createRegisteredVacuum();

    await registered.updateStatus(
      status({
        state: MovaState.Sweeping,
        status: MovaStatus.Charging,
        battery: 100,
        currentArea: 12,
      }),
    );

    await vi.waitFor(() => expect(endpoint.getAttribute('RvcOperationalState', 'operationalState')).toBe(RvcOperationalState.Charging));
    await vi.waitFor(() => expect(endpoint.getAttribute('RvcRunMode', 'currentMode')).toBe(1));
    await vi.waitFor(() => expect(endpoint.getAttribute('PowerSource', 'batPercentRemaining')).toBe(200));
    await vi.waitFor(() => expect(endpoint.getAttribute('PowerSource', 'batChargeState')).toBe(2));
    await vi.waitFor(() => expect(areas().currentArea).toBe(12));
  });

  it('uses charging activity while the returning state is still cached', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();

    await registered.updateStatus(
      status({
        state: MovaState.Returning,
        status: MovaStatus.Charging,
      }),
    );

    await vi.waitFor(() => expect(endpoint.getAttribute('RvcOperationalState', 'operationalState')).toBe(RvcOperationalState.Charging));
    await vi.waitFor(() => expect(endpoint.getAttribute('RvcRunMode', 'currentMode')).toBe(1));
  });

  it('clears stale charging at start and prioritizes BackHome through the S70 return trip', async () => {
    const { registered, endpoint, run } = await createRegisteredVacuum();
    await run(2);
    await vi.waitFor(() => expect(endpoint.getAttribute('PowerSource', 'batChargeState')).toBe(3));
    registered.updateStatus(status({ state: MovaState.Charging, status: MovaStatus.SegmentCleaning, battery: 0 }));
    await vi.waitFor(() => expect(endpoint.getAttribute('PowerSource', 'batChargeState')).toBe(3));
    await vi.waitFor(() => expect(endpoint.getAttribute('PowerSource', 'batPercentRemaining')).toBe(174));
    for (const state of [1, 5]) {
      registered.updateStatus(status({ state, status: MovaStatus.BackHome }));
      await vi.waitFor(() => expect(endpoint.getAttribute('RvcOperationalState', 'operationalState')).toBe(RvcOperationalState.SeekingCharger));
      await vi.waitFor(() => expect(endpoint.getAttribute('RvcRunMode', 'currentMode')).toBe(1));
      await vi.waitFor(() => expect(endpoint.getAttribute('PowerSource', 'batChargeState')).toBe(3));
    }
    registered.updateStatus(status({ state: MovaState.Charging }));
    await vi.waitFor(() => expect(endpoint.getAttribute('PowerSource', 'batChargeState')).toBe(1));
  });

  it('keeps run mode cleaning when MOVA reports a generic cleaning status with a stale paused state', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();

    registered.updateStatus(
      status({
        state: MovaState.Paused,
        status: MovaStatus.Cleaning,
      }),
    );

    await vi.waitFor(() => expect(endpoint.getAttribute('RvcOperationalState', 'operationalState')).toBe(RvcOperationalState.Running));
    await vi.waitFor(() => expect(endpoint.getAttribute('RvcRunMode', 'currentMode')).toBe(2));
  });

  it('reflects active cleaning, mapping, clean-mode, battery, and error changes from cloud status', async () => {
    const { registered, endpoint, state } = await createRegisteredVacuum();

    registered.updateStatus(
      status({
        state: MovaState.Sweeping,
        status: MovaStatus.Cleaning,
        battery: 50,
        cleaningMode: MovaCleaningMode.MopOnly,
        errorCode: MovaErrorCode.MainBrushJammed,
      }),
    );
    await vi.waitFor(() => expect(state()).toEqual({ run: 2, op: 3, clean: 8 }));
    expect(endpoint.stateOf(Ops).operationalError.errorStateId).toBe(RvcOperationalState.Stuck);
    await vi.waitFor(() => expect(endpoint.getAttribute('PowerSource', 'batChargeState')).toBe(3));
    registered.updateStatus(status({ state: MovaState.Building, status: MovaStatus.FastMapping, battery: 100 }));
    await vi.waitFor(() => expect(state().run).toBe(3));
    registered.updateStatus(status({ state: MovaState.Idle, status: MovaStatus.Idle, battery: 100 }));

    await vi.waitFor(() => expect(endpoint.getAttribute('PowerSource', 'batChargeState')).toBe(2));
  });

  it('keeps the previous battery attributes when MQTT sends a partial zero-battery update', async () => {
    const { registered, endpoint } = await createRegisteredVacuum();

    registered.updateStatus(status({ battery: 73 }));
    registered.updateStatus(status({ battery: 0 }));

    await vi.waitFor(() => expect(endpoint.getAttribute('PowerSource', 'batPercentRemaining')).toBe(146));
  });

  it('reports the single requested service for generic cleaning without inventing a position', async () => {
    const { registered, run, select, areas } = await createRegisteredVacuum();
    await select([12]);
    await run(2);
    registered.updateStatus(status({ state: MovaState.Sweeping, status: MovaStatus.Cleaning }));
    await vi.waitFor(() => expect(areas()).toMatchObject({ currentArea: null, progress: [{ areaId: 12, status: 1 }] }));
    registered.updateStatus(status({ state: MovaState.Returning, status: MovaStatus.BackHome, currentArea: 11 }));
    await vi.waitFor(() => expect(areas()).toMatchObject({ currentArea: 11, progress: [{ areaId: 12, status: 3 }] }));
    registered.updateStatus(status({ state: MovaState.Sweeping, status: MovaStatus.Cleaning }));
    await vi.waitFor(() => expect(areas()).toMatchObject({ selectedAreas: [], currentArea: null, progress: [] }));
  });

  it('keeps MQTT progress when the start command acknowledgement arrives later', async () => {
    const { registered, cloud, run, select, areas } = await createRegisteredVacuum();
    await select([12]);
    cloud.cleanRooms.mockImplementationOnce(async () => {
      registered.updateStatus(status({ state: MovaState.Sweeping, status: MovaStatus.SegmentCleaning }));
      return true;
    });
    await run(2);
    await vi.waitFor(() => expect(areas()).toMatchObject({ selectedAreas: [12], currentArea: 12, progress: [{ areaId: 12, status: 1 }] }));
  });

  it('keeps a map that arrives before the cloud acknowledgement and cleaning confirmation', async () => {
    const { registered, cloud, run, select, areas } = await createRegisteredVacuum();
    await select([11, 12]);
    cloud.startCleaning.mockImplementationOnce(async () => {
      registered.updateRooms([], { receivedAt: Date.now(), currentArea: 12, pending: [11, 12] });
      return true;
    });
    await run(2);
    await vi.waitFor(() => expect(areas().currentArea).toBeNull());
    registered.updateStatus(status({ state: MovaState.Paused, status: MovaStatus.SegmentCleaning }));
    await vi.waitFor(() => expect(areas()).toMatchObject({ currentArea: 12, progress: [{ status: 0 }, { status: 1 }] }));
  });

  it('requires explicit completion, preserves it on stop and ignores maps from other jobs', async () => {
    const { registered, run, operate, select, areas } = await createRegisteredVacuum();
    const cleaning = status({ state: MovaState.Paused, status: MovaStatus.SegmentCleaning });
    await select([11, 12]);
    await run(2);
    registered.updateStatus(cleaning);
    registered.updateRooms([], { receivedAt: 0, currentArea: 12, completed: [11] });
    await vi.waitFor(() => expect(areas()).toMatchObject({ currentArea: null, progress: [{ status: 0 }, { status: 0 }] }));
    registered.updateRooms([], { receivedAt: Date.now(), currentArea: 11 });
    registered.updateRooms([], { receivedAt: Date.now(), currentArea: 12 });
    await vi.waitFor(() => expect(areas()).toMatchObject({ currentArea: 12, progress: [{ status: 0 }, { status: 1 }] }));
    registered.updateRooms([], { receivedAt: Date.now(), completed: [12], pending: [11] });
    await vi.waitFor(() => expect(areas()).toMatchObject({ currentArea: null, progress: [{ status: 0 }, { status: 3 }] }));
    await operate('goHome');
    registered.updateRooms([], { receivedAt: Date.now(), currentArea: 11, completed: [11, 12] });
    await vi.waitFor(() => expect(areas()).toMatchObject({ currentArea: null, progress: [{ status: 2 }, { status: 3 }] }));
    await run(2);
    registered.updateStatus(cleaning);
    await vi.waitFor(() => expect(areas()).toMatchObject({ currentArea: null, progress: [{ status: 0 }, { status: 0 }] }));
  });

  it('builds unrestricted progress from known rooms only and filters conflicting evidence', async () => {
    const { registered, areas } = await createRegisteredVacuum();
    registered.updateStatus(status({ state: MovaState.Sweeping, status: MovaStatus.Cleaning }));
    registered.updateRooms(rooms, { receivedAt: Date.now(), currentArea: 99, completed: [11, 12, 99], pending: [12] });
    await vi.waitFor(() =>
      expect(areas()).toMatchObject({
        selectedAreas: [],
        currentArea: null,
        progress: [
          { areaId: 11, status: 3 },
          { areaId: 12, status: 0 },
        ],
      }),
    );
    registered.updateRooms([], { receivedAt: Date.now(), currentArea: 12 });
    await vi.waitFor(() =>
      expect(areas()).toMatchObject({
        currentArea: 12,
        progress: [
          { areaId: 11, status: 3 },
          { areaId: 12, status: 1 },
        ],
      }),
    );
    registered.updateStatus(status({ state: MovaState.Washing, status: MovaStatus.Unknown }));
    registered.updateRooms([], { receivedAt: Date.now(), currentArea: 11, completed: [12] });
    await vi.waitFor(() =>
      expect(areas()).toMatchObject({
        currentArea: null,
        progress: [
          { areaId: 11, status: 3 },
          { areaId: 12, status: 0 },
        ],
      }),
    );
  });

  it('keeps the last reported room across partial updates, clears unknown IDs and never assumes a route', async () => {
    const { registered, run, select, areas } = await createRegisteredVacuum();
    const cleaning = status({ state: MovaState.Sweeping, status: MovaStatus.Cleaning });
    await select([12, 11]);
    await run(2);
    registered.updateStatus(cleaning);
    await vi.waitFor(() =>
      expect(areas()).toMatchObject({
        currentArea: null,
        progress: [
          { areaId: 12, status: 0 },
          { areaId: 11, status: 0 },
        ],
      }),
    );
    registered.updateStatus({ ...cleaning, currentArea: 11 });
    registered.updateStatus({ ...cleaning, battery: 79 });
    await vi.waitFor(() =>
      expect(areas()).toMatchObject({
        currentArea: 11,
        progress: [
          { areaId: 12, status: 0 },
          { areaId: 11, status: 1 },
        ],
      }),
    );
    registered.updateStatus({ ...cleaning, currentArea: 12 });
    await vi.waitFor(() =>
      expect(areas()).toMatchObject({
        currentArea: 12,
        progress: [
          { areaId: 12, status: 1 },
          { areaId: 11, status: 0 },
        ],
      }),
    );
    registered.updateStatus({ ...cleaning, currentArea: 99 });
    await vi.waitFor(() => expect(areas().currentArea).toBeNull());
    registered.updateStatus({ ...cleaning, currentArea: 12 });
    registered.updateRooms([{ id: 11, name: 'Kitchen' }]);
    await vi.waitFor(() => expect(areas()).toMatchObject({ currentArea: null, selectedAreas: [11], progress: [{ areaId: 11, status: 0 }] }));
    registered.updateStatus(cleaning);
    await vi.waitFor(() => expect(areas().currentArea).toBeNull());
    registered.updateStatus(status());
    await vi.waitFor(() => expect(areas().progress).toMatchObject([{ areaId: 11, status: 3 }]));
  });

  it('keeps an unrestricted job dynamic and retains its final progress until the next run', async () => {
    const { registered, areas } = await createRegisteredVacuum();
    const cleaning = status({ state: MovaState.Sweeping, status: MovaStatus.Cleaning });
    registered.updateStatus(cleaning);
    await vi.waitFor(() => expect(areas().progress).toEqual([]));
    registered.updateStatus({ ...cleaning, currentArea: 11 });
    registered.updateStatus({ ...cleaning, currentArea: null });
    await vi.waitFor(() => expect(areas().currentArea).toBeNull());
    registered.updateStatus({ ...cleaning, currentArea: 12 });
    await vi.waitFor(() =>
      expect(areas()).toMatchObject({
        selectedAreas: [],
        currentArea: 12,
        progress: [
          { areaId: 11, status: 0 },
          { areaId: 12, status: 1 },
        ],
      }),
    );
    registered.updateStatus(status({ state: MovaState.Returning, status: MovaStatus.BackHome }));
    registered.updateStatus(status());
    await vi.waitFor(() =>
      expect(areas()).toMatchObject({
        currentArea: null,
        progress: [
          { areaId: 11, status: 3 },
          { areaId: 12, status: 3 },
        ],
      }),
    );
    registered.updateStatus(cleaning);
    await vi.waitFor(() => expect(areas().progress).toEqual([]));
  });

  it('distinguishes travel, dock breaks and paused work from a confirmed segment clean', async () => {
    const { registered, run, select, areas } = await createRegisteredVacuum();
    const cleaning = status({ state: MovaState.Sweeping, status: MovaStatus.SegmentCleaning });
    await select([12]);
    await run(2);
    registered.updateStatus(status());
    registered.updateStatus({ ...cleaning, currentArea: 11 });
    await vi.waitFor(() => expect(areas()).toMatchObject({ currentArea: 11, progress: [{ areaId: 12, status: 0 }] }));
    registered.updateStatus({ ...cleaning, currentArea: 12 });
    registered.updateStatus(status({ state: MovaState.Paused, status: MovaStatus.Paused }));
    await vi.waitFor(() => expect(areas()).toMatchObject({ currentArea: 12, progress: [{ areaId: 12, status: 0 }] }));
    registered.updateStatus(status({ state: MovaState.Washing, status: MovaStatus.Unknown }));
    await vi.waitFor(() => expect(areas()).toMatchObject({ currentArea: null, progress: [{ areaId: 12, status: 0 }] }));
    registered.updateStatus(cleaning);
    await vi.waitFor(() => expect(areas()).toMatchObject({ currentArea: 12, progress: [{ areaId: 12, status: 1 }] }));
    registered.updateStatus({ ...cleaning, currentArea: null });
    await vi.waitFor(() => expect(areas().currentArea).toBeNull());
  });

  it.each(['stop', 'goHome', 'fault'])('marks unfinished work skipped on %s', async (action) => {
    const { registered, run, operate, select, areas } = await createRegisteredVacuum();
    await select([12, 11]);
    await run(2);
    registered.updateStatus(status({ state: MovaState.Sweeping, status: MovaStatus.Cleaning, currentArea: 12 }));
    if (action === 'fault') registered.updateStatus(status({ state: MovaState.Error, status: MovaStatus.Error, errorCode: MovaErrorCode.MainBrushJammed }));
    else if (action === 'stop') await run(1);
    else await operate('goHome');
    await vi.waitFor(() =>
      expect(areas()).toMatchObject({
        currentArea: null,
        progress: [
          { areaId: 12, status: 2 },
          { areaId: 11, status: 2 },
        ],
      }),
    );
  });

  it('switches from a Matter Office clean to the live MOVAhome bedroom and bathroom plan', async () => {
    const roomList = ['Hall', 'Bedroom', 'Bathroom', 'Office', 'Kitchen'].map((name, index) => ({ id: index + 1, name }));
    const { registered, run, select, areas, cloud, log } = await createRegisteredVacuum({ roomList });
    const first = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(first);
    const cleaning = status({ state: 1, status: 18 });
    const returning = status({ state: 5, status: 3 });
    const result = (startedAt: number) => registered.updateRoomCleaningResult({ startedAt: Math.floor(startedAt / 1000) * 1000, outcome: 1, blocked: [] });
    await select([4]);
    await run(2);
    await registered.updateStatus(cleaning);
    await registered.updateStatus(returning);
    await registered.updateStatus(status());
    result(first);
    await vi.waitFor(() => expect(areas()).toMatchObject({ selectedAreas: [4], progress: [{ areaId: 4, status: 3 }] }));

    // No SelectAreas or Start command for the next job. The first map still places the robot in the office.
    const second = first + 1_430_000;
    clock.mockReturnValue(second);
    await registered.updateStatus(cleaning);
    await vi.waitFor(() => expect(areas()).toMatchObject({ selectedAreas: [], currentArea: null, progress: [] }));
    registered.updateRooms(roomList, { receivedAt: second, currentArea: 4, pending: [2, 3] });
    const check = (currentArea: number | null, bedroom: number, bathroom: number) =>
      vi.waitFor(() =>
        expect(areas()).toMatchObject({
          selectedAreas: [2, 3],
          currentArea,
          progress: [
            { areaId: 2, status: bedroom },
            { areaId: 3, status: bathroom },
          ],
        }),
      );
    await check(4, 0, 0);
    for (const currentArea of [5, 1, 2]) {
      registered.updateRooms([], { receivedAt: second, currentArea });
      await registered.updateStatus(cleaning);
      await check(currentArea, currentArea === 2 ? 1 : 0, 0);
    }
    registered.updateRooms([], { receivedAt: second, currentArea: 2, completed: [2], pending: [3] });
    await check(2, 3, 0);
    registered.updateRooms([], { receivedAt: second, currentArea: 1 });
    await check(1, 3, 0);
    registered.updateRooms([], { receivedAt: second, currentArea: 3, completed: [2], pending: [3] });
    await check(3, 3, 1);
    clock.mockReturnValue(second + 985_000);
    await registered.updateStatus(returning);
    registered.updateRooms([], { receivedAt: Date.now(), currentArea: 4, pending: [3] });
    await registered.updateStatus(status());
    result(second);
    await vi.waitFor(() =>
      expect(areas()).toMatchObject({
        selectedAreas: [4],
        currentArea: null,
        progress: [
          { areaId: 2, status: 3 },
          { areaId: 3, status: 3 },
        ],
      }),
    );
    expect(cloud.cleanRooms).toHaveBeenCalledOnce();
    expect(cloud.startCleaning).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    await run(2);
    expect(cloud.cleanRooms).toHaveBeenLastCalledWith(movaDevice.did, [4], 1, expect.any(Number), expect.any(Number));
  });

  it('keeps a newer Matter selection across live app maps and the final record', async () => {
    const { registered, run, select, areas, cloud } = await createRegisteredVacuum();
    await select([11]);
    await registered.updateStatus(status({ state: 1, status: 18 }));
    const receivedAt = Date.now();
    registered.updateRooms([], { receivedAt, currentArea: 11, pending: [11] });
    await vi.waitFor(() => expect(areas().progress).toMatchObject([{ areaId: 11, status: 1 }]));
    await select([12]);
    registered.updateRooms([], { receivedAt, currentArea: 11, completed: [11] });
    await registered.updateStatus(status());
    registered.updateRoomCleaningResult({ startedAt: receivedAt, outcome: 1, blocked: [] });
    await vi.waitFor(() => expect(areas()).toMatchObject({ selectedAreas: [12], currentArea: null, progress: [{ areaId: 11, status: 3 }] }));
    await run(2);
    expect(cloud.cleanRooms).toHaveBeenCalledExactlyOnceWith(movaDevice.did, [12], 1, expect.any(Number), expect.any(Number));
  });

  it('requires reselection if a room in the saved Matter selection disappears during an app clean', async () => {
    const { registered, run, select, areas, cloud } = await createRegisteredVacuum();
    await select([12]);
    await registered.updateStatus(status({ state: 1, status: 18 }));
    registered.updateRooms([], { receivedAt: Date.now(), currentArea: 11, pending: [11] });
    await vi.waitFor(() => expect(areas().selectedAreas).toEqual([11]));
    registered.updateRooms([rooms[0]]);
    await registered.updateStatus(status());
    await vi.waitFor(() => expect(areas().selectedAreas).toEqual([]));
    expect((await run(2)).status).toBe(ModeStatus.InvalidInMode);
    expect(cloud.startCleaning).not.toHaveBeenCalled();
  });

  it('does not attach a stale single-room request to an external clean', async () => {
    const { registered, run, select, areas, endpoint } = await createRegisteredVacuum();
    const completed = vi.fn();
    endpoint.eventsOf(Ops).operationCompletion.on(completed);
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    await select([11]);
    await run(2);
    now.mockReturnValue(180_000);
    await registered.updateStatus(status({ state: MovaState.Sweeping, status: MovaStatus.SegmentCleaning }));
    await vi.waitFor(() => expect(areas()).toMatchObject({ selectedAreas: [], currentArea: null, progress: [] }));
    expect(completed.mock.calls[0][0].completionErrorCode).toBe(ErrorState.UnableToStartOrResume);
    now.mockReturnValue(190_000);
    await registered.updateStatus(status());
    expect(completed.mock.calls[1][0]).toMatchObject({ completionErrorCode: 0, totalOperationalTime: 10 });
  });

  it('logs failed progress writes without rejecting a successful command', async () => {
    const { endpoint, log, refreshAfterCommand, run } = await createRegisteredVacuum({ initialStatus: status({ currentArea: 11 }) });
    // Start clears a real location, so there is a progress write to fail.
    vi.spyOn(endpoint, 'setStateOf').mockRejectedValueOnce(new Error('endpoint offline'));
    await run(2);
    expect(log.error).toHaveBeenCalledWith('Failed to update ServiceArea: Error: endpoint offline');
    expect(refreshAfterCommand).toHaveBeenCalledOnce();
  });

  it('skips unchanged Matter lists while processing repeated maps and real progress changes', async () => {
    const { registered, endpoint, areas } = await createRegisteredVacuum();
    await registered.updateStatus(status({ state: 1, status: 18 }));
    const write = vi.spyOn(endpoint, 'setStateOf');
    const sample = { currentArea: 11, pending: [11, 12], receivedAt: Date.now() };
    registered.updateRooms(rooms, sample);
    registered.updateRooms(
      rooms.map((room) => ({ ...room })),
      sample,
    );
    await vi.waitFor(() => expect(areas().currentArea).toBe(11));
    registered.updateRooms(rooms, { ...sample, receivedAt: Date.now() });
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0][1]).not.toHaveProperty('supportedAreas');
    registered.updateRooms(rooms, { ...sample, currentArea: 12, completed: [11], pending: [12] });
    await vi.waitFor(() => expect(areas()).toMatchObject({ currentArea: 12, progress: [{ status: 3 }, { status: 1 }] }));
    expect(write).toHaveBeenCalledTimes(2);
    expect(Object.keys(write.mock.calls[1][1]).sort()).toEqual(['currentArea', 'progress']);
    const renamed = [{ ...rooms[0], name: 'New kitchen' }, rooms[1]];
    registered.updateRooms(renamed);
    await vi.waitFor(() => expect(areas().supportedAreas[0].areaInfo.locationInfo?.locationName).toBe('New kitchen'));
    expect(Object.keys(write.mock.calls[2][1])).toEqual(['supportedAreas']);
    registered.updateRooms(renamed);
    expect(write).toHaveBeenCalledTimes(3);
  });

  it('keeps rapid reversals and corrects a changed endpoint on the next equal sample', async () => {
    const { registered, endpoint, areas } = await createRegisteredVacuum();
    await registered.updateStatus(status({ state: 1, status: 18 }));
    const sample = (currentArea: number) => registered.updateRooms([], { receivedAt: Date.now(), currentArea, pending: [11, 12] });
    sample(11);
    await vi.waitFor(() => expect(areas().currentArea).toBe(11));
    const write = vi.spyOn(endpoint, 'setStateOf');
    sample(12);
    sample(11);
    expect(write).toHaveBeenCalledTimes(2);
    await Promise.all(write.mock.results.map((result) => result.value));
    expect(areas().currentArea).toBe(11);
    await endpoint.setStateOf(Areas, { currentArea: null });
    sample(11);
    await vi.waitFor(() => expect(areas().currentArea).toBe(11));
    expect(write).toHaveBeenLastCalledWith(Areas, { currentArea: 11 });
  });

  it('retries the next matching map after a rejected Matter write', async () => {
    const { registered, endpoint, areas } = await createRegisteredVacuum();
    const write = vi.spyOn(endpoint, 'setStateOf').mockRejectedValueOnce(new Error('temporary'));
    const renamed = [{ ...rooms[0], name: 'New kitchen' }, rooms[1]];
    registered.updateRooms(renamed);
    await new Promise((resolve) => setImmediate(resolve));
    registered.updateRooms(renamed);
    await vi.waitFor(() => expect(areas().supportedAreas[0].areaInfo.locationInfo?.locationName).toBe('New kitchen'));
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('updates rooms while preserving still-valid user selections', async () => {
    const { registered, select, areas } = await createRegisteredVacuum();

    await select([12]);
    registered.updateRooms([
      { id: 12, name: 'Hallway', roomType: 8 },
      { id: 13, name: 'Bedroom' },
    ]);

    await vi.waitFor(() => expect(areas().supportedAreas[0].areaId).toBe(12));
    expect(areas().supportedAreas).toEqual([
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
    await vi.waitFor(() => expect(areas().selectedAreas).toEqual([12]));
  });

  it('ignores empty room updates and resets selection when all previously selected rooms disappear', async () => {
    const { registered, select, areas } = await createRegisteredVacuum();

    const supportedAreasBefore = areas().supportedAreas;
    registered.updateRooms([]);
    await vi.waitFor(() => expect(areas().supportedAreas).toBe(supportedAreasBefore));

    await select([11]);
    registered.updateRooms([{ id: 12, name: 'Hallway' }]);
    await vi.waitFor(() => expect(areas().selectedAreas).toEqual([]));

    registered.updateRooms([{ id: 13, name: 'Bedroom' }]);
    await vi.waitFor(() => expect(areas().selectedAreas).toEqual([]));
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
