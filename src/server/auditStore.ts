import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AuditAgentSummary,
  AuditOutcome,
  AuditQueryResponse,
  AuditRpcEvent,
  AuditSummaryStats,
} from '../types/toolbox';

export interface AuditQueryFilter {
  host?: string;
  outcome?: string;
  tool?: string;
  server?: string;
  search?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
  includeDemo?: boolean;
  includeFixtures?: boolean;
}

export type AuditExportFormat = 'json' | 'jsonl' | 'csv';

const DEFAULT_MAX_EVENTS = 2000;
const COMPACT_OVERFLOW = 400;

function parseIsoMs(value: string | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function escapeCsvCell(value: unknown): string {
  const raw = value === undefined || value === null ? '' : String(value);
  // Neutralize spreadsheet formula injection while preserving readability
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function callerKeyOf(event: AuditRpcEvent): string {
  const parts = [event.host || 'Unknown Host'];
  if (event.bot) parts.push(`bot:${event.bot}`);
  else if (event.clientName && event.clientName !== event.host) parts.push(`client:${event.clientName}`);
  return parts.join('::');
}

export class AuditStore {
  readonly logFile: string;
  readonly maxEvents: number;
  private events: AuditRpcEvent[] = [];
  private lineCount = 0;

  constructor(options?: { logFile?: string; maxEvents?: number; redact?: (raw: string) => string }) {
    const fallbackDir = process.env.TOOLBOX_DATA_FILE
      ? path.dirname(path.resolve(process.env.TOOLBOX_DATA_FILE))
      : path.resolve('./data');
    this.logFile = path.resolve(
      options?.logFile || process.env.TOOLBOX_AUDIT_LOG_FILE || path.join(fallbackDir, 'audit-logs.jsonl')
    );
    this.maxEvents = Math.max(50, options?.maxEvents ?? DEFAULT_MAX_EVENTS);
    this.loadFromDisk(options?.redact);
  }

  private loadFromDisk(redact?: (raw: string) => string): void {
    if (!fs.existsSync(this.logFile)) return;
    try {
      const content = fs.readFileSync(this.logFile, 'utf8');
      const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0);
      this.lineCount = lines.length;
      const parsed: AuditRpcEvent[] = [];
      for (const line of lines) {
        try {
          const cleanLine = redact ? redact(line) : line;
          const item = JSON.parse(cleanLine) as AuditRpcEvent;
          if (item && typeof item === 'object' && typeof item.id === 'string' && typeof item.host === 'string') {
            if (item.origin === 'demo') continue;
            parsed.push(item);
          }
        } catch {
          // Skip corrupt JSONL line rather than discarding valid audit history
        }
      }
      // Keep newest-first in memory, bounded to maxEvents
      parsed.reverse();
      if (parsed.length > this.maxEvents) {
        parsed.length = this.maxEvents;
      }
      this.events = parsed;
      if (this.lineCount > this.maxEvents + COMPACT_OVERFLOW) {
        this.compactSync();
      }
    } catch (error) {
      console.warn(`[audit-store] Failed to read ${this.logFile}: ${String(error)}`);
    }
  }

  append(event: AuditRpcEvent, persist = event.origin !== 'demo'): void {
    this.events.unshift(event);
    if (this.events.length > this.maxEvents) {
      this.events.length = this.maxEvents;
    }
    if (!persist) return;
    try {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
      fs.appendFileSync(this.logFile, `${JSON.stringify(event)}\n`, { mode: 0o600 });
      this.lineCount += 1;
      if (this.lineCount > this.maxEvents + COMPACT_OVERFLOW) {
        this.compactSync();
      }
    } catch (error) {
      console.error(`[audit-store] Failed to append to ${this.logFile}: ${String(error)}`);
    }
  }

  private compactSync(): void {
    const persisted = this.events.filter((e) => e.origin !== 'demo').slice(0, this.maxEvents).reverse();
    const dir = path.dirname(this.logFile);
    const tempFile = `${this.logFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const body = persisted.map((item) => JSON.stringify(item)).join('\n') + (persisted.length ? '\n' : '');
      fs.writeFileSync(tempFile, body, { mode: 0o600 });
      fs.renameSync(tempFile, this.logFile);
      this.lineCount = persisted.length;
    } catch (error) {
      try {
        fs.rmSync(tempFile, { force: true });
      } catch {
        // Ignore cleanup error
      }
      console.error(`[audit-store] Failed to compact ${this.logFile}: ${String(error)}`);
    }
  }

  seedMemoryOnly(existing: AuditRpcEvent[]): void {
    if (!existing.length) return;
    const seen = new Set(this.events.map((e) => e.id));
    const merged = [...this.events];
    for (const item of existing) {
      if (!seen.has(item.id)) {
        merged.push(item);
        seen.add(item.id);
      }
    }
    if (merged.length > this.maxEvents) {
      merged.length = this.maxEvents;
    }
    this.events = merged;
  }

  getAll(includeDemo = false): AuditRpcEvent[] {
    return includeDemo ? [...this.events] : this.events.filter((e) => e.origin !== 'demo');
  }

  filterEvents(filter: AuditQueryFilter = {}): AuditRpcEvent[] {
    const includeDemo = Boolean(filter.includeDemo);
    const includeFixtures = filter.includeFixtures !== false;
    const hostQ = filter.host?.trim().toLowerCase();
    const outcomeQ = filter.outcome?.trim().toLowerCase();
    const toolQ = filter.tool?.trim().toLowerCase();
    const serverQ = filter.server?.trim().toLowerCase();
    const searchQ = filter.search?.trim().toLowerCase();
    const fromMs = parseIsoMs(filter.from);
    const toMs = parseIsoMs(filter.to);

    return this.events.filter((event) => {
      if (!includeDemo && event.origin === 'demo') return false;
      if (!includeFixtures && event.origin === 'fixture') return false;
      if (hostQ) {
        const callerMatch =
          event.host.toLowerCase().includes(hostQ) ||
          (event.bot && event.bot.toLowerCase().includes(hostQ)) ||
          (event.clientName && event.clientName.toLowerCase().includes(hostQ));
        if (!callerMatch) return false;
      }
      if (outcomeQ && outcomeQ !== 'all' && event.outcome.toLowerCase() !== outcomeQ) return false;
      if (serverQ && !(event.targetServer || '').toLowerCase().includes(serverQ)) return false;
      if (toolQ) {
        const toolMatch =
          (event.toolName || '').toLowerCase().includes(toolQ) ||
          (event.metaTool || '').toLowerCase().includes(toolQ) ||
          event.method.toLowerCase().includes(toolQ);
        if (!toolMatch) return false;
      }
      if (fromMs !== null || toMs !== null) {
        const eventMs = parseIsoMs(event.timestamp);
        if (eventMs === null) return false;
        if (fromMs !== null && eventMs < fromMs) return false;
        if (toMs !== null && eventMs > toMs) return false;
      }
      if (searchQ) {
        const haystack = [
          event.id,
          event.correlationId,
          event.host,
          event.clientName,
          event.bot,
          event.sessionId,
          event.transport,
          event.method,
          event.rpcMethod,
          event.metaTool,
          event.targetServer,
          event.toolName,
          event.outcome,
          event.requestSummary,
          event.responseSummary,
          event.errorMessage,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(searchQ)) return false;
      }
      return true;
    });
  }

  query(filter: AuditQueryFilter = {}): AuditQueryResponse {
    const matched = this.filterEvents(filter);
    const total = matched.length;
    const offset = Math.max(0, Number.isFinite(filter.offset) ? Number(filter.offset) : 0);
    const limit = Math.min(500, Math.max(1, Number.isFinite(filter.limit) ? Number(filter.limit) : 100));
    const entries = matched.slice(offset, offset + limit);
    const { summary, callers } = AuditStore.aggregate(matched);
    return { entries, total, summary, callers };
  }

  static aggregate(events: AuditRpcEvent[]): { summary: AuditSummaryStats; callers: AuditAgentSummary[] } {
    const callerMap = new Map<
      string,
      {
        host: string;
        clientName?: string;
        bot?: string;
        transport?: AuditRpcEvent['transport'];
        totalCalls: number;
        okCount: number;
        blockedCount: number;
        errorCount: number;
        redactedCount: number;
        pendingApprovalCount: number;
        latencySum: number;
        lastSeenAt: string;
        lastToolName?: string;
        recentTools: string[];
      }
    >();

    let okCount = 0;
    let blockedCount = 0;
    let errorCount = 0;
    let redactedCount = 0;
    let pendingApprovalCount = 0;
    let latencySum = 0;

    for (const event of events) {
      latencySum += Number.isFinite(event.latencyMs) ? event.latencyMs : 0;
      const outcome: AuditOutcome = event.outcome;
      if (outcome === 'ok' || outcome === 'trusted') okCount += 1;
      else if (outcome === 'blocked') blockedCount += 1;
      else if (outcome === 'redacted') redactedCount += 1;
      else if (outcome === 'pending_approval') pendingApprovalCount += 1;
      else if (outcome === 'error') errorCount += 1;

      if (event.host.trim().toLowerCase() === 'gateway') {
        continue;
      }

      const key = callerKeyOf(event);
      let entry = callerMap.get(key);
      if (!entry) {
        entry = {
          host: event.host,
          clientName: event.clientName,
          bot: event.bot,
          transport: event.transport,
          totalCalls: 0,
          okCount: 0,
          blockedCount: 0,
          errorCount: 0,
          redactedCount: 0,
          pendingApprovalCount: 0,
          latencySum: 0,
          lastSeenAt: event.timestamp,
          recentTools: [],
        };
        callerMap.set(key, entry);
      }
      entry.totalCalls += 1;
      entry.latencySum += Number.isFinite(event.latencyMs) ? event.latencyMs : 0;
      if (!entry.transport && event.transport) entry.transport = event.transport;
      if (!entry.clientName && event.clientName) entry.clientName = event.clientName;
      if (!entry.bot && event.bot) entry.bot = event.bot;
      if (outcome === 'ok' || outcome === 'trusted') entry.okCount += 1;
      else if (outcome === 'blocked') entry.blockedCount += 1;
      else if (outcome === 'redacted') entry.redactedCount += 1;
      else if (outcome === 'pending_approval') entry.pendingApprovalCount += 1;
      else if (outcome === 'error') entry.errorCount += 1;

      const toolLabel = event.toolName || event.metaTool || event.method;
      if (toolLabel) {
        if (!entry.lastToolName) entry.lastToolName = toolLabel;
        if (!entry.recentTools.includes(toolLabel) && entry.recentTools.length < 6) {
          entry.recentTools.push(toolLabel);
        }
      }
    }

    const callers: AuditAgentSummary[] = Array.from(callerMap.entries()).map(([callerKey, item]) => ({
      callerKey,
      host: item.host,
      ...(item.clientName ? { clientName: item.clientName } : {}),
      ...(item.bot ? { bot: item.bot } : {}),
      ...(item.transport ? { transport: item.transport } : {}),
      totalCalls: item.totalCalls,
      okCount: item.okCount,
      blockedCount: item.blockedCount,
      errorCount: item.errorCount,
      redactedCount: item.redactedCount,
      pendingApprovalCount: item.pendingApprovalCount,
      avgLatencyMs: item.totalCalls > 0 ? Math.round(item.latencySum / item.totalCalls) : 0,
      lastSeenAt: item.lastSeenAt,
      ...(item.lastToolName ? { lastToolName: item.lastToolName } : {}),
      recentTools: item.recentTools,
    }));

    const totalCalls = events.length;
    return {
      summary: {
        totalCalls,
        okCount,
        blockedCount,
        errorCount,
        redactedCount,
        pendingApprovalCount,
        activeCallers: callers.length,
        avgLatencyMs: totalCalls > 0 ? Math.round(latencySum / totalCalls) : 0,
      },
      callers,
    };
  }

  static formatExport(entries: AuditRpcEvent[], format: AuditExportFormat): string {
    if (format === 'jsonl') {
      return entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
    }
    if (format === 'csv') {
      const headers = [
        'id',
        'correlationId',
        'timestamp',
        'host',
        'clientName',
        'bot',
        'sessionId',
        'transport',
        'rpcMethod',
        'metaTool',
        'targetServer',
        'toolName',
        'outcome',
        'latencyMs',
        'origin',
        'requestSummary',
        'responseSummary',
        'errorMessage',
      ];
      const rows = entries.map((e) =>
        [
          e.id,
          e.correlationId || '',
          e.timestamp,
          e.host,
          e.clientName || '',
          e.bot || '',
          e.sessionId || '',
          e.transport || '',
          e.rpcMethod || e.method,
          e.metaTool || '',
          e.targetServer || '',
          e.toolName || '',
          e.outcome,
          e.latencyMs,
          e.origin || 'real',
          e.requestSummary || '',
          e.responseSummary || '',
          e.errorMessage || '',
        ]
          .map(escapeCsvCell)
          .join(',')
      );
      return [headers.join(','), ...rows].join('\n') + '\n';
    }
    return JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        total: entries.length,
        entries,
      },
      null,
      2
    );
  }
}
