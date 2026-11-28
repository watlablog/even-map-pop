import { afterEach, expect, it, vi } from 'vitest';
import { createModelFetch } from '../src/model-fetch';
import { SpeechLoadTracker } from '../src/speech-progress';

const url = 'https://huggingface.co/onnx-community/whisper-base/resolve/hash/config.json';
const cache = () => Promise.resolve({ match: vi.fn(async () => undefined), put: vi.fn(async () => undefined) });
afterEach(() => vi.useRealTimers());
it('streams received bytes without duplicating model buffers or modifying data', async () => {
  const tracker = new SpeechLoadTracker(() => undefined);
  const fetcher = createModelFetch(async () => new Response(new Uint8Array([1, 2, 3])), tracker, cache);
  const response = await fetcher(url);
  expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([1, 2, 3]);
  expect(tracker.snapshot().networkBytes).toBe(3);
  expect(tracker.snapshot().requests[0]).toMatchObject({ status: 200, state: 'done' });
});
it('records HTTP failure details without retrying or throwing for optional missing files', async () => {
  const tracker = new SpeechLoadTracker(() => undefined), upstream = vi.fn(async () => new Response('busy', { status: 429 }));
  const response = await createModelFetch(upstream, tracker, cache)(url);
  expect(response.status).toBe(429);
  expect(tracker.snapshot().requests[0].status).toBe(429); expect(upstream).toHaveBeenCalledTimes(1);
});
it('keeps cached optional 404s usable offline without recording a network request', async () => {
  const tracker = new SpeechLoadTracker(() => undefined), upstream = vi.fn();
  const fetcher = createModelFetch(upstream, tracker, async () => ({ match: async () => new Response('missing', { status: 404 }), put: vi.fn() }));
  expect((await fetcher(url)).status).toBe(404);
  expect(upstream).not.toHaveBeenCalled(); expect(tracker.snapshot().requests).toHaveLength(0);
});
it('times out a request with no response after sixty seconds and does not leak its timer', async () => {
  vi.useFakeTimers();
  const tracker = new SpeechLoadTracker(() => undefined);
  const fetcher = createModelFetch((_input, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(new Error('aborted')));
  }), tracker, cache);
  const failure = expect(fetcher(url)).rejects.toThrow('60秒');
  await vi.advanceTimersByTimeAsync(60000); await failure;
  expect(tracker.snapshot().requests[0].state).toBe('failed'); expect(vi.getTimerCount()).toBe(0);
});
it('reports a body read failure and a denied cache without exposing the underlying error URL', async () => {
  const tracker = new SpeechLoadTracker(() => undefined);
  const response = await createModelFetch(async () => new Response(new ReadableStream({
    pull(controller) { controller.error(new Error('https://signed.example/?secret=x')); },
  })), tracker, async () => { throw new Error('denied'); })(url);
  await expect(response.arrayBuffer()).rejects.toThrow('転送が途切れ');
  expect(tracker.snapshot().cacheWarning).toBe(true); expect(tracker.snapshot().requests[0].state).toBe('failed');
});
