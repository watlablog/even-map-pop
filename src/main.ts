import './style.css';
import { CompanionUI } from './ui';
import { GlassesDisplay } from './bridge';
import { MapPopController } from './controller';
import { MockLocationSource, RealLocationSource } from './location';
import { PersistentTileStore, TileClient } from './tiles';
import { CanvasMapRenderer } from './renderer';
import { TILE_PROVIDER } from './config';
import type { Mode } from './types';

const ui = new CompanionUI(document.querySelector<HTMLElement>('#app')!);
let controller: MapPopController;
let resuming = false;
let wasHidden = false;

async function resume(): Promise<void> {
  if (resuming || document.visibilityState !== 'visible') return;
  resuming = true;
  try { await controller.resume(); } finally { resuming = false; }
}

const display = new GlassesDisplay(
  value => controller?.connection(value),
  () => { void controller.stop(); },
  gesture => { void controller.gesture(gesture).catch(error => controller.reportError(error)); },
  action => { void controller.nativeMenu(action).catch(error => controller.reportError(error)); },
  open => { void controller.overlay(open).catch(error => controller.reportError(error)); },
);
const store = new PersistentTileStore(message => controller.notice(message));
controller = new MapPopController({
  display,
  renderer: new CanvasMapRenderer(new TileClient(TILE_PROVIDER, store)),
  sourceFor: mode => mode === 'real' ? new RealLocationSource(display.appBridge) : new MockLocationSource(mode === 'mock-walk'),
  onChange: state => { display.setMode(state.mode); ui.render(state); },
  onFrame: (frame, mode, zoom) => {
    ui.frame(frame, mode);
    console.info(`[MapPop] frame mode=${mode} zoom=${zoom}`);
  },
  onMarker: (frame, visible) => ui.marker(frame, visible),
  saveZoom: zoom => display.saveZoom(zoom),
  saveOrientation: orientation => display.saveOrientation(orientation),
  onExitRequest: () => display.requestExit(),
});

ui.element('start').addEventListener('click', () => { void controller.start(ui.mode); });
ui.element('stop').addEventListener('click', () => { void controller.stop(true); });
ui.element('retry').addEventListener('click', () => { void controller.retry(); });
for (const gesture of ['up', 'down', 'tap', 'double-tap'] as const) {
  ui.element(`gesture-${gesture}`).addEventListener('click', () => {
    void controller.gesture(gesture).catch(error => controller.reportError(error));
  });
}
ui.element('orientation-toggle').addEventListener('click', () => {
  void controller.nativeMenu('orientation').catch(error => controller.reportError(error));
});
ui.element('credits-open').addEventListener('click', () => {
  void controller.nativeMenu('credits').catch(error => controller.reportError(error));
});
ui.element('reconnect').addEventListener('click', () => {
  void (async () => {
    await controller.stop();
    try { await display.connect(); await controller.start(ui.mode); }
    catch (error) { controller.reportError(error); }
  })();
});

const visibility = () => {
  if (document.visibilityState === 'hidden') wasHidden = true;
  else if (wasHidden) { wasHidden = false; void resume(); }
};
document.addEventListener('visibilitychange', visibility);
const pageshow = (event: PageTransitionEvent) => { if (event.persisted) void resume(); };
window.addEventListener('pageshow', pageshow);
const cleanup = () => { controller.dispose(); display.dispose(); };
const pagehide = (event: PageTransitionEvent) => { if (!event.persisted) cleanup(); };
window.addEventListener('pagehide', pagehide);
window.addEventListener('beforeunload', cleanup);

if (import.meta.hot) import.meta.hot.dispose(() => {
  cleanup();
  document.removeEventListener('visibilitychange', visibility);
  window.removeEventListener('pageshow', pageshow);
  window.removeEventListener('pagehide', pagehide);
  window.removeEventListener('beforeunload', cleanup);
});

try {
  await display.connect();
  try { controller.restoreZoom(await display.restoreZoom()); }
  catch { controller.notice('保存済みの倍率を読み込めません。1xで開始します。'); }
  try { controller.restoreOrientation(await display.restoreOrientation()); }
  catch { controller.notice('保存済みのUp方向を読み込めません。'); }
  // Prepare the mode, but keep glasses blank and GPS off until the first tap.
  const requested = new URLSearchParams(location.search).get('mode');
  const initialMode: Mode = requested === 'mock-static' || requested === 'mock-walk' ? requested
    : requested === 'test-image' || !display.appBridge ? 'test-image' : 'real';
  ui.mode = initialMode;
  controller.prepare(initialMode);
  console.info('[MapPop] ready');
} catch (error) { controller.reportError(error); }
