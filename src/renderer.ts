import { CONFIG } from './config';
import { rotatedExtent, screenOffset, visibleTiles } from './geo';
import { abortError } from './async';
import { AppError } from './types';
import type { Destination, Fix, Frame, MapRenderer, MarkerImage } from './types';
import type { TileClient } from './tiles';

// OSM Standard has white road surfaces on off-white land. Inverting luminance
// alone would turn those roads black and emphasize buildings instead. Keep
// road surfaces bright, dark label/rail ink secondary, and suppress land fills.
export function mapBrightness(red: number, green: number, blue: number): number {
  const low = Math.min(red, green, blue);
  const high = Math.max(red, green, blue);
  const luminance = red * 0.2126 + green * 0.7152 + blue * 0.0722;
  let value = 0;
  if (low >= 248 && high - low < 8) value = 204;
  else if (red > 235 && green > 130 && green < 238 && blue < 220 && red - blue > 40) value = 221;
  else if (luminance < 90) value = 102;
  else if (luminance < 145 && high - low < 35) value = 68;
  return value;
}

function canvas(): { element: HTMLCanvasElement; context: CanvasRenderingContext2D } {
  const element = document.createElement('canvas');
  element.width = CONFIG.width;
  element.height = CONFIG.height;
  const context = element.getContext('2d', { willReadFrequently: true });
  if (!context) throw new AppError('map', '画像を描画するCanvasを利用できません。');
  return { element, context };
}

function marker(ctx: CanvasRenderingContext2D, visible = true): void {
  const x = CONFIG.width / 2;
  const y = CONFIG.height / 2;
  ctx.fillStyle = '#000';
  ctx.beginPath(); ctx.arc(x, y, 9, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.arc(x, y, 6, 0, Math.PI * 2); ctx.stroke();
  if (visible) {
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(x, y, 3, 0, Math.PI * 2); ctx.fill();
  }
}

function destinationPin(ctx: CanvasRenderingContext2D, origin: Fix, destination: Destination, zoom: number, bearing: number): void {
  const offset = screenOffset(origin, destination, zoom, bearing);
  let x = CONFIG.width / 2 + offset.x, y = CONFIG.height / 2 + offset.y;
  const outside = x < 10 || x > CONFIG.width - 10 || y < 10 || y > CONFIG.height - 10;
  ctx.save();
  ctx.strokeStyle = '#000'; ctx.lineWidth = 6;
  if (outside) {
    const ratio = Math.max(Math.abs(offset.x) / (CONFIG.width / 2 - 12), Math.abs(offset.y) / (CONFIG.height / 2 - 12));
    x = CONFIG.width / 2 + offset.x / ratio; y = CONFIG.height / 2 + offset.y / ratio;
    if (x < 40 && y < 38) y = 40;
    ctx.translate(x, y); ctx.rotate(Math.atan2(offset.y, offset.x));
    ctx.beginPath(); ctx.moveTo(-8, -5); ctx.lineTo(3, 0); ctx.lineTo(-8, 5);
    ctx.stroke(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
  } else {
    if (Math.hypot(offset.x, offset.y) < 22) {
      const realX = x, realY = y;
      x = CONFIG.width / 2 + 25; y = CONFIG.height / 2 - 20;
      ctx.beginPath(); ctx.moveTo(realX, realY); ctx.lineTo(x, y); ctx.stroke();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1; ctx.stroke();
    }
    if (x < 40 && y < 38) { x = 44; y = 40; }
    ctx.translate(x, y); ctx.beginPath();
    ctx.moveTo(0, 7); ctx.lineTo(-6, -2); ctx.lineTo(0, -8); ctx.lineTo(6, -2); ctx.closePath();
    ctx.strokeStyle = '#000'; ctx.lineWidth = 5; ctx.stroke(); ctx.fillStyle = '#000'; ctx.fill();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
  }
  ctx.restore();
}

async function encode(element: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((resolve, reject) => element.toBlob(
    value => value ? resolve(value) : reject(new AppError('image', 'PNG画像を生成できません。')), 'image/png'));
  return new Uint8Array(await blob.arrayBuffer());
}

function markerPatch(element: HTMLCanvasElement): HTMLCanvasElement {
  const patch = document.createElement('canvas');
  patch.width = patch.height = CONFIG.markerSize;
  const ctx = patch.getContext('2d');
  if (!ctx) throw new AppError('image', '現在地マーカーを生成できません。');
  ctx.drawImage(element, (CONFIG.width - CONFIG.markerSize) / 2, (CONFIG.height - CONFIG.markerSize) / 2,
    CONFIG.markerSize, CONFIG.markerSize, 0, 0, CONFIG.markerSize, CONFIG.markerSize);
  return patch;
}

async function frame(element: HTMLCanvasElement, kind: Frame['kind']): Promise<Frame> {
  const off = markerPatch(element);
  const on = markerPatch(element);
  if (kind === 'map') {
    const ctx = on.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(CONFIG.markerSize / 2, CONFIG.markerSize / 2, 3, 0, Math.PI * 2); ctx.fill();
  }
  const [bytes, onBytes, offBytes] = await Promise.all([encode(element), encode(on), encode(off)]);
  // The base holds a steady ring. Only the 24px overlay contains the blinking dot.
  const preview = canvas();
  preview.context.drawImage(element, 0, 0);
  preview.context.drawImage(on, (CONFIG.width - CONFIG.markerSize) / 2, (CONFIG.height - CONFIG.markerSize) / 2);
  const onImage: MarkerImage = { bytes: onBytes, preview: on };
  const offImage: MarkerImage = { bytes: offBytes, preview: off };
  return { bytes, preview: preview.element, kind, marker: { on: onImage, off: offImage } };
}


export class CanvasMapRenderer implements MapRenderer {
  constructor(private readonly tiles: TileClient) {}

  async testImage(): Promise<Frame> {
    const { element, context: ctx } = canvas();
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, CONFIG.width, CONFIG.height);
    ctx.strokeStyle = '#aaa'; ctx.lineWidth = 4;
    ctx.beginPath(); ctx.moveTo(0, 95); ctx.lineTo(88, 95); ctx.lineTo(205, 25); ctx.lineTo(288, 25); ctx.stroke();
    ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(55, 0); ctx.lineTo(55, 144); ctx.moveTo(220, 0); ctx.lineTo(220, 144); ctx.stroke();
    ctx.lineWidth = 2; ctx.strokeStyle = '#666';
    ctx.beginPath(); ctx.moveTo(0, 40); ctx.lineTo(288, 115); ctx.stroke();
    marker(ctx);
    ctx.fillStyle = '#fff'; ctx.font = 'bold 12px sans-serif'; ctx.fillText('N ↑', 8, 16);
    ctx.font = '10px sans-serif'; ctx.fillText('TEST IMAGE', 213, 136);
    return frame(element, 'test');
  }

  async map(fix: Fix, zoom: number, signal: AbortSignal, bearing = 0, destination?: Destination): Promise<Frame> {
    const { element, context: ctx } = canvas();
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, CONFIG.width, CONFIG.height);
    const extent = rotatedExtent(CONFIG.width, CONFIG.height, bearing);
    const tiles = visibleTiles(fix, zoom, extent.width, extent.height);
    ctx.save();
    ctx.translate(CONFIG.width / 2, CONFIG.height / 2);
    ctx.rotate(-bearing * Math.PI / 180);
    ctx.translate(-extent.width / 2, -extent.height / 2);
    const localAbort = new AbortController();
    const abort = () => localAbort.abort();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) localAbort.abort();
    try {
      await Promise.all(tiles.map(async tile => {
        const image = await this.tiles.image(tile, localAbort.signal);
        if (localAbort.signal.aborted) throw abortError();
        ctx.drawImage(image, tile.left, tile.top, 256, 256);
      }));
      ctx.restore();
      if (signal.aborted) throw abortError();
      const pixels = ctx.getImageData(0, 0, CONFIG.width, CONFIG.height);
      for (let i = 0; i < pixels.data.length; i += 4) {
        const value = mapBrightness(pixels.data[i], pixels.data[i + 1], pixels.data[i + 2]);
        pixels.data[i] = value; pixels.data[i + 1] = value; pixels.data[i + 2] = value;
        pixels.data[i + 3] = 255;
      }
      ctx.putImageData(pixels, 0, 0);
      if (destination) destinationPin(ctx, fix, destination, zoom, bearing);
      marker(ctx, false);
      // Compass is fixed to the screen while its arrow indicates actual north.
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 36, 34);
      ctx.fillStyle = '#fff'; ctx.font = 'bold 12px sans-serif'; ctx.fillText('N', 2, 14);
      ctx.save(); ctx.translate(23, 19); ctx.rotate(-bearing * Math.PI / 180);
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.beginPath();
      ctx.moveTo(0, 10); ctx.lineTo(0, -10); ctx.moveTo(-4, -5); ctx.lineTo(0, -10); ctx.lineTo(4, -5); ctx.stroke(); ctx.restore();
      return await frame(element, 'map');
    } catch (error) {
      localAbort.abort();
      if (signal.aborted) throw abortError();
      if (error instanceof AppError) throw error;
      throw new AppError('map', `地図の描画に失敗しました（${error instanceof Error ? error.message : '不明なエラー'}）。`);
    } finally { signal.removeEventListener('abort', abort); }
  }
}
