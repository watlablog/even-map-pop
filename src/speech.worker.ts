import { env, pipeline } from '@huggingface/transformers';
import wasmUrl from '../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm?url';
import runtimeUrl from '../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs?url';
import { SpeechLoadTracker } from './speech-progress';
import type { SpeechLoadUpdate } from './speech-progress';
import { createModelFetch, ModelDownloadError } from './model-fetch';
import type { SpeechModel } from './speech';

const models = {
  small: { id: 'onnx-community/whisper-small', revision: '36050c46d777d46dc4b5f43f6d90574fc38f8732' },
  base: { id: 'onnx-community/whisper-base', revision: '27a07b4b52b3a4c5886134bb4320e93e1a4bbc7c' },
  tiny: { id: 'onnx-community/whisper-tiny', revision: 'ff4177021cc41f7db950912b73ea4fdf7d01d8e7' },
} as const;
env.allowLocalModels = false;
env.useBrowserCache = true;
env.backends.onnx.wasm!.numThreads = 1;
env.backends.onnx.wasm!.proxy = false;
env.backends.onnx.wasm!.wasmPaths = { wasm: wasmUrl, mjs: runtimeUrl };
const modelFetch = env.fetch;

type Transcriber = Awaited<ReturnType<typeof createTranscriber>>;
const scope = self as unknown as {
  onmessage: ((event: MessageEvent<{ id: number; type: 'load' | 'transcribe'; model: SpeechModel; audio?: Float32Array }>) => void) | null;
  postMessage: (message: unknown) => void;
};
let transcriber: Promise<Transcriber> | null = null;
let modelName: SpeechModel | null = null;

function createTranscriber(model: SpeechModel, tracker: SpeechLoadTracker) {
  const selected = models[model];
  // Registry/metadata probes in Transformers 4.x omit pipeline's revision.
  env.remotePathTemplate = `{model}/resolve/${selected.revision}/`;
  env.fetch = createModelFetch(modelFetch, tracker);
  return pipeline('automatic-speech-recognition', selected.id, {
    revision: selected.revision, dtype: 'q8', device: 'wasm',
    progress_callback: info => tracker.file(info),
  });
}

scope.onmessage = event => {
  const { id, type, model, audio } = event.data;
  void (async () => {
    let pending: SpeechLoadUpdate | null = null, timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => { if (timer) clearTimeout(timer); timer = null;
      if (pending) { scope.postMessage({ id, type: 'progress', progress: pending }); pending = null; } };
    const tracker = new SpeechLoadTracker(update => { pending = update; if (!timer) timer = setTimeout(flush, 500); });
    try {
      if (!models[model]) throw new Error('未対応の音声モデルです。');
      if (!transcriber || modelName !== model) {
        if (transcriber) await (await transcriber).dispose();
        modelName = model;
        transcriber = createTranscriber(model, tracker);
      }
      const recognizer = await transcriber;
      if (type === 'load') { tracker.ready(); flush(); scope.postMessage({ id, type: 'ready' }); return; }
      if (!audio?.length) throw new Error('音声がありません。');
      const result = await recognizer(audio, { language: 'japanese', task: 'transcribe', max_new_tokens: 96 });
      audio.fill(0);
      const output = Array.isArray(result) ? result[0] : result;
      scope.postMessage({ id, type: 'result', text: output.text.trim() });
    } catch (error) {
      const message = error instanceof ModelDownloadError ? error.message : '音声モデルを実行できません。詳細と空き容量を確認し、再試行か軽量モデルを試してください。';
      console.warn('Speech runtime:', message);
      audio?.fill(0); transcriber = null; modelName = null;
      flush(); scope.postMessage({ id, type: 'error', text: message });
    } finally { if (timer) clearTimeout(timer); }
  })();
};
