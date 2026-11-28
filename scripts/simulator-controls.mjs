import { PNG } from 'pngjs';
import { mkdir, writeFile } from 'node:fs/promises';

// Start a fresh simulator at /?mode=mock-static with --automation-port 9898.
const base = process.env.MAPPOP_SIMULATOR_URL || 'http://127.0.0.1:9898';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function logs() { return (await (await fetch(`${base}/api/console`)).json()).entries; }
async function screenshot() {
  return PNG.sync.read(Buffer.from(await (await fetch(`${base}/api/screenshot/glasses`)).arrayBuffer()));
}
async function input(action) {
  const response = await fetch(`${base}/api/input`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) });
  if (!response.ok) throw new Error(`Input ${action} failed`);
  await pause(150);
}
function check(condition, message) { if (!condition) throw new Error(message); }
function leftPixels(png) {
  let count = 0;
  for (let y = 44; y < 200; y++) for (let x = 8; x < 136; x++) if (png.data[(y * 576 + x) * 4 + 3]) count++;
  return count;
}
function mapDifference(a, b) {
  let count = 0;
  for (let y = 52; y < 196; y++) for (let x = 144; x < 432; x++) {
    if (x >= 276 && x < 300 && y >= 112 && y < 136) continue;
    const i = (y * 576 + x) * 4 + 3;
    if (a.data[i] !== b.data[i]) count++;
  }
  return count;
}
async function save(name, png) {
  const copy = PNG.sync.read(PNG.sync.write(png));
  for (let i = 0; i < copy.data.length; i += 4) {
    for (let c = 0; c < 3; c++) copy.data[i + c] = Math.round(copy.data[i + c] * copy.data[i + 3] / 255);
    copy.data[i + 3] = 255;
  }
  await writeFile(`artifacts/simulator-controls-${name}.png`, PNG.sync.write(copy));
}
async function waitZoom(zoom) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const entries = await logs();
    const last = entries.filter(entry => entry.message.includes('[MapPop] frame mode=')).at(-1);
    if (last && last.message.includes(`zoom=${zoom}`)) return;
    await pause(500);
  }
  throw new Error(`Zoom ${zoom} never completed; inspect simulator console`);
}

await mkdir('artifacts', { recursive: true });
const isIdle = png => {
  let topPixels = 0;
  let brandPixels = 0;
  for (let y = 0; y < 288; y++) for (let x = 0; x < 576; x++) {
    if (!png.data[(y * 576 + x) * 4 + 3]) continue;
    if (y >= 72) return false;
    topPixels++;
    if (x >= 16 && x < 88 && y >= 8 && y < 28) brandPixels++;
  }
  return topPixels > 50 && brandPixels > 10;
};
const isBlank = png => !png.data.some((value, index) => index % 4 === 3 && value > 0);
await pause(6500);
check(isBlank(await screenshot()), 'Startup instructions must disappear after six seconds');
await save('startup-blank', await screenshot());
await input('click');
for (let attempt = 0; attempt < 50; attempt++) {
  if ((await logs()).some(entry => entry.message.includes('frame mode=mock-static'))) break;
  await pause(500);
}
const initialLog = (await logs()).filter(entry => entry.message.includes('[MapPop] frame mode=')).at(-1);
check(initialLog?.message.includes('mock-static'), 'Start a fresh simulator in mock-static mode and wait for the first map');
const initial = await screenshot();
check(leftPixels(initial) === 0, 'Start with the zoom menu closed');
const center = png => png.data[(124 * 576 + 288) * 4 + 3];
let opposite;
for (let attempt = 0; attempt < 16; attempt++) {
  await pause(250);
  const next = await screenshot();
  if (center(next) !== center(initial)) { opposite = next; break; }
}
check(opposite, 'Marker did not blink');
check(mapDifference(initial, opposite) === 0, 'Blink changed the map outside the marker patch');
await save(center(initial) > center(opposite) ? 'on' : 'off', initial);
await save(center(initial) > center(opposite) ? 'off' : 'on', opposite);
const framesBefore = (await logs()).filter(entry => entry.message.includes('[MapPop] frame mode=')).length;
await input('up');
check(leftPixels(await screenshot()) === 0, 'First scroll opened the menu');
await input('down');
check(leftPixels(await screenshot()) > 50, 'Second scroll did not open the left menu');
await input('up');
check(mapDifference(initial, await screenshot()) === 0, 'Candidate selection changed the map before confirmation');
check((await logs()).filter(entry => entry.message.includes('[MapPop] frame mode=')).length === framesBefore, 'Candidate selection redrew the map');
await save('menu', await screenshot());
await input('double_click');
check(leftPixels(await screenshot()) === 0, 'Double-tap did not cancel the menu');
await input('up'); await input('down');
for (let i = 0; i < 2; i++) await input('down');
await input('click'); await waitZoom(15);
const wide = await screenshot();
check(leftPixels(wide) === 0, 'Confirmation did not close the menu');
await save('025x', wide);
await input('up'); await input('down');
for (let i = 0; i < 3; i++) await input('up');
await input('click'); await waitZoom(18);
const close = await screenshot();
check(mapDifference(wide, close) > 100, 'Confirmed zoom did not change the map');
await save('2x', close);
await input('up'); await input('down');
for (let i = 0; i < 4; i++) await input('down');
await input('click'); await waitZoom('1km');
await save('1km', await screenshot());
for (const range of ['5km', '10km', 'widest']) {
  await input('up'); await input('down'); await input('down');
  await input('click'); await waitZoom(range);
  await save(range, await screenshot());
}
// Official simulator shows the app's two entries; firmware system slots are
// checked separately on hardware and are deliberately not assumed here.
await input('context_menu'); await pause(400); await save('native-menu-north', await screenshot());
await input('click');
await pause(500);
await input('context_menu'); await pause(400); await save('native-menu-travel', await screenshot());
await input('down'); await input('click');
await pause(300); await save('credits', await screenshot());
check(leftPixels(await screenshot()) > 50, 'Native credits action did not open its page');
for (let i = 0; i < 3; i++) await input('down');
await save('sdk-license', await screenshot());
await input('click'); await pause(300);
check(leftPixels(await screenshot()) === 0, 'Tap did not return from credits to the map');

await input('up'); await input('down');
await pause(10100);
check(leftPixels(await screenshot()) === 0, 'Menu did not close after ten seconds without input');
await input('click');
for (let attempt = 0; attempt < 30 && !isIdle(await screenshot()); attempt++) await pause(100);
check(isIdle(await screenshot()), 'Tap did not restore the idle instructions');
await save('intro-on', await screenshot());
await pause(1050);
check(isBlank(await screenshot()), 'Intro did not blink off after one second');
await save('intro-off', await screenshot());
await pause(1050);
check(isIdle(await screenshot()), 'Intro did not blink on after two seconds');
await pause(4200);
check(isBlank(await screenshot()), 'Hidden screen was not blank after six seconds');
await save('hidden', await screenshot());
const framesAtHide = (await logs()).filter(entry => entry.message.includes('[MapPop] frame mode=')).length;
await input('click');
for (let attempt = 0; attempt < 50; attempt++) {
  if ((await logs()).filter(entry => entry.message.includes('[MapPop] frame mode=')).length > framesAtHide) break;
  await pause(500);
}
check(!isBlank(await screenshot()) && !isIdle(await screenshot()), 'A third tap did not restore the map');
await save('reshown', await screenshot());
const entries = await logs();
await writeFile('artifacts/simulator-controls-console.json', JSON.stringify(entries, null, 2));
check(!entries.some(entry => entry.level === 'error' || /\[uncaught\]|\[unhandledrejection\]/.test(entry.message)), 'Simulator console has errors');
console.log('PASS: six-second blinking intro, native orientation and credits menus, 1km/5km/10km/Widest, tap show/hide/show, marker blinking, two-scroll zoom selection, cancellation, 0.25x → 2x, timeout, no console errors.');
