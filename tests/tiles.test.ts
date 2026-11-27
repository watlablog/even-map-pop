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
