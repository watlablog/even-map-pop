import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { VoiceSearchController, searchPanel } from '../src/voice-search';
import { MOCK_ORIGIN } from '../src/config';
import type { Destination } from '../src/types';

const place: Destination = { ...MOCK_ORIGIN, id: 'N:1', name: '喫茶店', detail: '東京', source: 'photon' };
function harness() {
  const audio = { start: vi.fn(async () => undefined), stop: vi.fn(async () => new Float32Array(16000).fill(0.05)), cancel: vi.fn(async () => undefined) };
  const recognizer = { prepare: vi.fn(async () => undefined), transcribe: vi.fn(async () => '近くのカフェ。'), dispose: vi.fn() };
  const provider = { search: vi.fn(async () => ({ places: [place], cached: false, canExpand: true })) };
  const select = vi.fn(async () => undefined), close = vi.fn(async () => undefined), change = vi.fn();
  const controller = new VoiceSearchController({ audio, recognizer, provider, origin: async () => MOCK_ORIGIN, change, select, close });
  return { controller, audio, recognizer, provider, select, close, change };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
it('starts from the menu, ends on tap and always requires a result selection', async () => {
  const h = harness(); await h.controller.start();
  expect(h.controller.state.stage).toBe('recording');
  await h.controller.gesture('tap');
  expect(h.controller.state.stage).toBe('results');
  expect(h.provider.search).toHaveBeenCalledWith('近くのカフェ。', MOCK_ORIGIN, 1000, expect.any(AbortSignal), { forceRefresh: false });
  expect(h.select).not.toHaveBeenCalled();
  expect(searchPanel(h.controller.state, MOCK_ORIGIN).rows[0]).toContain('直線');
  await h.controller.gesture('tap'); expect(h.select).toHaveBeenCalledExactlyOnceWith(place);
});
it('rejects silence without contacting either model or search provider', async () => {
  const h = harness(); h.audio.stop.mockResolvedValueOnce(new Float32Array(16000));
  await h.controller.start(); await h.controller.finish();
  expect(h.controller.state.stage).toBe('error'); expect(h.recognizer.transcribe).not.toHaveBeenCalled();
  expect(h.provider.search).not.toHaveBeenCalled(); await h.controller.cancel();
});
it('bounds recording at ten seconds and clears all recording timers', async () => {
  const h = harness(); await h.controller.start(); await vi.advanceTimersByTimeAsync(10000);
  expect(h.audio.stop).toHaveBeenCalledTimes(1); expect(h.controller.state.stage).toBe('results');
  expect(vi.getTimerCount()).toBe(0); await h.controller.cancel();
});
it('drops a recognition completed after cancellation without sending text to search', async () => {
  const h = harness(); let release!: (text: string) => void;
  h.recognizer.transcribe.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  await h.controller.start(); const finishing = h.controller.finish(); await vi.advanceTimersByTimeAsync(0);
  await h.controller.gesture('double-tap'); release('東京駅'); await finishing;
  expect(h.provider.search).not.toHaveBeenCalled(); expect(h.close).toHaveBeenCalledTimes(1);
});
it('retries the same query without recording again and expands only on explicit selection', async () => {
  const h = harness(); h.provider.search.mockRejectedValueOnce(new Error('offline'));
  await h.controller.start(); await h.controller.finish();
  expect(h.controller.state.stage).toBe('error');
  await h.controller.gesture('tap'); expect(h.controller.state.stage).toBe('results');
  await h.controller.gesture('down'); await h.controller.gesture('tap');
  expect(h.provider.search).toHaveBeenLastCalledWith('近くのカフェ。', MOCK_ORIGIN, 5000, expect.any(AbortSignal), { forceRefresh: false });
  expect(h.audio.start).toHaveBeenCalledTimes(1); await h.controller.cancel();
});

it('restores the parent screen even when native microphone shutdown fails', async () => {
  const h = harness(); await h.controller.start();
  h.audio.cancel.mockRejectedValueOnce(new Error('マイク停止不明'));
  await expect(h.controller.cancel()).rejects.toThrow('マイク停止不明');
  expect(h.close).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  expect(h.controller.state.query).toBe('');
});
