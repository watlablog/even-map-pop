import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GlassesDisplay } from '../src/bridge';
import { CONFIG } from '../src/config';
import type { Frame } from '../src/types';

const { ready } = vi.hoisted(() => ({ ready: vi.fn() }));
vi.mock('@evenrealities/even_hub_sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@evenrealities/even_hub_sdk')>(), waitForEvenAppBridge: ready,
}));

const frame: Frame = { bytes: new Uint8Array([137, 80, 78, 71]), preview: {} as HTMLCanvasElement, kind: 'map' };
function setup() {
  const native = {
    createStartUpPageContainer: vi.fn(async () => 0),
    updateImageRawData: vi.fn<() => Promise<string>>().mockResolvedValue('success'),
    textContainerUpgrade: vi.fn(async () => true),
    onEvenHubEvent: vi.fn(() => vi.fn()),
  };
  ready.mockResolvedValue(native);
  return { native, display: new GlassesDisplay(vi.fn(), vi.fn(), vi.fn()) };
}

beforeEach(() => { vi.stubGlobal('window', { flutter_inappwebview: { callHandler: vi.fn() } }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('creates a valid single image layout and includes attribution after a map send', async () => {
  const { native, display } = setup();
  await display.connect();
  const layout = native.createStartUpPageContainer.mock.calls[0] as unknown as [{ imageObject: { width: number; height: number }[] }];
  expect(layout[0].imageObject).toHaveLength(1);
  expect(layout[0].imageObject[0]).toMatchObject({ width: 288, height: 144 });
  expect(await display.send(frame, new AbortController().signal)).toBe('success');
  expect(native.textContainerUpgrade).toHaveBeenCalledWith(expect.objectContaining({ containerName: 'credit', content: '© OpenStreetMap contributors' }));
});

it('reports a failed attribution update instead of claiming the complete map was sent', async () => {
  const { native, display } = setup();
  await display.connect();
  native.textContainerUpgrade.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(display.send(frame, new AbortController().signal)).rejects.toMatchObject({ kind: 'image', message: expect.stringContaining('出典') });
});

it('blocks further native image sends after an uncertain timeout', async () => {
  vi.useFakeTimers();
  const { native, display } = setup();
  await display.connect();
  native.updateImageRawData.mockImplementationOnce(() => new Promise(() => undefined));
  const failed = expect(display.send(frame, new AbortController().signal)).rejects.toMatchObject({ kind: 'image' });
  await vi.advanceTimersByTimeAsync(CONFIG.imageTimeoutMs);
  await failed;
  await expect(display.send(frame, new AbortController().signal)).rejects.toMatchObject({ kind: 'image', message: expect.stringContaining('開き直して') });
  expect(native.updateImageRawData).toHaveBeenCalledTimes(1);
});
