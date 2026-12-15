import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AUDIT_CATEGORY_META,
  AUDIT_CATEGORY_ORDER,
  classifyAuditEvent,
  classifyEventKind,
  isGatewayHost,
  type AuditCapabilityCategory,
  type AuditScope,
} from '../lib/auditClassification';
import type {
  AuditAgentSummary,
  AuditOutcome,
  AuditQueryFacets,
  AuditQueryResponse,
  AuditRpcEvent,
  AuditSummaryStats,
} from '../types/toolbox';

export interface AuditQueryFilter {
  scope?: AuditScope;
  onlyBusiness?: boolean;
  includeProtocol?: boolean;
  bot?: string;
  host?: string;
  outcome?: string;
  tool?: string;
  server?: string;
  category?: AuditCapabilityCategory | 'all' | string;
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

export function resolveEffectiveScope(filter: AuditQueryFilter): AuditScope {
  if (filter.scope === 'business' || filter.scope === 'all' || filter.scope === 'protocol') {
    return filter.scope;
  }
  if (filter.onlyBusiness === true) return 'business';
  if (filter.includeProtocol === false) return 'business';
  return 'all';
}

export class AuditStore {
  readonly logFile: string;
  readonly maxEvents: number;
  readonly maxProtocolEvents: number;
  private businessEvents: AuditRpcEvent[] = [];
  private protocolEvents: AuditRpcEvent[] = [];
  private lineCount = 0;
  private seqCounter = 0;
  private readonly seqMap = new WeakMap<AuditRpcEvent, number>();

  constructor(options?: { logFile?: string; maxEvents?: number; maxProtocolEvents?: number; redact?: (raw: string) => string }) {
    const fallbackDir = process.env.TOOLBOX_DATA_FILE
      ? path.dirname(path.resolve(process.env.TOOLBOX_DATA_FILE))
      : path.resolve('./data');
    this.logFile = path.resolve(
      options?.logFile || process.env.TOOLBOX_AUDIT_LOG_FILE || path.join(fallbackDir, 'audit-logs.jsonl')
    );
    this.maxEvents = Math.max(50, options?.maxEvents ?? DEFAULT_MAX_EVENTS);
    this.maxProtocolEvents = Math.max(10, options?.maxProtocolEvents ?? Math.floor(this.maxEvents * 0.25));
    this.loadFromDisk(options?.redact);
  }

  private assignSeq(event: AuditRpcEvent): void {
    if (!this.seqMap.has(event)) {
      this.seqCounter += 1;
      this.seqMap.set(event, this.seqCounter);
    }
  }

  private compareNewestFirst = (a: AuditRpcEvent, b: AuditRpcEvent): number => {
    const msA = parseIsoMs(a.timestamp) ?? 0;
    const msB = parseIsoMs(b.timestamp) ?? 0;
    if (msB !== msA) return msB - msA;
    return (this.seqMap.get(b) ?? 0) - (this.seqMap.get(a) ?? 0);
  };

  private mergedEventsNewestFirst(): AuditRpcEvent[] {
    if (this.protocolEvents.length === 0) return [...this.businessEvents];
    if (this.businessEvents.length === 0) return [...this.protocolEvents];
    return [...this.businessEvents, ...this.protocolEvents].sort(this.compareNewestFirst);
  }

  private loadFromDisk(redact?: (raw: string) => string): void {
    if (!fs.existsSync(this.logFile)) return;
    try {
      const content = fs.readFileSync(this.logFile, 'utf8');
      const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0);
      this.lineCount = lines.length;
      const businessParsed: AuditRpcEvent[] = [];
      const protocolParsed: AuditRpcEvent[] = [];
      for (const line of lines) {
        try {
          const cleanLine = redact ? redact(line) : line;
          const item = JSON.parse(cleanLine) as AuditRpcEvent;
          if (item && typeof item === 'object' && typeof item.id === 'string' && typeof item.host === 'string') {
            if (item.origin === 'demo') continue;
            this.assignSeq(item);
            if (classifyEventKind(item) === 'protocol') {
              protocolParsed.push(item);
            } else {
              businessParsed.push(item);
            }
          }
        } catch {
          // Skip corrupt JSONL line rather than discarding valid audit history
        }
      }
      // Keep newest-first in memory, with independent quotas per bucket
      businessParsed.reverse();
      protocolParsed.reverse();
      if (businessParsed.length > this.maxEvents) {
        businessParsed.length = this.maxEvents;
      }
      if (protocolParsed.length > this.maxProtocolEvents) {
        protocolParsed.length = this.maxProtocolEvents;
      }
      this.businessEvents = businessParsed;
      this.protocolEvents = protocolParsed;
      if (this.lineCount > this.maxEvents + this.maxProtocolEvents + COMPACT_OVERFLOW) {
        this.compactSync();
      }
    } catch (error) {
      console.warn(`[audit-store] Failed to read ${this.logFile}: ${String(error)}`);
    }
  }

  append(event: AuditRpcEvent, persist = event.origin !== 'demo'): void {
    this.assignSeq(event);
    const kind = classifyEventKind(event);
    if (kind === 'protocol') {
      this.protocolEvents.unshift(event);
      if (this.protocolEvents.length > this.maxProtocolEvents) {
        this.protocolEvents.length = this.maxProtocolEvents;
      }
    } else {
      this.businessEvents.unshift(event);
      if (this.businessEvents.length > this.maxEvents) {
        this.businessEvents.length = this.maxEvents;
      }
    }
    if (!persist) return;
    try {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
      fs.appendFileSync(this.logFile, `${JSON.stringify(event)}\n`, { mode: 0o600 });
      this.lineCount += 1;
      if (this.lineCount > this.maxEvents + this.maxProtocolEvents + COMPACT_OVERFLOW) {
        this.compactSync();
      }
    } catch (error) {
      console.error(`[audit-store] Failed to append to ${this.logFile}: ${String(error)}`);
    }
  }

  private compactSync(): void {
    const persisted = this.mergedEventsNewestFirst()
      .filter((e) => e.origin !== 'demo')
      .reverse();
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
    const seen = new Set([
      ...this.businessEvents.map((e) => e.id),
      ...this.protocolEvents.map((e) => e.id),
    ]);
    const businessMerged = [...this.businessEvents];
    const protocolMerged = [...this.protocolEvents];
    for (const item of existing) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        this.assignSeq(item);
        if (classifyEventKind(item) === 'protocol') {
          protocolMerged.push(item);
        } else {
          businessMerged.push(item);
        }
      }
    }
    if (businessMerged.length > this.maxEvents) {
      businessMerged.length = this.maxEvents;
    }
    if (protocolMerged.length > this.maxProtocolEvents) {
      protocolMerged.length = this.maxProtocolEvents;
    }
    this.businessEvents = businessMerged;
    this.protocolEvents = protocolMerged;
  }

  getAll(includeDemo = false): AuditRpcEvent[] {
    const all = this.mergedEventsNewestFirst();
    return includeDemo ? all : all.filter((e) => e.origin !== 'demo');
  }

  private visibleEvents(includeDemo: boolean, includeFixtures: boolean): AuditRpcEvent[] {
    return this.mergedEventsNewestFirst().filter((event) => {
      if (!includeDemo && event.origin === 'demo') return false;
      if (!includeFixtures && event.origin === 'fixture') return false;
      return true;
    });
  }

  filterEvents(filter: AuditQueryFilter = {}): AuditRpcEvent[] {
    const includeDemo = Boolean(filter.includeDemo);
    const includeFixtures = filter.includeFixtures !== false;
    const scope = resolveEffectiveScope(filter);
    const botQ = filter.bot?.trim().toLowerCase();
    const hostQ = filter.host?.trim().toLowerCase();
    const outcomeQ = filter.outcome?.trim().toLowerCase();
    const toolQ = filter.tool?.trim().toLowerCase();
    const serverQ = filter.server?.trim().toLowerCase();
    const categoryQ = filter.category?.trim().toLowerCase();
    const searchQ = filter.search?.trim().toLowerCase();
    const fromMs = parseIsoMs(filter.from);
    const toMs = parseIsoMs(filter.to);

    return this.visibleEvents(includeDemo, includeFixtures).filter((event) => {
      const classified = classifyAuditEvent(event);

      if (scope === 'business' && classified.eventKind === 'protocol') return false;
      if (scope === 'protocol' && classified.eventKind !== 'protocol') return false;

      if (botQ && botQ !== 'all') {
        if ((event.bot || '').trim().toLowerCase() !== botQ) return false;
      }

      if (hostQ) {
        const callerMatch =
          event.host.toLowerCase().includes(hostQ) ||
          (event.bot && event.bot.toLowerCase().includes(hostQ)) ||
          (event.clientName && event.clientName.toLowerCase().includes(hostQ));
        if (!callerMatch) return false;
      }

      if (outcomeQ && outcomeQ !== 'all' && event.outcome.toLowerCase() !== outcomeQ) return false;

      if (serverQ && serverQ !== 'all') {
        const target = (event.targetServer || '').trim().toLowerCase();
        if (serverQ === 'gateway') {
          if (target !== 'gateway' && !isGatewayHost(event.host)) return false;
        } else if (target !== serverQ) {
          return false;
        }
      }

      if (categoryQ && categoryQ !== 'all') {
        if (classified.category !== categoryQ) return false;
      }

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
          classified.category,
          classified.categoryMeta.label,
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

  static computeFacets(events: AuditRpcEvent[]): AuditQueryFacets {
    const bots = new Set<string>();
    const hosts = new Set<string>();
    const servers = new Set<string>();
    const categoryCounts = new Map<AuditCapabilityCategory, number>();

    let business = 0;
    let protocol = 0;
    let gateway = 0;

    for (const event of events) {
      if (event.bot) bots.add(event.bot);
      if (event.host && !isGatewayHost(event.host)) hosts.add(event.host);
      if (event.targetServer) servers.add(event.targetServer);
      if (isGatewayHost(event.host)) servers.add('gateway');

      const classified = classifyAuditEvent(event);
      if (classified.eventKind === 'business') business += 1;
      else if (classified.eventKind === 'protocol') protocol += 1;
      else gateway += 1;

      categoryCounts.set(classified.category, (categoryCounts.get(classified.category) ?? 0) + 1);
    }

    const categories = AUDIT_CATEGORY_ORDER
      .map((key) => ({
        key,
        label: AUDIT_CATEGORY_META[key].label,
        count: categoryCounts.get(key) ?? 0,
      }))
      .filter((item) => item.count > 0);

    return {
      bots: Array.from(bots).sort((a, b) => a.localeCompare(b)),
      hosts: Array.from(hosts).sort((a, b) => a.localeCompare(b)),
      servers: Array.from(servers).sort((a, b) => a.localeCompare(b)),
      categories,
      counts: {
        total: events.length,
        business,
        protocol,
        gateway,
      },
    };
  }

  query(filter: AuditQueryFilter = {}): AuditQueryResponse {
    const includeDemo = Boolean(filter.includeDemo);
    const includeFixtures = filter.includeFixtures !== false;
    const allVisible = this.visibleEvents(includeDemo, includeFixtures);
    const facets = AuditStore.computeFacets(allVisible);

    const matched = this.filterEvents(filter);
    const total = matched.length;
    const offset = Math.max(0, Number.isFinite(filter.offset) ? Number(filter.offset) : 0);
    const limit = Math.min(500, Math.max(1, Number.isFinite(filter.limit) ? Number(filter.limit) : 100));
    const entries = matched.slice(offset, offset + limit);
    const { summary, callers } = AuditStore.aggregate(matched);
    return { entries, total, summary, callers, facets };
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
        businessCalls: number;
        protocolCalls: number;
        okCount: number;
        blockedCount: number;
        errorCount: number;
        redactedCount: number;
        pendingApprovalCount: number;
        latencySum: number;
        lastSeenAt: string;
        lastBusinessToolName?: string;
        lastProtocolToolName?: string;
        recentBusinessTools: string[];
        recentProtocolTools: string[];
      }
    >();

    let businessCalls = 0;
    let protocolCalls = 0;
    let gatewayEvents = 0;
    let okCount = 0;
    let blockedCount = 0;
    let errorCount = 0;
    let redactedCount = 0;
    let pendingApprovalCount = 0;
    let latencySum = 0;

    for (const event of events) {
      const kind = classifyEventKind(event);
      if (kind === 'business') businessCalls += 1;
      else if (kind === 'protocol') protocolCalls += 1;
      else gatewayEvents += 1;

      latencySum += Number.isFinite(event.latencyMs) ? event.latencyMs : 0;
      const outcome: AuditOutcome = event.outcome;
      if (outcome === 'ok' || outcome === 'trusted') okCount += 1;
      else if (outcome === 'blocked') blockedCount += 1;
      else if (outcome === 'redacted') redactedCount += 1;
      else if (outcome === 'pending_approval') pendingApprovalCount += 1;
      else if (outcome === 'error') errorCount += 1;

      if (isGatewayHost(event.host)) {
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
          businessCalls: 0,
          protocolCalls: 0,
          okCount: 0,
          blockedCount: 0,
          errorCount: 0,
          redactedCount: 0,
          pendingApprovalCount: 0,
          latencySum: 0,
          lastSeenAt: event.timestamp,
          recentBusinessTools: [],
          recentProtocolTools: [],
        };
        callerMap.set(key, entry);
      }
      entry.totalCalls += 1;
      if (kind === 'business') entry.businessCalls += 1;
      else if (kind === 'protocol') entry.protocolCalls += 1;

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
        if (kind === 'business') {
          if (!entry.lastBusinessToolName) entry.lastBusinessToolName = toolLabel;
          if (!entry.recentBusinessTools.includes(toolLabel) && entry.recentBusinessTools.length < 6) {
            entry.recentBusinessTools.push(toolLabel);
          }
        } else if (kind === 'protocol') {
          if (!entry.lastProtocolToolName) entry.lastProtocolToolName = toolLabel;
          if (!entry.recentProtocolTools.includes(toolLabel) && entry.recentProtocolTools.length < 6) {
            entry.recentProtocolTools.push(toolLabel);
          }
        }
      }
    }

    const callers: AuditAgentSummary[] = Array.from(callerMap.entries()).map(([callerKey, item]) => {
      const lastToolName = item.lastBusinessToolName || item.lastProtocolToolName;
      const recentTools =
        item.recentBusinessTools.length > 0 ? item.recentBusinessTools : item.recentProtocolTools;
      return {
        callerKey,
        host: item.host,
        ...(item.clientName ? { clientName: item.clientName } : {}),
        ...(item.bot ? { bot: item.bot } : {}),
        ...(item.transport ? { transport: item.transport } : {}),
        totalCalls: item.totalCalls,
        businessCalls: item.businessCalls,
        protocolCalls: item.protocolCalls,
        okCount: item.okCount,
        blockedCount: item.blockedCount,
        errorCount: item.errorCount,
        redactedCount: item.redactedCount,
        pendingApprovalCount: item.pendingApprovalCount,
        avgLatencyMs: item.totalCalls > 0 ? Math.round(item.latencySum / item.totalCalls) : 0,
        lastSeenAt: item.lastSeenAt,
        ...(lastToolName ? { lastToolName } : {}),
        ...(item.lastBusinessToolName ? { lastBusinessToolName: item.lastBusinessToolName } : {}),
        recentTools,
      };
    });

    const totalCalls = events.length;
    return {
      summary: {
        totalCalls,
        businessCalls,
        protocolCalls,
        gatewayEvents,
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
        'eventKind',
        'category',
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
      const rows = entries.map((e) => {
        const classified = classifyAuditEvent(e);
        return [
          e.id,
          e.correlationId || '',
          e.timestamp,
          e.host,
          e.clientName || '',
          e.bot || '',
          e.sessionId || '',
          e.transport || '',
          classified.eventKind,
          classified.category,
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
          .join(',');
      });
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
