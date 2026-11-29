import { afterEach, expect, it, vi } from 'vitest';
import { AudioInputSource, DeviceConnectType } from '@evenrealities/even_hub_sdk';
import type { EvenAppBridge, EvenHubEvent } from '@evenrealities/even_hub_sdk';
import { G2AudioCapture, PcmBuffer, hasSpeech } from '../src/audio';

afterEach(() => vi.useRealTimers());
it('decodes signed little-endian PCM across odd packet boundaries and caps recording at ten seconds', () => {
  const pcm = new PcmBuffer();
  pcm.append(new Uint8Array([0, 128, 255])); pcm.append(new Uint8Array([127, 0, 0]));
  expect(Array.from(pcm.take())).toEqual([-1, 32767 / 32768, 0]);
  pcm.append(new Uint8Array(400000)); expect(pcm.take().length).toBe(160000);
  expect(pcm.take().length).toBe(0);
});
it('rejects silence and short clips before invoking a speech model', () => {
  expect(hasSpeech(new Float32Array(16000))).toBe(false);
  expect(hasSpeech(new Float32Array(100).fill(0.1))).toBe(false);
  expect(hasSpeech(new Float32Array(16000).fill(0.1))).toBe(true);
});
function harness() {
  let event!: (event: EvenHubEvent) => void;
  const unsubscribe = vi.fn();
  const native = { audioControl: vi.fn(async () => true), onEvenHubEvent: vi.fn((callback: typeof event) => { event = callback; return unsubscribe; }) };
  const capture = new G2AudioCapture(() => native as unknown as EvenAppBridge);
  const emit = (source: AudioInputSource) => event({ audioEvent: { source, audioPcm: new Uint8Array([0, 64]), direction: null, speakerRole: 'unknown' } as unknown as NonNullable<EvenHubEvent['audioEvent']> });
  return { capture, native, unsubscribe, emit };
}
it('subscribes before opening the G2 mic and never captures phone audio', async () => {
  const h = harness();
  await h.capture.start(vi.fn(), new AbortController().signal);
  expect(h.native.audioControl).toHaveBeenNthCalledWith(1, true, AudioInputSource.Glasses);
  h.emit(AudioInputSource.Phone); h.emit(AudioInputSource.Glasses);
  expect(Array.from(await h.capture.stop())).toEqual([0.5]);
  expect(h.native.audioControl).toHaveBeenLastCalledWith(false);
  expect(h.unsubscribe).toHaveBeenCalledTimes(1);
});
it('coalesces concurrent cancellations so a later capture cannot lose its listener', async () => {
  const h = harness(); await h.capture.start(vi.fn(), new AbortController().signal);
  await Promise.all([h.capture.cancel(), h.capture.cancel()]);
  expect(h.native.audioControl).toHaveBeenCalledTimes(2);
  await h.capture.start(vi.fn(), new AbortController().signal); h.emit(AudioInputSource.Glasses);
  expect((await h.capture.stop()).length).toBe(1);
});
it('blocks another recording if native mic shutdown cannot be confirmed', async () => {
  const h = harness(); await h.capture.start(vi.fn(), new AbortController().signal);
  h.native.audioControl.mockResolvedValueOnce(false);
  await expect(h.capture.stop()).rejects.toThrow('停止');
  await expect(h.capture.start(vi.fn(), new AbortController().signal)).rejects.toThrow('開き直して');
});
it('stops a mic cancelled while native startup is still pending', async () => {
  const h = harness(), abort = new AbortController();
  let release!: (ok: boolean) => void;
  h.native.audioControl.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const opening = expect(h.capture.start(vi.fn(), abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  await vi.waitFor(() => expect(h.native.audioControl).toHaveBeenCalledWith(true, AudioInputSource.Glasses)); abort.abort(); release(true); await opening;
  await h.capture.cancel();
  expect(h.native.audioControl).toHaveBeenLastCalledWith(false);
});

it('never opens a microphone after cancellation during device-info lookup', async () => {
  let release!: (value: null) => void;
  const native = { audioControl: vi.fn(async () => true), onEvenHubEvent: vi.fn(() => vi.fn()),
    getDeviceInfo: vi.fn(() => new Promise<null>(resolve => { release = resolve; })) };
  const capture = new G2AudioCapture(() => native as unknown as EvenAppBridge);
  const opening = expect(capture.start(vi.fn(), new AbortController().signal)).rejects.toMatchObject({ name: 'AbortError' });
  await capture.cancel(); release(null); await opening;
  expect(native.audioControl).not.toHaveBeenCalledWith(true, AudioInputSource.Glasses);
});

it('stops capture on G2 disconnect while ignoring another device disconnect', async () => {
  let status!: (value: { sn: string; connectType: DeviceConnectType }) => void;
  const unsubscribe = vi.fn(), onError = vi.fn();
  const native = { audioControl: vi.fn(async () => true), onEvenHubEvent: vi.fn(() => unsubscribe),
    getDeviceInfo: vi.fn(async () => ({ sn: 'glasses' })),
    onDeviceStatusChanged: vi.fn((callback: typeof status) => { status = callback; return vi.fn(); }) };
  const capture = new G2AudioCapture(() => native as unknown as EvenAppBridge);
  await capture.start(vi.fn(), new AbortController().signal, onError);
  status({ sn: 'ring', connectType: DeviceConnectType.Disconnected });
  expect(native.audioControl).toHaveBeenCalledTimes(1);
  status({ sn: 'glasses', connectType: DeviceConnectType.Disconnected });
  await capture.cancel(); await Promise.resolve();
  expect(native.audioControl).toHaveBeenLastCalledWith(false);
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('接続が切れ') }));
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});

it('reuses G2 identity across recordings instead of adding a device lookup to every start', async () => {
  const native = { audioControl: vi.fn(async () => true), onEvenHubEvent: vi.fn(() => vi.fn()), getDeviceInfo: vi.fn(async () => ({ sn: 'G2' })) };
  const capture = new G2AudioCapture(() => native as unknown as EvenAppBridge);
  await capture.start(vi.fn(), new AbortController().signal); await capture.stop();
  await capture.start(vi.fn(), new AbortController().signal); await capture.stop();
  expect(native.getDeviceInfo).toHaveBeenCalledTimes(1);
});

it('removes DC, trims only quiet edges with 200ms padding and bounds amplification', async () => {
  const { prepareSpeechAudio } = await import('../src/audio');
  const input = new Float32Array(48000).fill(0.1);
  for (let i = 16000; i < 32000; i++) input[i] += Math.sin(i * 0.1) * 0.01;
  const prepared = prepareSpeechAudio(input);
  expect(prepared.length).toBeGreaterThanOrEqual(16000 + 6400);
  expect(prepared.length).toBeLessThan(48000);
  expect(Math.max(...prepared)).toBeLessThanOrEqual(0.05);
  expect(Math.abs(prepared[0])).toBeLessThan(0.001);
  expect(input[0]).toBeCloseTo(0.1); // preprocessing does not mutate the caller's data
});
it('preserves context at both recording boundaries and rejects pure DC as silence', async () => {
  const { prepareSpeechAudio } = await import('../src/audio');
  const input = Float32Array.from({ length: 16000 }, (_, i) => Math.sin(i * 0.1) * 0.02);
  expect(prepareSpeechAudio(input)).toHaveLength(input.length);
  expect(hasSpeech(prepareSpeechAudio(new Float32Array(16000).fill(0.2)))).toBe(false);
});
