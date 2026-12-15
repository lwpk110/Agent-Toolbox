import type { TransportProtocol } from '../types/toolbox';

/** Ephemeral ownership of one real downstream tools/call. Never persisted. */
export interface DownstreamProgress {
  token: string;
  onNotification: (notification: any) => void;
}

export type ProgressFactory = () => DownstreamProgress | undefined;

export function isProgressToken(value: unknown): value is string | number {
  return typeof value === 'string' || (typeof value === 'number' && Number.isInteger(value));
}

export interface McpCallContext {
  hostName?: string;
  clientName?: string;
  bot?: string;
  transport?: TransportProtocol;
  correlationId?: string;
  sessionId?: string;
  sessionSignal?: AbortSignal;
  startProgress?: () => ((notification: unknown) => boolean);
  onResponseWritten?: (cleanup: () => void) => void;
}
