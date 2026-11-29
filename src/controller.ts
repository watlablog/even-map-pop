import { CONFIG, ZOOM_LEVELS, zoomLabel, zoomLevels } from './config';
import { distanceLabel, distanceMeters, overviewZoom, resolveZoom, screenOffset } from './geo';
import { isAbort } from './async';
import { AppError, MapFetchError } from './types';
import { CREDIT_PAGES } from './credits';
import { VoiceSearchController, searchPanel } from './voice-search';
import { freshFix, normalizeFix } from './location';
import { diagnostics } from './diagnostics';
import { TravelDirection, angleDelta } from './motion';
import { validDestination } from './places';
import type { PlaceSearchProvider } from './places';
import type { AudioCapture } from './audio';
import type { SpeechRecognizer } from './speech';
import type { AppState, Destination, Display, Fix, Frame, Gesture, LocationSource, MapRenderer, MenuAction, Mode, Orientation, Zoom } from './types';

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
  targetZoom: Zoom;
  failedZoom: Zoom | null;
  force: boolean;
  needsRestore: boolean;
  overviewZoom: number | null;
  failures: number;
  retryPaused: boolean;
  signature: string;
  startedAt: number;
  lastRenderStartedAt: number;
  ackMs: number;
  renderedDirectionKnown: boolean;
  dataRequest: AbortController | null;
}

interface Dependencies {
  display: Display;
  renderer: MapRenderer;
  sourceFor: (mode: Mode) => LocationSource;
  onChange: (state: AppState) => void;
  onFrame: (frame: Frame, mode: Mode, zoom: Zoom) => void;
  onMarker?: (frame: Frame, visible: boolean) => void;
  saveZoom?: (zoom: Zoom) => Promise<void>;
  saveOrientation?: (orientation: Orientation) => Promise<void>;
  voice?: { audio: AudioCapture; recognizer: SpeechRecognizer; provider: PlaceSearchProvider };
  saveDestination?: (destination: Destination | null) => Promise<void>;
  onExitRequest?: () => Promise<void>;
  now?: () => number;
}

export class MapPopController {
  readonly state: AppState = {
    mode: 'real', connection: 'connecting', phase: 'idle', running: false,
    fix: null, lastReceivedAt: null, lastSentAt: null, sendResult: '未送信', stale: false, issue: null, notices: [],
    zoom: CONFIG.zoom, zoomMenu: null, applyingZoom: false, markerVisible: true, visible: false, view: 'blank', introVisible: false,
    orientation: 'north', bearing: null, renderedBearing: 0, overlay: false, creditsPage: 0, destination: null, search: null, lastSpeechMs: null,
  };
  private session: Session | null = null;
  private cleanup: Promise<void> = Promise.resolve();
  private generation = 0;
  private firstScrollAt: number | null = null;
  private menuTimer: ReturnType<typeof setTimeout> | null = null;
  private introTimer: ReturnType<typeof setTimeout> | null = null;
  private introStartedAt: number | null = null;
  private direction = new TravelDirection();
  private pendingAction: MenuAction | null = null;
  private beforeCredits: 'map' | 'intro' | 'blank' = 'blank';
  private voice: VoiceSearchController | null = null;
  private searchSource: LocationSource | null = null;
  private savedZoom: Zoom = CONFIG.zoom;
  private searchReturn: { visible: boolean; introStartedAt: number | null } | null = null;
  private overlayCleanup: Promise<void> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly deps: Dependencies) {
    this.now = deps.now ?? Date.now;
    if (deps.voice) this.voice = new VoiceSearchController({
      ...deps.voice,
      origin: signal => this.currentForSearch(signal),
      change: state => { this.state.search = state; if (state.elapsedMs !== null) this.state.lastSpeechMs = state.elapsedMs; this.emit(); },
      select: place => this.selectDestination(place), close: () => this.closeSearch(), now: this.now,
    });
  }

  private emit(): void {
    this.deps.onChange({ ...this.state, notices: [...this.state.notices] });
    if (this.state.view === 'search') {
      const searchReturn = this.searchReturn;
      if (this.state.search && !this.state.search.displayFailed && !this.state.overlay) void this.deps.display.setSearch(searchPanel(this.state.search, this.state.fix)).catch(error => {
        if (this.state.view !== 'search' || this.searchReturn !== searchReturn || !this.state.search || this.state.search.displayFailed) return;
        // A broken native page must not recursively submit the same failing update.
        this.voice?.dispose();
        const message = error instanceof Error ? error.message : '検索画面を更新できません。';
        this.state.search = { ...this.state.search, stage: 'error', message, displayFailed: true };
        this.state.issue = { kind: 'image', message };
        this.deps.onChange({ ...this.state, notices: [...this.state.notices] });
      });
      return;
    }
    if (!this.state.visible || this.state.overlay || this.state.view === 'credits') return;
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
    const showDistance = this.state.destination && this.state.fix && !issue && !this.state.stale
      && this.state.zoomMenu === null && !this.state.applyingZoom;
    void this.deps.display.status(`${prefix}${zoomLabel(this.state.zoom)} · ${showDistance ? distanceLabel(distanceMeters(this.state.fix!, this.state.destination!)) : message}${this.state.orientation === 'travel' && this.state.bearing === null ? ' · 方向待ち' : ''}`)
      .catch(error => console.warn('[MapPop] Status update:', error));
  }

  connection(connection: AppState['connection']): void {
    this.state.connection = connection;
    if (connection === 'error') void this.stop().catch(error => this.reportError(error));
    this.emit();
  }

  notice(message: string): void {
    if (!this.state.notices.includes(message)) { this.state.notices.push(message); this.emit(); }
  }

  restoreZoom(zoom: Zoom | null): void {
    if (!this.session && zoom !== null && ZOOM_LEVELS.includes(zoom)) this.state.zoom = this.savedZoom = zoom;
  }

  restoreDestination(destination: Destination | null): void {
    this.state.destination = destination && validDestination(destination) ? destination : null;
    this.deps.display.setDestination(this.state.destination);
  }

  restoreOrientation(orientation: Orientation): void { this.state.orientation = orientation; }

  prepare(mode: Mode): void {
    this.state.mode = mode;
    this.beginIntro();
    this.emit();
  }

  private cancelIntro(): void {
    if (this.introTimer) clearTimeout(this.introTimer);
    this.introTimer = null;
    this.introStartedAt = null;
    this.state.introVisible = false;
  }

  private beginIntro(startedAt = this.now()): void {
    this.cancelIntro();
    this.introStartedAt = startedAt;
    const tick = () => {
      if (this.introStartedAt === null) return;
      const elapsed = this.now() - this.introStartedAt;
      const done = elapsed >= CONFIG.introDurationMs;
      this.state.introVisible = !done && Math.floor(elapsed / CONFIG.markerIntervalMs) % 2 === 0;
      if (this.state.view !== 'credits' && this.state.view !== 'search') this.state.view = done ? 'blank' : 'intro';
      void this.deps.display.setIntro(this.state.introVisible && this.state.view !== 'credits' && this.state.view !== 'search' && !this.state.overlay)
        .catch(error => this.fail(error));
      this.emit();
      if (done) { this.introTimer = null; this.introStartedAt = null; }
      else this.introTimer = setTimeout(tick, Math.min(CONFIG.markerIntervalMs - elapsed % CONFIG.markerIntervalMs, CONFIG.introDurationMs - elapsed));
    };
    tick();
  }

  async overlay(open: boolean): Promise<void> {
    this.state.overlay = open;
    this.firstScrollAt = null;
    if (open) {
      if (this.state.view === 'search') this.overlayCleanup = this.voice!.cancel().catch(error => this.fail(error));
      this.closeMenu();
      if (this.session) {
        this.cancelBlink(this.session);
        this.session.renderAbort?.abort();
        this.session.dataRequest?.abort();
        this.session.pending = this.state.fix;
      }
      this.emit();
      return;
    }
    await this.overlayCleanup;
    if (this.state.overlay) return;
    const action = this.pendingAction;
    this.pendingAction = null;
    if (action) await this.nativeMenu(action);
    else await this.restoreScreen();
    this.emit();
  }

  async nativeMenu(action: MenuAction): Promise<void> {
    if (this.state.overlay) { this.pendingAction = action; return; }
    if (action !== 'voice-search' && this.voice?.isActive) await this.voice.cancel();
    if (action === 'voice-search') { await this.openSearch(); return; }
    if (action === 'clear-destination') { await this.clearDestination(); return; }
    if (action === 'orientation') {
      this.state.orientation = this.state.orientation === 'north' ? 'travel' : 'north';
      await this.deps.display.setOrientation(this.state.orientation);
      void this.deps.saveOrientation?.(this.state.orientation).catch(() => this.notice('Up方向を保存できません。'));
      if (this.session?.frame) this.session.needsRestore = true;
      if (this.session && this.state.fix) this.requestRender(this.session, this.state.zoom);
      await this.restoreScreen();
    } else {
      if (this.state.view !== 'credits') this.beforeCredits = this.state.visible ? 'map' : this.introStartedAt === null ? 'blank' : 'intro';
      this.closeMenu();
      this.state.view = 'credits';
      this.state.creditsPage = 0;
      await this.deps.display.setCredits(0);
      this.emit();
    }
  }

  private async restoreScreen(redraw = false): Promise<void> {
    if (this.state.view === 'credits' || this.state.view === 'search') return;
    if (!this.state.visible) {
      await this.deps.display.setIntro(this.state.introVisible);
      return;
    }
    const session = this.session;
    if (!session) return;
    await this.deps.display.setZoomMenu(this.state.zoomMenu);
    if (redraw && session.frame) session.needsRestore = true;
    void this.pump(session);
    this.scheduleBlink(session);
  }

  private async closeCredits(): Promise<void> {
    this.state.view = this.beforeCredits === 'map' ? 'map' : this.introStartedAt === null ? 'blank' : 'intro';
    await this.deps.display.setCredits(null);
    await this.restoreScreen(true);
    this.emit();
  }

  dispose(): void {
    this.cancelIntro();
    this.voice?.dispose();
    this.pendingAction = null;
    void this.stop();
  }

  private active(session: Session): boolean { return this.session === session && !session.abort.signal.aborted; }
  private searchActive(): boolean { return this.state.view === 'search'; }
  private suspended(): boolean { return this.state.overlay || this.state.view === 'credits' || this.state.view === 'search'; }

  private terminate(): void {
    this.closeMenu();
    const session = this.session;
    this.session = null;
    if (!session) return;
    session.abort.abort();
    session.renderAbort?.abort();
    session.dataRequest?.abort();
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

  async start(mode: Mode, options: { seed?: Fix; overview?: boolean } = {}): Promise<void> {
    const audioCleanup = this.voice?.isActive ? this.voice.cancel(false) : Promise.resolve();
    const generation = ++this.generation;
    this.terminate();
    this.cancelIntro();
    this.state.search = null; this.searchReturn = null; this.searchSource = null;
    this.direction.reset();
    this.state.bearing = null;
    this.state.renderedBearing = 0;
    this.state.zoom = this.savedZoom;
    this.state.view = 'map';
    this.state.running = false;
    this.state.visible = true;
    this.emit();
    try { await Promise.all([this.cleanup, audioCleanup, this.deps.display.setVisible(true)]); }
    catch (error) { if (generation === this.generation) this.fail(error); return; }
    if (generation !== this.generation) return;
    const session: Session = { mode, abort: new AbortController(), renderAbort: null, source: null, busy: false,
      pending: null, displayed: null, frame: null, renderedAt: 0, timer: null, blink: null, watchdog: null,
      retryAfter: 0, targetZoom: options.overview ? 'overview' : this.state.zoom, failedZoom: null, force: false, needsRestore: false, overviewZoom: null,
      failures: 0, retryPaused: false, signature: '', startedAt: this.now(),
      lastRenderStartedAt: -Infinity, ackMs: 0, renderedDirectionKnown: false, dataRequest: null };
    this.session = session;
    Object.assign(this.state, { mode, phase: mode === 'test-image' ? 'rendering' : 'locating',
      running: true, fix: null, lastReceivedAt: null, stale: false, issue: null, applyingZoom: false, markerVisible: true });
    this.emit();
    if (options.seed) this.receive(session, options.seed);
    if (mode === 'test-image') {
      try {
        const frame = await this.deps.renderer.testImage();
        if (!this.active(session)) return;
        session.frame = frame;
        session.needsRestore = true;
        if (this.suspended()) return;
        await this.send(session, frame, session.abort.signal);
        if (this.active(session)) { session.needsRestore = false; this.state.phase = 'tracking'; this.emit(); }
      } catch (error) { if (this.active(session)) this.fail(error); }
      return;
    }
    session.watchdog = setInterval(() => {
      if (!this.active(session)) return;
      const stale = this.state.lastReceivedAt !== null && (this.now() - this.state.lastReceivedAt >= CONFIG.staleAfterMs
        || (this.state.fix?.timestamp !== undefined && this.now() - this.state.fix.timestamp >= CONFIG.staleAfterMs));
      if (stale !== this.state.stale) {
        this.state.stale = stale;
        if (stale) this.cancelBlink(session);
        this.emit();
      }
    }, 1000);
    try {
      session.source = this.deps.sourceFor(mode);
      await session.source.start(fix => this.receive(session, fix), error => {
        if (this.active(session)) this.fail(error);
      }, options.seed);
    } catch (error) { if (this.active(session)) this.fail(error); }
  }

  private receive(session: Session, fix: Fix): void {
    if (!this.active(session)) return;
    try { fix = normalizeFix(fix, this.now()); } catch (error) { this.fail(error); return; }
    if (fix.timestamp !== undefined && this.state.fix?.timestamp !== undefined && fix.timestamp < this.state.fix.timestamp) return;
    this.state.bearing = this.direction.update(fix, this.now());
    diagnostics.motion.source = this.direction.source;
    diagnostics.motion.bearing = this.state.bearing;
    diagnostics.motion.fixIntervalMs = this.state.lastReceivedAt === null ? 0 : this.now() - this.state.lastReceivedAt;
    this.state.fix = fix;
    this.state.lastReceivedAt = this.now();
    this.state.stale = fix.timestamp !== undefined && this.now() - fix.timestamp >= CONFIG.staleAfterMs;
    if (!this.state.stale && (this.state.issue?.kind === 'location' || this.state.issue?.kind === 'permission')) {
      this.state.issue = null;
      this.state.phase = session.displayed ? 'tracking' : 'locating';
    }
    session.pending = fix;
    if (session.targetZoom === 'overview' && session.overviewZoom === null && this.state.destination) {
      session.overviewZoom = overviewZoom(fix, this.state.destination, this.state.orientation === 'travel' ? this.state.bearing ?? 0 : 0);
    }
    this.emit();
    void this.pump(session);
    this.scheduleBlink(session);
  }

  private async pump(session: Session): Promise<void> {
    if (this.suspended() || !this.active(session) || session.busy) return;
    if (session.needsRestore && session.frame) {
      session.needsRestore = false;
      session.busy = true;
      try {
        const visible = this.markerPhase(session);
        await this.deps.display.send(session.frame, session.abort.signal, visible);
        this.state.markerVisible = visible;
        if (this.active(session)) {
          this.deps.onFrame(session.frame, session.mode, this.state.zoom);
          this.deps.onMarker?.(session.frame, this.state.markerVisible);
          if (session.mode === 'test-image') { this.state.phase = 'tracking'; this.emit(); }
        }
      } catch (error) { if (this.active(session)) this.fail(error); }
      finally {
        session.busy = false;
        if (this.active(session)) { void this.pump(session); this.scheduleBlink(session); }
      }
      return;
    }
    if (!session.pending || session.failedZoom !== null || session.retryPaused) return;
    const now = this.now(), fix = session.pending;
    if (this.state.stale && this.state.issue?.kind !== 'map' && !session.force) return;
    const zoom = session.targetZoom;
    const bearing = this.state.orientation === 'travel' ? this.state.bearing ?? 0 : 0;
    const resolved = zoom === 'overview' ? session.overviewZoom ?? CONFIG.zoom : resolveZoom(zoom, fix);
    const offset = session.displayed ? screenOffset(session.displayed, fix, resolved, bearing) : { x: Infinity, y: Infinity };
    const turned = this.state.orientation === 'travel' && this.state.bearing !== null
      && (!session.renderedDirectionKnown || Math.abs(angleDelta(this.state.renderedBearing, bearing)) >= CONFIG.directionChangeDegrees);
    const moved = !session.displayed || (distanceMeters(session.displayed, fix) >= CONFIG.movementMeters && Math.hypot(offset.x, offset.y) >= CONFIG.movementPixels);
    const moving = (fix.speed ?? 0) >= 0.7 || (session.displayed !== null && distanceMeters(session.displayed, fix) >= CONFIG.movementMeters);
    const heartbeat = moving && now - session.renderedAt >= CONFIG.heartbeatIntervalMs;
    if (!session.force && session.displayed && !turned && !moved && !heartbeat) return;
    const readyAt = Math.max(session.force ? 0 : session.lastRenderStartedAt + Math.max(CONFIG.updateIntervalMs, session.ackMs * 1.25), session.retryAfter);
    if (now < readyAt) {
      if (!session.timer) session.timer = setTimeout(() => { session.timer = null; void this.pump(session); }, readyAt - now);
      return;
    }
    if (session.timer) clearTimeout(session.timer);
    session.timer = null;
    const forced = session.force;
    session.pending = null;
    session.force = false;
    session.busy = true;
    const renderAbort = new AbortController();
    const abort = () => renderAbort.abort();
    session.abort.signal.addEventListener('abort', abort, { once: true });
    session.renderAbort = renderAbort;
    if (!session.frame) this.state.phase = 'rendering';
    this.emit();
    let waitingForData = false;
    try {
      const resolved = zoom === 'overview' ? session.overviewZoom ?? CONFIG.zoom : resolveZoom(zoom, fix);
      let frame: Frame;
      if (this.deps.renderer.renderCached && this.deps.renderer.ensureData) {
        const cached = await this.deps.renderer.renderCached(fix, resolved, renderAbort.signal, bearing, this.state.destination ?? undefined);
        if (!this.active(session) || renderAbort.signal.aborted) return;
        if (!cached) {
          waitingForData = true;
          session.pending = this.state.fix;
          session.force ||= forced;
          this.ensureMapData(session, fix, resolved, bearing, zoom);
          return;
        }
        frame = cached;
      } else {
        frame = this.state.destination
          ? await this.deps.renderer.map(fix, resolved, renderAbort.signal, bearing, this.state.destination)
          : await this.deps.renderer.map(fix, resolved, renderAbort.signal, bearing);
      }
      session.lastRenderStartedAt = now;
      if (!this.active(session) || renderAbort.signal.aborted) return;
      const signature = JSON.stringify([zoom, this.state.orientation, this.state.destination]);
      const same = session.frame && session.signature === signature && frame.bytes.length === session.frame.bytes.length
        && frame.bytes.every((value, index) => value === session.frame!.bytes[index]);
      if (!same) await this.send(session, frame, renderAbort.signal);
      else diagnostics.counts.identicalFrames++;
      if (!this.active(session) || renderAbort.signal.aborted) return;
      if (!same) session.frame = frame;
      session.signature = signature; session.failures = 0;
      session.displayed = fix;
      session.renderedAt = this.now();
      session.retryAfter = 0;
      const changedZoom = this.state.zoom !== zoom;
      this.state.zoom = zoom;
      this.state.renderedBearing = bearing;
      session.renderedDirectionKnown = this.state.bearing !== null;
      this.state.applyingZoom = false;
      this.state.phase = 'tracking';
      this.state.issue = null;
      this.emit();
      if (zoom !== 'overview') this.savedZoom = zoom;
      if (changedZoom && zoom !== 'overview') void this.deps.saveZoom?.(zoom).catch(() => this.notice('倍率を保存できません。次回は既定の倍率で開始する場合があります。'));
    } catch (error) {
      if (this.active(session) && !isAbort(error)) {
        this.mapFailure(session, error, zoom);
      }
    } finally {
      session.abort.signal.removeEventListener('abort', abort);
      if (session.renderAbort === renderAbort) session.renderAbort = null;
      session.busy = false;
      if (this.active(session)) { if (!waitingForData) void this.pump(session); this.scheduleBlink(session); }
    }
  }

  private ensureMapData(session: Session, fix: Fix, zoom: number, bearing: number, target: Zoom): void {
    if (session.dataRequest && !session.dataRequest.signal.aborted) return;
    const job = new AbortController(), cancel = () => job.abort();
    session.dataRequest = job;
    session.abort.signal.addEventListener('abort', cancel, { once: true });
    void this.deps.renderer.ensureData!(fix, zoom, job.signal, bearing).catch(error => {
      if (this.active(session) && !job.signal.aborted && !isAbort(error)) this.mapFailure(session, error, target);
    }).finally(() => {
      session.abort.signal.removeEventListener('abort', cancel);
      if (session.dataRequest !== job) return;
      session.dataRequest = null;
      if (this.active(session)) { session.pending = this.state.fix; void this.pump(session); this.scheduleBlink(session); }
    });
  }

  private mapFailure(session: Session, error: unknown, zoom: Zoom): void {
    session.failures++;
    session.retryPaused = (error instanceof MapFetchError && !error.retryable)
      || (error instanceof AppError && error.kind !== 'map') || session.failures > 3;
    session.retryAfter = this.now() + [5000, 15000, 60000][Math.min(2, session.failures - 1)];
    session.pending = this.state.fix;
    if (zoom !== this.state.zoom) { session.failedZoom = zoom; session.targetZoom = this.state.zoom; }
    this.state.applyingZoom = false;
    this.fail(error);
  }

  private markerPhase(session: Session): boolean {
    return session.mode === 'test-image' || Math.floor(Math.max(0, this.now() - session.startedAt) / CONFIG.markerIntervalMs) % 2 === 0;
  }

  private async send(session: Session, frame: Frame, signal: AbortSignal): Promise<void> {
    if (!this.active(session) || signal.aborted) return;
    const markerVisible = this.markerPhase(session), started = this.now();
    const result = await this.deps.display.send(frame, signal, markerVisible);
    const elapsed = this.now() - started;
    session.ackMs = session.ackMs ? session.ackMs * 0.7 + elapsed * 0.3 : elapsed;
    diagnostics.motion.ackMs = Math.round(session.ackMs);
    diagnostics.motion.sendDelayMs = Math.max(0, started - (this.state.lastReceivedAt ?? started));
    if (!this.active(session) || signal.aborted) return;
    this.deps.onFrame(frame, session.mode, session.targetZoom);
    this.state.markerVisible = markerVisible;
    this.deps.onMarker?.(frame, markerVisible);
    this.state.sendResult = result === 'success' ? 'G2送信受付成功（表示は実機で確認）' : 'プレビューのみ（G2未送信）';
    if (result === 'success') this.state.lastSentAt = this.now();
  }

  private cancelBlink(session: Session): void {
    if (session.blink) clearTimeout(session.blink);
    session.blink = null;
  }

  private scheduleBlink(session: Session): void {
    if (this.suspended() || !this.active(session) || session.mode === 'test-image' || !session.frame || session.busy
      || session.blink || this.state.issue || this.state.stale) return;
    session.blink = setTimeout(() => {
      session.blink = null;
      void this.blink(session);
    }, this.markerPhase(session) !== this.state.markerVisible ? 0 : CONFIG.markerIntervalMs - Math.max(0, this.now() - session.startedAt) % CONFIG.markerIntervalMs);
  }

  private async blink(session: Session): Promise<void> {
    if (this.suspended() || !this.active(session) || !session.frame || session.busy || this.state.issue || this.state.stale) return;
    session.busy = true;
    const visible = this.markerPhase(session);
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

  async stop(showIntro = false): Promise<void> {
    let audioFailure: unknown;
    const audioCleanup = this.voice?.isActive ? this.voice.cancel(false).catch(error => { audioFailure = error; }) : Promise.resolve();
    this.state.search = null;
    if (this.state.zoom === 'overview') this.state.zoom = this.savedZoom;
    const generation = ++this.generation;
    this.terminate();
    this.cancelIntro();
    this.direction.reset();
    Object.assign(this.state, { running: false, phase: 'stopped', stale: false, applyingZoom: false, visible: false, bearing: null, renderedBearing: 0, view: 'blank' });
    this.emit();
    // Clear immediately; GPS cleanup may still be waiting on the native host.
    const hiding = this.deps.display.setVisible(false).then(() => {
      if (generation === this.generation && showIntro) this.beginIntro();
    }).catch(error => {
      if (generation === this.generation) this.fail(error);
    });
    this.searchSource = null;
    await Promise.all([this.cleanup, hiding, audioCleanup]);
    if (audioFailure) this.fail(new AppError('connection', audioFailure instanceof Error ? audioFailure.message : 'マイクの停止を確認できません。G2でMapPopを終了してください。'));
  }

  async retry(): Promise<void> {
    if (this.voice?.isActive) return;
    const session = this.session;
    if (!session || this.state.mode === 'test-image' || this.state.issue?.kind === 'location'
      || this.state.issue?.kind === 'permission' || this.state.issue?.kind === 'connection' || !this.state.fix) {
      await this.start(this.state.mode);
      return;
    }
    this.requestRender(session, session.failedZoom ?? this.state.zoom);
  }

  private requestRender(session: Session, zoom: Zoom): void {
    session.failures = 0; session.retryPaused = false;
    if (zoom === 'overview' && this.state.destination && this.state.fix) {
      session.overviewZoom = overviewZoom(this.state.fix, this.state.destination, this.state.orientation === 'travel' ? this.state.bearing ?? 0 : 0);
    }
    session.targetZoom = zoom;
    session.failedZoom = null;
    session.force = true;
    session.pending = this.state.fix;
    session.retryAfter = 0;
    session.renderAbort?.abort();
    session.dataRequest?.abort();
    if (session.timer) clearTimeout(session.timer);
    session.timer = null;
    this.state.applyingZoom = zoom !== this.state.zoom;
    this.emit();
    void this.pump(session);
  }

  async gesture(gesture: Gesture): Promise<void> {
    if (this.state.overlay) return;
    if (this.state.view === 'search') {
      if (gesture === 'double-tap') await this.voice?.cancel();
      else await this.voice?.gesture(gesture);
      return;
    }
    if (this.state.view === 'credits') {
      if (gesture === 'tap' || gesture === 'double-tap') await this.closeCredits();
      else {
        this.state.creditsPage = Math.max(0, Math.min(CREDIT_PAGES.length - 1, this.state.creditsPage + (gesture === 'up' ? -1 : 1)));
        await this.deps.display.setCredits(this.state.creditsPage);
        this.emit();
      }
      return;
    }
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
        if ((zoom !== this.state.zoom || zoom === 'overview') && this.session && this.state.fix) this.requestRender(this.session, zoom);
        else this.emit();
      } else if (this.state.visible) await this.stop(true);
      else await this.start(this.state.mode);
      return;
    }
    if (this.state.applyingZoom || !this.state.visible) return;
    if (!this.session?.frame || this.state.mode === 'test-image') return;
    if (this.state.zoomMenu !== null) {
      const levels = zoomLevels(this.state.destination !== null);
      const index = levels.indexOf(this.state.zoomMenu);
      this.state.zoomMenu = levels[Math.max(0, Math.min(levels.length - 1, index + (gesture === 'up' ? -1 : 1)))];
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
    this.state.view = 'scale';
    if (this.menuTimer) clearTimeout(this.menuTimer);
    this.menuTimer = setTimeout(() => { this.closeMenu(); this.emit(); }, CONFIG.zoomMenuTimeoutMs);
    void this.deps.display.setZoomMenu(this.state.zoomMenu, this.state.destination !== null).catch(error => this.fail(error));
    this.emit();
  }

  private closeMenu(): void {
    if (this.state.view === 'scale') this.state.view = 'map';
    if (this.menuTimer) clearTimeout(this.menuTimer);
    this.menuTimer = null;
    this.firstScrollAt = null;
    if (this.state.zoomMenu !== null) {
      this.state.zoomMenu = null;
      void this.deps.display.setZoomMenu(null).catch(error => console.warn('[MapPop] Close zoom menu:', error));
    }
  }

  async openSearch(text?: string): Promise<void> {
    if (!this.voice) throw new Error('音声検索が設定されていません。');
    if (this.state.view === 'search') { if (text !== undefined) await this.voice.submitText(text); return; }
    this.searchReturn = { visible: this.state.visible, introStartedAt: this.introStartedAt };
    this.state.search = { ...this.voice.state, stage: 'preparing', query: '', message: '準備しています' };
    this.closeMenu();
    this.state.view = 'search'; this.state.running = true;
    if (this.session) {
      this.session.renderAbort?.abort(); this.session.dataRequest?.abort(); this.cancelBlink(this.session);
      this.session.pending = this.state.fix;
    }
    this.emit();
    if (text === undefined) await this.voice.start();
    else await this.voice.submitText(text);
  }

  async submitText(text: string): Promise<void> { await this.openSearch(text); }
  async selectSearchResult(id: string): Promise<void> {
    const place = this.state.search?.places.find(p => p.id === id);
    if (place) await this.voice?.select(place);
  }
  async cancelSearch(): Promise<void> { await this.voice?.cancel(); }

  private async currentForSearch(signal: AbortSignal): Promise<Fix> {
    const session = this.session;
    const source = session?.source ?? (this.searchSource ??= this.deps.sourceFor(this.state.mode === 'test-image' ? 'real' : this.state.mode));
    const fix = await source.requestCurrent(signal);
    if (signal.aborted || !this.searchActive()) throw new DOMException('処理を停止しました', 'AbortError');
    if (session && this.active(session)) this.receive(session, fix);
    else { this.state.fix = normalizeFix(fix, this.now()); this.state.lastReceivedAt = this.now(); this.state.stale = false; this.emit(); }
    return fix;
  }

  private async closeSearch(): Promise<void> {
    const previous = this.searchReturn;
    this.searchReturn = null; this.state.search = null;
    if (previous?.visible && this.session) {
      this.state.view = 'map'; this.state.visible = true;
      await this.deps.display.setVisible(true);
      await this.restoreScreen(true);
    } else {
      this.state.view = 'blank';
      await this.stop();
      if (previous?.introStartedAt !== null && previous?.introStartedAt !== undefined && this.now() - previous.introStartedAt < CONFIG.introDurationMs) this.beginIntro(previous.introStartedAt);
    }
    this.emit();
  }

  async selectDestination(destination: Destination): Promise<void> {
    if (!validDestination(destination)) throw new Error('目的地の位置情報が無効です。');
    this.restoreDestination(destination);
    this.state.search = null; this.searchReturn = null; this.state.view = 'map'; this.state.visible = true;
    void this.deps.saveDestination?.(destination).catch(() => this.notice('目的地を保存できません。'));
    if (!this.session) {
      const seed = this.state.fix && freshFix(this.state.fix, this.state.lastReceivedAt, this.now()) ? this.state.fix : undefined;
      this.searchSource = null;
      await this.start(this.state.mode === 'test-image' ? 'real' : this.state.mode, { seed, overview: true });
      return;
    }
    await this.deps.display.setVisible(true);
    if (this.session && this.state.fix && !freshFix(this.state.fix, this.state.lastReceivedAt, this.now())) {
      const session = this.session;
      session.needsRestore = !!session.frame; void this.pump(session);
      const fix = await session.source!.requestCurrent(session.abort.signal);
      if (!this.active(session)) return;
      this.receive(session, fix);
    }
    if (this.session && this.state.fix) {
      this.session.needsRestore = false;
      this.requestRender(this.session, 'overview');
    }
    this.emit();
  }

  async clearDestination(): Promise<void> {
    this.restoreDestination(null);
    void this.deps.saveDestination?.(null).catch(() => this.notice('目的地を解除した状態を保存できません。'));
    if (this.state.visible && this.session) {
      await this.deps.display.setVisible(true);
      this.requestRender(this.session, this.state.zoom === 'overview' ? this.savedZoom : this.state.zoom);
    } else {
      await this.deps.display.setVisible(false);
      await this.deps.display.setIntro(this.state.introVisible);
    }
    this.emit();
  }

  setSpeechRecognizer(recognizer: SpeechRecognizer): void { this.voice?.setRecognizer(recognizer); }

  async resume(): Promise<void> {
    if (!this.state.running || this.state.mode !== 'real' || this.state.view === 'search' || this.state.overlay) return;
    const session = this.session;
    if (!session || !session.source) return;
    const last = session.source.lastStreamAt ?? this.state.lastReceivedAt ?? session.startedAt;
    if (!this.state.issue && this.now() - last < CONFIG.staleAfterMs) return;
    const previous = session.source;
    // Restart only the subscription; keep the frame, scale and bearing.
    session.source = null;
    const stopping = previous.stop();
    this.cleanup = Promise.all([this.cleanup, stopping]).then(() => undefined).catch(error => {
      this.notice(`位置購読の停止を確認できません。G2でMapPopを開き直してください（${error instanceof Error ? error.message : '停止失敗'}）。`);
    });
    await stopping;
    if (!this.active(session)) return;
    const source = this.deps.sourceFor('real'); session.source = source;
    await source.start(fix => this.receive(session, fix), error => { if (this.active(session)) this.fail(error); });
  }
}
