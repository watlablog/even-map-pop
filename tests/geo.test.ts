import { describe, expect, it } from 'vitest';
import { distanceMeters, shouldUpdate, validFix, visibleTiles, worldPixel } from '../src/geo';
import { MOCK_ORIGIN } from '../src/config';

describe('map projection and update thresholds', () => {
  it('projects the equator to the world center', () => {
    expect(worldPixel({ latitude: 0, longitude: 0 }, 1)).toEqual({ x: 256, y: 256 });
  });
  it('keeps polar coordinates finite and only returns valid tile rows', () => {
    expect(Number.isFinite(worldPixel({ latitude: 90, longitude: 0 }, 17).y)).toBe(true);
    for (const latitude of [-90, 90]) {
      const tiles = visibleTiles({ latitude, longitude: 0 }, 17, 288, 144);
      expect(tiles.length).toBeGreaterThan(0);
      expect(tiles.every(tile => tile.y >= 0 && tile.y < 2 ** 17)).toBe(true);
    }
  });
  it('wraps tiles at the date line without changing their screen placement', () => {
    const tiles = visibleTiles({ latitude: 0, longitude: 180 }, 17, 288, 144);
    expect(tiles.some(tile => tile.x === 0)).toBe(true);
    expect(tiles.some(tile => tile.x === 2 ** 17 - 1)).toBe(true);
    expect(tiles.every(tile => tile.left < 288 && tile.left > -256)).toBe(true);
  });
  it('fetches only intersecting tiles (at most six for this viewport)', () => {
    const tiles = visibleTiles(MOCK_ORIGIN, 17, 288, 144);
    expect(tiles.length).toBeGreaterThanOrEqual(2);
    expect(tiles.length).toBeLessThanOrEqual(6);
    expect(new Set(tiles.map(tile => `${tile.x}/${tile.y}`)).size).toBe(tiles.length);
  });
  it('measures meters and requires both time and distance after the first fix', () => {
    const moved = { ...MOCK_ORIGIN, latitude: MOCK_ORIGIN.latitude + 0.0001 };
    expect(distanceMeters(MOCK_ORIGIN, moved)).toBeCloseTo(11.1195, 3);
    expect(shouldUpdate(MOCK_ORIGIN, null, 0, 10, 5000)).toBe(true);
    expect(shouldUpdate(moved, MOCK_ORIGIN, 4999, 10, 5000)).toBe(false);
    expect(shouldUpdate(MOCK_ORIGIN, MOCK_ORIGIN, 5000, 10, 5000)).toBe(false);
    expect(shouldUpdate(moved, MOCK_ORIGIN, 5000, 10, 5000)).toBe(true);
  });
  it('rejects out-of-range or non-finite location data', () => {
    expect(validFix({ latitude: NaN, longitude: 0 })).toBe(false);
    expect(validFix({ latitude: 91, longitude: 0 })).toBe(false);
    expect(validFix({ latitude: 0, longitude: 181 })).toBe(false);
  });
});
