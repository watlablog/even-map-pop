// Opt-in, one manually chosen viewport. Normal tests never fetch public tiles.
import { chromium } from '@playwright/test';
import { createServer } from 'vite';
import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';
const baseline = execFileSync('git', ['show', '5279a23:src/renderer.ts'], { encoding: 'utf8' });
const legacy = ts.transpileModule(baseline, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  .replace(/from '\.\/([a-z-]+)'/g, "from '/src/$1.ts'");
const server = await createServer({ server: { host: '127.0.0.1', port: 5180, strictPort: true }, plugins: [{ name: 'map-comparison', configureServer(server) {
  server.middlewares.use('/__legacy-renderer.js', (_, response) => { response.setHeader('Content-Type', 'application/javascript'); response.end(legacy); });
} }] });
await server.listen(); let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1000, height: 420 } });
  await page.goto('http://127.0.0.1:5180/?mode=test-image');
  const result = await page.evaluate(async () => {
    window.dispatchEvent(new Event('beforeunload'));
    const [{ CanvasMapRenderer }, { CanvasMapRenderer: OldRenderer }, { RoadTileDecoder }, { TileClient, PersistentTileStore }, { TILE_PROVIDER }, { diagnostics }] = await Promise.all([
      import('/src/renderer.ts'), import('/__legacy-renderer.js'), import('/src/road-decoder.ts'), import('/src/tiles.ts'), import('/src/config.ts'), import('/src/diagnostics.ts'),
    ]);
    const fix = { latitude: 35.681236, longitude: 139.767125 }, signal = new AbortController().signal;
    const decoder = new RoadTileDecoder(), renderer = new CanvasMapRenderer(new TileClient(TILE_PROVIDER, new PersistentTileStore(), undefined, undefined, decoder.decode));
    const old = new OldRenderer({ image: async (tile, signal) => {
      const response = await fetch(`https://tile.openstreetmap.org/${tile.z}/${tile.x}/${tile.y}.png`, { signal, cache: 'default', credentials: 'omit', referrerPolicy: 'strict-origin-when-cross-origin' });
      if (!response.ok) throw new Error(`Old tile HTTP ${response.status}`);
      const blob = await response.blob(), url = URL.createObjectURL(blob);
      try { return await new Promise((resolve, reject) => { const image = new Image(); image.onload = () => resolve(image); image.onerror = reject; image.src = url; }); }
      finally { URL.revokeObjectURL(url); }
    } });
    const before = await old.map(fix, 17, signal), after = await renderer.map(fix, 17, signal);
    decoder.dispose();
    return { before: before.preview.toDataURL(), after: after.preview.toDataURL(), metrics: { ...diagnostics.map, requests: diagnostics.counts.tileRequests, bytes: diagnostics.counts.tileBytes },
      location: 'Tokyo station', displayZoom: 17, baseline: '0.4.3 / 5279a23', current: '0.5.0', environment: 'Desktop Chrome, one manually requested viewport; G2/iPhone not tested' };
  });
  await mkdir('artifacts', { recursive: true });
  for (const name of ['before', 'after']) await writeFile(`artifacts/map-tokyo-${name}.png`, Buffer.from(result[name].split(',')[1], 'base64'));
  await page.setContent(`<html lang="ja"><meta charset="utf-8"><style>body{background:#161b20;color:#ddd;font:16px sans-serif;margin:24px}main{display:flex;gap:24px}img{width:432px;height:216px;image-rendering:pixelated;border:1px solid #555}p{font-size:13px}</style><h3>MapPop · 東京駅周辺 · 1x · 北が上</h3><main><section>0.4.3 · PNG変換<br><img src="${result.before}"></section><section>0.5.0 · 道路・歩道のみ<br><img src="${result.after}"></section></main><p>同じ中心位置・倍率。表示用に1.5倍へ拡大。Map data © OpenStreetMap contributors</p></html>`);
  await page.screenshot({ path: 'artifacts/map-tokyo-comparison.png' });
  delete result.before; delete result.after;
  await writeFile('artifacts/map-tokyo-comparison.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally { await browser?.close(); await server.close(); }
