import { expect, it } from 'vitest';
import { mapBrightness } from '../src/renderer';

it('keeps OSM road surfaces brighter than land and buildings on a dark display', () => {
  const land = mapBrightness(242, 239, 233);
  const building = mapBrightness(217, 208, 201);
  const road = mapBrightness(255, 255, 255);
  const majorRoad = mapBrightness(249, 178, 156);
  expect(land).toBe(0);
  expect(building).toBe(0);
  expect(road).toBeGreaterThan(land);
  expect(majorRoad).toBeGreaterThan(land);
  expect(mapBrightness(40, 40, 40)).toBeLessThan(road);
  for (const value of [land, building, road, majorRoad]) expect(value % 17).toBe(0);
});
