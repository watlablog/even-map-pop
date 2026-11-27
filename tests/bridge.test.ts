import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GlassesDisplay, gestureFromEvent } from '../src/bridge';
import { OsEventTypeList, Text_ItemEvent, Sys_ItemEvent, List_ItemEvent } from '@evenrealities/even_hub_sdk';
import { CONFIG } from '../src/config';
import { image as frame } from './fixtures';

const { ready } = vi.hoisted(() => ({ ready: vi.fn() }));
vi.mock('@evenrealities/even_hub_sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@evenrealities/even_hub_sdk')>(), waitForEvenAppBridge: ready,
}));

function setup() {
  const native = {
    createStartUpPageContainer: vi.fn(async () => 0),
    rebuildPageContainer: vi.fn(async () => true),
    updateImageRawData: vi.fn<() => Promise<string>>().mockResolvedValue('success'),
    textContainerUpgrade: vi.fn(async () => true),
    onEvenHubEvent: vi.fn((_callback: (event: import('@evenrealities/even_hub_sdk').EvenHubEvent) => void) => vi.fn()),
    getLocalStorage: vi.fn(async () => '18'),
    setLocalStorage: vi.fn(async () => true),
  };
  ready.mockResolvedValue(native);
  return { native, display: new GlassesDisplay(vi.fn(), vi.fn(), vi.fn()) };
}

beforeEach(() => { vi.stubGlobal('window', { flutter_inappwebview: { callHandler: vi.fn() } }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('creates a compact brand and tap hint without starting map rendering', async () => {
  const { native, display } = setup(); await display.connect();
  expect(native.createStartUpPageContainer).toHaveBeenCalledWith(expect.objectContaining({
    containerTotalNum: 3, imageObject: [expect.objectContaining({ containerName: 'brand', width: 72, height: 20 })],
    textObject: [expect.objectContaining({ content: ' ', isEventCapture: 1 }), expect.objectContaining({ containerName: 'hint', content: ' ' })],
  }));
  await display.status('測位待ち'); await display.setZoomMenu(17);
  expect(native.textContainerUpgrade).not.toHaveBeenCalled();
  expect(native.updateImageRawData).not.toHaveBeenCalled();
  await display.setIntro(true);
  expect(native.updateImageRawData).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ containerName: 'brand' }));
});

it('removes all visible containers on hide and prevents later status or image writes', async () => {
  const { native, display } = setup(); await display.connect(); await display.setVisible(true); native.updateImageRawData.mockClear();
  await display.send(frame, new AbortController().signal);
  await display.setVisible(false);
  expect(native.rebuildPageContainer).toHaveBeenLastCalledWith(expect.objectContaining({ containerTotalNum: 3, imageObject: [expect.objectContaining({ containerName: 'brand' })] }));
  native.textContainerUpgrade.mockClear(); native.updateImageRawData.mockClear();
  await display.status('停止'); await display.setZoomMenu(17);
  await expect(display.sendMarker(frame.marker.on, new AbortController().signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(native.textContainerUpgrade).not.toHaveBeenCalled();
  expect(native.updateImageRawData).not.toHaveBeenCalled();
});

it('clears after an in-flight map send and drops queued marker work', async () => {
  const { native, display } = setup(); await display.connect(); await display.setVisible(true); native.updateImageRawData.mockClear();
  let release!: (value: string) => void;
  native.updateImageRawData.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const sending = expect(display.send(frame, new AbortController().signal)).rejects.toMatchObject({ name: 'AbortError' });
  const marker = expect(display.sendMarker(frame.marker.on, new AbortController().signal)).rejects.toMatchObject({ name: 'AbortError' });
  await Promise.resolve();
  const hiding = display.setVisible(false);
  release('success'); await sending; await marker; await hiding;
  expect(native.updateImageRawData).toHaveBeenCalledTimes(1);
  expect(native.rebuildPageContainer).toHaveBeenLastCalledWith(expect.objectContaining({ containerTotalNum: 3 }));
});

it('creates a map plus a small marker overlay and includes attribution after a map send', async () => {
  const { native, display } = setup();
  await display.connect(); await display.setVisible(true); native.updateImageRawData.mockClear();
  const layout = native.rebuildPageContainer.mock.calls[0] as unknown as [{ imageObject: { width: number; height: number }[] }];
  expect(layout[0].imageObject).toHaveLength(3);
  expect(layout[0].imageObject[1]).toMatchObject({ width: 288, height: 144 });
  expect(layout[0].imageObject[2]).toMatchObject({ width: 24, height: 24 });
  expect(await display.send(frame, new AbortController().signal)).toBe('success');
  expect(native.updateImageRawData).toHaveBeenCalledWith(expect.objectContaining({ containerID: 10, containerName: 'credit' }));
});

it('normalizes omitted tap enums, ignores non-input events, and chooses one envelope', () => {
  expect(gestureFromEvent({})).toBeNull();
  expect(gestureFromEvent({ textEvent: new Text_ItemEvent() })).toBe('tap');
  expect(gestureFromEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.FOREGROUND_ENTER_EVENT }) })).toBeNull();
  expect(gestureFromEvent({ textEvent: new Text_ItemEvent({ eventType: OsEventTypeList.SCROLL_TOP_EVENT }),
    sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.SCROLL_TOP_EVENT }) })).toBe('up');
  expect(gestureFromEvent({ listEvent: new List_ItemEvent({ eventType: OsEventTypeList.DOUBLE_CLICK_EVENT }) })).toBe('double-tap');
});

it('sends only the small overlay during a pulse, without resending map or labels', async () => {
  const { native, display } = setup(); await display.connect(); await display.setVisible(true); native.updateImageRawData.mockClear();
  await display.send(frame, new AbortController().signal);
  native.updateImageRawData.mockClear(); native.textContainerUpgrade.mockClear();
  await display.sendMarker(frame.marker.off, new AbortController().signal);
  expect(native.updateImageRawData).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ containerID: 6, containerName: 'marker', imageData: frame.marker.off.bytes }));
  expect(native.textContainerUpgrade).not.toHaveBeenCalled();
});

it('serializes marker sends behind the map and skips the overlay after cancellation', async () => {
  const { native, display } = setup(); await display.connect(); await display.setVisible(true); native.updateImageRawData.mockClear();
  let release!: (value: string) => void;
  native.updateImageRawData.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const abort = new AbortController();
  const sending = expect(display.send(frame, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  const marker = display.sendMarker(frame.marker.off, new AbortController().signal);
  await Promise.resolve();
  expect(native.updateImageRawData).toHaveBeenCalledTimes(1);
  abort.abort(); release('success'); await sending; await marker;
  expect(native.updateImageRawData).toHaveBeenCalledTimes(2);
  expect(native.updateImageRawData).toHaveBeenNthCalledWith(2, expect.objectContaining({ containerID: 6 }));
});

it('coalesces fast menu changes and never rebuilds the page or sends images to select candidates', async () => {
  const { native, display } = setup(); await display.connect(); await display.setVisible(true); native.updateImageRawData.mockClear();
  native.rebuildPageContainer.mockClear();
  await Promise.all([display.setZoomMenu(19), display.setZoomMenu(15), display.setZoomMenu(17)]);
  expect(native.textContainerUpgrade).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ containerName: 'zoomChoices', content: '  4x\n  2x\n> 1x\n  0.5x\n  0.25x' }));
  expect(native.updateImageRawData).not.toHaveBeenCalled();
  expect(native.rebuildPageContainer).not.toHaveBeenCalled();
});

it('restores supported saved zooms and rejects unsupported persisted values', async () => {
  const { native, display } = setup(); await display.connect(); await display.setVisible(true); native.updateImageRawData.mockClear();
  expect(await display.restoreZoom()).toBe(18);
  native.getLocalStorage.mockResolvedValueOnce('999');
  expect(await display.restoreZoom()).toBeNull();
  await display.saveZoom(19);
  expect(native.setLocalStorage).toHaveBeenCalledExactlyOnceWith('mappop.zoom', 'zoom:19');
});

it('reports a failed attribution update instead of claiming the complete map was sent', async () => {
  const { native, display } = setup();
  await display.connect(); await display.setVisible(true); native.updateImageRawData.mockClear();
  native.updateImageRawData.mockResolvedValueOnce('imageException');
  await expect(display.send(frame, new AbortController().signal)).rejects.toMatchObject({ kind: 'image', message: expect.stringContaining('G2画像送信') });
});

it('blocks further native image sends after an uncertain timeout', async () => {
  vi.useFakeTimers();
  const { native, display } = setup();
  await display.connect(); await display.setVisible(true); native.updateImageRawData.mockClear();
  native.updateImageRawData.mockImplementationOnce(() => new Promise(() => undefined));
  const failed = expect(display.send(frame, new AbortController().signal)).rejects.toMatchObject({ kind: 'image' });
  await vi.advanceTimersByTimeAsync(CONFIG.imageTimeoutMs);
  await failed;
  await expect(display.send(frame, new AbortController().signal)).rejects.toMatchObject({ kind: 'image', message: expect.stringContaining('開き直して') });
  expect(native.updateImageRawData).toHaveBeenCalledTimes(1);
});


it('routes native menu events separately and refreshes the label on every layout', async () => {
  const { native } = setup();
  const gesture = vi.fn(), action = vi.fn(), overlay = vi.fn();
  const display = new GlassesDisplay(vi.fn(), vi.fn(), gesture, action, overlay);
  await display.connect();
  const event = native.onEvenHubEvent.mock.calls[0][0];
  event({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.FOREGROUND_ENTER_EVENT }) });
  event({ textEvent: new Text_ItemEvent() });
  event({ menuItemClickEvent: { itemID: 1 } as import('@evenrealities/even_hub_sdk').MenuItemClickEvent });
  event({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.FOREGROUND_EXIT_EVENT }) });
  expect(action).toHaveBeenCalledExactlyOnceWith('orientation');
  expect(overlay.mock.calls).toEqual([[true], [false]]);
  expect(gesture).not.toHaveBeenCalled();
  await display.setOrientation('travel');
  await display.setVisible(true); await display.setVisible(false); await display.setCredits(0);
  for (const [layout] of native.rebuildPageContainer.mock.calls as unknown as [{ menuObject: { menuItems: { itemName: string }[] } }][]) {
    expect(layout.menuObject.menuItems[0].itemName).toBe('Up方向：進行方向↑');
    expect(new TextEncoder().encode(layout.menuObject.menuItems[0].itemName).length).toBeLessThanOrEqual(32);
  }
});

it('drops queued intro pulses when the map opens', async () => {
  const { native, display } = setup(); await display.connect();
  const intro = display.setIntro(true);
  const showing = display.setVisible(true);
  await intro; await showing;
  expect(native.updateImageRawData).not.toHaveBeenCalled();
  expect(native.textContainerUpgrade).not.toHaveBeenCalled();
});

it('restores new selection IDs and Widest alongside legacy numeric zooms', async () => {
  const { native, display } = setup(); await display.connect();
  native.getLocalStorage.mockResolvedValueOnce('zoom:16');
  expect(await display.restoreZoom()).toBe(16);
  native.getLocalStorage.mockResolvedValueOnce('widest');
  expect(await display.restoreZoom()).toBe('widest');
  await display.saveZoom('widest');
  expect(native.setLocalStorage).toHaveBeenLastCalledWith('mappop.zoom', 'widest');
});


it('uses firmware-safe image dimensions on every layout and matching static PNGs', async () => {
  const { native, display } = setup(); await display.connect();
  await display.setIntro(true); await display.setIntro(false);
  await display.setVisible(true); await display.send(frame, new AbortController().signal);
  await display.setOrientation('travel');
  await display.setCredits(0); await display.setCredits(null); await display.setVisible(false);
  const layouts = [...native.createStartUpPageContainer.mock.calls, ...native.rebuildPageContainer.mock.calls] as unknown as [{ imageObject: { containerID: number; width: number; height: number }[] }][];
  for (const [layout] of layouts) for (const image of layout.imageObject) {
    expect(image.width).toBeGreaterThanOrEqual(20); expect(image.width).toBeLessThanOrEqual(288);
    expect(image.height).toBeGreaterThanOrEqual(20); expect(image.height).toBeLessThanOrEqual(144);
  }
  const sent = native.updateImageRawData.mock.calls as unknown as [{ containerID: number; imageData: Uint8Array }][];
  for (const [image] of sent.filter(([image]) => image.containerID === 8 || image.containerID === 10)) {
    const container = layouts.flatMap(([layout]) => layout.imageObject).find(container => container.containerID === image.containerID)!;
    const png = new DataView(image.imageData.buffer, image.imageData.byteOffset, image.imageData.byteLength);
    expect(png.getUint32(16)).toBe(container.width);
    expect(png.getUint32(20)).toBe(container.height);
  }
  expect(sent.some(([image]) => image.containerID === 10)).toBe(true);
});


it.each(['1km', '5km', '10km'] as const)('persists and restores %s by range ID', async range => {
  const { native, display } = setup(); await display.connect();
  await display.saveZoom(range);
  expect(native.setLocalStorage).toHaveBeenLastCalledWith('mappop.zoom', range);
  native.getLocalStorage.mockResolvedValueOnce(range);
  expect(await display.restoreZoom()).toBe(range);
});
