import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MapPopController } from '../src/controller';
import { CONFIG, MOCK_ORIGIN } from '../src/config';
import { AppError } from '../src/types';
import type { Display, Fix, Frame, LocationSource, MapRenderer } from '../src/types';
import { image, speechAudio } from './fixtures';

function harness(voice?: { audio: import('../src/audio').AudioCapture; recognizer: import('../src/speech').SpeechRecognizer; provider: import('../src/places').PlaceSearchProvider }) {
  let lastFix = moved(0);
  let emit!: (fix: Fix) => void;
  let error!: (failure: unknown) => void;
  const source: LocationSource = {
    requestCurrent: vi.fn(async () => lastFix),
    start: vi.fn(async (onFix, onError) => { emit = onFix; error = onError; }), stop: vi.fn(async () => undefined),
  };
  const display: Display = { send: vi.fn(async () => 'success' as const), status: vi.fn(async () => undefined),
    sendMarker: vi.fn(async () => 'success' as const), setZoomMenu: vi.fn(async () => undefined), setVisible: vi.fn(async () => undefined),
    setIntro: vi.fn(async () => undefined), setOrientation: vi.fn(async () => undefined), setCredits: vi.fn(async () => undefined), setSearch: vi.fn(async () => undefined), setDestination: vi.fn() };
  const renderer: MapRenderer = { testImage: vi.fn(async () => image), map: vi.fn(async (fix, zoom) => ({ ...image, bytes: new TextEncoder().encode(JSON.stringify([fix, zoom])) })) };
  const onFrame = vi.fn();
  const saveZoom = vi.fn(async () => undefined);
  const saveOrientation = vi.fn(async () => undefined);
  const onExitRequest = vi.fn(async () => undefined);
  const controller = new MapPopController({ display, renderer, sourceFor: () => source, onChange: vi.fn(), onFrame, saveZoom, saveOrientation, onExitRequest, voice });
  return { controller, source, display, renderer, onFrame, saveZoom, saveOrientation, onExitRequest, emit: (fix: Fix) => { lastFix = fix; emit(fix); }, error: (failure: unknown) => error(failure) };
}
const moved = (meters: number): Fix => ({ ...MOCK_ORIGIN, latitude: MOCK_ORIGIN.latitude + meters / 111195 });
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-27T12:00:00Z')); });
afterEach(() => vi.useRealTimers());

describe('walking updates', () => {
  it('sends the first fix immediately, suppresses sub-2m jitter and updates at most once a second', async () => {
    const h = harness(); await h.controller.start('mock-walk');
    h.emit(moved(0)); await flush();
    h.emit(moved(1)); await vi.advanceTimersByTimeAsync(500);
    expect(h.display.send).toHaveBeenCalledTimes(1);
    h.emit(moved(3)); await flush();
    expect(h.display.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.display.send).toHaveBeenCalledTimes(2);
    h.emit(moved(6)); h.emit(moved(9)); await flush();
    expect(h.display.send).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.display.send).toHaveBeenCalledTimes(3);
    expect(vi.mocked(h.renderer.map).mock.lastCall![0]).toEqual(moved(9));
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
    h.emit({ ...moved(0), timestamp: Date.now() }); await flush();
    h.emit({ ...moved(100), timestamp: Date.now() - 1000 }); await flush();
    expect(h.controller.state.fix?.timestamp).toBe(Date.now());
    expect(h.controller.state.issue).toBeNull();
    await h.controller.stop();
  });

  it('keeps healthy real tracking on resume and respects a user stop', async () => {
    const h = harness();
    await h.controller.start('real'); await h.controller.resume();
    expect(h.source.stop).not.toHaveBeenCalled();
    expect(h.source.start).toHaveBeenCalledTimes(1);
    await h.controller.stop(); await h.controller.resume();
    expect(h.source.start).toHaveBeenCalledTimes(1);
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
    expect(h.display.sendMarker).toHaveBeenCalledTimes(2);
    expect(h.display.sendMarker).toHaveBeenLastCalledWith(image.marker.on, expect.any(AbortSignal));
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
    await vi.advanceTimersByTimeAsync(1000);
    const east = { ...moved(0), longitude: MOCK_ORIGIN.longitude + 0.001, accuracy: 8, speed: 1.2, heading: 90 };
    h.emit({ ...east, longitude: MOCK_ORIGIN.longitude + 0.00001 }); await flush();
    expect(h.controller.state.bearing).toBeNull();
    await vi.advanceTimersByTimeAsync(1000); h.emit(east); await flush();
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


function searchHarness() {
  const destination = { ...moved(500), id: 'N:7', name: '目的地カフェ', detail: '東京', source: 'photon' as const };
  const audio = { start: vi.fn(async () => undefined), stop: vi.fn(async () => speechAudio()), cancel: vi.fn(async () => undefined) };
  const recognizer = { prepare: vi.fn<import('../src/speech').SpeechRecognizer['prepare']>(async () => undefined), transcribe: vi.fn(async () => '近くのカフェ'), dispose: vi.fn() };
  const provider = { search: vi.fn(async () => ({ places: [destination], cached: false, canExpand: true })) };
  return { ...harness({ audio, recognizer, provider }), audio, recognizer, provider, destination };
}

it('keeps GPS active but suspends map and marker writes during voice search, then fits a destination once', async () => {
  const h = searchHarness(); await h.controller.start('mock-static'); h.emit(moved(0)); await flush();
  await h.controller.nativeMenu('voice-search');
  expect(h.controller.state.view).toBe('search'); expect(h.controller.state.search?.stage).toBe('recording');
  h.emit(moved(20)); await vi.advanceTimersByTimeAsync(2000);
  expect(h.renderer.map).toHaveBeenCalledTimes(1); expect(h.display.sendMarker).not.toHaveBeenCalled();
  await h.controller.gesture('tap'); expect(h.controller.state.search?.stage).toBe('results');
  expect(h.controller.state.destination).toBeNull();
  await h.controller.gesture('tap'); await flush();
  expect(h.controller.state.destination).toEqual(h.destination);
  expect(h.controller.state.zoom).toBe('overview'); expect(h.controller.state.visible).toBe(true);
  expect(h.saveZoom).not.toHaveBeenCalled();
  const fitted = vi.mocked(h.renderer.map).mock.lastCall![1];
  expect(vi.mocked(h.renderer.map).mock.lastCall![4]).toEqual(h.destination);
  h.emit(moved(60)); await vi.advanceTimersByTimeAsync(5000);
  expect(vi.mocked(h.renderer.map).mock.lastCall![1]).toBe(fitted);
  await h.controller.gesture('tap'); await h.controller.gesture('tap'); h.emit(moved(60)); await flush();
  expect(h.controller.state.zoom).toBe(17);
  await h.controller.stop();
});

it('cancels a search entered from blank without restarting the expired intro or leaving GPS active', async () => {
  const h = searchHarness(); h.controller.prepare('mock-static'); await vi.advanceTimersByTimeAsync(7000);
  await h.controller.openSearch(); await flush();
  expect(h.controller.state.visible).toBe(false); expect(h.controller.state.running).toBe(true);
  await h.controller.gesture('double-tap');
  expect(h.controller.state.view).toBe('blank'); expect(h.controller.state.running).toBe(false);
  expect(h.source.stop).not.toHaveBeenCalled(); expect(h.source.start).not.toHaveBeenCalled(); expect(h.audio.cancel).toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('restores the original intro deadline after cancelling search before six seconds', async () => {
  const h = searchHarness(); h.controller.prepare('mock-static'); await vi.advanceTimersByTimeAsync(2000);
  await h.controller.openSearch(); await flush();
  await h.controller.gesture('double-tap'); expect(h.controller.state.view).toBe('intro');
  await vi.advanceTimersByTimeAsync(4000); expect(h.controller.state.view).toBe('blank');
});

it('stops recording when the system menu opens and returns without rearming it', async () => {
  const h = searchHarness(); await h.controller.start('mock-static'); h.emit(moved(0)); await flush();
  await h.controller.openSearch(); await h.controller.overlay(true); await h.controller.overlay(false); await flush();
  expect(h.controller.state.view).toBe('map'); expect(h.controller.state.search).toBeNull();
  expect(h.audio.cancel).toHaveBeenCalled(); expect(h.audio.start).toHaveBeenCalledTimes(1);
  expect(h.source.start).toHaveBeenCalledTimes(1); await h.controller.stop();
});

it('clears a destination and returns from overview to the saved manual scale', async () => {
  const h = searchHarness(); h.controller.restoreZoom('5km');
  await h.controller.start('mock-static'); h.emit(moved(0)); await flush();
  await h.controller.selectDestination(h.destination); await flush();
  expect(h.controller.state.zoom).toBe('overview');
  await h.controller.nativeMenu('clear-destination'); await flush();
  expect(h.controller.state.zoom).toBe('5km'); expect(h.controller.state.destination).toBeNull();
  await h.controller.stop();
});

it('still stops GPS and clears the display when microphone shutdown fails during search exit', async () => {
  const h = searchHarness(); await h.controller.start('mock-static'); h.emit(moved(0)); await flush();
  await h.controller.openSearch(); h.audio.cancel.mockRejectedValueOnce(new Error('マイク停止不明'));
  await h.controller.stop();
  expect(h.source.stop).toHaveBeenCalledTimes(1);
  expect(h.controller.state.running).toBe(false); expect(h.controller.state.visible).toBe(false);
  expect(h.controller.state.issue).toEqual({ kind: 'connection', message: 'マイク停止不明' });
  expect(vi.getTimerCount()).toBe(0);
});

it('reacquires location explicitly before searching, and does not contact search on location failure', async () => {
  const h = searchHarness(); await h.controller.start('real'); h.emit(moved(0)); await flush();
  await h.controller.openSearch();
  vi.mocked(h.source.requestCurrent).mockRejectedValueOnce(new AppError('location', '再取得失敗'));
  await h.controller.gesture('tap');
  expect(h.controller.state.search?.message).toContain('再取得失敗');
  expect(h.provider.search).not.toHaveBeenCalled(); expect(h.controller.state.destination).toBeNull();
  vi.mocked(h.source.requestCurrent).mockResolvedValueOnce(moved(500));
  await h.controller.gesture('tap');
  expect(h.provider.search).toHaveBeenCalledWith('近くのカフェ', moved(500), 1000, expect.any(AbortSignal), { forceRefresh: true });
  expect(h.controller.state.fix).toEqual(moved(500)); await h.controller.stop();
});
it('does not start continuous GPS for recording or results when search was opened from blank', async () => {
  const h = searchHarness(); h.controller.prepare('real'); await h.controller.openSearch();
  expect(h.source.start).not.toHaveBeenCalled(); expect(h.source.requestCurrent).not.toHaveBeenCalled();
  await h.controller.gesture('tap'); expect(h.source.requestCurrent).toHaveBeenCalledTimes(1);
  expect(h.source.start).not.toHaveBeenCalled();
  await h.controller.gesture('tap'); await flush();
  expect(h.controller.state.zoom).toBe('overview'); expect(h.source.start).toHaveBeenCalledTimes(1);
  expect(h.provider.search).toHaveBeenCalledTimes(1); await h.controller.stop();
});
it('cancels recording when phone controls switch to a map, so stop cannot leave an orphaned mic', async () => {
  const h = searchHarness(); await h.controller.openSearch();
  expect(h.controller.state.search?.stage).toBe('recording');
  const previous = h.audio.cancel.mock.calls.length;
  await h.controller.start('real'); await h.controller.stop();
  expect(h.audio.cancel.mock.calls.length).toBeGreaterThan(previous);
  await vi.advanceTimersByTimeAsync(11000); expect(h.recognizer.transcribe).not.toHaveBeenCalled();
  expect(h.provider.search).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
});
it('stops GPS and hides immediately even if microphone shutdown is still pending', async () => {
  const h = searchHarness(); await h.controller.start('real'); h.emit(moved(0)); await flush(); await h.controller.openSearch();
  let release!: () => void;
  h.audio.cancel.mockImplementationOnce(() => new Promise<undefined>(resolve => { release = () => resolve(undefined); }));
  const stopping = h.controller.stop(); await flush();
  expect(h.source.stop).toHaveBeenCalledTimes(1); expect(h.display.setVisible).toHaveBeenLastCalledWith(false);
  expect(h.controller.state.running).toBe(false); release(); await stopping;
});
it('bounds transient map recovery to three retries and pauses permanent map errors', async () => {
  const { MapFetchError } = await import('../src/types');
  const h = harness(); vi.mocked(h.renderer.map).mockRejectedValue(new MapFetchError('offline', true));
  await h.controller.start('real'); h.emit(moved(0)); await flush();
  for (const delay of [5000, 15000, 60000]) await vi.advanceTimersByTimeAsync(delay);
  expect(h.renderer.map).toHaveBeenCalledTimes(4);
  h.emit(moved(30)); await vi.advanceTimersByTimeAsync(120000); expect(h.renderer.map).toHaveBeenCalledTimes(4);
  vi.mocked(h.renderer.map).mockRejectedValue(new MapFetchError('blocked', false, 403));
  await h.controller.retry(); await flush();
  expect(h.renderer.map).toHaveBeenCalledTimes(5);
  h.emit(moved(60)); await vi.advanceTimersByTimeAsync(120000); expect(h.renderer.map).toHaveBeenCalledTimes(5);
  await h.controller.stop();
});
it('skips identical map bytes without suppressing restores after a native page rebuild', async () => {
  const h = harness(); vi.mocked(h.renderer.map).mockResolvedValue(image);
  await h.controller.start('real'); h.emit(moved(0)); await flush();
  h.emit(moved(20)); await vi.advanceTimersByTimeAsync(5000);
  expect(h.renderer.map).toHaveBeenCalledTimes(2); expect(h.display.send).toHaveBeenCalledTimes(1);
  await h.controller.nativeMenu('credits'); await h.controller.gesture('tap'); await flush();
  expect(h.display.send).toHaveBeenCalledTimes(2); await h.controller.stop();
});
it('rejects malformed timestamp metadata without rejecting the next correctly ordered fix', async () => {
  const h = harness(); await h.controller.start('real');
  h.emit({ ...moved(0), timestamp: Date.now() + 3600000 });
  h.emit({ ...moved(20), timestamp: Date.now() });
  expect(h.controller.state.fix!.latitude).toBe(moved(20).latitude); await h.controller.stop();
});
it('restarts a stale subscription once on resume while preserving scale, bearing and destination', async () => {
  const h = searchHarness(); h.controller.restoreZoom('5km'); await h.controller.start('real'); h.emit(moved(0)); await flush();
  h.controller.state.bearing = 90; const frameCount = h.onFrame.mock.calls.length;
  await vi.advanceTimersByTimeAsync(31000); await h.controller.resume();
  expect(h.source.start).toHaveBeenCalledTimes(2); expect(h.source.stop).toHaveBeenCalledTimes(1);
  expect(h.controller.state.zoom).toBe('5km'); expect(h.controller.state.bearing).toBe(90);
  expect(h.onFrame).toHaveBeenCalledTimes(frameCount); await h.controller.stop();
});

it('does not make an old measurement fresh merely because its packet is received again', async () => {
  const h = harness(); await h.controller.start('real'); const stamp = Date.now();
  h.emit({ ...moved(0), timestamp: stamp }); await flush();
  await vi.advanceTimersByTimeAsync(31000); h.emit({ ...moved(0), timestamp: stamp });
  expect(h.controller.state.stale).toBe(true);
  h.emit({ ...moved(0), timestamp: Date.now() }); expect(h.controller.state.stale).toBe(false);
  await h.controller.stop();
});
it('stops recording on a native display failure and exposes an error with a working double-tap exit', async () => {
  const h = searchHarness();
  let reject!: (error: Error) => void;
  vi.mocked(h.display.setSearch).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  await h.controller.openSearch();
  reject(new Error('検索画面を更新できません。')); await flush();
  expect(h.controller.state.search).toMatchObject({ stage: 'error', displayFailed: true, message: '検索画面を更新できません。' });
  expect(h.recognizer.dispose).toHaveBeenCalledOnce(); expect(h.audio.cancel).toHaveBeenCalled();
  const writes = vi.mocked(h.display.setSearch).mock.calls.length;
  await vi.advanceTimersByTimeAsync(12000);
  expect(h.recognizer.transcribe).not.toHaveBeenCalled();
  expect(h.display.setSearch).toHaveBeenCalledTimes(writes);
  await h.controller.gesture('tap'); expect(h.audio.start).toHaveBeenCalledTimes(1);
  await h.controller.gesture('double-tap'); expect(h.controller.state.view).toBe('blank');
  await h.controller.openSearch(); expect(h.controller.state.search?.stage).toBe('recording');
  await h.controller.stop(); expect(vi.getTimerCount()).toBe(0);
});
it('ignores a delayed display failure from a search closed before a new search starts', async () => {
  const h = searchHarness(); let reject!: (error: Error) => void;
  vi.mocked(h.display.setSearch).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  await h.controller.openSearch(); await h.controller.gesture('double-tap'); await h.controller.openSearch();
  reject(new Error('古い画面')); await flush();
  expect(h.controller.state.search?.stage).toBe('recording'); expect(h.recognizer.dispose).not.toHaveBeenCalled();
  expect(h.controller.state.issue).toBeNull(); await h.controller.stop();
});
it('leaves the preparing stage and cancels its pending load when native page creation fails', async () => {
  const h = searchHarness(); let reject!: (error: Error) => void;
  vi.mocked(h.display.setSearch).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  h.recognizer.prepare.mockImplementationOnce(signal => new Promise((_, fail) => {
    signal.addEventListener('abort', () => fail(new DOMException('cancelled', 'AbortError')), { once: true });
  }));
  const opening = h.controller.openSearch(); await flush();
  expect(h.recognizer.prepare).toHaveBeenCalledOnce();
  expect(h.controller.state.search?.stage).toBe('preparing');
  reject(new Error('画面作成失敗')); await opening; await flush();
  expect(h.controller.state.search).toMatchObject({ stage: 'error', displayFailed: true, message: '画面作成失敗' });
  expect(h.recognizer.dispose).toHaveBeenCalledOnce(); expect(h.audio.start).not.toHaveBeenCalled();
  await h.controller.gesture('double-tap'); expect(h.controller.state.view).toBe('blank');
  expect(vi.getTimerCount()).toBe(0);
});

it('renders a newly confirmed heading without requiring another ten meters or five seconds', async () => {
  const h = harness(); h.controller.restoreOrientation('travel');
  await h.controller.start('real'); h.emit({ ...moved(0), heading: 90, speed: 1, accuracy: 5 }); await flush();
  await vi.advanceTimersByTimeAsync(1000);
  h.emit({ ...moved(1), heading: 90, speed: 1, accuracy: 5 }); await flush();
  expect(h.renderer.map).toHaveBeenCalledTimes(2);
  expect(h.controller.state.renderedBearing).toBeCloseTo(90);
  await h.controller.stop();
});

it('keeps marker phases independent of continuous map redraws', async () => {
  const h = harness(); await h.controller.start('real'); h.emit(moved(0)); await flush();
  for (let i = 1; i <= 5; i++) { await vi.advanceTimersByTimeAsync(1000); h.emit(moved(i * 3)); await flush(); }
  const phases = vi.mocked(h.display.send).mock.calls.map(call => call[2]);
  expect(phases).toEqual([true, false, true, false, true, false]);
  expect(h.controller.state.markerVisible).toBe(false);
  await h.controller.stop(); expect(vi.getTimerCount()).toBe(0);
});

it('continues cached rotation and blinking while data for another coverage is being fetched', async () => {
  const h = harness(); let release!: () => void;
  h.renderer.renderCached = vi.fn<NonNullable<MapRenderer['renderCached']>>().mockImplementation(async () => image);
  h.renderer.ensureData = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
  await h.controller.start('real'); h.emit(moved(0)); await flush();
  vi.mocked(h.renderer.renderCached).mockResolvedValueOnce(null);
  await vi.advanceTimersByTimeAsync(1000); h.emit(moved(20)); await flush();
  expect(h.renderer.ensureData).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000); h.emit(moved(3)); await flush();
  expect(h.renderer.renderCached).toHaveBeenCalledTimes(3);
  expect(h.display.sendMarker).toHaveBeenCalled();
  expect(h.renderer.map).not.toHaveBeenCalled();
  release(); await flush(); await h.controller.stop();
});

it('draws the latest location once initial road data arrives and sends no partial map', async () => {
  const h = harness(); let release!: () => void, loaded = false;
  h.renderer.renderCached = vi.fn(async () => loaded ? image : null);
  h.renderer.ensureData = vi.fn(() => new Promise<void>(resolve => { release = () => { loaded = true; resolve(); }; }));
  await h.controller.start('real'); h.emit(moved(0)); await flush();
  h.emit(moved(20)); h.emit(moved(40)); await flush();
  expect(h.renderer.ensureData).toHaveBeenCalledTimes(1); expect(h.display.send).not.toHaveBeenCalled();
  release(); await flush();
  expect(vi.mocked(h.renderer.renderCached).mock.lastCall![0]).toEqual(moved(40));
  expect(h.display.send).toHaveBeenCalledTimes(1);
  await h.controller.stop();
});

it('aborts background data when hiding and never writes a late completed map', async () => {
  const h = harness(); let release!: () => void;
  h.renderer.renderCached = vi.fn(async () => null);
  h.renderer.ensureData = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
  await h.controller.start('real'); h.emit(moved(0)); await flush();
  const signal = vi.mocked(h.renderer.ensureData).mock.calls[0][2];
  await h.controller.stop(); expect(signal.aborted).toBe(true);
  release(); await flush(); expect(h.display.send).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
});

it('uses the common search and destination flow for typed text without arming the microphone', async () => {
  const h = searchHarness(); h.controller.prepare('mock-static');
  await h.controller.submitText('川崎市役所');
  expect(h.controller.state.search?.stage).toBe('results');
  expect(h.audio.start).not.toHaveBeenCalled(); expect(h.recognizer.prepare).not.toHaveBeenCalled();
  expect(h.source.start).not.toHaveBeenCalled();
  await h.controller.selectSearchResult(h.destination.id); await flush();
  expect(h.controller.state.destination).toEqual(h.destination);
  expect(h.controller.state.zoom).toBe('overview'); expect(h.controller.state.view).toBe('map');
  await h.controller.stop();
});

it('paces map updates using slow native acknowledgements while keeping only the newest pose', async () => {
  const h = harness();
  vi.mocked(h.display.send).mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve('success'), 2500)));
  await h.controller.start('real'); h.emit(moved(0)); await flush();
  await vi.advanceTimersByTimeAsync(1000); h.emit(moved(20));
  await vi.advanceTimersByTimeAsync(1500); h.emit(moved(30)); await flush();
  expect(h.display.send).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(624); expect(h.display.send).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1); expect(h.display.send).toHaveBeenCalledTimes(2);
  expect(vi.mocked(h.renderer.map).mock.lastCall![0]).toEqual(moved(30));
  expect(vi.mocked(h.display.send).mock.lastCall![2]).toBe(false);
  await h.controller.stop();
});

it('checks a moving heartbeat at wide scales but skips identical PNG transfers', async () => {
  const h = harness(); h.controller.restoreZoom('widest');
  await h.controller.start('real'); h.emit({ ...moved(0), speed: 1 }); await flush();
  for (let i = 0; i < 5; i++) { await vi.advanceTimersByTimeAsync(1000); h.emit({ ...moved(0), speed: 1 }); await flush(); }
  expect(h.renderer.map).toHaveBeenCalledTimes(2); expect(h.display.send).toHaveBeenCalledTimes(1);
  await h.controller.stop();
});
