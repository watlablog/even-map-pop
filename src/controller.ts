import { CONFIG } from './config';
import { distanceMeters, shouldUpdate, validFix } from './geo';
import { isAbort } from './async';
import { AppError } from './types';
import type { AppState, Display, Fix, Frame, LocationSource, MapRenderer, Mode } from './types';

interface Session {
  abort: AbortController;
  mode: Mode;
  source: LocationSource | null;
  busy: boolean;
  pending: Fix | null;
  displayed: Fix | null;
  renderedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  watchdog: ReturnType<typeof setInterval> | null;
  retryAfter: number;
}

interface Dependencies {
  display: Display;
  renderer: MapRenderer;
  sourceFor: (mode: Mode) => LocationSource;
  onChange: (state: AppState) => void;
  onFrame: (frame: Frame, mode: Mode) => void;
  now?: () => number;
}

export class MapPopController {
  readonly state: AppState = {
    mode: 'test-image', connection: 'connecting', phase: 'idle', running: false,
    fix: null, lastReceivedAt: null, lastSentAt: null, sendResult: '未送信', stale: false, issue: null, notices: [],
  };
  private session: Session | null = null;
  private cleanup: Promise<void> = Promise.resolve();
  private generation = 0;
  private readonly now: () => number;

  constructor(private readonly deps: Dependencies) { this.now = deps.now ?? Date.now; }

  private emit(): void {
    this.deps.onChange({ ...this.state, notices: [...this.state.notices] });
    const message = this.state.issue?.message ?? (this.state.stale ? '位置更新なし' : {
      idle: '準備完了', locating: '測位待ち', rendering: '地図を更新中',
      tracking: this.state.mode === 'test-image' ? '固定画像' : '現在地を表示中', stopped: '停止', error: 'エラー',
    }[this.state.phase]);
    const prefix = this.state.mode.startsWith('mock') ? 'モック · ' : '';
    void this.deps.display.status(prefix + message).catch(error => {
      // Text failures must not recurse through emit or mask a successful image.
      console.warn('[MapPop] Status update:', error);
    });
  }

  connection(connection: AppState['connection']): void { this.state.connection = connection; this.emit(); }

  notice(message: string): void {
    if (!this.state.notices.includes(message)) { this.state.notices.push(message); this.emit(); }
  }

  private active(session: Session): boolean { return this.session === session && !session.abort.signal.aborted; }

  private terminate(): void {
    const session = this.session;
    this.session = null;
    if (!session) return;
    session.abort.abort();
    if (session.timer) clearTimeout(session.timer);
    if (session.watchdog) clearInterval(session.watchdog);
    if (session.source) {
      const source = session.source;
      this.cleanup = this.cleanup.then(() => source.stop()).catch(error => {
        this.notice(`位置購読の停止を確認できません。Even Appでアプリを開き直してください（${error instanceof Error ? error.message : '停止失敗'}）。`);
      });
    }
  }

  async start(mode: Mode): Promise<void> {
    const generation = ++this.generation;
    this.terminate();
    this.state.running = false;
    await this.cleanup;
    if (generation !== this.generation) return;
    const session: Session = { mode, abort: new AbortController(), source: null, busy: false,
      pending: null, displayed: null, renderedAt: 0, timer: null, watchdog: null, retryAfter: 0 };
    this.session = session;
    Object.assign(this.state, { mode, phase: mode === 'test-image' ? 'rendering' : 'locating',
      running: true, fix: null, lastReceivedAt: null, stale: false, issue: null });
    this.emit();
    if (mode === 'test-image') {
      try {
        const frame = await this.deps.renderer.testImage();
        if (!this.active(session)) return;
        await this.send(session, frame);
        if (this.active(session)) { this.state.phase = 'tracking'; this.emit(); }
      } catch (error) { if (this.active(session)) this.fail(error); }
      return;
    }
    session.watchdog = setInterval(() => {
      if (!this.active(session)) return;
      const stale = this.state.lastReceivedAt !== null && this.now() - this.state.lastReceivedAt >= CONFIG.staleAfterMs;
      if (stale !== this.state.stale) { this.state.stale = stale; this.emit(); }
    }, 1000);
    try {
      session.source = this.deps.sourceFor(mode);
      await session.source.start(fix => this.receive(session, fix), error => {
        if (this.active(session)) this.fail(error);
      });
    } catch (error) { if (this.active(session)) this.fail(error); }
  }

  private receive(session: Session, fix: Fix): void {
    if (!this.active(session)) return;
    if (!validFix(fix)) { this.fail(new AppError('location', '無効な緯度・経度を受信しました。')); return; }
    if (fix.timestamp !== undefined && this.state.fix?.timestamp !== undefined && fix.timestamp < this.state.fix.timestamp) return;
    this.state.fix = fix;
    this.state.lastReceivedAt = this.now();
    this.state.stale = false;
    if (this.state.issue?.kind === 'location' || this.state.issue?.kind === 'permission') {
      this.state.issue = null;
      this.state.phase = session.displayed ? 'tracking' : 'locating';
    }
    session.pending = fix;
    this.emit();
    void this.pump(session);
  }

  private async pump(session: Session): Promise<void> {
    if (!this.active(session) || session.busy || !session.pending) return;
    if (session.displayed && distanceMeters(session.displayed, session.pending) < CONFIG.movementMeters) {
      session.pending = null;
      return;
    }
    const now = this.now();
    const readyAt = Math.max(session.displayed ? session.renderedAt + CONFIG.updateIntervalMs : 0, session.retryAfter);
    if (now < readyAt) {
      if (!session.timer) session.timer = setTimeout(() => { session.timer = null; void this.pump(session); }, readyAt - now);
      return;
    }
    const fix = session.pending;
    if (!shouldUpdate(fix, session.displayed, now - session.renderedAt, CONFIG.movementMeters, CONFIG.updateIntervalMs)) return;
    session.pending = null;
    session.busy = true;
    this.state.phase = 'rendering';
    this.emit();
    try {
      const frame = await this.deps.renderer.map(fix, session.abort.signal);
      if (!this.active(session)) return;
      // One frame completes before the newest waiting location is processed.
      // Never queue a backlog of images or run competing render pipelines.
      await this.send(session, frame);
      if (!this.active(session)) return;
      session.displayed = fix;
      session.renderedAt = this.now();
      session.retryAfter = 0;
      this.state.phase = 'tracking';
      this.state.issue = null;
      this.emit();
    } catch (error) {
      if (this.active(session) && !isAbort(error)) {
        session.retryAfter = this.now() + CONFIG.updateIntervalMs;
        this.fail(error);
      }
    } finally {
      session.busy = false;
      if (this.active(session) && session.pending) void this.pump(session);
    }
  }

  private async send(session: Session, frame: Frame): Promise<void> {
    if (!this.active(session)) return;
    const result = await this.deps.display.send(frame, session.abort.signal);
    if (!this.active(session)) return;
    this.deps.onFrame(frame, session.mode);
    this.state.sendResult = result === 'success' ? 'G2送信受付成功（表示は実機で確認）' : 'プレビューのみ（G2未送信）';
    if (result === 'success') this.state.lastSentAt = this.now();
  }

  private fail(error: unknown): void {
    if (isAbort(error)) return;
    const failure = error instanceof AppError ? error : new AppError('location', error instanceof Error ? error.message : String(error));
    this.state.issue = { kind: failure.kind, message: failure.message };
    this.state.phase = 'error';
    if (failure.kind === 'image') this.state.sendResult = failure.message;
    this.emit();
  }

  reportError(error: unknown): void { this.fail(error); }

  async stop(): Promise<void> {
    this.generation++;
    this.terminate();
    this.state.running = false;
    this.state.phase = 'stopped';
    this.state.stale = false;
    this.emit();
    await this.cleanup;
  }

  async retry(): Promise<void> {
    const session = this.session;
    if (!session || this.state.mode === 'test-image' || this.state.issue?.kind === 'location'
      || this.state.issue?.kind === 'permission' || this.state.issue?.kind === 'connection') {
      await this.start(this.state.mode);
      return;
    }
    if (this.state.fix) {
      session.displayed = null;
      session.pending = this.state.fix;
      session.retryAfter = 0;
      await this.pump(session);
    }
  }

  async resume(): Promise<void> {
    if (!this.state.running || this.state.mode !== 'real') return;
    await this.start('real');
  }
}
