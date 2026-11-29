import { isAbort, withTimeout } from './async';
import { hasSpeech, prepareSpeechAudio } from './audio';
import type { AudioCapture } from './audio';
import type { SpeechRecognizer } from './speech';
import { compactSpeechProgress } from './speech-progress';
import { parseQuery } from './places';
import type { PlaceSearchProvider } from './places';
import type { PreparedQuery } from './search-query';
import { distanceLabel, distanceMeters } from './geo';
import type { Destination, Fix, Gesture, SearchPanel, SearchState } from './types';

interface Dependencies {
  audio: AudioCapture;
  recognizer: SpeechRecognizer;
  provider: PlaceSearchProvider;
  origin: (signal: AbortSignal) => Promise<Fix>;
  change: (state: SearchState) => void;
  select: (place: Destination) => Promise<void>;
  close: () => Promise<void>;
  now?: () => number;
}

export function searchActions(state: SearchState): string[] {
  if (state.stage === 'results') return [...state.places.map(p => p.id), ...(state.canExpand && state.radius < 10000 ? ['expand'] : []), 'record', 'back'];
  if (state.stage === 'error') return [...(state.query ? ['retry'] : []), ...(state.canExpand && state.radius < 10000 ? ['expand'] : []), 'record', 'back'];
  return [];
}

export function searchPanel(state: SearchState, fix: Fix | null): SearchPanel {
  if (state.displayFailed) return { title: '音声検索を停止しました', rows: [state.message], footer: '2回タップで戻って再試行' };
  if (state.stage === 'results' || state.stage === 'error') {
    const actions = searchActions(state);
    const visible = state.stage === 'error' ? 2 : 3;
    const start = Math.max(0, Math.min(actions.length - visible, state.selected - 1));
    const rows = actions.slice(start, start + visible).map((action, offset) => {
      const place = state.places.find(p => p.id === action);
      const label = place ? `${place.name.slice(0, 21)}\n${fix ? distanceLabel(distanceMeters(state.origin ?? fix, place)) : ''} ${place.detail.slice(0, 19)}`
        : action === 'expand' ? `半径${state.radius === 1000 ? 5 : 10}kmに広げる` : action === 'retry' ? 'もう一度検索' : action === 'record' ? '話し直す' : '戻る';
      return `${start + offset === state.selected ? '> ' : '  '}${label}`;
    });
    if (state.stage === 'error') rows.unshift(`${state.message.slice(0, 24)}\n${state.message.slice(24, 48)}`);
    return { title: state.stage === 'error' ? (state.query ? `「${state.query.slice(0, 18)}」検索エラー` : '音声検索エラー') : `「${state.query.slice(0, 18)}」${state.cached ? ' · 保存済み' : ''}`,
      rows, footer: `${state.selected + 1}/${actions.length} · 上下/タップ · 検索時の直線距離` };
  }
  return { title: { preparing: '音声検索を準備中', recording: '話してください', transcribing: '音声を認識中', searching: '場所を検索中' }[state.stage],
    rows: [state.stage === 'recording' ? `録音 ${state.seconds}秒 / 10秒\n${'●'.repeat(Math.max(1, Math.ceil(state.level * 5)))}` : state.message,
      state.query ? `「${state.query.slice(0, 24)}」` : ''],
    footer: state.stage === 'recording' ? 'タップで終了 · 2回タップで取消' : '2回タップで取消' };
}

export class VoiceSearchController {
  state: SearchState = { stage: 'preparing', query: '', message: '', places: [], selected: 0, radius: 1000,
    canExpand: false, level: 0, seconds: 0, cached: false, elapsedMs: null };
  private job: AbortController | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private finishing = false;
  private active = false;
  private now: () => number;
  constructor(private readonly deps: Dependencies) { this.now = deps.now ?? Date.now; }
  private emit(): void { this.deps.change({ ...this.state, places: [...this.state.places] }); }
  private current(job: AbortController): boolean { return this.active && this.job === job && !job.signal.aborted; }
  private clearTimer(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  get isActive(): boolean { return this.active; }

  async start(): Promise<void> {
    this.active = true; this.job?.abort(); this.clearTimer();
    const job = new AbortController(); this.job = job; this.finishing = false;
    this.state = { stage: 'preparing', query: '', message: 'モデルを準備中', places: [], selected: 0,
      radius: 1000, canExpand: false, level: 0, seconds: 0, cached: false, elapsedMs: null, input: '', inputSource: 'voice' }; this.emit();
    try {
      await this.deps.audio.cancel();
      if (!this.current(job)) return;
      await this.deps.recognizer.prepare(job.signal, progress => { if (this.current(job)) { this.state.message = compactSpeechProgress(progress); this.emit(); } });
      if (!this.current(job)) return;
      await this.deps.audio.start(level => { if (this.current(job)) this.state.level = level; }, job.signal,
        error => { if (this.current(job)) this.fail(error); });
      if (!this.current(job)) return;
      const started = this.now();
      this.state.stage = 'recording'; this.state.message = ''; this.emit();
      this.timer = setInterval(() => {
        if (!this.current(job)) return;
        this.state.seconds = Math.min(10, Math.floor((this.now() - started) / 1000)); this.emit();
        if (this.state.seconds >= 10) void this.finish();
      }, 500);
    } catch (error) { if (this.current(job)) this.fail(isAbort(error) ? new Error('モデル準備が取り消されました。話し直して再開できます。') : error); }
  }

  async finish(): Promise<void> {
    const job = this.job;
    if (!job || !this.current(job) || this.state.stage !== 'recording' || this.finishing) return;
    this.finishing = true; this.clearTimer();
    this.state.stage = 'transcribing'; this.state.message = '日本語を認識しています'; this.emit();
    const started = this.now();
    this.timer = setInterval(() => {
      if (this.current(job)) { this.state.message = `日本語を認識中 ${Math.floor((this.now() - started) / 1000)}秒`; this.emit(); }
    }, 1000);
    try {
      const recorded = await this.deps.audio.stop();
      const audio = prepareSpeechAudio(recorded); recorded.fill(0);
      if (!this.current(job)) { audio.fill(0); return; }
      if (!hasSpeech(audio)) { audio.fill(0); throw new Error('音声が短いか、音が小さすぎます。'); }
      let text: string;
      try { text = await this.deps.recognizer.transcribe(audio, job.signal); }
      finally { if (audio.byteLength) audio.fill(0); }
      if (!this.current(job)) return;
      this.state.elapsedMs = this.now() - started;
      this.state.input = text; this.state.inputSource = 'voice';
      const query = parseQuery(text);
      this.state.query = query.text;
      this.state.canExpand = !!query.category || query.nearby;
      // Keep proximity intent; only the display uses a normalized transcript.
      await this.search(text, job);
    } catch (error) { if (this.current(job) && !isAbort(error)) this.fail(error); }
    finally { if (this.job === job) this.finishing = false; }
  }

  async submitText(text: string, source: 'typed' | 'voice' = 'typed'): Promise<void> {
    this.active = true; this.job?.abort(); this.clearTimer(); this.finishing = false;
    const job = new AbortController(); this.job = job;
    this.state = { stage: 'searching', query: text, input: text, inputSource: source, message: '', places: [], selected: 0,
      radius: 1000, canExpand: false, level: 0, seconds: 0, cached: false, elapsedMs: null };
    this.rawQuery = text; this.emit();
    try {
      await this.deps.audio.cancel();
      if (!this.current(job)) return;
      parseQuery(text);
      await this.search(text, job);
    } catch (error) { if (this.current(job) && !isAbort(error)) this.fail(error); }
  }

  private rawQuery = '';
  private async search(text: string, job: AbortController, forceRefresh = false): Promise<void> {
    this.rawQuery = text;
    this.state.stage = 'searching'; this.state.message = '現在地を再取得中 · 最大11秒'; this.state.selected = 0;
    this.state.places = []; this.state.cached = false; this.state.notice = undefined; this.emit();
    const started = this.now(), request = new AbortController();
    const cancel = () => request.abort();
    job.signal.addEventListener('abort', cancel, { once: true });
    let locating = true;
    this.clearTimer();
    this.timer = setInterval(() => {
      if (this.current(job)) { this.state.message = `${locating ? '現在地を再取得中' : '候補を検索中'} ${Math.floor((this.now() - started) / 1000)}秒 / 最大20秒`; this.emit(); }
    }, 1000);
    try {
      await withTimeout((async () => {
        const [origin, prepared] = await Promise.all([
          this.deps.origin(request.signal),
          this.deps.provider.prepare?.(text, request.signal) ?? Promise.resolve(undefined),
        ]);
        if (!this.current(job) || request.signal.aborted) return;
        locating = false; this.state.origin = origin;
        this.state.query = prepared?.text ?? parseQuery(text).text;
        this.state.message = '候補を探しています'; this.emit();
        const options: { forceRefresh: boolean; prepared?: PreparedQuery } = { forceRefresh };
        if (prepared) options.prepared = prepared;
        const result = await this.deps.provider.search(text, origin, this.state.radius, request.signal, options);
        if (!this.current(job) || request.signal.aborted) return;
        this.state.query = result.query ?? this.state.query;
        this.state.notice = result.notice;
        this.state.places = result.places; this.state.canExpand = result.canExpand; this.state.cached = result.cached;
        this.state.stage = result.places.length ? 'results' : 'error';
        this.state.message = result.places.length ? '' : '候補が見つかりませんでした。言葉を変えて再検索できます。'; this.emit();
      })(), 20_000, '検索が20秒で完了しませんでした。もう一度検索できます。', job.signal);
    } finally {
      request.abort(); job.signal.removeEventListener('abort', cancel);
      if (this.job === job) this.clearTimer();
    }
  }

  async select(place: Destination): Promise<void> {
    if (!this.active || this.state.stage !== 'results' || !this.state.places.some(p => p.id === place.id)) return;
    await this.cancel(false); await this.deps.select(place);
  }

  private fail(error: unknown): void {
    this.clearTimer(); this.state.stage = 'error'; this.state.selected = 0;
    this.state.message = error instanceof Error ? error.message : '検索に失敗しました。'; this.emit();
  }

  async gesture(gesture: Gesture): Promise<void> {
    if (!this.active) return;
    if (gesture === 'double-tap') { await this.cancel(); return; }
    if (this.state.stage === 'recording') { if (gesture === 'tap') await this.finish(); return; }
    const actions = searchActions(this.state);
    if (!actions.length) return;
    if (gesture === 'up' || gesture === 'down') {
      this.state.selected = Math.max(0, Math.min(actions.length - 1, this.state.selected + (gesture === 'up' ? -1 : 1))); this.emit(); return;
    }
    const action = actions[this.state.selected];
    if (action === 'back') await this.cancel();
    else if (action === 'record') await this.start();
    else if (action === 'retry' || action === 'expand') {
      if (action === 'expand') this.state.radius = this.state.radius === 1000 ? 5000 : 10000;
      const job = this.job;
      if (job) try { await this.search(this.rawQuery, job, action === 'retry'); } catch (error) { if (this.current(job) && !isAbort(error)) this.fail(error); }
    } else {
      const place = this.state.places.find(p => p.id === action);
      if (place) await this.select(place);
    }
  }

  async cancel(notify = true): Promise<void> {
    this.active = false; this.job?.abort(); this.job = null; this.clearTimer(); this.finishing = false;
    this.rawQuery = ''; this.state.query = ''; this.state.places = [];
    // Even a failed native shutdown must restore the parent screen and GPS
    // ownership. AudioCapture blocks subsequent recording when stop is unsure.
    const stopping = this.deps.audio.cancel();
    const closing = notify ? this.deps.close() : Promise.resolve();
    const results = await Promise.allSettled([stopping, closing]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
  dispose(): void { this.active = false; this.job?.abort(); this.clearTimer(); this.deps.recognizer.dispose(); void this.deps.audio.cancel().catch(() => undefined); }
  setRecognizer(recognizer: SpeechRecognizer): void {
    if (this.active) throw new Error('検索を終了してからモデルを切り替えてください。');
    this.deps.recognizer.dispose(); this.deps.recognizer = recognizer;
  }
}
