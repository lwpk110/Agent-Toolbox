import crypto from 'node:crypto';
import { afterEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';

const canListen = await new Promise<boolean>((resolve, reject) => {
  const script = `const s = require('node:net').createServer(); const fs = require('node:fs'); s.on('error', e => fs.writeSync(1, JSON.stringify({ code: e.code }))); s.listen(0, '127.0.0.1', () => s.close(() => fs.writeSync(1, '{}')));`;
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
if (!canListen) console.error('[secret intercept] real-listen tests skipped: sandbox denies loopback listen (EPERM/EACCES)');
const networkTest = (name: string, fn: () => Promise<void>) => (canListen ? test : test.skip)(name, fn, 30_000);
const toolText = (response: any) => JSON.parse(response.result.content[0].text).content[0].text;
const token = crypto.randomUUID();
const auth = { Authorization: `Bearer ${token}` };
const children: ChildProcess[] = [];
const dirs: string[] = [];
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function port() {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const number = (server.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return number;
}
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  await exited;
}
afterEach(async () => {
  for (const child of children.splice(0)) await stop(child);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
async function gateway() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-intercept-'));
  dirs.push(dir);
  const number = await port();
  const url = `http://127.0.0.1:${number}`;
  const marker = path.join(dir, 'calls');
  const child = spawn('node', ['--import', 'tsx/esm', 'server.ts', '--production'], {
    env: { ...process.env, PORT: String(number), TOOLBOX_MCP_TOKEN: token, TOOLBOX_DATA_FILE: path.join(dir, 'state.json'), TOOLBOX_LOCK_FILE: path.join(dir, 'lock.json'), TOOLBOX_DEMO_DATA: 'off', TOOLBOX_FIXTURE: 'off' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let logs = '';
  child.stdout?.on('data', chunk => { logs += String(chunk); });
  child.stderr?.on('data', chunk => { logs += String(chunk); });
  const rest = (route: string, method = 'GET', body?: unknown) => fetch(`${url}/api/v1/${route}`, {
    method, headers: { ...auth, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await rest('state')).ok) break; } catch {}
    if (child.exitCode !== null) throw new Error('Gateway exited before readiness');
    await delay(30);
  }
  const added = await rest('servers', 'POST', {
    name: 'secret-probe', protocol: 'stdio', commandOrUrl: 'node', args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/secret-probe-mcp.ts')],
    cwd: process.cwd(), env: { SECRET_PROBE_MARKER: marker }, defaultMode: 'pinned', connectOnStart: true,
  });
  expect(added.ok).toBe(true);
  const rpc = async (body: unknown, route = '/api/mcp') => fetch(`${url}${route}`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json', 'x-toolbox-host': 'Codex CLI' }, body: JSON.stringify(body),
  });
  const calls = () => fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  return { dir, url, marker, rpc, rest, calls, logs: () => logs };
}

networkTest('real HTTP tools/call blocks nested secret arguments before downstream and allows clean arguments', async () => {
  const g = await gateway();
  const secret = 'ghp_abcdefghijklmnopqrstuvwxyz123456';
  const blocked = await (await g.rpc({ jsonrpc: '2.0', id: 'blocked', method: 'tools/call', params: { name: 'secret_probe__probe', arguments: { nested: [{ value: secret }] } } })).json();
  expect(blocked.error.code).toBe(-32007);
  expect(blocked.error.message).toBe('Tool call blocked: secret detected in arguments');
  expect(JSON.stringify(blocked)).not.toContain(secret);
  expect(g.calls()).toBe(0);
  const clean = await (await g.rpc({ jsonrpc: '2.0', id: 'clean', method: 'tools/call', params: { name: 'secret_probe__probe', arguments: { value: 'ordinary' } } })).json();
  expect(toolText(clean)).toBe('probe-ok');
  expect(g.calls()).toBe(1);
  expect(g.logs()).not.toContain(secret);
});

networkTest('Vault plaintext is blocked after wrapper unwrapping while vault references pass through', async () => {
  const g = await gateway();
  const vaultSecret = 'vault-secret-in-intercept';
  expect((await g.rest('vault/INTERCEPT_TEST', 'PUT', { value: vaultSecret })).ok).toBe(true);
  const inner = (arguments_: unknown) => ({ jsonrpc: '2.0', id: crypto.randomUUID(), method: 'tools/call', params: {
    name: 'toolbox__call_tool', arguments: { toolName: 'secret_probe__probe', arguments: arguments_ },
  } });
  const blockedVault = await (await g.rpc({ jsonrpc: '2.0', id: 'vault-block', method: 'tools/call', params: { name: 'secret_probe__probe', arguments: { nested: { token: vaultSecret } } } })).json();
  expect(blockedVault.error.code).toBe(-32007);
  expect(JSON.stringify(blockedVault)).not.toContain(vaultSecret);
  expect(g.calls()).toBe(0);
  const blockedWrapped = await (await g.rpc(inner({ nested: ['sk-abcdefghijklmnopqrstuvwxyz1234'] }))).json();
  expect(blockedWrapped.error.code).toBe(-32007);
  expect(g.calls()).toBe(0);
  const cleanWrapped = await (await g.rpc(inner({ text: 'vault://INTERCEPT_TEST' }))).json();
  expect(toolText(cleanWrapped)).toContain('probe-ok');
  expect(g.calls()).toBe(1);
  const short = 'tiny';
  const shortPut = await g.rest('vault/SHORT_TEST', 'PUT', { value: short });
  expect(shortPut.ok).toBe(false);
  expect(shortPut.status).toBe(400);
  const shortResult = await (await g.rpc({ jsonrpc: '2.0', id: 'short-vault', method: 'tools/call', params: { name: 'secret_probe__probe', arguments: { value: short } } })).json();
  expect(toolText(shortResult)).toContain('probe-ok');
  expect(g.calls()).toBe(2);
});

networkTest('Skill scripts are checked before execution and clean calls still execute', async () => {
  const g = await gateway();
  expect((await g.rest('skills/import-directory', 'POST', { relativeDir: 'runtime-probe' })).ok).toBe(true);
  expect((await g.rest('skills/runtime-probe/mount', 'POST', { host: 'Codex CLI' })).ok).toBe(true);
  const state: any = await (await g.rest('state')).json();
  const skill: any = state.data.skills.find((item: any) => item.id === 'runtime-probe');
  const toolName = skill.attachedTools[0].name;
  const blocked = await (await g.rpc({ jsonrpc: '2.0', id: 'skill-block', method: 'tools/call', params: { name: toolName, arguments: { token: 'ghp_abcdefghijklmnopqrstuvwxyz123456' } } })).json();
  expect(blocked.error.code).toBe(-32007);
  expect(JSON.stringify(blocked)).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456');
  const clean = await (await g.rpc({ jsonrpc: '2.0', id: 'skill-clean', method: 'tools/call', params: { name: toolName, arguments: { token: 'fixture-only' } } })).json();
  expect(toolText(clean)).toContain('AGENT_TOOLBOX_SKILL_PROBE_OK');
  expect(toolText(clean)).toContain('fixture-only');
  expect(g.logs()).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456');
});

networkTest('secret calls bypass HITL tickets; clean calls retain HITL behavior', async () => {
  const g = await gateway();
  expect((await g.rest('tools/secret_probe__probe', 'PATCH', { hitl: true })).ok).toBe(true);
  const blocked = await (await g.rpc({ jsonrpc: '2.0', id: 'hitl-block', method: 'tools/call', params: { name: 'secret_probe__probe', arguments: { value: 'AKIA1234567890ABCDEF' } } })).json();
  expect(blocked.error.code).toBe(-32007);
  expect(g.calls()).toBe(0);
  const beforeClean = (await (await g.rest('state')).json()).data;
  expect(beforeClean.pendingApprovals.filter((item: any) => item.status === 'pending')).toEqual([]);
  const pendingCall = g.rpc({ jsonrpc: '2.0', id: 'hitl-clean', method: 'tools/call', params: { name: 'secret_probe__probe', arguments: { value: 'ordinary' } } });
  let state: any;
  for (let i = 0; i < 100; i++) {
    state = (await (await g.rest('state')).json()).data;
    if (state.pendingApprovals.some((item: any) => item.status === 'pending')) break;
    await delay(20);
  }
  const ticket = state.pendingApprovals.find((item: any) => item.status === 'pending');
  expect(ticket).toBeDefined();
  expect((await g.rest(`hitl/${ticket.id}/resolve`, 'POST', { decision: 'reject' })).ok).toBe(true);
  const hitlResult = await (await pendingCall).json();
  expect(hitlResult.error.code).toBe(-32002);
  expect(g.calls()).toBe(0);
});

networkTest('redact switch disables argument interception and response policy rejects only when enabled', async () => {
  const g = await gateway();
  const secret = 'ghp_abcdefghijklmnopqrstuvwxyz123456';
  expect((await g.rest('middleware/redact', 'PATCH', { enabled: false })).ok).toBe(true);
  const unredacted = await (await g.rpc({ jsonrpc: '2.0', id: 'disabled', method: 'tools/call', params: { name: 'secret_probe__probe', arguments: { value: secret, response: secret } } })).json();
  expect(toolText(unredacted)).toContain(secret);
  expect(g.calls()).toBe(1);
  expect((await g.rest('middleware/redact', 'PATCH', { enabled: true })).ok).toBe(true);
  const vaultSecret = 'vault-secret-in-intercept';
  expect((await g.rest('vault/RESPONSE_TEST', 'PUT', { value: vaultSecret })).ok).toBe(true);
  const defaultRedact = await (await g.rpc({ jsonrpc: '2.0', id: 'default-response', method: 'tools/call', params: { name: 'secret_probe__probe', arguments: { leak: true } } })).json();
  expect(toolText(defaultRedact)).toContain('[REDACTED_BY_TOOLBOX]');
  expect(toolText(defaultRedact)).not.toContain(secret);
  expect(toolText(defaultRedact)).not.toContain(vaultSecret);
  const configured = await g.rest('middleware/redact', 'PATCH', { config: { responsePolicy: 'reject' } });
  expect(configured.ok).toBe(true);
  const rejected = await (await g.rpc({ jsonrpc: '2.0', id: 'reject-response', method: 'tools/call', params: { name: 'secret_probe__probe', arguments: { leak: true } } })).json();
  expect(rejected.error.code).toBe(-32008);
  expect(rejected.error.message).toBe('Tool call blocked: secret detected in response');
  expect(JSON.stringify(rejected)).not.toContain(secret);
  expect(JSON.stringify(rejected)).not.toContain(vaultSecret);
  expect(g.calls()).toBe(3);
  const audit = JSON.stringify((await (await g.rest('state')).json()).data.auditLogs);
  expect(audit).not.toContain(secret);
  expect(audit).not.toContain(vaultSecret);
  const invalid = await g.rest('middleware/redact', 'PATCH', { config: { responsePolicy: 'invalid' } });
  expect(invalid.status).toBe(400);
  expect(JSON.stringify(await invalid.json())).toContain('INVALID_MIDDLEWARE');
  expect((await g.rest('middleware/redact', 'PATCH', { config: { responsePolicy: 'reject' } })).ok).toBe(true);
  expect((await g.rest('middleware/redact', 'PATCH', { enabled: false })).ok).toBe(true);
  const disabledPolicy = await (await g.rpc({ jsonrpc: '2.0', id: 'disabled-policy', method: 'tools/call', params: { name: 'secret_probe__probe', arguments: { response: secret } } })).json();
  expect(toolText(disabledPolicy)).toContain(secret);
  expect(g.calls()).toBe(4);
  expect(g.logs()).not.toContain(secret);
  expect(g.logs()).not.toContain(vaultSecret);
});

networkTest('stdio bridge receives the same pre-forward secret rejection', async () => {
  const g = await gateway();
  const child = spawn('node', ['--import', 'tsx/esm', 'src/cli/serve-stdio.ts'], {
    env: { ...process.env, TOOLBOX_GATEWAY_URL: g.url, TOOLBOX_MCP_TOKEN: token, TOOLBOX_HOST: 'Codex CLI', TOOLBOX_DEMO_DATA: 'off' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  let buffer = '';
  const messages: any[] = [];
  child.stdout!.on('data', chunk => {
    buffer += String(chunk);
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });
  const send = (body: unknown) => child.stdin!.write(JSON.stringify(body) + '\n');
  send({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Codex CLI' } } });
  for (let i = 0; i < 200 && !messages.some(message => message.id === 'init'); i++) await delay(20);
  send({ jsonrpc: '2.0', id: 'stdio-block', method: 'tools/call', params: { name: 'secret_probe__probe', arguments: { nested: ['ghp_abcdefghijklmnopqrstuvwxyz123456'] } } });
  for (let i = 0; i < 200 && !messages.some(message => message.id === 'stdio-block'); i++) await delay(20);
  const blocked = messages.find(message => message.id === 'stdio-block');
  expect(blocked.error.code).toBe(-32007);
  expect(g.calls()).toBe(0);
  send({ jsonrpc: '2.0', id: 'stdio-clean', method: 'tools/call', params: { name: 'secret_probe__probe', arguments: {} } });
  for (let i = 0; i < 200 && !messages.some(message => message.id === 'stdio-clean'); i++) await delay(20);
  expect(toolText(messages.find(message => message.id === 'stdio-clean'))).toBe('probe-ok');
  expect(g.calls()).toBe(1);
  child.stdin!.end();
});
