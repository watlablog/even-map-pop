import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MapPopController } from '../src/controller';
import { MOCK_ORIGIN } from '../src/config';
import { AppError } from '../src/types';
import type { Display, Fix, Frame, LocationSource, MapRenderer } from '../src/types';

const image: Frame = { bytes: new Uint8Array([137, 80, 78, 71]), preview: {} as HTMLCanvasElement, kind: 'map' };
function harness() {
  let emit!: (fix: Fix) => void;
  let error!: (failure: unknown) => void;
  const source: LocationSource = {
    start: vi.fn(async (onFix, onError) => { emit = onFix; error = onError; }), stop: vi.fn(async () => undefined),
  };
  const display: Display = { send: vi.fn(async () => 'success' as const), status: vi.fn(async () => undefined) };
  const renderer: MapRenderer = { testImage: vi.fn(async () => image), map: vi.fn(async () => image) };
  const onFrame = vi.fn();
  const controller = new MapPopController({ display, renderer, sourceFor: () => source, onChange: vi.fn(), onFrame });
  return { controller, source, display, renderer, onFrame, emit: (fix: Fix) => emit(fix), error: (failure: unknown) => error(failure) };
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
