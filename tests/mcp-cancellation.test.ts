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
async function gateway(extraEnv: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cancel-'));
  dirs.push(dir);
  const number = await port();
  const url = `http://127.0.0.1:${number}`;
  const dataFile = path.join(dir, 'state.json');
  const lockFile = path.join(dir, 'toolbox.lock.json');
  let logs = '';
  async function start() {
    const child = spawn('node', ['--import', 'tsx/esm', 'server.ts', '--production'], { env: { ...process.env, PORT: String(number), TOOLBOX_MCP_TOKEN: token, TOOLBOX_DATA_FILE: dataFile, TOOLBOX_LOCK_FILE: lockFile, TOOLBOX_DEMO_DATA: 'off', ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    child.stdout?.on('data', b => { logs += String(b); });
    child.stderr?.on('data', b => { logs += String(b); });
    for (let i = 0; i < 100; i++) {
      try { if ((await authenticatedFetch(`${url}/api/v1/state`)).ok) return child; } catch {}
      if (child.exitCode !== null) throw new Error('Gateway exited before readiness');
      await delay(30);
    }
    throw new Error('Gateway startup timeout');
  }
  const child = await start();
  const rpc = async (body: unknown, host = 'Codex CLI', route = '/api/mcp/messages') => {
    const response = await authenticatedFetch(`${url}${route}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', 'x-toolbox-host': host }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text(), headers: response.headers };
  };
  return { dir, child, start, url, rpc, logs: () => logs };
}

type Gateway = Awaited<ReturnType<typeof gateway>>;
const initialize = { jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'same-host' } } };
async function rest(g: Gateway, route: string, method = 'GET', body?: unknown) {
  return authenticatedFetch(`${g.url}/api/v1/${route}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function setup(extra: Record<string, string> = {}) {
  const g = await gateway(extra);
  expect((await rest(g, 'vault/CANCEL_TEST', 'PUT', { value: 'vault-secret-in-cancel' })).ok).toBe(true);
  expect((await rest(g, 'servers', 'POST', { name: 'alpha', protocol: 'stdio', commandOrUrl: 'node', args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/cancel-mcp.ts'), 'alpha'], env: { CANCEL_EFFECT_FILE: path.join(g.dir, 'effects') }, defaultMode: 'pinned', connectOnStart: true })).ok).toBe(true);
  const state = (await (await rest(g, 'state')).json()).data;
  expect(state.visibility.showDemo).toBe(false);
  expect(state.servers.find((s: any) => s.id === 'alpha').origin).toBe('real');
  return g;
}
async function session(g: Gateway) {
  const response = await authenticatedFetch(`${g.url}/api/mcp`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(initialize) });
  const body = await response.json();
  expect(body.result.capabilities).toEqual({ tools: { listChanged: true }, resources: {}, prompts: {}, completions: {} });
  const id = response.headers.get('mcp-session-id');
  expect(typeof id === 'string').toBe(true);
  return id!;
}
async function post(g: Gateway, sid: string | undefined, body: unknown, route = '/api/mcp') {
  return authenticatedFetch(`${g.url}${route}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(sid ? { 'mcp-session-id': sid } : {}), 'x-toolbox-host': 'same-host' }, body: JSON.stringify(body) });
}
async function stream(response: Response, messages: any[] = []) {
  const reader = response.body!.getReader();
  const done = (async () => {
    let buffer = '';
    const decoder = new TextDecoder();
    while (true) {
      const part = await reader.read();
      if (part.done) return;
      buffer += decoder.decode(part.value, { stream: true }).replace(/\r\n/g, '\n');
      let end: number;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        for (const line of frame.split('\n')) if (line.startsWith('data: ')) {
          try { messages.push(JSON.parse(line.slice(6))); } catch {}
        }
      }
    }
  })();
  return { messages, done, close: () => reader.cancel() };
}
async function getStream(g: Gateway, sid?: string, route = '/api/mcp/sse') {
  return stream(await authenticatedFetch(`${g.url}${route}`, { headers: { ...auth, ...(sid ? { 'Mcp-Session-Id': sid } : {}) } }));
}
async function completed(response: Response) {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) return { messages: [await response.json()], sse: false };
  const s = await stream(response); await s.done; return { messages: s.messages, sse: true };
}
const reason = 'stop ghp_sandboxCancelPat12 vault-secret-in-cancel';
const cancel = (requestId: unknown) => ({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason } });
function call(id: string | number, delayMs = 600, mode = 'normal', progressToken?: string | number, name = 'alpha__work') {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: name === 'toolbox__call_tool' ? { toolName: 'alpha__work', arguments: { delayMs, mode } } : { delayMs, mode }, ...(progressToken === undefined ? {} : { _meta: { progressToken } }) } };
}
function effects(g: Gateway) { return fs.existsSync(path.join(g.dir, 'effects')) ? fs.readFileSync(path.join(g.dir, 'effects'), 'utf8').trim().split('\n') : []; }
async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 300; i++) { if (await check()) return; await delay(10); }
  throw new Error('Cancellation boundary was not observed');
}
async function started(g: Gateway, before = 0, method = 'tools/call') {
  await until(() => effects(g).slice(before).some(line => line.startsWith(`started:${method}:`)));
  return effects(g).slice(before).find(line => line.startsWith(`started:${method}:`))!.slice('started:'.length);
}
async function empty(response: Response) { expect(response.status).toBe(202); expect(await response.text()).toBe(''); }
async function cancelled(g: Gateway, sid: string, id: string | number, route = '/api/mcp') { await empty(await post(g, sid, cancel(id), route)); }
async function noFinal(response: Response, id: string | number) {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) return empty(response);
  const s = await stream(response); await s.done;
  expect(s.messages.some(m => m.id === id && ('result' in m || 'error' in m))).toBe(false);
}
networkTest('cancel stops real stdio work before done, maps the id, redacts reason and sends no host result (1, 10, 12)', async () => {
  const g = await setup(); const sid = await session(g);
  const pending = post(g, sid, call('host-work'));
  const key = await started(g);
  await cancelled(g, sid, 'host-work'); await noFinal(await pending, 'host-work');
  await until(() => effects(g).some(line => line.startsWith('cancelled:')));
  const forwarded = JSON.parse(effects(g).find(line => line.startsWith('cancelled:'))!.slice('cancelled:'.length));
  expect(forwarded.requestId).toBe(Number(key.split(':').at(-1)));
  expect(forwarded.requestId === 'host-work').toBe(false);
  expect(forwarded.reason.includes('[REDACTED')).toBe(true);
  await delay(750); expect(effects(g).includes(`done:${key}`)).toBe(false);
  const state = JSON.stringify((await (await rest(g, 'state')).json()).data);
  for (const secret of ['ghp_sandboxCancelPat12', 'vault-secret-in-cancel']) {
    expect(JSON.stringify(forwarded).includes(secret)).toBe(false);
    expect(g.logs().includes(secret)).toBe(false); expect(state.includes(secret)).toBe(false);
  }
});

networkTest('all POST entries cancel forwarded reads, prompts, completions and the outer wrapper (2, 3, 7)', async () => {
  const g = await setup(); const sid = await session(g);
  const requests = [call('wrap-cancel', 700, 'normal', undefined, 'toolbox__call_tool'),
    { jsonrpc: '2.0', id: 'read', method: 'resources/read', params: { uri: 'fixture://alpha/slow' } },
    { jsonrpc: '2.0', id: 'prompt', method: 'prompts/get', params: { name: 'alpha__slow' } },
    { jsonrpc: '2.0', id: 'complete', method: 'completion/complete', params: { ref: { type: 'ref/prompt', name: 'alpha__slow' }, argument: { name: 'value', value: '' } } }];
  for (const route of ['/api/mcp', '/api/mcp/messages', '/api/mcp/sse']) {
    for (const body of requests) {
      const before = effects(g).length; const pending = post(g, sid, body, route);
      const key = await started(g, before, body.method);
      await cancelled(g, sid, body.id, route); await noFinal(await pending, body.id);
      await delay(750); expect(effects(g).includes(`done:${key}`)).toBe(false);
    }
  }
});

networkTest('same-host sessions and concurrent calls own separate cancellation ids (4)', async () => {
  const g = await setup(); const a = await session(g); const b = await session(g);
  for (const [sa, sb, first, second] of [[a, b, 1, 1], [a, a, 'first', 'second']] as const) {
    const before = effects(g).length;
    const pa = post(g, sa, call(first, 900)); const key = await started(g, before);
    const pb = post(g, sb, call(second, 900));
    await until(() => effects(g).slice(before).filter(l => l.startsWith('started:')).length === 2);
    await cancelled(g, sa, first); await noFinal(await pa, first);
    const result = await completed(await pb); expect(result.messages.some(m => m.id === second && m.result)).toBe(true);
    expect(effects(g).includes(`done:${key}`)).toBe(false);
    expect(effects(g).slice(before).filter(l => l.startsWith('done:')).length).toBe(1);
  }
});

networkTest('completed, unknown, malformed and mismatched ids are ignored; cancelled late results are dropped (5, 6)', async () => {
  const g = await setup(); const sid = await session(g);
  const init = post(g, undefined, initialize); await empty(await post(g, sid, cancel('init')));
  expect((await (await init).json()).result.protocolVersion).toBe('2025-06-18');
  const pending = post(g, sid, call(1, 900)); await started(g);
  for (const body of [cancel('1'), cancel('unknown'), cancel(1.5), cancel(true), cancel({}),
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: {} },
    { jsonrpc: '2.0', method: 'notifications/cancelled' },
    { ...cancel(1), id: 'invalid-notification' },
    { ...cancel(1), params: { requestId: 1, reason: 42 } }]) await empty(await post(g, sid, body));
  expect((await completed(await pending)).messages.some(m => m.id === 1 && m.result)).toBe(true);
  await cancelled(g, sid, 1);
  const before = effects(g).length; const late = post(g, sid, call('late', 500, 'ignore-cancel'));
  const key = await started(g, before); await cancelled(g, sid, 'late'); await noFinal(await late, 'late');
  await until(() => effects(g).includes(`done:${key}`));
  expect((await (await post(g, sid, { jsonrpc: '2.0', id: 'ping', method: 'ping' })).json()).result).toEqual({});
});

networkTest('HITL cancellation withdraws approval without execution or rejection; reject and timeout retain -32002 (8)', async () => {
  const g = await setup({ TOOLBOX_HITL_TIMEOUT_MS: '1200' }); const sid = await session(g);
  expect((await rest(g, 'tools/alpha__work', 'PATCH', { hitl: true })).ok).toBe(true);
  const tickets = async () => (await (await rest(g, 'state')).json()).data.pendingApprovals;
  const pending = post(g, sid, call('held')); let ticket: any;
  await until(async () => { ticket = (await tickets()).find((t: any) => t.status === 'pending'); return !!ticket; });
  expect(effects(g).some(l => l.startsWith('started:'))).toBe(false);
  await cancelled(g, sid, 'held'); await noFinal(await pending, 'held');
  expect((await tickets()).some((t: any) => t.id === ticket.id && t.status === 'pending')).toBe(false);
  expect((await rest(g, `hitl/${ticket.id}/resolve`, 'POST', { decision: 'approve' })).ok).toBe(false);
  for (const decision of ['reject', 'timeout']) {
    const p = post(g, sid, call(decision));
    await until(async () => { ticket = (await tickets()).find((t: any) => t.status === 'pending'); return !!ticket; });
    if (decision === 'reject') expect((await rest(g, `hitl/${ticket.id}/resolve`, 'POST', { decision })).ok).toBe(true);
    expect((await (await p).json()).error.code).toBe(-32002);
  }
  expect(effects(g).some(l => l.startsWith('started:'))).toBe(false);
});

networkTest('cancelled progress streams stop immediately and omit final results including an uncooperative downstream (9)', async () => {
  const g = await setup(); const sid = await session(g);
  for (const route of ['/api/mcp', '/api/mcp/messages']) {
    const get = route.endsWith('messages') ? await getStream(g, sid) : undefined;
    const pending = post(g, sid, call('progress', 700, 'ignore-cancel', 'host-progress'), route);
    const response = get ? undefined : await pending;
    const s = get || await stream(response!);
    await until(() => s.messages.some(m => m.method === 'notifications/progress'));
    await cancelled(g, sid, 'progress', route);
    if (get) await noFinal(await pending, 'progress'); else await s.done;
    const count = s.messages.length; await delay(850);
    expect(s.messages.length).toBe(count);
    expect(s.messages.some(m => m.id === 'progress')).toBe(false);
    await s.close();
  }
});

networkTest('stdio bridge accepts cancellation while a forwarded call is pending and emits no response line (2)', async () => {
  const g = await setup();
  const child = spawn('node', ['--import', 'tsx/esm', 'src/cli/serve-stdio.ts'], { env: { ...process.env, TOOLBOX_GATEWAY_URL: g.url, TOOLBOX_MCP_TOKEN: token }, stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child); let buffer = ''; const messages: any[] = [];
  child.stdout!.on('data', chunk => { buffer += String(chunk); let end: number; while ((end = buffer.indexOf('\n')) >= 0) { messages.push(JSON.parse(buffer.slice(0, end))); buffer = buffer.slice(end + 1); } });
  const send = (body: unknown) => child.stdin!.write(JSON.stringify(body) + '\n');
  send(initialize); await until(() => messages.some(m => m.id === 'init'));
  send(call('bridge', 1000)); const key = await started(g);
  send(cancel('bridge')); await until(() => effects(g).some(l => l.startsWith('cancelled:')));
  await delay(1200); expect(effects(g).includes(`done:${key}`)).toBe(false);
  expect(messages.some(m => m.id === 'bridge')).toBe(false);
  expect(messages.filter(m => 'id' in m).length).toBe(1);
});

networkTest('HTTP and SSE downstreams abort only the cancelled response at the side-effect boundary (11)', async () => {
  const { createServer } = await import('node:http');
  for (const sse of [false, true]) {
    const observed: string[] = [];
    const downstream = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const msg = JSON.parse(raw);
      const reply = (result: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })); };
      if (!('id' in msg)) { res.writeHead(202).end(); return; }
      if (msg.method === 'initialize') { expect(msg.params.protocolVersion).toBe('2025-03-26'); reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'http-cancel', version: '1' } }); return; }
      if (msg.method === 'tools/list') { reply({ tools: [{ name: 'work', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } }] }); return; }
      if (msg.method !== 'tools/call') { reply({}); return; }
      observed.push(`started:${msg.id}`);
      if (sse) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': waiting\n\n'); }
      const timer = setTimeout(() => {
        observed.push(`done:${msg.id}`);
        const result = { content: [{ type: 'text', text: 'finished' }] };
        if (sse) res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`); else reply(result);
      }, 900);
      res.on('close', () => { clearTimeout(timer); observed.push(`closed:${msg.id}`); });
    });
    await new Promise<void>(r => downstream.listen(0, '127.0.0.1', r));
    try {
      const g = await setup(); const sid = await session(g);
      expect((await rest(g, 'servers', 'POST', { name: 'web', protocol: sse ? 'sse' : 'http', commandOrUrl: `http://127.0.0.1:${(downstream.address() as net.AddressInfo).port}`, allowPrivateNetwork: true, connectOnStart: true, defaultMode: 'pinned' })).ok).toBe(true);
      const listed = await (await post(g, sid, { jsonrpc: '2.0', id: 'list', method: 'tools/list' })).json();
      expect(listed.result.tools.some((t: any) => t.name === 'web__work')).toBe(true);
      const a = post(g, sid, { ...call('http-a'), params: { name: 'web__work', arguments: {} } });
      await until(() => observed.filter(l => l.startsWith('started:')).length === 1);
      const key = observed[0].slice('started:'.length);
      const b = post(g, sid, { ...call('http-b'), params: { name: 'web__work', arguments: {} } });
      await until(() => observed.filter(l => l.startsWith('started:')).length === 2);
      await cancelled(g, sid, 'http-a'); await noFinal(await a, 'http-a');
      await until(() => observed.includes(`closed:${key}`));
      expect((await completed(await b)).messages.some(m => m.id === 'http-b' && m.result)).toBe(true);
      expect(observed.includes(`done:${key}`)).toBe(false);
      expect(observed.filter(l => l.startsWith('done:')).length).toBe(1);
    } finally { downstream.closeAllConnections(); await new Promise<void>(r => downstream.close(() => r())); }
  }
});

// Keep real HTTP requests; management calls share the test gateway's local token.
function authenticatedFetch(input: string | URL | Request, options?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!url.pathname.startsWith('/api/v1/')) return fetch(input, options);
  const headers = new Headers(options?.headers);
  for (const [name, value] of Object.entries(auth)) headers.set(name, value);
  return fetch(input, { ...options, headers });
}
