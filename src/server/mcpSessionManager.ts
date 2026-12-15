import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type { TransportProtocol } from '../types/toolbox';

export interface McpSession {
  id: string;
  host: string;
  clientName?: string;
  bot?: string;
  transport?: TransportProtocol;
  owner: 'token' | 'anonymous';
  activity: number;
  inFlight: number;
  streams: Set<Response>;
  lifetime: AbortController;
}

function envInteger(name: string, minimum: number, fallback: number) {
  const raw = process.env[name]?.trim();
  const value = Number(raw);
  return raw && Number.isSafeInteger(value) && value >= minimum ? value : fallback;
}

export function writeMcpEvent(stream: Response, message: unknown): boolean {
  if (stream.destroyed || stream.writableEnded) return false;
  stream.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
  return true;
}

export class McpSessionManager {
  readonly capacity = envInteger('TOOLBOX_MAX_MCP_SESSIONS', 1, 256);
  private readonly idleMs = envInteger('TOOLBOX_MCP_SESSION_IDLE_MS', 0, 300_000);
  private readonly mcpClients = new Map<string, McpSession>();
  private initializing = 0;

  constructor() {
    if (this.idleMs > 0) {
      setInterval(() => this.expireIdle(), Math.min(this.idleMs, 30_000)).unref();
    }
  }

  get(id: string): McpSession | undefined {
    const session = this.mcpClients.get(id);
    if (session && this.isIdle(session, performance.now())) {
      this.end(session);
      return undefined;
    }
    return session;
  }

  reserveInitialization(): boolean {
    this.expireIdle();
    if (this.mcpClients.size + this.initializing >= this.capacity) return false;
    this.initializing++;
    return true;
  }

  releaseInitialization() {
    this.initializing--;
  }

  issue(
    host: string,
    owner: McpSession['owner'],
    meta?: { clientName?: string; bot?: string; transport?: TransportProtocol },
  ): McpSession {
    const session: McpSession = {
      id: randomUUID(),
      host,
      ...(meta?.clientName ? { clientName: meta.clientName } : {}),
      ...(meta?.bot ? { bot: meta.bot } : {}),
      ...(meta?.transport ? { transport: meta.transport } : {}),
      owner,
      activity: performance.now(),
      inFlight: 0,
      streams: new Set(),
      lifetime: new AbortController(),
    };
    this.mcpClients.set(session.id, session);
    return session;
  }

  end(session: McpSession) {
    if (!this.mcpClients.delete(session.id)) return;
    session.lifetime.abort();
    for (const stream of session.streams) stream.end();
  }

  broadcast(message: unknown) {
    for (const session of this.mcpClients.values()) {
      for (const stream of session.streams) writeMcpEvent(stream, message);
    }
  }

  send(session: McpSession, message: unknown): boolean {
    if (this.mcpClients.get(session.id) !== session) return false;
    let sent = false;
    for (const stream of session.streams) {
      if (writeMcpEvent(stream, message)) sent = true;
    }
    return sent;
  }

  private expireIdle() {
    const now = performance.now();
    for (const session of this.mcpClients.values()) {
      if (this.isIdle(session, now)) this.end(session);
    }
  }

  private isIdle(session: McpSession, now: number) {
    return this.idleMs > 0 && session.inFlight === 0 && session.streams.size === 0
      && now - session.activity >= this.idleMs;
  }
}
