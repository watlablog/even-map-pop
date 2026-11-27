import type { TileProviderConfig } from './config';
import { CONFIG } from './config';
import { abortError } from './async';
import { AppError } from './types';
import type { VisibleTile } from './geo';

export interface CachedTile { key: string; blob: Blob; expiresAt: number }
export interface TileStore {
  get(key: string): Promise<CachedTile | undefined>;
  put(tile: CachedTile): Promise<void>;
}

export class PersistentTileStore implements TileStore {
  private database: Promise<IDBDatabase> | null = null;
  private memory = new Map<string, CachedTile>();
  private failed = false;

  constructor(private readonly warn: (message: string) => void = () => undefined) {}

  private open(): Promise<IDBDatabase> {
    if (!this.database) {
      this.database = new Promise((resolve, reject) => {
        const request = indexedDB.open('mappop-tiles', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('tiles', { keyPath: 'key' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('地図キャッシュが他の画面で使用されています'));
      });
    }
    return this.database;
  }

  private fallback(): void {
    if (!this.failed) this.warn('永続キャッシュを利用できません。HTTPキャッシュと、この起動中のキャッシュを使用します。');
    this.failed = true;
  }

  async get(key: string): Promise<CachedTile | undefined> {
    if (this.memory.has(key)) return this.memory.get(key);
    if (this.failed) return undefined;
    try {
      const db = await this.open();
      return await new Promise<CachedTile | undefined>((resolve, reject) => {
        const request = db.transaction('tiles').objectStore('tiles').get(key);
        request.onsuccess = () => resolve(request.result as CachedTile | undefined);
        request.onerror = () => reject(request.error);
      });
    } catch { this.fallback(); return undefined; }
  }

  async put(tile: CachedTile): Promise<void> {
    this.memory.set(tile.key, tile);
    if (this.failed) return;
    try {
      const db = await this.open();
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction('tiles', 'readwrite');
        transaction.objectStore('tiles').put(tile);
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
      });
    } catch { this.fallback(); }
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

export class TileClient {
  constructor(
    private readonly provider: TileProviderConfig,
    private readonly store: TileStore,
    private readonly fetcher: typeof fetch = (...args) => globalThis.fetch(...args),
    private readonly now: () => number = Date.now,
  ) {}

  async get(tile: VisibleTile, signal: AbortSignal): Promise<Blob> {
    if (signal.aborted) throw abortError();
    const url = this.provider.urlTemplate.replace('{z}', String(tile.z))
      .replace('{x}', String(tile.x)).replace('{y}', String(tile.y));
    const key = `${this.provider.id}:${url}`;
    const cached = await this.store.get(key);
    if (signal.aborted) throw abortError();
    if (cached && cached.expiresAt > this.now()) return cached.blob;

    // Keep the browser's HTTP cache/revalidation and real Referer. Custom headers
    // (including a forged User-Agent) aren't needed for the web client.
    const timeout = new AbortController();
    const forwardAbort = () => timeout.abort();
    signal.addEventListener('abort', forwardAbort, { once: true });
    const timer = setTimeout(() => timeout.abort(), CONFIG.tileTimeoutMs);
    try {
      const response = await this.fetcher(url, {
        signal: timeout.signal, mode: 'cors', cache: 'default', credentials: 'omit',
        referrerPolicy: 'strict-origin-when-cross-origin',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      if (signal.aborted) throw abortError();
      if (!blob.type.startsWith('image/')) throw new Error('地図画像ではない応答です');
      const expiresAt = cacheExpiry(response.headers, this.now(), this.provider.fallbackTtlMs);
      if (expiresAt !== null) await this.store.put({ key, blob, expiresAt });
      return blob;
    } catch (error) {
      if (signal.aborted) throw abortError();
      throw new AppError('map', `地図を取得できません。通信・配信元の許可設定を確認してください（${error instanceof Error ? error.message : '不明なエラー'}）。`);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', forwardAbort);
    }
  }
}
