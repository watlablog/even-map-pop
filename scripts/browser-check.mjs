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
  const fetched = requests;
  await page.click('#stop'); await page.click('#start');
  await expect(page.locator('#map-preview')).toHaveAttribute('data-frame-count', '3');
  expect(requests).toBe(fetched);
  await page.selectOption('#mode', 'mock-walk'); await page.click('#start');
  await expect(page.locator('#map-preview')).toHaveAttribute('data-frame-mode', 'mock-walk');
  const before = Number(await page.locator('#map-preview').getAttribute('data-frame-count'));
  await expect.poll(async () => Number(await page.locator('#map-preview').getAttribute('data-frame-count')),
    { timeout: 15000 }).toBeGreaterThan(before);
  await page.click('#stop');
  await expect(page.locator('#phase')).toHaveText('停止しました');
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
  await expect(failing.locator('#map-preview canvas')).toBeVisible();
  await failing.selectOption('#mode', 'mock-static'); await failing.click('#start');
  await expect(failing.locator('#phase')).toHaveText('地図エラー');
  await expect(failing.locator('#map-preview')).toHaveAttribute('data-frame-mode', 'test-image');
  await failing.screenshot({ path: 'artifacts/browser-map-error.png', fullPage: true });
  await failingContext.close();
  expect(errors).toEqual([]);
  console.log('PASS: fixed image, mock map/walk, cache, stop, real-mode isolation, error retention, mobile layout.');
  console.log('Screenshots: artifacts/browser-{desktop,mobile,map-error}.png');
} finally {
  await browser?.close();
  await new Promise(resolve => server.httpServer.close(resolve));
}
