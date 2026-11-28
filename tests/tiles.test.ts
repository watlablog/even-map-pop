import { describe, expect, it, vi } from 'vitest';
import { cacheExpiry, TileClient } from '../src/tiles';
import type { CachedTile, TileStore } from '../src/tiles';
import { TILE_PROVIDER } from '../src/config';

const tile = { z: 17, x: 1, y: 2, left: 0, top: 0 };
function memoryStore(): TileStore {
  const data = new Map<string, CachedTile>();
  return { get: async key => data.get(key), put: async value => { data.set(value.key, value); } };
}

describe('tile cache policy', () => {
  it('honors max-age, response age, expires and no-store', () => {
    expect(cacheExpiry(new Headers({ 'cache-control': 'public, max-age=100', age: '10' }), 1000, 50)).toBe(91000);
    expect(cacheExpiry(new Headers({ expires: new Date(100000).toUTCString() }), 1000, 50)).toBe(100000);
    expect(cacheExpiry(new Headers({ 'cache-control': 'no-store' }), 1000, 50)).toBeNull();
    expect(cacheExpiry(new Headers({ 'cache-control': 'no-cache, max-age=100' }), 1000, 50)).toBe(1000);
  });
  it('caches seven days when caching headers are unreadable', () => {
    expect(cacheExpiry(new Headers(), 123, TILE_PROVIDER.fallbackTtlMs)).toBe(123 + 604800000);
  });
  it('reuses stored images across clients and fetches expired tiles using HTTP cache', async () => {
    const store = memoryStore();
    let now = 0;
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(new Blob(['png'], { type: 'image/png' }), {
      headers: { 'content-type': 'image/png', 'cache-control': 'max-age=10' },
    }));
    const first = new TileClient(TILE_PROVIDER, store, fetcher, () => now);
    await first.get(tile, new AbortController().signal);
    now = 9999;
    await new TileClient(TILE_PROVIDER, store, fetcher, () => now).get(tile, new AbortController().signal);
    expect(fetcher).toHaveBeenCalledTimes(1);
    now = 10000;
    await first.get(tile, new AbortController().signal);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1][1]).toMatchObject({ cache: 'default', mode: 'cors', referrerPolicy: 'strict-origin-when-cross-origin' });
  });
  it('surfaces HTTP failures and does not cache error responses', async () => {
    const store = memoryStore();
    const put = vi.spyOn(store, 'put');
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('blocked', { status: 403 }));
    await expect(new TileClient(TILE_PROVIDER, store, fetcher).get(tile, new AbortController().signal))
      .rejects.toMatchObject({ kind: 'map', message: expect.stringContaining('403') });
    expect(put).not.toHaveBeenCalled();
  });
  it('does not fetch after stopping', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const signal = AbortSignal.abort();
    await expect(new TileClient(TILE_PROVIDER, memoryStore(), fetcher).get(tile, signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

it('shares a tile fetch and only aborts it after the final consumer leaves', async () => {
  let release!: (value: Response) => void;
  const fetcher = vi.fn<typeof fetch>().mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const client = new TileClient(TILE_PROVIDER, memoryStore(), fetcher);
  const abort = new AbortController();
  const one = expect(client.get(tile, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  const two = client.get(tile, new AbortController().signal);
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  abort.abort(); await one;
  expect(fetcher.mock.calls[0][1]!.signal!.aborted).toBe(false);
  release(new Response(new Blob(['png'], { type: 'image/png' })));
  expect(await two).toBeInstanceOf(Blob);
});
it('exits a stuck cache read immediately on cancellation', async () => {
  const client = new TileClient(TILE_PROVIDER, { get: () => new Promise(() => undefined), put: async () => undefined }, vi.fn());
  const abort = new AbortController(); const pending = expect(client.get(tile, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  abort.abort(); await pending;
});
it('falls back after two seconds of cache read delay and never waits for a stuck write', async () => {
  vi.useFakeTimers();
  try {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(new Blob(['png'], { type: 'image/png' })));
    const client = new TileClient(TILE_PROVIDER, { get: () => new Promise(() => undefined), put: () => new Promise(() => undefined) }, fetcher);
    const result = client.get(tile, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(2000); expect(await result).toBeInstanceOf(Blob);
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});
it('validates decoded images before persisting them and reuses decoded tiles', async () => {
  const store = memoryStore(), put = vi.spyOn(store, 'put');
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(new Blob(['png'], { type: 'image/png' })));
  const decoder = vi.fn(async () => ({} as HTMLImageElement));
  const client = new TileClient(TILE_PROVIDER, store, fetcher, Date.now, decoder);
  await client.image(tile, new AbortController().signal); await client.image(tile, new AbortController().signal);
  expect(decoder).toHaveBeenCalledTimes(1); expect(put).toHaveBeenCalledTimes(1);
  expect(decoder.mock.invocationCallOrder[0]).toBeLessThan(put.mock.invocationCallOrder[0]);
  const brokenStore = memoryStore(), brokenPut = vi.spyOn(brokenStore, 'put');
  const broken = new TileClient(TILE_PROVIDER, brokenStore, fetcher, Date.now, async () => { throw new Error('bad PNG'); });
  await expect(broken.get(tile, new AbortController().signal)).rejects.toThrow(); expect(brokenPut).not.toHaveBeenCalled();
});
it('honors a 429 cooldown without sending more requests before Retry-After', async () => {
  let now = 0;
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response('busy', { status: 429, headers: { 'Retry-After': '120' } }));
  const client = new TileClient(TILE_PROVIDER, memoryStore(), fetcher, () => now);
  await expect(client.get(tile, new AbortController().signal)).rejects.toMatchObject({ status: 429, retryAfterAt: 120000, retryable: false });
  now = 10000; await expect(client.get(tile, new AbortController().signal)).rejects.toMatchObject({ status: 429 });
  expect(fetcher).toHaveBeenCalledTimes(1);
  now = 120000; await expect(client.get(tile, new AbortController().signal)).rejects.toMatchObject({ status: 429 }); expect(fetcher).toHaveBeenCalledTimes(2);
});
it('bounds the blob and decoded image LRUs during a long walking session', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(new Blob(['png'], { type: 'image/png' })));
  const client = new TileClient(TILE_PROVIDER, memoryStore(), fetcher, Date.now, async () => ({} as HTMLImageElement));
  for (let x = 0; x < 160; x++) await client.image({ ...tile, x }, new AbortController().signal);
  // Inspect the resource bounds, independent of which eviction strategy is used.
  expect((client as unknown as { memory: Map<string, unknown> }).memory.size).toBeLessThanOrEqual(128);
  expect((client as unknown as { decoded: Map<string, unknown> }).decoded.size).toBeLessThanOrEqual(32);
});
