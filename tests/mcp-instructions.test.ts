import { testMcpClient } from './helpers/mcpClient';
import { waitForGatewayState } from './helpers/waitForGatewayState';
import { pathToFileURL } from 'node:url';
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-integration-'));
  dirs.push(dir);
  const number = await port();
  const url = `http://127.0.0.1:${number}`;
  const dataFile = path.join(dir, 'state.json');
  const lockFile = path.join(dir, 'toolbox.lock.json');
  let logs = '';
  const sessions = new Map<string, Promise<string>>();
  async function start() {
    sessions.clear();
    const child = spawn('node', ['--import', 'tsx/esm', 'server.ts', '--production'], { env: { ...process.env, PORT: String(number), TOOLBOX_HOME: dir, TOOLBOX_MCP_TOKEN: token, TOOLBOX_DATA_FILE: dataFile, TOOLBOX_LOCK_FILE: lockFile, TOOLBOX_DEMO_DATA: 'off', ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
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
  const rpc = testMcpClient(url, auth, sessions);
  return { dir, child, start, url, rpc, logs: () => logs };
}

const DEFAULT = [
  'Agent-Toolbox is your unified MCP gateway, dynamic Dual-Layer Skill runtime, and Cross-Agent Knowledge/Memory hub.',
  'To keep context lean, only core meta-tools and Pinned tools are shown in tools/list by default.',
  'Workflow:',
  '1. Call toolbox__discover_capabilities({ query }) to find Lazy MCP tools or Standby Skills.',
  '2. Call toolbox__inspect_schema({ toolName }) to view full parameters before calling a Lazy tool.',
  '3. Call toolbox__call_tool({ toolName, arguments }) to invoke any Lazy tool or mounted Skill tool (works even if your client does not reload tools/list dynamically).',
  '4. Call toolbox__load_skill({ skillId }) to mount SKILL.md SOP + tools, toolbox__read_skill_file to read L3 references/scripts, and toolbox__remember to share cross-agent engineering memory.',
].join('\n');
const initialize = { jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'fixture-host' } } };
async function init(g: Awaited<ReturnType<typeof gateway>>, route = '/api/mcp/messages') {
  return JSON.parse((await g.rpc(initialize, 'Codex CLI', route)).text).result;
}
networkTest('initialize exposes the unchanged default and unchanged capabilities on each route', async () => {
  const g = await gateway();
  for (const route of ['/api/mcp', '/api/mcp/messages', '/api/mcp/sse']) {
    const result = await init(g, route);
    expect(result.instructions === DEFAULT).toBe(true);
    expect(result.capabilities).toEqual({ tools: { listChanged: true }, resources: {}, prompts: {}, completions: {} });
  }
  const setting = await (await authenticatedFetch(`${g.url}/api/v1/settings/mcp-instructions`)).json();
  expect(setting.data.instructions === null).toBe(true);
  const snapshot = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(snapshot.data.mcpGatewayInstructions === null).toBe(true);
  expect(snapshot.data.visibility.showDemo).toBe(false);
});

type Gateway = Awaited<ReturnType<typeof gateway>>;
const ALPHA = 'alpha-visible-instructions [REDACTED_BY_TOOLBOX] [REDACTED_BY_TOOLBOX]';
const BETA = 'beta-visible-instructions';
const GAMMA = 'gamma-should-not-appear';
const expected = (prefix = DEFAULT, gamma = true) => [prefix, ALPHA, BETA, ...(gamma ? [GAMMA] : [])].filter(s => s.length > 0).join('\n\n');
async function rest(g: Gateway, route: string, method = 'GET', body?: unknown) {
  const response = await authenticatedFetch(`${g.url}/api/v1/${route}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() };
}
async function add(g: Gateway, name: string, variant?: string, connectOnStart = true) {
  const response = await rest(g, 'servers', 'POST', { name, protocol: 'stdio', commandOrUrl: 'node', args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/instructions-mcp.ts'), name, ...(variant ? [variant] : [])], env: { INSTRUCTIONS_INTERNAL_MARKER: 'internal-env-must-not-appear' }, defaultMode: 'pinned', connectOnStart });
  expect(response.status).toBe(200);
}
async function ready(g: Gateway, names = ['alpha', 'beta', 'gamma']) {
  for (let i = 0; i < 100; i++) {
    const state = (await rest(g, 'state')).body.data;
    if (names.every(name => state.servers.some((s: any) => s.id === name && s.state === 'ok' && s.tools.some((t: any) => t.name === `${name}__safe`)))) {
      const text = (await init(g)).instructions || '';
      if (names.filter(n => n !== 'gamma').every(n => text.includes(`${n}-visible-instructions`))) return;
    }
    await delay(30);
  }
  throw new Error('Instructions fixture readiness timeout');
}
async function populated(variant?: string) {
  const g = await gateway();
  expect((await rest(g, 'vault/INSTRUCTIONS_TEST', 'PUT', { value: 'vault-secret-in-instructions' })).status).toBe(200);
  for (const name of ['alpha', 'beta', 'gamma']) await add(g, name, name === 'gamma' ? variant : undefined);
  await ready(g);
  return g;
}
async function rpc(g: Gateway, method: string, params = {}) {
  return JSON.parse((await g.rpc({ jsonrpc: '2.0', id: method, method, params })).text);
}
networkTest('visible instructions compose in server order, redact once, retain URI latecomers and keep tools usable (2, 11–15)', async () => {
  const g = await populated();
  for (const route of ['/api/mcp', '/api/mcp/messages', '/api/mcp/sse']) expect((await init(g, route)).instructions === expected()).toBe(true);
  const resources = (await rpc(g, 'resources/list')).result.resources;
  expect(resources.filter((r: any) => r.uri === 'fixture://shared/doc').map((r: any) => r.name)).toEqual(['alpha__shared']);
  expect((await rpc(g, 'tools/list')).result.tools.some((t: any) => t.name === 'beta__safe')).toBe(true);
  expect(JSON.parse((await rpc(g, 'tools/call', { name: 'beta__safe', arguments: {} })).result.content[0].text).content[0].text).toBe('beta-safe-result');
  const state = (await rest(g, 'state')).body.data;
  expect(state.visibility.showDemo).toBe(false);
  const output = JSON.stringify({ logs: g.logs(), audit: state.auditLogs });
  for (const forbidden of ['alpha-visible-instructions', 'ghp_sandboxInstructionsPat12', 'vault-secret-in-instructions']) expect(output.includes(forbidden)).toBe(false);
  expect((await init(g)).instructions.includes('internal-env-must-not-appear')).toBe(false);
});
networkTest('operator can override, restore, empty and preserve whitespace; invalid PUT leaves storage unchanged (3–4)', async () => {
  const g = await populated();
  for (const value of ['operator-override-text', null, '', '  \n ']) {
    expect((await rest(g, 'settings/mcp-instructions', 'PUT', { instructions: value })).body.data.instructions === value).toBe(true);
    expect((await rest(g, 'settings/mcp-instructions')).body.data.instructions === value).toBe(true);
    expect((await rest(g, 'state')).body.data.mcpGatewayInstructions === value).toBe(true);
    expect((await init(g)).instructions === expected(value ?? DEFAULT)).toBe(true);
  }
  for (const invalid of [{}, { instructions: 1 }, { instructions: null, extra: true }, [], null, 'text', { instructions: false }]) {
    const result = await rest(g, 'settings/mcp-instructions', 'PUT', invalid);
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe('INVALID_MCP_INSTRUCTIONS');
    expect((await rest(g, 'settings/mcp-instructions')).body.data.instructions === '  \n ').toBe(true);
    expect((await init(g)).instructions === expected('  \n ')).toBe(true);
  }
});
networkTest('empty gateway with no recorded downstream omits instructions', async () => {
  const g = await gateway();
  await rest(g, 'settings/mcp-instructions', 'PUT', { instructions: '' });
  expect(Object.hasOwn(await init(g), 'instructions')).toBe(false);
});
networkTest('override persists; old, invalid, null and empty restored values retain valid state (5)', async () => {
  const g = await gateway();
  await rest(g, 'settings/mcp-instructions', 'PUT', { instructions: 'operator-override-text' });
  let child = g.child;
  const file = path.join(g.dir, 'state.json');
  await waitForGatewayState(file, state => state.mcpGatewayInstructions === 'operator-override-text');
  await stop(child);
  child = await g.start();
  expect((await init(g)).instructions === 'operator-override-text').toBe(true);
  for (const value of [undefined, 123, {}, null, '']) {
    await stop(child);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value === undefined) delete saved.mcpGatewayInstructions;
    else saved.mcpGatewayInstructions = value;
    fs.writeFileSync(file, JSON.stringify(saved));
    child = await g.start();
    const result = await init(g);
    expect(value === '' ? !Object.hasOwn(result, 'instructions') : result.instructions === DEFAULT).toBe(true);
    expect((await rest(g, 'settings/mcp-instructions')).body.data.instructions === (value === '' ? '' : null)).toBe(true);
    expect(fs.readdirSync(g.dir).some(f => f.includes('.corrupt-'))).toBe(false);
  }
});
networkTest('disabled instructions disappear and return after reenable (6)', async () => {
  const g = await populated();
  expect((await rest(g, 'servers/gamma', 'PATCH', { enabled: false })).status).toBe(200);
  expect((await init(g)).instructions === expected(DEFAULT, false)).toBe(true);
  await rest(g, 'servers/gamma', 'PATCH', { enabled: true });
  await rpc(g, 'tools/list'); // Reconnect through the existing public list seam, never ping.
  await ready(g);
  expect((await init(g)).instructions === expected()).toBe(true);
});
for (const scenario of ['quarantined', 'demo', 'fixture']) {
  networkTest(`persisted ${scenario} service contributes no instructions (7–8, 12)`, async () => {
    const g = await populated();
    const file = path.join(g.dir, 'state.json');
    await waitForGatewayState(file, state => ['alpha', 'beta', 'gamma'].every(id => state.servers.some((server: any) => server.id === id)));
    await stop(g.child);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const gamma = saved.servers.find((s: any) => s.id === 'gamma');
    if (scenario === 'quarantined') gamma.state = 'quarantined';
    else gamma.origin = scenario;
    saved.visibility.showDemo = false;
    saved.visibility.showFixtures = false;
    fs.writeFileSync(file, JSON.stringify(saved));
    await g.start();
    await ready(g, ['alpha', 'beta']);
    if (scenario === 'quarantined') expect((await rest(g, 'state')).body.data.servers.find((s: any) => s.id === 'gamma').state).toBe('quarantined');
    expect((await init(g)).instructions === expected(DEFAULT, false)).toBe(true);
  });
}
for (const variant of ['empty', 'missing', 'nonstring']) {
  networkTest(`downstream ${variant} instructions are absent (9)`, async () => {
    const g = await populated(variant);
    expect((await init(g)).instructions === expected(DEFAULT, false)).toBe(true);
  });
}
networkTest('unconnected downstream does not delay host initialize or trigger a handshake (10)', async () => {
  const g = await gateway();
  await rest(g, 'vault/INSTRUCTIONS_TEST', 'PUT', { value: 'vault-secret-in-instructions' });
  await add(g, 'alpha');
  await add(g, 'beta');
  await ready(g, ['alpha', 'beta']);
  await add(g, 'gamma', undefined, false);
  const result = await Promise.race([init(g), delay(1500).then(() => { throw new Error('Host initialize waited for unavailable downstream'); })]);
  expect(result.instructions === expected(DEFAULT, false)).toBe(true);
});
networkTest('stdio bridge returns the same composed instructions as HTTP (14)', async () => {
  const g = await populated();
  const bridge = spawn('node', ['--import', 'tsx/esm', 'src/cli/serve-stdio.ts'], {
    env: { ...process.env, TOOLBOX_GATEWAY_URL: g.url, TOOLBOX_MCP_TOKEN: token, TOOLBOX_HOST: 'Codex CLI' }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(bridge);
  const result = new Promise<any>((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('Bridge initialize timeout')), 3000);
    bridge.on('error', error => { clearTimeout(timer); reject(error); });
    bridge.stdout.on('data', chunk => {
      buffer += String(chunk);
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        const msg = JSON.parse(line);
        if (msg.id === initialize.id) { clearTimeout(timer); resolve(msg); }
      }
    });
  });
  bridge.stdin.write(JSON.stringify(initialize) + '\n');
  expect((await result).result.instructions === expected()).toBe(true);
  await stop(bridge);
});
networkTest('in-flight downstream handshake never blocks host initialize (10)', async () => {
  const g = await gateway();
  await rest(g, 'vault/INSTRUCTIONS_TEST', 'PUT', { value: 'vault-secret-in-instructions' });
  await add(g, 'alpha');
  await add(g, 'beta');
  // Delay starting the real gamma fixture, leaving POST awaiting its real handshake.
  const fixture = pathToFileURL(path.resolve('tests/fixtures/instructions-mcp.ts')).href;
  const pending = rest(g, 'servers', 'POST', {
    name: 'gamma', protocol: 'stdio', commandOrUrl: 'node', trustedCommand: true,
    args: ['--import', 'tsx/esm', '-e', `process.argv[2] = 'gamma'; setTimeout(() => import(${JSON.stringify(fixture)}), 2500)`],
    connectOnStart: true, defaultMode: 'pinned',
  });
  for (let i = 0; i < 100; i++) {
    if ((await rest(g, 'state')).body.data.servers.some((s: any) => s.id === 'gamma')) break;
    await delay(10);
  }
  const result = await Promise.race([init(g), delay(1000).then(() => { throw new Error('Host initialize waited for downstream handshake'); })]);
  expect(result.instructions === expected(DEFAULT, false)).toBe(true);
  expect((await pending).status).toBe(200);
  expect((await init(g)).instructions === expected()).toBe(true);
});

// Keep real HTTP requests; management calls share the test gateway's local token.
function authenticatedFetch(input: string | URL | Request, options?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!url.pathname.startsWith('/api/v1/')) return fetch(input, options);
  const headers = new Headers(options?.headers);
  for (const [name, value] of Object.entries(auth)) headers.set(name, value);
  return fetch(input, { ...options, headers });
}
