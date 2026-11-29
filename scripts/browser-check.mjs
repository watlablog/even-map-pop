import { chromium, expect } from '@playwright/test';
import { preview } from 'vite';
import { mkdir } from 'node:fs/promises';
import { gridTile, MVT_TYPE } from './lib/mvt-fixture.mjs';

const server = await preview({ preview: { host: '127.0.0.1', port: 5175, strictPort: true } });
let browser;
try {
  browser = await chromium.launch({ channel: process.env.MAPPOP_CHROME_CHANNEL || 'chrome' });
  await mkdir('artifacts', { recursive: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let requests = 0;
  let referer = '';
  const fixture = Buffer.from(gridTile());
  await context.route('https://vector.openstreetmap.org/**', async route => {
    requests++;
    referer = route.request().headers().referer;
    await route.fulfill({ status: 200, contentType: MVT_TYPE,
      headers: { 'access-control-allow-origin': '*', 'cache-control': 'max-age=604800' }, body: fixture });
  });
  await page.goto('http://127.0.0.1:5175/');
  await expect(page.locator('#connection')).toHaveText('ブラウザプレビュー');
  await expect(page.locator('#map-preview')).toHaveAttribute('data-visible', 'false');
  expect(await page.locator('#map-preview canvas').count()).toBe(0);
  await expect(page.locator('.idle-prompt')).toHaveText('MapPopタップで地図を表示する');
  await page.click('#start');
  await expect(page.locator('#map-preview canvas')).toBeVisible();
  await expect(page.locator('#connection')).toHaveText('ブラウザプレビュー');
  await expect(page.locator('#send-result')).toContainText('G2未送信');
  expect(requests).toBe(0);
  const dimensions = await page.locator('#map-preview canvas').evaluate(canvas => ({
    width: canvas.width, height: canvas.height, center: Array.from(canvas.getContext('2d').getImageData(144, 72, 1, 1).data),
  }));
  expect(dimensions).toEqual({ width: 288, height: 144, center: [255, 255, 255, 255] });
  await page.screenshot({ path: 'artifacts/browser-desktop.png', fullPage: true });

  // A local synthetic road tile keeps regression checks deterministic and avoids
  // automated repeated requests against the community tile service.
  await page.selectOption('#mode', 'mock-static');
  await page.click('#start');
  await expect(page.locator('#map-preview')).toHaveAttribute('data-frame-mode', 'mock-static')
    .catch(async error => { console.error('Map error:', await page.locator('#error').textContent()); throw error; });
  await expect(page.locator('#attribution')).toBeVisible();
  await expect(page.locator('#mock-tag')).toBeVisible();
  await expect(page.locator('#coordinates')).toContainText('35.681236');
  expect(referer).toBe('http://127.0.0.1:5175/');
  const frameCount = await page.locator('#map-preview').getAttribute('data-frame-count');
  await expect(page.locator('#map-preview')).toHaveAttribute('data-marker-visible', 'true');
  await expect(page.locator('#map-preview')).toHaveAttribute('data-marker-visible', 'false');
  const markerOff = await page.locator('#map-preview canvas').evaluate(canvas =>
    Array.from(canvas.getContext('2d').getImageData(0, 0, 288, 144).data));
  await expect(page.locator('#map-preview')).toHaveAttribute('data-marker-visible', 'true');
  const markerOn = await page.locator('#map-preview canvas').evaluate(canvas =>
    Array.from(canvas.getContext('2d').getImageData(0, 0, 288, 144).data));
  let changedDot = 0;
  for (let y = 0; y < 144; y++) for (let x = 0; x < 288; x++) {
    const i = (y * 288 + x) * 4;
    if (markerOff[i] !== markerOn[i]) {
      expect(Math.abs(x - 144) <= 4 && Math.abs(y - 72) <= 4).toBe(true);
      changedDot++;
    }
  }
  expect(changedDot).toBeGreaterThan(10);
  expect(await page.locator('#map-preview').getAttribute('data-frame-count')).toBe(frameCount);
  const fetched = requests;
  await page.click('#stop'); await page.click('#start');
  await expect(page.locator('#map-preview')).toHaveAttribute('data-frame-count', '3');
  expect(requests).toBe(fetched);
  await page.locator('.gesture-controls summary').click();
  await page.click('#gesture-up');
  await expect(page.locator('#zoom-preview')).toBeHidden();
  await page.click('#gesture-down');
  await expect(page.locator('#zoom-preview')).toBeVisible();
  await expect(page.locator('#zoom-preview')).toContainText('> 1x');
  await page.click('#gesture-up');
  await expect(page.locator('#zoom-preview')).toContainText('> 2x');
  expect(requests).toBe(fetched);
  await expect(page.locator('#zoom-label')).toHaveText('1x');
  await page.screenshot({ path: 'artifacts/browser-zoom-menu.png', fullPage: true });
  await page.click('#gesture-tap');
  await expect(page.locator('#zoom-label')).toHaveText('2x');
  await expect(page.locator('#zoom-preview')).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem('mappop.zoom'))).toBe('zoom:18');
  await page.reload();
  await expect(page.locator('#map-preview')).toHaveAttribute('data-visible', 'false');
  await expect(page.locator('#zoom-label')).toHaveText('2x');
  await page.selectOption('#mode', 'mock-static'); await page.click('#start');
  await expect(page.locator('#map-preview canvas')).toBeVisible();
  await page.locator('.gesture-controls summary').click();
  // Check distance ranges with synthetic tiles; candidates must not fetch.
  for (const [range, scrolls] of [['1km', 4], ['5km', 1], ['10km', 1], ['Widest', 1]]) {
    const beforeRequests = requests;
    await page.click('#gesture-up'); await page.click('#gesture-down');
    for (let i = 0; i < scrolls; i++) await page.click('#gesture-down');
    await expect(page.locator('#zoom-preview')).toContainText(`> ${range}`);
    expect(requests).toBe(beforeRequests);
    await page.click('#gesture-tap');
    await expect(page.locator('#zoom-label')).toHaveText(range);
    expect(await page.evaluate(() => localStorage.getItem('mappop.zoom'))).toBe(range.toLowerCase());
  }
  await page.click('#gesture-up'); await page.click('#gesture-down');
  for (let i = 0; i < 7; i++) await page.click('#gesture-up');
  await page.click('#gesture-tap');
  await expect(page.locator('#zoom-label')).toHaveText('2x');
  await page.selectOption('#mode', 'mock-walk'); await page.click('#start');
  await expect(page.locator('#map-preview')).toHaveAttribute('data-frame-mode', 'mock-walk');
  const before = Number(await page.locator('#map-preview').getAttribute('data-frame-count'));
  await expect.poll(async () => Number(await page.locator('#map-preview').getAttribute('data-frame-count')),
    { timeout: 15000 }).toBeGreaterThan(before);
  await page.click('#stop');
  await expect(page.locator('#phase')).toHaveText('非表示 · タップで表示');
  const stopped = await page.locator('#map-preview').getAttribute('data-frame-count');
  await page.waitForTimeout(5500);
  expect(await page.locator('#map-preview').getAttribute('data-frame-count')).toBe(stopped);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: 'artifacts/browser-mobile.png', fullPage: true });

  await page.selectOption('#mode', 'real'); await page.click('#start');
  await expect(page.locator('#error')).toContainText('Even App');
  await expect(page.locator('#phase')).toHaveText('接続エラー');
  await context.close();

  const failingContext = await browser.newContext();
  const failing = await failingContext.newPage();
  failing.on('pageerror', error => errors.push(error.message));
  await failingContext.route('https://vector.openstreetmap.org/**', route => route.fulfill({
    status: 503, headers: { 'access-control-allow-origin': '*' }, body: 'Unavailable',
  }));
  await failing.goto('http://127.0.0.1:5175/');
  await failing.click('#start');
  await expect(failing.locator('#map-preview canvas')).toBeVisible();
  await failing.selectOption('#mode', 'mock-static'); await failing.click('#start');
  await expect(failing.locator('#phase')).toHaveText('地図エラー');
  await expect(failing.locator('#map-preview')).toHaveAttribute('data-frame-mode', 'test-image');
  await failing.screenshot({ path: 'artifacts/browser-map-error.png', fullPage: true });
  await failingContext.close();

  // Simulated SDK host: verifies production startup/input wiring without GPS
  // hardware. This is explicitly test data, not evidence of real iPhone fixes.
  const hostedContext = await browser.newContext();
  await hostedContext.route('https://vector.openstreetmap.org/**', route => route.fulfill({
    status: 200, contentType: MVT_TYPE, headers: { 'access-control-allow-origin': '*', 'cache-control': 'max-age=604800' }, body: fixture,
  }));
  await hostedContext.addInitScript(() => {
    const positions = new Set();
    const stats = { starts: 0, gets: 0, stops: 0, images: [], layouts: [], texts: [], location: fix => positions.forEach(callback => callback(fix)), event: null };
    window.__native = stats;
    const acceptLayout = layout => {
      // Model firmware constraints the official simulator does not reject.
      for (const image of layout.imageObject ?? []) {
        if (image.width < 20 || image.width > 288 || image.height < 20 || image.height > 144) {
          throw new Error(`Firmware rejects image dimensions: ${image.width}x${image.height}`);
        }
      }
      stats.layouts.push(layout);
    };
    const bridge = {
      _ready: true,
      createStartUpPageContainer: async layout => { acceptLayout(layout); return 0; },
      rebuildPageContainer: async layout => { acceptLayout(layout); return true; },
      getLocalStorage: async () => null,
      setLocalStorage: async () => true,
      textContainerUpgrade: async text => { stats.texts.push(text); return stats.layouts.at(-1).textObject.some(container => container.containerID === text.containerID); },
      updateImageRawData: async image => {
        const target = stats.layouts.at(-1).imageObject.find(container => container.containerID === image.containerID);
        if (!target) throw new Error('Image sent to a missing container');
        const data = new Uint8Array(image.imageData);
        const png = new DataView(data.buffer, data.byteOffset, data.byteLength);
        if (png.getUint32(16) !== target.width || png.getUint32(20) !== target.height) throw new Error('PNG and container size mismatch');
        stats.images.push(image.containerID); return 'success';
      },
      onEvenHubEvent: callback => { stats.event = callback; return () => { stats.event = null; }; },
      onAppLocationChanged: callback => { positions.add(callback); return () => positions.delete(callback); },
      startAppLocationUpdates: async () => { stats.starts++; return true; },
      stopAppLocationUpdates: async () => { stats.stops++; return true; },
      getAppLocation: async () => { stats.gets++; return { latitude: 35.681236, longitude: 139.767125, accuracy: 5 }; },
      shutDownPageContainer: async () => true,
    };
    window.flutter_inappwebview = { callHandler: async () => true };
    Object.defineProperty(window, 'EvenAppBridge', { configurable: true, get: () => bridge, set: () => undefined });
  });
  const hosted = await hostedContext.newPage();
  hosted.on('pageerror', error => errors.push(error.message));
  await hosted.goto('http://127.0.0.1:5175/');
  await expect(hosted.locator('#connection')).toHaveText('Even App 接続済み');
  await expect(hosted.locator('#map-preview')).toHaveAttribute('data-visible', 'false');
  expect(await hosted.evaluate(() => ({ starts: window.__native.starts, images: window.__native.images.filter(id => id !== 8).length }))).toEqual({ starts: 0, images: 0 });
  expect(await hosted.evaluate(() => window.__native.layouts.at(-1).containerTotalNum)).toBe(3);
  await hosted.evaluate(() => window.__native.event({ sysEvent: {} }));
  await expect(hosted.locator('#map-preview')).toHaveAttribute('data-frame-mode', 'real');
  expect(await hosted.evaluate(() => ({ starts: window.__native.starts, gets: window.__native.gets }))).toEqual({ starts: 1, gets: 1 });
  await expect(hosted.locator('#map-preview')).toHaveAttribute('data-marker-visible', 'false');
  expect(await hosted.evaluate(() => window.__native.images.filter(id => id === 2).length)).toBe(1);
  await hosted.evaluate(() => {
    const event = window.__native.event;
    event({ textEvent: { eventType: 1 } });
    event({ textEvent: { eventType: 2 } });
    event({ textEvent: { eventType: 1 } });
  });
  await expect(hosted.locator('#zoom-preview')).toContainText('> 2x');
  expect(await hosted.evaluate(() => window.__native.images.filter(id => id === 2).length)).toBe(1);
  await hosted.evaluate(() => window.__native.event({ sysEvent: {} }));
  await expect(hosted.locator('#zoom-label')).toHaveText('2x');
  await hosted.evaluate(() => {
    const stats = window.__native;
    stats.event({ sysEvent: { eventType: 4 } });
    stats.location({ latitude: 35.681236, longitude: 139.767625, accuracy: 5, heading: 90, speed: 1.3, timestamp: Date.now() - 1000 });
    stats.location({ latitude: 35.681236, longitude: 139.768125, accuracy: 5, heading: 90, speed: 1.3, timestamp: Date.now() });
    stats.event({ menuItemClickEvent: { itemID: 1 } });
    stats.event({ sysEvent: { eventType: 5 } });
  });
  await expect(hosted.locator('#map-preview')).toHaveAttribute('data-bearing', /90/);
  await expect(hosted.locator('#orientation-label')).toHaveText('進行方向↑');
  expect(await hosted.evaluate(() => window.__native.layouts.at(-1).menuObject.menuItems[0].itemName)).toBe('Up方向：進行方向↑');
  expect(await hosted.evaluate(() => window.__native.starts)).toBe(1);
  // Compare the same center/scale in both modes and check the compass tips.
  const travelPixels = await hosted.locator('#map-preview canvas').evaluate(canvas =>
    Array.from(canvas.getContext('2d').getImageData(0, 0, 288, 144).data));
  expect(travelPixels[(19 * 288 + 13) * 4]).toBeGreaterThan(200);
  const toggleNativeDirection = () => hosted.evaluate(() => {
    window.__native.event({ sysEvent: { eventType: 4 } });
    window.__native.event({ menuItemClickEvent: { itemID: 1 } });
    window.__native.event({ sysEvent: { eventType: 5 } });
  });
  await hosted.screenshot({ path: 'artifacts/browser-travel-up.png', fullPage: true });
  await toggleNativeDirection();
  await expect(hosted.locator('#map-preview')).toHaveAttribute('data-bearing', '0');
  const northPixels = await hosted.locator('#map-preview canvas').evaluate(canvas =>
    Array.from(canvas.getContext('2d').getImageData(0, 0, 288, 144).data));
  expect(northPixels[(9 * 288 + 23) * 4]).toBeGreaterThan(200);
  let rotationChanges = 0;
  for (let y = 35; y < 144; y++) for (let x = 36; x < 288; x++) {
    const i = (y * 288 + x) * 4;
    if (northPixels[i] !== travelPixels[i]) rotationChanges++;
  }
  expect(rotationChanges).toBeGreaterThan(100);
  await toggleNativeDirection();
  await expect(hosted.locator('#map-preview')).toHaveAttribute('data-bearing', /90/);
  const framesBeforeCredits = await hosted.evaluate(() => window.__native.images.filter(id => id === 2).length);
  await hosted.evaluate(() => {
    window.__native.event({ sysEvent: { eventType: 4 } });
    window.__native.event({ menuItemClickEvent: { itemID: 2 } });
    window.__native.event({ sysEvent: { eventType: 5 } });
  });
  await expect(hosted.locator('.credits-preview')).toContainText('OpenStreetMap');
  for (let i = 0; i < 3; i++) await hosted.evaluate(() => window.__native.event({ textEvent: { eventType: 2 } }));
  await expect(hosted.locator('.credits-preview')).toContainText('@mapbox/vector-tile');
  await hosted.evaluate(() => window.__native.event({ textEvent: { eventType: 2 } }));
  await expect(hosted.locator('.credits-preview')).toContainText('Google Japanese Input');
  await hosted.evaluate(() => window.__native.event({ textEvent: { eventType: 2 } }));
  await expect(hosted.locator('.credits-preview')).toContainText('Even Hub SDK');
  await hosted.screenshot({ path: 'artifacts/browser-credits.png', fullPage: true });
  expect(await hosted.evaluate(() => window.__native.images.filter(id => id === 2).length)).toBe(framesBeforeCredits);
  expect(await hosted.evaluate(() => window.__native.stops)).toBe(0);
  await hosted.evaluate(() => window.__native.event({ sysEvent: {} }));
  await expect(hosted.locator('#map-preview canvas')).toBeVisible();
  await hosted.evaluate(() => window.__native.event({ sysEvent: {} }));
  await expect(hosted.locator('#map-preview')).toHaveAttribute('data-visible', 'false');
  await expect.poll(() => hosted.evaluate(() => window.__native.layouts.at(-1).containerTotalNum)).toBe(3);
  const hiddenImages = await hosted.evaluate(() => window.__native.images.filter(id => id !== 8).length);
  await hosted.waitForTimeout(6500);
  await expect(hosted.locator('.idle-prompt')).toHaveCount(0);
  expect(await hosted.evaluate(() => window.__native.images.filter(id => id !== 8).length)).toBe(hiddenImages);
  expect(await hosted.evaluate(() => window.__native.texts.filter(text => text.containerID === 9).at(-1).content)).toBe(' ');
  expect(await hosted.evaluate(() => window.__native.stops)).toBe(1);
  await hosted.evaluate(() => window.__native.event({ sysEvent: {} }));
  await expect(hosted.locator('#map-preview canvas')).toBeVisible();
  expect(await hosted.evaluate(() => window.__native.starts)).toBe(2);
  // Text input bypasses ASR; verify conversion, editing, cancellation and the
  // shared destination flow against fixtures, never a public place service.
  let convertedRequests = 0, placeRequests = 0;
  await hosted.route('https://www.google.com/transliterate**', route => {
    convertedRequests++;
    return route.fulfill({ json: [['らぞーな', ['ラゾーナ']], ['かわさき', ['川崎']]] });
  });
  await hosted.route('https://photon.komoot.io/**', async route => {
    placeRequests++;
    return route.fulfill({ json: { features: [{ properties: { osm_id: 900, osm_type: 'N', name: 'ラゾーナ川崎プラザ', osm_key: 'shop', osm_value: 'mall', countrycode: 'JP', city: '川崎市' }, geometry: { type: 'Point', coordinates: [139.6959, 35.5332] } }] } });
  });
  await hosted.locator('#place-query').fill('らぞーなかわさき');
  await hosted.locator('#place-query').dispatchEvent('compositionstart');
  await hosted.locator('#place-query').press('Enter');
  expect(placeRequests).toBe(0); expect(convertedRequests).toBe(0);
  await hosted.locator('#place-query').dispatchEvent('compositionend');
  await hosted.locator('#place-query').press('Enter');
  await expect(hosted.locator('#place-results button')).toContainText('ラゾーナ川崎プラザ');
  await expect(hosted.locator('#place-converted')).toContainText('ラゾーナ川崎');
  await expect(hosted.locator('#place-query')).toHaveValue('らぞーなかわさき');
  expect(convertedRequests).toBe(1); expect(placeRequests).toBe(1);
  await hosted.locator('#place-query').fill('入力途中の変更');
  await hosted.waitForTimeout(1100);
  await expect(hosted.locator('#place-query')).toHaveValue('入力途中の変更');
  expect(placeRequests).toBe(1);
  await hosted.locator('#place-results button').click();
  await expect(hosted.locator('#destination-info')).toContainText('ラゾーナ川崎プラザ');
  await expect(hosted.locator('#zoom-label')).toHaveText('全体');
  await hosted.setViewportSize({ width: 390, height: 844 });
  expect(await hosted.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await hosted.screenshot({ path: 'artifacts/browser-text-search.png', fullPage: true });
  await hosted.close();
  await hostedContext.close();
  expect(errors).toEqual([]);
  console.log('PASS: typed search without ASR, kana conversion, IME confirmation, edit preservation, destination selection, six-second blinking intro, native orientation and credits menu, tap show/hide/show with a simulated SDK host, marker-only blinking, zoom confirmation, 1km/5km/10km/Widest, saved zoom, mock walk, stop, error retention, mobile layout.');
  console.log('Screenshots: artifacts/browser-{desktop,mobile,map-error}.png');
} finally {
  await browser?.close();
  await new Promise(resolve => server.httpServer.close(resolve));
}
