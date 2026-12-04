import { afterEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { initializeMcp, initializeRequest, mcpEventReader, postMcp } from './helpers/mcpClient';

const token = randomUUID();
const auth = { Authorization: `Bearer ${token}` };
const routes = ['/api/mcp', '/api/mcp/messages', '/api/mcp/sse'];
const notification = { jsonrpc: '2.0', method: 'notifications/tools/list_changed' };
const ping = { jsonrpc: '2.0', id: 'ping', method: 'ping' };
const sessionHeaders = (sid: string) => ({ ...auth, 'Mcp-Session-Id': sid });
const children: ChildProcess[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const child of children.reverse().splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function until<T>(poll: () => T | Promise<T>, ready: (value: NoInfer<T>) => boolean) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const value = await poll();
    if (ready(value)) return value;
    await delay(20);
  }
  throw new Error('Timed out waiting for the real gateway or bridge');
}

async function gateway(settings: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'toolbox-mcp-session-'));
  dirs.push(dir);
  const env = {
    ...process.env, PORT: '0', TOOLBOX_BIND_ADDRESS: '127.0.0.1', TOOLBOX_MCP_TOKEN: token,
    TOOLBOX_HOME: dir, TOOLBOX_DATA_FILE: path.join(dir, 'state.json'),
    TOOLBOX_LOCK_FILE: path.join(dir, 'toolbox.lock.json'), TOOLBOX_DEMO_DATA: 'off',
    ...settings,
  };
  const child = spawn('node', ['--import', 'tsx/esm', 'server.ts', '--production'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let output = '';
  child.stdout!.on('data', data => { output += String(data); });
  child.stderr!.on('data', data => { output += String(data); });
  const url = (await until(() => {
    if (child.exitCode !== null) throw new Error(output);
    return output.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
  }, Boolean))!;
  return { url, env, mcp: url + routes[0], dir };
}

function remove(mcp: string, id: string, headers: Record<string, string> = {}) {
  return fetch(mcp, { method: 'DELETE', headers: { ...sessionHeaders(id), ...headers } });
}

function consolePost(url: string, route: string, body: unknown = {}, method = 'POST') {
  return fetch(`${url}/api/v1/${route}`, { method, headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

async function expectSessionError(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get('Mcp-Session-Id')).toBe(null);
  const msg = await response.json();
  expect(msg).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32000, message: status === 404 ? 'Session not found' : 'Missing session ID' } });
}

test('only successful initialize issues IDs and all MCP routes reject missing, unissued and mismatched session IDs', async () => {
  const { url, mcp } = await gateway({ TOOLBOX_MAX_MCP_SESSIONS: '1' });
  const invented = randomUUID();
  for (const route of routes) {
    await expectSessionError(await postMcp(url + route, auth, ping), 400);
    const failed = await postMcp(url + route, auth, { ...initializeRequest, params: {} });
    expect(failed.headers.get('Mcp-Session-Id')).toBe(null);
    expect((await failed.json()).error.code).toBe(-32602);
    for (const body of [initializeRequest, ping, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'hold' } }]) {
      await expectSessionError(await postMcp(url + route, sessionHeaders(invented), body), 404);
    }
  }
  await expectSessionError(await fetch(mcp, { headers: auth }), 400);
  expect((await remove(mcp, invented)).status).toBe(404);
  for (const route of [routes[0], routes[2]]) {
    await expectSessionError(await fetch(url + route, { headers: sessionHeaders(invented) }), 404);
  }

  const sid = await initializeMcp(url + routes[1], auth);
  expect(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(sid)).toBe(true);
  expect(sid === invented).toBe(false);
  const previous = sessionHeaders(sid);
  const wrongHost = { ...previous, 'X-Toolbox-Host': 'other-host' };
  for (const route of routes) {
    const reinitialized = await postMcp(url + route, previous, initializeRequest);
    expect(reinitialized.headers.get('Mcp-Session-Id')).toBe(sid);
    expect((await reinitialized.json()).result.serverInfo.name).toBe('agent-toolbox');
    await expectSessionError(await postMcp(url + route, wrongHost, initializeRequest), 404);
  }
  await expectSessionError(await fetch(mcp, { headers: wrongHost }), 404);
  await expectSessionError(await remove(mcp, sid, wrongHost), 404);
  expect((await (await postMcp(mcp, previous, ping)).json()).result).toEqual({});
}, 15000);

test('capacity rejects concurrent initialize without evicting connected sessions and idle expiry frees capacity', async () => {
  const { mcp } = await gateway({ TOOLBOX_MAX_MCP_SESSIONS: '2', TOOLBOX_MCP_SESSION_IDLE_MS: '350' });
  const replies = await Promise.all(Array.from({ length: 4 }, () => postMcp(mcp, auth, initializeRequest)));
  expect(replies.map(response => response.status).sort()).toEqual([200, 200, 503, 503]);
  const ids = replies.filter(response => response.ok).map(response => response.headers.get('Mcp-Session-Id')!);
  const [active, idle] = ids;
  const stream = mcpEventReader(await fetch(mcp, { headers: sessionHeaders(active) }));
  try {
    await delay(630);
    await expectSessionError(await postMcp(mcp, sessionHeaders(idle), initializeRequest), 404);
    await expectSessionError(await fetch(mcp, { headers: sessionHeaders(idle) }), 404);
    const fresh = await initializeMcp(mcp, auth);
    expect(fresh === idle).toBe(false);
    const full = await postMcp(mcp, auth, initializeRequest);
    expect(full.status).toBe(503);
    expect(full.headers.get('Mcp-Session-Id')).toBe(null);
    expect((await (await postMcp(mcp, sessionHeaders(active), ping)).json()).result).toEqual({});
  } finally { await stream.close(); }
  await delay(550);
  await expectSessionError(await postMcp(mcp, sessionHeaders(active), ping), 404);
}, 15000);

test('CORS follows the loopback allowlist before authentication only on the three MCP routes', async () => {
  const { url } = await gateway();
  const origin = 'http://localhost:6274';
  for (const route of routes) {
    const target = url + route;
    const preflight = await fetch(target, { method: 'OPTIONS', headers: {
      Origin: origin, 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization, content-type, mcp-session-id, mcp-protocol-version, last-event-id, x-toolbox-host',
    } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(origin);
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toContain('POST');
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toBe('Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID, X-Toolbox-Host');
    expect(preflight.headers.get('Access-Control-Expose-Headers')).toBe('WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version');
    expect(preflight.headers.get('Vary')).toContain('Origin');
    const unauthenticated = await postMcp(target, { Origin: origin }, initializeRequest);
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get('Access-Control-Allow-Origin')).toBe(origin);
    expect(unauthenticated.headers.get('WWW-Authenticate')).toBe('Bearer');
    const allowed = await postMcp(target, { ...auth, Origin: 'https://[::1]:6274' }, initializeRequest);
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('https://[::1]:6274');
    expect((await fetch(target, { method: 'OPTIONS', headers: { Origin: origin } })).status).toBe(401);
    expect((await fetch(target, { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'POST' } })).status).toBe(401);
    const absent = await postMcp(target, auth, initializeRequest);
    expect(absent.headers.get('Access-Control-Allow-Origin')).toBe(null);
    for (const rejected of ['http://example.com', 'null', 'http://127.0.0.1:6274/path', 'http://localhost:6274, http://example.com']) {
      const forbidden = await fetch(target, { method: 'OPTIONS', headers: { Origin: rejected, 'Access-Control-Request-Method': 'POST' } });
      expect(forbidden.status).toBe(403);
      expect(forbidden.headers.get('Access-Control-Allow-Origin')).toBe(null);
      expect((await postMcp(target, { ...auth, Origin: rejected }, initializeRequest)).status).toBe(403);
    }
  }
  for (const route of ['/api/v1/console/session', '/api/v1/state', '/']) {
    const outside = await fetch(url + route, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' } });
    expect(outside.headers.get('Access-Control-Allow-Origin')).toBe(null);
  }
}, 15000);

test('DELETE closes every bound GET stream and isolates subsequent Skill broadcasts', async () => {
  const { url, mcp } = await gateway();
  const one = await initializeMcp(mcp, auth);
  const two = await initializeMcp(mcp, auth);
  const [a, b, c] = await Promise.all([
    fetch(mcp, { headers: sessionHeaders(one) }),
    fetch(url + '/api/mcp/sse', { headers: sessionHeaders(one) }),
    fetch(mcp, { headers: sessionHeaders(two) }),
  ]).then(responses => responses.map(mcpEventReader));
  try {
    expect((await consolePost(url, 'skills', { id: 'stream-skill', toolName: 'stream_skill__run', skillMarkdown: '# Stream Skill\n' })).ok).toBe(true);
    const mount = await consolePost(url, 'skills/stream-skill/mount', { host: 'Codex CLI' });
    expect(mount.ok).toBe(true);
    for (const stream of [a, b, c]) expect(JSON.parse((await stream.next())!.data)).toEqual(notification);
    expect((await remove(mcp, one)).status).toBe(204);
    expect((await consolePost(url, 'skills/stream-skill/unmount')).ok).toBe(true);
    expect(await a.next()).toBe(null);
    expect(await b.next()).toBe(null);
    expect(JSON.parse((await c.next())!.data)).toEqual(notification);
    for (const route of routes) await expectSessionError(await postMcp(url + route, sessionHeaders(one), ping), 404);
    await expectSessionError(await remove(mcp, one), 404);
    expect((await (await postMcp(mcp, sessionHeaders(two), ping)).json()).result).toEqual({});
  } finally { await Promise.all([a.close(), b.close(), c.close()]); }
}, 15000);

test('an in-flight HITL request keeps its session alive and DELETE withdraws its approval', async () => {
  const { url, mcp, dir } = await gateway({ TOOLBOX_MCP_SESSION_IDLE_MS: '700' });
  expect((await consolePost(url, 'servers', {
    name: 'hitl-probe', protocol: 'stdio', commandOrUrl: 'node', defaultMode: 'pinned',
    args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/hitl-probe-mcp.ts')],
    cwd: process.cwd(), env: { HITL_MARKER_FILE: path.join(dir, 'marker') },
  })).ok).toBe(true);
  expect((await consolePost(url, 'hosts/codex/scope', { scope: 'full' }, 'PATCH')).ok).toBe(true);
  const sid = await initializeMcp(mcp, auth);
  const headers = sessionHeaders(sid);
  const listed = await (await postMcp(mcp, headers, { ...ping, method: 'tools/list' })).json();
  expect(listed.result.tools.some((tool: { name: string }) => tool.name === 'hitl_probe__write_marker')).toBe(true);
  expect((await consolePost(url, 'tools/hitl_probe__write_marker', { hitl: true }, 'PATCH')).ok).toBe(true);
  const pending = postMcp(mcp, headers, { ...ping, id: 'held', method: 'tools/call', params: {
    name: 'hitl_probe__write_marker', arguments: { value: 'held' },
  } });
  const approval = await until(async () => {
    const state = await (await fetch(url + '/api/v1/state', { headers: auth })).json();
    return state.data.pendingApprovals.find((item: { status: string }) => item.status === 'pending');
  }, Boolean);
  await delay(1000);
  expect((await postMcp(mcp, headers, ping)).ok).toBe(true);
  expect((await remove(mcp, sid)).status).toBe(204);
  expect((await pending).status).toBe(202);
  expect((await consolePost(url, `hitl/${approval.id}/resolve`, { decision: 'approve' })).status).toBe(404);
}, 15000);

async function stdio(args: string[], g: Awaited<ReturnType<typeof gateway>>) {
  const child = spawn('node', args, { env: { ...g.env, TOOLBOX_GATEWAY_URL: g.url }, stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child);
  const messages: any[] = [];
  createInterface({ input: child.stdout }).on('line', line => messages.push(JSON.parse(line)));
  const send = (body: unknown) => child.stdin.write(JSON.stringify(body) + '\n');
  async function request(body: { id: string; [key: string]: unknown }) {
    send(body);
    return until(() => messages.find(message => message.id === body.id), Boolean);
  }
  const init = await request(initializeRequest);
  expect(init.result.capabilities.tools.listChanged).toBe(true);
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return { request, messages };
}

test('all stdio entry points relay Skill mount and unmount immediately in the same live session', async () => {
  const g = await gateway({ TOOLBOX_MAX_MCP_SESSIONS: '4' });
  expect((await consolePost(g.url, 'skills', { id: 'bridge-skill', toolName: 'bridge_skill__run', skillMarkdown: '# Bridge Skill\n' })).ok).toBe(true);
  const stream = mcpEventReader(await fetch(g.mcp, { headers: sessionHeaders(await initializeMcp(g.mcp, auth)) }));
  try {
    const clients = await Promise.all([
      stdio(['--import', 'tsx/esm', 'src/cli/serve-stdio.ts'], g),
      stdio(['--import', 'tsx/esm', 'src/cli.ts', 'serve', '--stdio', '--port', new URL(g.url).port], g),
      stdio(['bin/stdio-proxy.mjs', '--url', g.url], g),
    ]);
    for (const [index, tool] of ['toolbox__load_skill', 'toolbox__unload_skill'].entries()) {
      const cursors = clients.map(client => client.messages.length);
      const args = { skillId: 'bridge-skill' };
      const reply = await clients[0].request({ ...ping, id: tool, method: 'tools/call', params: { name: tool, arguments: args } });
      expect(reply.result?.isError).toBeUndefined();
      expect(reply.result.content.length).toBeGreaterThan(0);
      expect(JSON.parse((await stream.next())!.data)).toEqual(notification);
      for (const [i, client] of clients.entries()) {
        const message = await until(() => client.messages.slice(cursors[i]).find(msg => msg.method === notification.method), Boolean);
        expect(message).toEqual(notification);
        const listed = await client.request({ ...ping, id: `list-${index}`, method: 'tools/list' });
        expect(listed.result.tools.some((item: { name: string }) => item.name === 'bridge_skill__run')).toBe(index === 0);
      }
    }
  } finally { await stream.close(); }
}, 20000);
