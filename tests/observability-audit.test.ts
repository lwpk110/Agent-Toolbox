import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { AuditStore } from '../src/server/auditStore';
import { classifyAuditEvent } from '../src/lib/auditClassification';
import { GatewayStore } from '../src/server/gatewayStore';
import { createMcpHandler } from '../src/server/mcpHandler';
import {
  filterVisibleCallers,
  formatAuditHostLabel,
  getAuditOutcomeBadge,
} from '../src/components/observabilityHelpers';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'observability-audit-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStore(showDemo = false): { store: GatewayStore; dir: string; dataFile: string; auditLogFile: string } {
  const dir = makeTempDir();
  const dataFile = path.join(dir, 'gateway-state.json');
  const lockFile = path.join(dir, 'toolbox.lock.json');
  const auditLogFile = path.join(dir, 'audit-logs.jsonl');
  const store = new GatewayStore({ dataFile, lockFile, auditLogFile });
  store.setVisibility({ showDemo, showFixtures: false });
  return { store, dir, dataFile, auditLogFile };
}

async function getFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  child.kill('SIGTERM');
  await exited;
}

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 150));
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Observability & Structured Audit Logging', () => {
  test('records structured audit entries for initialize, tools/list, knowledge, skill, and errors with caller attribution', async () => {
    const { store, auditLogFile } = makeStore(false);
    const handler = createMcpHandler(store);

    // 1. initialize with caller attribution
    const initRes = await handler(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          clientInfo: { name: 'codex-agent', version: '1.0.0' },
          capabilities: {},
        },
      },
      {
        hostName: 'Codex CLI',
        clientName: 'codex-agent',
        bot: 'deploy-bot',
        transport: 'stdio',
        sessionId: 'sess-123',
        correlationId: 'trace-init-001',
      }
    );
    expect(initRes.result.serverInfo.name).toBe('agent-toolbox');

    // 2. tools/list
    await handler(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      {
        hostName: 'Codex CLI',
        clientName: 'codex-agent',
        bot: 'deploy-bot',
        transport: 'stdio',
        sessionId: 'sess-123',
      }
    );

    // 3. Knowledge remember + search
    const remRes = await handler(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'toolbox__remember',
          arguments: { topic: 'audit-test-topic', content: 'Always route agents through Agent-Toolbox.' },
        },
      },
      {
        hostName: 'Codex CLI',
        clientName: 'codex-agent',
        bot: 'deploy-bot',
        transport: 'stdio',
        sessionId: 'sess-123',
        correlationId: 'trace-remember-001',
      }
    );
    expect(remRes.error).toBeUndefined();

    const searchRes = await handler(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'toolbox__search_knowledge',
          arguments: { query: 'Agent-Toolbox' },
        },
      },
      {
        hostName: 'Claude Code',
        clientName: 'claude-code',
        transport: 'http',
        sessionId: 'sess-456',
      }
    );
    expect(searchRes.error).toBeUndefined();

    // 4. Skill load error (unknown skill -> error outcome)
    const errRes = await handler(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'toolbox__load_skill',
          arguments: { skillId: 'non-existent-skill' },
        },
      },
      {
        hostName: 'Claude Code',
        clientName: 'claude-code',
        transport: 'http',
        sessionId: 'sess-456',
      }
    );
    expect(errRes.error).toBeDefined();

    const queried = store.queryAuditLogs({});
    expect(queried.total).toBe(5);
    expect(queried.summary.totalCalls).toBe(5);
    expect(queried.summary.activeCallers).toBe(2);
    expect(queried.callers.map((c) => c.host).sort()).toEqual(['Claude Code', 'Codex CLI']);

    const codexCaller = queried.callers.find((c) => c.host === 'Codex CLI')!;
    expect(codexCaller.bot).toBe('deploy-bot');
    expect(codexCaller.transport).toBe('stdio');
    expect(codexCaller.totalCalls).toBe(3);
    expect(codexCaller.okCount).toBe(3);

    const claudeCaller = queried.callers.find((c) => c.host === 'Claude Code')!;
    expect(claudeCaller.transport).toBe('http');
    expect(claudeCaller.totalCalls).toBe(2);
    expect(claudeCaller.okCount).toBe(1);
    expect(claudeCaller.errorCount).toBe(1);

    const rememberLog = queried.entries.find((e) => e.correlationId === 'trace-remember-001')!;
    expect(rememberLog.metaTool).toBe('toolbox__remember');
    expect(rememberLog.targetServer).toBe('knowledge');
    expect(rememberLog.outcome).toBe('ok');
    expect(rememberLog.transport).toBe('stdio');
    expect(rememberLog.bot).toBe('deploy-bot');

    // Persisted on disk in JSONL
    expect(fs.existsSync(auditLogFile)).toBe(true);
    const lines = fs.readFileSync(auditLogFile, 'utf8').trim().split('\n');
    expect(lines.length).toBe(5);
  });

  test('persists real audit logs across store reload and enforces bounded retention', () => {
    const dir = makeTempDir();
    const auditLogFile = path.join(dir, 'audit-logs.jsonl');
    const store1 = new AuditStore({ logFile: auditLogFile, maxEvents: 50 });

    for (let i = 0; i < 65; i++) {
      store1.append({
        origin: 'real',
        id: `evt-${i}`,
        correlationId: `corr-${i}`,
        timestamp: new Date(Date.now() + i * 1000).toISOString(),
        host: 'Codex CLI',
        method: 'toolbox__search_knowledge',
        toolName: 'toolbox__search_knowledge',
        outcome: 'ok',
        latencyMs: 5,
        requestPayload: {},
        responsePayload: {},
      });
    }

    const store2 = new AuditStore({ logFile: auditLogFile, maxEvents: 50 });
    const all = store2.getAll(false);
    expect(all.length).toBe(50);
    expect(all[0].id).toBe('evt-64');
    expect(all[49].id).toBe('evt-15');
  });

  test('redacts secrets in persisted and exported audit logs and isolates demo entries when showDemo is off', async () => {
    const { store, auditLogFile } = makeStore(false);
    const secretVal = 'secret-pat-observability-987654';
    store.setVaultSecret('AUDIT_TEST_TOKEN', secretVal);

    const handler = createMcpHandler(store);
    // Blocked call with secret in arguments
    const blockedRes = await handler(
      {
        jsonrpc: '2.0',
        id: 'sec-1',
        method: 'tools/call',
        params: {
          name: 'toolbox__search_knowledge',
          arguments: { query: `token=${secretVal}` },
        },
      },
      { hostName: 'Codex CLI', transport: 'stdio' }
    );
    expect(blockedRes.error?.code).toBe(-32007);

    // Ensure secret never appears on disk or in any export format
    const rawDisk = fs.readFileSync(auditLogFile, 'utf8');
    expect(rawDisk).not.toContain(secretVal);
    expect(rawDisk).toContain('[REDACTED_BY_TOOLBOX]');

    for (const fmt of ['json', 'jsonl', 'csv'] as const) {
      const exported = store.exportAuditLogs({}, fmt);
      expect(exported.count).toBe(1);
      expect(exported.content).not.toContain(secretVal);
      expect(exported.content).toContain('[REDACTED_BY_TOOLBOX]');
    }

    // Enable demo temporarily to generate a demo event, then turn demo off
    store.setVisibility({ showDemo: true });
    store.executeRpc({ hostName: 'Codex CLI', stepIndex: 0 });
    expect(store.queryAuditLogs({}).total).toBe(2);

    store.setVisibility({ showDemo: false });
    const realOnly = store.queryAuditLogs({});
    expect(realOnly.total).toBe(1);
    expect(realOnly.entries.every((e) => e.origin !== 'demo')).toBe(true);
    const exportedRealOnly = store.exportAuditLogs({}, 'json');
    expect(exportedRealOnly.count).toBe(1);
    expect(exportedRealOnly.content).not.toContain('"origin": "demo"');
  });

  test('exposes authenticated /api/v1/audit and /api/v1/audit/export endpoints with HTTP caller attribution', async () => {
    const dir = makeTempDir('toolbox-audit-http-');
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = crypto.randomUUID();

    const child = spawn('node', ['--import', 'tsx/esm', 'server.ts', '--production'], {
      env: {
        ...process.env,
        PORT: String(port),
        TOOLBOX_MCP_TOKEN: token,
        TOOLBOX_HOME: dir,
        TOOLBOX_DATA_FILE: path.join(dir, 'state.json'),
        TOOLBOX_LOCK_FILE: path.join(dir, 'toolbox.lock.json'),
        TOOLBOX_AUDIT_LOG_FILE: path.join(dir, 'audit-logs.jsonl'),
        TOOLBOX_DEMO_DATA: 'off',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      let ready = false;
      for (let i = 0; i < 80; i++) {
        try {
          if ((await fetch(`${baseUrl}/health`)).ok) {
            ready = true;
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(ready).toBe(true);

      // 1. Unauthenticated /api/v1/audit is rejected
      const unauthRes = await fetch(`${baseUrl}/api/v1/audit`);
      expect(unauthRes.status).toBe(401);

      // 2. Make an MCP initialize + tools/call with caller headers
      const initRes = await fetch(`${baseUrl}/api/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'X-Toolbox-Host': 'codex',
          'X-Toolbox-Bot': 'qa-bot',
          'X-Toolbox-Transport': 'stdio',
          'X-Correlation-Id': 'http-trace-101',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            clientInfo: { name: 'codex-cli', version: '1.0' },
            capabilities: {},
          },
        }),
      });
      expect(initRes.status).toBe(200);
      const sessionId = initRes.headers.get('mcp-session-id');
      expect(Boolean(sessionId)).toBe(true);

      const callRes = await fetch(`${baseUrl}/api/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Mcp-Session-Id': sessionId!,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'toolbox__search_knowledge',
            arguments: { query: 'gateway' },
          },
        }),
      });
      expect(callRes.status).toBe(200);

      // 3. Log in to console
      const loginRes = await fetch(`${baseUrl}/console/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({ credential: token }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get('set-cookie')!.split(';')[0];

      // 4. Query /api/v1/audit
      const auditRes = await fetch(`${baseUrl}/api/v1/audit?host=Codex`, {
        headers: { Cookie: cookie, Origin: baseUrl },
      });
      expect(auditRes.status).toBe(200);
      const auditBody = (await auditRes.json()) as { ok: boolean; data: any };
      expect(auditBody.ok).toBe(true);
      expect(auditBody.data.total).toBe(2);
      expect(auditBody.data.callers[0].bot).toBe('qa-bot');
      expect(auditBody.data.callers[0].transport).toBe('stdio');

      // 5. Export JSON, JSONL, CSV
      const jsonExport = await fetch(`${baseUrl}/api/v1/audit/export?format=json`, {
        headers: { Cookie: cookie, Origin: baseUrl },
      });
      expect(jsonExport.status).toBe(200);
      expect(jsonExport.headers.get('content-disposition')).toContain('.json');
      const parsedJson = await jsonExport.json();
      expect(parsedJson.total).toBe(2);

      const jsonlExport = await fetch(`${baseUrl}/api/v1/audit/export?format=jsonl`, {
        headers: { Cookie: cookie, Origin: baseUrl },
      });
      expect(jsonlExport.status).toBe(200);
      const jsonlLines = (await jsonlExport.text()).trim().split('\n');
      expect(jsonlLines.length).toBe(2);

      const csvExport = await fetch(`${baseUrl}/api/v1/audit/export?format=csv`, {
        headers: { Cookie: cookie, Origin: baseUrl },
      });
      expect(csvExport.status).toBe(200);
      const csvText = await csvExport.text();
      expect(csvText.split('\n')[0]).toContain('correlationId');
      expect(csvText).toContain('qa-bot');

      // 6. New multi-dimensional query & export filters (scope, bot, category)
      const bizOnlyRes = await fetch(`${baseUrl}/api/v1/audit?scope=business&bot=qa-bot`, {
        headers: { Cookie: cookie, Origin: baseUrl },
      });
      expect(bizOnlyRes.status).toBe(200);
      const bizBody = (await bizOnlyRes.json()) as { ok: boolean; data: any };
      expect(bizBody.data.total).toBe(1);
      expect(bizBody.data.entries[0].metaTool).toBe('toolbox__search_knowledge');
      expect(bizBody.data.facets.bots).toContain('qa-bot');
      expect(bizBody.data.facets.counts.business).toBe(1);
      expect(bizBody.data.facets.counts.protocol).toBe(1);

      const protoOnlyRes = await fetch(`${baseUrl}/api/v1/audit?scope=protocol&bot=qa-bot`, {
        headers: { Cookie: cookie, Origin: baseUrl },
      });
      const protoBody = (await protoOnlyRes.json()) as { ok: boolean; data: any };
      expect(protoBody.data.total).toBe(1);
      expect(protoBody.data.entries[0].method).toBe('initialize');

      const bizExportRes = await fetch(`${baseUrl}/api/v1/audit/export?format=json&scope=business&category=knowledge`, {
        headers: { Cookie: cookie, Origin: baseUrl },
      });
      expect(bizExportRes.status).toBe(200);
      const bizExported = await bizExportRes.json();
      expect(bizExported.total).toBe(1);
    } finally {
      await stopChild(child);
    }
  });

  test('excludes internal gateway host from callers aggregation while preserving audit entries', () => {
    const dir = makeTempDir();
    const auditStore = new AuditStore({ logFile: path.join(dir, 'audit-logs.jsonl') });

    auditStore.append({
      origin: 'real',
      id: 'evt-agent-1',
      timestamp: new Date().toISOString(),
      host: 'Codex CLI',
      transport: 'stdio',
      method: 'tools/call',
      toolName: 'toolbox__search_knowledge',
      outcome: 'ok',
      latencyMs: 12,
      requestPayload: {},
      responsePayload: {},
    });

    auditStore.append({
      origin: 'real',
      id: 'evt-gw-1',
      timestamp: new Date().toISOString(),
      host: 'gateway',
      method: 'downstream/failure',
      targetServer: 'demo-downstream',
      outcome: 'error',
      latencyMs: 0,
      requestPayload: { serverId: 'demo-downstream', event: 'failure' },
      responsePayload: { error: 'connection refused' },
    });

    auditStore.append({
      origin: 'real',
      id: 'evt-gw-2',
      timestamp: new Date().toISOString(),
      host: 'gateway',
      method: 'downstream/circuit_open',
      targetServer: 'demo-downstream',
      outcome: 'blocked',
      latencyMs: 0,
      requestPayload: { serverId: 'demo-downstream', event: 'circuit_open' },
      responsePayload: { error: 'circuit open' },
    });

    const queried = auditStore.query();
    expect(queried.total).toBe(3);
    expect(queried.entries.some((e) => e.host === 'gateway')).toBe(true);
    expect(queried.callers.map((c) => c.host)).toEqual(['Codex CLI']);
    expect(queried.summary.activeCallers).toBe(1);
    expect(queried.summary.errorCount).toBe(1);
    expect(queried.summary.blockedCount).toBe(1);
  });

  test('formats gateway host labels, filters callers, and maps downstream health outcomes clearly', () => {
    expect(formatAuditHostLabel('gateway')).toBe('网关内部');
    expect(formatAuditHostLabel('gateway', true)).toBe('网关内部 (gateway)');
    expect(formatAuditHostLabel('Codex CLI')).toBe('Codex CLI');

    const filtered = filterVisibleCallers([
      {
        callerKey: 'gateway',
        host: 'gateway',
        totalCalls: 4,
        businessCalls: 0,
        protocolCalls: 0,
        okCount: 2,
        blockedCount: 1,
        errorCount: 1,
        redactedCount: 0,
        pendingApprovalCount: 0,
        avgLatencyMs: 0,
        lastSeenAt: new Date().toISOString(),
        recentTools: ['downstream/failure'],
      },
      {
        callerKey: 'Codex CLI',
        host: 'Codex CLI',
        totalCalls: 2,
        businessCalls: 2,
        protocolCalls: 0,
        okCount: 2,
        blockedCount: 0,
        errorCount: 0,
        redactedCount: 0,
        pendingApprovalCount: 0,
        avgLatencyMs: 5,
        lastSeenAt: new Date().toISOString(),
        recentTools: ['toolbox__search_knowledge'],
      },
    ]);
    expect(filtered.map((c) => c.host)).toEqual(['Codex CLI']);

    expect(getAuditOutcomeBadge({ method: 'downstream/failure', outcome: 'blocked' })).toEqual({
      label: '下游异常',
      cls: 'tag bad',
    });
    expect(getAuditOutcomeBadge({ method: 'downstream/failure', outcome: 'error' })).toEqual({
      label: '下游异常',
      cls: 'tag bad',
    });
    expect(getAuditOutcomeBadge({ method: 'downstream/circuit_open', outcome: 'blocked' })).toEqual({
      label: '已熔断',
      cls: 'tag bad',
    });
    expect(getAuditOutcomeBadge({ method: 'downstream/restart_attempt', outcome: 'ok' })).toEqual({
      label: '尝试重启',
      cls: 'tag warn',
    });
    expect(getAuditOutcomeBadge({ method: 'downstream/circuit_half_open', outcome: 'ok' })).toEqual({
      label: '半开探测',
      cls: 'tag info',
    });
    expect(getAuditOutcomeBadge({ method: 'downstream/circuit_closed', outcome: 'ok' })).toEqual({
      label: '熔断关闭',
      cls: 'tag ok',
    });
    expect(getAuditOutcomeBadge({ method: 'downstream/recovered', outcome: 'ok' })).toEqual({
      label: '已恢复',
      cls: 'tag ok',
    });
    expect(getAuditOutcomeBadge({ method: 'tools/call', outcome: 'blocked' })).toEqual({
      label: '已拦截',
      cls: 'tag bad',
    });
    expect(getAuditOutcomeBadge({ method: 'tools/call', outcome: 'ok' })).toEqual({
      label: '成功',
      cls: 'tag ok',
    });
  });

  test('protects business tools/call records from high-volume tools/list protocol polling across memory and disk reload', () => {
    const dir = makeTempDir();
    const auditLogFile = path.join(dir, 'audit-logs.jsonl');
    const store1 = new AuditStore({ logFile: auditLogFile, maxEvents: 50, maxProtocolEvents: 15 });

    const baseMs = Date.now();
    // Record 5 real business calls first
    for (let i = 0; i < 5; i++) {
      store1.append({
        origin: 'real',
        id: `biz-${i}`,
        correlationId: `trace-biz-${i}`,
        timestamp: new Date(baseMs + i * 100).toISOString(),
        host: 'Codex CLI',
        bot: 'agent-toolbox',
        method: 'tools/call',
        rpcMethod: 'tools/call',
        metaTool: 'toolbox__call_tool',
        targetServer: 'io_github_github_github_mcp_server',
        toolName: 'io_github_github_github_mcp_server__list_issues',
        outcome: 'ok',
        latencyMs: 25,
        requestPayload: {},
        responsePayload: {},
      });
    }

    // Flood with 120 protocol polling events (exceeding maxEvents=50)
    for (let i = 0; i < 120; i++) {
      store1.append({
        origin: 'real',
        id: `proto-${i}`,
        correlationId: `trace-proto-${i}`,
        timestamp: new Date(baseMs + 10_000 + i * 10).toISOString(),
        host: 'Codex CLI',
        bot: 'agent-toolbox',
        method: i % 3 === 0 ? 'initialize' : i % 3 === 1 ? 'ping' : 'tools/list',
        rpcMethod: i % 3 === 0 ? 'initialize' : i % 3 === 1 ? 'ping' : 'tools/list',
        outcome: 'ok',
        latencyMs: 2,
        requestPayload: {},
        responsePayload: {},
      });
    }

    const bizInMem = store1.query({ scope: 'business' });
    expect(bizInMem.total).toBe(5);
    expect(bizInMem.entries.map((e) => e.id)).toEqual(['biz-4', 'biz-3', 'biz-2', 'biz-1', 'biz-0']);

    const protoInMem = store1.query({ scope: 'protocol' });
    expect(protoInMem.total).toBe(15);

    // Reload from disk and verify business calls were NOT evicted by protocol polling
    const store2 = new AuditStore({ logFile: auditLogFile, maxEvents: 50, maxProtocolEvents: 15 });
    const bizReloaded = store2.query({ scope: 'business' });
    expect(bizReloaded.total).toBe(5);
    expect(bizReloaded.entries.map((e) => e.id)).toEqual(['biz-4', 'biz-3', 'biz-2', 'biz-1', 'biz-0']);
  });

  test('classifies capability categories and supports multi-dimensional filtering, facets, and caller prioritization', () => {
    const dir = makeTempDir();
    const auditStore = new AuditStore({ logFile: path.join(dir, 'audit-logs.jsonl') });
    const now = Date.now();

    const events = [
      {
        id: 'e-github',
        bot: 'agent-toolbox',
        host: 'Codex CLI',
        method: 'tools/call',
        rpcMethod: 'tools/call',
        metaTool: 'toolbox__call_tool',
        targetServer: 'io_github_github_github_mcp_server',
        toolName: 'io_github_github_github_mcp_server__get_issue',
        outcome: 'ok' as const,
      },
      {
        id: 'e-remember',
        bot: 'ai-web-free',
        host: 'Claude Code',
        method: 'toolbox__remember',
        rpcMethod: 'tools/call',
        metaTool: 'toolbox__remember',
        targetServer: 'knowledge',
        outcome: 'ok' as const,
      },
      {
        id: 'e-mem-search',
        bot: 'ai-web-free',
        host: 'Claude Code',
        method: 'toolbox__search_knowledge',
        rpcMethod: 'tools/call',
        metaTool: 'toolbox__search_knowledge',
        targetServer: 'knowledge',
        outcome: 'ok' as const,
        requestPayload: { params: { arguments: { query: 'deploy', includeMemory: true } } },
        responsePayload: { result: { memories: [{ topic: 'deploy' }], knowledge: [] } },
      },
      {
        id: 'e-kb-search',
        bot: 'orca-expert',
        host: 'Codex CLI',
        method: 'toolbox__search_knowledge',
        rpcMethod: 'tools/call',
        metaTool: 'toolbox__search_knowledge',
        targetServer: 'knowledge',
        outcome: 'ok' as const,
        requestPayload: { params: { arguments: { query: 'adr', includeMemory: false } } },
        responsePayload: { result: { knowledge: [{ title: 'ADR-001' }] } },
      },
      {
        id: 'e-skill',
        bot: 'orca-expert',
        host: 'Codex CLI',
        method: 'toolbox__load_skill',
        rpcMethod: 'tools/call',
        metaTool: 'toolbox__load_skill',
        targetServer: 'skills',
        outcome: 'ok' as const,
      },
      {
        id: 'e-meta',
        bot: 'orca-expert',
        host: 'Codex CLI',
        method: 'toolbox__discover_capabilities',
        rpcMethod: 'tools/call',
        metaTool: 'toolbox__discover_capabilities',
        targetServer: 'gateway',
        outcome: 'ok' as const,
      },
      {
        id: 'e-downstream',
        bot: 'agent-toolbox',
        host: 'Codex CLI',
        method: 'tools/call',
        rpcMethod: 'tools/call',
        metaTool: 'toolbox__call_tool',
        targetServer: 'postgres-prod',
        toolName: 'postgres-prod__query',
        outcome: 'redacted' as const,
      },
      {
        id: 'e-proto-list',
        bot: 'orca-expert',
        host: 'Codex CLI',
        method: 'tools/list',
        rpcMethod: 'tools/list',
        outcome: 'ok' as const,
      },
      {
        id: 'e-proto-notif',
        bot: 'only-poller-bot',
        host: 'Codex CLI',
        method: 'notifications/initialized',
        rpcMethod: 'notifications/initialized',
        outcome: 'ok' as const,
      },
      {
        id: 'e-gw',
        host: 'gateway',
        method: 'downstream/circuit_open',
        targetServer: 'postgres-prod',
        outcome: 'blocked' as const,
      },
    ];

    events.forEach((item, idx) => {
      auditStore.append({
        origin: 'real',
        timestamp: new Date(now + idx * 1000).toISOString(),
        latencyMs: 10 + idx,
        requestPayload: item.requestPayload ?? {},
        responsePayload: item.responsePayload ?? {},
        ...item,
      });
    });

    expect(classifyAuditEvent(auditStore.getAll().find((e) => e.id === 'e-github')!).category).toBe('github_mcp');
    expect(classifyAuditEvent(auditStore.getAll().find((e) => e.id === 'e-remember')!).category).toBe('memory');
    expect(classifyAuditEvent(auditStore.getAll().find((e) => e.id === 'e-mem-search')!).category).toBe('memory');
    expect(classifyAuditEvent(auditStore.getAll().find((e) => e.id === 'e-kb-search')!).category).toBe('knowledge');
    expect(classifyAuditEvent(auditStore.getAll().find((e) => e.id === 'e-skill')!).category).toBe('skill');
    expect(classifyAuditEvent(auditStore.getAll().find((e) => e.id === 'e-meta')!).category).toBe('meta');
    expect(classifyAuditEvent(auditStore.getAll().find((e) => e.id === 'e-downstream')!).category).toBe('downstream');
    expect(classifyAuditEvent(auditStore.getAll().find((e) => e.id === 'e-proto-list')!).category).toBe('protocol');
    expect(classifyAuditEvent(auditStore.getAll().find((e) => e.id === 'e-proto-notif')!).category).toBe('protocol');
    expect(classifyAuditEvent(auditStore.getAll().find((e) => e.id === 'e-gw')!).category).toBe('gateway');

    // Business-only scope excludes protocol polling but keeps business + gateway
    const biz = auditStore.query({ scope: 'business' });
    expect(biz.total).toBe(8);
    expect(biz.facets?.counts).toEqual({ total: 10, business: 7, protocol: 2, gateway: 1 });
    expect(biz.facets?.bots).toEqual(['agent-toolbox', 'ai-web-free', 'only-poller-bot', 'orca-expert']);

    // Filter by bot + category
    const memByAiWeb = auditStore.query({ scope: 'business', bot: 'ai-web-free', category: 'memory' });
    expect(memByAiWeb.total).toBe(2);

    // Exact targetServer filter (including gateway)
    const gwServer = auditStore.query({ scope: 'business', server: 'gateway' });
    expect(gwServer.total).toBe(2); // e-meta (targetServer: gateway) + e-gw (host: gateway)

    const ghServer = auditStore.query({ scope: 'business', server: 'io_github_github_github_mcp_server' });
    expect(ghServer.total).toBe(1);
    expect(ghServer.entries[0].id).toBe('e-github');

    // Callers aggregation distinguishes businessCalls vs protocolCalls & prioritizes business tools
    const allRes = auditStore.query({ scope: 'all' });
    const orcaCaller = allRes.callers.find((c) => c.bot === 'orca-expert')!;
    expect(orcaCaller.businessCalls).toBe(3);
    expect(orcaCaller.protocolCalls).toBe(1);
    expect(orcaCaller.lastBusinessToolName).toBe('toolbox__discover_capabilities');
    expect(orcaCaller.lastToolName).toBe('toolbox__discover_capabilities');
    expect(orcaCaller.recentTools).not.toContain('tools/list');

    const pollerCaller = allRes.callers.find((c) => c.bot === 'only-poller-bot')!;
    expect(pollerCaller.businessCalls).toBe(0);
    expect(pollerCaller.protocolCalls).toBe(1);
    expect(pollerCaller.lastBusinessToolName).toBeUndefined();
    expect(pollerCaller.lastToolName).toBe('notifications/initialized');
  });
});
