export interface TileProviderConfig {
  id: string;
  urlTemplate: string;
  attribution: string;
  copyrightUrl: string;
  fallbackTtlMs: number;
}

// Changing providers also requires updating app.json's network whitelist and repacking.
export const TILE_PROVIDER: TileProviderConfig = {
  id: 'osm-standard',
  urlTemplate: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  attribution: '© OpenStreetMap contributors',
  copyrightUrl: 'https://www.openstreetmap.org/copyright',
  fallbackTtlMs: 7 * 24 * 60 * 60 * 1000,
};

export const CONFIG = {
  width: 288,
  height: 144,
  zoom: 17,
  movementMeters: 10,
  updateIntervalMs: 5_000,
  markerSize: 24,
  markerIntervalMs: 1_000,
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
export const ZOOM_LEVELS: readonly number[] = [19, 18, 17, 16, 15];
export function zoomLabel(zoom: number): string { return `${2 ** (zoom - CONFIG.zoom)}x`; }

export const MOCK_ORIGIN = { latitude: 35.681236, longitude: 139.767125 };
