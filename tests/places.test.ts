import { expect, it, vi } from 'vitest';
import { MOCK_ORIGIN } from '../src/config';
import { PhotonSearchProvider, parsePlaces, parseQuery, validDestination } from '../src/places';

function feature(id: number, name: string, value: string, lat = MOCK_ORIGIN.latitude, lon = MOCK_ORIGIN.longitude) {
  return { properties: { osm_id: id, osm_type: 'N', name, osm_key: value === 'footway' ? 'highway' : 'railway', osm_value: value, countrycode: 'JP', city: '千代田区' },
    geometry: { type: 'Point', coordinates: [lon, lat] } };
}
it('normalizes common spoken phrases without an LLM or silently dropping requested filters', () => {
  expect(parseQuery('近くのカフェを探して。')).toMatchObject({ text: 'カフェ', category: 'amenity:cafe', nearby: true });
  expect(parseQuery('スタバ')).toMatchObject({ text: 'スターバックス', category: null });
  expect(parseQuery('東京駅')).toMatchObject({ station: true });
  expect(() => parseQuery('営業中のカフェ')).toThrow('未対応');
  expect(() => parseQuery('。')).toThrow();
});
it('rejects malformed results and roads, sorts by distance and merges nearby duplicate station facilities', () => {
  const data = { features: [feature(1, '東京', 'station'), feature(2, '東京', 'station'), feature(3, '東京駅', 'footway'), feature(4, '駅', 'station', NaN),
    feature(5, '遠方', 'station', MOCK_ORIGIN.latitude + 0.01)] };
  const places = parsePlaces(data, MOCK_ORIGIN, true);
  expect(places.map(p => p.name)).toEqual(['東京駅', '遠方駅']);
  expect(validDestination(places[0])).toBe(true);
  expect(validDestination({ ...places[0], longitude: 181 })).toBe(false);
});
it('uses reverse category search, bounds the radius and persists cached searches without extra traffic', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ features: [feature(1, '喫茶店', 'cafe')] })));
  let saved: string | null = null;
  const storage = { getItem: () => saved, setItem: (_key: string, value: string) => { saved = value; } };
  const first = new PhotonSearchProvider(fetcher, () => 1000, storage);
  const result = await first.search('近くのカフェ', MOCK_ORIGIN, 1000, new AbortController().signal);
  expect(result.places).toHaveLength(1); expect(result.cached).toBe(false);
  const url = new URL(String(fetcher.mock.calls[0][0]));
  expect(url.pathname).toBe('/reverse'); expect(url.searchParams.get('radius')).toBe('1');
  expect(url.searchParams.get('osm_tag')).toBe('amenity:cafe');
  const second = new PhotonSearchProvider(fetcher, () => 1001, storage);
  expect((await second.search('近くのカフェ', MOCK_ORIGIN, 1000, new AbortController().signal)).cached).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it('filters station searches and avoids autocomplete or implicit retries', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('busy', { status: 429 }));
  const provider = new PhotonSearchProvider(fetcher, Date.now, null);
  await expect(provider.search('東京駅', MOCK_ORIGIN, 1000, new AbortController().signal)).rejects.toThrow('混雑');
  const url = new URL(String(fetcher.mock.calls[0][0]));
  expect(url.searchParams.get('include')).toBe('osm.railway.station');
  expect(url.searchParams.get('countrycode')).toBe('JP');
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it('returns cancellation rather than publishing a late response', async () => {
  const abort = new AbortController();
  let release!: (response: Response) => void;
  const provider = new PhotonSearchProvider(vi.fn<typeof fetch>().mockImplementation(() => new Promise(resolve => { release = resolve; })), Date.now, null);
  const result = expect(provider.search('カフェ', MOCK_ORIGIN, 1000, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  await Promise.resolve(); await Promise.resolve();
  abort.abort(); release(new Response(JSON.stringify({ features: [] }))); await result;
});

it('bypasses even an empty cached result only for an explicit retry', async () => {
  let now = 1000;
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ features: [] })));
  const provider = new PhotonSearchProvider(fetcher, () => now, null), signal = new AbortController().signal;
  await provider.search('近くのカフェ', MOCK_ORIGIN, 1000, signal);
  now += 3000; await provider.search('近くのカフェ', MOCK_ORIGIN, 1000, signal);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await provider.search('近くのカフェ', MOCK_ORIGIN, 1000, signal, { forceRefresh: true });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('tries only one segmented fallback, at least two seconds after the first request', async () => {
  vi.useFakeTimers();
  try {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ features: [] })))
      .mockImplementationOnce(async () => new Response(JSON.stringify({ features: [] })))
      .mockImplementationOnce(async () => new Response(JSON.stringify({ features: [feature(2, '駅前本町', 'neighbourhood')] })));
    const prepared = { text: '川崎区駅前本町', nearby: false, category: null, station: false, candidates: ['川崎区駅前本町', '川崎区 駅前本町'] };
    const provider = new PhotonSearchProvider(fetcher, Date.now, null, { prepare: async () => prepared });
    const pending = provider.search('かわさきくえきまえほんちょう', MOCK_ORIGIN, 1000, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1999); expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); const result = await pending;
    expect(fetcher).toHaveBeenCalledTimes(2); expect(result.places[0].name).toBe('駅前本町（地域）');
    expect(new URL(String(fetcher.mock.calls[1][0])).searchParams.get('q')).toBe('川崎区 駅前本町');
    expect(new URL(String(fetcher.mock.calls[1][0])).searchParams.has('lang')).toBe(false);
  } finally { vi.useRealTimers(); }
});

it('ranks an exact named facility ahead of nearer unrelated results and preserves provider relevance', () => {
  const data = { features: [feature(1, '川崎市役所第3庁舎', 'townhall'), feature(2, '川崎市役所', 'townhall', MOCK_ORIGIN.latitude + 0.01), feature(3, '川崎市役所通郵便局', 'post_office')] };
  expect(parsePlaces(data, MOCK_ORIGIN, false, '川崎市役所').map(p => p.id)).toEqual(['N:2', 'N:1', 'N:3']);
});
it('chooses the closer location when several places have the exact same requested name', () => {
  const data = { features: [feature(1, '同名のカフェ', 'cafe', MOCK_ORIGIN.latitude + 0.01), feature(2, '同名のカフェ', 'cafe')] };
  expect(parsePlaces(data, MOCK_ORIGIN, false, '同名のカフェ').map(p => p.id)).toEqual(['N:2', 'N:1']);
});

it('expires empty results after one minute and never persists them or restores old negative entries', async () => {
  let now = 1000, saved = '';
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ features: [] })));
  const storage = { getItem: () => saved, setItem: (_key: string, value: string) => { saved = value; } };
  const provider = new PhotonSearchProvider(fetcher, () => now, storage);
  await provider.search('カフェ', MOCK_ORIGIN, 1000, new AbortController().signal);
  expect(JSON.parse(saved)).toEqual([]);
  now += 60_001;
  await provider.search('カフェ', MOCK_ORIGIN, 1000, new AbortController().signal);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('cancels a pending fallback without issuing another request', async () => {
  vi.useFakeTimers();
  try {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ features: [] })));
    const prepared = { text: '川崎区駅前本町', nearby: false, category: null, station: false, candidates: ['川崎区駅前本町', '川崎区 駅前本町'] };
    const provider = new PhotonSearchProvider(fetcher, Date.now, null, { prepare: async () => prepared });
    const abort = new AbortController();
    const pending = expect(provider.search('住所', MOCK_ORIGIN, 1000, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(500); abort.abort(); await pending;
    await vi.advanceTimersByTimeAsync(3000); expect(fetcher).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
