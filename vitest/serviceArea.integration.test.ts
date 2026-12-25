import { Environment, MdnsService, MockStorageService, Network, NetworkSimulator, ServerNode, StorageService, VendorId, DeviceTypeId } from 'matterbridge/matter';
import { MatterbridgeServiceAreaServer } from 'matterbridge/behaviors';
import { ServiceArea } from 'matterbridge/matter/clusters';
import { MatterbridgeRvcRunModeServer, MatterbridgeRvcOperationalStateServer, type RoboticVacuumCleaner } from 'matterbridge/devices';
import { expect, it, vi } from 'vitest';

import { discoverAndRegisterDevices } from '../src/mova.js';
import { MovaErrorCode, MovaFanSpeed, MovaState, MovaStatus, MovaWaterFlow } from '../src/types.js';

async function withVacuumServer(test: (server: ServerNode) => Promise<void>) {
  const environment = new Environment('MovaTest', Environment.default);
  environment.set(Network, new NetworkSimulator().addHost(1));
  environment.set(StorageService, new MockStorageService(environment));
  const mdns = new MdnsService(environment);
  const server = await ServerNode.create({
    id: 'MovaTest',
    environment,
    productDescription: { name: 'Mova', deviceType: DeviceTypeId(0x74), vendorId: VendorId(0xfff1), productId: 0x8000 },
    basicInformation: { vendorName: 'Test', vendorId: VendorId(0xfff1), productId: 0x8000, productName: 'Mova', serialNumber: '123456789' },
  });
  try {
    await test(server);
  } finally {
    await server.close();
    await mdns.close();
  }
}

it('keeps the S70 running through dock echoes and repairs stale Matter state during a two-room clean', async () => {
  await withVacuumServer(async (server) => {
    const log = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const platform = { log, config: {}, registerDevice: (device: RoboticVacuumCleaner) => server.add(device), refreshAfterCommand: vi.fn() };
    const cloud = { cleanRooms: vi.fn(async () => true) };
    const device = { did: 'vacuum-1', name: 'S70', model: 'mova.vacuum.s70', mac: '', ownerId: 'owner', online: true };
    const rooms = Array.from({ length: 5 }, (_, index) => ({ id: index + 1, name: `Room ${index + 1}` }));
    const charging = {
      state: MovaState.Charging,
      status: MovaStatus.Charging,
      battery: 90,
      fanSpeed: MovaFanSpeed.Standard,
      waterFlow: MovaWaterFlow.Medium,
      errorCode: MovaErrorCode.None,
    };
    const cleaning = { ...charging, state: MovaState.ManualCleaning, status: MovaStatus.SegmentCleaning };
    const registered = await discoverAndRegisterDevices(platform as never, cloud as never, device, rooms, charging);
    if (!registered) throw new Error('Failed to register test vacuum');
    const rvc = registered.device;
    const read = () => ({
      operationalState: rvc.stateOf(MatterbridgeRvcOperationalStateServer).operationalState,
      runMode: rvc.stateOf(MatterbridgeRvcRunModeServer).currentMode,
      charge: rvc.getAttribute('PowerSource', 'batChargeState'),
    });
    const dock = { operationalState: 65, runMode: 1, charge: 1 };
    const running = { operationalState: 1, runMode: 2, charge: 3 };
    await vi.waitFor(() => expect(read()).toEqual(dock));
    await rvc.act((agent) => agent.get(MatterbridgeServiceAreaServer).selectAreas({ newAreas: [2, 3] }));
    await rvc.act((agent) => agent.get(MatterbridgeRvcRunModeServer).changeToMode({ newMode: 2 }));
    expect(cloud.cleanRooms).toHaveBeenCalledWith('vacuum-1', [2, 3], 1, expect.any(Number), expect.any(Number));
    registered.updateStatus(charging);
    await vi.waitFor(() => expect(read()).toEqual(running));
    expect(platform.refreshAfterCommand.mock.calls[0][1].confirmed()).toBe(false);
    registered.updateStatus(cleaning);
    expect(platform.refreshAfterCommand.mock.calls[0][1].confirmed()).toBe(true);
    registered.updateRooms(rooms);
    await rvc.setStateOf(MatterbridgeRvcOperationalStateServer, { operationalState: 65 });
    await rvc.setStateOf(MatterbridgeRvcRunModeServer, { currentMode: 1 });
    expect(read()).toMatchObject({ operationalState: 65, runMode: 1 });
    registered.updateStatus({ ...cleaning, battery: 89 });
    await vi.waitFor(() => expect(read()).toEqual(running));
    expect(rvc.stateOf(MatterbridgeServiceAreaServer)).toMatchObject({ currentArea: null, selectedAreas: [2, 3] });
    registered.updateStatus(charging);
    await vi.waitFor(() => expect(read()).toEqual(dock));
    cloud.cleanRooms.mockImplementationOnce(async () => {
      registered.updateStatus(cleaning);
      return true;
    });
    await rvc.act((agent) => agent.get(MatterbridgeRvcRunModeServer).changeToMode({ newMode: 2 }));
    await vi.waitFor(() => expect(read()).toEqual(running));
    expect(platform.refreshAfterCommand.mock.calls[1][1].confirmed()).toBe(true);
    expect(log.error).not.toHaveBeenCalled();
  });
});

it('accepts real Matter selections and publishes per-room progress on an isolated RVC endpoint', async () => {
  await withVacuumServer(async (server) => {
    const log = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const platform = { log, config: {}, registerDevice: (device: RoboticVacuumCleaner) => server.add(device), refreshAfterCommand: vi.fn() };
    const cloud = { startCleaning: vi.fn(async () => true), cleanRooms: vi.fn(async () => true), pauseCleaning: vi.fn(async () => true), resumeCleaning: vi.fn(async () => true) };
    const device = { did: 'vacuum-1', name: 'S70', model: 'mova.vacuum.s70', mac: '', ownerId: 'owner', online: true };
    const rooms = [
      { id: 11, name: 'Kitchen', roomType: 4 },
      { id: 12, name: 'Hall', roomType: 8 },
    ];
    const registered = await discoverAndRegisterDevices(platform as never, cloud as never, device, rooms, null);
    if (!registered) throw new Error('Failed to register test vacuum');
    const rvc = registered.device;
    const service = MatterbridgeServiceAreaServer;
    const read = () => rvc.stateOf(service);
    const select = (newAreas: number[]) => rvc.act((agent) => agent.get(service).selectAreas({ newAreas }));
    const cleaning = {
      state: MovaState.ZonedCleaning,
      status: MovaStatus.SegmentCleaning,
      battery: 80,
      fanSpeed: MovaFanSpeed.Standard,
      waterFlow: MovaWaterFlow.Medium,
      errorCode: MovaErrorCode.None,
    };
    expect(rvc.getAttribute('ServiceArea', 'featureMap').progressReporting).toBe(true);
    expect(rvc.getAttribute('ServiceArea', 'attributeList')).toContain(5);
    expect((await select([12])).status).toBe(ServiceArea.SelectAreasStatus.Success);
    expect((await select([99])).status).toBe(ServiceArea.SelectAreasStatus.UnsupportedArea);
    expect(read().selectedAreas).toEqual([12]);
    expect((await select([])).status).toBe(ServiceArea.SelectAreasStatus.Success);
    expect(read().selectedAreas).toEqual([]);
    await select([11]);
    await rvc.act((agent) => agent.get(MatterbridgeRvcRunModeServer).changeToMode({ newMode: 2 }));
    expect(cloud.cleanRooms).toHaveBeenCalledWith('vacuum-1', [11], 1, expect.any(Number), expect.any(Number));
    registered.updateStatus(cleaning);
    await vi.waitFor(() => expect(read()).toMatchObject({ currentArea: 11, progress: [{ areaId: 11, status: 1 }] }));
    await rvc.act((agent) => agent.get(MatterbridgeRvcOperationalStateServer).pause());
    await vi.waitFor(() => expect(read().progress[0].status).toBe(0));
    await rvc.act((agent) => agent.get(MatterbridgeRvcOperationalStateServer).resume());
    registered.updateStatus({ ...cleaning, currentArea: 11 });
    await vi.waitFor(() => expect(read()).toMatchObject({ currentArea: 11, progress: [{ areaId: 11, status: 1 }] }));
    registered.updateStatus({ ...cleaning, state: MovaState.Charging, status: MovaStatus.Charging });
    await vi.waitFor(() => expect(read()).toMatchObject({ currentArea: null, progress: [{ areaId: 11, status: 3 }] }));
    await select([11, 12]);
    await rvc.act((agent) => agent.get(MatterbridgeRvcRunModeServer).changeToMode({ newMode: 2 }));
    expect(cloud.startCleaning).toHaveBeenCalledOnce();
    registered.updateStatus({ ...cleaning, currentArea: 12 });
    await vi.waitFor(() =>
      expect(read()).toMatchObject({
        currentArea: 12,
        progress: [
          { areaId: 11, status: 0 },
          { areaId: 12, status: 1 },
        ],
      }),
    );
    registered.updateStatus({ ...cleaning, currentArea: 11 });
    await vi.waitFor(() =>
      expect(read()).toMatchObject({
        currentArea: 11,
        progress: [
          { areaId: 11, status: 1 },
          { areaId: 12, status: 0 },
        ],
      }),
    );
    registered.updateRooms([rooms[1]]);
    await vi.waitFor(() => expect(read()).toMatchObject({ currentArea: null, selectedAreas: [12], progress: [{ areaId: 12, status: 0 }] }));
    registered.updateRooms([rooms[0]]);
    await vi.waitFor(() => expect(read()).toMatchObject({ selectedAreas: [], progress: [] }));
    expect(log.error).not.toHaveBeenCalled();
  });
});
