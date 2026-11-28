import { expect, it, vi } from 'vitest';
import { drawRoads } from '../src/renderer';
import { decodeRoadTile } from '../src/roads';
import { makeTile } from '../scripts/lib/mvt-fixture.mjs';
function context() {
  return { save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(),
    setLineDash: vi.fn(), stroke: vi.fn(), lineCap: '', lineJoin: '', lineWidth: 0, strokeStyle: '' };
}
it('keeps screen line widths independent of source overzoom and hides paths at wide scales', () => {
  const roads = decodeRoadTile(makeTile().buffer), ctx = context();
  drawRoads(ctx as unknown as CanvasRenderingContext2D, [{ tile: { left: 0, top: 0, size: 256 }, roads }], 14, 288, 256);
  expect(ctx.stroke).toHaveBeenCalledTimes(2); expect(ctx.lineWidth).toBe(2);
  ctx.stroke.mockClear();
  drawRoads(ctx as unknown as CanvasRenderingContext2D, [{ tile: { left: 0, top: 0, size: 256 }, roads }], 19, 288, 256);
  expect(ctx.stroke).toHaveBeenCalledTimes(3); expect(ctx.lineWidth).toBe(1.5);
  const closeRoad = decodeRoadTile(makeTile([{ name: 'streets', features: [
    { properties: { kind: 'primary' }, paths: [[[0, 10], [4096, 10]]] },
  ] }]).buffer);
  drawRoads(ctx as unknown as CanvasRenderingContext2D, [{ tile: { left: 0, top: 0, size: 8192 }, roads: closeRoad }], 19, 288, 256);
  expect(ctx.lineWidth).toBe(2.5); expect(ctx.lineJoin).toBe('round');
});
it('draws tunnels below bridges across tile boundaries and culls offscreen geometry', () => {
  const ctx = context(), order: { style: string; width: number; dashed: number[] }[] = []; let dash: number[] = [];
  ctx.setLineDash.mockImplementation(value => { dash = value; });
  ctx.stroke.mockImplementation(() => { order.push({ style: ctx.strokeStyle, width: ctx.lineWidth, dashed: dash }); });
  const tile = { left: 0, top: 0, size: 256 };
  const bridge = decodeRoadTile(makeTile([{ name: 'streets', features: [{ properties: { kind: 'primary', bridge: true }, paths: [[[0, 0], [4096, 100]]] }] }]).buffer);
  const tunnel = decodeRoadTile(makeTile([{ name: 'streets', features: [{ properties: { kind: 'residential', tunnel: true }, paths: [[[0, 0], [4096, 100]]] }] }]).buffer);
  drawRoads(ctx as unknown as CanvasRenderingContext2D, [{ tile, roads: bridge }, { tile, roads: tunnel }, { tile: { ...tile, left: 1000 }, roads: bridge }], 17, 288, 144);
  expect(order).toEqual([{ style: '#bbb', width: 2, dashed: [4, 3] }, { style: '#000', width: 5.5, dashed: [] }, { style: '#ddd', width: 2.5, dashed: [] }]);
});
