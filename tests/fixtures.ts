import type { Frame } from '../src/types';

const patch = { bytes: new Uint8Array([137, 80, 78, 71]), preview: {} as HTMLCanvasElement };
export const image: Frame = { ...patch, kind: 'map', marker: { on: patch, off: { ...patch, bytes: new Uint8Array([0]) } } };
