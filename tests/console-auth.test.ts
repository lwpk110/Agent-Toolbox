import crypto from 'node:crypto';
import { afterEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

// Skip only when the execution sandbox explicitly forbids listening, not on test failures.
const canListen = await new Promise<boolean>((resolve, reject) => {
  // Node preserves the OS error code; Bun's net shim currently drops it.
  const script = `const s = require('node:net').createServer(); const fs = require('node:fs'); s.on('error', e => { fs.writeSync(1, JSON.stringify({ code: e.code })); }); s.listen(0, '127.0.0.1', () => s.close(() => fs.writeSync(1, '{}')));`;
  const child = spawn('node', ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', b => { output += String(b); });
  child.on('error', reject);
  child.on('exit', code => {
    try {
      if (code !== 0) throw new Error(`Network probe exited ${code}`);
      const result = JSON.parse(output);
      if (!result.code) resolve(true);
      else if (result.code === 'EPERM' || result.code === 'EACCES') resolve(false);
      else throw new Error(`Unexpected listen error: ${result.code}`);
    } catch (error) { reject(error); }
  });
});
if (!canListen) console.error('[mcp integration] HTTP/SSE tests skipped: sandbox denies loopback listen (EPERM/EACCES)');
const networkTest = (name: string, fn: () => Promise<void>) => (canListen ? test : test.skip)(name, fn, 30_000);
const token = crypto.randomUUID();
const auth = { Authorization: `Bearer ${token}` };
const children: ChildProcess[] = [];
const dirs: string[] = [];
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
async function port() {
  const server = net.createServer();
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const number = (server.address() as net.AddressInfo).port;
  await new Promise<void>(r => server.close(() => r()));
  return number;
}
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(r => child.once('exit', () => r()));
  child.kill('SIGTERM');
  await exited;
}
afterEach(async () => {
  for (const child of children.splice(0)) await stop(child);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
async function gateway(extraEnv: Record<string, string> = {}, flags: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-auth-'));
  dirs.push(dir);
  const number = await port();
  const url = `http://127.0.0.1:${number}`;
  const dataFile = path.join(dir, 'state.json');
  const lockFile = path.join(dir, 'toolbox.lock.json');
  let logs = '';
  async function start() {
    const child = spawn('node', ['--import', 'tsx/esm', 'server.ts', '--production', ...flags], { env: { ...process.env, PORT: String(number), TOOLBOX_MCP_TOKEN: token, TOOLBOX_HOME: dir, TOOLBOX_DATA_FILE: dataFile, TOOLBOX_LOCK_FILE: lockFile, TOOLBOX_DEMO_DATA: 'off', ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    child.stdout?.on('data', b => { logs += String(b); });
    child.stderr?.on('data', b => { logs += String(b); });
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`${url}/health`)).ok) return child; } catch {}
      if (child.exitCode !== null) throw new Error('Gateway exited before readiness');
      await delay(30);
    }
    throw new Error('Gateway startup timeout');
  }
  const child = await start();
  const rpc = async (body: unknown, host = 'Codex CLI', route = '/api/mcp/messages') => {
    const response = await fetch(`${url}${route}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', 'x-toolbox-host': host }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text(), headers: response.headers };
  };
  return { dir, child, start, url, rpc, logs: () => logs };
}

type Gateway = Awaited<ReturnType<typeof gateway>>;
async function request(g: Gateway, route: string, method = 'GET', body?: unknown, headers: Record<string, string | undefined> = {}) {
  return fetch(`${g.url}${route}`, { method, headers: { 'content-type': 'application/json', ...Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== undefined)) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'manual' });
}
async function state(g: Gateway) { return (await (await request(g, '/api/v1/state', 'GET', undefined, auth)).json()).data; }
async function denied(response: Response, status = 401) {
  expect(response.status).toBe(status);
  expect((await response.json()).error.code).toBe(status === 401 ? 'CONSOLE_AUTH_REQUIRED' : 'CONSOLE_ORIGIN_FORBIDDEN');
}
networkTest('unauthenticated vault writes fail before any side effect or JSON parsing (seam 1)', async () => {
  const g = await gateway();
  const before = await state(g);
  await denied(await request(g, '/api/v1/vault/CONSOLE_TEST', 'PUT', { value: 'test-only-value' }));
  await denied(await fetch(`${g.url}/api/v1/vault/CONSOLE_TEST`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{broken' }));
  expect(await state(g)).toEqual(before);
});

networkTest('wrong credentials and formats return 401 without reflection (seam 2)', async () => {
  const g = await gateway(); const before = await state(g);
  for (const value of ['Bearer wrong-test-token', 'Bearer x', 'Basic test-credential', 'Bearer']) {
    const response = await request(g, '/api/v1/vault/CONSOLE_TEST', 'PUT', { value: 'test-only-value' }, { Authorization: value });
    const text = await response.text();
    expect(response.status).toBe(401); expect(JSON.parse(text).error.code).toBe('CONSOLE_AUTH_REQUIRED');
    expect(text.includes(value)).toBe(false);
  }
  expect(await state(g)).toEqual(before);
});
networkTest('sensitive reads and unknown routes require credentials (seam 3)', async () => {
  const g = await gateway();
  for (const route of ['state', 'events', 'settings/visibility', 'does-not-exist']) {
    const response = await request(g, `/api/v1/${route}`);
    expect(response.headers.get('content-type')?.includes('text/event-stream')).toBe(false);
    await denied(response);
  }
});
const echoServer = (name = 'console-echo') => ({ name, protocol: 'stdio', commandOrUrl: 'node', args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/echo-mcp.ts')], defaultMode: 'pinned', connectOnStart: true });
async function rpc(g: Gateway, method: string, params: unknown = {}) {
  return (await request(g, '/api/mcp', 'POST', { jsonrpc: '2.0', id: crypto.randomUUID(), method, params }, auth)).json();
}
networkTest('Host and Origin gates reject attacks but Bearer can manage real downstreams (seam 4)', async () => {
  const g = await gateway(); const before = await state(g);
  for (const headers of [{ Origin: 'http://evil.example' }, { Origin: 'null' }, { Host: `evil.example:${new URL(g.url).port}` }]) {
    await denied(await request(g, '/api/v1/servers', 'POST', echoServer('forbidden'), { ...auth, ...headers }), 403);
  }
  expect(await state(g)).toEqual(before);
  for (const [name, headers] of [['console-echo', auth], ['origin-echo', { ...auth, Origin: g.url }]] as const) {
    expect((await request(g, '/api/v1/servers', 'POST', echoServer(name), headers)).ok).toBe(true);
    const listed = await rpc(g, 'tools/list');
    expect(listed.result.tools.some((t: any) => t.name === `${name.replaceAll('-', '_')}__echo`)).toBe(true);
    const called = await rpc(g, 'tools/call', { name: `${name.replaceAll('-', '_')}__echo`, arguments: { text: 'console fixture result' } });
    expect(JSON.parse(called.result.content[0].text).content[0].text).toBe('console fixture result');
  }
});

async function login(g: Gateway) {
  const response = await request(g, '/api/v1/console/session', 'POST', {}, auth);
  expect(response.ok).toBe(true);
  const text = await response.text(); expect(text.includes(token)).toBe(false);
  const data = JSON.parse(text).data;
  expect(data.loginPath).toBe(`/console/login?code=${data.code}`);
  expect(data.code.length).toBeGreaterThan(42);
  expect(Date.parse(data.expiresAt) - Date.now()).toBeGreaterThan(55_000);
  const result = await request(g, data.loginPath);
  expect(result.status).toBe(303); expect(result.headers.get('location')).toBe('/');
  const cookie = result.headers.get('set-cookie')!;
  expect(cookie.startsWith(`agent_toolbox_console_${new URL(g.url).port}=`)).toBe(true);
  for (const flag of ['HttpOnly', 'SameSite=Strict', 'Path=/']) expect(cookie.includes(flag)).toBe(true);
  for (const flag of ['Domain=', 'Max-Age=', 'Expires=', 'Secure', token]) expect(cookie.includes(flag)).toBe(false);
  return { cookie: cookie.split(';')[0], data };
}
networkTest('Bearer exchanges a single-use code for a session without leaking credentials (seam 5)', async () => {
  const g = await gateway(); const { cookie, data } = await login(g);
  for (const route of [data.loginPath, '/console/login?code=unknown']) {
    const response = await request(g, route); expect(response.status).toBe(401); expect(response.headers.has('set-cookie')).toBe(false);
  }
  for (const headers of [{}, { Cookie: cookie, Origin: g.url }]) {
    const response = await request(g, '/api/v1/console/session', 'POST', {}, headers);
    expect([401, 403].includes(response.status)).toBe(true);
  }
  expect(g.logs().includes(token)).toBe(false); expect(g.logs().includes(data.code)).toBe(false);
  // SIGTERM flushes the 200ms persistence debounce; absence of state.json also means nothing was persisted.
  await stop(g.child);
  const statePath = path.join(g.dir, 'state.json');
  if (fs.existsSync(statePath)) {
    const persisted = fs.readFileSync(statePath, 'utf8');
    expect(persisted.includes(token)).toBe(false); expect(persisted.includes(data.code)).toBe(false); expect(persisted.includes(cookie.split('=')[1])).toBe(false);
  }
});
networkTest('Cookie auth is strictly same-origin, supports SSE, and dies on restart (seam 6)', async () => {
  const g = await gateway(); const { cookie } = await login(g);
  const headers = { Cookie: cookie, Origin: g.url };
  expect((await request(g, '/api/v1/vault/CONSOLE_TEST', 'PUT', { value: 'cookie-test-secret' }, headers)).ok).toBe(true);
  const snapshot = await state(g);
  expect(JSON.stringify(snapshot.vault).includes('CONSOLE_TEST')).toBe(true);
  expect(JSON.stringify(snapshot).includes('cookie-test-secret')).toBe(false);
  const response = await request(g, '/api/v1/events', 'GET', undefined, { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' });
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const reader = response.body!.getReader();
  try {
    const first = await reader.read(); expect(new TextDecoder().decode(first.value)).toContain('connected');
  } finally { await reader.cancel(); }
  for (const extra of [
    { Origin: `http://127.0.0.1:${Number(new URL(g.url).port) + 1}` },
    { Origin: g.url.replace('127.0.0.1', 'localhost') }, {},
    { 'Sec-Fetch-Site': 'same-site' }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'none' },
  ]) await denied(await request(g, '/api/v1/vault/FORBIDDEN', 'PUT', { value: 'not-written' }, { Cookie: cookie, ...extra }), 403);
  expect(await state(g)).toEqual(snapshot);
  expect((await request(g, '/api/v1/state', 'GET', undefined, { Cookie: cookie, ...auth, Origin: 'http://localhost:5173' })).ok).toBe(true);
  await stop(g.child); await g.start();
  await denied(await request(g, '/api/v1/state', 'GET', undefined, headers));
});
async function cli(g: Gateway, args: string[]) {
  const child = spawn('node', ['--import', 'tsx/esm', 'src/cli.ts', ...args], { env: { ...process.env, TOOLBOX_HOME: g.dir, TOOLBOX_GATEWAY_URL: g.url, TOOLBOX_MCP_TOKEN: token, TOOLBOX_DATA_FILE: path.join(g.dir, 'state.json'), TOOLBOX_LOCK_FILE: path.join(g.dir, 'toolbox.lock.json'), TOOLBOX_DEMO_DATA: 'off', CODEX_HOME: path.join(g.dir, 'codex') }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child); let stdout = ''; let stderr = '';
  child.stdout!.on('data', b => { stdout += String(b); }); child.stderr!.on('data', b => { stderr += String(b); });
  const status = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  expect((stdout + stderr).includes(token)).toBe(false);
  return { status, stdout, stderr };
}
networkTest('console CLI prints exactly one usable login link and import sends Bearer (seam 7)', async () => {
  const g = await gateway(); const output = await cli(g, ['console']);
  expect(output.status).toBe(0);
  const lines = output.stdout.trim().split('\n'); expect(lines.length).toBe(1);
  expect(lines[0].startsWith(`${g.url}/console/login?code=`)).toBe(true);
  const response = await fetch(lines[0], { redirect: 'manual' });
  expect(response.status).toBe(303); expect(response.headers.get('set-cookie')).toContain('HttpOnly');
  const imported = await cli(g, ['import', '--host', 'codex']);
  expect((imported.stdout + imported.stderr).includes('CONSOLE_AUTH_REQUIRED')).toBe(false);
  expect(imported.stdout.trim().length).toBeGreaterThan(0);
});

networkTest('development bypass skips credentials but retains Host and Origin checks (seam 8)', async () => {
  const g = await gateway({}, ['--allow-unauthenticated']);
  expect((await request(g, '/api/v1/vault/BYPASS_TEST', 'PUT', { value: 'temporary-value' })).ok).toBe(true);
  const before = await state(g);
  for (const headers of [{ Origin: 'http://evil.example' }, { Host: 'evil.example' }]) {
    await denied(await request(g, '/api/v1/vault/FORBIDDEN', 'PUT', { value: 'not-written' }, headers), 403);
  }
  expect(await state(g)).toEqual(before);
});
networkTest('health, docs, SPA and MCP retain their public authentication behavior (seam 8)', async () => {
  const g = await gateway();
  for (const route of ['/health', '/api/docs', '/']) {
    const response = await request(g, route);
    expect(response.status).toBe(200);
    expect(response.headers.has('set-cookie')).toBe(false);
    expect((await response.text()).includes(token)).toBe(false);
  }
  for (const route of ['/api/mcp', '/api/mcp/messages', '/api/mcp/sse']) {
    const missing = await request(g, route, 'POST', {});
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: 'MCP authentication required' });
    const foreign = await request(g, route, 'POST', {}, { ...auth, Origin: 'http://evil.example' });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toEqual({ error: 'MCP requires a local Host and Origin' });
  }
});

networkTest('unauthenticated server, visibility and real pending approval writes have no effect (seam 1)', async () => {
  const g = await gateway();
  const marker = path.join(g.dir, 'hitl-marker');
  expect((await request(g, '/api/v1/servers', 'POST', {
    name: 'hitl-probe', protocol: 'stdio', commandOrUrl: 'node',
    args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/hitl-probe-mcp.ts')],
    env: { HITL_MARKER_FILE: marker }, defaultMode: 'pinned',
  }, auth)).ok).toBe(true);
  expect((await request(g, '/api/v1/hosts/codex/scope', 'PATCH', { scope: 'full' }, auth)).ok).toBe(true);
  const pending = g.rpc({ jsonrpc: '2.0', id: 'held', method: 'tools/call', params: {
    name: 'hitl_probe__write_marker', arguments: { value: 'must-not-execute' },
  } });
  let ticket: any;
  for (let i = 0; i < 100; i++) {
    ticket = (await state(g)).pendingApprovals.find((item: any) => item.status === 'pending');
    if (ticket) break;
    await delay(30);
  }
  expect(ticket).toBeDefined();
  const before = await state(g);
  expect(before.visibility.showDemo).toBe(false);
  await denied(await request(g, '/api/v1/servers', 'POST', echoServer('not-added')));
  await denied(await request(g, '/api/v1/settings/visibility', 'PUT', { showDemo: true }));
  await denied(await request(g, `/api/v1/hitl/${ticket.id}/resolve`, 'POST', { decision: 'approve' }));
  expect(await state(g)).toEqual(before);
  expect(fs.existsSync(marker)).toBe(false);
  expect((await request(g, `/api/v1/hitl/${ticket.id}/resolve`, 'POST', { decision: 'reject' }, auth)).ok).toBe(true);
  expect(JSON.parse((await pending).text).error.code).toBe(-32002);
  expect(fs.existsSync(marker)).toBe(false);
});

networkTest('authenticated stdio bridge still initializes, lists and calls a real downstream (seam 8)', async () => {
  const g = await gateway();
  expect((await request(g, '/api/v1/servers', 'POST', echoServer('console-echo'), auth)).ok).toBe(true);
  const child = spawn('node', ['bin/stdio-proxy.mjs', '--host', 'codex', '--url', g.url], {
    env: { ...process.env, TOOLBOX_HOME: g.dir, TOOLBOX_GATEWAY_URL: g.url, TOOLBOX_MCP_TOKEN: token,
      TOOLBOX_DATA_FILE: path.join(g.dir, 'state.json'), TOOLBOX_LOCK_FILE: path.join(g.dir, 'toolbox.lock.json'), TOOLBOX_DEMO_DATA: 'off' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  let buffer = ''; let stderr = '';
  const waiters = new Map<string, (value: any) => void>();
  child.stderr!.on('data', b => { stderr += String(b); });
  child.stdout!.on('data', b => {
    buffer += String(b);
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
      waiters.get(message.id)?.(message);
    }
  });
  async function call(id: string, method: string, params: unknown = {}) {
    let timer: ReturnType<typeof setTimeout>;
    const result = new Promise<any>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Stdio response timeout')), 5000);
      waiters.set(id, resolve);
    });
    child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    try { return await result; } finally { clearTimeout(timer!); waiters.delete(id); }
  }
  const initialized = await call('init', 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: '1' } });
  expect(initialized.result.protocolVersion).toBe('2025-06-18');
  child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  expect((await call('list', 'tools/list')).result.tools.some((tool: any) => tool.name === 'console_echo__echo')).toBe(true);
  expect(JSON.parse((await call('echo', 'tools/call', { name: 'console_echo__echo', arguments: { text: 'stdio unchanged' } })).result.content[0].text).content[0].text).toBe('stdio unchanged');
  expect((stderr + g.logs()).includes(token)).toBe(false);
  await stop(child);
});

(canListen ? test : test.skip)('login code expires after 60 seconds without issuing a session (seam 5)', async () => {
  const g = await gateway();
  const issuedAt = Date.now();
  const response = await request(g, '/api/v1/console/session', 'POST', {}, auth);
  expect(response.status).toBe(200);
  const { data } = await response.json();
  expect(Date.parse(data.expiresAt) - issuedAt).toBeGreaterThan(59_000);
  expect(Date.parse(data.expiresAt) - Date.now() <= 60_000).toBe(true);
  await delay(60_100);
  const expired = await request(g, data.loginPath);
  await denied(expired);
  expect(expired.headers.has('set-cookie')).toBe(false);
  expect(g.logs().includes(data.code)).toBe(false);
}, 90_000);
