import { expect, it } from 'vitest';
import { decodeRoadTile } from '../src/roads';
import { makeTile } from '../scripts/lib/mvt-fixture.mjs';

it('decodes only road lines and never retains names, labels, buildings, rails or airways', () => {
  const bytes = makeTile([{ name: 'streets', features: [
    { properties: { kind: 'residential', name: 'PRIVATE LABEL' }, paths: [[[0, 0], [4096, 4096]]] },
    ...['rail', 'runway', 'construction', '__proto__', 'mystery'].map(kind => ({ properties: { kind }, paths: [[[0, 0], [100, 100]]] })),
    { properties: { kind: 'residential', rail: true }, paths: [[[0, 0], [100, 100]]] },
    { type: 3, properties: { kind: 'pedestrian' }, paths: [[[0, 0], [100, 100]]] },
  ] }, { name: 'street_labels', features: [{ properties: { name: 'LABEL' }, paths: [[[0, 0], [4096, 4096]]] }] },
  { name: 'buildings', features: [{ type: 3, paths: [[[0, 0], [4096, 4096]]] }] }]);
  const tile = decodeRoadTile(bytes.buffer);
  expect(tile.roads).toHaveLength(1); expect(tile.roads[0].paths[0]).toBeInstanceOf(Float32Array);
  expect(JSON.stringify(tile)).not.toMatch(/PRIVATE|LABEL|name/);
  expect(tile.roads[0].bounds).toEqual([0, 0, 4096, 4096]);
  expect(tile.byteLength).toBeGreaterThan(tile.roads[0].paths[0].byteLength);
});
it('preserves multiple paths, non-default extents and bridge/tunnel flags', () => {
  const tile = decodeRoadTile(makeTile([{ name: 'streets', extent: 8192, features: [
    { properties: { kind: 'primary', bridge: true }, paths: [[[-10, 0], [8200, 0]], [[0, 10], [1, 10]]] },
    { properties: { kind: 'footway', tunnel: true }, paths: [[[0, 10], [8200, 20]]] },
  ] }]).buffer);
  expect(tile.extent).toBe(8192); expect(tile.roads[0]).toMatchObject({ class: 'major', minZoom: 8, bridge: true });
  expect(tile.roads[0].paths).toHaveLength(2);
  expect(tile.roads[1]).toMatchObject({ class: 'path', minZoom: 15, tunnel: true });
});
it('accepts legitimately empty tiles, rejects damaged protobuf and invalid extents', () => {
  expect(decodeRoadTile(makeTile([]).buffer).roads).toEqual([]);
  expect(decodeRoadTile(makeTile([{ name: 'ocean', features: [] }]).buffer).roads).toEqual([]);
  expect(() => decodeRoadTile(new TextEncoder().encode('<html>failure</html>').buffer)).toThrow();
  expect(() => decodeRoadTile(makeTile([{ name: 'streets', extent: 0 }]).buffer)).toThrow();
});
it('never parses discarded label or rail geometry, but rejects a damaged road geometry', () => {
  const invalid = { properties: { kind: 'primary' }, geometry: [11] };
  const ignored = makeTile([{ name: 'street_labels', features: [invalid] },
    { name: 'streets', features: [{ ...invalid, properties: { kind: 'rail', rail: true } }] }]);
  expect(decodeRoadTile(ignored.buffer).roads).toEqual([]);
  expect(() => decodeRoadTile(makeTile([{ name: 'streets', features: [invalid] }]).buffer)).toThrow();
});
