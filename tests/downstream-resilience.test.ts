import { afterEach, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { backoffDelay, CircuitBreaker, resilienceOptionsFromEnv } from '../src/server/downstreamHealth';
import { DownstreamPool } from '../src/server/downstreamPool';
import type { McpServer } from '../src/types/toolbox';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const errorOf = (fn: () => unknown) => { try { fn(); return ''; } catch (error) { return (error as Error).message; } };
const rejectionOf = async (promise: Promise<unknown>) => { try { await promise; return ''; } catch (error) { return (error as Error).message; } };
const inner = (response: any) => JSON.parse(JSON.parse(response.result.content[0].text).content[0].text);

const resilienceEnv = {
  TOOLBOX_DEMO_DATA: 'off',
  TOOLBOX_DOWNSTREAM_TIMEOUT_MS: '1500',
  TOOLBOX_DOWNSTREAM_BACKOFF_BASE_MS: '150',
  TOOLBOX_DOWNSTREAM_BACKOFF_MAX_MS: '1000',
  TOOLBOX_DOWNSTREAM_BACKOFF_JITTER: '0',
  TOOLBOX_DOWNSTREAM_CIRCUIT_THRESHOLD: '3',
  TOOLBOX_DOWNSTREAM_CIRCUIT_COOLDOWN_MS: '700',
  TOOLBOX_DOWNSTREAM_HEALTH_INTERVAL_MS: '250',
  TOOLBOX_DOWNSTREAM_HEALTH_TIMEOUT_MS: '400',
};

async function runScenario(scenario: string, timeoutMs: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-resilience-'));
  dirs.push(dir);
  const resultFile = path.join(dir, 'result.json');
  await new Promise<void>((resolve, reject) => {
    const child = spawn('node', ['--import', 'tsx/esm', `tests/fixtures/${scenario}.ts`, resultFile], {
      env: { ...process.env, ...resilienceEnv, TOOLBOX_LOCK_FILE: path.join(dir, 'toolbox.lock.json') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stdout.on('data', b => { logs += String(b); });
    child.stderr.on('data', b => { logs += String(b); });
    child.on('error', reject);
    const timer = setTimeout(() => { child.kill(); reject(new Error(`Scenario timeout: ${logs}`)); }, timeoutMs);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0 && !signal) resolve();
      else reject(new Error(`Scenario failed (${code}, ${signal}): ${logs}`));
    });
  });
  return JSON.parse(fs.readFileSync(resultFile, 'utf8'));
}

test('backoff grows exponentially, is capped, and jitter only adds delay', () => {
  const opts = { ...resilienceOptionsFromEnv(), backoffBaseMs: 100, backoffMaxMs: 1000, jitter: 0 };
  expect([1, 2, 3, 4, 5, 6].map(n => backoffDelay(n, opts))).toEqual([100, 200, 400, 800, 1000, 1000]);
  const jittered = { ...opts, jitter: 0.5, random: () => 1 };
  expect(backoffDelay(2, jittered)).toBe(300);
  expect(backoffDelay(5, jittered)).toBe(1000);
});

test('circuit breaker opens at the threshold, allows exactly one half-open probe and closes on recovery', () => {
  const events: string[] = [];
  const opts = { ...resilienceOptionsFromEnv(), failureThreshold: 2, cooldownMs: 1000, jitter: 0, backoffBaseMs: 10 };
  const breaker = new CircuitBreaker('svc', () => opts, event => events.push(event.type));
  expect(breaker.admit()).toBe('pass');
  expect(breaker.recordFailure('boom', true, 0)).toBe(10);
  expect(breaker.recordFailure('boom', true, 0)).toBeUndefined();
  expect(breaker.state).toBe('open');
  expect(errorOf(() => breaker.admit(500))).toContain('circuit open after 2 consecutive failures');
  expect(breaker.admit(1000)).toBe('probe');
  expect(breaker.state).toBe('half_open');
  expect(errorOf(() => breaker.admit(1001))).toContain('half-open probe in progress');
  breaker.recovered(1234);
  expect(breaker.snapshot()).toMatchObject({ circuit: 'closed', consecutiveFailures: 0, pid: 1234 });
  expect(events).toEqual(['failure', 'failure', 'circuit_open', 'circuit_half_open', 'circuit_closed', 'recovered']);
});

test('real stdio downstream: crash triggers backoff restart with a new PID, repeated failures trip the circuit (fail fast, no demo data), half-open probe recovers, hung child is restarted, no orphans', async () => {
  const r = await runScenario('check-resilience', 40000);
  expect(r.error).toBeUndefined();
  expect(r.listed).toEqual(['resilient__whoami', 'resilient__crash']);
  expect(inner(r.first).source).toBe('real-downstream');

  // Crash: the in-flight call fails with -32006, the next one fails fast while the restart is pending.
  expect(r.crash.error.code).toBe(-32006);
  expect(r.duringRestart.response.error.code).toBe(-32006);
  expect(r.duringRestart.response.error.message).toContain('restarting');
  expect(r.duringRestart.ms < 500).toBe(true);
  expect(r.healthAfterCrash.circuit).toBe('closed');
  expect(r.healthAfterCrash.restarting).toBe(true);
  expect(typeof r.healthAfterCrash.nextRetryAt).toBe('string');

  // Auto-restart recovered the service in a new process.
  expect(r.recovered.error).toBeUndefined();
  expect(r.pids.pid2 === r.pids.pid1).toBe(false);
  expect(r.pids.pid2 === r.gatewayPid).toBe(false);
  expect(r.pids.pid1Alive).toBe(false);
  expect(r.healthAfterRecovery).toMatchObject({ circuit: 'closed', restartCount: 1, consecutiveFailures: 0, pid: r.pids.pid2 });

  // Restarts that cannot succeed open the circuit after the threshold.
  expect(r.openHealth.circuit).toBe('open');
  expect(r.openHealth.consecutiveFailures).toBe(3);
  expect(typeof r.openHealth.nextRetryAt).toBe('string');
  expect(r.openState).toBe('offline');
  expect(r.openCall.response.error.code).toBe(-32006);
  expect(r.openCall.response.error.message).toContain('circuit open');
  expect(r.openCall.response.error.data).toMatchObject({ serverId: 'resilient', circuit: 'open' });
  expect(r.openCall.response.result).toBeUndefined();
  expect(r.openCall.ms < 500).toBe(true);
  expect(/demo|sandbox/i.test(JSON.stringify(r.openCall.response))).toBe(false);
  expect(r.openList.ms < 1000).toBe(true);
  expect(r.openList.response.result.tools.some((t: any) => t.name === 'resilient__whoami')).toBe(true);

  // A half-open probe against the still-broken downstream re-opened the circuit.
  expect(r.reopenedHealth.circuit).toBe('open');
  expect(r.reopenedHealth.consecutiveFailures).toBeGreaterThan(3);

  // Healthy again: the half-open probe closed the circuit and calls reach a new real process.
  expect(r.healed.error).toBeUndefined();
  expect(inner(r.healed).source).toBe('real-downstream');
  expect(r.healedHealth).toMatchObject({ circuit: 'closed', consecutiveFailures: 0 });

  // Periodic ping found the hung process and restarted it.
  expect(r.afterHang.response.error).toBeUndefined();
  expect(inner(r.afterHang.response).pid === r.afterHang.hungPid).toBe(false);
  expect(r.afterHang.hungAlive).toBe(false);

  const methods = r.audit.map((e: any) => e.method);
  for (const method of ['downstream/failure', 'downstream/restart_attempt', 'downstream/recovered', 'downstream/circuit_open', 'downstream/circuit_half_open', 'downstream/circuit_closed']) {
    expect(methods).toContain(method);
  }
  expect(r.audit.every((e: any) => e.host === 'gateway' && e.serverId === 'resilient')).toBe(true);
  expect(r.audit.filter((e: any) => e.method === 'downstream/circuit_open').every((e: any) => e.outcome === 'blocked')).toBe(true);

  // Every spawned downstream process is gone after shutdown.
  expect(r.spawned.length).toBeGreaterThan(4);
  expect(r.leaked).toEqual([]);
}, 45000);

test('HTTP downstream: transport failures open the circuit, fail fast, and a half-open probe recovers', async () => {
  let healthy = false;
  let hits = 0;
  const httpServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      hits += 1;
      if (!healthy) { res.writeHead(503).end('down'); return; }
      const msg = JSON.parse(body || '{}');
      if (!('id' in msg)) { res.writeHead(202).end(); return; }
      const result = msg.method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'http-fixture', version: '1' } }
        : msg.method === 'tools/call' ? { content: [{ type: 'text', text: 'real-http' }] } : {};
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const port = (httpServer.address() as { port: number }).port;
  const pool = new DownstreamPool(() => ({ ...resilienceOptionsFromEnv(), failureThreshold: 2, cooldownMs: 200, healthTimeoutMs: 1000, jitter: 0 }));
  const events: string[] = [];
  pool.addHealthListener((_server, event) => events.push(event.type));
  const server = { id: 'remote', name: 'remote', protocol: 'http', commandOrUrl: `http://127.0.0.1:${port}/mcp`, allowPrivateNetwork: true,
    enabled: true, latencyMs: 0, state: 'ok', fingerprint: '', tools: [], resources: [], resourceTemplates: [], prompts: [] } as McpServer;
  try {
    expect(await rejectionOf(pool.callTool(server, 'x', {}, {}, {}))).toContain('HTTP 503');
    expect(await rejectionOf(pool.callTool(server, 'x', {}, {}, {}))).toContain('HTTP 503');
    expect(pool.health('remote')).toMatchObject({ circuit: 'open', consecutiveFailures: 2 });
    const before = hits;
    expect(await rejectionOf(pool.callTool(server, 'x', {}, {}, {}))).toContain('circuit open');
    expect(hits).toBe(before);
    healthy = true;
    await new Promise(r => setTimeout(r, 250));
    const result = await pool.callTool(server, 'x', {}, {}, {});
    expect(result.content[0].text).toBe('real-http');
    expect(pool.health('remote')).toMatchObject({ circuit: 'closed', consecutiveFailures: 0 });
    expect(events).toEqual(['failure', 'failure', 'circuit_open', 'circuit_half_open', 'restart_attempt', 'circuit_closed', 'recovered']);
  } finally {
    await pool.disconnectAll();
    await new Promise(resolve => httpServer.close(resolve));
  }
});
