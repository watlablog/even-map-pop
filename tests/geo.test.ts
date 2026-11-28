import { describe, expect, it } from 'vitest';
import { bearingDegrees, distanceLabel, distanceMeters, overviewZoom, screenOffset, reliableMovement, resolveZoom, rotatedExtent, shouldUpdate, validFix, visibleTiles, worldPixel } from '../src/geo';
import { MOCK_ORIGIN, RANGE_DIAMETER_METERS, WIDEST_DIAMETER_METERS, ZOOM_LEVELS, zoomChoices, zoomLabel } from '../src/config';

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

describe('travel bearing and widest extent', () => {
  it('computes cardinal bearings and wraps across the date line', () => {
    const origin = { latitude: 0, longitude: 0 };
    expect(bearingDegrees(origin, { latitude: 1, longitude: 0 })).toBeCloseTo(0);
    expect(bearingDegrees(origin, { latitude: 0, longitude: 1 })).toBeCloseTo(90);
    expect(bearingDegrees(origin, { latitude: -1, longitude: 0 })).toBeCloseTo(180);
    expect(bearingDegrees(origin, { latitude: 0, longitude: -1 })).toBeCloseTo(270);
    expect(bearingDegrees({ latitude: 0, longitude: 179.999 }, { latitude: 0, longitude: -179.999 })).toBeCloseTo(90);
  });

  it('requires both the minimum movement and the sum of position uncertainties', () => {
    const origin = { ...MOCK_ORIGIN, accuracy: 5 };
    const moved = (meters: number, accuracy?: number) => ({ ...origin, latitude: origin.latitude + meters / 111195, accuracy });
    expect(reliableMovement(origin, moved(9, 1))).toBe(false);
    expect(reliableMovement(origin, moved(11, 5))).toBe(true);
    expect(reliableMovement(origin, moved(20, 30))).toBe(false);
    expect(reliableMovement({ ...origin, accuracy: undefined }, moved(19))).toBe(false);
    expect(reliableMovement({ ...origin, accuracy: NaN }, moved(21, -1))).toBe(true);
  });

  it('fits the 100 km circle including margin at Japanese latitudes using the closest integer zoom', () => {
    for (const latitude of [26, 35.68, 43, 45.5]) {
      const zoom = resolveZoom('widest', { latitude, longitude: 140 });
      const metersAtZero = 2 * Math.PI * 6378137 * Math.cos((latitude + 50000 / 111195) * Math.PI / 180) / 256;
      const pixels = WIDEST_DIAMETER_METERS / (metersAtZero / 2 ** zoom);
      expect(pixels * 1.1).toBeLessThanOrEqual(144);
      expect(pixels * 2 * 1.1).toBeGreaterThan(144);
    }
    expect(resolveZoom(19, MOCK_ORIGIN)).toBe(19);
    expect(resolveZoom('widest', MOCK_ORIGIN)).toBe(7);
  });

  it('covers all rotated corners while preserving tile wrapping', () => {
    for (const bearing of [0, 45, 90, 135, 270, 359]) {
      const extent = rotatedExtent(288, 144, bearing);
      const radians = bearing * Math.PI / 180;
      for (const x of [-144, 144]) for (const y of [-72, 72]) {
        expect(Math.abs(x * Math.cos(radians) - y * Math.sin(radians))).toBeLessThanOrEqual(extent.width / 2 + 1e-8);
        expect(Math.abs(x * Math.sin(radians) + y * Math.cos(radians))).toBeLessThanOrEqual(extent.height / 2 + 1e-8);
      }
      const tiles = visibleTiles({ latitude: 35, longitude: 180 }, 17, extent.width, extent.height);
      expect(tiles.every(tile => tile.x >= 0 && tile.x < 2 ** 17)).toBe(true);
    }
  });

  it('has nine scale options and shows a five-row window containing the selected option', () => {
    expect(ZOOM_LEVELS).toEqual([19, 18, 17, 16, 15, '1km', '5km', '10km', 'widest']);
    expect(zoomChoices('widest').split('\n')).toHaveLength(5);
    expect(zoomChoices('widest')).toContain('> Widest');
    expect(zoomChoices(19)).toContain('> 4x');
    expect(zoomChoices(17)).not.toMatch(/Area|Region/);
    for (const range of ['1km', '5km', '10km'] as const) {
      expect(zoomLabel(range)).toBe(range);
      expect(zoomChoices(range).split('\n')).toHaveLength(5);
      expect(zoomChoices(range)).toContain(`> ${range}`);
    }
  });
});


it.each(['1km', '5km', '10km'] as const)('fits the %s circle with margin, accounting for latitude', range => {
  const diameter = RANGE_DIAMETER_METERS[range];
  for (const latitude of [-45.5, 26, 35.68, 43, 45.5]) {
    const zoom = resolveZoom(range, { latitude, longitude: 140 });
    const metersPerPixelAtZero = 2 * Math.PI * 6378137 * Math.cos((Math.abs(latitude) + diameter / 2 / 111195) * Math.PI / 180) / 256;
    const pixels = diameter / (metersPerPixelAtZero / 2 ** zoom);
    expect(pixels * 1.1).toBeLessThanOrEqual(144);
    expect(pixels * 2 * 1.1).toBeGreaterThan(144);
  }
  const zooms = ['1km', '5km', '10km', 'widest'].map(range => resolveZoom(range as '1km' | '5km' | '10km' | 'widest', MOCK_ORIGIN));
  expect(zooms).toEqual([14, 11, 10, 7]);
});


it('fits near and distant destinations with padding in either orientation and across the date line', () => {
  for (const origin of [MOCK_ORIGIN, { latitude: 35, longitude: 179.99 }]) {
    for (const target of [{ latitude: 43.06, longitude: 141.35 }, { ...MOCK_ORIGIN, longitude: 139.768 }, { latitude: 35, longitude: -179.99 }]) {
      for (const bearing of [0, 45, 90, 270]) {
        const zoom = overviewZoom(origin, target, bearing), offset = screenOffset(origin, target, zoom, bearing);
        expect(Math.abs(offset.x)).toBeLessThanOrEqual(124.001);
        expect(Math.abs(offset.y)).toBeLessThanOrEqual(52.001);
      }
    }
  }
  expect(overviewZoom(MOCK_ORIGIN, MOCK_ORIGIN, 0)).toBe(19);
  expect(distanceLabel(4)).toBe('直線 10m未満'); expect(distanceLabel(424)).toBe('直線 約420m');
  expect(distanceLabel(1234)).toBe('直線 約1.2km');
});

it('overzooms vector geometry without requesting beyond z14 or changing the displayed scale', async () => {
  const { visibleVectorTiles } = await import('../src/geo');
  for (const zoom of [7, 10, 11, 14, 15, 16, 17, 18, 19]) {
    for (const bearing of [0, 45, 90]) {
      const extent = rotatedExtent(288, 144, bearing);
      for (const origin of [MOCK_ORIGIN, { latitude: 35, longitude: 180 }, { latitude: 85, longitude: -180 }]) {
        const tiles = visibleVectorTiles(origin, zoom, extent.width, extent.height);
        expect(tiles.every(tile => tile.z === Math.min(zoom, 14))).toBe(true);
        expect(tiles.every(tile => tile.size === 256 * 2 ** Math.max(0, zoom - 14))).toBe(true);
        const keys = tiles.map(tile => `${tile.z}/${tile.x}/${tile.y}`); expect(new Set(keys).size).toBe(keys.length);
        expect(tiles.every(tile => tile.left < extent.width && tile.left + tile.size > 0)).toBe(true);
        expect(tiles.every(tile => tile.top < extent.height && tile.top + tile.size > 0)).toBe(true);
        expect(tiles.some(tile => tile.left <= extent.width / 2 && tile.left + tile.size >= extent.width / 2)).toBe(true);
      }
    }
  }
});
