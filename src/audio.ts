import { AudioInputSource, DeviceConnectType } from '@evenrealities/even_hub_sdk';
import type { EvenAppBridge } from '@evenrealities/even_hub_sdk';
import { SerialQueue, abortError, withTimeout } from './async';
import { deviceIdentity } from './device';

export interface AudioCapture {
  start(onLevel: (level: number) => void, signal: AbortSignal, onError?: (error: Error) => void): Promise<void>;
  stop(): Promise<Float32Array>;
  cancel(): Promise<void>;
}

export class PcmBuffer {
  private samples: number[] = [];
  private carry: number | null = null;
  append(bytes: Uint8Array): number {
    let energy = 0, count = 0, index = 0;
    const sample = (low: number, high: number) => {
      const word = low | high << 8;
      const value = (word >= 0x8000 ? word - 0x10000 : word) / 32768;
      if (this.samples.length < 160_000) this.samples.push(value);
      energy += value * value; count++;
    };
    if (this.carry !== null && bytes.length) { sample(this.carry, bytes[index++]); this.carry = null; }
    while (index + 1 < bytes.length) { sample(bytes[index], bytes[index + 1]); index += 2; }
    if (index < bytes.length) this.carry = bytes[index];
    return count ? Math.sqrt(energy / count) : 0;
  }
  take(): Float32Array { const data = new Float32Array(this.samples); this.clear(); return data; }
  clear(): void { this.samples = []; this.carry = null; }
}

const uncertain = new WeakSet<EvenAppBridge>();
export class G2AudioCapture implements AudioCapture {
  private bridge: EvenAppBridge | null = null;
  private unsubscribe: (() => void) | null = null;
  private unsubscribeStatus: (() => void) | null = null;
  private cancelListener: (() => void) | null = null;
  private state: 'idle' | 'starting' | 'recording' | 'stopping' = 'idle';
  private controls = new SerialQueue();
  private stopping: Promise<void> | null = null;
  private generation = 0;
  private attemptedOpen = false;
  private buffer = new PcmBuffer();
  constructor(private readonly bridgeFor: () => EvenAppBridge | null) {}

  async start(onLevel: (level: number) => void, signal: AbortSignal, onError?: (error: Error) => void): Promise<void> {
    const bridge = this.bridgeFor();
    if (signal.aborted) throw abortError();
    if (!bridge) throw new Error('G2のマイクはEven App内で使用してください。');
    if (uncertain.has(bridge)) throw new Error('マイクの停止状態が不明です。G2でMapPopを終了して開き直してください。');
    if (this.state !== 'idle') throw new Error('マイクの停止を待っています。');
    const generation = ++this.generation;
    this.bridge = bridge; this.state = 'starting'; this.buffer.clear();
    this.attemptedOpen = false;
    let deviceSN: string | null = null;
    deviceSN = (await deviceIdentity(bridge))?.sn ?? null;
    if (signal.aborted || generation !== this.generation) {
      if (generation === this.generation) { this.state = 'idle'; this.buffer.clear(); }
      throw abortError();
    }
    this.unsubscribeStatus = bridge.onDeviceStatusChanged?.(status => {
      if (!deviceSN || status.sn !== deviceSN) return;
      if (status.connectType !== DeviceConnectType.Disconnected || this.state === 'idle' || this.state === 'stopping') return;
      void this.cancel().then(() => onError?.(new Error('G2の接続が切れました。接続後に再試行してください。')))
        .catch(error => onError?.(error instanceof Error ? error : new Error('マイク停止を確認できません。')));
    }) ?? null;
    this.unsubscribe = bridge.onEvenHubEvent(event => {
      const audio = event.audioEvent;
      if (!audio || audio.source !== AudioInputSource.Glasses || this.state === 'idle') return;
      onLevel(Math.min(1, this.buffer.append(audio.audioPcm) / 0.1));
    });
    const cancel = () => { void this.cancel().catch(() => undefined); };
    signal.addEventListener('abort', cancel, { once: true });
    this.cancelListener = () => signal.removeEventListener('abort', cancel);
    try {
      await this.controls.run(async () => {
        if (signal.aborted || generation !== this.generation) throw abortError();
        this.attemptedOpen = true;
        const starting = bridge.audioControl(true, AudioInputSource.Glasses);
        try {
          const ok = await withTimeout(starting, 8000, 'マイクの開始がタイムアウトしました。');
          if (!ok) throw new Error('G2のマイクを開始できません。マイク権限と接続を確認してください。');
        } catch (error) {
          uncertain.add(bridge);
          void starting.then(() => bridge.audioControl(false)).catch(() => undefined);
          throw error;
        }
      });
      if (signal.aborted || generation !== this.generation) throw abortError();
      this.state = 'recording';
    } catch (error) { if (generation === this.generation) await this.cancel().catch(() => undefined); throw error; }
  }

  private async close(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (this.state === 'idle') return;
    this.generation++;
    this.state = 'stopping';
    const bridge = this.bridge;
    this.stopping = this.controls.run(async () => {
      try {
        if (bridge && this.attemptedOpen) {
          const ok = await withTimeout(bridge.audioControl(false), 8000, 'マイクの停止がタイムアウトしました。');
          if (!ok) throw new Error('マイクを停止できません。G2でMapPopを終了してください。');
        }
      } catch (error) { if (bridge) uncertain.add(bridge); throw error; }
      finally { this.unsubscribe?.(); this.unsubscribe = null; this.unsubscribeStatus?.(); this.unsubscribeStatus = null;
        this.cancelListener?.(); this.cancelListener = null; this.state = 'idle'; }
    }).finally(() => { this.stopping = null; });
    return this.stopping;
  }
  async stop(): Promise<Float32Array> {
    try { await this.close(); return this.buffer.take(); }
    catch (error) { this.buffer.clear(); throw error; }
  }
  async cancel(): Promise<void> { try { await this.close(); } finally { this.buffer.clear(); } }
}

export function hasSpeech(audio: Float32Array): boolean {
  if (audio.length < 8000) return false;
  let energy = 0;
  for (const sample of audio) energy += sample * sample;
  return Math.sqrt(energy / audio.length) >= 0.003;
}

/** 16kHz mono: remove DC, trim only quiet edges, preserve 200ms context. */
export function prepareSpeechAudio(input: Float32Array): Float32Array {
  if (!input.length) return new Float32Array();
  let mean = 0;
  for (const value of input) mean += Number.isFinite(value) ? value : 0;
  mean /= input.length;
  const output = Float32Array.from(input, value => Number.isFinite(value) ? value - mean : 0);
  const energies: number[] = [];
  for (let offset = 0; offset < output.length; offset += 320) {
    let sum = 0;
    for (let i = offset; i < Math.min(offset + 320, output.length); i++) sum += output[i] ** 2;
    energies.push(Math.sqrt(sum / Math.min(320, output.length - offset)));
  }
  const peak = Math.max(...energies);
  if (peak < 0.001) return output;
  const threshold = Math.max(0.001, Math.min(0.004, peak * 0.08));
  const first = energies.findIndex(rms => rms >= threshold);
  let last = energies.length - 1;
  while (last > first && energies[last] < threshold) last--;
  const start = Math.max(0, first * 320 - 3200), end = Math.min(output.length, (last + 1) * 320 + 3200);
  const trimmed = output.slice(start, end); output.fill(0);
  let rms = 0, maximum = 0;
  for (const value of trimmed) { rms += value * value; maximum = Math.max(maximum, Math.abs(value)); }
  rms = Math.sqrt(rms / trimmed.length);
  const gain = Math.min(4, maximum > 0 ? 0.9 / maximum : 1, rms > 0 ? 0.08 / rms : 1);
  for (let i = 0; i < trimmed.length; i++) trimmed[i] *= gain;
  return trimmed;
}
