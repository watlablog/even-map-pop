import { expect, it } from 'vitest';
import { validateImageContainers } from '../src/display-validation';

it('accepts firmware image limits and an image aligned to the screen edge', () => {
  expect(() => validateImageContainers([
    { width: 20, height: 20 }, { width: 288, height: 144, xPosition: 288, yPosition: 144 },
  ])).not.toThrow();
});

it('rejects subminimum credit height, oversize, noninteger and out-of-screen dimensions', () => {
  for (const dimensions of [
    { width: 128, height: 16 }, { width: 19, height: 20 }, { width: 289, height: 20 },
    { width: 20, height: 145 }, { width: 20.5, height: 20 }, { width: NaN, height: 20 },
    { height: 20 }, { width: 20, height: 20, xPosition: 557 }, { width: 20, height: 20, yPosition: -1 },
  ]) expect(() => validateImageContainers([dimensions])).toThrow(expect.objectContaining({ kind: 'image' }));
});

it('rejects more than four images', () => {
  expect(() => validateImageContainers(Array.from({ length: 5 }, () => ({ width: 20, height: 20 })))).toThrow();
});
