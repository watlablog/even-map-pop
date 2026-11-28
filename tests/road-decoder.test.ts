import { expect, it, vi } from 'vitest';
import { RoadTileDecoder } from '../src/road-decoder';
import { decodeRoadTile } from '../src/roads';
import { makeTile } from '../scripts/lib/mvt-fixture.mjs';
const blob = () => new Blob([makeTile()]);
function worker() {
  const native = { onmessage: null as ((event: MessageEvent) => void) | null, onerror: null as (() => void) | null, postMessage: vi.fn(), terminate: vi.fn() };
  return { native, emit: (data: unknown) => native.onmessage?.({ data } as MessageEvent) };
}
it('transfers binary data and reuses the map worker across tiles', async () => {
  const w = worker(), factory = vi.fn(() => w.native as unknown as Worker), decoder = new RoadTileDecoder(factory);
  const first = decoder.decode(blob(), new AbortController().signal);
  await vi.waitFor(() => expect(w.native.postMessage).toHaveBeenCalledOnce());
  const [message, transfer] = w.native.postMessage.mock.calls[0];
  expect(transfer).toEqual([message.buffer]); const tile = decodeRoadTile(message.buffer);
  w.emit({ id: message.id, tile }); expect(await first).toEqual(tile);
  const next = decoder.decode(blob(), new AbortController().signal);
  await vi.waitFor(() => expect(w.native.postMessage).toHaveBeenCalledTimes(2));
  w.emit({ id: 2, tile }); await next; expect(factory).toHaveBeenCalledOnce(); decoder.dispose();
});
it('cancels one consumer without terminating other pending tiles, and stops when all cancel', async () => {
  const w = worker(), decoder = new RoadTileDecoder(() => w.native as unknown as Worker), first = new AbortController(), second = new AbortController();
  const one = expect(decoder.decode(blob(), first.signal)).rejects.toMatchObject({ name: 'AbortError' });
  const two = expect(decoder.decode(blob(), second.signal)).rejects.toMatchObject({ name: 'AbortError' });
  await vi.waitFor(() => expect(w.native.postMessage).toHaveBeenCalledTimes(2));
  first.abort(); await one; expect(w.native.terminate).not.toHaveBeenCalled();
  second.abort(); await two; expect(w.native.terminate).toHaveBeenCalledOnce();
});
it('ignores replies from a cancelled worker and allows a fresh attempt', async () => {
  const old = worker(), next = worker(), factory = vi.fn().mockReturnValueOnce(old.native).mockReturnValueOnce(next.native);
  const decoder = new RoadTileDecoder(factory), abort = new AbortController();
  const one = expect(decoder.decode(blob(), abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  await vi.waitFor(() => expect(old.native.postMessage).toHaveBeenCalledOnce()); abort.abort(); await one;
  const pending = decoder.decode(blob(), new AbortController().signal);
  await vi.waitFor(() => expect(next.native.postMessage).toHaveBeenCalledOnce());
  old.emit({ id: 2, error: 'stale' }); next.emit({ id: 2, tile: decodeRoadTile(makeTile().buffer) });
  expect((await pending).roads.length).toBeGreaterThan(0); decoder.dispose();
});
it('reports worker and parse failures without leaving requests pending', async () => {
  const w = worker(), decoder = new RoadTileDecoder(() => w.native as unknown as Worker);
  const pending = expect(decoder.decode(blob(), new AbortController().signal)).rejects.toThrow('解析');
  await vi.waitFor(() => expect(w.native.postMessage).toHaveBeenCalledOnce()); w.native.onerror!(); await pending;
  const retry = expect(decoder.decode(blob(), new AbortController().signal)).rejects.toThrow('破損');
  await vi.waitFor(() => expect(w.native.postMessage).toHaveBeenCalledTimes(2)); w.emit({ id: 2, error: '破損' }); await retry; decoder.dispose();
});
it('bounds a worker that never replies and disposes its timers', async () => {
  vi.useFakeTimers();
  try {
    const w = worker(), decoder = new RoadTileDecoder(() => w.native as unknown as Worker);
    const pending = expect(decoder.decode(blob(), new AbortController().signal)).rejects.toThrow('タイムアウト');
    // Blob reading resolves in a separate microtask before the watchdog begins.
    await vi.advanceTimersByTimeAsync(0); await vi.advanceTimersByTimeAsync(10000); await pending;
    expect(w.native.terminate).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
