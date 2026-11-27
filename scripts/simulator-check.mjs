import { PNG } from 'pngjs';
import { mkdir, writeFile } from 'node:fs/promises';

const base = process.env.MAPPOP_SIMULATOR_URL || 'http://127.0.0.1:9898';
const name = process.argv[2] || 'fixed';
await mkdir('artifacts', { recursive: true });
const health = await fetch(`${base}/api/ping`);
if (!health.ok) throw new Error('Simulator is unavailable');
const buffer = Buffer.from(await (await fetch(`${base}/api/screenshot/glasses`)).arrayBuffer());
await writeFile(`artifacts/simulator-${name}-raw.png`, buffer);
const png = PNG.sync.read(buffer);
if (png.width !== 576 || png.height !== 288) throw new Error('Unexpected G2 dimensions');
let litMap = 0;
let litOutside = 0;
for (let y = 0; y < png.height; y++) {
  for (let x = 0; x < png.width; x++) {
    const i = (y * png.width + x) * 4;
    const alpha = png.data[i + 3];
    if (alpha > 0) {
      if (x >= 144 && x < 432 && y >= 52 && y < 196) litMap++;
      else litOutside++;
    }
    // The exported framebuffer encodes brightness as alpha over green RGB.
    // Flatten onto black so image viewers that discard alpha show it correctly.
    for (let c = 0; c < 3; c++) png.data[i + c] = Math.round(png.data[i + c] * alpha / 255);
    png.data[i + 3] = 255;
  }
}
if (litMap < 100 || litOutside < 100) throw new Error(`Blank map or labels: ${litMap}/${litOutside}`);
await writeFile(`artifacts/simulator-${name}.png`, PNG.sync.write(png));
const consoleLog = await (await fetch(`${base}/api/console`)).json();
await writeFile(`artifacts/simulator-${name}-console.json`, JSON.stringify(consoleLog, null, 2));
const errors = consoleLog.entries.filter(entry => entry.level === 'error' || /\[uncaught\]|\[unhandledrejection\]/.test(entry.message));
if (errors.length) throw new Error(JSON.stringify(errors));
console.log(`PASS: ${name}, 576×288, lit map pixels=${litMap}, lit label pixels=${litOutside}, no console errors.`);
if (name === 'mock-walk') {
  await new Promise(resolve => setTimeout(resolve, 9000));
  const afterBuffer = Buffer.from(await (await fetch(`${base}/api/screenshot/glasses`)).arrayBuffer());
  const before = PNG.sync.read(buffer);
  const after = PNG.sync.read(afterBuffer);
  let changed = 0;
  for (let y = 52; y < 196; y++) for (let x = 144; x < 432; x++) {
    const i = (y * before.width + x) * 4 + 3;
    if (before.data[i] !== after.data[i]) changed++;
  }
  if (changed < 100) throw new Error(`Walking map did not change: ${changed} pixels`);
  await writeFile(`artifacts/simulator-${name}-after-raw.png`, afterBuffer);
  console.log(`PASS: mock walking changed ${changed} map pixels in 9 seconds.`);
}
