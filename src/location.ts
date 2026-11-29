import { AppLocationAccuracy } from '@evenrealities/even_hub_sdk';
import type { EvenAppBridge } from '@evenrealities/even_hub_sdk';
import { CONFIG, MOCK_ORIGIN } from './config';
import { abortable, isAbort, withTimeout, abortError } from './async';
import { validFix } from './geo';
import { AppError } from './types';
import type { Fix, LocationSource } from './types';
import { diagnostics } from './diagnostics';

export function normalizeFix(input: Fix, now = Date.now()): Fix {
  if (!validFix(input)) throw new AppError('location', '無効な位置情報を受信しました。もう一度取得してください。');
  const fix: Fix = { latitude: input.latitude, longitude: input.longitude };
  if (Number.isFinite(input.accuracy) && input.accuracy! >= 0) fix.accuracy = input.accuracy;
  if (Number.isFinite(input.heading) && input.heading! >= 0 && input.heading! < 360) fix.heading = input.heading;
  if (Number.isFinite(input.speed) && input.speed! >= 0) fix.speed = input.speed;
  let timestamp = input.timestamp;
  if (Number.isFinite(timestamp) && timestamp! >= 1e9 && timestamp! < 1e11) timestamp! *= 1000;
  if (Number.isFinite(timestamp) && timestamp! > 0 && timestamp! <= now + 5000) fix.timestamp = timestamp;
  return fix;
}
export function freshFix(fix: Fix, receivedAt: number | null, now = Date.now()): boolean {
  return receivedAt !== null && now - receivedAt <= 15000 && (fix.timestamp === undefined || now - fix.timestamp <= 15000);
}
export function locationError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const object = error as { code?: unknown; message?: unknown } | null;
  const message = typeof object?.message === 'string' ? object.message : String(error);
  if (object?.code === 1 || /permission|denied|not.?authorized|権限/i.test(message)) {
    return new AppError('permission', '位置情報の権限がありません。Even Appの位置情報設定を確認してください。');
  }
  return new AppError('location', /タイムアウト|応答が不明/.test(message) ? message
    : '位置取得の応答を確認できません。接続を確認して、もう一度取得してください。');
}

const uncertainBridges = new WeakSet<EvenAppBridge>();
interface Request { promise: Promise<Fix>; startedAt: number }
// Keep the actual native promise until it settles, even after caller cancellation.
const requests = new WeakMap<EvenAppBridge, Request>();
function requestNative(bridge: EvenAppBridge, deadlineAt: number): Promise<Fix> {
  let request = requests.get(bridge);
  if (request && Date.now() - request.startedAt >= 11000) throw new AppError('location', '前回の位置取得の応答が不明です。G2でMapPopを終了して開き直してください。');
  if (!request) {
    diagnostics.counts.locationRequests++; diagnostics.location.request = '取得中';
    const startedAt = Date.now();
    const promise = bridge.getAppLocation({ accuracy: AppLocationAccuracy.High,
      timeoutMs: Math.max(1, Math.min(CONFIG.locationTimeoutMs, deadlineAt - startedAt - 1000)) }).then(value => {
      if (!value) throw new AppError('location', '現在地を取得できませんでした。「もう一度検索」で再取得できます。');
      const fix = normalizeFix(value);
      if (!freshFix(fix, Date.now())) throw new AppError('location', '古い位置が返されました。もう一度現在地を取得してください。');
      diagnostics.location.request = '完了'; return fix;
    }).catch(error => { diagnostics.location.request = '失敗'; throw locationError(error); });
    request = { promise, startedAt }; requests.set(bridge, request);
    const current = request;
    void promise.finally(() => { if (requests.get(bridge) === current) requests.delete(bridge); }).catch(() => undefined);
  }
  return request.promise;
}

export class RealLocationSource implements LocationSource {
  private stopped = false;
  private unsubscribe: (() => void) | null = null;
  private starting: Promise<boolean> | null = null;
  private stopping: Promise<void> | null = null;
  private startup = new AbortController();
  lastStreamAt: number | null = null;
  constructor(private readonly bridge: EvenAppBridge | null) {}

  async requestCurrent(signal: AbortSignal, deadlineAt = Date.now() + 11000): Promise<Fix> {
    if (signal.aborted) throw abortError();
    const bridge = this.bridge;
    if (!bridge) throw new AppError('connection', '位置の再取得は、G2と接続したEven Appから実行してください。');
    const started = Date.now();
    if (deadlineAt <= started) throw new AppError('location', '現在地の取得がタイムアウトしました。もう一度取得してください。');
    let unsubscribe = () => undefined as void, issued = false;
    const pushed = new Promise<Fix>(resolve => {
      unsubscribe = bridge.onAppLocationChanged(value => {
        if (!issued) return;
        try { const fix = normalizeFix(value); if (fix.timestamp !== undefined && freshFix(fix, Date.now())) resolve(fix); }
        catch { diagnostics.counts.rejectedFixes++; }
      });
    });
    try {
      const native = requestNative(bridge, deadlineAt);
      issued = true;
      const fix = await withTimeout(Promise.race([native, pushed]), deadlineAt - started,
        '現在地の再取得がタイムアウトしました。もう一度取得してください。', signal);
      diagnostics.location.method = '明示再取得'; diagnostics.location.elapsedMs = Date.now() - started;
      diagnostics.location.receivedAt = Date.now(); diagnostics.location.measuredAt = fix.timestamp ?? null;
      return fix;
    } catch (error) { if (isAbort(error)) throw error; if (requests.has(bridge)) diagnostics.location.request = '応答未確認'; throw locationError(error); }
    finally { unsubscribe(); }
  }

  async start(onFix: (fix: Fix) => void, onError: (error: unknown) => void, seed?: Fix): Promise<void> {
    const bridge = this.bridge;
    if (!bridge) throw new AppError('connection', '実位置はEven App内で取得します。G2と接続したEven Appから開いてください。');
    if (uncertainBridges.has(bridge)) throw new AppError('location', '位置購読の状態が不明です。G2でMapPopを終了して開き直してください。');
    if (this.starting) return;
    const deadline = Date.now() + 11000;
    let received = !!seed && freshFix(seed, Date.now());
    this.unsubscribe = bridge.onAppLocationChanged(value => {
      if (this.stopped) return;
      try {
        const fix = normalizeFix(value); this.lastStreamAt = Date.now();
        received ||= freshFix(fix, this.lastStreamAt);
        diagnostics.location.method = '継続購読'; diagnostics.location.receivedAt = this.lastStreamAt;
        diagnostics.location.measuredAt = fix.timestamp ?? null;
        onFix(fix);
      } catch (error) { diagnostics.counts.rejectedFixes++; onError(locationError(error)); }
    });
    try {
      diagnostics.counts.watchStarts++; diagnostics.location.watch = '開始中';
      this.starting = bridge.startAppLocationUpdates({ accuracy: AppLocationAccuracy.High, intervalMs: 1000, distanceFilter: 0 });
      const started = await withTimeout(this.starting, Math.min(CONFIG.locationTimeoutMs, deadline - Date.now()), '位置購読の開始がタイムアウトしました。', this.startup.signal);
      if (this.stopped) return;
      if (!started) throw new Error('位置購読を開始できませんでした');
      diagnostics.location.watch = '購読中';
      if (!received) {
        const fix = await this.requestCurrent(this.startup.signal, deadline);
        if (!this.stopped && !received) onFix(fix);
      }
    } catch (error) { if (!this.stopped && !isAbort(error)) onError(locationError(error)); }
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopped = true; this.startup.abort(); this.unsubscribe?.(); this.unsubscribe = null;
    if (!this.bridge || !this.starting) return;
    const bridge = this.bridge;
    this.stopping = (async () => {
      try {
        diagnostics.location.watch = '停止中';
        await withTimeout(this.starting!.catch(() => false), CONFIG.locationTimeoutMs, '位置購読の開始結果が不明です。');
        diagnostics.counts.watchStops++;
        const stopped = await withTimeout(bridge.stopAppLocationUpdates(), CONFIG.locationTimeoutMs, '位置購読の停止がタイムアウトしました。');
        if (!stopped) throw new Error('位置購読の停止に失敗しました');
        diagnostics.location.watch = '停止';
      } catch (error) {
        uncertainBridges.add(bridge); diagnostics.location.watch = '停止未確認';
        void this.starting!.then(() => bridge.stopAppLocationUpdates()).catch(() => undefined);
        throw error;
      }
    })();
    return this.stopping;
  }
}

export class MockLocationSource implements LocationSource {
  private timer: ReturnType<typeof setInterval> | null = null;
  private step = 0;
  lastStreamAt: number | null = null;
  constructor(private readonly walking: boolean) {}
  private fix(): Fix { return { latitude: MOCK_ORIGIN.latitude + (this.walking ? this.step * 0.000012 : 0),
    longitude: MOCK_ORIGIN.longitude, accuracy: 5, timestamp: Date.now() }; }
  async requestCurrent(signal: AbortSignal): Promise<Fix> { return abortable(Promise.resolve(this.fix()), signal); }
  async start(onFix: (fix: Fix) => void): Promise<void> {
    const emit = () => { this.lastStreamAt = Date.now(); onFix(this.fix()); this.step++; };
    emit(); this.timer = setInterval(emit, 1000);
  }
  async stop(): Promise<void> { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
