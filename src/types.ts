export type Mode = 'test-image' | 'real' | 'mock-static' | 'mock-walk';
export type Connection = 'connecting' | 'connected' | 'preview' | 'error';
export type Phase = 'idle' | 'locating' | 'rendering' | 'tracking' | 'stopped' | 'error';
export type IssueKind = 'permission' | 'location' | 'map' | 'image' | 'connection';
export type Gesture = 'up' | 'down' | 'tap' | 'double-tap';
export type DistanceZoom = '1km' | '5km' | '10km' | 'widest';
export type Zoom = number | DistanceZoom;
export type Orientation = 'north' | 'travel';
export type MenuAction = 'orientation' | 'credits';
export type View = 'intro' | 'blank' | 'map' | 'scale' | 'credits';

export interface Fix {
  latitude: number;
  longitude: number;
  accuracy?: number;
  timestamp?: number;
}

export interface MarkerImage {
  bytes: Uint8Array;
  preview: HTMLCanvasElement;
}

export interface Frame {
  bytes: Uint8Array;
  preview: HTMLCanvasElement;
  kind: 'test' | 'map';
  marker: { on: MarkerImage; off: MarkerImage };
}

export interface AppState {
  mode: Mode;
  connection: Connection;
  phase: Phase;
  running: boolean;
  fix: Fix | null;
  lastReceivedAt: number | null;
  lastSentAt: number | null;
  sendResult: string;
  stale: boolean;
  issue: { kind: IssueKind; message: string } | null;
  notices: string[];
  zoom: Zoom;
  zoomMenu: Zoom | null;
  applyingZoom: boolean;
  markerVisible: boolean;
  visible: boolean;
  view: View;
  introVisible: boolean;
  orientation: Orientation;
  bearing: number | null;
  renderedBearing: number;
  overlay: boolean;
  creditsPage: number;
}

export interface LocationSource {
  start(onFix: (fix: Fix) => void, onError: (error: unknown) => void): Promise<void>;
  stop(): Promise<void>;
}

export interface Display {
  setVisible(visible: boolean): Promise<void>;
  send(frame: Frame, signal: AbortSignal, markerVisible?: boolean): Promise<'success' | 'preview'>;
  sendMarker(marker: MarkerImage, signal: AbortSignal): Promise<'success' | 'preview'>;
  setZoomMenu(zoom: Zoom | null): Promise<void>;
  setIntro(visible: boolean): Promise<void>;
  setOrientation(orientation: Orientation): Promise<void>;
  setCredits(page: number | null): Promise<void>;
  status(text: string): Promise<void>;
}

export interface MapRenderer {
  testImage(): Promise<Frame>;
  map(fix: Fix, zoom: number, signal: AbortSignal, bearing?: number): Promise<Frame>;
}

export class AppError extends Error {
  constructor(public readonly kind: IssueKind, message: string) {
    super(message);
    this.name = 'AppError';
  }
}
