import type { Fix } from './types';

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

export function visibleTiles(fix: Fix, zoom: number, width: number, height: number): VisibleTile[] {
  const center = worldPixel(fix, zoom);
  const left = center.x - width / 2;
  const top = center.y - height / 2;
  const count = 2 ** zoom;
  const tiles: VisibleTile[] = [];
  for (let ty = Math.floor(top / TILE_SIZE); ty <= Math.floor((top + height - 1) / TILE_SIZE); ty++) {
    if (ty < 0 || ty >= count) continue;
    for (let tx = Math.floor(left / TILE_SIZE); tx <= Math.floor((left + width - 1) / TILE_SIZE); tx++) {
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
