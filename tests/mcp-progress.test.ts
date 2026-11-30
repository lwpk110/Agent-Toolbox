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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-progress-'));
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
  expect((await rest(g, 'vault/PROGRESS_TEST', 'PUT', { value: 'vault-secret-in-progress' })).ok).toBe(true);
  expect((await rest(g, 'servers', 'POST', { name: 'alpha', protocol: 'stdio', commandOrUrl: 'node', args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/progress-mcp.ts'), 'alpha'], env: { PROGRESS_INTERNAL_MARKER: 'progress-private-env-marker', PROGRESS_COUNTER_FILE: path.join(g.dir, 'calls') }, defaultMode: 'pinned', connectOnStart: true })).ok).toBe(true);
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
function call(id: string, progressToken?: unknown, mode = 'progress', name = 'alpha__work', delayMs = 80) {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: name === 'toolbox__call_tool' ? { toolName: 'alpha__work', arguments: { mode, delayMs } } : name.startsWith('toolbox__') ? {} : { mode, delayMs }, ...(progressToken === undefined ? {} : { _meta: { progressToken, privateField: 'must-not-forward' } }) } };
}
const progressOf = (messages: any[]) => messages.filter(m => m.method === 'notifications/progress');
const echoed = (response: any) => JSON.parse(JSON.parse(response.result.content[0].text).content[0].text);
async function post(g: Gateway, sid: string, body: unknown, route = '/api/mcp') {
  return authenticatedFetch(`${g.url}${route}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': sid }, body: JSON.stringify(body) });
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
function assertProgress(messages: any[], hostToken: string | number, expected = [1, 2]) {
  const p = progressOf(messages);
  expect(p.map(m => m.params.progress)).toEqual(expected);
  for (const m of p) {
    expect(m.params.progressToken === hostToken).toBe(true);
    expect(typeof m.params.progressToken === typeof hostToken).toBe(true);
    expect(m.params.message === '[REDACTED_BY_TOOLBOX]').toBe(true);
    expect(Object.keys(m.params).sort()).toEqual(['message', 'progress', 'progressToken', 'total']);
  }
}
networkTest('legal string token streams redacted progress before its final response (2)', async () => {
  const g = await setup(); const sid = await session(g);
  const result = await completed(await post(g, sid, call('work', 'host-token-1')));
  expect(result.sse).toBe(true);
  assertProgress(result.messages, 'host-token-1');
  expect(result.messages.at(-1).id).toBe('work');
  const echo = echoed(result.messages.at(-1));
  expect(echo.receivedToken !== null && echo.receivedToken !== 'host-token-1').toBe(true);
  expect(echo.receivedKeys.sort()).toEqual(['_meta', 'arguments', 'name']);
  expect(echo.metaKeys).toEqual(['progressToken']);
});
networkTest('integer token retains its JSON type and downstream token is never persisted (2, 15)', async () => {
  const g = await setup(); const sid = await session(g);
  const { messages, sse } = await completed(await post(g, sid, call('integer', 1)));
  expect(sse).toBe(true); assertProgress(messages, 1);
  const minted = echoed(messages.at(-1)).receivedToken;
  expect(minted !== 1 && minted !== null).toBe(true);
  const state = JSON.stringify((await (await rest(g, 'state')).json()).data);
  // SIGTERM flushes the 200ms persistence debounce, matching mcp-integration.
  await stop(g.child);
  const disk = fs.readFileSync(path.join(g.dir, 'state.json'), 'utf8');
  expect(state.includes(String(minted))).toBe(false); expect(disk.includes(String(minted))).toBe(false);
  expect(JSON.stringify(progressOf(messages)).includes('progress-private-env-marker')).toBe(false);
  for (const forbidden of ['ghp_sandboxProgressPat12', 'vault-secret-in-progress']) {
    expect(JSON.stringify(progressOf(messages)).includes(forbidden)).toBe(false);
    expect(g.logs().includes(forbidden)).toBe(false);
    expect(state.includes(forbidden)).toBe(false);
  }
});
networkTest('missing and illegal tokens preserve JSON final responses and never push GET progress (1, 7)', async () => {
  const g = await setup(); const sid = await session(g); const get = await getStream(g, sid);
  try {
    for (const value of [undefined, true, {}, [], 1.5, null]) {
      const response = await post(g, sid, call('plain', value));
      expect(response.headers.get('content-type')?.includes('application/json')).toBe(true);
      expect(echoed(await response.json()).receivedToken === null).toBe(true);
    }
    await delay(100); expect(progressOf(get.messages).length).toBe(0);
  } finally { await get.close(); }
});
networkTest('silent downstream still receives a minted token; meta and unknown tools stay JSON (6, 9)', async () => {
  const g = await setup(); const sid = await session(g);
  const silent = await completed(await post(g, sid, call('silent', 'silent-token', 'silent')));
  expect(silent.sse).toBe(true); expect(progressOf(silent.messages).length).toBe(0);
  expect(echoed(silent.messages.at(-1)).receivedToken !== 'silent-token').toBe(true);
  const metaPlain = await (await post(g, sid, call('meta-plain', undefined, 'progress', 'toolbox__discover_capabilities'))).json();
  const meta = await completed(await post(g, sid, call('meta', 'meta-token', 'progress', 'toolbox__discover_capabilities')));
  expect(meta.sse).toBe(false); expect(meta.messages[0].result).toEqual(metaPlain.result);
  const unknown = await completed(await post(g, sid, call('unknown', 'unknown-token', 'progress', 'alpha__missing')));
  expect(unknown.sse).toBe(false); expect(unknown.messages[0].error.code).toBe(-32602);
});
networkTest('outer toolbox__call_tool token applies to inner real tool (8)', async () => {
  const g = await setup(); const sid = await session(g);
  const result = await completed(await post(g, sid, call('wrapped', 'wrap-token', 'progress', 'toolbox__call_tool')));
  expect(result.sse).toBe(true); assertProgress(result.messages, 'wrap-token');
  expect(echoed(result.messages.at(-1)).receivedToken !== 'wrap-token').toBe(true);
});
networkTest('legacy sessioned GET streams relay before JSON response and isolate same-name sessions (3, 4, 11)', async () => {
  const g = await setup(); const a = await session(g); const b = await session(g);
  const own = await getStream(g, a); const ownAlt = await getStream(g, a, '/api/mcp'); const other = await getStream(g, b); const anonymous = await getStream(g);
  try {
    for (const route of ['/api/mcp/messages', '/api/mcp/sse']) {
      const begin = own.messages.length; const altBegin = ownAlt.messages.length;
      const pending = post(g, a, call(route, 'legacy-token', 'late'), route);
      for (let i = 0; i < 100 && progressOf(own.messages.slice(begin)).length < 1; i++) await delay(10);
      expect(progressOf(own.messages.slice(begin)).length > 0).toBe(true);
      const response = await pending;
      expect(response.headers.get('content-type')?.includes('application/json')).toBe(true);
      expect(echoed(await response.json()).receivedToken !== 'legacy-token').toBe(true);
      await delay(150); assertProgress(own.messages.slice(begin), 'legacy-token'); assertProgress(ownAlt.messages.slice(altBegin), 'legacy-token');
    }
    expect(progressOf(other.messages).length).toBe(0); expect(progressOf(anonymous.messages).length).toBe(0);
  } finally { await Promise.all([own.close(), ownAlt.close(), other.close(), anonymous.close()]); }
});
networkTest('concurrent POST streams isolate different calls and duplicate in-flight host tokens (5)', async () => {
  const g = await setup(); const sid = await session(g);
  const [a, b] = await Promise.all(['token-a', 'token-b'].map(async value => completed(await post(g, sid, call(value, value)))));
  assertProgress(a.messages, 'token-a'); assertProgress(b.messages, 'token-b');
  expect(echoed(a.messages.at(-1)).receivedToken !== echoed(b.messages.at(-1)).receivedToken).toBe(true);
  const firstResponse = await post(g, sid, call('first', 'duplicate', 'progress', 'alpha__work', 150));
  const first = await stream(firstResponse);
  const later = await completed(await post(g, sid, call('second', 'duplicate')));
  expect(later.sse).toBe(false); expect(echoed(later.messages.at(-1)).receivedToken === null).toBe(true);
  expect(progressOf(later.messages).length).toBe(0);
  await first.done; assertProgress(first.messages, 'duplicate');
});
networkTest('late and nonincreasing notifications are dropped without failing the call (11, 12)', async () => {
  const g = await setup(); const sid = await session(g);
  for (const mode of ['late', 'nonincreasing']) {
    const result = await completed(await post(g, sid, call(mode, 'mode-token', mode)));
    assertProgress(result.messages, 'mode-token', mode === 'late' ? [1, 2] : [2]);
    expect(result.messages.at(-1).id).toBe(mode);
  }
});
async function bridge(g: Gateway) {
  const child = spawn('node', ['--import', 'tsx/esm', 'src/cli/serve-stdio.ts'], { env: { ...process.env, TOOLBOX_GATEWAY_URL: g.url, TOOLBOX_MCP_TOKEN: token, TOOLBOX_HOST: 'same-host', TOOLBOX_DEMO_DATA: 'off' }, stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child); const messages: any[] = []; let buffer = '';
  child.stdout!.on('data', chunk => {
    buffer += String(chunk); let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); if (line.trim()) messages.push(JSON.parse(line)); }
  });
  const send = (body: any) => child.stdin!.write(JSON.stringify(body) + '\n');
  const wait = async (id: string, timeoutMs = 5000) => {
    for (let i = 0; i < timeoutMs / 10; i++) { const found = messages.find(m => m.id === id); if (found) return found; if (child.exitCode !== null) throw new Error('Bridge exited'); await delay(10); }
    throw new Error('Bridge response timeout');
  };
  send(initialize); await wait('init'); return { child, messages, send, wait };
}
networkTest('stdio bridge uses initialize session and writes progress lines before final response (3, 4)', async () => {
  const g = await setup(); const a = await bridge(g); const b = await bridge(g);
  a.send(call('bridge-call', 'bridge-token'));
  const response = await a.wait('bridge-call');
  assertProgress(a.messages, 'bridge-token');
  expect(a.messages.indexOf(response) > a.messages.findIndex(m => m.method === 'notifications/progress')).toBe(true);
  expect(echoed(response).receivedToken !== 'bridge-token').toBe(true);
  await delay(100); expect(progressOf(b.messages).length).toBe(0);
});
networkTest('HITL approval, rejection and timeout preserve progress ownership without preapproval calls (10)', async () => {
  const g = await setup({ TOOLBOX_HITL_TIMEOUT_MS: '1200' }); const sid = await session(g);
  expect((await rest(g, 'tools/alpha__work', 'PATCH', { hitl: true })).ok).toBe(true);
  const get = await getStream(g, sid);
  try {
    for (const decision of ['approve', 'reject', 'timeout']) {
      const before = fs.existsSync(path.join(g.dir, 'calls')) ? fs.readFileSync(path.join(g.dir, 'calls'), 'utf8') : '';
      const begin = get.messages.length;
      const pending = post(g, sid, call(decision, 'held-token'), '/api/mcp/messages');
      let ticket: any;
      for (let i = 0; i < 100; i++) {
        ticket = (await (await rest(g, 'state')).json()).data.pendingApprovals.find((t: any) => t.toolName === 'alpha__work' && t.status === 'pending');
        if (ticket) break; await delay(10);
      }
      expect(Boolean(ticket)).toBe(true);
      expect(progressOf(get.messages.slice(begin)).length).toBe(0);
      expect((fs.existsSync(path.join(g.dir, 'calls')) ? fs.readFileSync(path.join(g.dir, 'calls'), 'utf8') : '') === before).toBe(true);
      if (decision !== 'timeout') expect((await rest(g, `hitl/${ticket.id}/resolve`, 'POST', { decision })).ok).toBe(true);
      const response = await (await pending).json();
      if (decision === 'approve') { assertProgress(get.messages.slice(begin), 'held-token'); expect(echoed(response).receivedToken !== 'held-token').toBe(true); }
      else { expect(response.error.code).toBe(-32002); expect(progressOf(get.messages.slice(begin)).length).toBe(0); }
    }
  } finally { await get.close(); }
});
networkTest('real HTTP downstream SSE relays progress live through the unified gateway (14)', async () => {
  const http = await import('node:http');
  const fixture = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    if (!('id' in body)) { res.writeHead(202); res.end(); return; }
    const reply = (result: any) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result })); };
    if (body.method === 'initialize') {
      expect(body.params.protocolVersion).toBe('2025-03-26');
      reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'http-progress', version: '1' } });
    } else if (body.method === 'tools/list') reply({ tools: [{ name: 'work', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] });
    else if (body.method === 'tools/call') {
      const receivedToken = body.params?._meta?.progressToken ?? null;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (value: unknown) => res.write(`event: message\ndata: ${JSON.stringify(value)}\n\n`);
      for (const progress of [1, 2]) {
        event({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: receivedToken, progress, total: 2, message: 'postgres://ghp_sandboxProgressPat12:vault-secret-in-progress' } }); await delay(100);
      }
      event({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ receivedToken, mode: 'progress' }) }] } }); res.end();
    } else reply({});
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
  try {
    const g = await setup();
    const base = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}/mcp`;
    const preview = await rest(g, 'import-assistant/preview', 'POST', { material: JSON.stringify({ mcpServers: { http_progress: { url: base, transport: 'http', allowPrivateNetwork: true } } }) });
    expect(preview.ok).toBe(true);
    const id = (await preview.json()).data.confirmationId;
    expect((await rest(g, `import-assistant/${id}/confirm`, 'POST', {})).ok).toBe(true);
    const sid = await session(g);
    await post(g, sid, { jsonrpc: '2.0', id: 'list', method: 'tools/list' }).then(r => r.json());
    const response = await post(g, sid, call('http-call', 'http-token', 'progress', 'http_progress__work'));
    expect(response.headers.get('content-type')?.includes('text/event-stream')).toBe(true);
    const s = await stream(response);
    for (let i = 0; i < 100 && progressOf(s.messages).length < 1; i++) await delay(5);
    expect(progressOf(s.messages).length > 0).toBe(true);
    expect(s.messages.some(m => m.id === 'http-call')).toBe(false);
    await s.done; assertProgress(s.messages, 'http-token');
    expect(echoed(s.messages.at(-1)).receivedToken !== 'http-token').toBe(true);
  } finally { await new Promise<void>(resolve => fixture.close(() => resolve())); }
});
networkTest('same host token across independent sessions and string/integer identities remain distinct (4, 5)', async () => {
  const g = await setup(); const a = await session(g); const b = await session(g);
  const [one, two] = await Promise.all([a, b].map(async sid => completed(await post(g, sid, call(sid, 'same-token')))));
  assertProgress(one.messages, 'same-token'); assertProgress(two.messages, 'same-token');
  expect(echoed(one.messages.at(-1)).receivedToken !== echoed(two.messages.at(-1)).receivedToken).toBe(true);
  const [string, integer] = await Promise.all(['1', 1].map(async value => completed(await post(g, a, call(`typed-${typeof value}`, value)))));
  assertProgress(string.messages, '1'); assertProgress(integer.messages, 1);
  expect(echoed(string.messages.at(-1)).receivedToken !== echoed(integer.messages.at(-1)).receivedToken).toBe(true);
});
networkTest('another session active silent POST stream never receives foreign progress (4)', async () => {
  const g = await setup(); const a = await session(g); const b = await session(g);
  const response = await post(g, b, call('b-silent', 'b-token', 'silent', 'alpha__work', 500));
  const silent = await stream(response);
  const active = await completed(await post(g, a, call('a-active', 'a-token')));
  assertProgress(active.messages, 'a-token');
  await silent.done; expect(progressOf(silent.messages).length).toBe(0);
  expect(echoed(silent.messages.at(-1)).receivedToken !== 'b-token').toBe(true);
});

networkTest('stdio legal-token tools/call waits beyond the old ten-second POST timeout (3)', async () => {
  const g = await setup(); const client = await bridge(g);
  client.send(call('long-silent', 'long-token', 'silent', 'alpha__work', 11000));
  const response = await client.wait('long-silent', 15000);
  expect(echoed(response).receivedToken !== 'long-token').toBe(true);
  expect(progressOf(client.messages).length).toBe(0);
});

// Keep real HTTP requests; management calls share the test gateway's local token.
function authenticatedFetch(input: string | URL | Request, options?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!url.pathname.startsWith('/api/v1/')) return fetch(input, options);
  const headers = new Headers(options?.headers);
  for (const [name, value] of Object.entries(auth)) headers.set(name, value);
  return fetch(input, { ...options, headers });
}
