import { afterEach, expect, it, vi } from 'vitest';

import { MovaCloudProtocol } from '../src/movaCloud.js';
import { MAX_MAP_BYTES } from '../src/mapParser.js';
import { MapDownloads, readMapBody } from '../src/mapStorage.js';

import { frame, savedMap } from './mapFrame.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

async function setup() {
  const cloud = new MovaCloudProtocol({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never);
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ access_token: 'test', uid: 'owner' }));
  vi.stubGlobal('fetch', fetch);
  await cloud.login('test', 'password', 'eu');
  fetch.mockClear();
  const updates = vi.fn();
  for (const did of ['a', 'b']) {
    (cloud as any).deviceModels.set(did, 'robot');
    (cloud as any).deviceOwnerIds.set(did, 'owner');
    cloud.onRoomUpdate(did, updates);
  }
  const lookup = (did: string, path: string, time: number) => (cloud as any).fetchMapFromCloudStorage(did, path, time);
  function notify(did: string, path: string, signal?: AbortSignal) {
    (cloud as any).handleMqttMessage(did, '', JSON.stringify({ params: [{ siid: 6, piid: 3, value: path }] }), signal);
  }
  return { cloud, fetch, updates, lookup, notify };
}

const miss = () => Response.json({ code: 0, data: null });
const reply = (data: unknown) => Response.json({ code: 0, data });
const file = 'https://example.invalid/map';

it('learns Download during discovery and fetches fresh URLs for 13 subsequent maps in 32 requests', async () => {
  const { cloud, fetch, updates, lookup } = await setup();
  let sequence = 0;
  fetch.mockImplementation(async (url) => {
    if (String(url).endsWith('/getDownloadUrl')) return reply(file);
    if (url === file) return new Response(frame({ sequence: ++sequence, tail: { rism: savedMap } }));
    return miss();
  });
  expect(await cloud.tryFetchMapOnStartup('a')).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(6);
  for (let i = 1; i <= 13; i++) await lookup('a', 'test/' + (i % 2), i);
  expect(fetch).toHaveBeenCalledTimes(32);
  expect(updates).toHaveBeenCalledTimes(14);
  expect(updates).toHaveBeenLastCalledWith(expect.any(Array), expect.objectContaining({ receivedAt: 13, currentArea: 3 }));
  await lookup('b', 'test/1', 20);
  expect(fetch).toHaveBeenCalledTimes(38);
  await cloud.disconnect();
});

it('falls back after an unusable preferred file and remembers the working device-data key across paths', async () => {
  const { fetch, updates, lookup } = await setup();
  fetch.mockImplementation(async (url) => {
    if (String(url).endsWith('/getOss1dDownloadUrl')) return reply({ ignored: 'invalid', url: file });
    if (url === file) return new Response(savedMap);
    return miss();
  });
  await lookup('a', 'test/0', 1);
  expect(fetch).toHaveBeenCalledTimes(5);
  fetch.mockClear();
  fetch.mockImplementation(async (url, opts) => {
    if (url === file) return new Response('bad data');
    if (String(url).endsWith('/getOss1dDownloadUrl')) return reply(file);
    const key = JSON.parse(String(opts?.body)).model[0];
    return key.endsWith('/seg_inf') ? reply({ key: JSON.stringify({ seg_inf: { 3: { type: 6 } } }) }) : miss();
  });
  await lookup('a', 'test/0', 2);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(fetch.mock.calls[0][0]).toMatch(/getOss1dDownloadUrl$/);
  await lookup('a', 'test/1', 3);
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(JSON.parse(String(fetch.mock.calls[4][1]?.body))).toEqual({ did: 'a', model: ['test/1/seg_inf'] });
  expect(updates).toHaveBeenCalledTimes(3);
});

it('does not learn a fallback from a stale frame or publish it over a newer map', async () => {
  const { fetch, updates, lookup } = await setup();
  fetch.mockResolvedValueOnce(miss()).mockResolvedValueOnce(reply(savedMap));
  await lookup('a', 'test/0', 3);
  fetch.mockResolvedValueOnce(miss()).mockResolvedValueOnce(reply(savedMap));
  await lookup('a', 'test/0', 2);
  expect(updates).toHaveBeenCalledOnce();
  fetch.mockResolvedValueOnce(reply(frame({ sequence: 2, tail: { rism: savedMap } })));
  await lookup('a', 'test/1', 4);
  expect(JSON.parse(String(fetch.mock.calls[4][1]?.body)).model).toEqual(['test/1/seg_inf']);
  expect(updates).toHaveBeenCalledTimes(2);
});

it('runs one lookup per vacuum and retains the latest notification time even when the path repeats', async () => {
  const { cloud, fetch, updates, notify } = await setup();
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  let release!: (response: Response) => void;
  fetch
    .mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    )
    .mockResolvedValueOnce(reply(savedMap))
    .mockResolvedValueOnce(reply(frame({ sequence: 2, tail: { rism: savedMap } })));
  notify('a', 'test/1');
  notify('a', 'test/0');
  notify('b', 'other/0');
  clock.mockReturnValue(now + 50);
  notify('a', 'test/1');
  await vi.waitFor(() => expect(updates).toHaveBeenCalledOnce());
  expect(fetch).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(now + 500);
  release(reply(savedMap));
  await vi.waitFor(() => expect(updates).toHaveBeenCalledTimes(3));
  expect(fetch.mock.calls.map(([, opts]) => JSON.parse(String(opts?.body)).model[0])).toEqual(['test/1/map', 'other/0/map', 'test/1/map']);
  expect(updates).toHaveBeenLastCalledWith(expect.any(Array), expect.objectContaining({ receivedAt: now + 50 }));
  await cloud.disconnect();
});

it('drops queued work and late downloads from a disconnected client', async () => {
  const { cloud, fetch, updates, notify } = await setup();
  const controller = new AbortController();
  let release!: (response: Response) => void;
  fetch.mockReturnValueOnce(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  notify('a', 'test/0', controller.signal);
  notify('a', 'test/1', controller.signal);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  controller.abort();
  release(reply(savedMap));
  await new Promise((resolve) => setImmediate(resolve));
  expect(fetch).toHaveBeenCalledOnce();
  expect(updates).not.toHaveBeenCalled();
  await cloud.disconnect();
});

it('keeps new work isolated when an old queue finishes after shutdown', async () => {
  const downloads = new MapDownloads();
  const notice = { path: 'old', receivedAt: 1, signal: new AbortController().signal };
  let release!: () => void;
  const download = vi.fn().mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const first = downloads.enqueue('a', notice, download);
  const finishOld = release;
  await downloads.enqueue('a', notice, download);
  downloads.clear();
  const second = downloads.enqueue('a', { ...notice, path: 'new' }, download);
  const finishNew = release;
  finishOld();
  await first;
  download.mockResolvedValue(undefined);
  await downloads.enqueue('a', { ...notice, path: 'latest' }, download);
  expect(download).toHaveBeenCalledTimes(2);
  finishNew();
  await second;
  expect(download.mock.calls.map(([next]) => next.path)).toEqual(['old', 'new', 'latest']);
});

it('rejects oversized API and file responses and continues with another URL', async () => {
  const { fetch, updates, lookup } = await setup();
  const tooBig = () => new Response(savedMap, { headers: { 'content-length': String(MAX_MAP_BYTES + 1) } });
  fetch
    .mockResolvedValueOnce(tooBig())
    .mockResolvedValueOnce(miss())
    .mockResolvedValueOnce(miss())
    .mockResolvedValueOnce(reply({ first: file, second: file + '2' }))
    .mockResolvedValueOnce(tooBig())
    .mockResolvedValueOnce(new Response(savedMap));
  await lookup('a', 'test/1', 1);
  expect(fetch).toHaveBeenCalledTimes(6);
  expect(updates).toHaveBeenCalledOnce();
});

it.each([{}, { 'content-length': '10' }])('cancels a streamed response that grows past the limit with headers %j', async (headers) => {
  const chunk = new Uint8Array(1024 * 1024);
  const closed = vi.fn();
  async function* chunks() {
    try {
      for (let i = 0; i < MAX_MAP_BYTES / chunk.length + 4; i++) yield chunk;
      throw new Error('continued reading after the limit');
    } finally {
      closed();
    }
  }
  const response = new Response(chunks(), { headers });
  expect(await readMapBody(response)).toBeUndefined();
  expect(closed).toHaveBeenCalledOnce();
  expect(response.body?.locked).toBe(false);
});

it('reads binary chunks without converting to text and skips unsuccessful or empty downloads', async () => {
  async function* chunks() {
    yield Uint8Array.of(0xff, 0x78);
    yield Uint8Array.of(0, 0x90);
  }
  const response = new Response(chunks());
  expect(await readMapBody(response)).toEqual(Buffer.from([0xff, 0x78, 0, 0x90]));
  expect(await readMapBody(new Response(null))).toBeUndefined();
  expect(await readMapBody(new Response('unavailable', { status: 503 }))).toBeUndefined();
});
