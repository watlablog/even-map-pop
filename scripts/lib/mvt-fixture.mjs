// Locally generated MVT: never scrape community tiles for regression tests.
import { PbfWriter } from 'pbf';
export const defaultLayers = () => [{ name: 'streets', features: [
  { properties: { kind: 'primary' }, paths: [[[-256, 1800], [4352, 1800]]] },
  { properties: { kind: 'residential' }, paths: [[[1800, -256], [1800, 4352]]] },
  { properties: { kind: 'footway' }, paths: [[[100, 2800], [4000, 2400]]] },
] }, { name: 'street_labels', features: [{ properties: { kind: 'primary', name: 'DO NOT DRAW 道路名' }, paths: [[[0, 2000], [4096, 2000]]] }] },
{ name: 'buildings', features: [{ type: 3, properties: { name: 'DO NOT DRAW 建物' }, paths: [[[0, 0], [4096, 0], [4096, 4096], [0, 4096], [0, 0]]] }] }];
const zigzag = value => value < 0 ? -value * 2 - 1 : value * 2;
export function makeTile(layers = defaultLayers()) {
  const tile = new PbfWriter();
  for (const layer of layers) tile.writeMessage(3, (data, writer) => {
    writer.writeStringField(1, data.name);
    writer.writeVarintField(15, 2); writer.writeVarintField(5, data.extent ?? 4096);
    const keys = [], values = [];
    for (const feature of data.features ?? []) {
      const tags = [];
      for (const [key, value] of Object.entries(feature.properties ?? {})) {
        let keyIndex = keys.indexOf(key); if (keyIndex < 0) keyIndex = keys.push(key) - 1;
        // Values need not be deduplicated to be valid MVT.
        tags.push(keyIndex, values.push(value) - 1);
      }
      writer.writeMessage(2, (_, featureWriter) => {
        featureWriter.writePackedVarint(2, tags); featureWriter.writeVarintField(3, feature.type ?? 2);
        const geometry = []; let x = 0, y = 0;
        for (const path of feature.paths ?? []) {
          if (!path.length) continue;
          geometry.push(9, zigzag(path[0][0] - x), zigzag(path[0][1] - y)); [x, y] = path[0];
          if (path.length > 1) {
            geometry.push(((path.length - 1) << 3) | 2);
            for (const point of path.slice(1)) { geometry.push(zigzag(point[0] - x), zigzag(point[1] - y)); [x, y] = point; }
          }
          if (feature.type === 3) geometry.push(15);
        }
        featureWriter.writePackedVarint(4, feature.geometry ?? geometry);
      }, null);
    }
    for (const key of keys) writer.writeStringField(3, key);
    for (const value of values) writer.writeMessage(4, (entry, valueWriter) => {
      if (typeof entry === 'boolean') valueWriter.writeBooleanField(7, entry);
      else if (typeof entry === 'number') valueWriter.writeDoubleField(3, entry);
      else valueWriter.writeStringField(1, entry);
    }, value);
  }, layer);
  return Uint8Array.from(tile.finish());
}
export const MVT_TYPE = 'application/vnd.mapbox-vector-tile';

export function gridTile() {
  const layers = defaultLayers();
  layers[0].features = [{ properties: { kind: 'motorway' }, paths: [[[0, 2048], [4096, 2048]]] },
    { properties: { kind: 'residential' }, paths: Array.from({ length: 65 }, (_, index) => [
      [[index * 64, -64], [index * 64, 4160]], [[-64, index * 64], [4160, index * 64]],
    ]).flat() }];
  return makeTile(layers);
}
