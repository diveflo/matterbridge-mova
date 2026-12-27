import { Environment, MdnsService, MockStorageService, Network, NetworkSimulator, ServerNode, StorageService, VendorId, DeviceTypeId } from 'matterbridge/matter';
import { MatterbridgeServiceAreaServer } from 'matterbridge/behaviors';
import { ServiceArea } from 'matterbridge/matter/clusters';
import { MatterbridgeRvcRunModeServer, MatterbridgeRvcOperationalStateServer, type RoboticVacuumCleaner } from 'matterbridge/devices';
import { expect, it, vi } from 'vitest';

import { discoverAndRegisterDevices } from '../src/mova.js';
import { MovaErrorCode, MovaFanSpeed, MovaState, MovaStatus, MovaWaterFlow } from '../src/types.js';

it('accepts real Matter selections and publishes per-room progress on an isolated RVC endpoint', async () => {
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
    const startedAt = Date.now();
    expect(cloud.cleanRooms).toHaveBeenCalledWith('vacuum-1', [11], 1, expect.any(Number), expect.any(Number));
    registered.updateStatus(cleaning);
    await vi.waitFor(() => expect(read()).toMatchObject({ currentArea: 11, progress: [{ areaId: 11, status: 1 }] }));
    await rvc.act((agent) => agent.get(MatterbridgeRvcOperationalStateServer).pause());
    await vi.waitFor(() => expect(read().progress[0].status).toBe(0));
    await rvc.act((agent) => agent.get(MatterbridgeRvcOperationalStateServer).resume());
    registered.updateStatus({ ...cleaning, currentArea: 11 });
    await vi.waitFor(() => expect(read()).toMatchObject({ currentArea: 11, progress: [{ areaId: 11, status: 1 }] }));
    registered.updateStatus({ ...cleaning, state: MovaState.Charging, status: MovaStatus.Charging });
    await vi.waitFor(() => expect(read()).toMatchObject({ currentArea: null, progress: [{ areaId: 11, status: 0 }] }));
    registered.updateRoomCleaningResult({ startedAt: Math.floor(startedAt / 1000) * 1000, outcome: 1, blocked: [] });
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
  } finally {
    await server.close();
    await mdns.close();
  }
});
