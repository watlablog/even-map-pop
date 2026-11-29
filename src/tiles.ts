import type { TileProviderConfig } from './config';
import { CONFIG } from './config';
import { abortable, abortError, isAbort, withTimeout } from './async';
import { MapFetchError } from './types';
import type { VisibleTile } from './geo';
import { diagnostics } from './diagnostics';
import { RoadTileDecoder } from './road-decoder';
import type { RoadDecoder } from './road-decoder';
import type { RoadTile } from './roads';
import { TileLru } from './tile-lru';

export interface CachedTile { key: string; blob: Blob; expiresAt: number }
export interface TileStore {
  get(key: string): Promise<CachedTile | undefined>;
  put(tile: CachedTile): Promise<void>;
  delete?(key: string): Promise<void>;
}
export class PersistentTileStore implements TileStore {
  private database: Promise<IDBDatabase> | null = null;
  private failed = false;
  private cleanedAt = -Infinity;
  constructor(private readonly warn: (message: string) => void = () => undefined) {}
  private open(): Promise<IDBDatabase> {
    if (!this.database) this.database = new Promise((resolve, reject) => {
      const request = indexedDB.open('mappop-tiles', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('tiles', { keyPath: 'key' });
      request.onsuccess = () => {
        if (this.failed) { request.result.close(); reject(new Error('キャッシュ停止')); return; }
        resolve(request.result); this.clean(request.result);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('地図キャッシュが他の画面で使用されています'));
    });
    return this.database;
  }
  private fallback(): void {
    if (!this.failed) this.warn('永続キャッシュを利用できません。HTTPキャッシュと、この起動中のキャッシュを使用します。');
    this.failed = true;
  }
  private async operation<T>(run: (db: IDBDatabase, track: (tx: IDBTransaction) => void) => Promise<T>): Promise<T | undefined> {
    if (this.failed) return;
    let transaction: IDBTransaction | null = null;
    try { return await withTimeout(this.open().then(db => run(db, tx => { transaction = tx; })), 2000, 'キャッシュ操作の待機上限'); }
    catch { try { (transaction as IDBTransaction | null)?.abort(); } catch { /* already completed */ } this.fallback(); return; }
  }
  private clean(db: IDBDatabase): void {
    const now = Date.now(); if (now - this.cleanedAt < 86400000) return; this.cleanedAt = now;
    let tx: IDBTransaction;
    try { tx = db.transaction('tiles', 'readwrite'); } catch { return; }
    const cleanup = new Promise<void>((resolve, reject) => {
      const cursor = tx.objectStore('tiles').openCursor();
      cursor.onsuccess = () => { const row = cursor.result; if (!row) return;
        if ((row.value as CachedTile).expiresAt <= now) row.delete(); row.continue(); };
      tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error);
    });
    void withTimeout(cleanup, 2000, 'キャッシュ整理の待機上限').catch(() => { try { tx.abort(); } catch { /* completed */ } });
  }
  async get(key: string): Promise<CachedTile | undefined> {
    const value = await this.operation((db, track) => new Promise<CachedTile | undefined>((resolve, reject) => {
      const tx = db.transaction('tiles'); track(tx);
      const request = tx.objectStore('tiles').get(key);
      request.onsuccess = () => resolve(request.result as CachedTile | undefined); request.onerror = () => reject(request.error);
      tx.onabort = () => reject(tx.error);
    }));
    return value;
  }
  async put(tile: CachedTile): Promise<void> {
    await this.operation((db, track) => new Promise<void>((resolve, reject) => {
      const tx = db.transaction('tiles', 'readwrite'); track(tx); tx.objectStore('tiles').put(tile);
      tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error);
    }));
  }
  async delete(key: string): Promise<void> {
    await this.operation((db, track) => new Promise<void>((resolve, reject) => {
      const tx = db.transaction('tiles', 'readwrite'); track(tx); tx.objectStore('tiles').delete(key);
      tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error);
    }));
  }
}

export function cacheExpiry(headers: Headers, now: number, fallbackTtlMs: number): number | null {
  const control = headers.get('cache-control') ?? '';
  if (/\bno-store\b/i.test(control)) return null;
  if (/\bno-cache\b/i.test(control)) return now;
  const maxAge = /(?:^|,)\s*max-age\s*=\s*"?(\d+)/i.exec(control);
  if (maxAge) {
    const date = Date.parse(headers.get('date') ?? '');
    const apparentAge = Number.isFinite(date) ? Math.max(0, now - date) : 0;
    const age = Math.max(apparentAge, (Number(headers.get('age')) || 0) * 1000);
    return now + Math.max(0, Number(maxAge[1]) * 1000 - age);
  }
  const expires = Date.parse(headers.get('expires') ?? '');
  return Number.isFinite(expires) ? Math.max(now, expires) : now + fallbackTtlMs;
}
interface Loaded { blob: Blob; roads: RoadTile; expiresAt: number }
interface Flight { abort: AbortController; users: number; settled: boolean; promise: Promise<Loaded> }
export class TileClient {
  private memory = new TileLru<CachedTile>(128, 32 * 1024 * 1024, tile => tile.blob.size);
  private decoded = new TileLru<{ roads: RoadTile; expiresAt: number }>(32, 16 * 1024 * 1024, value => value.roads.byteLength);
  private flights = new Map<string, Flight>();
  private storeFailed = false;
  private cooldown = 0;
  constructor(private readonly provider: TileProviderConfig, private readonly store: TileStore,
    private readonly fetcher: typeof fetch = (...args) => globalThis.fetch(...args), private readonly now: () => number = Date.now,
    private readonly decoder: RoadDecoder = new RoadTileDecoder().decode) {}
  private key(tile: VisibleTile): { key: string; url: string } {
    const url = this.provider.urlTemplate.replace('{z}', String(tile.z)).replace('{x}', String(tile.x)).replace('{y}', String(tile.y));
    return { key: `${this.provider.id}:${url}`, url };
  }
  async get(tile: VisibleTile, signal: AbortSignal): Promise<Blob> { return (await this.obtain(tile, signal)).blob; }
  peekRoads(tile: VisibleTile): RoadTile | null {
    const entry = this.decoded.get(this.key(tile).key);
    return entry && entry.expiresAt > this.now() ? entry.roads : null;
  }
  async roads(tile: VisibleTile, signal: AbortSignal): Promise<RoadTile> {
    const { key } = this.key(tile), decoded = this.decoded.get(key);
    if (signal.aborted) throw abortError();
    if (decoded && decoded.expiresAt > this.now()) { diagnostics.counts.tileCacheHits++; return decoded.roads; }
    return (await this.obtain(tile, signal)).roads;
  }
  private async obtain(tile: VisibleTile, signal: AbortSignal): Promise<Loaded> {
    if (signal.aborted) throw abortError();
    const { key, url } = this.key(tile);
    let flight = this.flights.get(key);
    if (!flight || flight.abort.signal.aborted) {
      const abort = new AbortController();
      const current: Flight = { abort, users: 0, settled: false, promise: Promise.resolve(null as unknown as Loaded) };
      current.promise = this.load(key, url, abort.signal).finally(() => {
        current.settled = true; if (this.flights.get(key) === current) this.flights.delete(key);
      });
      flight = current; this.flights.set(key, current);
    }
    flight.users++;
    try { return await abortable(flight.promise, signal); }
    finally {
      flight.users--; if (!flight.users && !flight.settled) flight.abort.abort();
      diagnostics.map.rawCacheBytes = this.memory.bytes; diagnostics.map.decodedCacheBytes = this.decoded.bytes;
    }
  }
  private async validate(key: string, tile: CachedTile, signal: AbortSignal): Promise<Loaded> {
    let roads: RoadTile;
    const started = performance.now();
    try {
      roads = await this.decoder(tile.blob, signal);
      if (signal.aborted) throw abortError();
      diagnostics.map.decodeMs = Math.round(performance.now() - started);
    }
    catch (error) {
      if (!isAbort(error)) { this.memory.delete(key); this.decoded.delete(key);
        if (this.store.delete) void withTimeout(this.store.delete(key), 2000, 'キャッシュ削除').catch(() => undefined); }
      if (isAbort(error) || error instanceof MapFetchError) throw error;
      throw new MapFetchError('道路データを読み込めません。再試行してください。');
    }
    const value = { blob: tile.blob, roads, expiresAt: tile.expiresAt };
    if (!signal.aborted && tile.expiresAt > this.now()) this.decoded.set(key, { roads, expiresAt: tile.expiresAt });
    diagnostics.map.decodedCacheBytes = this.decoded.bytes;
    return value;
  }
  private async load(key: string, url: string, signal: AbortSignal): Promise<Loaded> {
    let cached = this.memory.get(key);
    if (!cached && !this.storeFailed) {
      try { cached = await withTimeout(this.store.get(key), 2000, 'キャッシュ読込の待機上限', signal); }
      catch (error) { if (isAbort(error)) throw error; this.storeFailed = true; }
    }
    if (signal.aborted) throw abortError();
    if (cached && cached.expiresAt > this.now()) {
      this.memory.set(key, cached); diagnostics.counts.tileCacheHits++;
      return this.validate(key, cached, signal);
    }
    if (this.now() < this.cooldown) throw new MapFetchError('配信元の待機時間中です。時間を置いて再試行してください。', false, 429, this.cooldown);
    const timeout = new AbortController(), cancel = () => timeout.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => timeout.abort(), CONFIG.tileTimeoutMs);
    try {
      diagnostics.counts.tileRequests++;
      const response = await this.fetcher(url, { signal: timeout.signal, mode: 'cors', cache: 'default', credentials: 'omit', referrerPolicy: 'strict-origin-when-cross-origin' });
      if (!response.ok) {
        const retry = response.headers.get('retry-after'), delay = retry && /^\d+$/.test(retry) ? this.now() + Number(retry) * 1000 : Date.parse(retry ?? '');
        if (response.status === 429) this.cooldown = Math.max(this.cooldown, Number.isFinite(delay) ? Math.max(this.now(), delay) : this.now() + 60000);
        throw new MapFetchError(`地図を取得できません（HTTP ${response.status}）。時間を置くか、配信元の許可を確認してください。`, response.status >= 500, response.status, this.cooldown);
      }
      const chunks: Uint8Array<ArrayBuffer>[] = [], reader = response.body?.getReader();
      let bytes = 0;
      if (reader) try {
        while (true) {
          const { value, done } = await withTimeout(reader.read(), CONFIG.tileTimeoutMs, '道路データの受信がタイムアウトしました。', timeout.signal); if (done) break;
          bytes += value.byteLength;
          if (bytes > 8 * 1024 * 1024) { await reader.cancel(); throw new MapFetchError('道路データが大きすぎます。縮尺を変更してください。'); }
          chunks.push(value as Uint8Array<ArrayBuffer>);
        }
      } catch (error) { void reader.cancel().catch(() => undefined); throw error; }
      finally { reader?.releaseLock(); }
      const blob = new Blob(chunks, { type: response.headers.get('content-type') ?? '' }); diagnostics.counts.tileBytes += blob.size;
      if (signal.aborted) throw abortError();
      if (!['application/vnd.mapbox-vector-tile', 'application/x-protobuf', 'application/protobuf', 'application/octet-stream'].includes(blob.type.split(';')[0].trim())) throw new MapFetchError('道路データではない応答です。');
      const expiresAt = cacheExpiry(response.headers, this.now(), this.provider.fallbackTtlMs);
      const value = await this.validate(key, { key, blob, expiresAt: expiresAt ?? this.now() }, signal);
      if (expiresAt !== null) {
        const tile = { key, blob, expiresAt }; this.memory.set(key, tile);
        diagnostics.map.rawCacheBytes = this.memory.bytes;
        if (!this.storeFailed) void withTimeout(this.store.put(tile), 2000, 'キャッシュ保存の待機上限').catch(() => { this.storeFailed = true; });
      }
      return value;
    } catch (error) {
      if (signal.aborted) throw abortError();
      if (error instanceof MapFetchError) throw error;
      throw new MapFetchError('地図通信が完了しませんでした。最後の地図を保持します。', true);
    } finally { clearTimeout(timer); signal.removeEventListener('abort', cancel); }
  }
}
