import { Environment, MdnsService, MockStorageService, Network, NetworkSimulator, ServerNode, StorageService, VendorId, DeviceTypeId } from 'matterbridge/matter';
import { MatterbridgeServiceAreaServer } from 'matterbridge/behaviors';
import { MatterbridgeRvcRunModeServer, type RoboticVacuumCleaner } from 'matterbridge/devices';
import { expect, it, vi } from 'vitest';

import { discoverAndRegisterDevices } from '../src/mova.js';
import { MovaCloudProtocol } from '../src/movaCloud.js';
import { parseRoomsFromMapData } from '../src/mapParser.js';

import { frame, savedMap } from './mapFrame.js';

it('reports a room change and a completed task from MQTT and downloaded maps on a real Matter endpoint', async () => {
  const environment = new Environment('MultiRoom', Environment.default);
  environment.set(Network, new NetworkSimulator().addHost(1));
  environment.set(StorageService, new MockStorageService(environment));
  const mdns = new MdnsService(environment);
  const server = await ServerNode.create({
    id: 'MultiRoom',
    environment,
    productDescription: { name: 'Mova', deviceType: DeviceTypeId(0x74), vendorId: VendorId(0xfff1), productId: 0x8000 },
    basicInformation: { vendorName: 'Test', vendorId: VendorId(0xfff1), productId: 0x8000, productName: 'Mova', serialNumber: '123456789' },
  });
  const log = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const cloud = new MovaCloudProtocol(log as never);
  try {
    const platform = { log, config: {}, registerDevice: (device: RoboticVacuumCleaner) => server.add(device), refreshAfterCommand: vi.fn() };
    const device = { did: 'vacuum-1', name: 'S70', model: 'mova.vacuum.s70', mac: '', ownerId: 'owner', online: true };
    const { did } = device;
    const clean = vi.spyOn(cloud, 'cleanRooms').mockResolvedValue(true);
    const registered = await discoverAndRegisterDevices(platform as never, cloud, device, parseRoomsFromMapData(savedMap), null);
    if (!registered) throw new Error('Failed to register test vacuum');
    cloud.onDeviceStatus(did, registered.updateStatus);
    cloud.onRoomUpdate(did, registered.updateRooms);
    const rvc = registered.device;
    const read = () => rvc.stateOf(MatterbridgeServiceAreaServer);
    const publish = (...params: unknown[]) => (cloud as any).handleMqttMessage(did, '', JSON.stringify({ data: { params } }));
    const activity = (state: number, status: number) => publish({ siid: 2, piid: 1, value: state }, { siid: 4, piid: 1, value: status });
    await rvc.act((agent) => agent.get(MatterbridgeServiceAreaServer).selectAreas({ newAreas: [3, 2] }));
    await rvc.act((agent) => agent.get(MatterbridgeRvcRunModeServer).changeToMode({ newMode: 2 }));
    expect(clean).toHaveBeenCalledWith(did, [3, 2], 1, expect.any(Number), expect.any(Number));
    // The S70 reports state=1 throughout a segment job, despite actively cleaning.
    activity(1, 18);
    const first = frame({ tail: { rism: savedMap, combinenotcleanedarea: [[3], [2]] } });
    publish({ siid: 6, piid: 1, value: first });
    await vi.waitFor(() =>
      expect(read()).toMatchObject({
        selectedAreas: [3, 2],
        currentArea: 3,
        progress: [
          { areaId: 3, status: 1 },
          { areaId: 2, status: 0 },
        ],
      }),
    );

    const second = frame({ type: 'P', sequence: 2, x: 25, pixels: [], tail: { combinecleanedarea: [[3]], combinenotcleanedarea: [[2]] } });
    (cloud as any).deviceModels.set(did, device.model);
    (cloud as any).apiCall = vi.fn(async () => ({ code: 0, data: 'https://example.invalid/map' }));
    const fetch = vi.fn(async () => new Response(Buffer.from(second, 'base64url')));
    vi.stubGlobal('fetch', fetch);
    publish({ siid: 6, piid: 3, value: 'test/0' });
    const transitioned = {
      selectedAreas: [3, 2],
      currentArea: 2,
      progress: [
        { areaId: 3, status: 3 },
        { areaId: 2, status: 1 },
      ],
    };
    await vi.waitFor(() => expect(read()).toMatchObject(transitioned));
    expect(fetch).toHaveBeenCalledOnce();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('current=2, completed=[3], pending=[2]'));
    publish({ siid: 3, piid: 1, value: 85 });
    publish({ siid: 6, piid: 1, value: first });
    activity(1, 1);
    await vi.waitFor(() => expect(read().progress.map((p) => p.status)).toEqual([3, 0]));
    activity(1, 18);
    await vi.waitFor(() => expect(read()).toMatchObject(transitioned));

    publish({ siid: 6, piid: 1, value: frame({ type: 'P', sequence: 3, x: 25, tail: { combinecleanedarea: [[3], [2]], combinenotcleanedarea: [] } }) });
    await vi.waitFor(() => expect(read().progress.map((p) => p.status)).toEqual([3, 3]));
    activity(6, 6);
    await vi.waitFor(() => expect(read()).toMatchObject({ currentArea: null, progress: [{ status: 3 }, { status: 3 }] }));
    expect(log.error).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    await cloud.disconnect();
    await server.close();
    await mdns.close();
  }
});
