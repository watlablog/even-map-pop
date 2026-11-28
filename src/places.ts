import { abortError } from './async';
import { distanceMeters, validFix } from './geo';
import type { Destination, Fix } from './types';
import { diagnostics } from './diagnostics';

export interface PlaceResults { places: Destination[]; cached: boolean; canExpand: boolean }
export interface PlaceSearchProvider {
  search(text: string, origin: Fix, radius: number, signal: AbortSignal, options?: { forceRefresh?: boolean }): Promise<PlaceResults>;
}

const CATEGORIES: Record<string, string> = {
  'カフェ': 'amenity:cafe', '喫茶店': 'amenity:cafe', 'コーヒー': 'amenity:cafe',
  'コンビニ': 'shop:convenience', 'コンビニエンスストア': 'shop:convenience',
  '駅': 'railway:station', 'トイレ': 'amenity:toilets', 'お手洗い': 'amenity:toilets',
  '薬局': 'amenity:pharmacy', '飲食店': 'amenity:restaurant', 'レストラン': 'amenity:restaurant',
};
const CACHE_KEY = 'mappop.place-cache.v1';
const TTL = 24 * 60 * 60 * 1000;

export function parseQuery(raw: string) {
  if (/営業中|評価が高い|人気順/.test(raw)) throw new Error('営業時間・評価での絞り込みは未対応です。店名か種類を話してください。');
  const nearby = /近く|近所|周辺/.test(raw);
  let text = raw.normalize('NFKC').trim().replace(/[。.!?！？]+$/u, '').trim()
    .replace(/^(?:近くの|近所の|周辺の)/u, '').replace(/(?:を探してください|を探して|を検索して|に行きたい|を探す|を検索)$/u, '').trim();
  if (text === 'スタバ') text = 'スターバックス';
  if (text === 'セブン') text = 'セブンイレブン';
  if (!text || text.length > 80) throw new Error('短い店名・駅名・種類を話してください。');
  return { text, nearby, category: CATEGORIES[text] ?? null, station: text.endsWith('駅') };
}

export function validDestination(value: unknown): value is Destination {
  if (!value || typeof value !== 'object') return false;
  const place = value as Destination;
  return place.source === 'photon' && typeof place.id === 'string' && place.id.length > 0 && place.id.length <= 120
    && typeof place.name === 'string' && place.name.length > 0 && place.name.length <= 120
    && typeof place.detail === 'string' && place.detail.length <= 200 && validFix(place);
}

export function parsePlaces(payload: unknown, origin: Fix, station: boolean): Destination[] {
  const features = (payload as { features?: unknown[] } | null)?.features;
  if (!Array.isArray(features)) throw new Error('検索サービスの応答を読み取れません。');
  const places: Destination[] = [];
  for (const value of features) {
    const feature = value as { properties?: Record<string, unknown>; geometry?: { type?: string; coordinates?: number[] } } | null;
    const props = feature?.properties, coordinates = feature?.geometry?.coordinates;
    if (!props || feature?.geometry?.type !== 'Point' || !Array.isArray(coordinates)) continue;
    if (props.countrycode && String(props.countrycode).toUpperCase() !== 'JP') continue;
    if (props.osm_key === 'highway' || (station && props.osm_value !== 'station')) continue;
    const id = props.osm_id;
    if ((typeof id !== 'number' && typeof id !== 'string') || !/^\d+$/.test(String(id))) continue;
    let name = typeof props.name === 'string' ? props.name.replace(/\s+/g, ' ').trim() : '';
    if (!name) continue;
    if (props.osm_value === 'station' && !name.endsWith('駅')) name += '駅';
    const detail = [...new Set([props.city, props.district, props.street, props.housenumber].filter(v => typeof v === 'string' && v))].join(' ').replace(/\s+/g, ' ');
    const place: Destination = { id: `${String(props.osm_type ?? 'OSM')}:${id}`, name: name.slice(0, 120), detail: detail.slice(0, 200),
      longitude: coordinates[0], latitude: coordinates[1], source: 'photon' };
    if (!validDestination(place) || places.some(p => p.id === place.id)) continue;
    places.push(place);
  }
  places.sort((a, b) => distanceMeters(origin, a) - distanceMeters(origin, b));
  return places.filter((place, index) => !station || !places.slice(0, index).some(p => p.name === place.name && distanceMeters(p, place) < 150)).slice(0, 5);
}

interface Cached { key: string; expires: number; places: Destination[] }
function cacheFingerprint(value: string): string {
  // Cache lookups never persist the spoken query in clear text. This is a cache
  // identifier, not a password hash or an anonymity guarantee.
  let a = 2166136261, b = 0x9e3779b9;
  for (const character of value) {
    const code = character.codePointAt(0)!;
    a = Math.imul(a ^ code, 16777619); b = Math.imul(b ^ code, 2246822519);
  }
  return `${a >>> 0}:${b >>> 0}`;
}
export class PhotonSearchProvider implements PlaceSearchProvider {
  private busy = false;
  private nextAt = 0;
  private cache: Cached[] = [];
  constructor(private readonly fetcher: typeof fetch = (input, init) => fetch(input, init), private readonly now = Date.now,
    private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null = typeof localStorage === 'undefined' ? null : localStorage) {
    try {
      const saved: unknown = JSON.parse(storage?.getItem(CACHE_KEY) ?? '[]');
      if (Array.isArray(saved)) this.cache = saved.filter((x): x is Cached => x && typeof x.key === 'string'
        && Number.isFinite(x.expires) && x.expires > now() && Array.isArray(x.places) && x.places.every(validDestination)).slice(-20);
      storage?.setItem(CACHE_KEY, JSON.stringify(this.cache));
    } catch { /* Private browsing can disable storage; the in-memory cache still works. */ }
  }

  async search(raw: string, origin: Fix, radius: number, signal: AbortSignal, options: { forceRefresh?: boolean } = {}): Promise<PlaceResults> {
    if (signal.aborted) throw abortError();
    if (!validFix(origin) || ![1000, 5000, 10000].includes(radius)) throw new Error('検索位置・範囲が無効です。');
    const query = parseQuery(raw);
    const canExpand = !!query.category || query.nearby;
    const key = cacheFingerprint(`${query.text}|${query.nearby}|${origin.latitude.toFixed(3)}|${origin.longitude.toFixed(3)}|${radius}`);
    const cached = this.cache.find(entry => entry.key === key && entry.expires > this.now());
    if (cached && !options.forceRefresh) { diagnostics.counts.placeCacheHits++; return { places: cached.places.map(p => ({ ...p })).filter(p => !canExpand || distanceMeters(origin, p) <= radius).sort((a, b) => distanceMeters(origin, a) - distanceMeters(origin, b)), cached: true, canExpand }; }
    if (this.busy) throw new Error('検索中です。完了してから再試行してください。');
    if (this.now() < this.nextAt) throw new Error('少し待ってから、もう一度検索してください。');
    this.busy = true;
    this.nextAt = this.now() + 2000;
    const abort = new AbortController();
    const cancel = () => abort.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(() => abort.abort(), 15_000);
    try {
      const params = new URLSearchParams({ lat: String(origin.latitude), lon: String(origin.longitude), limit: '10' });
      let path = '/api/';
      if (query.category) {
        path = '/reverse'; params.set('osm_tag', query.category); params.set('radius', String(radius / 1000));
      } else {
        params.set('q', query.text); params.set('countrycode', 'JP');
        params.set('zoom', '14'); params.set('location_bias_scale', '0.1');
        if (query.station) params.set('include', 'osm.railway.station');
        else params.set('exclude', 'osm.highway');
        if (query.nearby) {
          const lat = radius / 111195, lon = lat / Math.max(0.01, Math.cos(origin.latitude * Math.PI / 180));
          params.set('bbox', `${origin.longitude - lon},${origin.latitude - lat},${origin.longitude + lon},${origin.latitude + lat}`);
        }
      }
      diagnostics.counts.placeRequests++;
      const response = await this.fetcher(`https://photon.komoot.io${path}?${params}`, { signal: abort.signal });
      if (!response.ok) throw new Error(response.status === 429 ? '検索サービスが混雑しています。時間を置いて再試行してください。' : '検索に接続できません。もう一度検索できます。');
      const places = parsePlaces(await response.json(), origin, query.station || query.category === 'railway:station')
        .filter(p => !canExpand || distanceMeters(origin, p) <= radius);
      if (signal.aborted) throw abortError();
      this.cache = this.cache.filter(entry => entry.key !== key && entry.expires > this.now());
      this.cache.push({ key, expires: this.now() + TTL, places }); this.cache = this.cache.slice(-20);
      try { this.storage?.setItem(CACHE_KEY, JSON.stringify(this.cache)); } catch { /* memory-only cache */ }
      return { places, cached: false, canExpand };
    } catch (error) {
      if (signal.aborted) throw abortError();
      if (abort.signal.aborted) throw new Error('検索がタイムアウトしました。もう一度検索できます。');
      if (error instanceof TypeError) throw new Error('検索に接続できません。通信を確認して、もう一度検索してください。');
      throw error;
    } finally { clearTimeout(timeout); signal.removeEventListener('abort', cancel); this.busy = false; }
  }
}
