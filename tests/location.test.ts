import { afterEach, expect, it, vi } from 'vitest';
import type { EvenAppBridge } from '@evenrealities/even_hub_sdk';
import { RealLocationSource, locationError } from '../src/location';
import { MOCK_ORIGIN } from '../src/config';
import type { Fix } from '../src/types';

afterEach(() => vi.useRealTimers());

function nativeBridge() {
  let listener!: (fix: Fix) => void;
  const unsubscribe = vi.fn();
  const bridge = {
    onAppLocationChanged: vi.fn((callback: (fix: Fix) => void) => { listener = callback; return unsubscribe; }),
    startAppLocationUpdates: vi.fn(async () => true),
    getAppLocation: vi.fn<() => Promise<Fix | null>>().mockResolvedValue(MOCK_ORIGIN),
    stopAppLocationUpdates: vi.fn(async () => true),
  };
  return { bridge, source: new RealLocationSource(bridge as unknown as EvenAppBridge),
    emit: (fix: Fix) => listener(fix), unsubscribe };
}

it('requires an Even App connection for real location', async () => {
  await expect(new RealLocationSource(null).start(vi.fn(), vi.fn())).rejects.toMatchObject({ kind: 'connection' });
});

it('registers the listener before starting native updates, then unsubscribes on stop', async () => {
  const h = nativeBridge();
  const onFix = vi.fn();
  await h.source.start(onFix, vi.fn());
  expect(h.bridge.onAppLocationChanged.mock.invocationCallOrder[0]).toBeLessThan(h.bridge.startAppLocationUpdates.mock.invocationCallOrder[0]);
  expect(onFix).toHaveBeenCalledWith(MOCK_ORIGIN);
  await h.source.stop();
  h.emit({ ...MOCK_ORIGIN, latitude: 35 });
  expect(onFix).toHaveBeenCalledTimes(1);
  expect(h.unsubscribe).toHaveBeenCalledTimes(1);
  expect(h.bridge.stopAppLocationUpdates).toHaveBeenCalledTimes(1);
});

it('does not overwrite a stream fix with a delayed one-shot response', async () => {
  const h = nativeBridge();
  let resolve!: (fix: Fix) => void;
  h.bridge.getAppLocation.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const onFix = vi.fn();
  const starting = h.source.start(onFix, vi.fn());
  await vi.waitFor(() => expect(h.bridge.getAppLocation).toHaveBeenCalled());
  const newer = { ...MOCK_ORIGIN, latitude: 35.69 };
  h.emit(newer); resolve(MOCK_ORIGIN); await starting;
  expect(onFix).toHaveBeenCalledExactlyOnceWith(newer);
  await h.source.stop();
});

it('treats a null fix as ambiguous and preserves explicit permission failures', async () => {
  const h = nativeBridge();
  h.bridge.getAppLocation.mockResolvedValueOnce(null);
  const onError = vi.fn();
  await h.source.start(vi.fn(), onError);
  expect(onError.mock.calls[0][0]).toMatchObject({ kind: 'location' });
  expect(locationError({ code: 1, message: 'denied' }).kind).toBe('permission');
  await h.source.stop();
});

it('waits for an in-flight native start before stopping it', async () => {
  const h = nativeBridge();
  let resolve!: (started: boolean) => void;
  h.bridge.startAppLocationUpdates.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const onFix = vi.fn();
  const starting = h.source.start(onFix, vi.fn());
  const stopping = h.source.stop();
  expect(h.bridge.stopAppLocationUpdates).not.toHaveBeenCalled();
  resolve(true); await starting; await stopping;
  expect(h.bridge.getAppLocation).not.toHaveBeenCalled();
  expect(onFix).not.toHaveBeenCalled();
  expect(h.bridge.stopAppLocationUpdates).toHaveBeenCalledTimes(1);
});

it('blocks a new native subscription when the previous stop failed', async () => {
  const h = nativeBridge();
  await h.source.start(vi.fn(), vi.fn());
  h.bridge.stopAppLocationUpdates.mockResolvedValueOnce(false);
  await expect(h.source.stop()).rejects.toThrow('停止に失敗');
  const replacement = new RealLocationSource(h.bridge as unknown as EvenAppBridge);
  await expect(replacement.start(vi.fn(), vi.fn())).rejects.toMatchObject({ kind: 'location', message: expect.stringContaining('開き直して') });
  expect(h.bridge.startAppLocationUpdates).toHaveBeenCalledTimes(1);
});
