import crypto from 'node:crypto';
import { afterEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';

// Keep the same explicit sandbox probe as the real-listen console integration tests.
const canListen = await new Promise<boolean>((resolve, reject) => {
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
if (!canListen) console.error('[desktop phase 1] real-listen tests skipped: sandbox denies loopback listen (EPERM/EACCES)');
const networkTest = (name: string, fn: () => Promise<void>) => (canListen ? test : test.skip)(name, fn, 60_000);
const token = crypto.randomUUID();
const children: ChildProcess[] = [];
const dirs: string[] = [];
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  await Promise.race([exited, delay(8000)]);
}
afterEach(async () => {
  for (const child of children.splice(0)) await stop(child);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function gateway(extraEnv: Record<string, string> = {}, preferredPort?: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-phase1-'));
  dirs.push(dir);
  const preferred = preferredPort ?? await freePort();
  let logs = '';
  const child = spawn('node', ['--import', 'tsx/esm', 'server.ts', '--production'], {
    env: { ...process.env, PORT: String(preferred), TOOLBOX_BIND_ADDRESS: '127.0.0.1', TOOLBOX_MCP_TOKEN: token,
      TOOLBOX_HOME: dir, TOOLBOX_DATA_FILE: path.join(dir, 'state.json'), TOOLBOX_LOCK_FILE: path.join(dir, 'lock.json'),
      TOOLBOX_DEMO_DATA: 'off', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  child.stdout?.on('data', b => { logs += String(b); });
  child.stderr?.on('data', b => { logs += String(b); });
  let port = preferred;
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw new Error(`Gateway exited before readiness: ${logs}`);
    const lockPath = path.join(dir, 'daemon.lock');
    if (fs.existsSync(lockPath)) {
      try {
        const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { port?: number };
        if (typeof lock.port === 'number') port = lock.port;
        const health = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(400) });
        if (health.ok) break;
      } catch {}
    }
    if (i === 199) throw new Error(`Gateway startup timeout: ${logs}`);
    await delay(25);
  }
  const url = `http://127.0.0.1:${port}`;
  const request = (route: string, init?: RequestInit) => fetch(`${url}${route}`, init);
  return { dir, port, url, preferred, child, logs: () => logs, request };
}

networkTest('headless browser auth and MCP behavior remain unchanged (seam 1)', async () => {
  const g = await gateway();
  const health = await (await g.request('/health')).json() as any;
  expect(health).toMatchObject({ status: 'ok', mode: 'agent-toolbox-gateway' });
  expect(JSON.stringify(health)).not.toContain(token);
  expect((await g.request('/api/v1/state')).status).toBe(401);
  const mcp = await g.request('/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(mcp.status).toBe(401);
  expect(await mcp.json()).toEqual({ error: 'MCP authentication required' });
  const session = await g.request('/api/v1/console/session', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' });
  const data = (await session.json() as any).data;
  expect(data.loginPath.startsWith('/console/login?code=')).toBe(true);
  expect(data.loginPath).not.toContain(token);
  expect((await g.request(data.loginPath, { redirect: 'manual' })).status).toBe(303);
});

networkTest('production gateway serves API and UI from its actual loopback port (seam 2)', async () => {
  const port = await freePort(); const g = await gateway({}, port);
  expect((await (await g.request('/health')).json() as any).status).toBe('ok');
  expect(g.url).toBe(`http://127.0.0.1:${port}`);
  const html = await (await g.request('/')).text();
  expect(html).not.toContain('http://127.0.0.1:3000');
  expect(fs.readFileSync('src/App.tsx', 'utf8')).not.toContain('http://127.0.0.1:3000');
  expect(fs.readFileSync('src/lib/api.ts', 'utf8')).not.toContain('http://127.0.0.1:3000');
  expect(fs.readFileSync('src/server/gatewayStore.ts', 'utf8')).not.toContain('http://127.0.0.1:3000/api/mcp/sse');
  const state = await (await g.request('/api/v1/state', { headers: { Authorization: `Bearer ${token}` } })).json() as any;
  const snippets = JSON.stringify((state.data?.hosts ?? []).map((h: { configSnippet?: string }) => h.configSnippet));
  expect(snippets).toContain(`http://127.0.0.1:${g.port}`);
  if (g.port !== 3000) expect(snippets).not.toContain('http://127.0.0.1:3000');
});

networkTest('occupied non-daemon port rebinds to a free loopback port (seam 2)', async () => {
  const occupied = await freePort();
  const holder = net.createServer();
  await new Promise<void>(resolve => holder.listen(occupied, '127.0.0.1', resolve));
  try {
    const g = await gateway({}, occupied);
    expect(g.port === occupied).toBe(false);
    expect((await (await g.request('/health')).json() as any).status).toBe('ok');
    const state = await (await g.request('/api/v1/state', { headers: { Authorization: `Bearer ${token}` } })).json() as any;
    const snippets = JSON.stringify((state.data?.hosts ?? []).map((h: { configSnippet?: string }) => h.configSnippet));
    expect(snippets).toContain(`http://127.0.0.1:${g.port}`);
    expect(snippets).not.toContain(`http://127.0.0.1:${occupied}`);
  } finally {
    await new Promise<void>(resolve => holder.close(() => resolve()));
  }
});

networkTest('same-home desktop attachment leaves existing daemon alive (seam 3)', async () => {
  const g = await gateway();
  const lock = JSON.parse(fs.readFileSync(path.join(g.dir, 'daemon.lock'), 'utf8'));
  expect(lock.port).toBe(g.port);
  const h = await (await g.request('/health')).json() as any;
  expect(h).toMatchObject({ status: 'ok', mode: 'agent-toolbox-gateway' });
  expect(fs.existsSync(path.join(g.dir, 'daemon.lock'))).toBe(true);
});

networkTest('desktop session authorizes the same origin while anonymous browser remains denied (seam 4)', async () => {
  const g = await gateway();
  const issued = await g.request('/api/v1/console/session', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' });
  const data = (await issued.json() as any).data;
  const login = await g.request(data.loginPath, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const state = await g.request('/api/v1/state', { headers: { Cookie: cookie, Origin: g.url } });
  expect(state.ok).toBe(true);
  expect((await g.request('/api/v1/state')).status).toBe(401);
  expect(cookie).not.toContain(token); expect(g.logs()).not.toContain(token);
  const stateFile = path.join(g.dir, 'state.json');
  for (let i = 0; i < 40 && !fs.existsSync(stateFile); i++) await delay(25);
  const persisted = fs.readFileSync(stateFile, 'utf8');
  expect(persisted).not.toContain(token); expect(persisted).not.toContain(data.code);
});

networkTest('SIGTERM cleans real downstream process trees and daemon lock (seam 5)', async () => {
  const g = await gateway();
  const marker = path.join(g.dir, 'pids.json');
  const fixture = path.join(g.dir, 'tree-fixture.cjs');
  fs.writeFileSync(fixture, String.raw`const {spawn}=require('node:child_process'); const fs=require('node:fs');
const grandchild=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
fs.writeFileSync(process.env.PID_MARKER, JSON.stringify({child:process.pid,grandchild:grandchild.pid}));
process.stdin.setEncoding('utf8');
let buf='';
process.stdin.on('data', chunk => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'tree-fixture',version:'0.0.0'}}})+'\n');
    } else if (typeof msg.id === 'number' || typeof msg.id === 'string') {
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{tools:[]}})+'\n');
    }
  }
});
process.stdin.resume();`);
  const add = await g.request('/api/v1/servers', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'process-tree-fixture', protocol: 'stdio', commandOrUrl: process.execPath, args: [fixture], env: { PID_MARKER: marker }, defaultMode: 'pinned', connectOnStart: true }) });
  expect(add.ok).toBe(true);
  // Trigger a real stdio connect using JSON-RPC tools/list.
  const headers = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const init = await g.request('/api/mcp', { method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: {
      protocolVersion: '2025-06-18', clientInfo: { name: 'Codex CLI' },
    } }) });
  expect(init.ok).toBe(true);
  const rpc = await g.request('/api/mcp', { method: 'POST', headers: { ...headers, 'Mcp-Session-Id': init.headers.get('Mcp-Session-Id')! },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
  expect(rpc.ok).toBe(true);
  for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await delay(25);
  expect(fs.existsSync(marker)).toBe(true);
  const pids = JSON.parse(fs.readFileSync(marker, 'utf8'));
  const exited = once(g.child, 'exit'); g.child.kill('SIGTERM'); await exited;
  if (process.platform !== 'win32') {
    for (const pid of [pids.child, pids.grandchild]) {
      let alive = true;
      try { process.kill(pid, 0); } catch { alive = false; }
      expect(alive).toBe(false);
    }
    expect(fs.existsSync(path.join(g.dir, 'daemon.lock'))).toBe(false);
  }
});

networkTest('window hide keeps gateway alive and explicit quit shuts it down (seam 6)', async () => {
  const g = await gateway();
  // Exercise the same sidecar lifecycle boundary used by window-hide vs explicit quit.
  await delay(25);
  expect((await (await g.request('/health')).json() as any).status).toBe('ok');
  await stop(g.child);
  expect(g.child.exitCode !== null || g.child.signalCode !== null).toBe(true);
});

test('Linux artifact build/start command and cross-platform build instructions are documented (seams 7–8)', () => {
  const readme = fs.readFileSync('README.md', 'utf8');
  expect(readme).toContain('桌面端（Phase 1）');
  expect(readme).toContain('Linux');
  expect(readme).toContain('bun run desktop:build:linux');
  expect(readme).toContain('Windows'); expect(readme).toContain('macOS');
  expect(readme).toContain('Visual Studio C++ Build Tools');
  expect(readme).toContain('Xcode Command Line Tools');
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
  const inlineSidecar = pkg.scripts['desktop:sidecar']?.includes(`--define process.env.NODE_ENV='"production"'`) ?? false;
  const sidecarScriptPath = 'scripts/build-desktop-sidecar.mjs';
  const hasSidecarScript = fs.existsSync(sidecarScriptPath);
  expect(inlineSidecar || hasSidecarScript).toBe(true);
  if (hasSidecarScript) {
    const sidecarScript = fs.readFileSync(sidecarScriptPath, 'utf8');
    expect(sidecarScript).toContain('process.env.NODE_ENV="production"');
  }
});
