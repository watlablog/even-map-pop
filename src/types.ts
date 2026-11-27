export type Mode = 'test-image' | 'real' | 'mock-static' | 'mock-walk';
export type Connection = 'connecting' | 'connected' | 'preview' | 'error';
export type Phase = 'idle' | 'locating' | 'rendering' | 'tracking' | 'stopped' | 'error';
export type IssueKind = 'permission' | 'location' | 'map' | 'image' | 'connection';

export interface Fix {
  latitude: number;
  longitude: number;
  accuracy?: number;
  timestamp?: number;
}

export interface Frame {
  bytes: Uint8Array;
  preview: HTMLCanvasElement;
  kind: 'test' | 'map';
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
}

export interface LocationSource {
  start(onFix: (fix: Fix) => void, onError: (error: unknown) => void): Promise<void>;
  stop(): Promise<void>;
}

export interface Display {
  send(frame: Frame, signal: AbortSignal): Promise<'success' | 'preview'>;
  status(text: string): Promise<void>;
}

export interface MapRenderer {
  testImage(): Promise<Frame>;
  map(fix: Fix, signal: AbortSignal): Promise<Frame>;
}

export class AppError extends Error {
  constructor(public readonly kind: IssueKind, message: string) {
    super(message);
    this.name = 'AppError';
  }
}
