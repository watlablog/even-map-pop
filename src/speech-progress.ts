export type SpeechLoadPhase = 'connecting' | 'downloading' | 'cached' | 'initializing' | 'ready' | 'error' | 'cancelled';
export interface SpeechFileProgress { file: string; loaded: number; total: number | null; done: boolean; source: 'network' | 'cache' }
export interface SpeechRequestProgress {
  id: number; host: string; file: string; probe: boolean; status: number | null;
  state: 'waiting' | 'reading' | 'done' | 'failed'; updatedAt: number;
}
export interface SpeechLoadUpdate {
  phase: SpeechLoadPhase; files: SpeechFileProgress[]; requests: SpeechRequestProgress[];
  networkBytes: number; lastProgressAt: number; cacheWarning: boolean;
}
export interface SpeechProgress extends SpeechLoadUpdate {
  elapsedMs: number; idleMs: number; bytesPerSecond: number; loadedBytes: number;
  totalBytes: number | null; percent: number | null; warning: string | null; error: string | null;
}

// This is the required file set for the pinned multilingual Whisper q8 models.
// Optional files are allowed, but an incomplete size list never yields a %.
export const REQUIRED_SPEECH_FILES = ['config.json', 'generation_config.json', 'tokenizer.json',
  'tokenizer_config.json', 'preprocessor_config.json', 'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx'];

export function initialSpeechLoad(now = Date.now()): SpeechLoadUpdate {
  return { phase: 'connecting', files: [], requests: [], networkBytes: 0, lastProgressAt: now, cacheWarning: false };
}

export function speechTotals(files: SpeechFileProgress[]): { loadedBytes: number; totalBytes: number | null; percent: number | null } {
  const loadedBytes = files.reduce((total, file) => total + file.loaded, 0);
  const known = REQUIRED_SPEECH_FILES.every(name => files.some(file => file.file === name && file.total !== null && file.total > 0))
    && files.every(file => file.total !== null && file.total > 0);
  const totalBytes = known ? files.reduce((total, file) => total + file.total!, 0) : null;
  return { loadedBytes, totalBytes, percent: totalBytes ? Math.min(100, Math.floor(loadedBytes / totalBytes * 100)) : null };
}

export function speechPhaseLabel(phase: SpeechLoadPhase): string {
  return { connecting: '接続・ファイルを確認中', downloading: 'モデルをダウンロード中', cached: '保存済みモデルを読み込み中',
    initializing: '取得完了・音声認識を初期化中', ready: '準備済み · 次はG2を操作してください', error: 'モデルを準備できません', cancelled: '準備を取り消しました' }[phase];
}
export function speechBytes(bytes: number): string { return `${(bytes / 1_000_000).toFixed(1)} MB`; }
export function compactSpeechProgress(progress: SpeechProgress): string {
  const phase = { connecting: '接続を確認中', downloading: 'モデルを取得中', cached: '保存済みを読込中',
    initializing: '音声認識を初期化中', ready: '準備済み', error: '準備エラー', cancelled: '準備を取消しました' }[progress.phase];
  const detail = progress.warning ? `${Math.floor(progress.idleMs / 1000)}秒間進捗なし`
    : progress.phase === 'downloading' ? `${speechBytes(progress.loadedBytes)}${progress.percent === null ? '' : ` · ${progress.percent}%`}`
    : progress.phase === 'cached' ? speechBytes(progress.loadedBytes) : `${Math.floor(progress.elapsedMs / 1000)}秒経過`;
  return `${phase}\n${detail}`;
}

/** Pure worker-side bookkeeping; request URLs are reduced before publication. */
export class SpeechLoadTracker {
  private value: SpeechLoadUpdate;
  private nextRequest = 0;
  private networkFiles = new Set<string>();
  constructor(private readonly notify: (update: SpeechLoadUpdate) => void, private readonly now = Date.now) { this.value = initialSpeechLoad(now()); }
  snapshot(): SpeechLoadUpdate {
    return { ...this.value, files: this.value.files.map(file => ({ ...file })), requests: this.value.requests.map(request => ({ ...request })) };
  }
  private publish(activity = false): void {
    if (activity) this.value.lastProgressAt = this.now();
    const active = this.value.requests.some(request => request.state === 'reading' && !request.probe);
    if (this.value.phase !== 'ready') {
      const weightsDone = REQUIRED_SPEECH_FILES.filter(file => file.endsWith('.onnx'))
        .every(name => this.value.files.some(file => file.file === name && file.done));
      this.value.phase = active || this.value.files.some(file => !file.done && file.source === 'network') ? 'downloading'
        : this.value.requests.some(request => request.state === 'waiting') ? 'connecting'
        : weightsDone ? 'initializing'
        : this.value.files.some(file => file.source === 'cache' && file.loaded > 0) ? 'cached' : 'connecting';
    }
    this.notify(this.snapshot());
  }
  cacheUnavailable(): void { this.value.cacheWarning = true; this.publish(); }
  request(url: string, probe: boolean): number {
    const parsed = new URL(url), parts = parsed.pathname.split('/resolve/');
    const file = (parts[1]?.split('/').slice(1).join('/') || parsed.pathname.split('/').pop() || 'モデルファイル').slice(0, 160);
    const id = ++this.nextRequest;
    this.value.requests = this.value.requests.filter(request => request.state === 'waiting' || request.state === 'reading'
      || request.id > id - 16);
    this.value.requests.push({ id, file, host: parsed.host, probe, status: null, state: 'waiting', updatedAt: this.now() });
    this.publish(); return id;
  }
  headers(id: number, response: Response): void {
    const request = this.value.requests.find(request => request.id === id)!;
    request.status = response.status;
    if (response.url) request.host = new URL(response.url).host;
    request.state = response.ok && !request.probe && response.body ? 'reading' : 'done'; request.updatedAt = this.now();
    if (request.state === 'reading') this.networkFiles.add(request.file);
    this.publish(true);
  }
  bytes(id: number, length: number): void {
    if (length <= 0) return;
    const request = this.value.requests.find(request => request.id === id)!;
    request.updatedAt = this.now(); this.value.networkBytes += length; this.publish(length > 0);
  }
  end(id: number, failed = false): void {
    const request = this.value.requests.find(request => request.id === id)!;
    request.state = failed ? 'failed' : 'done'; request.updatedAt = this.now(); this.publish(true);
  }
  file(info: { status: string; file?: string; loaded?: number; total?: number; files?: Record<string, { loaded: number; total: number }> }): void {
    const before = this.value.files.reduce((total, file) => total + file.loaded, 0);
    const completed = this.value.files.filter(file => file.done).length;
    if (info.status === 'progress_total' && info.files) {
      for (const [file, value] of Object.entries(info.files)) this.updateFile(file, value.loaded, value.total, false);
    } else if (info.file && ['progress', 'done'].includes(info.status)) this.updateFile(info.file, info.loaded, info.total, info.status === 'done');
    this.publish(this.value.files.reduce((total, file) => total + file.loaded, 0) > before
      || this.value.files.filter(file => file.done).length > completed);
  }
  private updateFile(name: string, loaded?: number, total?: number, done = false): void {
    let file = this.value.files.find(file => file.file === name);
    if (!file) { file = { file: name, loaded: 0, total: null, done: false, source: 'cache' }; this.value.files.push(file); }
    if (this.networkFiles.has(name)) file.source = 'network';
    if (Number.isFinite(total) && total! > 0) file.total = total!;
    if (Number.isFinite(loaded) && loaded! >= 0) file.loaded = Math.max(file.loaded, loaded!);
    file.done ||= done;
    if (file.done && file.total === null && file.loaded > 0) file.total = file.loaded;
  }
  ready(): void { this.value.phase = 'ready'; this.publish(true); }
}
