import {
  waitForEvenAppBridge, CreateStartUpPageContainer, RebuildPageContainer, ImageRawDataUpdate,
  TextContainerUpgrade, OsEventTypeList, StartUpPageCreateResult, ImageRawDataUpdateResult,
  TextContainerProperty, ImageContainerProperty,
} from '@evenrealities/even_hub_sdk';
import type { EvenAppBridge, EvenHubEvent } from '@evenrealities/even_hub_sdk';
import { CONFIG, TILE_PROVIDER, ZOOM_LEVELS, zoomLabel } from './config';
import { SerialQueue, withTimeout, abortError } from './async';
import { AppError } from './types';
import type { Connection, Display, Frame, Gesture, MarkerImage, Mode } from './types';

declare global {
  interface Window {
    flutter_inappwebview?: { callHandler: (...args: unknown[]) => Promise<unknown> };
    __mappopPageCreated?: boolean;
    __mappopLayoutVersion?: number;
  }
}

// Normalize exactly one envelope, and only default a missing enum to CLICK when
// an envelope exists. Protobuf omits the zero-valued single-tap enum.
export function gestureFromEvent(event: EvenHubEvent): Gesture | null {
  const envelope = event.textEvent ?? event.listEvent ?? event.sysEvent;
  if (!envelope) return null;
  switch (envelope.eventType ?? OsEventTypeList.CLICK_EVENT) {
    case OsEventTypeList.CLICK_EVENT: return 'tap';
    case OsEventTypeList.DOUBLE_CLICK_EVENT: return 'double-tap';
    case OsEventTypeList.SCROLL_TOP_EVENT: return 'up';
    case OsEventTypeList.SCROLL_BOTTOM_EVENT: return 'down';
    default: return null;
  }
}

export class GlassesDisplay implements Display {
  private bridge: EvenAppBridge | null = null;
  private images = new SerialQueue();
  private text = new SerialQueue();
  private storage = new SerialQueue();
  private imageTimedOut = false;
  private unsubscribers: (() => void)[] = [];
  private connection: Connection = 'connecting';
  private mode: Mode = 'real';
  private textContents = new Map<number, string>();
  private menuRevision = 0;
  private disposed = false;

  constructor(
    private readonly onConnection: (value: Connection) => void,
    private readonly onExit: () => void,
    private readonly onResume: () => void,
    private readonly onGesture: (gesture: Gesture) => void = () => undefined,
  ) {}

  get appBridge(): EvenAppBridge | null { return this.connection === 'connected' ? this.bridge : null; }

  private setConnection(value: Connection): void { this.connection = value; this.onConnection(value); }

  async connect(): Promise<void> {
    this.disposed = false;
    this.setConnection('connecting');
    try {
      if (!window.flutter_inappwebview?.callHandler) {
        await new Promise(resolve => setTimeout(resolve, 350));
        if (!window.flutter_inappwebview?.callHandler) { this.setConnection('preview'); return; }
      }
      const bridge = await withTimeout(waitForEvenAppBridge(), CONFIG.bridgeTimeoutMs, 'Even Appとの接続がタイムアウトしました。');
      this.bridge = bridge;
      const layout = {
        containerTotalNum: 7,
        textObject: [
          new TextContainerProperty({ containerID: 1, containerName: 'events', xPosition: 0, yPosition: 0, width: 576, height: 288,
            content: ' ', isEventCapture: 1, zOrderIndex: 1, paddingLength: 0 }),
          new TextContainerProperty({ containerID: 3, containerName: 'title', xPosition: 16, yPosition: 8, width: 544, height: 32,
            content: 'MapPop · N ↑', isEventCapture: 0, zOrderIndex: 3, paddingLength: 0 }),
          new TextContainerProperty({ containerID: 4, containerName: 'status', xPosition: 16, yPosition: 204, width: 544, height: 32,
            content: '測位待ち', isEventCapture: 0, zOrderIndex: 4, paddingLength: 0 }),
          new TextContainerProperty({ containerID: 5, containerName: 'credit', xPosition: 16, yPosition: 248, width: 544, height: 32,
            content: ' ', isEventCapture: 0, zOrderIndex: 5, paddingLength: 0 }),
          new TextContainerProperty({ containerID: 7, containerName: 'zoomChoices', xPosition: 8, yPosition: 44, width: 128, height: 156,
            content: ' ', isEventCapture: 0, zOrderIndex: 6, paddingLength: 0 }),
        ],
        imageObject: [
          new ImageContainerProperty({ containerID: 2, containerName: 'map', xPosition: 144, yPosition: 52,
            width: CONFIG.width, height: CONFIG.height, zOrderIndex: 2 }),
          new ImageContainerProperty({ containerID: 6, containerName: 'marker', xPosition: 288 - CONFIG.markerSize / 2,
            yPosition: 124 - CONFIG.markerSize / 2, width: CONFIG.markerSize, height: CONFIG.markerSize, zOrderIndex: 7 }),
        ],
      };
      if (!window.__mappopPageCreated) {
        const result = await withTimeout(bridge.createStartUpPageContainer(new CreateStartUpPageContainer(layout)),
          CONFIG.bridgeTimeoutMs, 'G2画面の作成がタイムアウトしました。終了して開き直してください。');
        if (result !== StartUpPageCreateResult.success) throw new Error(`画面作成: ${result}`);
        window.__mappopPageCreated = true;
      } else if (window.__mappopLayoutVersion !== 2) {
        const rebuilt = await withTimeout(bridge.rebuildPageContainer(new RebuildPageContainer(layout)),
          CONFIG.bridgeTimeoutMs, 'G2画面を更新できません。終了して開き直してください。');
        if (!rebuilt) throw new Error('G2画面を更新できません。終了して開き直してください。');
      }
      window.__mappopLayoutVersion = 2;
      this.textContents.clear();
      this.unsubscribers.splice(0).forEach(unsubscribe => unsubscribe());
      this.unsubscribers.push(bridge.onEvenHubEvent(event => this.handleEvent(event)));
      this.setConnection('connected');
    } catch (error) {
      this.setConnection('error');
      throw new AppError('connection', error instanceof Error ? error.message : 'Even Appに接続できません。');
    }
  }

  setMode(mode: Mode): void { this.mode = mode; }

  async send(frame: Frame, signal: AbortSignal, markerVisible = true): Promise<'success' | 'preview'> {
    return this.images.run(async () => {
      if (this.connection === 'preview') return 'preview';
      await this.nativeImage(2, 'map', frame.bytes, signal);
      await this.nativeImage(6, 'marker', frame.marker[markerVisible ? 'on' : 'off'].bytes, signal);
      await this.text.run(async () => {
        if (signal.aborted) throw abortError();
        await this.upgrade(3, 'title', this.mode.startsWith('mock') ? 'MapPop · モック / MOCK'
          : frame.kind === 'test' ? 'MapPop · TEST IMAGE' : 'MapPop · N ↑');
        if (signal.aborted) throw abortError();
        await this.upgrade(5, 'credit', frame.kind === 'map' ? TILE_PROVIDER.attribution : ' ');
      }, signal);
      return 'success';
    }, signal);
  }

  async sendMarker(marker: MarkerImage, signal: AbortSignal): Promise<'success' | 'preview'> {
    return this.images.run(async () => {
      if (this.connection === 'preview') return 'preview';
      await this.nativeImage(6, 'marker', marker.bytes, signal);
      return 'success';
    }, signal);
  }

  private async nativeImage(id: number, name: string, bytes: Uint8Array, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw abortError();
    const bridge = this.appBridge;
    if (!bridge) throw new AppError('connection', 'G2に接続されていません。終了して開き直してください。');
    if (this.imageTimedOut) throw new AppError('image', '画像送信の応答がありません。G2で終了し、MapPopを開き直してください。');
    const nativeSend = bridge.updateImageRawData(new ImageRawDataUpdate({ containerID: id, containerName: name, imageData: bytes }));
    let result: ImageRawDataUpdateResult;
    try { result = await withTimeout(nativeSend, CONFIG.imageTimeoutMs, '画像送信がタイムアウトしました。'); }
    catch (error) {
      // Cancellation cannot interrupt native I/O. An uncertain result blocks all
      // following image calls, preventing overlapping map and marker sends.
      this.imageTimedOut = true;
      throw new AppError('image', `${error instanceof Error ? error.message : '画像送信失敗'} 終了して開き直してください。`);
    }
    if (signal.aborted) throw abortError();
    if (result !== ImageRawDataUpdateResult.success) throw new AppError('image', `G2画像送信: ${result}。タップで再試行してください。`);
  }

  async setZoomMenu(zoom: number | null): Promise<void> {
    const revision = ++this.menuRevision;
    const content = zoom === null ? ' ' : ZOOM_LEVELS.map(level => `${level === zoom ? '>' : ' '} ${zoomLabel(level)}`).join('\n');
    await this.text.run(async () => {
      if (revision !== this.menuRevision || this.disposed) return;
      await this.upgrade(7, 'zoomChoices', content);
    });
  }

  async status(content: string): Promise<void> {
    if (!this.appBridge || this.disposed) return;
    await this.text.run(() => this.upgrade(4, 'status', content));
  }

  private async upgrade(id: number, name: string, content: string): Promise<void> {
    if (!this.appBridge || this.disposed || this.textContents.get(id) === content) return;
    const upgraded = await withTimeout(this.bridge!.textContainerUpgrade(new TextContainerUpgrade({
      containerID: id, containerName: name, content,
    })), CONFIG.bridgeTimeoutMs, 'G2の状態表示を更新できません。');
    if (!upgraded) throw new AppError('image', `G2の${name === 'credit' ? '出典' : 'テキスト'}表示を更新できません。タップで再試行してください。`);
    this.textContents.set(id, content);
  }

  async restoreZoom(): Promise<number | null> {
    const value = this.appBridge ? await withTimeout(this.appBridge.getLocalStorage('mappop.zoom'), CONFIG.bridgeTimeoutMs, '倍率を読み込めません。')
      : localStorage.getItem('mappop.zoom');
    const zoom = value === null ? NaN : Number(value);
    return ZOOM_LEVELS.includes(zoom) ? zoom : null;
  }

  async saveZoom(zoom: number): Promise<void> {
    await this.storage.run(async () => {
      if (this.appBridge) {
        const saved = await withTimeout(this.appBridge.setLocalStorage('mappop.zoom', String(zoom)), CONFIG.bridgeTimeoutMs, '倍率を保存できません。');
        if (!saved) throw new Error('倍率を保存できません。');
      } else localStorage.setItem('mappop.zoom', String(zoom));
    });
  }

  async requestExit(): Promise<void> {
    if (this.appBridge) await this.appBridge.shutDownPageContainer(1);
  }

  private handleEvent(event: EvenHubEvent): void {
    const sys = event.sysEvent?.eventType;
    if (sys === OsEventTypeList.SYSTEM_EXIT_EVENT || sys === OsEventTypeList.ABNORMAL_EXIT_EVENT) { this.onExit(); return; }
    if (sys === OsEventTypeList.FOREGROUND_ENTER_EVENT) { this.onResume(); return; }
    const gesture = gestureFromEvent(event);
    if (gesture) this.onGesture(gesture);
  }

  dispose(): void {
    this.disposed = true;
    this.menuRevision++;
    this.unsubscribers.splice(0).forEach(unsubscribe => unsubscribe());
  }
}
