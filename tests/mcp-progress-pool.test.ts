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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-progress-pool-'));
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

// These calls exercise the public gateway against actual downstream transports.
networkTest('HTTP and SSE downstream progress is delivered live before the downstream result', async () => {
  const http = await import('node:http');
  let allowResult: (() => void) | undefined;
  let downstreamFinished = false;
  const fixture = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!('id' in body)) { res.writeHead(202); res.end(); return; }
    if (body.method === 'tools/call') {
      const receivedToken = body.params?._meta?.progressToken ?? null;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const write = (message: unknown) => res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
      write({ jsonrpc: '2.0', id: body.id + 1000, method: 'notifications/progress', params: { progressToken: receivedToken, progress: 99 } });
      write({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: receivedToken, progress: 1 } });
      await new Promise<void>(resolve => { allowResult = resolve; });
      downstreamFinished = true;
      write({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ receivedToken }) }] } });
      res.end();
      return;
    }
    const result = body.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'progress-http', version: '1' } }
      : body.method === 'tools/list' ? { tools: [{ name: 'work', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }
      : {};
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
  try {
    const g = await gateway();
    for (const protocol of ['http', 'sse']) {
      downstreamFinished = false;
      allowResult = undefined;
      const added = await authenticatedFetch(`${g.url}/api/v1/servers`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: protocol, protocol, commandOrUrl: `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}/mcp`, allowPrivateNetwork: true, defaultMode: 'pinned', connectOnStart: true }) });
      expect(added.ok).toBe(true);
      // HTTP services are discovered through the existing public list seam.
      // Creating one does not perform the stdio-only connect-on-start refresh.
      const listed = await g.rpc({ jsonrpc: '2.0', id: 'list', method: 'tools/list' });
      expect(JSON.parse(listed.text).result.tools.some((tool: any) => tool.name === `${protocol}__work`)).toBe(true);
      for (let i = 0; i < 100; i++) {
        const state = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
        if (state.data.servers.some((s: any) => s.id === protocol && s.state === 'ok')) break;
        await delay(30);
      }
      const responsePromise = authenticatedFetch(`${g.url}/api/mcp`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 'work', method: 'tools/call', params: { name: `${protocol}__work`, arguments: {}, _meta: { progressToken: 'host-http' } } }) });
      const response = await Promise.race([responsePromise, delay(3000).then(() => { throw new Error('Progress was buffered behind the final result'); })]);
      expect(response.headers.get('content-type')?.includes('text/event-stream')).toBe(true);
      const reader = response.body!.getReader();
      let text = '';
      while (!text.includes('notifications/progress')) {
        const part = await Promise.race([reader.read(), delay(3000).then(() => { throw new Error('No live downstream progress'); })]);
        if (part.done) throw new Error('Stream ended before progress');
        text += new TextDecoder().decode(part.value);
      }
      expect(downstreamFinished).toBe(false);
      const notification = text.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5))).find(message => message.method === 'notifications/progress');
      expect(notification.params.progressToken === 'host-http').toBe(true);
      allowResult!();
      while (true) { const part = await reader.read(); if (part.done) break; text += new TextDecoder().decode(part.value); }
      const result = text.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5))).find(message => message.id === 'work');
      const actual = JSON.parse(result.result.content[0].text);
      const echoed = JSON.parse(actual.content[0].text);
      expect(typeof echoed.receivedToken === 'string' && echoed.receivedToken !== 'host-http').toBe(true);
    }
  } finally {
    allowResult?.();
    fixture.closeAllConnections();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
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
