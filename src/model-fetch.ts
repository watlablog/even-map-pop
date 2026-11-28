import { SpeechLoadTracker } from './speech-progress';

export class ModelDownloadError extends Error {}

/** Add diagnostics and header deadlines without changing Transformers' cache. */
type ModelFetcher = (input: string | URL, init?: RequestInit) => Promise<Response>;
export function createModelFetch(upstream: ModelFetcher, tracker: SpeechLoadTracker,
  openMissing: () => Promise<Pick<Cache, 'match' | 'put'>> = () => caches.open('mappop-model-missing-v1')): ModelFetcher {
  return async (input, init) => {
    const url = String(input);
    if (!url.startsWith('https://huggingface.co/')) return upstream(input, init);
    const headers = new Headers(init?.headers), probe = headers.has('range');
    let missing: Pick<Cache, 'match' | 'put'> | null = null;
    try {
      missing = await openMissing(); const cached = await missing.match(url);
      if (cached) return cached;
    } catch { tracker.cacheUnavailable(); }
    const id = tracker.request(url, probe), abort = new AbortController();
    const cancel = () => abort.abort();
    const signal = init?.signal;
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) abort.abort();
    const timeout = setTimeout(() => abort.abort(), 60_000);
    let response: Response;
    try { response = await upstream(input, { ...init, signal: abort.signal }); }
    catch {
      tracker.end(id, true);
      throw new ModelDownloadError(abort.signal.aborted ? '接続先から60秒間応答がありません。再試行してください。' : 'モデルの取得先に接続できません。詳細を確認して再試行してください。');
    } finally { clearTimeout(timeout); signal?.removeEventListener('abort', cancel); }
    tracker.headers(id, response);
    if (response.status === 404 && missing) await missing.put(url, response.clone()).catch(() => tracker.cacheUnavailable());
    if (!response.ok || probe || !response.body) return response;
    const reader = response.body.getReader();
    // Pull on demand, preserving backpressure and avoiding a second model copy.
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) { tracker.end(id); controller.close(); }
          else { tracker.bytes(id, value.byteLength); controller.enqueue(value); }
        } catch { tracker.end(id, true); controller.error(new ModelDownloadError('モデルの転送が途切れました。再試行してください。')); }
      },
      async cancel(reason) { tracker.end(id); await reader.cancel(reason); },
    }), { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}
