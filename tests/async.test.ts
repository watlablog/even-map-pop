import { expect, it } from 'vitest';
import { SerialQueue } from '../src/async';

it('serializes image work and recovers after a failed send', async () => {
  const queue = new SerialQueue();
  const order: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const first = queue.run(async () => { order.push('start'); await held; order.push('end'); throw new Error('send failed'); });
  const second = queue.run(async () => { order.push('next'); });
  const failed = expect(first).rejects.toThrow('send failed');
  await Promise.resolve();
  expect(order).toEqual(['start']);
  release();
  await failed;
  await second;
  expect(order).toEqual(['start', 'end', 'next']);
});

it('does not start queued image work after cancellation', async () => {
  const queue = new SerialQueue();
  const abort = new AbortController();
  let invoked = false;
  const next = queue.run(async () => { invoked = true; }, abort.signal);
  abort.abort();
  await expect(next).rejects.toMatchObject({ name: 'AbortError' });
  expect(invoked).toBe(false);
});
