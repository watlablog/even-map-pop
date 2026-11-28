import { abortError } from './async';
import { MapFetchError } from './types';
import type { RoadTile } from './roads';

export type RoadDecoder = (blob: Blob, signal: AbortSignal) => Promise<RoadTile>;
interface Pending { resolve: (tile: RoadTile) => void; reject: (error: Error) => void; cleanup: () => void }
/** One map worker, independent of speech. Stop it when no consumers remain. */
export class RoadTileDecoder {
  private worker: Worker | null = null;
  private sequence = 0;
  private pending = new Map<number, Pending>();
  constructor(private readonly factory = () => new Worker(new URL('./roads.worker.ts', import.meta.url), { type: 'module', name: 'mappop-roads' })) {}
  private stop(error: Error): void {
    this.worker?.terminate(); this.worker = null;
    for (const task of this.pending.values()) { task.cleanup(); task.reject(error); }
    this.pending.clear();
  }
  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.factory();
    worker.onmessage = ({ data }: MessageEvent<{ id: number; tile?: RoadTile; error?: string }>) => {
      if (this.worker !== worker) return;
      const task = this.pending.get(data.id); if (!task) return;
      this.pending.delete(data.id); task.cleanup();
      if (data.tile) task.resolve(data.tile); else task.reject(new MapFetchError(data.error ?? '道路データを読み込めません。'));
    };
    worker.onerror = () => { if (this.worker === worker) this.stop(new MapFetchError('道路データの解析を開始できません。再試行してください。')); };
    this.worker = worker; return worker;
  }
  readonly decode: RoadDecoder = async (blob, signal) => {
    if (signal.aborted) throw abortError();
    const buffer = await blob.arrayBuffer();
    if (signal.aborted) throw abortError();
    return new Promise<RoadTile>((resolve, reject) => {
      const id = ++this.sequence;
      const cancel = () => {
        const task = this.pending.get(id); if (!task) return;
        this.pending.delete(id); task.cleanup(); reject(abortError());
        if (!this.pending.size) { this.worker?.terminate(); this.worker = null; }
      };
      const timer = setTimeout(() => this.stop(new MapFetchError('道路データの解析がタイムアウトしました。', true)), 10_000);
      signal.addEventListener('abort', cancel, { once: true });
      this.pending.set(id, { resolve, reject, cleanup: () => { clearTimeout(timer); signal.removeEventListener('abort', cancel); } });
      try { this.ensureWorker().postMessage({ id, buffer }, [buffer]); }
      catch { this.stop(new MapFetchError('道路データの解析を開始できません。再試行してください。')); }
    });
  };
  dispose(): void { this.stop(abortError()); }
}
