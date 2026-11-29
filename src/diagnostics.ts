// In-memory aggregate diagnostics: no coordinate, transcript or audio history.
export const diagnostics = {
  motion: { source: 'waiting', bearing: null as number | null, fixIntervalMs: 0, ackMs: 0, sendDelayMs: 0 },
  map: { sourceZoom: 0, decodeMs: 0, drawMs: 0, rawCacheBytes: 0, decodedCacheBytes: 0 },
  location: { method: '未取得', elapsedMs: 0, receivedAt: null as number | null, measuredAt: null as number | null, watch: '停止', request: '待機' },
  counts: { locationRequests: 0, watchStarts: 0, watchStops: 0, rejectedFixes: 0,
    tileRequests: 0, tileBytes: 0, tileCacheHits: 0, mapSends: 0, markerSends: 0,
    identicalFrames: 0, placeRequests: 0, placeCacheHits: 0 },
};
