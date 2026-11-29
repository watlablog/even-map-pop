import { speechAudio } from './fixtures';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { VoiceSearchController, searchPanel } from '../src/voice-search';
import { MOCK_ORIGIN } from '../src/config';
import type { Destination } from '../src/types';

const place: Destination = { ...MOCK_ORIGIN, id: 'N:1', name: '喫茶店', detail: '東京', source: 'photon' };
function harness() {
  const audio = { start: vi.fn(async () => undefined), stop: vi.fn(async () => speechAudio()), cancel: vi.fn(async () => undefined) };
  const recognizer = { prepare: vi.fn(async () => undefined), transcribe: vi.fn(async () => '近くのカフェ。'), dispose: vi.fn() };
  const provider = { search: vi.fn<import('../src/places').PlaceSearchProvider['search']>(async () => ({ places: [place], cached: false, canExpand: true })) };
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
  await vi.advanceTimersByTimeAsync(2000); expect(h.controller.state.message).toContain('2秒');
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

it('searches typed text without preparing a model or recording and still requires selection', async () => {
  const h = harness(); await h.controller.submitText('川崎市役所');
  expect(h.controller.state).toMatchObject({ stage: 'results', input: '川崎市役所', inputSource: 'typed' });
  expect(h.audio.start).not.toHaveBeenCalled(); expect(h.recognizer.prepare).not.toHaveBeenCalled();
  expect(h.select).not.toHaveBeenCalled();
  await h.controller.select(place); expect(h.select).toHaveBeenCalledExactlyOnceWith(place);
});

it('discards a slow previous typed search after a replacement is submitted', async () => {
  const h = harness(); let release!: (value: Awaited<ReturnType<typeof h.provider.search>>) => void;
  h.provider.search.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const previous = h.controller.submitText('古い検索'); await vi.advanceTimersByTimeAsync(0);
  await h.controller.submitText('新しい検索');
  release({ places: [{ ...place, id: 'N:99', name: '古い結果' }], cached: false, canExpand: false });
  await previous;
  expect(h.controller.state.query).toBe('新しい検索');
  expect(h.controller.state.places.map(p => p.id)).toEqual([place.id]);
  await h.controller.cancel(); expect(vi.getTimerCount()).toBe(0);
});

it('converts text concurrently with explicit location acquisition and uses the same prepared query', async () => {
  const h = harness(); let release!: (fix: typeof MOCK_ORIGIN) => void;
  const origin = vi.fn(() => new Promise<typeof MOCK_ORIGIN>(resolve => { release = resolve; }));
  const prepared = { text: '川崎市役所', nearby: false, category: null, station: false, candidates: ['川崎市役所', 'かわさきしやくしょ'] };
  const provider = { ...h.provider, prepare: vi.fn(async () => prepared) };
  const controller = new VoiceSearchController({ audio: h.audio, recognizer: h.recognizer, provider, origin, change: h.change, select: h.select, close: h.close });
  const search = controller.submitText('かわさきしやくしょ'); await vi.advanceTimersByTimeAsync(0);
  expect(provider.prepare).toHaveBeenCalledTimes(1); expect(origin).toHaveBeenCalledTimes(1);
  expect(provider.search).not.toHaveBeenCalled();
  release(MOCK_ORIGIN); await search;
  expect(provider.search).toHaveBeenCalledWith('かわさきしやくしょ', MOCK_ORIGIN, 1000, expect.any(AbortSignal), { forceRefresh: false, prepared });
  expect(controller.state.query).toBe('川崎市役所'); await controller.cancel();
});

it('ends a stalled search at twenty seconds, aborts its work and ignores its late result', async () => {
  const h = harness(); let release!: (value: Awaited<ReturnType<typeof h.provider.search>>) => void;
  h.provider.search.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const search = h.controller.submitText('川崎市役所'); await vi.advanceTimersByTimeAsync(3000);
  expect(h.controller.state.message).toContain('3秒');
  const signal = h.provider.search.mock.calls[0][3];
  await vi.advanceTimersByTimeAsync(17000); await search;
  expect(signal.aborted).toBe(true); expect(h.controller.state.stage).toBe('error');
  expect(h.controller.state.message).toContain('20秒'); expect(vi.getTimerCount()).toBe(0);
  release({ places: [place], cached: false, canExpand: true }); await vi.advanceTimersByTimeAsync(0);
  expect(h.controller.state.stage).toBe('error'); expect(h.controller.state.places).toEqual([]);
});

it('replaces active recording with typed input and ignores a late recognition', async () => {
  const h = harness(); let release!: (text: string) => void;
  h.recognizer.transcribe.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  await h.controller.start(); const finish = h.controller.finish(); await vi.advanceTimersByTimeAsync(0);
  await h.controller.submitText('ラゾーナ川崎'); release('古い音声'); await finish;
  expect(h.provider.search).toHaveBeenCalledTimes(1);
  expect(h.controller.state.input).toBe('ラゾーナ川崎');
  expect(h.audio.cancel.mock.calls.length).toBeGreaterThanOrEqual(2);
  await h.controller.cancel();
});
