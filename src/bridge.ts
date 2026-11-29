import { isSpeechModel } from './speech';
import type { SpeechModel } from './speech';
import {
  waitForEvenAppBridge, CreateStartUpPageContainer, RebuildPageContainer, ImageRawDataUpdate,
  TextContainerUpgrade, OsEventTypeList, StartUpPageCreateResult, ImageRawDataUpdateResult,
  TextContainerProperty, ImageContainerProperty, MenuContainerProperty, MenuItemProperty, DeviceConnectType,
} from '@evenrealities/even_hub_sdk';
import type { EvenAppBridge, EvenHubEvent } from '@evenrealities/even_hub_sdk';
import { CONFIG, ZOOM_LEVELS, orientationLabel, zoomChoices } from './config';
import { SerialQueue, withTimeout, abortError } from './async';
import { AppError } from './types';
import type { Connection, Destination, Display, Frame, Gesture, MarkerImage, MenuAction, Mode, Orientation, SearchPanel, Zoom } from './types';
import brandPng from './assets/mappop-label.png?inline';
import blankPng from './assets/mappop-label-off.png?inline';
import creditPng from './assets/osm-credit.png?inline';
import { CREDIT_PAGES } from './credits';
import { validateImageContainers } from './display-validation';
import { validDestination } from './places';
import { deviceIdentity, resetDeviceIdentity } from './device';
import { diagnostics } from './diagnostics';

const bytes = (url: string) => Uint8Array.from(atob(url.split(',')[1]), value => value.charCodeAt(0));
const BRAND_BYTES = bytes(brandPng);
const BLANK_BYTES = bytes(blankPng);
const CREDIT_BYTES = bytes(creditPng);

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
  private hasSavedSettings = false;
  private imageTimedOut = false;
  private unsubscribers: (() => void)[] = [];
  private connection: Connection = 'connecting';
  private mode: Mode = 'real';
  private textContents = new Map<number, string>();
  private pendingStatus: string | null = null;
  private statusTask: Promise<void> | null = null;
  private connectionRevision = 0;
  private menuRevision = 0;
  private disposed = false;
  private visible = false;
  private visibilityRevision = 0;
  private introRevision = 0;
  private orientation: Orientation = 'north';
  private creditsPage: number | null = null;
  private overlayOpen = false;
  private creditSent = false;
  private destination: Destination | null = null;
  private panel: SearchPanel | null = null;
  private searchRevision = 0;
  private searchPageReady = false;

  constructor(
    private readonly onConnection: (value: Connection) => void,
    private readonly onExit: () => void,
    private readonly onGesture: (gesture: Gesture) => void = () => undefined,
    private readonly onMenuAction: (action: MenuAction) => void = () => undefined,
    private readonly onOverlay: (open: boolean) => void = () => undefined,
  ) {}

  get appBridge(): EvenAppBridge | null { return this.connection === 'connected' ? this.bridge : null; }

  private setConnection(value: Connection): void { this.connection = value; this.onConnection(value); }

  private layout(visible: boolean) {
    const menuObject = new MenuContainerProperty({ menuItems: [
      new MenuItemProperty({ itemID: 1, itemName: `Up方向：${orientationLabel(this.orientation)}` }),
      new MenuItemProperty({ itemID: 2, itemName: 'Credits & Licenses' }),
      new MenuItemProperty({ itemID: 3, itemName: '音声検索' }),
      ...(this.destination ? [new MenuItemProperty({ itemID: 4, itemName: '目的地を解除' })] : []),
    ] });
    const events = new TextContainerProperty({ containerID: 1, containerName: 'events', xPosition: 0, yPosition: 0, width: 576, height: 288,
      content: ' ', isEventCapture: 1, zOrderIndex: 1, paddingLength: 0 });
    if (this.panel) return {
      menuObject, containerTotalNum: 6,
      textObject: [events,
        new TextContainerProperty({ containerID: 14, containerName: 'searchTitle', xPosition: 16, yPosition: 8, width: 544, height: 40,
          content: this.panel.title || ' ', isEventCapture: 0, zOrderIndex: 2, paddingLength: 0 }),
        ...[0, 1, 2].map(index => new TextContainerProperty({ containerID: 15 + index, containerName: `searchRow${index}`,
          xPosition: 16, yPosition: 56 + index * 64, width: 544, height: 60, content: this.panel!.rows[index] || ' ',
          isEventCapture: 0, zOrderIndex: 3 + index, paddingLength: 0 })),
        new TextContainerProperty({ containerID: 18, containerName: 'searchFooter', xPosition: 16, yPosition: 252, width: 544, height: 32,
          content: this.panel.footer || ' ', isEventCapture: 0, zOrderIndex: 6, paddingLength: 0 }),
      ], imageObject: [],
    };
    if (this.creditsPage !== null) return {
      menuObject, containerTotalNum: 4,
      textObject: [events,
        new TextContainerProperty({ containerID: 11, containerName: 'creditsTitle', xPosition: 16, yPosition: 8, width: 544, height: 32,
          content: 'Credits & Licenses', isEventCapture: 0, zOrderIndex: 2, paddingLength: 0 }),
        new TextContainerProperty({ containerID: 12, containerName: 'creditsBody', xPosition: 16, yPosition: 48, width: 544, height: 196,
          content: CREDIT_PAGES[this.creditsPage], isEventCapture: 0, zOrderIndex: 3, paddingLength: 0 }),
        new TextContainerProperty({ containerID: 13, containerName: 'creditsFooter', xPosition: 16, yPosition: 248, width: 544, height: 32,
          content: `${this.creditsPage + 1}/${CREDIT_PAGES.length} · 上下でページ · タップで戻る`, isEventCapture: 0, zOrderIndex: 4, paddingLength: 0 }),
      ], imageObject: [],
    };
    const layout = {
      menuObject,
      containerTotalNum: 7,
      textObject: [
        events,
        new TextContainerProperty({ containerID: 3, containerName: 'title', xPosition: 16, yPosition: 8, width: 544, height: 32,
          content: `MapPop · ${orientationLabel(this.orientation)}`, isEventCapture: 0, zOrderIndex: 3, paddingLength: 0 }),
        new TextContainerProperty({ containerID: 4, containerName: 'status', xPosition: 16, yPosition: 224, width: 544, height: 32,
          content: '測位待ち', isEventCapture: 0, zOrderIndex: 4, paddingLength: 0 }),
        new TextContainerProperty({ containerID: 7, containerName: 'zoomChoices', xPosition: 8, yPosition: 44, width: 128, height: 156,
          content: ' ', isEventCapture: 0, zOrderIndex: 6, paddingLength: 0 }),
      ],
      imageObject: [
        new ImageContainerProperty({ containerID: 10, containerName: 'credit', xPosition: 304, yPosition: 198,
          width: 128, height: 20, zOrderIndex: 5 }),
        new ImageContainerProperty({ containerID: 2, containerName: 'map', xPosition: 144, yPosition: 52,
          width: CONFIG.width, height: CONFIG.height, zOrderIndex: 2 }),
        new ImageContainerProperty({ containerID: 6, containerName: 'marker', xPosition: 288 - CONFIG.markerSize / 2,
          yPosition: 124 - CONFIG.markerSize / 2, width: CONFIG.markerSize, height: CONFIG.markerSize, zOrderIndex: 7 }),
      ],
    };
    return visible ? layout : {
      menuObject, containerTotalNum: 3,
      textObject: [layout.textObject[0], new TextContainerProperty({
        containerID: 9, containerName: 'hint', xPosition: 16, yPosition: 36, width: 544, height: 32,
        content: ' ', isEventCapture: 0, zOrderIndex: 3, paddingLength: 0,
      })],
      imageObject: [new ImageContainerProperty({ containerID: 8, containerName: 'brand',
        xPosition: 16, yPosition: 8, width: 72, height: 20, zOrderIndex: 2 })],
    };
  }

  async connect(): Promise<void> {
    const connectionRevision = ++this.connectionRevision;
    this.disposed = false;
    this.visible = false;
    this.creditsPage = null;
    this.panel = null;
    this.searchPageReady = false;
    this.searchRevision++;
    this.overlayOpen = false;
    this.creditSent = false;
    this.setConnection('connecting');
    try {
      if (!window.flutter_inappwebview?.callHandler) {
        await new Promise(resolve => setTimeout(resolve, 350));
        if (!window.flutter_inappwebview?.callHandler) { this.setConnection('preview'); return; }
      }
      const bridge = await withTimeout(waitForEvenAppBridge(), CONFIG.bridgeTimeoutMs, 'Even Appとの接続がタイムアウトしました。');
      this.bridge = bridge;
      resetDeviceIdentity(bridge);
      const layout = this.layout(false);
      validateImageContainers(layout.imageObject);
      if (!window.__mappopPageCreated) {
        const result = await withTimeout(bridge.createStartUpPageContainer(new CreateStartUpPageContainer(layout)),
          CONFIG.bridgeTimeoutMs, 'G2画面の作成がタイムアウトしました。終了して開き直してください。');
        if (result !== StartUpPageCreateResult.success) throw new Error(`画面作成: ${result}`);
        window.__mappopPageCreated = true;
      } else {
        const rebuilt = await withTimeout(bridge.rebuildPageContainer(new RebuildPageContainer(layout)),
          CONFIG.bridgeTimeoutMs, 'G2画面を更新できません。終了して開き直してください。');
        if (!rebuilt) throw new Error('G2画面を更新できません。終了して開き直してください。');
      }
      window.__mappopLayoutVersion = 4;
      this.textContents.clear();
      this.unsubscribers.splice(0).forEach(unsubscribe => unsubscribe());
      this.unsubscribers.push(bridge.onEvenHubEvent(event => this.handleEvent(event)));
      void deviceIdentity(bridge).then(device => {
        if (!device || this.disposed || this.bridge !== bridge || connectionRevision !== this.connectionRevision) return;
        const off = bridge.onDeviceStatusChanged?.(status => {
          if (status.sn !== device.sn || this.disposed) return;
          if (status.connectType === DeviceConnectType.Disconnected || status.connectType === DeviceConnectType.ConnectionFailed) this.setConnection('error');
          else if (status.connectType === DeviceConnectType.Connected && this.connection === 'error') {
            this.setConnection('connected');
            void this.setVisible(false).catch(() => this.setConnection('error'));
          }
        });
        if (off) this.unsubscribers.push(off);
      });
      this.setConnection('connected');
    } catch (error) {
      this.setConnection('error');
      throw new AppError('connection', error instanceof Error ? error.message : 'Even Appに接続できません。');
    }
  }

  setMode(mode: Mode): void { this.mode = mode; }

  async setVisible(visible: boolean): Promise<void> {
    this.visible = visible;
    this.creditsPage = null;
    this.panel = null; this.searchRevision++;
    await this.rebuild();
  }

  private async rebuild(): Promise<void> {
    this.pendingStatus = null;
    const revision = ++this.visibilityRevision;
    this.introRevision++;
    this.menuRevision++;
    await this.images.run(() => this.text.run(async () => {
      if (revision !== this.visibilityRevision || this.disposed || this.connection === 'preview') return;
      const bridge = this.appBridge;
      if (!bridge) throw new AppError('connection', 'G2に接続されていません。開き直してください。');
      const layout = this.layout(this.visible);
      validateImageContainers(layout.imageObject);
      this.searchPageReady = false;
      const rebuilt = await withTimeout(bridge.rebuildPageContainer(new RebuildPageContainer(layout)),
        CONFIG.bridgeTimeoutMs, 'G2の表示を切り替えられません。開き直してください。');
      if (!rebuilt) throw new AppError('image', 'G2の表示を切り替えられません。開き直してください。');
      this.searchPageReady = revision === this.visibilityRevision && layout.textObject.some(text => text.containerID === 14);
      this.textContents.clear();
      this.creditSent = false;
    }));
  }

  async setIntro(visible: boolean): Promise<void> {
    const revision = ++this.introRevision;
    await this.images.run(() => this.text.run(async () => {
      const current = () => revision === this.introRevision && !this.visible && this.creditsPage === null && !this.panel && !this.overlayOpen && !this.disposed;
      if (!current() || this.connection === 'preview') return;
      await this.nativeImage(8, 'brand', visible ? BRAND_BYTES : BLANK_BYTES, new AbortController().signal);
      if (!current()) return;
      const ok = await withTimeout(this.appBridge!.textContainerUpgrade(new TextContainerUpgrade({
        containerID: 9, containerName: 'hint', content: visible ? 'タップで地図を表示する' : ' ',
      })), CONFIG.bridgeTimeoutMs, '起動案内の更新がタイムアウトしました。');
      if (!ok) throw new AppError('image', '起動案内を更新できません。');
    }));
  }

  async setOrientation(orientation: Orientation): Promise<void> {
    this.orientation = orientation;
    await this.rebuild();
  }

  async setCredits(page: number | null): Promise<void> {
    this.creditsPage = page;
    await this.rebuild();
  }

  setDestination(destination: Destination | null): void { this.destination = destination; }

  async setSearch(panel: SearchPanel | null): Promise<void> {
    if (panel && this.panel && panel.title === this.panel.title && panel.footer === this.panel.footer
      && panel.rows.length === this.panel.rows.length && panel.rows.every((row, index) => row === this.panel!.rows[index])) return;
    const wasSearch = this.panel !== null;
    const revision = ++this.searchRevision;
    this.panel = panel;
    if (!panel || !wasSearch) { await this.rebuild(); return; }
    // Page creation also waits for the image queue. Progress must take the
    // same path, or it can reach native text IDs before they have been created.
    await this.images.run(() => this.text.run(async () => {
      if (revision !== this.searchRevision || this.disposed || !this.panel || this.overlayOpen || this.connection === 'preview') return;
      if (!this.searchPageReady) throw new AppError('image', '検索画面を作成できません。2回タップで戻って再試行してください。');
      const values = [[14, 'searchTitle', panel.title], ...[0, 1, 2].map(index => [15 + index, `searchRow${index}`, panel.rows[index] || ' ']), [18, 'searchFooter', panel.footer]] as const;
      for (const [id, name, value] of values) {
        if (revision !== this.searchRevision || !this.panel || this.overlayOpen) return;
        const content = String(value || ' '), containerID = Number(id);
        if (this.textContents.get(containerID) === content) continue;
        const ok = await withTimeout(this.appBridge!.textContainerUpgrade(new TextContainerUpgrade({ containerID, containerName: String(name), content })),
          CONFIG.bridgeTimeoutMs, '検索画面の更新がタイムアウトしました。');
        if (!ok) throw new AppError('image', '検索画面を更新できません。');
        this.textContents.set(containerID, content);
      }
    }));
  }

  async send(frame: Frame, signal: AbortSignal, markerVisible = true): Promise<'success' | 'preview'> {
    return this.images.run(async () => {
      if (!this.visible || this.creditsPage !== null || this.panel !== null || this.overlayOpen) throw abortError();
      if (this.connection === 'preview') return 'preview';
      if (frame.kind === 'map' && !this.creditSent) {
        await this.nativeImage(10, 'credit', CREDIT_BYTES, signal);
        this.creditSent = true;
      }
      await this.nativeImage(2, 'map', frame.bytes, signal);
      await this.nativeImage(6, 'marker', frame.marker[markerVisible ? 'on' : 'off'].bytes, signal);
      await this.text.run(async () => {
        if (signal.aborted) throw abortError();
        await this.upgrade(3, 'title', this.destination ? this.destination.name.slice(0, 23) : this.mode.startsWith('mock') ? 'MapPop · モック / MOCK'
          : frame.kind === 'test' ? 'MapPop · TEST IMAGE' : `MapPop · ${orientationLabel(this.orientation)}`);
      }, signal);
      return 'success';
    }, signal);
  }

  async sendMarker(marker: MarkerImage, signal: AbortSignal): Promise<'success' | 'preview'> {
    return this.images.run(async () => {
      if (!this.visible || this.creditsPage !== null || this.panel !== null || this.overlayOpen) throw abortError();
      if (this.connection === 'preview') return 'preview';
      await this.nativeImage(6, 'marker', marker.bytes, signal);
      return 'success';
    }, signal);
  }

  private async nativeImage(id: number, name: string, bytes: Uint8Array, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.disposed || this.overlayOpen || this.creditsPage !== null || this.panel !== null || (!this.visible && id !== 8) || (this.visible && id === 8)) throw abortError();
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
    if (result === ImageRawDataUpdateResult.success && id === 2) diagnostics.counts.mapSends++;
    if (result === ImageRawDataUpdateResult.success && id === 6) diagnostics.counts.markerSends++;
    if (result !== ImageRawDataUpdateResult.success) throw new AppError('image', `G2画像送信: ${result}。非表示にして再表示してください。`);
  }

  async setZoomMenu(zoom: Zoom | null, hasDestination = this.destination !== null): Promise<void> {
    const revision = ++this.menuRevision;
    const content = zoom === null ? ' ' : zoomChoices(zoom, hasDestination);
    await this.text.run(async () => {
      if (revision !== this.menuRevision || this.disposed || !this.visible || this.creditsPage !== null || this.panel !== null || this.overlayOpen) return;
      await this.upgrade(7, 'zoomChoices', content);
    });
  }

  async status(content: string): Promise<void> {
    if (!this.appBridge || this.disposed || !this.visible || this.creditsPage !== null || this.panel !== null || this.overlayOpen) return;
    this.pendingStatus = content;
    if (!this.statusTask) {
      const task = this.text.run(async () => {
        const latest = this.pendingStatus; this.pendingStatus = null;
        if (latest !== null) await this.upgrade(4, 'status', latest);
      });
      this.statusTask = task;
      void task.finally(() => {
        if (this.statusTask !== task) return;
        this.statusTask = null;
        if (this.pendingStatus !== null) void this.status(this.pendingStatus).catch(() => undefined);
      }).catch(() => undefined);
    }
    await this.statusTask;
  }

  private async upgrade(id: number, name: string, content: string): Promise<void> {
    if (!this.appBridge || this.disposed || !this.visible || this.creditsPage !== null || this.panel !== null || this.overlayOpen || this.textContents.get(id) === content) return;
    const upgraded = await withTimeout(this.bridge!.textContainerUpgrade(new TextContainerUpgrade({
      containerID: id, containerName: name, content,
    })), CONFIG.bridgeTimeoutMs, 'G2の状態表示を更新できません。');
    if (!upgraded) throw new AppError('image', `G2の${name === 'credit' ? '出典' : 'テキスト'}表示を更新できません。非表示にして再表示してください。`);
    this.textContents.set(id, content);
  }

  async restoreZoom(): Promise<Zoom | null> {
    const value = this.appBridge ? await withTimeout(this.appBridge.getLocalStorage('mappop.zoom'), CONFIG.bridgeTimeoutMs, '倍率を読み込めません。')
      : localStorage.getItem('mappop.zoom');
    this.hasSavedSettings ||= !!value;
    const zoom = ZOOM_LEVELS.find(level => typeof level === 'string' && level === value)
      ?? (value === null ? NaN : Number(value.replace(/^zoom:/, '')));
    return ZOOM_LEVELS.includes(zoom) ? zoom : null;
  }

  async saveZoom(zoom: Zoom): Promise<void> {
    if (zoom === 'overview') return;
    const value = typeof zoom === 'number' ? `zoom:${zoom}` : zoom;
    await this.storage.run(async () => {
      if (this.appBridge) {
        const saved = await withTimeout(this.appBridge.setLocalStorage('mappop.zoom', value), CONFIG.bridgeTimeoutMs, '倍率を保存できません。');
        if (!saved) throw new Error('倍率を保存できません。');
      } else localStorage.setItem('mappop.zoom', value);
    });
  }

  async restoreOrientation(): Promise<Orientation> {
    const value = this.appBridge ? await withTimeout(this.appBridge.getLocalStorage('mappop.orientation'), CONFIG.bridgeTimeoutMs, 'Up方向を読み込めません。')
      : localStorage.getItem('mappop.orientation');
    this.hasSavedSettings ||= !!value;
    this.orientation = value === 'travel' ? 'travel' : 'north';
    await this.rebuild();
    return this.orientation;
  }

  async saveOrientation(orientation: Orientation): Promise<void> {
    await this.storage.run(async () => {
      if (this.appBridge) {
        const saved = await withTimeout(this.appBridge.setLocalStorage('mappop.orientation', orientation), CONFIG.bridgeTimeoutMs, 'Up方向を保存できません。');
        if (!saved) throw new Error('Up方向を保存できません。');
      } else localStorage.setItem('mappop.orientation', orientation);
    });
  }

  async restoreDestination(): Promise<Destination | null> {
    const value = this.appBridge ? await withTimeout(this.appBridge.getLocalStorage('mappop.destination'), CONFIG.bridgeTimeoutMs, '目的地を読み込めません。')
      : localStorage.getItem('mappop.destination');
    this.hasSavedSettings ||= !!value && value !== 'null';
    try { const destination: unknown = JSON.parse(value ?? 'null'); return validDestination(destination) ? destination : null; }
    catch { return null; }
  }

  async saveDestination(destination: Destination | null): Promise<void> {
    const value = JSON.stringify(destination);
    await this.storage.run(async () => {
      if (this.appBridge) {
        const ok = await withTimeout(this.appBridge.setLocalStorage('mappop.destination', value), CONFIG.bridgeTimeoutMs, '目的地を保存できません。');
        if (!ok) throw new Error('目的地を保存できません。');
      } else localStorage.setItem('mappop.destination', value);
    });
  }

  async restoreSpeechModel(): Promise<SpeechModel> {
    const saved = this.appBridge ? await withTimeout(this.appBridge.getLocalStorage('mappop.speech-model'), CONFIG.bridgeTimeoutMs, '音声モデル設定を読み込めません。') : null;
    let legacy: string | null = null;
    try { legacy = localStorage.getItem('mappop.speech-model'); } catch { /* native settings still work */ }
    const model = isSpeechModel(saved) ? saved : isSpeechModel(legacy) ? legacy
      : this.hasSavedSettings ? 'base' : await this.cachedLegacySpeechModel() ?? 'small';
    if (!isSpeechModel(saved)) void this.saveSpeechModel(model).catch(() => console.warn('[MapPop] 音声モデル設定の移行を保存できません。'));
    return model;
  }

  private async cachedLegacySpeechModel(): Promise<SpeechModel | null> {
    // Older versions didn't persist the default Base selection. Recognize that
    // installation from request metadata without reading weights or downloading.
    if (typeof caches === 'undefined') return null;
    try {
      return await withTimeout((async () => {
        if (!(await caches.keys()).includes('transformers-cache')) return null;
        const requests = await (await caches.open('transformers-cache')).keys();
        for (const model of ['base', 'tiny'] as const) {
          if (requests.some(request => request.url.includes(`/onnx-community/whisper-${model}/`))) return model;
        }
        return null;
      })(), 1000, '保存済みモデルの確認待ち');
    } catch { return null; }
  }

  async saveSpeechModel(model: SpeechModel): Promise<void> {
    await this.storage.run(async () => {
      if (this.appBridge) {
        if (!await withTimeout(this.appBridge.setLocalStorage('mappop.speech-model', model), CONFIG.bridgeTimeoutMs, '音声モデル設定を保存できません。')) throw new Error('音声モデル設定を保存できません。');
      } else localStorage.setItem('mappop.speech-model', model);
    });
  }

  async requestExit(): Promise<void> {
    if (this.appBridge) await this.appBridge.shutDownPageContainer(1);
  }

  private handleEvent(event: EvenHubEvent): void {
    const sys = event.sysEvent?.eventType;
    if (sys === OsEventTypeList.SYSTEM_EXIT_EVENT || sys === OsEventTypeList.ABNORMAL_EXIT_EVENT) { this.onExit(); return; }
    if (sys === OsEventTypeList.FOREGROUND_ENTER_EVENT) { this.overlayOpen = true; this.onOverlay(true); return; }
    if (sys === OsEventTypeList.FOREGROUND_EXIT_EVENT) { this.overlayOpen = false; this.onOverlay(false); return; }
    if (event.menuItemClickEvent) {
      const id = event.menuItemClickEvent.itemID;
      if (id === 1) this.onMenuAction('orientation');
      else if (id === 2) this.onMenuAction('credits');
      else if (id === 3) this.onMenuAction('voice-search');
      else if (id === 4) this.onMenuAction('clear-destination');
      return;
    }
    if (this.overlayOpen || event.audioEvent) return;
    const gesture = gestureFromEvent(event);
    if (gesture) this.onGesture(gesture);
  }

  dispose(): void {
    this.disposed = true;
    this.searchRevision++;
    this.introRevision++;
    this.visibilityRevision++;
    this.menuRevision++;
    this.unsubscribers.splice(0).forEach(unsubscribe => unsubscribe());
  }
}
