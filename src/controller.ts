import { CONFIG, ZOOM_LEVELS, zoomLabel } from './config';
import { distanceMeters, shouldUpdate, validFix } from './geo';
import { isAbort } from './async';
import { AppError } from './types';
import type { AppState, Display, Fix, Frame, Gesture, LocationSource, MapRenderer, Mode } from './types';

interface Session {
  abort: AbortController;
  renderAbort: AbortController | null;
  mode: Mode;
  source: LocationSource | null;
  busy: boolean;
  pending: Fix | null;
  displayed: Fix | null;
  frame: Frame | null;
  renderedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  blink: ReturnType<typeof setTimeout> | null;
  watchdog: ReturnType<typeof setInterval> | null;
  retryAfter: number;
  targetZoom: number;
  failedZoom: number | null;
  force: boolean;
}

interface Dependencies {
  display: Display;
  renderer: MapRenderer;
  sourceFor: (mode: Mode) => LocationSource;
  onChange: (state: AppState) => void;
  onFrame: (frame: Frame, mode: Mode, zoom: number) => void;
  onMarker?: (frame: Frame, visible: boolean) => void;
  saveZoom?: (zoom: number) => Promise<void>;
  onExitRequest?: () => Promise<void>;
  now?: () => number;
}

export class MapPopController {
  readonly state: AppState = {
    mode: 'real', connection: 'connecting', phase: 'idle', running: false,
    fix: null, lastReceivedAt: null, lastSentAt: null, sendResult: '未送信', stale: false, issue: null, notices: [],
    zoom: CONFIG.zoom, zoomMenu: null, applyingZoom: false, markerVisible: true, visible: false,
  };
  private session: Session | null = null;
  private cleanup: Promise<void> = Promise.resolve();
  private generation = 0;
  private firstScrollAt: number | null = null;
  private menuTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: Dependencies) { this.now = deps.now ?? Date.now; }

  private emit(): void {
    this.deps.onChange({ ...this.state, notices: [...this.state.notices] });
    if (!this.state.visible) return;
    const issue = this.state.issue;
    const message = issue ? {
      permission: '位置情報の許可が必要', location: '測位失敗 · 再表示で再試行',
      map: '地図エラー · 再表示で再試行', image: '画像エラー · 再表示で再試行',
      connection: '接続エラー · 開き直してください',
    }[issue.kind] : this.state.zoomMenu !== null ? '上下で倍率 · タップ確定'
      : this.state.applyingZoom ? '倍率を変更中'
      : this.state.stale ? '位置更新なし'
      : { idle: '準備完了', locating: '測位待ち', rendering: '地図を更新中',
        tracking: this.state.mode === 'test-image' ? '固定画像' : '現在地を表示中', stopped: '停止', error: 'エラー' }[this.state.phase];
    const prefix = this.state.mode.startsWith('mock') ? 'モック · ' : '';
    void this.deps.display.status(`${prefix}${zoomLabel(this.state.zoom)} · ${message}`)
      .catch(error => console.warn('[MapPop] Status update:', error));
  }

  connection(connection: AppState['connection']): void { this.state.connection = connection; this.emit(); }

  notice(message: string): void {
    if (!this.state.notices.includes(message)) { this.state.notices.push(message); this.emit(); }
  }

  restoreZoom(zoom: number | null): void {
    if (!this.session && zoom !== null && ZOOM_LEVELS.includes(zoom)) this.state.zoom = zoom;
  }

  prepare(mode: Mode): void {
    this.state.mode = mode;
    this.emit();
  }

  private active(session: Session): boolean { return this.session === session && !session.abort.signal.aborted; }

  private terminate(): void {
    this.closeMenu();
    const session = this.session;
    this.session = null;
    if (!session) return;
    session.abort.abort();
    session.renderAbort?.abort();
    if (session.timer) clearTimeout(session.timer);
    if (session.blink) clearTimeout(session.blink);
    if (session.watchdog) clearInterval(session.watchdog);
    if (session.source) {
      const source = session.source;
      this.cleanup = this.cleanup.then(() => source.stop()).catch(error => {
        this.notice(`位置購読の停止を確認できません。G2で終了し、MapPopを開き直してください（${error instanceof Error ? error.message : '停止失敗'}）。`);
      });
    }
  }

  async start(mode: Mode): Promise<void> {
    const generation = ++this.generation;
    this.terminate();
    this.state.running = false;
    this.state.visible = true;
    this.emit();
    try { await Promise.all([this.cleanup, this.deps.display.setVisible(true)]); }
    catch (error) { if (generation === this.generation) this.fail(error); return; }
    if (generation !== this.generation) return;
    const session: Session = { mode, abort: new AbortController(), renderAbort: null, source: null, busy: false,
      pending: null, displayed: null, frame: null, renderedAt: 0, timer: null, blink: null, watchdog: null,
      retryAfter: 0, targetZoom: this.state.zoom, failedZoom: null, force: false };
    this.session = session;
    Object.assign(this.state, { mode, phase: mode === 'test-image' ? 'rendering' : 'locating',
      running: true, fix: null, lastReceivedAt: null, stale: false, issue: null, applyingZoom: false, markerVisible: true });
    this.emit();
    if (mode === 'test-image') {
      try {
        const frame = await this.deps.renderer.testImage();
        if (!this.active(session)) return;
        await this.send(session, frame, session.abort.signal);
        if (this.active(session)) { session.frame = frame; this.state.phase = 'tracking'; this.emit(); }
      } catch (error) { if (this.active(session)) this.fail(error); }
      return;
    }
    session.watchdog = setInterval(() => {
      if (!this.active(session)) return;
      const stale = this.state.lastReceivedAt !== null && this.now() - this.state.lastReceivedAt >= CONFIG.staleAfterMs;
      if (stale !== this.state.stale || stale) {
        this.state.stale = stale;
        if (stale) this.cancelBlink(session);
        this.emit();
      }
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
    this.scheduleBlink(session);
  }

  private async pump(session: Session): Promise<void> {
    if (!this.active(session) || session.busy || !session.pending || session.failedZoom !== null) return;
    if (!session.force && session.displayed && distanceMeters(session.displayed, session.pending) < CONFIG.movementMeters) {
      session.pending = null;
      return;
    }
    const now = this.now();
    const readyAt = session.force ? 0 : Math.max(session.displayed ? session.renderedAt + CONFIG.updateIntervalMs : 0, session.retryAfter);
    if (now < readyAt) {
      if (!session.timer) session.timer = setTimeout(() => { session.timer = null; void this.pump(session); }, readyAt - now);
      return;
    }
    const fix = session.pending;
    if (!session.force && !shouldUpdate(fix, session.displayed, now - session.renderedAt, CONFIG.movementMeters, CONFIG.updateIntervalMs)) return;
    const zoom = session.targetZoom;
    session.pending = null;
    session.force = false;
    session.busy = true;
    this.cancelBlink(session);
    const renderAbort = new AbortController();
    const abort = () => renderAbort.abort();
    session.abort.signal.addEventListener('abort', abort, { once: true });
    session.renderAbort = renderAbort;
    if (!session.frame) this.state.phase = 'rendering';
    this.emit();
    try {
      const frame = await this.deps.renderer.map(fix, zoom, renderAbort.signal);
      if (!this.active(session) || renderAbort.signal.aborted) return;
      await this.send(session, frame, renderAbort.signal);
      if (!this.active(session) || renderAbort.signal.aborted) return;
      session.frame = frame;
      session.displayed = fix;
      session.renderedAt = this.now();
      session.retryAfter = 0;
      const changedZoom = this.state.zoom !== zoom;
      this.state.zoom = zoom;
      this.state.applyingZoom = false;
      this.state.phase = 'tracking';
      this.state.issue = null;
      this.emit();
      if (changedZoom) void this.deps.saveZoom?.(zoom).catch(() => this.notice('倍率を保存できません。次回は既定の倍率で開始する場合があります。'));
    } catch (error) {
      if (this.active(session) && !isAbort(error)) {
        session.retryAfter = this.now() + CONFIG.retryIntervalMs;
        if (zoom !== this.state.zoom) { session.failedZoom = zoom; session.targetZoom = this.state.zoom; }
        this.state.applyingZoom = false;
        this.fail(error);
      }
    } finally {
      session.abort.signal.removeEventListener('abort', abort);
      if (session.renderAbort === renderAbort) session.renderAbort = null;
      session.busy = false;
      if (this.active(session)) { void this.pump(session); this.scheduleBlink(session); }
    }
  }

  private async send(session: Session, frame: Frame, signal: AbortSignal): Promise<void> {
    if (!this.active(session) || signal.aborted) return;
    const result = await this.deps.display.send(frame, signal, true);
    if (!this.active(session) || signal.aborted) return;
    this.deps.onFrame(frame, session.mode, session.targetZoom);
    this.state.markerVisible = true;
    this.state.sendResult = result === 'success' ? 'G2送信受付成功（表示は実機で確認）' : 'プレビューのみ（G2未送信）';
    if (result === 'success') this.state.lastSentAt = this.now();
  }

  private cancelBlink(session: Session): void {
    if (session.blink) clearTimeout(session.blink);
    session.blink = null;
  }

  private scheduleBlink(session: Session): void {
    if (!this.active(session) || session.mode === 'test-image' || !session.frame || session.busy
      || session.blink || this.state.issue || this.state.stale) return;
    session.blink = setTimeout(() => {
      session.blink = null;
      void this.blink(session);
    }, CONFIG.markerIntervalMs);
  }

  private async blink(session: Session): Promise<void> {
    if (!this.active(session) || !session.frame || session.busy || this.state.issue || this.state.stale) return;
    session.busy = true;
    const visible = !this.state.markerVisible;
    try {
      await this.deps.display.sendMarker(session.frame.marker[visible ? 'on' : 'off'], session.abort.signal);
      if (!this.active(session)) return;
      this.state.markerVisible = visible;
      this.deps.onMarker?.(session.frame, visible);
      this.emit();
    } catch (error) { if (this.active(session)) this.fail(error); }
    finally {
      session.busy = false;
      if (this.active(session)) { void this.pump(session); this.scheduleBlink(session); }
    }
  }

  private fail(error: unknown): void {
    if (isAbort(error)) return;
    const failure = error instanceof AppError ? error : new AppError('location', error instanceof Error ? error.message : String(error));
    this.state.issue = { kind: failure.kind, message: failure.message };
    this.state.phase = 'error';
    if (this.session) this.cancelBlink(this.session);
    if (failure.kind === 'image') this.state.sendResult = failure.message;
    this.emit();
  }

  reportError(error: unknown): void { this.fail(error); }

  async stop(): Promise<void> {
    const generation = ++this.generation;
    this.terminate();
    Object.assign(this.state, { running: false, phase: 'stopped', stale: false, applyingZoom: false, visible: false });
    this.emit();
    // Clear immediately; GPS cleanup may still be waiting on the native host.
    await Promise.all([this.cleanup, this.deps.display.setVisible(false).catch(error => {
      if (generation === this.generation) this.fail(error);
    })]);
  }

  async retry(): Promise<void> {
    const session = this.session;
    if (!session || this.state.mode === 'test-image' || this.state.issue?.kind === 'location'
      || this.state.issue?.kind === 'permission' || this.state.issue?.kind === 'connection' || !this.state.fix) {
      await this.start(this.state.mode);
      return;
    }
    this.requestRender(session, session.failedZoom ?? this.state.zoom);
  }

  private requestRender(session: Session, zoom: number): void {
    session.targetZoom = zoom;
    session.failedZoom = null;
    session.force = true;
    session.pending = this.state.fix;
    session.retryAfter = 0;
    session.renderAbort?.abort();
    if (session.timer) clearTimeout(session.timer);
    session.timer = null;
    this.state.applyingZoom = zoom !== this.state.zoom;
    this.emit();
    void this.pump(session);
  }

  async gesture(gesture: Gesture): Promise<void> {
    if (gesture === 'double-tap') {
      if (this.state.zoomMenu !== null) { this.closeMenu(); this.emit(); }
      else { this.firstScrollAt = null; await this.deps.onExitRequest?.(); }
      return;
    }
    if (gesture === 'tap') {
      this.firstScrollAt = null;
      if (this.state.zoomMenu !== null) {
        const zoom = this.state.zoomMenu;
        this.closeMenu();
        if (zoom !== this.state.zoom && this.session && this.state.fix) this.requestRender(this.session, zoom);
        else this.emit();
      } else if (this.state.visible) await this.stop();
      else await this.start(this.state.mode);
      return;
    }
    if (this.state.applyingZoom || !this.state.visible) return;
    if (!this.session?.frame || this.state.mode === 'test-image') return;
    if (this.state.zoomMenu !== null) {
      const index = ZOOM_LEVELS.indexOf(this.state.zoomMenu);
      this.state.zoomMenu = ZOOM_LEVELS[Math.max(0, Math.min(ZOOM_LEVELS.length - 1, index + (gesture === 'up' ? -1 : 1)))];
      this.showMenu();
    } else {
      const now = this.now();
      if (this.firstScrollAt !== null && now - this.firstScrollAt <= CONFIG.scrollWindowMs) {
        this.firstScrollAt = null;
        this.state.zoomMenu = this.state.zoom;
        this.showMenu();
      } else this.firstScrollAt = now;
    }
  }

  private showMenu(): void {
    if (this.menuTimer) clearTimeout(this.menuTimer);
    this.menuTimer = setTimeout(() => { this.closeMenu(); this.emit(); }, CONFIG.zoomMenuTimeoutMs);
    void this.deps.display.setZoomMenu(this.state.zoomMenu).catch(error => this.fail(error));
    this.emit();
  }

  private closeMenu(): void {
    if (this.menuTimer) clearTimeout(this.menuTimer);
    this.menuTimer = null;
    this.firstScrollAt = null;
    if (this.state.zoomMenu !== null) {
      this.state.zoomMenu = null;
      void this.deps.display.setZoomMenu(null).catch(error => console.warn('[MapPop] Close zoom menu:', error));
    }
  }

  async resume(): Promise<void> {
    if (!this.state.running || this.state.mode !== 'real') return;
    await this.start('real');
  }
}
