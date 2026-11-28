import { expect, it, vi } from 'vitest';
import { WorkerSpeechRecognizer } from '../src/speech';

function worker() {
  const fake = { onmessage: null as ((event: MessageEvent) => void) | null, onerror: null, postMessage: vi.fn(), terminate: vi.fn() };
  const emit = (data: unknown) => fake.onmessage!({ data } as MessageEvent);
  return { fake, emit };
}
it('loads on demand, transfers audio to a worker and reuses the prepared model', async () => {
  const w = worker(), factory = vi.fn(() => w.fake as unknown as Worker);
  const speech = new WorkerSpeechRecognizer('base', factory), signal = new AbortController().signal;
  const preparing = speech.prepare(signal, vi.fn());
  expect(w.fake.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'load', model: 'base' }), []);
  w.emit({ id: 1, type: 'ready' }); await preparing;
  await speech.prepare(signal, vi.fn()); expect(w.fake.postMessage).toHaveBeenCalledTimes(1);
  const audio = new Float32Array(16000);
  const text = speech.transcribe(audio, signal);
  expect(w.fake.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'transcribe' }), [audio.buffer]);
  w.emit({ id: 2, type: 'result', text: '東京駅' }); expect(await text).toBe('東京駅'); speech.dispose();
});
it('terminates inference immediately when cancelled and creates a new worker on the next request', async () => {
  const w = worker(), factory = vi.fn(() => w.fake as unknown as Worker);
  const speech = new WorkerSpeechRecognizer('base', factory), abort = new AbortController();
  const pending = expect(speech.prepare(abort.signal, vi.fn())).rejects.toMatchObject({ name: 'AbortError' });
  abort.abort(); await pending; expect(w.fake.terminate).toHaveBeenCalledTimes(1);
  const retry = speech.prepare(new AbortController().signal, vi.fn());
  expect(factory).toHaveBeenCalledTimes(2); w.emit({ id: 2, type: 'ready' }); await retry; speech.dispose();
});

it('publishes immediately, updates at most twice per second and warns without pretending bytes increased', async () => {
  vi.useFakeTimers();
  try {
    const w = worker(), speech = new WorkerSpeechRecognizer('base', () => w.fake as unknown as Worker), progress = vi.fn();
    const abort = new AbortController();
    const pending = expect(speech.prepare(abort.signal, progress)).rejects.toMatchObject({ name: 'AbortError' });
    expect(progress).toHaveBeenCalledTimes(1); expect(progress.mock.lastCall![0]).toMatchObject({ phase: 'connecting', elapsedMs: 0 });
    for (let i = 0; i < 20; i++) w.emit({ id: 1, type: 'progress', progress: { phase: 'initializing', files: [], requests: [], networkBytes: 0, lastProgressAt: Date.now(), cacheWarning: false } });
    expect(progress).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500); expect(progress).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(29500);
    expect(progress.mock.lastCall![0]).toMatchObject({ idleMs: 30000, loadedBytes: 0, warning: expect.stringContaining('30秒間進捗なし') });
    abort.abort(); await pending; expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
it.each([
  ['waiting', 60000, '60秒'], ['reading', 90000, '90秒'],
] as const)('bounds %s without a response or incoming bytes', async (state, timeout, message) => {
  vi.useFakeTimers();
  try {
    const w = worker(), speech = new WorkerSpeechRecognizer('base', () => w.fake as unknown as Worker), progress = vi.fn();
    const pending = expect(speech.prepare(new AbortController().signal, progress)).rejects.toThrow(message);
    w.emit({ id: 1, type: 'progress', progress: { phase: state === 'waiting' ? 'connecting' : 'downloading',
      files: [], requests: [{ id: 1, host: 'huggingface.co', file: 'model.onnx', status: state === 'waiting' ? null : 200,
        probe: false, state, updatedAt: Date.now() }], networkBytes: 123, lastProgressAt: Date.now(), cacheWarning: false } });
    await vi.advanceTimersByTimeAsync(timeout); await pending;
    expect(progress.mock.lastCall![0]).toMatchObject({ phase: 'error', networkBytes: 123 });
    expect(w.fake.terminate).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
it('allows initialization beyond the transfer deadline but retains the ten-minute total limit', async () => {
  vi.useFakeTimers();
  try {
    const w = worker(), speech = new WorkerSpeechRecognizer('base', () => w.fake as unknown as Worker);
    const pending = expect(speech.prepare(new AbortController().signal, vi.fn())).rejects.toThrow('10分');
    w.emit({ id: 1, type: 'progress', progress: { phase: 'initializing', files: [], requests: [], networkBytes: 0, lastProgressAt: Date.now(), cacheWarning: false } });
    await vi.advanceTimersByTimeAsync(90000); expect(w.fake.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(510000); await pending; expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
it('shares a preparation between phone and G2 and ignores stale messages after cancellation', async () => {
  const w = worker(), speech = new WorkerSpeechRecognizer('base', () => w.fake as unknown as Worker);
  const phone = vi.fn(), glasses = vi.fn(), abort = new AbortController();
  const one = expect(speech.prepare(abort.signal, phone)).rejects.toMatchObject({ name: 'AbortError' });
  const two = expect(speech.prepare(new AbortController().signal, glasses)).rejects.toMatchObject({ name: 'AbortError' });
  expect(w.fake.postMessage).toHaveBeenCalledTimes(1);
  abort.abort(); await Promise.all([one, two]);
  const calls = phone.mock.calls.length;
  w.emit({ id: 1, type: 'ready' }); expect(phone).toHaveBeenCalledTimes(calls);
  expect(glasses.mock.lastCall![0].phase).toBe('cancelled');
});
it('reports an early worker construction failure as an actionable error with no hanging load', async () => {
  const progress = vi.fn(), speech = new WorkerSpeechRecognizer('base', () => { throw new Error('blocked'); });
  await expect(speech.prepare(new AbortController().signal, progress)).rejects.toThrow('Worker');
  expect(progress.mock.calls[0][0].phase).toBe('connecting'); expect(progress.mock.lastCall![0].phase).toBe('error');
});
it.each([
  ['connecting', 60000, '60秒'], ['cached', 60000, '60秒'], ['downloading', 90000, '90秒'],
] as const)('bounds a stalled %s operation even after a request has completed', async (phase, timeout, message) => {
  vi.useFakeTimers();
  try {
    const w = worker(), speech = new WorkerSpeechRecognizer('base', () => w.fake as unknown as Worker), progress = vi.fn();
    const pending = expect(speech.prepare(new AbortController().signal, progress)).rejects.toThrow(message);
    w.emit({ id: 1, type: 'progress', progress: { phase, files: [], networkBytes: 12,
      requests: [{ id: 1, host: 'huggingface.co', file: 'config.json', probe: false, status: 200, state: 'done', updatedAt: Date.now() }],
      lastProgressAt: Date.now(), cacheWarning: false } });
    await vi.advanceTimersByTimeAsync(timeout - 500); expect(w.fake.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500); await pending;
    expect(progress.mock.lastCall![0]).toMatchObject({ phase: 'error', networkBytes: 12 });
    expect(w.fake.terminate).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
    const retry = speech.prepare(new AbortController().signal, vi.fn());
    w.emit({ id: 2, type: 'ready' }); await retry; speech.dispose();
  } finally { vi.useRealTimers(); }
});
it('keeps an active download running while bytes continue arriving beyond ninety seconds', async () => {
  vi.useFakeTimers();
  try {
    const w = worker(), speech = new WorkerSpeechRecognizer('base', () => w.fake as unknown as Worker);
    const pending = speech.prepare(new AbortController().signal, vi.fn());
    for (let chunk = 1; chunk <= 4; chunk++) {
      w.emit({ id: 1, type: 'progress', progress: { phase: 'downloading', files: [], networkBytes: chunk * 123,
        requests: [{ id: 1, host: 'huggingface.co', file: 'model.onnx', probe: false, status: 200, state: 'reading', updatedAt: Date.now() }],
        lastProgressAt: Date.now(), cacheWarning: false } });
      await vi.advanceTimersByTimeAsync(30000);
    }
    expect(w.fake.terminate).not.toHaveBeenCalled(); w.emit({ id: 1, type: 'ready' }); await pending;
    expect(vi.getTimerCount()).toBe(0); speech.dispose();
  } finally { vi.useRealTimers(); }
});
