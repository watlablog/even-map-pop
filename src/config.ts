import type { DistanceZoom, Orientation, Zoom } from './types';

export interface TileProviderConfig {
  id: string;
  urlTemplate: string;
  attribution: string;
  copyrightUrl: string;
  fallbackTtlMs: number;
  maxZoom: number;
}

// Changing providers also requires updating app.json's network whitelist and repacking.
export const TILE_PROVIDER: TileProviderConfig = {
  id: 'osm-shortbread-v1',
  urlTemplate: 'https://vector.openstreetmap.org/shortbread_v1/{z}/{x}/{y}.mvt',
  attribution: '© OpenStreetMap',
  copyrightUrl: 'https://www.openstreetmap.org/copyright',
  fallbackTtlMs: 7 * 24 * 60 * 60 * 1000,
  maxZoom: 14,
};

export const CONFIG = {
  width: 288,
  height: 144,
  zoom: 17,
  movementMeters: 2,
  movementPixels: 3,
  directionChangeDegrees: 10,
  updateIntervalMs: 1_000,
  heartbeatIntervalMs: 5_000,
  markerSize: 24,
  markerIntervalMs: 1_000,
  introDurationMs: 6_000,
  retryIntervalMs: 5_000,
  scrollWindowMs: 1_500,
  zoomMenuTimeoutMs: 10_000,
  staleAfterMs: 30_000,
  locationTimeoutMs: 10_000,
  bridgeTimeoutMs: 8_000,
  imageTimeoutMs: 15_000,
  tileTimeoutMs: 10_000,
} as const;

// Highest magnification first, matching upward scrolling on the glasses.
export const ZOOM_LEVELS: readonly Zoom[] = [19, 18, 17, 16, 15, '1km', '5km', '10km', 'widest'];
export const WIDEST_DIAMETER_METERS = 100_000;
export const RANGE_DIAMETER_METERS: Readonly<Record<DistanceZoom, number>> = {
  '1km': 1_000, '5km': 5_000, '10km': 10_000, widest: WIDEST_DIAMETER_METERS,
};
export function zoomLabel(zoom: Zoom): string {
  return zoom === 'overview' ? '全体' : typeof zoom === 'number' ? `${2 ** (zoom - CONFIG.zoom)}x` : zoom === 'widest' ? 'Widest' : zoom;
}
export function zoomLevels(hasDestination: boolean): readonly Zoom[] {
  return hasDestination ? ['overview', ...ZOOM_LEVELS] : ZOOM_LEVELS;
}
export function zoomChoices(zoom: Zoom, hasDestination = false): string {
  const levels = zoomLevels(hasDestination);
  const start = Math.max(0, Math.min(levels.length - 5, levels.indexOf(zoom) - 2));
  return levels.slice(start, start + 5).map(level => `${level === zoom ? '>' : ' '} ${zoomLabel(level)}`).join('\n');
}
export function orientationLabel(orientation: Orientation): string {
  return orientation === 'north' ? 'N↑' : '進行方向↑';
}

export const MOCK_ORIGIN = { latitude: 35.681236, longitude: 139.767125 };
