import { expect, it } from 'vitest';
import { REQUIRED_SPEECH_FILES, SpeechLoadTracker, compactSpeechProgress, initialSpeechLoad, speechTotals } from '../src/speech-progress';
import type { SpeechFileProgress, SpeechProgress } from '../src/speech-progress';

const url = 'https://huggingface.co/onnx-community/whisper-base/resolve/pinned/onnx/encoder_model_quantized.onnx?token=secret';
it('withholds overall percentage until the complete required size list is known', () => {
  const files: SpeechFileProgress[] = REQUIRED_SPEECH_FILES.map(file => ({ file, loaded: 10, total: 100, done: false, source: 'network' }));
  expect(speechTotals(files)).toMatchObject({ percent: 10, loadedBytes: 70, totalBytes: 700 });
  expect(speechTotals(files.slice(1)).percent).toBeNull();
  expect(speechTotals([...files, { file: 'extra', loaded: 5, total: null, done: false, source: 'cache' }]).totalBytes).toBeNull();
});
it('counts actual network bytes and distinguishes cached loads without exposing URLs or tokens', () => {
  let now = 1000;
  const tracker = new SpeechLoadTracker(() => undefined, () => now);
  const id = tracker.request(url, false);
  expect(JSON.stringify(tracker.snapshot())).not.toContain('secret');
  expect(tracker.snapshot().requests[0]).toMatchObject({ host: 'huggingface.co', file: 'onnx/encoder_model_quantized.onnx', state: 'waiting' });
  tracker.headers(id, new Response('data')); now += 1000; tracker.bytes(id, 100);
  tracker.file({ status: 'progress', file: 'onnx/encoder_model_quantized.onnx', loaded: 100, total: 200 });
  expect(tracker.snapshot()).toMatchObject({ phase: 'downloading', networkBytes: 100, lastProgressAt: now });
  expect(tracker.snapshot().files[0].source).toBe('network');
  tracker.file({ status: 'progress', file: 'tokenizer.json', loaded: 20, total: 20 });
  expect(tracker.snapshot().files[1].source).toBe('cache');
  const lastProgressAt = tracker.snapshot().lastProgressAt;
  now += 30000;
  tracker.bytes(id, 0);
  tracker.file({ status: 'progress', file: 'tokenizer.json', loaded: 20, total: 20 });
  expect(tracker.snapshot().lastProgressAt).toBe(lastProgressAt);
});
it('moves from cached data to initialization only after both weight files finish, and readiness is explicit', () => {
  const tracker = new SpeechLoadTracker(() => undefined);
  tracker.file({ status: 'progress', file: 'tokenizer.json', loaded: 10, total: 10 });
  expect(tracker.snapshot().phase).toBe('cached');
  for (const file of REQUIRED_SPEECH_FILES.filter(file => file.endsWith('.onnx'))) {
    tracker.file({ status: 'progress', file, loaded: 100, total: 100 });
    tracker.file({ status: 'done', file });
  }
  expect(tracker.snapshot().phase).toBe('initializing');
  expect(tracker.snapshot().phase).not.toBe('ready');
  tracker.ready(); expect(tracker.snapshot().phase).toBe('ready');
});
it('keeps G2 progress to two short lines and prioritizes a stalled transfer warning', () => {
  const value: SpeechProgress = { ...initialSpeechLoad(), phase: 'downloading', elapsedMs: 40000, idleMs: 35000,
    bytesPerSecond: 0, loadedBytes: 1200000, totalBytes: null, percent: null, warning: '進捗なし', error: null };
  expect(compactSpeechProgress(value)).toBe('モデルを取得中\n35秒間進捗なし');
  expect(compactSpeechProgress({ ...value, warning: null })).toContain('1.2 MB');
});
