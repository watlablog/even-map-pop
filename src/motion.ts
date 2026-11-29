import { distanceMeters } from './geo';
import type { Fix } from './types';

export const angleDelta = (a: number, b: number): number => ((b - a + 540) % 360) - 180;
interface Sample { fix: Fix; at: number }

/** Travel direction, not head orientation. Never extrapolates a position. */
export class TravelDirection {
  bearing: number | null = null;
  source: 'waiting' | 'sdk' | 'positions' = 'waiting';
  private samples: Sample[] = [];
  private native: { heading: number; at: number } | null = null;
  private confirmedAt = 0;
  reset(): void { this.bearing = null; this.source = 'waiting'; this.samples = []; this.native = null; this.confirmedAt = 0; }

  update(fix: Fix, now: number): number | null {
    const at = fix.timestamp ?? now;
    if (now - at > 5000 || (fix.accuracy ?? 10) > 50) return this.bearing;
    const previous = this.samples.at(-1);
    if (previous && at <= previous.at) return this.bearing;
    this.samples = this.samples.filter(p => at - p.at <= 15_000);
    this.samples.push({ fix, at });
    if (this.samples.length > 30) this.samples.shift();
    if (fix.speed !== undefined && fix.speed < 0.3) { this.native = null; return this.bearing; }
    let direction: number | null = null;
    if (fix.heading !== undefined && fix.speed !== undefined && fix.speed >= 0.7 && (fix.accuracy ?? 10) <= 20) {
      if (this.native && now - this.native.at <= 3000 && Math.abs(angleDelta(this.native.heading, fix.heading)) <= 35) {
        direction = fix.heading; this.source = 'sdk';
      }
      this.native = { heading: fix.heading, at: now };
    } else this.native = null;
    if (direction === null) {
      // Use the shortest recent window with enough displacement above GPS noise,
      // rather than retaining the full old straight leg after every turn.
      for (let index = this.samples.length - 3; index >= 0; index--) {
        const first = this.samples[index];
        if (at - first.at < 2000 || distanceMeters(first.fix, fix) < Math.max(6, Math.hypot(first.fix.accuracy ?? 10, fix.accuracy ?? 10))) continue;
        const values = this.samples.slice(index).map(p => {
          const longitude = ((p.fix.longitude - fix.longitude + 540) % 360) - 180;
          return { t: (p.at - at) / 1000, x: longitude * 111195 * Math.cos(fix.latitude * Math.PI / 180),
            y: (p.fix.latitude - fix.latitude) * 111195, w: Math.exp((p.at - at) / 5000) / Math.max(3, p.fix.accuracy ?? 10) ** 2 };
        });
        const weight = values.reduce((sum, p) => sum + p.w, 0);
        const mean = (key: 't' | 'x' | 'y') => values.reduce((sum, p) => sum + p.w * p[key], 0) / weight;
        const t = mean('t'), x = mean('x'), y = mean('y');
        let vx = 0, vy = 0, variance = 0;
        for (const p of values) { vx += p.w * (p.t - t) * (p.x - x); vy += p.w * (p.t - t) * (p.y - y); variance += p.w * (p.t - t) ** 2; }
        if (variance <= 0 || Math.hypot(vx, vy) / variance < 0.5) continue;
        direction = (Math.atan2(vx, vy) * 180 / Math.PI + 360) % 360;
        this.source = 'positions'; break;
      }
    }
    if (direction !== null) {
      const alpha = this.bearing === null ? 1 : 1 - Math.exp(-Math.max(0, now - this.confirmedAt) / 700);
      this.bearing = ((this.bearing ?? direction) + alpha * angleDelta(this.bearing ?? direction, direction) + 360) % 360;
      this.confirmedAt = now;
    }
    return this.bearing;
  }
}
