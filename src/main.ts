import './style.css';
import { CompanionUI } from './ui';
import { GlassesDisplay } from './bridge';
import { MapPopController } from './controller';
import { MockLocationSource, RealLocationSource } from './location';
import { PersistentTileStore, TileClient } from './tiles';
import { CanvasMapRenderer } from './renderer';
import { TILE_PROVIDER } from './config';
import { G2AudioCapture } from './audio';
import { PhotonSearchProvider } from './places';
import { WorkerSpeechRecognizer, isSpeechModel } from './speech';
import { RoadTileDecoder } from './road-decoder';
import type { SpeechModel } from './speech';
import type { Mode } from './types';

const ui = new CompanionUI(document.querySelector<HTMLElement>('#app')!);
let controller: MapPopController;
let resuming = false;
let wasHidden = false;

async function resume(): Promise<void> {
  if (resuming || document.visibilityState !== 'visible') return;
  resuming = true;
  try { await controller.resume(); } catch (error) { controller.reportError(error); } finally { resuming = false; }
}

const display = new GlassesDisplay(
  value => controller?.connection(value),
  () => { void controller.stop(); },
  gesture => { if (ui.isReady) void controller.gesture(gesture).catch(error => controller.reportError(error)); },
  action => { if (ui.isReady) void controller.nativeMenu(action).catch(error => controller.reportError(error)); },
  open => { void controller.overlay(open).catch(error => controller.reportError(error)); },
);
let speechModel: SpeechModel = 'small';
let recognizer = new WorkerSpeechRecognizer(speechModel);
let unsubscribeSpeech = recognizer.observeProgress(value => ui.speechProgress(value));
const audio = new G2AudioCapture(() => display.appBridge);
const store = new PersistentTileStore(message => controller.notice(message));
const roadDecoder = new RoadTileDecoder();
controller = new MapPopController({
  display,
  renderer: new CanvasMapRenderer(new TileClient(TILE_PROVIDER, store, undefined, undefined, roadDecoder.decode)),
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
  voice: { audio, recognizer, provider: new PhotonSearchProvider() },
  saveDestination: destination => display.saveDestination(destination),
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
ui.element('voice-search').addEventListener('click', () => {
  void controller.nativeMenu('voice-search').catch(error => controller.reportError(error));
});
ui.element('place-search-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!ui.isReady || ui.searchComposing) return;
  const text = ui.element<HTMLInputElement>('place-query').value.trim();
  if (!text) { ui.element<HTMLInputElement>('place-query').focus(); return; }
  ui.searchSubmitted();
  void controller.submitText(text).catch(error => controller.reportError(error));
});
ui.element('place-results').addEventListener('click', event => {
  const target = (event.target as Element).closest<HTMLButtonElement>('button[data-place-id]');
  if (target?.dataset.placeId) void controller.selectSearchResult(target.dataset.placeId).catch(error => controller.reportError(error));
});
ui.element('place-cancel').addEventListener('click', () => { void controller.cancelSearch().catch(error => controller.reportError(error)); });
ui.element('destination-clear').addEventListener('click', () => {
  void controller.clearDestination().catch(error => controller.reportError(error));
});
let preparing: AbortController | null = null;
ui.modelChanged(speechModel);
function applySpeechModel(model: SpeechModel): void {
  unsubscribeSpeech();
  speechModel = model;
  recognizer = new WorkerSpeechRecognizer(model); controller.setSpeechRecognizer(recognizer);
  unsubscribeSpeech = recognizer.observeProgress(value => ui.speechProgress(value));
  ui.modelChanged(model);
}
ui.element('speech-model').addEventListener('change', () => {
  if (preparing || controller.state.view === 'search') { ui.element<HTMLSelectElement>('speech-model').value = speechModel; return; }
  const selected = ui.element<HTMLSelectElement>('speech-model').value;
  if (!isSpeechModel(selected)) return;
  applySpeechModel(selected);
  void display.saveSpeechModel(selected).catch(() => controller.notice('音声モデルの選択を保存できません。'));
});
ui.element('speech-prepare').addEventListener('click', () => {
  if (!ui.isReady || preparing || controller.state.view === 'search') return;
  const job = new AbortController(); preparing = job;
  void recognizer.prepare(job.signal, () => undefined).catch(error => {
    ui.element('speech-ready').textContent = job.signal.aborted || error.name === 'AbortError' ? '準備を取り消しました' : error.message;
  }).finally(() => { preparing = null; });
});
ui.element('speech-cancel').addEventListener('click', () => {
  if (preparing) preparing.abort();
  else if (controller.state.search?.stage === 'preparing') void controller.gesture('double-tap').catch(error => controller.reportError(error));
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
const cleanup = () => { preparing?.abort(); controller.dispose(); roadDecoder.dispose(); display.dispose(); };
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
  try { controller.restoreDestination(await display.restoreDestination()); }
  catch { controller.notice('保存済みの目的地を読み込めません。'); }
  try { applySpeechModel(await display.restoreSpeechModel()); }
  catch {
    applySpeechModel('base');
    controller.notice('音声モデルの選択を読み込めません。標準のBaseに戻しました。準備前にモデルを確認してください。');
  }
  // Prepare the mode, but keep glasses blank and GPS off until the first tap.
  const requested = new URLSearchParams(location.search).get('mode');
  const initialMode: Mode = requested === 'mock-static' || requested === 'mock-walk' ? requested
    : requested === 'test-image' || !display.appBridge ? 'test-image' : 'real';
  ui.mode = initialMode;
  ui.markReady();
  controller.prepare(initialMode);
  console.info('[MapPop] ready');
} catch (error) { controller.reportError(error); }
