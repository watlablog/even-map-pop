import { VectorTileLayer } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';

export type RoadClass = 'major' | 'street' | 'path';
export interface Road {
  kind: string; class: RoadClass; minZoom: number; bridge: boolean; tunnel: boolean;
  paths: Float32Array[]; bounds: [number, number, number, number];
}
export interface RoadTile { extent: number; roads: Road[]; byteLength: number }
export const ROAD_STYLES = {
  major: { color: '#ddd', width: 2.5 }, street: { color: '#bbb', width: 2 }, path: { color: '#aaa', width: 1.5 },
} as const;
const kinds: Record<string, { class: RoadClass; minZoom: number }> = {
  motorway: { class: 'major', minZoom: 5 }, trunk: { class: 'major', minZoom: 6 },
  primary: { class: 'major', minZoom: 8 }, secondary: { class: 'major', minZoom: 9 }, tertiary: { class: 'major', minZoom: 10 },
  unclassified: { class: 'street', minZoom: 12 }, residential: { class: 'street', minZoom: 12 },
  busway: { class: 'street', minZoom: 12 }, bus_guideway: { class: 'street', minZoom: 12 },
  living_street: { class: 'street', minZoom: 13 }, pedestrian: { class: 'street', minZoom: 13 },
  service: { class: 'street', minZoom: 14 },
  footway: { class: 'path', minZoom: 15 }, path: { class: 'path', minZoom: 15 },
  steps: { class: 'path', minZoom: 15 }, track: { class: 'path', minZoom: 15 }, cycleway: { class: 'path', minZoom: 15 },
};

/** Skip whole non-road layers, including their strings and geometry. */
export function decodeRoadTile(buffer: ArrayBuffer): RoadTile {
  const result: RoadTile = { extent: 4096, roads: [], byteLength: 64 };
  new PbfReader(buffer).readFields((tag, _, reader) => {
    if (tag !== 3) return;
    const bytes = reader.readBytes();
    const name = { value: '' };
    new PbfReader(bytes).readFields((field, output, layer) => { if (field === 1) output.value = layer.readString(); }, name);
    if (name.value !== 'streets') return;
    const layer = new VectorTileLayer(new PbfReader(bytes));
    if (!Number.isInteger(layer.extent) || layer.extent <= 0 || layer.extent > 1_048_576) throw new Error('Invalid vector extent');
    result.extent = layer.extent;
    for (let i = 0; i < layer.length; i++) {
      const feature = layer.feature(i), properties = feature.properties;
      const kind = String(properties.kind ?? ''), style = Object.hasOwn(kinds, kind) ? kinds[kind] : undefined;
      if (!style || feature.type !== 2 || properties.rail === true) continue;
      const bounds: Road['bounds'] = [Infinity, Infinity, -Infinity, -Infinity];
      const paths = feature.loadGeometry().filter(path => path.length >= 2).map(path => {
        const coordinates = new Float32Array(path.length * 2);
        for (let index = 0; index < path.length; index++) {
          const { x, y } = path[index];
          if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('Invalid road coordinates');
          coordinates[index * 2] = x; coordinates[index * 2 + 1] = y;
          bounds[0] = Math.min(bounds[0], x); bounds[1] = Math.min(bounds[1], y);
          bounds[2] = Math.max(bounds[2], x); bounds[3] = Math.max(bounds[3], y);
        }
        return coordinates;
      });
      if (!paths.length) continue;
      result.roads.push({ kind, ...style, bridge: properties.bridge === true, tunnel: properties.tunnel === true, paths, bounds });
      result.byteLength += 128 + kind.length * 2 + paths.reduce((sum, path) => sum + path.byteLength + 32, 0);
      if (result.byteLength > 16 * 1024 * 1024) throw new Error('Road geometry exceeds memory budget');
    }
  }, null);
  return result;
}
