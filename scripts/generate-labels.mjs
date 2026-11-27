// Reproduce the code-rendered 12px credit and blank brand patch with local Chrome.
import { chromium } from '@playwright/test';
import { writeFile } from 'node:fs/promises';

const browser = await chromium.launch({ channel: process.env.MAPPOP_CHROME_CHANNEL || 'chrome' });
try {
  const page = await browser.newPage();
  const assets = await page.evaluate(() => {
    const draw = (width, height, text) => {
      const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext('2d'); ctx.fillStyle = '#000'; ctx.fillRect(0, 0, width, height);
      if (text) {
        ctx.font = '12px sans-serif'; ctx.textBaseline = 'top'; ctx.textAlign = 'right';
        ctx.fillStyle = '#fff'; ctx.fillText(text, width, 1);
      }
      return canvas.toDataURL('image/png').split(',')[1];
    };
    // The G2 image container has a minimum height of 20px; the font stays 12px.
    return { credit: draw(128, 20, '© OpenStreetMap'), blank: draw(72, 20, '') };
  });
  await writeFile('src/assets/osm-credit.png', Buffer.from(assets.credit, 'base64'));
  await writeFile('src/assets/mappop-label-off.png', Buffer.from(assets.blank, 'base64'));
} finally { await browser.close(); }
