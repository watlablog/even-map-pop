export interface FixtureFeature { type?: number; geometry?: number[]; properties?: Record<string, string | number | boolean>; paths?: number[][][] }
export interface FixtureLayer { name: string; extent?: number; features?: FixtureFeature[] }
export function defaultLayers(): FixtureLayer[];
export function makeTile(layers?: FixtureLayer[]): Uint8Array<ArrayBuffer>;
export const MVT_TYPE: string;
export function gridTile(): Uint8Array<ArrayBuffer>;
