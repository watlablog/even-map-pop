import { expect, it } from 'vitest';
import { TravelDirection, angleDelta } from '../src/motion';
import type { Fix } from '../src/types';
const origin = { latitude: 35.5, longitude: 139.7, accuracy: 3 };
const fix = (east: number, north = 0): Fix => ({ ...origin, longitude: origin.longitude + east / (111195 * Math.cos(origin.latitude * Math.PI / 180)), latitude: origin.latitude + north / 111195 });

it('confirms moving SDK course on the second consistent sample without waiting ten meters', () => {
  const direction = new TravelDirection();
  expect(direction.update({ ...fix(0), heading: 90, speed: 1 }, 1000)).toBeNull();
  expect(direction.update({ ...fix(1), heading: 90, speed: 1 }, 2000)).toBeCloseTo(90);
  expect(direction.source).toBe('sdk');
});
it('smooths across north rather than rotating the long way around', () => {
  const direction = new TravelDirection();
  direction.update({ ...fix(0), heading: 359, speed: 1 }, 1000);
  direction.update({ ...fix(1), heading: 359, speed: 1 }, 2000);
  const bearing = direction.update({ ...fix(2), heading: 1, speed: 1 }, 3000)!;
  expect(Math.abs(angleDelta(bearing, 0))).toBeLessThan(1);
});
it('uses at least three timed positions above GPS error, then takes a short window after a turn', () => {
  const direction = new TravelDirection();
  expect(direction.update(fix(0), 1000)).toBeNull();
  expect(direction.update(fix(3.1), 2000)).toBeNull();
  expect(direction.update(fix(6.2), 3000)).toBeCloseTo(90);
  direction.update(fix(6.2, 3.1), 4000);
  const turn = direction.update(fix(6.2, 6.2), 5000)!;
  expect(Math.abs(angleDelta(turn, 0))).toBeLessThan(20);
  expect(Math.abs(angleDelta(direction.update(fix(6.2, 9.3), 6000)!, 0))).toBeLessThan(5);
  expect(direction.source).toBe('positions');
});
it('does not infer a direction from jitter, imprecise fixes, old fixes or duplicate timestamps', () => {
  const direction = new TravelDirection();
  for (let i = 0; i < 8; i++) direction.update(fix(i % 2), i * 1000);
  expect(direction.bearing).toBeNull();
  direction.update({ ...fix(100), accuracy: 80 }, 9000);
  direction.update({ ...fix(100), timestamp: 1000 }, 10000);
  direction.update({ ...fix(100), timestamp: 7000 }, 10000);
  expect(direction.bearing).toBeNull();
});
it('holds direction when the SDK reports a stop and resets explicitly', () => {
  const direction = new TravelDirection();
  direction.update({ ...fix(0), heading: 90, speed: 1 }, 1000);
  direction.update({ ...fix(1), heading: 90, speed: 1 }, 2000);
  direction.update({ ...fix(1), heading: 180, speed: 0 }, 3000);
  expect(direction.bearing).toBeCloseTo(90);
  direction.reset(); expect(direction.bearing).toBeNull(); expect(direction.source).toBe('waiting');
});
