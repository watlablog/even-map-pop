import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MapPopController } from '../src/controller';
import { CONFIG, MOCK_ORIGIN } from '../src/config';
import { AppError } from '../src/types';
import type { Display, Fix, Frame, LocationSource, MapRenderer } from '../src/types';
import { image } from './fixtures';

function harness() {
  let emit!: (fix: Fix) => void;
  let error!: (failure: unknown) => void;
  const source: LocationSource = {
    start: vi.fn(async (onFix, onError) => { emit = onFix; error = onError; }), stop: vi.fn(async () => undefined),
  };
  const display: Display = { send: vi.fn(async () => 'success' as const), status: vi.fn(async () => undefined),
    sendMarker: vi.fn(async () => 'success' as const), setZoomMenu: vi.fn(async () => undefined), setVisible: vi.fn(async () => undefined),
    setIntro: vi.fn(async () => undefined), setOrientation: vi.fn(async () => undefined), setCredits: vi.fn(async () => undefined) };
  const renderer: MapRenderer = { testImage: vi.fn(async () => image), map: vi.fn(async () => image) };
  const onFrame = vi.fn();
  const saveZoom = vi.fn(async () => undefined);
  const saveOrientation = vi.fn(async () => undefined);
  const onExitRequest = vi.fn(async () => undefined);
  const controller = new MapPopController({ display, renderer, sourceFor: () => source, onChange: vi.fn(), onFrame, saveZoom, saveOrientation, onExitRequest });
  return { controller, source, display, renderer, onFrame, saveZoom, saveOrientation, onExitRequest, emit: (fix: Fix) => emit(fix), error: (failure: unknown) => error(failure) };
}
const moved = (meters: number): Fix => ({ ...MOCK_ORIGIN, latitude: MOCK_ORIGIN.latitude + meters / 111195 });
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-27T12:00:00Z')); });
afterEach(() => vi.useRealTimers());

describe('walking updates', () => {
  it('sends the first fix immediately, ignores jitter and waits for the minimum interval', async () => {
    const h = harness();
    await h.controller.start('mock-walk');
    h.emit(moved(0)); await flush();
    expect(h.display.send).toHaveBeenCalledTimes(1);
    h.emit(moved(3)); await vi.advanceTimersByTimeAsync(1000);
    h.emit(moved(20)); await flush();
    expect(h.display.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.display.send).toHaveBeenCalledTimes(2);
    await h.controller.stop();
  });

  it('keeps just the newest pending location during a render', async () => {
    const h = harness();
    let release!: (frame: Frame) => void;
    vi.mocked(h.renderer.map).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await h.controller.start('mock-walk');
    h.emit(moved(0)); await flush();
    h.emit(moved(20)); h.emit(moved(40)); h.emit(moved(60));
    expect(h.renderer.map).toHaveBeenCalledTimes(1);
    release(image); await flush(); await vi.advanceTimersByTimeAsync(5000);
    expect(h.renderer.map).toHaveBeenCalledTimes(2);
    expect(vi.mocked(h.renderer.map).mock.calls[1][0]).toEqual(moved(60));
    await h.controller.stop();
  });

  it('drops a render that completes after stop and unsubscribes', async () => {
    const h = harness();
    let release!: (frame: Frame) => void;
    vi.mocked(h.renderer.map).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await h.controller.start('mock-walk'); h.emit(moved(0)); await flush();
    await h.controller.stop(); release(image); await flush();
    h.emit(moved(50)); await vi.advanceTimersByTimeAsync(10000);
    expect(h.source.stop).toHaveBeenCalledTimes(1);
    expect(h.display.send).not.toHaveBeenCalled();
    expect(h.controller.state.phase).toBe('stopped');
  });

  it('retains the successful frame on map failure and recovers on retry', async () => {
    const h = harness();
    await h.controller.start('mock-walk'); h.emit(moved(0)); await flush();
    vi.mocked(h.renderer.map).mockRejectedValueOnce(new AppError('map', '通信失敗'));
    await vi.advanceTimersByTimeAsync(5000); h.emit(moved(20)); await flush();
    expect(h.controller.state.issue?.kind).toBe('map');
    expect(h.onFrame).toHaveBeenCalledTimes(1);
    await h.controller.retry(); await flush();
    expect(h.controller.state.issue).toBeNull();
    expect(h.onFrame).toHaveBeenCalledTimes(2);
    await h.controller.stop();
  });

  it('marks missing updates as stale and clears the warning on the next fix', async () => {
    const h = harness();
    await h.controller.start('mock-static'); h.emit(moved(0)); await flush();
    await vi.advanceTimersByTimeAsync(30000);
    expect(h.controller.state.stale).toBe(true);
    h.emit(moved(0)); await flush();
    expect(h.controller.state.stale).toBe(false);
    expect(h.display.send).toHaveBeenCalledTimes(1);
    await h.controller.stop();
  });

  it('does not describe browser previews as G2 sends', async () => {
    const h = harness();
    vi.mocked(h.display.send).mockResolvedValue('preview');
    await h.controller.start('test-image');
    expect(h.controller.state.lastSentAt).toBeNull();
    expect(h.controller.state.sendResult).toContain('G2未送信');
    await h.controller.stop();
  });

  it('rejects old timestamps and does not replace an explicit permission error with a mock', async () => {
    const h = harness();
    await h.controller.start('real');
    h.error(new AppError('permission', '位置情報を許可してください'));
    expect(h.controller.state.mode).toBe('real');
    expect(h.controller.state.issue?.kind).toBe('permission');
    h.emit({ ...moved(0), timestamp: 20 }); await flush();
    h.emit({ ...moved(100), timestamp: 10 }); await flush();
    expect(h.controller.state.fix?.timestamp).toBe(20);
    expect(h.controller.state.issue).toBeNull();
    await h.controller.stop();
  });

  it('rearms real tracking on resume but respects a user stop', async () => {
    const h = harness();
    await h.controller.start('real'); await h.controller.resume();
    expect(h.source.stop).toHaveBeenCalledTimes(1);
    expect(h.source.start).toHaveBeenCalledTimes(2);
    await h.controller.stop(); await h.controller.resume();
    expect(h.source.start).toHaveBeenCalledTimes(2);
  });
});

async function tracking() {
  const h = harness();
  await h.controller.start('mock-static'); h.emit(moved(0)); await flush();
  return h;
}

async function openMenu(h: ReturnType<typeof harness>) {
  await h.controller.gesture('up'); await h.controller.gesture('down');
}

describe('glasses controls and marker pulses', () => {
  it('pulses only the marker without redrawing the map, and stops all pulses on stop', async () => {
    const h = await tracking();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.display.sendMarker).toHaveBeenLastCalledWith(image.marker.off, expect.any(AbortSignal));
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.display.sendMarker).toHaveBeenLastCalledWith(image.marker.on, expect.any(AbortSignal));
    expect(h.renderer.map).toHaveBeenCalledTimes(1);
    expect(h.display.send).toHaveBeenCalledTimes(1);
    await h.controller.stop();
    const pulses = vi.mocked(h.display.sendMarker).mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.display.sendMarker).toHaveBeenCalledTimes(pulses);
  });

  it('pauses pulses on errors and stale location, then resumes on a fresh fix', async () => {
    const h = await tracking();
    h.error(new AppError('location', '測位エラー'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.display.sendMarker).not.toHaveBeenCalled();
    h.emit(moved(0)); await vi.advanceTimersByTimeAsync(1000);
    expect(h.display.sendMarker).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30000);
    expect(h.controller.state.stale).toBe(true);
    const pulses = vi.mocked(h.display.sendMarker).mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.display.sendMarker).toHaveBeenCalledTimes(pulses);
    await h.controller.stop();
  });

  it('opens only on two scrolls within 1.5 seconds, initially highlighting the applied zoom', async () => {
    const h = await tracking();
    await h.controller.gesture('up');
    expect(h.controller.state.zoomMenu).toBeNull();
    await vi.advanceTimersByTimeAsync(1501);
    await h.controller.gesture('down');
    expect(h.controller.state.zoomMenu).toBeNull();
    await vi.advanceTimersByTimeAsync(1500);
    await h.controller.gesture('up');
    expect(h.controller.state.zoomMenu).toBe(17);
    expect(h.renderer.map).toHaveBeenCalledTimes(1);
    await h.controller.stop();
  });

  it('changes candidates within bounds without fetching another scale, and cancels without exiting', async () => {
    const h = await tracking(); await openMenu(h);
    for (let i = 0; i < 8; i++) await h.controller.gesture('up');
    expect(h.controller.state.zoomMenu).toBe(19);
    for (let i = 0; i < 8; i++) await h.controller.gesture('down');
    expect(h.controller.state.zoomMenu).toBe('widest');
    expect(h.controller.state.zoom).toBe(17);
    expect(h.renderer.map).toHaveBeenCalledTimes(1);
    await h.controller.gesture('double-tap');
    expect(h.controller.state.zoomMenu).toBeNull();
    expect(h.onExitRequest).not.toHaveBeenCalled();
    await h.controller.gesture('double-tap');
    expect(h.onExitRequest).toHaveBeenCalledTimes(1);
    await h.controller.stop();
  });

  it('resets the inactivity timeout only on interaction and cancels without applying', async () => {
    const h = await tracking(); await openMenu(h);
    await vi.advanceTimersByTimeAsync(9000);
    await h.controller.gesture('up');
    await vi.advanceTimersByTimeAsync(9000);
    expect(h.controller.state.zoomMenu).toBe(18);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.controller.state.zoomMenu).toBeNull();
    expect(h.controller.state.zoom).toBe(17);
    expect(h.renderer.map).toHaveBeenCalledTimes(1);
    await h.controller.stop();
  });

  it('applies the selected zoom immediately at the newest fix and saves it only after success', async () => {
    const h = await tracking();
    h.emit(moved(2)); await flush();
    await openMenu(h); await h.controller.gesture('up');
    let release!: (frame: Frame) => void;
    vi.mocked(h.renderer.map).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await h.controller.gesture('tap');
    expect(h.renderer.map).toHaveBeenLastCalledWith(moved(2), 18, expect.any(AbortSignal), 0);
    expect(h.controller.state.applyingZoom).toBe(true);
    expect(h.controller.state.zoom).toBe(17);
    expect(h.saveZoom).not.toHaveBeenCalled();
    await h.controller.gesture('up'); await h.controller.gesture('up');
    expect(h.renderer.map).toHaveBeenCalledTimes(2);
    release(image); await flush();
    expect(h.controller.state.zoom).toBe(18);
    expect(h.saveZoom).toHaveBeenCalledExactlyOnceWith(18);
    await h.controller.stop();
  });

  it('closes without redrawing when confirming the current scale', async () => {
    const h = await tracking(); await openMenu(h); await h.controller.gesture('tap');
    expect(h.controller.state.zoomMenu).toBeNull();
    expect(h.renderer.map).toHaveBeenCalledTimes(1);
    await h.controller.stop();
  });

  it('retains the old map and scale after zoom failure, and can explicitly retry the requested scale', async () => {
    const h = await tracking(); await openMenu(h); await h.controller.gesture('up');
    vi.mocked(h.renderer.map).mockRejectedValueOnce(new AppError('map', '地図失敗'));
    await h.controller.gesture('tap'); await flush();
    expect(h.controller.state.zoom).toBe(17);
    expect(h.controller.state.issue?.kind).toBe('map');
    expect(h.onFrame).toHaveBeenCalledTimes(1);
    expect(h.saveZoom).not.toHaveBeenCalled();
    h.emit(moved(100)); await vi.advanceTimersByTimeAsync(6000);
    expect(h.renderer.map).toHaveBeenCalledTimes(2);
    await h.controller.retry(); await flush();
    expect(h.renderer.map).toHaveBeenLastCalledWith(moved(100), 18, expect.any(AbortSignal), 0);
    expect(h.controller.state.zoom).toBe(18);
    expect(h.controller.state.issue).toBeNull();
    await h.controller.stop();
  });

  it('cancels an old walking render before applying a chosen scale', async () => {
    const h = await tracking(); await openMenu(h); await h.controller.gesture('up');
    let release!: (frame: Frame) => void;
    vi.mocked(h.renderer.map).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await vi.advanceTimersByTimeAsync(5000); h.emit(moved(20)); await flush();
    const signal = vi.mocked(h.renderer.map).mock.calls[1][2];
    await h.controller.gesture('tap');
    expect(signal.aborted).toBe(true);
    release(image); await flush();
    expect(h.renderer.map).toHaveBeenLastCalledWith(moved(20), 18, expect.any(AbortSignal), 0);
    expect(h.display.send).toHaveBeenCalledTimes(2);
    expect(h.controller.state.zoom).toBe(18);
    await h.controller.stop();
  });

  it('restores only supported zoom levels before tracking and clears menu timers on exit', async () => {
    const h = harness(); h.controller.restoreZoom(19); h.controller.restoreZoom(99);
    await h.controller.start('real'); h.emit(moved(0)); await flush();
    expect(h.renderer.map).toHaveBeenCalledWith(moved(0), 19, expect.any(AbortSignal), 0);
    await openMenu(h); await h.controller.stop();
    expect(h.controller.state.zoomMenu).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('finishes a slow marker transfer before starting a pending walking update', async () => {
    const h = await tracking();
    let release!: (result: 'success') => void;
    vi.mocked(h.display.sendMarker).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await vi.advanceTimersByTimeAsync(5000); h.emit(moved(20)); await flush();
    expect(h.renderer.map).toHaveBeenCalledTimes(1);
    release('success'); await flush();
    expect(h.renderer.map).toHaveBeenCalledTimes(2);
    await h.controller.stop();
  });
});

describe('tap visibility toggle', () => {
  it('starts blank without GPS or rendering, then shows, hides, and reacquires on consecutive taps', async () => {
    const h = harness(); h.controller.prepare('real');
    expect(h.controller.state.visible).toBe(false);
    expect(h.source.start).not.toHaveBeenCalled();
    expect(h.renderer.map).not.toHaveBeenCalled();
    await h.controller.gesture('tap'); h.emit(moved(0)); await flush();
    expect(h.controller.state.visible).toBe(true);
    expect(h.display.setVisible).toHaveBeenLastCalledWith(true);
    await h.controller.gesture('tap');
    expect(h.controller.state.visible).toBe(false);
    expect(h.source.stop).toHaveBeenCalledTimes(1);
    expect(h.display.setVisible).toHaveBeenLastCalledWith(false);
    const sends = vi.mocked(h.display.sendMarker).mock.calls.length;
    await h.controller.resume(); await vi.advanceTimersByTimeAsync(6000);
    expect(h.source.start).toHaveBeenCalledTimes(1);
    expect(h.display.sendMarker).toHaveBeenCalledTimes(sends);
    await h.controller.gesture('tap'); h.emit(moved(100)); await flush();
    expect(h.source.start).toHaveBeenCalledTimes(2);
    expect(h.renderer.map).toHaveBeenLastCalledWith(moved(100), 17, expect.any(AbortSignal), 0);
    await h.controller.stop();
  });

  it('can hide while a zoom is loading and never displays its late completion', async () => {
    const h = await tracking(); await openMenu(h); await h.controller.gesture('up');
    let release!: (frame: Frame) => void;
    vi.mocked(h.renderer.map).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await h.controller.gesture('tap');
    expect(h.controller.state.applyingZoom).toBe(true);
    await h.controller.gesture('tap');
    release(image); await flush();
    expect(h.controller.state.visible).toBe(false);
    expect(h.onFrame).toHaveBeenCalledTimes(1);
    expect(h.saveZoom).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(CONFIG.introDurationMs);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the latest toggle when taps arrive before the display has finished opening', async () => {
    const h = harness(); h.controller.prepare('real');
    let release!: () => void;
    vi.mocked(h.display.setVisible).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const opening = h.controller.gesture('tap');
    await h.controller.gesture('tap');
    release(); await opening;
    expect(h.controller.state.visible).toBe(false);
    expect(h.source.start).not.toHaveBeenCalled();
  });
});


describe('intro and native menu', () => {
  it('blinks both intro labels for six seconds, then stays completely blank without GPS', async () => {
    const h = harness(); h.controller.prepare('real');
    expect(h.controller.state.view).toBe('intro');
    for (let second = 0; second < 6; second++) {
      expect(h.controller.state.introVisible).toBe(second % 2 === 0);
      expect(h.display.setIntro).toHaveBeenLastCalledWith(second % 2 === 0);
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(h.controller.state.view).toBe('blank');
    expect(h.controller.state.introVisible).toBe(false);
    expect(h.source.start).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await h.controller.resume();
    expect(h.controller.state.view).toBe('blank');
  });

  it('cancels intro work when tapped and restarts the six seconds on hide', async () => {
    const h = harness(); h.controller.prepare('real');
    await vi.advanceTimersByTimeAsync(2500);
    await h.controller.gesture('tap'); h.emit(moved(0)); await flush();
    const count = vi.mocked(h.display.setIntro).mock.calls.length;
    await vi.advanceTimersByTimeAsync(6500);
    expect(h.display.setIntro).toHaveBeenCalledTimes(count);
    await h.controller.gesture('tap');
    expect(h.controller.state.introVisible).toBe(true);
    await vi.advanceTimersByTimeAsync(6000);
    expect(h.controller.state.view).toBe('blank');
  });

  it('pauses rendering under the native menu without restarting GPS and applies the action after dismissal', async () => {
    const h = await tracking();
    await h.controller.overlay(true);
    await h.controller.nativeMenu('orientation');
    expect(h.controller.state.orientation).toBe('north');
    h.emit({ ...moved(30), accuracy: 5 }); await vi.advanceTimersByTimeAsync(5000);
    expect(h.renderer.map).toHaveBeenCalledTimes(1);
    expect(h.display.sendMarker).not.toHaveBeenCalled();
    await h.controller.overlay(false); await flush();
    expect(h.controller.state.orientation).toBe('travel');
    expect(h.display.setOrientation).toHaveBeenCalledWith('travel');
    expect(h.saveOrientation).toHaveBeenCalledWith('travel');
    expect(h.source.start).toHaveBeenCalledTimes(1);
    expect(h.source.stop).not.toHaveBeenCalled();
    expect(h.renderer.map).toHaveBeenCalledTimes(2);
    await h.controller.stop();
  });

  it('keeps orientation waiting until reliable motion, holds it at rest, and resets it on hide', async () => {
    const h = harness(); h.controller.restoreOrientation('travel');
    await h.controller.start('real'); h.emit({ ...moved(0), accuracy: 8 }); await flush();
    expect(h.controller.state.bearing).toBeNull();
    h.emit({ ...moved(12), accuracy: 8 }); await vi.advanceTimersByTimeAsync(5000);
    expect(h.controller.state.bearing).toBeNull();
    const east = { ...moved(0), longitude: MOCK_ORIGIN.longitude + 0.001, accuracy: 8 };
    h.emit(east); await vi.advanceTimersByTimeAsync(5000);
    expect(h.controller.state.bearing).toBeCloseTo(90, 2);
    expect(h.controller.state.renderedBearing).toBeCloseTo(90, 2);
    const angle = h.controller.state.bearing;
    h.emit({ ...east, longitude: east.longitude + 0.00001 }); await flush();
    expect(h.controller.state.bearing).toBe(angle);
    await h.controller.gesture('tap');
    expect(h.controller.state.bearing).toBeNull();
    expect(h.controller.state.orientation).toBe('travel');
    h.controller.dispose();
  });

  it('changes hidden orientation without displaying the map or extending the intro', async () => {
    const h = harness(); h.controller.prepare('real');
    await vi.advanceTimersByTimeAsync(4000);
    await h.controller.overlay(true); await h.controller.nativeMenu('orientation');
    await h.controller.overlay(false);
    expect(h.controller.state.visible).toBe(false);
    expect(h.source.start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.controller.state.view).toBe('blank');
  });

  it('keeps GPS active in credits, supports paging/back, and resumes the latest fix', async () => {
    const h = await tracking();
    await h.controller.overlay(true); await h.controller.nativeMenu('credits'); await h.controller.overlay(false);
    expect(h.controller.state.view).toBe('credits');
    await h.controller.gesture('down');
    expect(h.display.setCredits).toHaveBeenLastCalledWith(1);
    h.emit(moved(80)); await vi.advanceTimersByTimeAsync(6000);
    expect(h.renderer.map).toHaveBeenCalledTimes(1);
    expect(h.source.stop).not.toHaveBeenCalled();
    await h.controller.gesture('tap'); await flush();
    expect(h.controller.state.view).toBe('map');
    expect(vi.mocked(h.renderer.map).mock.lastCall?.[0]).toEqual(moved(80));
    await h.controller.stop();
  });

  it('returns from credits to an expired blank screen, without restarting the intro', async () => {
    const h = harness(); h.controller.prepare('real');
    await h.controller.nativeMenu('credits'); await vi.advanceTimersByTimeAsync(7000);
    await h.controller.gesture('double-tap');
    expect(h.controller.state.view).toBe('blank');
    expect(h.display.setIntro).toHaveBeenLastCalledWith(false);
    expect(h.onExitRequest).not.toHaveBeenCalled();
    expect(h.source.start).not.toHaveBeenCalled();
  });

  it('resolves Widest only on confirmation and persists the selection rather than its resolved zoom', async () => {
    const h = await tracking(); await openMenu(h);
    for (let i = 0; i < 6; i++) await h.controller.gesture('down');
    expect(h.controller.state.zoomMenu).toBe('widest');
    expect(h.renderer.map).toHaveBeenCalledTimes(1);
    await h.controller.gesture('tap'); await flush();
    expect(h.renderer.map).toHaveBeenLastCalledWith(moved(0), 7, expect.any(AbortSignal), 0);
    expect(h.controller.state.zoom).toBe('widest');
    expect(h.saveZoom).toHaveBeenCalledWith('widest');
    await h.controller.stop();
  });
});

it('starts the hide intro while native GPS cleanup is still pending', async () => {
  const h = await tracking();
  let release!: () => void;
  vi.mocked(h.source.stop).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const hiding = h.controller.gesture('tap'); await flush();
  expect(h.controller.state.introVisible).toBe(true);
  await vi.advanceTimersByTimeAsync(6000);
  expect(h.controller.state.view).toBe('blank');
  release(); await hiding;
  expect(h.controller.state.view).toBe('blank');
});

it('restores the old map before attempting a direction change that can fail', async () => {
  const h = await tracking();
  const events: string[] = [];
  vi.mocked(h.display.send).mockImplementation(async () => { events.push('restore'); return 'success'; });
  vi.mocked(h.renderer.map).mockImplementationOnce(async () => { events.push('render'); throw new AppError('map', 'offline'); });
  await h.controller.overlay(true); await h.controller.nativeMenu('orientation'); await h.controller.overlay(false); await flush();
  expect(events).toEqual(['restore', 'render']);
  expect(h.controller.state.renderedBearing).toBe(0);
  expect(h.controller.state.issue?.kind).toBe('map');
  await h.controller.stop();
});

it('clears scale choices when the native overlay interrupts scale selection', async () => {
  const h = await tracking(); await openMenu(h);
  await h.controller.overlay(true); await h.controller.overlay(false);
  expect(h.controller.state.view).toBe('map');
  expect(h.controller.state.zoomMenu).toBeNull();
  expect(h.display.setZoomMenu).toHaveBeenLastCalledWith(null);
  await h.controller.stop();
});

it('restores a test image completed while the native menu is open', async () => {
  const h = harness();
  let release!: (frame: Frame) => void;
  vi.mocked(h.renderer.testImage).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const starting = h.controller.start('test-image'); await flush();
  await h.controller.overlay(true); release(image); await starting;
  expect(h.display.send).not.toHaveBeenCalled();
  await h.controller.overlay(false); await flush();
  expect(h.display.send).toHaveBeenCalledTimes(1);
  expect(h.controller.state.phase).toBe('tracking');
  await h.controller.stop();
});


it.each([
  ['1km', 3, 14], ['5km', 4, 11], ['10km', 5, 10],
] as const)('applies and saves %s only after confirming the scrolled candidate', async (range, scrolls, tileZoom) => {
  const h = await tracking(); await openMenu(h);
  for (let i = 0; i < scrolls; i++) await h.controller.gesture('down');
  expect(h.controller.state.zoomMenu).toBe(range);
  expect(h.controller.state.zoom).toBe(17);
  expect(h.renderer.map).toHaveBeenCalledTimes(1);
  await h.controller.gesture('tap'); await flush();
  expect(h.renderer.map).toHaveBeenLastCalledWith(moved(0), tileZoom, expect.any(AbortSignal), 0);
  expect(h.controller.state.zoom).toBe(range);
  expect(h.saveZoom).toHaveBeenCalledWith(range);
  await h.controller.stop();
});
