import type { TileProviderConfig } from './config';
import { CONFIG } from './config';
import { abortable, abortError, isAbort, withTimeout } from './async';
import { MapFetchError } from './types';
import type { VisibleTile } from './geo';
import { diagnostics } from './diagnostics';

export interface CachedTile { key: string; blob: Blob; expiresAt: number }
export interface TileStore {
  get(key: string): Promise<CachedTile | undefined>;
  put(tile: CachedTile): Promise<void>;
  delete?(key: string): Promise<void>;
}
function remember<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key); map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value!);
}
export class PersistentTileStore implements TileStore {
  private database: Promise<IDBDatabase> | null = null;
  private memory = new Map<string, CachedTile>();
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
    const memory = this.memory.get(key);
    if (memory) { remember(this.memory, key, memory, 128); return memory; }
    const value = await this.operation((db, track) => new Promise<CachedTile | undefined>((resolve, reject) => {
      const tx = db.transaction('tiles'); track(tx);
      const request = tx.objectStore('tiles').get(key);
      request.onsuccess = () => resolve(request.result as CachedTile | undefined); request.onerror = () => reject(request.error);
      tx.onabort = () => reject(tx.error);
    }));
    if (value) remember(this.memory, key, value, 128); return value;
  }
  async put(tile: CachedTile): Promise<void> {
    remember(this.memory, tile.key, tile, 128);
    await this.operation((db, track) => new Promise<void>((resolve, reject) => {
      const tx = db.transaction('tiles', 'readwrite'); track(tx); tx.objectStore('tiles').put(tile);
      tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error);
    }));
  }
  async delete(key: string): Promise<void> {
    this.memory.delete(key);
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
export async function decodeTile(blob: Blob, signal: AbortSignal): Promise<HTMLImageElement> {
  if (signal.aborted) throw abortError();
  const url = URL.createObjectURL(blob), local = new AbortController();
  const cancel = () => local.abort(); signal.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, 10000);
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      const clear = () => { local.signal.removeEventListener('abort', abort); image.onload = null; image.onerror = null; };
      const abort = () => { clear(); image.src = ''; reject(signal.aborted ? abortError() : new MapFetchError('地図画像の読み込みがタイムアウトしました。')); };
      local.signal.addEventListener('abort', abort, { once: true });
      image.onload = () => { clear(); resolve(image); };
      image.onerror = () => { clear(); reject(new MapFetchError('地図画像を読み込めません。再試行してください。')); };
      image.src = url;
    });
  } finally { clearTimeout(timer); signal.removeEventListener('abort', cancel); URL.revokeObjectURL(url); }
}

interface Loaded { blob: Blob; image?: HTMLImageElement; expiresAt: number | null }
interface Flight { abort: AbortController; users: number; settled: boolean; promise: Promise<Loaded> }
export class TileClient {
  private memory = new Map<string, CachedTile>();
  private decoded = new Map<string, Loaded>();
  private flights = new Map<string, Flight>();
  private storeFailed = false;
  private cooldown = 0;
  constructor(private readonly provider: TileProviderConfig, private readonly store: TileStore,
    private readonly fetcher: typeof fetch = (...args) => globalThis.fetch(...args), private readonly now: () => number = Date.now,
    private readonly decoder = typeof Image === 'undefined' ? null : decodeTile) {}
  private key(tile: VisibleTile): { key: string; url: string } {
    const url = this.provider.urlTemplate.replace('{z}', String(tile.z)).replace('{x}', String(tile.x)).replace('{y}', String(tile.y));
    return { key: `${this.provider.id}:${url}`, url };
  }
  async get(tile: VisibleTile, signal: AbortSignal): Promise<Blob> { return (await this.obtain(tile, signal)).blob; }
  async image(tile: VisibleTile, signal: AbortSignal): Promise<HTMLImageElement> {
    const value = await this.obtain(tile, signal);
    if (!value.image) throw new MapFetchError('画像のデコードを利用できません。');
    return value.image;
  }
  private async obtain(tile: VisibleTile, signal: AbortSignal): Promise<Loaded> {
    if (signal.aborted) throw abortError();
    const { key, url } = this.key(tile), decoded = this.decoded.get(key);
    if (decoded && decoded.expiresAt! > this.now()) { remember(this.decoded, key, decoded, 32); diagnostics.counts.tileCacheHits++; return decoded; }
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
    finally { flight.users--; if (!flight.users && !flight.settled) flight.abort.abort(); }
  }
  private async validate(key: string, tile: CachedTile, signal: AbortSignal): Promise<Loaded> {
    let image: HTMLImageElement | undefined;
    try { image = this.decoder ? await this.decoder(tile.blob, signal) : undefined; }
    catch (error) {
      if (!isAbort(error)) { this.memory.delete(key); this.decoded.delete(key);
        if (this.store.delete) void withTimeout(this.store.delete(key), 2000, 'キャッシュ削除').catch(() => undefined); }
      throw error;
    }
    const value = { blob: tile.blob, image, expiresAt: tile.expiresAt };
    if (image && tile.expiresAt > this.now()) remember(this.decoded, key, value, 32);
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
      remember(this.memory, key, cached, 128); diagnostics.counts.tileCacheHits++;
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
      const blob = await response.blob(); diagnostics.counts.tileBytes += blob.size;
      if (signal.aborted) throw abortError();
      if (!blob.type.startsWith('image/')) throw new MapFetchError('地図画像ではない応答です。');
      const expiresAt = cacheExpiry(response.headers, this.now(), this.provider.fallbackTtlMs);
      const value = await this.validate(key, { key, blob, expiresAt: expiresAt ?? this.now() }, signal);
      if (expiresAt !== null) {
        const tile = { key, blob, expiresAt }; remember(this.memory, key, tile, 128);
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
