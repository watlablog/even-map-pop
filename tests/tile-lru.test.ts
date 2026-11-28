import { expect, it } from 'vitest';
import { TileLru } from '../src/tile-lru';
it('evicts by combined byte and entry bounds while preserving recent hits', () => {
  const cache = new TileLru<number>(3, 10, size => size);
  cache.set('a', 4); cache.set('b', 4); cache.get('a'); cache.set('c', 4);
  expect(cache.get('b')).toBeUndefined(); expect(cache.get('a')).toBe(4); expect(cache.bytes).toBe(8);
  cache.set('a', 2); expect(cache.bytes).toBe(6);
  cache.set('too-large', 11); expect(cache.get('too-large')).toBeUndefined(); expect(cache.bytes).toBe(6);
  cache.set('d', 1); cache.set('e', 1); expect(cache.size).toBe(3); expect(cache.get('c')).toBeUndefined();
  cache.delete('a'); expect(cache.bytes).toBe(2);
});
