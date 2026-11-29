import { abortError } from './async';
import { initialSpeechLoad, speechTotals } from './speech-progress';
import type { SpeechLoadUpdate, SpeechProgress } from './speech-progress';
export type { SpeechProgress } from './speech-progress';

export type SpeechModel = 'small' | 'base' | 'tiny';
export const isSpeechModel = (value: unknown): value is SpeechModel => value === 'small' || value === 'base' || value === 'tiny';
export const SPEECH_MODEL_BYTES = { small: '約250MB', base: '約100MB', tiny: '約40MB' } as const;
export interface SpeechRecognizer {
  prepare(signal: AbortSignal, progress: (value: SpeechProgress) => void): Promise<void>;
  transcribe(audio: Float32Array, signal: AbortSignal): Promise<string>;
  dispose(): void;
}

interface Reply { id: number; type: 'ready' | 'result' | 'progress' | 'error'; text?: string; progress?: SpeechLoadUpdate }
interface Pending { resolve: (text: string) => void; reject: (error: Error) => void; cleanup: () => void }

export class WorkerSpeechRecognizer implements SpeechRecognizer {
  private worker: Worker | null = null;
  private ready = false;
  private sequence = 0;
  private pending = new Map<number, Pending>();
  private loading: Promise<string> | null = null;
  private observers = new Set<(value: SpeechProgress) => void>();
  private update = initialSpeechLoad();
  private startedAt = 0;
  private finishedAt: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private rateSamples: { time: number; bytes: number }[] = [];
  private error: string | null = null;
  constructor(readonly model: SpeechModel = 'base', private readonly factory = () => new Worker(new URL('./speech.worker.ts', import.meta.url), { type: 'module' })) {}

  observeProgress(observer: (value: SpeechProgress) => void): () => void {
    this.observers.add(observer); return () => this.observers.delete(observer);
  }
  private snapshot(): SpeechProgress {
    const now = this.finishedAt ?? Date.now(), idleMs = Math.max(0, now - this.update.lastProgressAt);
    const last = this.rateSamples.at(-1);
    if (!last || last.time !== now) this.rateSamples.push({ time: now, bytes: this.update.networkBytes });
    while (this.rateSamples.length > 2 && this.rateSamples[1].time < now - 3000) this.rateSamples.shift();
    const first = this.rateSamples[0], duration = now - first.time;
    return { ...this.update, ...speechTotals(this.update.files), elapsedMs: Math.max(0, now - this.startedAt), idleMs,
      bytesPerSecond: duration > 0 ? Math.max(0, this.update.networkBytes - first.bytes) / duration * 1000 : 0,
      warning: idleMs >= 30_000 && !['ready', 'error', 'cancelled'].includes(this.update.phase) ? `${Math.floor(idleMs / 1000)}秒間進捗なし。応答や処理の完了を待っています。` : null,
      error: this.error };
  }
  private publish(): void { const value = this.snapshot(); for (const observer of this.observers) observer(value); }
  private beginProgress(): void {
    this.startedAt = Date.now(); this.finishedAt = null; this.update = initialSpeechLoad(this.startedAt); this.error = null;
    this.rateSamples = [{ time: this.startedAt, bytes: 0 }]; this.publish();
    this.timer = setInterval(() => {
      const now = Date.now();
      const waiting = this.update.requests.find(request => request.state === 'waiting' && now - request.updatedAt >= 60_000);
      const stalled = this.update.requests.find(request => request.state === 'reading' && now - request.updatedAt >= 90_000);
      const activeRequest = this.update.requests.some(request => request.state === 'waiting' || request.state === 'reading');
      const idleMs = now - this.update.lastProgressAt;
      // Completed probes must not disable the watchdog for the next cache or
      // metadata operation. Initialization retains its separate total deadline.
      const silentWorker = !activeRequest && ['connecting', 'cached'].includes(this.update.phase) && idleMs >= 60_000;
      const silentTransfer = !activeRequest && this.update.phase === 'downloading' && idleMs >= 90_000;
      if (waiting || silentWorker || stalled || silentTransfer) {
        this.disposeWithError(new Error(stalled || silentTransfer ? '90秒間データを受信できませんでした。詳細を確認して再試行してください。' : '60秒間応答がありません。詳細を確認して再試行してください。'));
        return;
      }
      this.publish();
    }, 500);
  }
  private finishProgress(phase: 'ready' | 'error' | 'cancelled', error: string | null = null): void {
    if (this.timer) clearInterval(this.timer); this.timer = null;
    this.finishedAt = Date.now();
    this.update = { ...this.update, phase }; this.error = error; this.publish();
  }
  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.factory();
    worker.onmessage = (event: MessageEvent<Reply>) => {
      if (this.worker !== worker) return;
      const reply = event.data, task = this.pending.get(reply.id);
      if (!task) return;
      if (reply.type === 'progress') { if (reply.progress) this.update = reply.progress; return; }
      if (reply.type === 'error') { this.disposeWithError(new Error(reply.text ?? '音声認識に失敗しました。')); return; }
      this.pending.delete(reply.id); task.cleanup();
      if (reply.type === 'ready') { this.ready = true; this.finishProgress('ready'); }
      task.resolve(reply.text ?? '');
    };
    worker.onerror = () => { if (this.worker === worker) this.disposeWithError(new Error('音声認識を開始できません。詳細の状態とモデルを確認して再試行してください。')); };
    this.worker = worker;
    return worker;
  }

  private request(type: 'load' | 'transcribe', signal: AbortSignal, audio?: Float32Array): Promise<string> {
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const cancel = () => this.disposeWithError(abortError());
      const timeout = setTimeout(() => this.disposeWithError(new Error(type === 'load' ? 'モデルの準備が10分で完了しませんでした。詳細を確認して再試行してください。' : '認識に時間がかかっています。軽量モデルを試してください。')), type === 'load' ? 600_000 : 60_000);
      signal.addEventListener('abort', cancel, { once: true });
      this.pending.set(id, { resolve, reject, cleanup: () => { clearTimeout(timeout); signal.removeEventListener('abort', cancel); } });
      try { this.ensureWorker().postMessage({ id, type, model: this.model, audio }, audio ? [audio.buffer] : []); }
      catch { this.disposeWithError(new Error('音声認識のWorkerを開始できません。再試行してください。')); }
    });
  }
  async prepare(signal: AbortSignal, progress: (value: SpeechProgress) => void): Promise<void> {
    if (signal.aborted) throw abortError();
    if (this.ready) { progress(this.snapshot()); return; }
    this.observers.add(progress);
    const cancel = () => this.disposeWithError(abortError());
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (!this.loading) { this.beginProgress(); this.loading = this.request('load', signal); }
      else progress(this.snapshot());
      const loading = this.loading;
      try { await loading; }
      finally { if (this.loading === loading) this.loading = null; }
    } finally { this.observers.delete(progress); signal.removeEventListener('abort', cancel); }
  }
  async transcribe(audio: Float32Array, signal: AbortSignal): Promise<string> {
    if (!this.ready) throw new Error('先に音声モデルを準備してください。');
    return this.request('transcribe', signal, audio);
  }
  private disposeWithError(error: Error): void {
    const preparing = this.timer !== null;
    this.worker?.terminate(); this.worker = null; this.ready = false; this.loading = null;
    if (preparing) this.finishProgress(error.name === 'AbortError' ? 'cancelled' : 'error', error.name === 'AbortError' ? null : error.message);
    for (const task of this.pending.values()) { task.cleanup(); task.reject(error); }
    this.pending.clear();
  }
  dispose(): void { this.disposeWithError(abortError()); }
}
