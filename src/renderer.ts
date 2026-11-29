import { CONFIG, TILE_PROVIDER } from './config';
import { rotatedExtent, screenOffset, visibleVectorTiles } from './geo';
import { abortError } from './async';
import { AppError } from './types';
import type { Destination, Fix, Frame, MapRenderer, MarkerImage } from './types';
import type { TileClient } from './tiles';
import { ROAD_STYLES } from './roads';
import type { RoadTile } from './roads';
import { diagnostics } from './diagnostics';

function canvas(): { element: HTMLCanvasElement; context: CanvasRenderingContext2D } {
  const element = document.createElement('canvas');
  element.width = CONFIG.width;
  element.height = CONFIG.height;
  const context = element.getContext('2d');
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


export function drawRoads(ctx: CanvasRenderingContext2D,
  tiles: { tile: { left: number; top: number; size: number }; roads: RoadTile }[], zoom: number, width: number, height: number): void {
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  // Tunnels first and bridges last across ALL tiles, independent of fetch order.
  for (const level of [-1, 0, 1]) for (const { tile, roads } of tiles) {
    const scale = tile.size / roads.extent;
    ctx.save(); ctx.beginPath();
    // Slightly overlap adjacent clip regions to avoid dark antialiasing seams.
    ctx.rect(tile.left - 0.5, tile.top - 0.5, tile.size + 1, tile.size + 1); ctx.clip();
    for (const road of roads.roads) {
      if (zoom < road.minZoom || (road.bridge ? 1 : road.tunnel ? -1 : 0) !== level) continue;
      const [minX, minY, maxX, maxY] = road.bounds;
      if (tile.left + maxX * scale < -5 || tile.left + minX * scale > width + 5
        || tile.top + maxY * scale < -5 || tile.top + minY * scale > height + 5) continue;
      const style = ROAD_STYLES[road.class];
      ctx.setLineDash(road.tunnel ? [4, 3] : []);
      ctx.beginPath();
      for (const path of road.paths) {
        ctx.moveTo(tile.left + path[0] * scale, tile.top + path[1] * scale);
        for (let index = 2; index < path.length; index += 2) ctx.lineTo(tile.left + path[index] * scale, tile.top + path[index + 1] * scale);
      }
      if (road.bridge) { ctx.strokeStyle = '#000'; ctx.lineWidth = style.width + 3; ctx.stroke(); }
      ctx.strokeStyle = style.color; ctx.lineWidth = style.width; ctx.stroke();
    }
    ctx.restore();
  }
}

export class CanvasMapRenderer implements MapRenderer {
  // One completed view, consumed on the next draw. This also permits rendering
  // a no-store response once without adding it to any tile cache.
  private prepared: { tile: { z: number; x: number; y: number }; roads: RoadTile }[] = [];
  constructor(private readonly tiles: Pick<TileClient, 'roads'> & Partial<Pick<TileClient, 'peekRoads'>>) {}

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

  private coverage(fix: Fix, zoom: number, bearing: number) {
    const extent = rotatedExtent(CONFIG.width, CONFIG.height, bearing);
    return { extent, tiles: visibleVectorTiles(fix, zoom, extent.width, extent.height, TILE_PROVIDER.maxZoom) };
  }

  async ensureData(fix: Fix, zoom: number, signal: AbortSignal, bearing = 0): Promise<void> {
    const { tiles } = this.coverage(fix, zoom, bearing);
    const abort = new AbortController(), cancel = () => abort.abort();
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) abort.abort();
    try {
      const loaded = await Promise.all(tiles.map(async tile => ({ tile, roads: await this.tiles.roads(tile, abort.signal) })));
      if (abort.signal.aborted) throw abortError();
      this.prepared = loaded;
    }
    finally { abort.abort(); signal.removeEventListener('abort', cancel); }
  }

  async renderCached(fix: Fix, zoom: number, signal: AbortSignal, bearing = 0, destination?: Destination): Promise<Frame | null> {
    if (signal.aborted) throw abortError();
    const { tiles } = this.coverage(fix, zoom, bearing);
    const loaded: { tile: typeof tiles[number]; roads: RoadTile }[] = [];
    for (const tile of tiles) {
      const roads = this.tiles.peekRoads?.(tile) ?? this.prepared.find(p => p.tile.z === tile.z && p.tile.x === tile.x && p.tile.y === tile.y)?.roads;
      if (!roads) return null; // Never send a partial/blank map as complete.
      loaded.push({ tile, roads });
    }
    this.prepared = [];
    return this.draw(fix, zoom, signal, bearing, loaded, destination);
  }

  async map(fix: Fix, zoom: number, signal: AbortSignal, bearing = 0, destination?: Destination): Promise<Frame> {
    const { tiles } = this.coverage(fix, zoom, bearing);
    const abort = new AbortController(), cancel = () => abort.abort();
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) abort.abort();
    try {
      const loaded = await Promise.all(tiles.map(async tile => ({ tile, roads: await this.tiles.roads(tile, abort.signal) })));
      return await this.draw(fix, zoom, signal, bearing, loaded, destination);
    } finally { abort.abort(); signal.removeEventListener('abort', cancel); }
  }

  private async draw(fix: Fix, zoom: number, signal: AbortSignal, bearing: number,
    loaded: { tile: { left: number; top: number; size: number }; roads: RoadTile }[], destination?: Destination): Promise<Frame> {
    if (signal.aborted) throw abortError();
    const { element, context: ctx } = canvas();
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, CONFIG.width, CONFIG.height);
    const extent = rotatedExtent(CONFIG.width, CONFIG.height, bearing);
    ctx.save();
    ctx.translate(CONFIG.width / 2, CONFIG.height / 2);
    ctx.rotate(-bearing * Math.PI / 180);
    ctx.translate(-extent.width / 2, -extent.height / 2);
    try {
      const started = performance.now();
      drawRoads(ctx, loaded, zoom, extent.width, extent.height);
      ctx.restore();
      if (signal.aborted) throw abortError();
      if (destination) destinationPin(ctx, fix, destination, zoom, bearing);
      marker(ctx, false);
      // Compass is fixed to the screen while its arrow indicates actual north.
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 36, 34);
      ctx.fillStyle = '#fff'; ctx.font = 'bold 12px sans-serif'; ctx.fillText('N', 2, 14);
      ctx.save(); ctx.translate(23, 19); ctx.rotate(-bearing * Math.PI / 180);
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.beginPath();
      ctx.moveTo(0, 10); ctx.lineTo(0, -10); ctx.moveTo(-4, -5); ctx.lineTo(0, -10); ctx.lineTo(4, -5); ctx.stroke(); ctx.restore();
      const result = await frame(element, 'map');
      diagnostics.map.drawMs = Math.round(performance.now() - started);
      diagnostics.map.sourceZoom = Math.min(zoom, TILE_PROVIDER.maxZoom);
      return result;
    } catch (error) {
      if (signal.aborted) throw abortError();
      if (error instanceof AppError) throw error;
      throw new AppError('map', `地図の描画に失敗しました（${error instanceof Error ? error.message : '不明なエラー'}）。`);
    }
  }
}
