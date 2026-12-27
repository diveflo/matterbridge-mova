import { Environment, MdnsService, MockStorageService, Network, NetworkSimulator, ServerNode, StorageService, VendorId, DeviceTypeId } from 'matterbridge/matter';
import { MatterbridgeServiceAreaServer } from 'matterbridge/behaviors';
import { MatterbridgeRvcRunModeServer, type RoboticVacuumCleaner } from 'matterbridge/devices';
import { expect, it, vi } from 'vitest';

import { discoverAndRegisterDevices } from '../src/mova.js';
import { MovaCloudProtocol } from '../src/movaCloud.js';
import { parseRoomsFromMapData } from '../src/mapParser.js';

import { frame, savedMap } from './mapFrame.js';

it.each(['map', 'completed', 'interrupted', 'combined', 'refresh'])('tracks two rooms on a Matter endpoint (ending = %s)', async (ending) => {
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
    cloud.onRoomCleaningResult(did, registered.updateRoomCleaningResult);
    const rvc = registered.device;
    const read = () => rvc.stateOf(MatterbridgeServiceAreaServer);
    // Keep map receipt order and the device's whole-second job clock deterministic.
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    const publish = (...params: unknown[]) => (cloud as any).handleMqttMessage(did, '', JSON.stringify({ data: { params } }));
    const activity = (state: number, status: number) => publish({ siid: 2, piid: 1, value: state }, { siid: 4, piid: 1, value: status });
    await rvc.act((agent) => agent.get(MatterbridgeServiceAreaServer).selectAreas({ newAreas: [3, 2] }));
    await rvc.act((agent) => agent.get(MatterbridgeRvcRunModeServer).changeToMode({ newMode: 2 }));
    expect(clean).toHaveBeenCalledWith(did, [3, 2], 1, expect.any(Number), expect.any(Number));
    const startSeconds = Math.floor(startedAt / 1000) + 8;
    // At departure the S70 briefly reports a charging state with an active status.
    publish({ siid: 3, piid: 1, value: 85 }, { siid: 2, piid: 1, value: 6 }, { siid: 4, piid: 1, value: 18 });
    await vi.waitFor(() => expect(rvc.getAttribute('PowerSource', 'batChargeState')).toBe(3));
    // The S70 reports state=1 throughout a segment job, despite actively cleaning.
    activity(1, 18);
    clock.mockReturnValue(startedAt + 60_000);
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
    clock.mockReturnValue(startedAt + 400_000);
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

    const completed = { combinecleanedarea: [[3], [2]], combinenotcleanedarea: [] };
    clock.mockReturnValue(startedAt + 558_000);
    if (ending === 'map') publish({ siid: 6, piid: 1, value: frame({ type: 'P', sequence: 3, x: 25, tail: completed }) });
    await vi.waitFor(() => expect(read().progress.map((p) => p.status)).toEqual([3, ending === 'map' ? 3 : 1]));
    // A final map can be in the same properties_changed message as BackHome.
    const returning = { siid: 4, piid: 1, value: 3 };
    if (ending === 'combined') {
      publish(returning, { siid: 6, piid: 1, value: frame({ sequence: 3, tail: { rism: savedMap, ...completed } }) });
    } else if (ending === 'refresh') {
      publish(returning, { siid: 6, piid: 1, value: frame({ sequence: 3, tail: { rism: savedMap } }) });
    } else {
      publish(returning);
    }
    const explicit = ending === 'map' || ending === 'combined';
    await vi.waitFor(() => expect(read()).toMatchObject({ currentArea: null, progress: [{ status: 3 }, { status: explicit ? 3 : 0 }] }));
    // Both observed runs went through state=5, status=3 on their way home.
    publish({ siid: 2, piid: 1, value: 5 }, { siid: 4, piid: 7, value: ending === 'interrupted' ? 0 : 3 });
    publish({ siid: 6, piid: 1, value: frame({ sequence: 4, tail: { rism: savedMap } }) });
    await vi.waitFor(() => expect(rvc.getAttribute('RvcOperationalState', 'operationalState')).toBe(64));
    expect(rvc.getAttribute('RvcRunMode', 'currentMode')).toBe(1);
    clock.mockReturnValue(startedAt + 642_000);
    activity(6, 6);
    await vi.waitFor(() => expect(rvc.getAttribute('RvcOperationalState', 'operationalState')).toBe(65));
    expect(rvc.getAttribute('RvcRunMode', 'currentMode')).toBe(1);
    expect(read()).toMatchObject({ currentArea: null, progress: [{ status: 3 }, { status: explicit ? 3 : 0 }] });
    if (ending === 'completed' || ending === 'interrupted') {
      // The S70's last map still has the second room pending. Event 4.1
      // follows the first charging update in both experiments.
      clock.mockReturnValue(startedAt + 644_000);
      const outcome = ending === 'completed' ? 1 : 0;
      const params = {
        siid: 4,
        eiid: 1,
        arguments: [
          { piid: 1, value: 18 },
          { piid: 8, value: startSeconds },
          { piid: 13, value: outcome },
        ],
      };
      (cloud as any).handleMqttMessage(did, '', JSON.stringify({ data: { method: 'event_occured', params } }));
    }
    const finalStatus = ending === 'refresh' ? 0 : ending === 'interrupted' ? 2 : 3;
    await vi.waitFor(() => expect(read()).toMatchObject({ currentArea: null, progress: [{ status: 3 }, { status: finalStatus }] }));
    expect(rvc.getAttribute('RvcOperationalState', 'operationalState')).toBe(65);
    expect(fetch).toHaveBeenCalledOnce();
    expect(log.error).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await cloud.disconnect();
    await server.close();
    await mdns.close();
  }
});
