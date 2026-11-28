import { CONFIG, RANGE_DIAMETER_METERS } from './config';
import type { Fix, Zoom } from './types';

const TILE_SIZE = 256;
const MAX_LATITUDE = 85.05112878;

export function validFix(fix: Fix): boolean {
  return Number.isFinite(fix.latitude) && Number.isFinite(fix.longitude)
    && Math.abs(fix.latitude) <= 90 && Math.abs(fix.longitude) <= 180;
}

export function worldPixel(fix: Fix, zoom: number): { x: number; y: number } {
  const latitude = Math.max(-MAX_LATITUDE, Math.min(MAX_LATITUDE, fix.latitude));
  const sin = Math.sin(latitude * Math.PI / 180);
  const size = TILE_SIZE * 2 ** zoom;
  return {
    x: (fix.longitude + 180) / 360 * size,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * size,
  };
}

export interface VisibleTile { z: number; x: number; y: number; left: number; top: number }

// Placement remains in display pixels; requests stop at the source's max zoom.
export function visibleVectorTiles(fix: Fix, zoom: number, width: number, height: number, maxZoom = 14): (VisibleTile & { size: number })[] {
  const sourceZoom = Math.min(zoom, maxZoom), scale = 2 ** (zoom - sourceZoom);
  return visibleTiles(fix, sourceZoom, width / scale, height / scale)
    .map(tile => ({ ...tile, left: tile.left * scale, top: tile.top * scale, size: TILE_SIZE * scale }));
}

export function visibleTiles(fix: Fix, zoom: number, width: number, height: number): VisibleTile[] {
  const center = worldPixel(fix, zoom);
  const left = center.x - width / 2;
  const top = center.y - height / 2;
  const count = 2 ** zoom;
  const tiles: VisibleTile[] = [];
  for (let ty = Math.floor(top / TILE_SIZE); ty < Math.ceil((top + height) / TILE_SIZE); ty++) {
    if (ty < 0 || ty >= count) continue;
    for (let tx = Math.floor(left / TILE_SIZE); tx < Math.ceil((left + width) / TILE_SIZE); tx++) {
      tiles.push({ z: zoom, x: ((tx % count) + count) % count, y: ty,
        left: tx * TILE_SIZE - left, top: ty * TILE_SIZE - top });
    }
  }
  return tiles;
}

export function distanceMeters(a: Fix, b: Fix): number {
  const rad = Math.PI / 180;
  const dlat = (b.latitude - a.latitude) * rad;
  const dlon = (b.longitude - a.longitude) * rad;
  const h = Math.sin(dlat / 2) ** 2
    + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dlon / 2) ** 2;
  return 6_371_000 * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function shouldUpdate(fix: Fix, displayed: Fix | null, elapsedMs: number,
  movementMeters: number, intervalMs: number): boolean {
  return !displayed || (elapsedMs >= intervalMs && distanceMeters(displayed, fix) >= movementMeters);
}

export function bearingDegrees(a: Fix, b: Fix): number {
  const rad = Math.PI / 180;
  const delta = (b.longitude - a.longitude) * rad;
  const y = Math.sin(delta) * Math.cos(b.latitude * rad);
  const x = Math.cos(a.latitude * rad) * Math.sin(b.latitude * rad)
    - Math.sin(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.cos(delta);
  return (Math.atan2(y, x) / rad + 360) % 360;
}

export function reliableMovement(a: Fix, b: Fix): boolean {
  const accuracy = (fix: Fix) => fix.accuracy !== undefined && Number.isFinite(fix.accuracy) && fix.accuracy >= 0 ? fix.accuracy : 10;
  return distanceMeters(a, b) >= Math.max(CONFIG.movementMeters, accuracy(a) + accuracy(b));
}

export function resolveZoom(zoom: Zoom, fix: Fix): number {
  if (typeof zoom === 'number') return zoom;
  if (zoom === 'overview') throw new Error('全体表示のズームは目的地から計算してください。');
  const diameter = RANGE_DIAMETER_METERS[zoom];
  // Use the poleward edge for a conservative Mercator scale over the circle.
  const latitude = Math.min(MAX_LATITUDE, Math.abs(fix.latitude) + diameter / 2 / 111_195);
  const metersPerPixelAtZero = 2 * Math.PI * 6_378_137 * Math.cos(latitude * Math.PI / 180) / TILE_SIZE;
  const availablePixels = Math.min(CONFIG.width, CONFIG.height) / 1.1;
  return Math.max(0, Math.min(19, Math.floor(Math.log2(metersPerPixelAtZero * availablePixels / diameter))));
}

export function screenOffset(origin: Fix, target: Fix, zoom: number, bearing: number): { x: number; y: number } {
  const a = worldPixel(origin, zoom), b = worldPixel(target, zoom);
  const world = 256 * 2 ** zoom;
  const dx = ((b.x - a.x + world / 2) % world + world) % world - world / 2;
  const dy = b.y - a.y;
  const angle = bearing * Math.PI / 180;
  return { x: dx * Math.cos(angle) + dy * Math.sin(angle), y: -dx * Math.sin(angle) + dy * Math.cos(angle) };
}

export function overviewZoom(origin: Fix, target: Fix, bearing: number): number {
  const offset = screenOffset(origin, target, 0, bearing);
  const ratio = Math.max(Math.abs(offset.x) / (CONFIG.width / 2 - 20), Math.abs(offset.y) / (CONFIG.height / 2 - 20));
  return ratio === 0 ? 19 : Math.max(0, Math.min(19, Math.floor(-Math.log2(ratio))));
}

export function distanceLabel(meters: number): string {
  return meters < 10 ? '直線 10m未満' : meters < 1000 ? `直線 約${Math.round(meters / 10) * 10}m`
    : `直線 約${meters < 100_000 ? (meters / 1000).toFixed(1) : Math.round(meters / 1000)}km`;
}

export function rotatedExtent(width: number, height: number, bearing: number): { width: number; height: number } {
  const radians = bearing * Math.PI / 180;
  const cos = Math.abs(Math.cos(radians));
  const sin = Math.abs(Math.sin(radians));
  return { width: Math.ceil(width * cos + height * sin), height: Math.ceil(width * sin + height * cos) };
}
