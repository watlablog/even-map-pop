import { expect, it } from 'vitest';
import { normalizeFix, freshFix } from '../src/location';
const now = Date.parse('2026-11-28T01:00:00Z');
it('normalizes seconds to milliseconds and does not let invalid times poison ordering', () => {
  const fix = { latitude: 35, longitude: 139 };
  expect(normalizeFix({ ...fix, timestamp: now / 1000 }, now).timestamp).toBe(now);
  for (const timestamp of [NaN, -1, now + 60000]) expect(normalizeFix({ ...fix, timestamp }, now).timestamp).toBeUndefined();
  expect(normalizeFix({ ...fix, accuracy: -1 }, now).accuracy).toBeUndefined();
  expect(normalizeFix({ ...fix, accuracy: Infinity }, now).accuracy).toBeUndefined();
  expect(() => normalizeFix({ ...fix, latitude: NaN }, now)).toThrow('無効');
});
it('uses measured age as well as receipt age, while allowing a timestamp-less new response', () => {
  const fix = { latitude: 35, longitude: 139 };
  expect(freshFix({ ...fix, timestamp: now - 20000 }, now, now)).toBe(false);
  expect(freshFix(fix, now - 20000, now)).toBe(false);
  expect(freshFix(fix, now, now)).toBe(true);
});
