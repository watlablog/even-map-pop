import { CONFIG, TILE_PROVIDER, orientationLabel, zoomChoices, zoomLabel } from './config';
import { CREDIT_PAGES, SDK_LICENSE } from './credits';
import type { AppState, Frame, Mode } from './types';

const MODE_LABEL: Record<Mode, string> = {
  'test-image': '固定画像', real: '実位置', 'mock-static': 'モック・固定座標', 'mock-walk': 'モック・模擬歩行',
};

export class CompanionUI {
  private root: HTMLElement;
  private frameCount = 0;

  constructor(root: HTMLElement) {
    this.root = root;
    root.innerHTML = `
      <header class="header wrap">
        <a class="brand" href="./" aria-label="MapPop ホーム"><span class="brand-icon" aria-hidden="true">↟</span>MapPop<span class="version">MVP 03</span></a>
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
            <details class="gesture-controls"><summary>G2操作の確認</summary><p>1.5秒以内に上下どちらかを2回押すと倍率一覧が開きます。</p><div><button id="gesture-up">上へ</button><button id="gesture-down">下へ</button><button id="gesture-tap">タップ</button><button id="gesture-double-tap">ダブルタップ</button><button id="orientation-toggle">Up方向を切替</button><button id="credits-open">Credits & Licenses</button></div></details>
          </section>
        </div>
        <section class="telemetry" aria-label="測位と画像送信の確認">
          <div class="section-title"><h2>いまの状態</h2><span>02 — TELEMETRY</span></div>
          <dl class="metrics"><div><dt>緯度 / 経度</dt><dd id="coordinates">— <span>/</span> —</dd></div><div><dt>測位精度</dt><dd id="accuracy">—</dd></div><div><dt>最終位置受信</dt><dd id="received">—</dd></div><div><dt>G2地図送信受付</dt><dd id="sent">—</dd></div></dl>
          <div class="send-line"><span>画像送信</span><strong id="send-result">未送信</strong></div>
          <p id="stale-note" class="stale-note" hidden></p>
          <div id="notices" class="notices" aria-live="polite"></div>
        </section>
        <details class="licenses"><summary>Credits & Licenses</summary><p>Map data: © OpenStreetMap contributors · <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap copyright / ODbL</a></p><p>Even Hub SDK 0.0.16 · MIT License</p><pre id="sdk-license"></pre></details>
        <footer><span>MapPop <span class="muted">/ Even G2 + iPhone</span></span><span>立ち止まって、表示を確認。</span></footer>
      </main>`;
    this.element('sdk-license').textContent = SDK_LICENSE;
    this.element<HTMLSelectElement>('mode').addEventListener('change', () => {
      this.element('mode-help').textContent = {
        'test-image': '位置情報や地図通信を使わず、道路とマーカーを表示します。',
        real: 'Even Appで位置情報を許可してください。10mの移動・最短5秒で更新します。',
        'mock-static': '実位置は取得しません。東京駅周辺のOSM地図を読み込みます。',
        'mock-walk': '実位置は取得しません。東京駅から北へ約1.3m/秒で模擬移動します。',
      }[this.mode];
    });
  }

  element<T extends HTMLElement = HTMLElement>(id: string): T {
    const element = this.root.querySelector<T>(`#${id}`);
    if (!element) throw new Error(`Missing UI element: ${id}`);
    return element;
  }

  get mode(): Mode { return this.element<HTMLSelectElement>('mode').value as Mode; }
  set mode(value: Mode) { this.element<HTMLSelectElement>('mode').value = value; this.element('mode').dispatchEvent(new Event('change')); }

  render(state: AppState): void {
    this.element('connection').textContent = {
      connecting: '接続を確認中', connected: 'Even App 接続済み', preview: 'ブラウザプレビュー', error: 'Even App 接続エラー',
    }[state.connection];
    this.element('connection').dataset.connection = state.connection;
    const phase = state.issue ? {
      permission: '位置情報の権限エラー', location: '測位失敗', map: '地図エラー', image: '画像送信エラー', connection: '接続エラー',
    }[state.issue.kind] : state.stale ? '位置更新なし' : {
      idle: '準備完了', locating: '測位待ち', rendering: '画像を更新中', tracking: '表示中', stopped: '停止しました', error: 'エラー',
    }[state.phase];
    this.element('phase').textContent = !state.visible ? '非表示 · タップで表示' : phase;
    if (!state.issue && state.applyingZoom) this.element('phase').textContent = '倍率を変更中';
    this.element('status-detail').textContent = state.connection === 'preview'
      ? 'この画面でのみ表示します。G2には送信していません。'
      : `${MODE_LABEL[state.mode]}${state.running ? 'を実行しています。' : 'を選んで開始できます。'}`;
    this.element('status-dot').dataset.phase = state.issue ? 'error' : state.running ? 'active' : 'idle';
    this.element('error').hidden = !state.issue;
    this.element('error').textContent = state.issue?.message ?? '';
    this.element<HTMLButtonElement>('stop').disabled = !state.running;
    this.element<HTMLButtonElement>('start').disabled = state.connection === 'connecting';
    this.element('coordinates').textContent = state.fix ? `${state.fix.latitude.toFixed(6)} / ${state.fix.longitude.toFixed(6)}` : '— / —';
    this.element('accuracy').textContent = state.fix?.accuracy !== undefined ? `± ${Math.round(state.fix.accuracy)} m` : '—';
    this.element('received').textContent = time(state.lastReceivedAt);
    this.element('sent').textContent = time(state.lastSentAt);
    this.element('send-result').textContent = state.sendResult;
    this.element('zoom-label').textContent = zoomLabel(state.zoom);
    this.element('zoom-preview').hidden = state.zoomMenu === null;
    this.element('zoom-preview').textContent = zoomChoices(state.zoomMenu ?? state.zoom);
    this.element('orientation-label').textContent = orientationLabel(state.orientation);
    this.element('orientation-detail').textContent = state.orientation === 'north' ? '北が上' : state.bearing === null ? '進行方向・方向待ち' : '進行方向が上';
    this.element('map-preview').dataset.view = state.view;
    this.element('map-preview').dataset.bearing = String(state.renderedBearing);
    this.element('map-preview').dataset.zoom = String(state.zoom);
    this.element('map-preview').dataset.markerVisible = String(state.markerVisible);
    this.element('map-preview').dataset.visible = String(state.visible);
    this.element('map-preview').classList.toggle('display-hidden', !state.visible);
    if (!state.visible) {
      this.element('map-preview').innerHTML = state.introVisible ? '<div class="idle-prompt"><small>MapPop</small><p>タップで地図を表示する</p></div>' : '';
      this.element('attribution').hidden = true;
      this.element('zoom-preview').hidden = true;
      this.element('frame-mode').textContent = '非表示';
    }
    this.element('map-preview').closest('.lens')!.classList.toggle('idle-lens', !state.visible || state.view === 'credits');
    if (state.view === 'credits') {
      const text = document.createElement('pre');
      text.className = 'credits-preview';
      text.textContent = `Credits & Licenses\n\n${CREDIT_PAGES[state.creditsPage]}\n\n${state.creditsPage + 1}/${CREDIT_PAGES.length} · タップで戻る`;
      this.element('map-preview').replaceChildren(text);
      this.element('zoom-preview').hidden = true;
      this.element('attribution').hidden = true;
    }
    this.element('stale-note').hidden = !state.stale;
    this.element('stale-note').textContent = state.lastReceivedAt === null ? ''
      : `最後の位置受信から${Math.floor((Date.now() - state.lastReceivedAt) / 1000)}秒。静止中も位置イベントが届かない場合があります。`;
    const notices = this.element('notices');
    notices.replaceChildren(...state.notices.map(message => { const p = document.createElement('p'); p.textContent = message; return p; }));
  }

  frame(frame: Frame, mode: Mode): void {
    const preview = this.element('map-preview');
    preview.replaceChildren(frame.preview);
    preview.dataset.frameCount = String(++this.frameCount);
    preview.dataset.frameMode = mode;
    this.element('frame-mode').textContent = MODE_LABEL[mode];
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
