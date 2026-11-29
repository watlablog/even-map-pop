import { CONFIG, TILE_PROVIDER, orientationLabel, zoomChoices, zoomLabel } from './config';
import { CREDIT_PAGES, LEGAL_NOTICES, SDK_LICENSE } from './credits';
import { searchPanel } from './voice-search';
import { distanceLabel, distanceMeters } from './geo';
import { SPEECH_MODEL_BYTES } from './speech';
import type { SpeechModel } from './speech';
import { speechBytes, speechPhaseLabel } from './speech-progress';
import type { SpeechProgress } from './speech';
import { diagnostics } from './diagnostics';
import type { AppState, Frame, Mode } from './types';

const MODE_LABEL: Record<Mode, string> = {
  'test-image': '固定画像', real: '実位置', 'mock-static': 'モック・固定座標', 'mock-walk': 'モック・模擬歩行',
};

export class CompanionUI {
  private root: HTMLElement;
  private frameCount = 0;
  private speechPreparing = false;
  private searching = false;
  private initialized = false;
  private searchDirty = false;
  searchComposing = false;
  private lastSearchInput: string | null = null;
  private resultSignature = '';
  private selectedModel: SpeechModel = 'small';

  constructor(root: HTMLElement) {
    this.root = root;
    root.innerHTML = `
      <header class="header wrap">
        <a class="brand" href="./" aria-label="MapPop ホーム"><span class="brand-icon" aria-hidden="true">↟</span>MapPop<span class="version">MVP 06</span></a>
        <span class="connection" id="connection" role="status">接続を確認中</span>
      </header>
      <main class="wrap">
        <section class="intro"><p class="eyebrow"><span></span> A LITTLE MAP, IN YOUR SIGHT.</p>
          <h1>いまいる場所を、<br>視界のなかに。</h1>
          <p class="intro-copy">顔を上げたまま、近くの道を。<br>Even G2 に映す、小さな歩く地図。</p>
        </section>
        <div class="workspace">
          <section class="preview-card" aria-label="G2表示プレビュー">
            <div class="card-top"><span class="eyebrow">GLASSES VIEW</span><span class="live-label" id="frame-mode">表示待ち</span></div>
            <div class="lens"><span class="lens-corner top-left"></span><span class="lens-corner top-right"></span>
              <pre id="zoom-preview" class="zoom-preview" aria-label="倍率の候補" hidden></pre>
              <div class="lens-heading"><span>MapPop</span><span id="orientation-label">N↑</span></div>
              <div id="map-preview" class="map-preview" role="img" aria-label="288×144pxの地図プレビュー"><span class="empty">画像の準備中</span></div>
              <span class="lens-corner bottom-left"></span><span class="lens-corner bottom-right"></span>
            </div>
            <div class="preview-bottom"><span>288 × 144 px <span class="muted">/ <span id="orientation-detail">北が上</span> / </span><span id="zoom-label">1x</span></span><span class="mock-tag" id="mock-tag" hidden>モック</span></div>
            <p class="attribution" id="attribution" hidden><a href="${TILE_PROVIDER.copyrightUrl}" target="_blank" rel="noopener noreferrer">${TILE_PROVIDER.attribution}</a></p>
            <p class="preview-note">プレビューと実際の見え方は異なります。視認性はG2で確認してください。</p>
          </section>
          <section class="control-card" aria-label="地図の操作と状態">
            <div class="section-title"><h2>表示を選ぶ</h2><span>01 — CONTROL</span></div>
            <label for="mode">表示モード</label>
            <select id="mode"><option value="test-image">固定画像 — 接続と見え方を確認</option><option value="real">実位置 — iPhoneの現在地</option><option value="mock-static">モック — 固定座標（東京駅）</option><option value="mock-walk">モック — 模擬歩行</option></select>
            <p class="field-help" id="mode-help">位置情報や地図通信を使わず、道路とマーカーを表示します。</p>
            <div class="actions"><button class="primary" id="start">表示を開始 <span aria-hidden="true">↗</span></button><button class="secondary" id="stop" disabled>停止</button></div>
            <div class="status-box" aria-live="polite"><span class="status-dot" id="status-dot"></span><div><strong id="phase">準備中</strong><p id="status-detail">Even Appとの接続を確認しています。</p></div></div>
            <div id="error" class="error-box" role="alert" hidden></div>
            <div class="utility-actions"><button id="retry" class="text-button">再試行</button><button id="reconnect" class="text-button">G2接続を再確認</button></div>
            <details class="gesture-controls"><summary>G2操作の確認</summary><p>1.5秒以内に上下どちらかを2回押すと倍率一覧が開きます。</p><div><button id="gesture-up">上へ</button><button id="gesture-down">下へ</button><button id="gesture-tap">タップ</button><button id="gesture-double-tap">ダブルタップ</button><button id="orientation-toggle">Up方向を切替</button><button id="credits-open">Credits & Licenses</button><button id="voice-search">音声検索</button><button id="destination-clear">目的地を解除</button></div></details>
          </section>
        </div>
        <section class="place-search" aria-label="場所を検索">
          <h2>場所を検索</h2><p>店名・施設名・住所を入力できます。音声認識後の言葉も、ここで修正できます。</p>
          <form id="place-search-form">
            <label for="place-query">キーワード</label>
            <input id="place-query" type="search" maxlength="80" enterkeyhint="search" placeholder="例：川崎駅、ラゾーナ川崎" autocomplete="off">
            <div class="actions"><button class="primary" type="submit" id="place-submit">検索</button><button class="secondary" type="button" id="place-cancel" hidden>検索を閉じる</button></div>
          </form>
          <p id="place-status" role="status">入力して検索すると、付近の場所を探します。</p><p id="place-converted" hidden></p><p id="place-notice" hidden></p>
          <ul id="place-results" aria-label="検索候補"></ul>
          <p class="field-help">音声はiPhone内で認識します。かな変換には検索語だけをGoogle日本語入力へ、場所の検索には検索語と付近の位置をPhotonへ送ります。候補の距離は直線距離です。</p>
        </section>
        <section class="speech-setup" aria-label="音声検索の初回準備">
          <h2>音声検索の準備</h2><p>初回はWi-Fiで音声モデルを準備してください。音声はiPhone内で認識し、検索語はかな変換にGoogle日本語入力へ、検索語と付近の位置はPhotonへ送ります。</p>
          <label for="speech-model">認識モデル</label><select id="speech-model"><option value="small">高精度 · Small · 約250MB（推奨）</option><option value="base">標準 · Base · 約100MB</option><option value="tiny">軽量 · 実機で速度を比較</option></select>
          <div class="actions"><button class="primary" id="speech-prepare">モデルを準備</button><button class="secondary" id="speech-cancel" disabled>準備を取り消す</button></div>
          <p id="speech-ready" role="status">モデル未準備 · 選択したモデルは約250MB</p>
          <div id="speech-progress-wrap" hidden>
            <progress id="speech-progress" max="100" aria-label="音声モデルの準備進捗"></progress>
            <p id="speech-transfer"></p><p id="speech-elapsed"></p>
            <p id="speech-warning" role="status" hidden></p>
            <details><summary>取得の詳細</summary><pre id="speech-load-details"></pre></details>
          </div>
          <p>G2：標準メニュー → 音声検索 → 話す → タップで終了 → 候補を選択</p>
          <p id="speech-diagnostics">最終認識時間：未計測</p>
          <p id="destination-info">目的地なし</p>
          <p>ロック中の動作・認識時間は実機Betaで確認してください。<a href="https://photon.komoot.io" target="_blank" rel="noopener noreferrer">検索：Photon</a></p>
        </section>
        <section class="telemetry" aria-label="測位と画像送信の確認">
          <div class="section-title"><h2>いまの状態</h2><span>02 — TELEMETRY</span></div>
          <dl class="metrics"><div><dt>緯度 / 経度</dt><dd id="coordinates">— <span>/</span> —</dd></div><div><dt>測位精度</dt><dd id="accuracy">—</dd></div><div><dt>最終位置受信</dt><dd id="received">—</dd></div><div><dt>G2地図送信受付</dt><dd id="sent">—</dd></div></dl>
          <div class="send-line"><span>画像送信</span><strong id="send-result">未送信</strong></div>
          <p id="stale-note" class="stale-note" hidden></p>
          <div id="notices" class="notices" aria-live="polite"></div>
        </section>
        <details class="licenses"><summary>測位・通信の詳細</summary><pre id="runtime-diagnostics"></pre></details>
        <details class="licenses"><summary>Credits & Licenses</summary><p>Map data: © OpenStreetMap contributors · <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap copyright / ODbL</a></p><p>Even Hub SDK 0.0.16 · MIT License</p><pre id="sdk-license"></pre><p>かな漢字変換：<a href="https://www.google.co.jp/intl/jp/ime/cgiapi.html" target="_blank" rel="noopener noreferrer">Google日本語入力 CGI API</a>（検索語のみ送信）</p><p>地図・音声認識・実行ライブラリのライセンス</p><pre id="thirdparty-license"></pre><a href="https://github.com/microsoft/onnxruntime/blob/main/ThirdPartyNotices.txt" target="_blank" rel="noopener noreferrer">ONNX Runtime upstream third-party notices</a></details>
        <footer><span>MapPop <span class="muted">/ Even G2 + iPhone</span></span><span>立ち止まって、表示を確認。</span></footer>
      </main>`;
    this.element('place-query').addEventListener('compositionstart', () => { this.searchComposing = true; });
    this.element('place-query').addEventListener('compositionend', () => { this.searchComposing = false; });
    this.element('place-query').addEventListener('input', () => { this.searchDirty = true; });
    this.speechControls();
    this.element<HTMLButtonElement>('place-submit').disabled = true;
    this.text('sdk-license', SDK_LICENSE);
    this.text('thirdparty-license', LEGAL_NOTICES);
    this.element<HTMLSelectElement>('mode').addEventListener('change', () => {
      this.text('mode-help', {
        'test-image': '位置情報や地図通信を使わず、道路とマーカーを表示します。',
        real: 'Even Appで位置情報を許可してください。位置・進行方向の変化に合わせて更新します。',
        'mock-static': '実位置は取得しません。東京駅周辺のOSM地図を読み込みます。',
        'mock-walk': '実位置は取得しません。東京駅から北へ約1.3m/秒で模擬移動します。',
      }[this.mode]);
    });
  }

  element<T extends HTMLElement = HTMLElement>(id: string): T {
    const element = this.root.querySelector<T>(`#${id}`);
    if (!element) throw new Error(`Missing UI element: ${id}`);
    return element;
  }

  private text(id: string, value: string): void {
    const element = this.element(id);
    if (element.textContent !== value) element.textContent = value;
  }

  get mode(): Mode { return this.element<HTMLSelectElement>('mode').value as Mode; }
  set mode(value: Mode) { this.element<HTMLSelectElement>('mode').value = value; this.element('mode').dispatchEvent(new Event('change')); }

  private speechControls(): void {
    this.element<HTMLButtonElement>('speech-prepare').disabled = !this.initialized || this.speechPreparing || this.searching;
    this.element<HTMLButtonElement>('speech-cancel').disabled = !this.speechPreparing;
    this.element<HTMLSelectElement>('speech-model').disabled = !this.initialized || this.speechPreparing || this.searching;
  }
  get isReady(): boolean { return this.initialized; }
  markReady(): void {
    this.initialized = true;
    this.element<HTMLButtonElement>('place-submit').disabled = false;
    this.speechControls();
  }
  searchSubmitted(): void { this.searchDirty = false; }
  modelChanged(model: SpeechModel): void {
    this.selectedModel = model; this.element<HTMLSelectElement>('speech-model').value = model;
    this.resetSpeechProgress();
  }
  resetSpeechProgress(): void {
    this.speechPreparing = false; this.text('speech-ready', `モデル未準備 · ${SPEECH_MODEL_BYTES[this.selectedModel]} · 準備ボタンでダウンロード`);
    delete this.element('speech-ready').dataset.phase;
    this.element('speech-progress-wrap').hidden = true; this.speechControls();
  }
  speechProgress(value: SpeechProgress): void {
    this.speechPreparing = !['ready', 'error', 'cancelled'].includes(value.phase); this.speechControls();
    this.element('speech-progress-wrap').hidden = false;
    this.text('speech-ready', value.error ?? speechPhaseLabel(value.phase));
    this.element('speech-ready').dataset.phase = value.phase;
    const bar = this.element<HTMLProgressElement>('speech-progress');
    if (value.phase === 'ready') bar.value = 100;
    else if (value.percent !== null && ['downloading', 'cached'].includes(value.phase)) bar.value = value.percent;
    else bar.removeAttribute('value');
    const amount = value.totalBytes === null ? `${speechBytes(value.loadedBytes)} 読込済み · 総容量を確認中`
      : `${speechBytes(value.loadedBytes)} / ${speechBytes(value.totalBytes)}${value.percent === null ? '' : ` · ${value.percent}%`}`;
    const speed = value.phase === 'downloading' ? ` · ${speechBytes(value.bytesPerSecond)}/秒` : '';
    this.text('speech-transfer', amount + speed);
    this.text('speech-elapsed', `経過 ${Math.floor(value.elapsedMs / 1000)}秒 · 最後の進捗から${Math.floor(value.idleMs / 1000)}秒`);
    const warning = [value.warning, value.cacheWarning ? '保存領域を利用できない可能性があります。次回に再取得が必要な場合があります。' : null].filter(Boolean).join('\n');
    this.element('speech-warning').hidden = !warning; this.text('speech-warning', warning);
    const stateLabel = { waiting: '応答待ち', reading: '受信中', done: '応答完了', failed: '通信失敗' };
    this.text('speech-load-details', [
      `段階：${speechPhaseLabel(value.phase)}`, `ネットワーク受信：${speechBytes(value.networkBytes)}`,
      `最後の進捗：${new Date(value.lastProgressAt).toLocaleTimeString('ja-JP', { hour12: false })}`,
      ...value.requests.map(request => `${request.host} / ${request.file}\n${request.probe ? 'ファイル確認 · ' : ''}${stateLabel[request.state]}${request.status === null ? '' : ` · HTTP ${request.status}`}`),
      ...value.files.map(file => `${file.file} · ${file.source === 'cache' ? '保存済みから読込' : '通信で取得'} · ${speechBytes(file.loaded)}${file.total === null ? '' : ` / ${speechBytes(file.total)}`}${file.done ? ' · 読込完了' : ''}`),
    ].join('\n'));
  }

  render(state: AppState): void {
    this.text('connection', {
      connecting: '接続を確認中', connected: 'Even App 接続済み', preview: 'ブラウザプレビュー', error: 'Even App 接続エラー',
    }[state.connection]);
    this.element('connection').dataset.connection = state.connection;
    const phase = state.issue ? {
      permission: '位置情報の権限エラー', location: '測位失敗', map: '地図エラー', image: '画像送信エラー', connection: '接続エラー',
    }[state.issue.kind] : state.stale ? '位置更新なし' : {
      idle: '準備完了', locating: '測位待ち', rendering: '画像を更新中', tracking: '表示中', stopped: '停止しました', error: 'エラー',
    }[state.phase];
    this.text('phase', !state.visible ? '非表示 · タップで表示' : phase);
    if (state.view === 'search' && state.search) this.text('phase', {
      preparing: '音声検索の準備中', recording: '録音中 · タップで終了', transcribing: '音声を認識中',
      searching: '場所を検索中', results: '目的地を選択', error: '検索エラー',
    }[state.search.stage]);
    if (!state.issue && state.applyingZoom) this.text('phase', '倍率を変更中');
    this.text('status-detail', state.connection === 'preview'
      ? 'この画面でのみ表示します。G2には送信していません。'
      : `${MODE_LABEL[state.mode]}${state.running ? 'を実行しています。' : 'を選んで開始できます。'}`);
    this.element('status-dot').dataset.phase = state.issue ? 'error' : state.running ? 'active' : 'idle';
    this.element('error').hidden = !state.issue;
    this.text('error', state.issue?.message ?? '');
    this.element<HTMLButtonElement>('stop').disabled = !state.running;
    this.element<HTMLButtonElement>('start').disabled = !this.initialized || state.connection === 'connecting' || state.view === 'search';
    this.element<HTMLButtonElement>('retry').disabled = state.view === 'search';
    this.element<HTMLSelectElement>('mode').disabled = state.view === 'search';
    this.text('coordinates', state.fix ? `${state.fix.latitude.toFixed(6)} / ${state.fix.longitude.toFixed(6)}` : '— / —');
    this.text('accuracy', state.fix?.accuracy !== undefined ? `± ${Math.round(state.fix.accuracy)} m` : '—');
    this.text('received', time(state.lastReceivedAt));
    this.text('sent', time(state.lastSentAt));
    this.text('send-result', state.sendResult);
    this.text('zoom-label', zoomLabel(state.zoom));
    this.element('zoom-preview').hidden = state.zoomMenu === null;
    this.text('zoom-preview', zoomChoices(state.zoomMenu ?? state.zoom, state.destination !== null));
    this.text('orientation-label', orientationLabel(state.orientation));
    this.text('orientation-detail', state.orientation === 'north' ? '北が上' : state.bearing === null ? '進行方向・方向待ち' : '進行方向が上');
    this.element('map-preview').dataset.view = state.view;
    this.element('map-preview').dataset.bearing = String(state.renderedBearing);
    this.text('speech-diagnostics', state.lastSpeechMs === null ? '最終認識時間：未計測' : `最終認識時間：${(state.lastSpeechMs / 1000).toFixed(2)}秒（録音終了〜文字認識）`);
    this.text('destination-info', state.destination ? `目的地：${state.destination.name}${state.fix ? ` / ${distanceLabel(distanceMeters(state.fix, state.destination))}` : ''}` : '目的地なし');
    this.element<HTMLButtonElement>('voice-search').disabled = !this.initialized || state.view === 'search';
    this.element<HTMLButtonElement>('destination-clear').disabled = !state.destination || state.view === 'search';
    this.searching = state.view === 'search'; this.speechControls();
    this.element('place-cancel').hidden = !this.searching;
    const search = state.search;
    if (search?.input !== undefined && search.input !== this.lastSearchInput) {
      this.lastSearchInput = search.input;
      if (!this.searchDirty) this.element<HTMLInputElement>('place-query').value = search.input;
    }
    if (search) {
      this.text('place-status', search.stage === 'results' ? `${search.places.length}件の候補 · 選択して目的地に設定` : search.message || '音声検索中');
      this.element('place-converted').hidden = !search.query;
      this.text('place-converted', `検索語：${search.query}`);
      this.element('place-notice').hidden = !search.notice;
      this.text('place-notice', search.notice ?? '');
    } else {
      this.text('place-status', '入力して検索すると、付近の場所を探します。');
      this.element('place-converted').hidden = true; this.element('place-notice').hidden = true;
      this.lastSearchInput = null;
    }
    const signature = JSON.stringify(search?.stage === 'results' ? [search.places, search.origin] : []);
    if (signature !== this.resultSignature) {
      this.resultSignature = signature;
      const list = this.element('place-results'); list.replaceChildren();
      if (search?.stage === 'results') for (const place of search.places) {
        const item = document.createElement('li'), button = document.createElement('button');
        button.type = 'button'; button.dataset.placeId = place.id;
        button.textContent = `${place.name} · ${search.origin ? distanceLabel(distanceMeters(search.origin, place)) : ''} ${place.detail}`;
        item.append(button); list.append(item);
      }
    }
    this.element('map-preview').dataset.zoom = String(state.zoom);
    this.element('map-preview').dataset.markerVisible = String(state.markerVisible);
    this.element('map-preview').dataset.visible = String(state.visible);
    this.element('map-preview').classList.toggle('display-hidden', !state.visible);
    if (!state.visible && state.view !== 'search' && state.view !== 'credits') {
      this.element('map-preview').innerHTML = state.introVisible ? '<div class="idle-prompt"><small>MapPop</small><p>タップで地図を表示する</p></div>' : '';
      this.element('attribution').hidden = true;
      this.element('zoom-preview').hidden = true;
      this.text('frame-mode', '非表示');
    }
    this.element('map-preview').closest('.lens')!.classList.toggle('idle-lens', !state.visible || state.view === 'credits' || state.view === 'search');
    if (state.view === 'credits') {
      const text = document.createElement('pre');
      text.className = 'credits-preview';
      text.textContent = `Credits & Licenses\n\n${CREDIT_PAGES[state.creditsPage]}\n\n${state.creditsPage + 1}/${CREDIT_PAGES.length} · タップで戻る`;
      if (this.element('map-preview').textContent !== text.textContent) this.element('map-preview').replaceChildren(text);
      this.element('zoom-preview').hidden = true;
      this.element('attribution').hidden = true;
    }
    if (state.view === 'search' && state.search) {
      const panel = searchPanel(state.search, state.fix), text = document.createElement('pre');
      text.className = 'search-preview'; text.textContent = `${panel.title}\n\n${panel.rows.join('\n\n')}\n\n${panel.footer}`;
      if (this.element('map-preview').textContent !== text.textContent) this.element('map-preview').replaceChildren(text);
      this.element('map-preview').dataset.searchStage = state.search.stage;
      this.element('zoom-preview').hidden = true; this.element('attribution').hidden = true;
      this.text('frame-mode', '音声検索');
    } else delete this.element('map-preview').dataset.searchStage;
    this.element('stale-note').hidden = !state.stale;
    this.text('stale-note', state.lastReceivedAt === null ? ''
      : `最後の位置受信から${Math.floor((Date.now() - state.lastReceivedAt) / 1000)}秒。静止中も位置イベントが届かない場合があります。`);
    const notices = this.element('notices');
    const noticeText = state.notices.join('\n');
    if (notices.textContent !== noticeText) notices.textContent = noticeText;
    const location = diagnostics.location;
    this.text('runtime-diagnostics', [
      `測位：${location.method} · ${location.elapsedMs}ms · 単発：${location.request} · 購読：${location.watch}`,
      `最終受信：${time(state.lastReceivedAt)}`,
      `測位時刻：${state.fix?.timestamp === undefined ? '不明' : `${time(state.fix.timestamp)}（${Math.max(0, Math.floor((Date.now() - state.fix.timestamp) / 1000))}秒前）`}`,
      `精度：${state.fix?.accuracy === undefined ? '不明' : `±${state.fix.accuracy}m`}`,
      `進行方向：${diagnostics.motion.source} · ${diagnostics.motion.bearing === null ? '待機' : `${diagnostics.motion.bearing.toFixed(1)}°`} · 位置通知間隔 ${diagnostics.motion.fixIntervalMs}ms`,
      `地図送信：受付待ち平均 ${diagnostics.motion.ackMs}ms · 最新位置受信から送信開始 ${diagnostics.motion.sendDelayMs}ms`,
      `道路地図：配信z${diagnostics.map.sourceZoom} · 解析 ${diagnostics.map.decodeMs}ms · 描画/PNG ${diagnostics.map.drawMs}ms`,
      `地図キャッシュ：取得 ${(diagnostics.map.rawCacheBytes / 1048576).toFixed(1)}MiB / 32 · 道路 ${(diagnostics.map.decodedCacheBytes / 1048576).toFixed(1)}MiB / 16`,
      ...Object.entries(diagnostics.counts).map(([key, value]) => `${key}: ${value}`),
    ].join('\n'));
  }

  frame(frame: Frame, mode: Mode): void {
    const preview = this.element('map-preview');
    preview.replaceChildren(frame.preview);
    preview.dataset.frameCount = String(++this.frameCount);
    preview.dataset.frameMode = mode;
    this.text('frame-mode', MODE_LABEL[mode]);
    this.element('mock-tag').hidden = !mode.startsWith('mock');
    this.element('attribution').hidden = frame.kind !== 'map';
  }

  marker(frame: Frame, visible: boolean): void {
    // Same precomputed patch used by the glasses; no new map drawing or fetch.
    frame.preview.getContext('2d')!.drawImage(frame.marker[visible ? 'on' : 'off'].preview,
      (CONFIG.width - CONFIG.markerSize) / 2, (CONFIG.height - CONFIG.markerSize) / 2);
  }
}

function time(timestamp: number | null): string {
  return timestamp === null ? '—' : new Date(timestamp).toLocaleTimeString('ja-JP', { hour12: false });
}
