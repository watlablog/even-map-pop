import {
  waitForEvenAppBridge, CreateStartUpPageContainer, ImageRawDataUpdate,
  TextContainerUpgrade, OsEventTypeList, StartUpPageCreateResult, ImageRawDataUpdateResult,
  TextContainerProperty, ImageContainerProperty,
} from '@evenrealities/even_hub_sdk';
import type { EvenAppBridge, EvenHubEvent } from '@evenrealities/even_hub_sdk';
import { CONFIG, TILE_PROVIDER } from './config';
import { SerialQueue, withTimeout, abortError } from './async';
import { AppError } from './types';
import type { Connection, Display, Frame, Mode } from './types';

declare global {
  interface Window {
    flutter_inappwebview?: { callHandler: (...args: unknown[]) => Promise<unknown> };
    __mappopPageCreated?: boolean;
  }
}

export class GlassesDisplay implements Display {
  private bridge: EvenAppBridge | null = null;
  private images = new SerialQueue();
  private text = new SerialQueue();
  private imageTimedOut = false;
  private unsubscribers: (() => void)[] = [];
  private connection: Connection = 'connecting';
  private mode: Mode = 'test-image';
  private statusText = '';

  constructor(
    private readonly onConnection: (value: Connection) => void,
    private readonly onExit: () => void,
    private readonly onResume: () => void,
  ) {}

  get appBridge(): EvenAppBridge | null { return this.connection === 'connected' ? this.bridge : null; }

  private setConnection(value: Connection): void {
    this.connection = value;
    this.onConnection(value);
  }

  async connect(): Promise<void> {
    this.setConnection('connecting');
    try {
      // Simulator and Even App inject the same host bridge before application startup.
      // An ordinary browser is explicitly a preview, never a fake successful G2 send.
      if (!window.flutter_inappwebview?.callHandler) {
        await new Promise(resolve => setTimeout(resolve, 350));
        if (!window.flutter_inappwebview?.callHandler) {
          this.setConnection('preview');
          return;
        }
      }
      const bridge = await withTimeout(waitForEvenAppBridge(), CONFIG.bridgeTimeoutMs, 'Even Appとの接続がタイムアウトしました。');
      this.bridge = bridge;
      if (!window.__mappopPageCreated) {
        const result = await withTimeout(bridge.createStartUpPageContainer(new CreateStartUpPageContainer({
          containerTotalNum: 5,
          textObject: [
            new TextContainerProperty({ containerID: 1, containerName: 'events', xPosition: 0, yPosition: 0, width: 576, height: 288,
              content: ' ', isEventCapture: 1, zOrderIndex: 1, paddingLength: 0 }),
            new TextContainerProperty({ containerID: 3, containerName: 'title', xPosition: 16, yPosition: 8, width: 544, height: 32,
              content: 'MapPop · TEST IMAGE', isEventCapture: 0, zOrderIndex: 3, paddingLength: 0 }),
            new TextContainerProperty({ containerID: 4, containerName: 'status', xPosition: 16, yPosition: 204, width: 544, height: 32,
              content: 'Ready', isEventCapture: 0, zOrderIndex: 4, paddingLength: 0 }),
            new TextContainerProperty({ containerID: 5, containerName: 'credit', xPosition: 16, yPosition: 248, width: 544, height: 32,
              content: ' ', isEventCapture: 0, zOrderIndex: 5, paddingLength: 0 }),
          ],
          imageObject: [new ImageContainerProperty({ containerID: 2, containerName: 'map', xPosition: 144, yPosition: 52,
            width: CONFIG.width, height: CONFIG.height, zOrderIndex: 2 })],
        })), CONFIG.bridgeTimeoutMs, 'G2画面の作成がタイムアウトしました。アプリを開き直してください。');
        if (result !== StartUpPageCreateResult.success) throw new Error(`画面作成: ${result}`);
        window.__mappopPageCreated = true;
      }
      this.unsubscribers.splice(0).forEach(unsubscribe => unsubscribe());
      this.unsubscribers.push(bridge.onEvenHubEvent(event => this.handleEvent(event)));
      this.setConnection('connected');
    } catch (error) {
      this.setConnection('error');
      throw new AppError('connection', error instanceof Error ? error.message : 'Even Appに接続できません。');
    }
  }

  setMode(mode: Mode): void { this.mode = mode; }

  async send(frame: Frame, signal: AbortSignal): Promise<'success' | 'preview'> {
    return this.images.run(async () => {
      if (this.connection === 'preview') return 'preview';
      const bridge = this.appBridge;
      if (!bridge) throw new AppError('connection', 'G2に接続されていません。接続を再確認してください。');
      if (this.imageTimedOut) throw new AppError('image', '画像送信の応答がありません。Even AppでMapPopを終了して開き直してください。');
      const nativeSend = bridge.updateImageRawData(new ImageRawDataUpdate({
        containerID: 2, containerName: 'map', imageData: frame.bytes,
      }));
      let result: ImageRawDataUpdateResult;
      try {
        result = await withTimeout(nativeSend, CONFIG.imageTimeoutMs, '画像送信がタイムアウトしました。');
      } catch (error) {
        // Native sends cannot be cancelled. Block future sends after an uncertain
        // result so that a timeout never creates concurrent native image calls.
        this.imageTimedOut = true;
        throw new AppError('image', `${error instanceof Error ? error.message : '画像送信失敗'} アプリを開き直してください。`);
      }
      if (signal.aborted) throw abortError();
      if (result !== ImageRawDataUpdateResult.success) throw new AppError('image', `G2画像送信: ${result}。再試行してください。`);
      await this.text.run(async () => {
        await this.upgrade(3, 'title', this.mode.startsWith('mock') ? 'MapPop · モック / MOCK'
          : frame.kind === 'test' ? 'MapPop · TEST IMAGE' : 'MapPop · N ↑');
        await this.upgrade(5, 'credit', frame.kind === 'map' ? TILE_PROVIDER.attribution : ' ');
      }, signal);
      return 'success';
    }, signal);
  }

  async status(text: string): Promise<void> {
    if (text === this.statusText) return;
    this.statusText = text;
    if (!this.appBridge) return;
    await this.text.run(() => this.upgrade(4, 'status', text));
  }

  private async upgrade(id: number, name: string, content: string): Promise<void> {
    if (!this.bridge) return;
    const upgraded = await withTimeout(this.bridge.textContainerUpgrade(new TextContainerUpgrade({
      containerID: id, containerName: name, content,
    })), CONFIG.bridgeTimeoutMs, 'G2の状態表示を更新できません。');
    if (!upgraded) throw new AppError('image', `G2の${name === 'credit' ? '出典' : 'テキスト'}表示を更新できません。再試行してください。`);
  }

  private handleEvent(event: EvenHubEvent): void {
    const sys = event.sysEvent?.eventType;
    const text = event.textEvent?.eventType;
    if (sys === OsEventTypeList.SYSTEM_EXIT_EVENT || sys === OsEventTypeList.ABNORMAL_EXIT_EVENT) {
      this.onExit();
    } else if (sys === OsEventTypeList.FOREGROUND_ENTER_EVENT) {
      this.onResume();
    } else if (sys === OsEventTypeList.DOUBLE_CLICK_EVENT || text === OsEventTypeList.DOUBLE_CLICK_EVENT) {
      void this.bridge?.shutDownPageContainer(1).catch(error => console.warn('[MapPop] Exit dialog:', error));
    }
  }

  dispose(): void {
    this.unsubscribers.splice(0).forEach(unsubscribe => unsubscribe());
  }
}
