import { AppLocationAccuracy } from '@evenrealities/even_hub_sdk';
import type { EvenAppBridge } from '@evenrealities/even_hub_sdk';
import { CONFIG, MOCK_ORIGIN } from './config';
import { withTimeout } from './async';
import { validFix } from './geo';
import { AppError } from './types';
import type { Fix, LocationSource } from './types';

export function locationError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const object = error as { code?: unknown; message?: unknown } | null;
  const message = typeof object?.message === 'string' ? object.message : String(error);
  if (object?.code === 1 || /permission|denied|not.?authorized|権限/i.test(message)) {
    return new AppError('permission', '位置情報の権限がありません。iPhoneの設定でEven Appの位置情報を許可してください。');
  }
  return new AppError('location', `位置を取得できません。屋外で再試行し、Even Appの位置情報設定を確認してください（${message}）。`);
}

const uncertainBridges = new WeakSet<EvenAppBridge>();

export class RealLocationSource implements LocationSource {
  private stopped = false;
  private unsubscribe: (() => void) | null = null;
  private starting: Promise<boolean> | null = null;

  constructor(private readonly bridge: EvenAppBridge | null) {}

  async start(onFix: (fix: Fix) => void, onError: (error: unknown) => void): Promise<void> {
    const bridge = this.bridge;
    if (!bridge) throw new AppError('connection', '実位置はEven App内で取得します。G2と接続したEven Appから開いてください。');
    if (uncertainBridges.has(bridge)) throw new AppError('location', '位置購読の状態を確認できません。Even AppでMapPopを終了して開き直してください。');
    let received = false;
    const emit = (fix: Fix) => {
      if (this.stopped) return;
      if (!validFix(fix)) { onError(new AppError('location', '無効な位置情報を受信しました。')); return; }
      received = true;
      onFix(fix);
    };
    this.unsubscribe = bridge.onAppLocationChanged(emit);
    try {
      this.starting = bridge.startAppLocationUpdates({ accuracy: AppLocationAccuracy.High, intervalMs: 1000, distanceFilter: 0 });
      const started = await withTimeout(this.starting, CONFIG.locationTimeoutMs, '位置購読の開始がタイムアウトしました。');
      if (this.stopped) return;
      if (!started) throw new Error('位置購読を開始できませんでした');
      const fix = await withTimeout(bridge.getAppLocation({ accuracy: AppLocationAccuracy.High, timeoutMs: CONFIG.locationTimeoutMs }),
        CONFIG.locationTimeoutMs + 1000, '測位がタイムアウトしました');
      if (this.stopped) return;
      // A stream fix is newer than the in-flight one-shot response.
      if (!received) {
        if (fix) emit(fix);
        else onError(new AppError('location', '位置を取得できません。屋外で再試行し、Even Appの位置情報設定を確認してください。'));
      }
    } catch (error) {
      if (!this.stopped && !received) onError(locationError(error));
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (!this.bridge || !this.starting) return;
    const bridge = this.bridge;
    try {
      // Finish start/stop in order before permitting another native subscription.
      await withTimeout(this.starting.catch(() => false), CONFIG.locationTimeoutMs, '位置購読の開始結果が不明です。');
      const stopped = await withTimeout(bridge.stopAppLocationUpdates(), CONFIG.locationTimeoutMs, '位置購読の停止がタイムアウトしました。');
      if (!stopped) throw new Error('位置購読の停止に失敗しました');
    } catch (error) {
      uncertainBridges.add(bridge);
      // Compensate for a very late native start; another start is blocked above.
      void this.starting.then(() => bridge.stopAppLocationUpdates()).catch(() => undefined);
      throw error;
    }
  }
}

export class MockLocationSource implements LocationSource {
  private timer: ReturnType<typeof setInterval> | null = null;
  constructor(private readonly walking: boolean) {}

  async start(onFix: (fix: Fix) => void): Promise<void> {
    let step = 0;
    const emit = () => {
      onFix({ latitude: MOCK_ORIGIN.latitude + (this.walking ? step * 0.000012 : 0),
        longitude: MOCK_ORIGIN.longitude, accuracy: 5, timestamp: Date.now() });
      step++;
    };
    emit();
    this.timer = setInterval(emit, 1000);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
