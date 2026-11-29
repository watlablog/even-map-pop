// Opt-in integration check: actual pinned Whisper/WASM, synthetic G2 mic and
// local place/tile fixtures. First run downloads the public model (~100 MB).
import { chromium, expect } from '@playwright/test';
import { preview } from 'vite';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gridTile, MVT_TYPE } from './lib/mvt-fixture.mjs';
const server = await preview({ preview: { host: '127.0.0.1', port: 5176, strictPort: true } });
const model = ['small', 'base', 'tiny'].includes(process.env.MAPPOP_SPEECH_MODEL) ? process.env.MAPPOP_SPEECH_MODEL : 'base';
let context;
try {
  await mkdir('artifacts', { recursive: true });
  context = await chromium.launchPersistentContext(path.resolve('artifacts/speech-profile'), { channel: 'chrome', headless: true });
  await context.addInitScript(model => {
    localStorage.setItem('mappop.speech-model', model);
    const callbacks = new Set();
    const stats = { controls: [], texts: [], emit: event => { for (const callback of callbacks) callback(event); } };
    window.__speechTest = stats;
    let committedText = new Set();
    const commit = layout => { committedText = new Set((layout.textObject ?? []).map(text => text.containerID)); };
    const bridge = {
      _ready: true, createStartUpPageContainer: async layout => { commit(layout); return 0; },
      rebuildPageContainer: async layout => { commit(layout); return true; },
      getLocalStorage: async () => null, setLocalStorage: async () => true,
      textContainerUpgrade: async text => { stats.texts.push(text); return committedText.has(text.containerID); }, updateImageRawData: async () => 'success',
      onEvenHubEvent: callback => { callbacks.add(callback); return () => callbacks.delete(callback); },
      audioControl: async (enabled, source) => { stats.controls.push([enabled, source]); return true; },
      shutDownPageContainer: async () => true,
    };
    window.flutter_inappwebview = { callHandler: async () => true };
    Object.defineProperty(window, 'EvenAppBridge', { configurable: true, get: () => bridge, set: () => undefined });
  }, model);
  const page = await context.newPage();
  const remoteModelRequests = [];
  page.on('request', request => { if (/huggingface\.co|xethub\.hf\.co|cdn-lfs/.test(request.url())) remoteModelRequests.push({ host: new URL(request.url()).host, path: new URL(request.url()).pathname, method: request.method() }); });
  page.on('console', msg => { if (msg.type() === 'error' || msg.text().startsWith('Speech runtime:')) console.error('Browser:', msg.text()); });
  page.on('pageerror', error => console.error('Page:', error.message));
  page.on('requestfailed', request => console.error('Fetch:', request.url(), request.failure()?.errorText));
  await page.route('https://www.google.com/transliterate**', route => { throw new Error('The fixed cafe clip should use category search without conversion'); });
  await page.route('https://photon.komoot.io/**', route => route.fulfill({ json: { features: [{
    properties: { osm_type: 'N', osm_id: 1, name: '検証カフェ', osm_key: 'amenity', osm_value: 'cafe', countrycode: 'JP', city: '千代田区' },
    geometry: { type: 'Point', coordinates: [139.7678, 35.6818] },
  }] } }));
  await page.goto('http://127.0.0.1:5176/?mode=mock-static');
  await page.route('https://vector.openstreetmap.org/**', route => route.fulfill({ contentType: MVT_TYPE, body: Buffer.from(gridTile()) }));
  await page.click('#speech-prepare');
  await expect(page.locator('#speech-ready')).toContainText('準備済み', { timeout: 600000 });
  console.log(`Prepared ${model}; testing a generated Japanese clip through the G2 audio adapter.`);
  const clip = await readFile('artifacts/voice-cafe.wav');
  let offset = 12, pcm;
  while (offset + 8 <= clip.length) {
    const length = clip.readUInt32LE(offset + 4);
    if (clip.toString('ascii', offset, offset + 4) === 'data') { pcm = Array.from(clip.subarray(offset + 8, offset + 8 + length)); break; }
    offset += 8 + length + length % 2;
  }
  if (!pcm) throw new Error('Generate artifacts/voice-cafe.wav (16kHz mono PCM) first; see docs/voice-beta-check.md.');
  await page.evaluate(() => {
    window.__speechTest.emit({ sysEvent: { eventType: 4 } });
    window.__speechTest.emit({ menuItemClickEvent: { itemID: 3 } });
    window.__speechTest.emit({ sysEvent: { eventType: 5 } });
  });
  await expect(page.locator('#map-preview')).toHaveAttribute('data-search-stage', 'recording', { timeout: 60000 });
  await page.evaluate(pcm => window.__speechTest.emit({ audioEvent: { source: 'glasses', audioPcm: new Uint8Array(pcm), speakerRole: 'unknown', direction: null } }), pcm);
  const started = Date.now();
  await page.evaluate(() => window.__speechTest.emit({ textEvent: {} }));
  await expect.poll(async () => {
    const stage = await page.locator('#map-preview').getAttribute('data-search-stage');
    if (stage === 'error') throw new Error(await page.locator('.search-preview').textContent());
    return stage;
  }, { timeout: 65000 }).toBe('results');
  const recognitionAndSearchMs = Date.now() - started;
  await expect(page.locator('.search-preview')).toContainText('「カフェ」');
  await expect(page.locator('.search-preview')).toContainText('半径5kmに広げる');
  await page.screenshot({ path: 'artifacts/speech-results.png', fullPage: true });
  await page.evaluate(() => window.__speechTest.emit({ textEvent: {} }));
  await expect(page.locator('#zoom-label')).toHaveText('全体');
  await expect(page.locator('#destination-info')).toContainText('検証カフェ');
  await expect(page.locator('#destination-info')).toContainText('直線');
  await expect.poll(() => page.evaluate(() => window.__speechTest.texts.some(text => text.containerID === 4 && text.content.includes('直線')))).toBe(true);
  await page.screenshot({ path: 'artifacts/speech-destination.png', fullPage: true });
  const diagnostics = await page.locator('#speech-diagnostics').textContent();
  const controls = await page.evaluate(() => window.__speechTest.controls);
  console.log(`Recognized and selected destination: ${diagnostics}; testing offline reload.`);
  // Simulate installed local assets while refusing every remote request. A new
  // worker must load the prepared model from CacheStorage after page reload.
  await page.route('http://127.0.0.1:5176/**', async route => {
    const url = new URL(route.request().url());
    const filename = path.join('dist', url.pathname === '/' ? 'index.html' : url.pathname);
    const contentType = filename.endsWith('.wasm') ? 'application/wasm' : filename.endsWith('.js') || filename.endsWith('.mjs') ? 'application/javascript' : filename.endsWith('.css') ? 'text/css' : 'text/html';
    await route.fulfill({ body: await readFile(filename), contentType });
  });
  await context.setOffline(true);
  await page.reload(); await page.click('#speech-prepare');
  await expect(page.locator('#speech-ready')).toContainText('準備済み', { timeout: 60000 });
  const result = { model, offlinePrepare: true, remoteModelRequests, recognitionAndSearchMs, diagnostics, controls,
    environment: 'Desktop Chrome with synthetic G2 PCM; iPhone lock behavior NOT tested' };
  await writeFile(`artifacts/speech-check-${model}.json`, JSON.stringify(result, null, 2));
  await writeFile('artifacts/speech-check.json', JSON.stringify(result, null, 2));
  console.log('PASS:', JSON.stringify(result));
} finally { await context?.close(); await new Promise(resolve => server.httpServer.close(resolve)); }
