import { decodeRoadTile } from './roads';
const scope = self as unknown as {
  onmessage: ((event: MessageEvent<{ id: number; buffer: ArrayBuffer }>) => void) | null;
  postMessage: (value: unknown, transfer?: Transferable[]) => void;
};
scope.onmessage = ({ data: { id, buffer } }) => {
  try {
    const tile = decodeRoadTile(buffer);
    scope.postMessage({ id, tile }, tile.roads.flatMap(road => road.paths.map(path => path.buffer as ArrayBuffer)));
  } catch { scope.postMessage({ id, error: '道路データを読み込めません。再試行してください。' }); }
};
