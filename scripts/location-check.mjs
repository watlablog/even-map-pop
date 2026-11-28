// Native location/audio fixture, real production controller/cache/renderer.
import { chromium, expect } from '@playwright/test';
import { preview } from 'vite';
import { mkdir, writeFile } from 'node:fs/promises';
const server = await preview({ preview: { host: '127.0.0.1', port: 5178, strictPort: true } });
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.addInitScript(() => {
    const events = new Set(), positions = new Set(), devices = new Set();
    const state = { starts: 0, stops: 0, gets: 0, identity: 0, controls: [], delayedModel: false, mode: 'valid', pending: [],
      fix: { latitude: 35.681236, longitude: 139.767125, accuracy: 5 },
      emit: event => events.forEach(callback => callback(event)), device: value => devices.forEach(callback => callback(value)), worker: null };
    window.__locationTest = state;
    class ModelWorker {
      onmessage = null; onerror = null; terminated = false;
      postMessage(message) { state.worker = this; if (message.type === 'load' && state.delayedModel) return;
        queueMicrotask(() => { if (!this.terminated) this.onmessage?.({ data: { id: message.id, type: message.type === 'load' ? 'ready' : 'result', text: '近くのカフェ' } }); }); }
      terminate() { this.terminated = true; }
    }
    window.Worker = ModelWorker;
    let committedText = new Set();
    const commit = layout => { committedText = new Set((layout.textObject ?? []).map(text => text.containerID)); };
    const bridge = {
      _ready: true, createStartUpPageContainer: async layout => { commit(layout); return 0; },
      rebuildPageContainer: async layout => { commit(layout); return true; },
      getLocalStorage: async () => null, setLocalStorage: async () => true,
      textContainerUpgrade: async text => committedText.has(text.containerID), updateImageRawData: async () => 'success',
      onEvenHubEvent: callback => { events.add(callback); return () => events.delete(callback); },
      onAppLocationChanged: callback => { positions.add(callback); return () => positions.delete(callback); },
      onDeviceStatusChanged: callback => { devices.add(callback); return () => devices.delete(callback); },
      getDeviceInfo: async () => { state.identity++; return { sn: 'G2', model: 'G2' }; },
      startAppLocationUpdates: async () => { state.starts++; return true; }, stopAppLocationUpdates: async () => { state.stops++; return true; },
      getAppLocation: async () => { state.gets++; if (state.mode === 'pending') return new Promise(resolve => state.pending.push(resolve)); return state.mode === 'null' ? null : { ...state.fix }; },
      audioControl: async (enabled, source) => { state.controls.push([enabled, source]); return true; }, shutDownPageContainer: async () => true,
    };
    window.flutter_inappwebview = { callHandler: async () => true };
    Object.defineProperty(window, 'EvenAppBridge', { configurable: true, get: () => bridge, set: () => undefined });
  });
  let photonRequests = 0, tileRequests = 0;
  await page.route('https://photon.komoot.io/**', route => { photonRequests++; return route.fulfill({ json: { features: [{
    properties: { osm_type: 'N', osm_id: 42, name: '現在地検証カフェ', osm_key: 'amenity', osm_value: 'cafe', countrycode: 'JP', city: '東京' },
    geometry: { type: 'Point', coordinates: [139.7678, 35.6818] },
  }] } }); });
  await page.clock.install();
  await page.goto('http://127.0.0.1:5178/');
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 256;
    const context = canvas.getContext('2d'); context.fillStyle = '#f2efe9'; context.fillRect(0, 0, 256, 256);
    context.fillStyle = '#fff'; context.fillRect(0, 100, 256, 6); return canvas.toDataURL().split(',')[1];
  });
  await page.route('https://tile.openstreetmap.org/**', route => { tileRequests++; return route.fulfill({ contentType: 'image/png', body: Buffer.from(png, 'base64'), headers: { 'Cache-Control': 'max-age=604800' } }); });
  await expect(page.locator('#connection')).toHaveText('Even App 接続済み');
  const tap = () => page.evaluate(() => window.__locationTest.emit({ textEvent: {} }));
  const cancel = () => page.evaluate(() => window.__locationTest.emit({ textEvent: { eventType: 3 } }));
  const openSearch = async () => {
    await page.evaluate(() => { const t = window.__locationTest; t.emit({ sysEvent: { eventType: 4 } }); t.emit({ menuItemClickEvent: { itemID: 3 } }); t.emit({ sysEvent: { eventType: 5 } }); });
  };
  const speak = async () => {
    await expect(page.locator('#map-preview')).toHaveAttribute('data-search-stage', 'recording');
    await page.evaluate(() => { const pcm = new Uint8Array(32000); for (let i = 0; i < pcm.length; i += 2) pcm[i + 1] = 16;
      window.__locationTest.emit({ audioEvent: { source: 'glasses', audioPcm: pcm, speakerRole: 'unknown' } }); }); await tap();
  };
  await tap(); await expect(page.locator('#map-preview canvas')).toBeVisible();
  expect(await page.evaluate(() => window.__locationTest.gets)).toBe(1);
  await page.clock.fastForward(16000);
  await openSearch(); await speak();
  await expect(page.locator('#map-preview')).toHaveAttribute('data-search-stage', 'results');
  expect(await page.evaluate(() => window.__locationTest.gets)).toBe(2);
  expect(photonRequests).toBe(1); await tap(); await expect(page.locator('#zoom-label')).toHaveText('全体');
  // Returning the phone UI while the stream is healthy must not restart it.
  await page.evaluate(() => { let state = 'hidden'; Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange')); state = 'visible'; document.dispatchEvent(new Event('visibilitychange')); });
  expect(await page.evaluate(() => window.__locationTest.starts)).toBe(1);
  await page.evaluate(() => { window.__locationTest.mode = 'null'; });
  await openSearch(); await speak(); await expect(page.locator('#map-preview')).toHaveAttribute('data-search-stage', 'error');
  await expect(page.locator('.search-preview')).toContainText('現在地を取得できませんでした'); expect(photonRequests).toBe(1);
  await page.clock.fastForward(2100); await page.evaluate(() => { window.__locationTest.mode = 'valid'; }); await tap();
  await expect(page.locator('#map-preview')).toHaveAttribute('data-search-stage', 'results'); expect(photonRequests).toBe(2); await cancel();
  await expect(page.locator('#map-preview')).toHaveAttribute('data-view', 'map'); await tap();
  await expect(page.locator('#map-preview')).toHaveAttribute('data-visible', 'false');
  await page.selectOption('#speech-model', 'tiny'); await page.evaluate(() => { window.__locationTest.delayedModel = true; }); await openSearch();
  await expect(page.locator('#map-preview')).toHaveAttribute('data-search-stage', 'preparing');
  expect(await page.evaluate(() => window.__locationTest.starts)).toBe(1); expect(await page.evaluate(() => window.__locationTest.gets)).toBe(4);
  await cancel(); await page.evaluate(() => { const t = window.__locationTest; t.delayedModel = false; t.mode = 'pending'; });
  await openSearch(); await speak(); await expect.poll(() => page.evaluate(() => window.__locationTest.gets)).toBe(5);
  const coordinates = await page.locator('#coordinates').textContent(); await cancel();
  await page.evaluate(() => { const t = window.__locationTest; t.pending.splice(0).forEach(resolve => resolve({ ...t.fix, latitude: 36 })); t.mode = 'valid'; });
  await page.clock.runFor(1); expect(await page.locator('#coordinates').textContent()).toBe(coordinates); expect(photonRequests).toBe(2);
  await tap(); await expect(page.locator('#map-preview canvas')).toBeVisible();
  await page.evaluate(() => window.__locationTest.device({ sn: 'ring', connectType: 'disconnected' }));
  expect(await page.evaluate(() => window.__locationTest.stops)).toBe(1);
  await page.evaluate(() => window.__locationTest.device({ sn: 'G2', connectType: 'disconnected' }));
  await expect.poll(() => page.evaluate(() => window.__locationTest.stops)).toBe(2);
  await page.evaluate(() => window.__locationTest.device({ sn: 'G2', connectType: 'connected' }));
  await expect(page.locator('#connection')).toHaveText('Even App 接続済み');
  expect(await page.evaluate(() => window.__locationTest.starts)).toBe(2);
  await expect(page.locator('#map-preview')).toHaveAttribute('data-visible', 'false');
  const stats = await page.evaluate(() => { const t = window.__locationTest; return { starts: t.starts, stops: t.stops, gets: t.gets, identityReads: t.identity }; });
  // Cleanup expired persisted entries on the next cache open; retain fresh ones.
  await page.evaluate(async () => { const db = await new Promise((resolve, reject) => { const r = indexedDB.open('mappop-tiles', 1); r.onsuccess = () => resolve(r.result); r.onerror = reject; });
    await new Promise((resolve, reject) => { const tx = db.transaction('tiles', 'readwrite'), store = tx.objectStore('tiles');
      store.put({ key: 'expired-fixture', blob: new Blob(['old']), expiresAt: 0 }); store.put({ key: 'fresh-fixture', blob: new Blob(['new']), expiresAt: Date.now() + 604800000 }); tx.oncomplete = resolve; tx.onerror = reject; }); db.close(); });
  await page.reload(); await expect(page.locator('#connection')).toHaveText('Even App 接続済み'); await tap(); await expect(page.locator('#map-preview canvas')).toBeVisible();
  const retained = await page.evaluate(async () => { const db = await new Promise(resolve => { const r = indexedDB.open('mappop-tiles', 1); r.onsuccess = () => resolve(r.result); });
    return new Promise(resolve => { const tx = db.transaction('tiles'), request = tx.objectStore('tiles').getAllKeys(); request.onsuccess = () => { db.close(); resolve(request.result); }; }); });
  expect(retained).not.toContain('expired-fixture'); expect(retained).toContain('fresh-fixture');
  await mkdir('artifacts', { recursive: true }); await page.screenshot({ path: 'artifacts/location-check.png', fullPage: true });
  await writeFile('artifacts/location-check.json', JSON.stringify({ ...stats, photonRequests, tileRequests, expiredCacheRemoved: true, environment: 'Desktop Chrome with native host fixtures; real G2/iPhone not tested' }, null, 2));
  console.log('PASS: explicit location, no stale fallback, manual retry, quiet GPS, cancellation, no background GPS during model setup, native disconnect, cache cleanup.');
} finally { await browser?.close(); await new Promise(resolve => server.httpServer.close(resolve)); }
