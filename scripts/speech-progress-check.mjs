// Deterministic loading UI check. No model, tile or search service is contacted.
import { chromium, expect } from '@playwright/test';
import { preview } from 'vite';
import { mkdir } from 'node:fs/promises';
const server = await preview({ preview: { host: '127.0.0.1', port: 5177, strictPort: true } });
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.addInitScript(() => {
    const callbacks = new Set();
    window.__loadingTest = { active: null, pendingPreferences: null, pendingLayout: null, texts: [], invalidText: [], emit: event => callbacks.forEach(callback => callback(event)) };
    class ModelWorker {
      onmessage = null; onerror = null; terminated = false;
      postMessage(message) { window.__loadingTest.active = { worker: this, id: message.id }; }
      terminate() { this.terminated = true; }
    }
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(url, options) { if (options?.name !== 'mappop-roads') return new ModelWorker(); super(url, options); }
    };
    let committedText = new Set();
    const commit = layout => { committedText = new Set((layout.textObject ?? []).map(text => text.containerID)); };
    const bridge = {
      _ready: true, createStartUpPageContainer: async layout => { commit(layout); return 0; },
      rebuildPageContainer: async layout => {
        if (layout.textObject?.some(text => text.containerID === 14)) {
          await new Promise(resolve => { window.__loadingTest.pendingLayout = () => { window.__loadingTest.pendingLayout = null; resolve(); }; });
        }
        commit(layout); return true;
      },
      getLocalStorage: async key => key === 'mappop.speech-model' ? new Promise(resolve => { window.__loadingTest.pendingPreferences = () => resolve(null); }) : null, setLocalStorage: async () => true,
      textContainerUpgrade: async text => {
        if (!committedText.has(text.containerID)) { window.__loadingTest.invalidText.push(text); return false; }
        window.__loadingTest.texts.push(text); return true;
      }, updateImageRawData: async () => 'success',
      onEvenHubEvent: callback => { callbacks.add(callback); return () => callbacks.delete(callback); },
      audioControl: async () => true, shutDownPageContainer: async () => true,
    };
    window.flutter_inappwebview = { callHandler: async () => true };
    Object.defineProperty(window, 'EvenAppBridge', { configurable: true, get: () => bridge, set: () => undefined });
  });
  await page.route('https://**', route => route.abort());
  await page.goto('http://127.0.0.1:5177/?mode=mock-static');
  await expect(page.locator('#connection')).toHaveText('Even App 接続済み');
  await expect(page.locator('#speech-prepare')).toBeDisabled();
  await expect(page.locator('#speech-model')).toBeDisabled();
  await expect(page.locator('#place-submit')).toBeDisabled();
  expect(await page.evaluate(() => window.__loadingTest.active)).toBe(null);
  await expect.poll(() => page.evaluate(() => typeof window.__loadingTest.pendingPreferences)).toBe('function');
  await page.evaluate(() => window.__loadingTest.pendingPreferences());
  await expect(page.locator('#speech-prepare')).toBeEnabled();
  await page.clock.install();
  const emit = async (phase, { loaded = 0, source = 'network', status = 200, requestState = 'reading', network = loaded, done = false } = {}) => {
    await page.evaluate(({ phase, loaded, source, status, requestState, network, done }) => {
      const files = ['config.json', 'generation_config.json', 'tokenizer.json', 'tokenizer_config.json', 'preprocessor_config.json',
        'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx']
        .map(file => ({ file, loaded, total: 1000000, done, source }));
      const { worker, id } = window.__loadingTest.active;
      worker.onmessage({ data: { id, type: 'progress', progress: { phase, files, networkBytes: network,
        requests: source === 'cache' ? [] : [{ id: 1, host: 'huggingface.co', file: 'onnx/encoder_model_quantized.onnx',
          probe: false, state: requestState, status, updatedAt: Date.now() }], lastProgressAt: Date.now(), cacheWarning: false } } });
    }, { phase, loaded, source, status, requestState, network, done });
    await page.clock.runFor(500);
  };
  await page.click('#speech-prepare');
  await expect(page.locator('#speech-ready')).toHaveText('接続・ファイルを確認中');
  await expect(page.locator('#speech-model')).toBeDisabled();
  await expect(page.locator('#speech-progress')).not.toHaveAttribute('value');
  await emit('downloading', { loaded: 500000, network: 3500000 });
  await expect(page.locator('#speech-progress')).toHaveAttribute('value', '50');
  await expect(page.locator('#speech-transfer')).toContainText('3.5 MB / 7.0 MB');
  await expect(page.locator('#speech-load-details')).toContainText('HTTP 200');
  await expect(page.locator('#speech-load-details')).toContainText('huggingface.co');
  await mkdir('artifacts', { recursive: true });
  await page.screenshot({ path: 'artifacts/speech-progress-mobile.png', fullPage: true });
  await page.clock.fastForward(31000);
  await expect(page.locator('#speech-warning')).toContainText('秒間進捗なし');
  await page.clock.fastForward(60000);
  await expect(page.locator('#speech-ready')).toContainText('90秒間');
  await expect(page.locator('#speech-prepare')).toBeEnabled();
  await expect(page.locator('#speech-model')).toBeEnabled();
  await page.screenshot({ path: 'artifacts/speech-progress-error.png', fullPage: true });
  await page.click('#speech-prepare');
  await emit('cached', { loaded: 500000, source: 'cache', network: 0 });
  await expect(page.locator('#speech-ready')).toHaveText('保存済みモデルを読み込み中');
  await emit('initializing', { loaded: 1000000, source: 'cache', network: 0, done: true });
  await expect(page.locator('#speech-ready')).toHaveText('取得完了・音声認識を初期化中');
  await expect(page.locator('#speech-progress')).not.toHaveAttribute('value');
  await page.evaluate(() => { const { worker, id } = window.__loadingTest.active; worker.onmessage({ data: { id, type: 'ready' } }); });
  await expect(page.locator('#speech-ready')).toContainText('準備済み');
  await expect(page.locator('#speech-progress')).toHaveAttribute('value', '100');
  await page.selectOption('#speech-model', 'tiny'); await page.click('#speech-prepare');
  await emit('connecting', { status: 403, requestState: 'done' });
  await page.evaluate(() => { const { worker, id } = window.__loadingTest.active; worker.onmessage({ data: { id, type: 'error', text: 'モデルを取得できません。詳細を確認してください。' } }); });
  await expect(page.locator('#speech-load-details')).toContainText('HTTP 403');
  await expect(page.locator('#speech-ready')).toContainText('取得できません');
  await page.selectOption('#speech-model', 'base'); await page.click('#speech-prepare');
  await page.evaluate(() => {
    window.__loadingTest.emit({ sysEvent: { eventType: 4 } });
    window.__loadingTest.emit({ menuItemClickEvent: { itemID: 3 } });
    window.__loadingTest.emit({ sysEvent: { eventType: 5 } });
  });
  await expect(page.locator('#map-preview')).toHaveAttribute('data-search-stage', 'preparing');
  await expect.poll(() => page.evaluate(() => typeof window.__loadingTest.pendingLayout)).toBe('function');
  // Keep native search containers uncreated while the shared model publishes
  // progress. A text update that overtakes page creation must fail this test.
  await emit('cached', { loaded: 500000, source: 'cache', network: 0 });
  await expect(page.locator('.search-preview')).toContainText('保存済みを読込中');
  await expect(page.locator('#speech-ready')).toHaveText('保存済みモデルを読み込み中');
  expect(await page.evaluate(() => window.__loadingTest.invalidText)).toEqual([]);
  expect(await page.evaluate(() => window.__loadingTest.texts.filter(text => text.containerID >= 14))).toEqual([]);
  await page.evaluate(() => window.__loadingTest.pendingLayout());
  await expect.poll(() => page.evaluate(() => window.__loadingTest.texts.some(text => text.containerID === 15 && text.content.includes('保存済みを読込中')))).toBe(true);
  await page.clock.runFor(1500);
  await expect(page.locator('#map-preview')).toHaveAttribute('data-search-stage', 'preparing');
  await expect(page.locator('#speech-elapsed')).toContainText('2');
  await page.evaluate(() => window.__loadingTest.emit({ textEvent: { eventType: 3 } }));
  // SDK enum is DOUBLE_CLICK_EVENT = 3; ensure the shared load is cancelled.
  await expect(page.locator('#speech-ready')).toContainText('取り消しました');
  await expect(page.locator('#speech-cancel')).toBeDisabled();
  // Start again from G2 alone, without the phone's prepare button. This is
  // the cold-start path that previously froze at connecting / zero seconds.
  await page.evaluate(() => {
    window.__loadingTest.emit({ sysEvent: { eventType: 4 } });
    window.__loadingTest.emit({ menuItemClickEvent: { itemID: 3 } });
    window.__loadingTest.emit({ sysEvent: { eventType: 5 } });
  });
  await expect.poll(() => page.evaluate(() => typeof window.__loadingTest.pendingLayout)).toBe('function');
  await page.clock.runFor(1000);
  await expect(page.locator('.search-preview')).toContainText('1秒経過');
  expect(await page.evaluate(() => window.__loadingTest.active.worker.terminated)).toBe(false);
  await page.evaluate(() => window.__loadingTest.pendingLayout());
  await expect.poll(() => page.evaluate(() => window.__loadingTest.texts.slice(-5).some(text => text.containerID === 15 && text.content.includes('1秒経過')))).toBe(true);
  await page.evaluate(() => { const { worker, id } = window.__loadingTest.active; worker.onmessage({ data: { id, type: 'ready' } }); });
  await expect(page.locator('#map-preview')).toHaveAttribute('data-search-stage', 'recording');
  expect(await page.evaluate(() => window.__loadingTest.invalidText)).toEqual([]);
  await page.evaluate(() => window.__loadingTest.emit({ textEvent: { eventType: 3 } }));
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  expect(overflow).toBe(false);
  console.log('PASS: delayed startup preferences cannot cancel preparation, immediate state, bytes/%/HTTP details, stalled download, cache, initialization, retry, shared G2 progress with delayed native creation and strict text IDs, cancel and mobile layout.');
} finally { await browser?.close(); await new Promise(resolve => server.httpServer.close(resolve)); }
