import { chromium, expect } from '@playwright/test';
import { preview } from 'vite';
import { mkdir } from 'node:fs/promises';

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
  let fixture;
  await context.route('https://tile.openstreetmap.org/**', async route => {
    requests++;
    referer = route.request().headers().referer;
    await route.fulfill({ status: 200, contentType: 'image/png',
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
  fixture = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 256;
    const ctx = canvas.getContext('2d'); ctx.fillStyle = '#f2efe9'; ctx.fillRect(0, 0, 256, 256);
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 5; ctx.beginPath(); ctx.moveTo(0, 120); ctx.lineTo(256, 120);
    ctx.moveTo(100, 0); ctx.lineTo(100, 256); ctx.stroke();
    return canvas.toDataURL('image/png').split(',')[1];
  }), 'base64');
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
  expect(await page.evaluate(() => localStorage.getItem('mappop.zoom'))).toBe('18');
  await page.reload();
  await expect(page.locator('#map-preview')).toHaveAttribute('data-visible', 'false');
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
  await failingContext.route('https://tile.openstreetmap.org/**', route => route.fulfill({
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
  await hostedContext.route('https://tile.openstreetmap.org/**', route => route.fulfill({
    status: 200, contentType: 'image/png', headers: { 'access-control-allow-origin': '*', 'cache-control': 'max-age=604800' }, body: fixture,
  }));
  await hostedContext.addInitScript(() => {
    const stats = { starts: 0, gets: 0, stops: 0, images: [], layouts: [], location: null, event: null };
    window.__native = stats;
    const bridge = {
      _ready: true,
      createStartUpPageContainer: async layout => { stats.layouts.push(layout); return 0; },
      rebuildPageContainer: async layout => { stats.layouts.push(layout); return true; },
      getLocalStorage: async () => null,
      setLocalStorage: async () => true,
      textContainerUpgrade: async () => true,
      updateImageRawData: async image => { stats.images.push(image.containerID); return 'success'; },
      onEvenHubEvent: callback => { stats.event = callback; return () => { stats.event = null; }; },
      onAppLocationChanged: callback => { stats.location = callback; return () => { stats.location = null; }; },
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
  await hosted.evaluate(() => window.__native.event({ sysEvent: {} }));
  await expect(hosted.locator('#map-preview')).toHaveAttribute('data-visible', 'false');
  await expect.poll(() => hosted.evaluate(() => window.__native.layouts.at(-1).containerTotalNum)).toBe(3);
  const hiddenImages = await hosted.evaluate(() => window.__native.images.length);
  await hosted.waitForTimeout(1200);
  expect(await hosted.evaluate(() => window.__native.images.length)).toBe(hiddenImages);
  expect(await hosted.evaluate(() => window.__native.stops)).toBe(1);
  await hosted.evaluate(() => window.__native.event({ sysEvent: {} }));
  await expect(hosted.locator('#map-preview canvas')).toBeVisible();
  expect(await hosted.evaluate(() => window.__native.starts)).toBe(2);
  await hosted.close();
  await hostedContext.close();
  expect(errors).toEqual([]);
  console.log('PASS: idle brand and tap hint, tap show/hide/show with a simulated SDK host, marker-only blinking, zoom confirmation, saved zoom, mock walk, stop, error retention, mobile layout.');
  console.log('Screenshots: artifacts/browser-{desktop,mobile,map-error}.png');
} finally {
  await browser?.close();
  await new Promise(resolve => server.httpServer.close(resolve));
}
