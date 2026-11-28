// Canvas/Worker integration with local MVT only. No public tile requests.
import { chromium, expect } from '@playwright/test';
import { createServer } from 'vite';
import { mkdir, writeFile } from 'node:fs/promises';
import { makeTile, MVT_TYPE } from './lib/mvt-fixture.mjs';
const server = await createServer({ server: { host: '127.0.0.1', port: 5179, strictPort: true } });
await server.listen();
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  await page.route('https://**', route => route.abort());
  await page.goto('http://127.0.0.1:5179/?mode=test-image');
  const bytes = Array.from(makeTile([{ name: 'streets', features: [
    { properties: { kind: 'primary' }, paths: [[[-64, 2048], [4160, 2048]]] },
    { properties: { kind: 'footway' }, paths: [[[-64, 2056], [4160, 2056]]] },
  ] }, { name: 'street_labels', features: [{ properties: { name: '道路名 DO NOT DRAW' }, paths: [[[0, 2400], [4096, 2400]]] }] },
  { name: 'buildings', features: [{ type: 3, paths: [[[0, 0], [4096, 0], [4096, 4096], [0, 0]]] }] }]));
  const stats = await page.evaluate(async ({ bytes, mime }) => {
    const { CanvasMapRenderer, drawRoads } = await import('/src/renderer.ts');
    const { RoadTileDecoder } = await import('/src/road-decoder.ts');
    const { TileClient } = await import('/src/tiles.ts');
    const { TILE_PROVIDER } = await import('/src/config.ts');
    const decoder = new RoadTileDecoder(), data = new Map(); let requests = 0;
    const client = new TileClient(TILE_PROVIDER, { get: async key => data.get(key), put: async value => { data.set(value.key, value); } },
      async (url, init) => { if (!url.endsWith('.mvt') || /\/(?:15|16|17|18|19)\//.test(url)) throw new Error('Wrong source zoom');
        if (init.signal.aborted) throw new DOMException('AbortError'); requests++;
        return new Response(new Uint8Array(bytes), { headers: { 'Content-Type': mime, 'Cache-Control': 'max-age=604800' } }); }, undefined, decoder.decode);
    const renderer = new CanvasMapRenderer(client);
    const origin = { longitude: (14552.5 / 2 ** 14) * 360 - 180, latitude: Math.atan(Math.sinh(Math.PI * (1 - 2 * 6451.5 / 2 ** 14))) * 180 / Math.PI };
    const labels = [], original = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function(text, ...args) { labels.push(text); return original.call(this, text, ...args); };
    const frames = [], widths = [];
    for (const zoom of [14, 17, 18, 19]) {
      const frame = await renderer.map(origin, zoom, new AbortController().signal);
      const canvas = frame.preview, ctx = canvas.getContext('2d');
      const pixel = (x, y) => ctx.getImageData(x, y, 1, 1).data[0];
      if (pixel(200, 30) !== 0) throw new Error('Background should be black');
      if (pixel(200, 72) < 150) throw new Error('Continuous road is missing');
      if (zoom === 19 && pixel(200, 88) < 100) throw new Error('Footpath should appear at close zoom');
      if (zoom === 14 && pixel(200, 88) !== 0) throw new Error('Labels/buildings should not appear');
      const band = Array.from({ length: 6 }, (_, i) => pixel(200, 69 + i)).filter(value => value > 20).length;
      widths.push(band); frames.push({ zoom, url: canvas.toDataURL() });
    }
    if (new Set(widths).size !== 1) throw new Error(`Road width grew with zoom: ${widths}`);
    if (labels.some(text => text !== 'N')) throw new Error('Unexpected map label');
    const before = requests;
    for (const bearing of [45, 90, 135, 270, 359]) {
      const frame = await renderer.map(origin, 19, new AbortController().signal, bearing);
      if (frame.bytes.length < 100) throw new Error('Invalid rotated frame');
      frames.push({ zoom: `19-rotate-${bearing}`, url: frame.preview.toDataURL() });
    }
    if (requests !== before) throw new Error('Overzoom/rotation should reuse the parent tile');
    const target = { ...origin, longitude: origin.longitude + 0.0003, id: 'N:1', name: '目的地', detail: '', source: 'photon' };
    const destination = await renderer.map(origin, 19, new AbortController().signal, 0, target);
    frames.push({ zoom: '19-destination', url: destination.preview.toDataURL() });
    // Border lies at screen x144. Both neighboring tiles carry buffered paths.
    const roadTile = await client.roads({ z: 14, x: 14552, y: 6451, left: 0, top: 0 }, new AbortController().signal);
    for (const angle of [0, 45]) {
      const canvas = document.createElement('canvas'); canvas.width = 288; canvas.height = 144;
      const ctx = canvas.getContext('2d'); ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 288, 144);
      ctx.translate(144, 72); ctx.rotate(angle * Math.PI / 180); ctx.translate(-144, -72);
      drawRoads(ctx, [{ tile: { left: -112, top: -56, size: 256 }, roads: roadTile }, { tile: { left: 144, top: -56, size: 256 }, roads: roadTile }], 14, 288, 144);
      ctx.resetTransform();
      for (let step = -10; step <= 10; step++) {
        const x = Math.round(144 + step * Math.cos(angle * Math.PI / 180));
        const y = Math.round(72 + step * Math.sin(angle * Math.PI / 180));
        if (ctx.getImageData(x, y, 1, 1).data[0] < 100) throw new Error('Road gap at tile seam');
      }
    }
    decoder.dispose(); CanvasRenderingContext2D.prototype.fillText = original;
    return { requests, widths, labels: [...new Set(labels)], frames };
  }, { bytes, mime: MVT_TYPE });
  await mkdir('artifacts', { recursive: true });
  for (const frame of stats.frames) await writeFile(`artifacts/map-vector-${frame.zoom}.png`, Buffer.from(frame.url.split(',')[1], 'base64'));
  delete stats.frames;
  await writeFile('artifacts/map-check.json', JSON.stringify(stats, null, 2));
  expect(stats.labels).toEqual(['N']);
  console.log('PASS: real MVT worker, black background, road-only drawing, fixed widths, path zoom, parent cache reuse, rotations, destination and tile seams.', JSON.stringify(stats));
} finally { await browser?.close(); await server.close(); }
