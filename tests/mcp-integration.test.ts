import { initializeMcp, testMcpClient } from './helpers/mcpClient';
import { waitForGatewayState } from './helpers/waitForGatewayState';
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
const networkTest = canListen ? test : test.skip;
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
      if (child.exitCode !== null) throw new Error(`Gateway exited: ${logs}`);
      await delay(30);
    }
    throw new Error(`Gateway startup timeout: ${logs}`);
  }
  const child = await start();
  const rpc = testMcpClient(url, auth, sessions);
  return { dir, child, start, url, rpc, logs: () => logs,
    waitForState: (matches: Parameters<typeof waitForGatewayState>[1]) => waitForGatewayState(dataFile, matches) };
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc >>> 0;
});
function fixtureCrc32(data: Buffer) {
  let crc = 0xffffffff;
  for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}
function mcpbFixture() {
  const contents = new Map([
    ['manifest.json', Buffer.from(JSON.stringify({
      manifest_version: '0.2', name: 'integrity-fixture', version: '1.0.0',
      server: { type: 'node', entry_point: 'server.js', mcp_config: { command: 'node', args: ['${__dirname}/server.js'], env: {} } },
    }))],
    ['server.js', Buffer.from('process.exit(0);')],
  ]);
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [filename, data] of contents) {
    const name = Buffer.from(filename);
    const crc = fixtureCrc32(data);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(name.length, 26);
    local.push(localHeader, name, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(name.length, 28);
    centralHeader.writeUInt32LE(0x81a40000, 38);
    centralHeader.writeUInt32LE(offset, 42);
    central.push(centralHeader, name);
    offset += localHeader.length + name.length + data.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(contents.size, 8);
  end.writeUInt16LE(contents.size, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralBytes, end]);
}

networkTest('unauthenticated tools/list on /api/mcp is rejected', async () => {
  const g = await gateway();
  const response = await authenticatedFetch(`${g.url}/api/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'unauthenticated', method: 'tools/list' }),
  });
  expect(response.status).toBe(401);
});

networkTest('all MCP entries reject bad credentials and non-local browser authorities', async () => {
  const g = await gateway();
  for (const [route, method] of [['/api/mcp', 'POST'], ['/api/mcp/messages', 'POST'], ['/api/mcp/sse', 'POST'], ['/api/mcp', 'GET'], ['/api/mcp/sse', 'GET']]) {
    for (const headers of [ {}, { Authorization: 'Bearer wrong' },
      { ...auth, Origin: 'https://evil.example' }, { ...auth, Origin: 'null' },
      { ...auth, Origin: 'http://localhost.evil.example' }, { ...auth, Host: 'evil.example' }]) {
      const response = await authenticatedFetch(`${g.url}${route}`, { method, headers: headers as Record<string, string> });
      expect(response.status === 401 || response.status === 403).toBe(true);
    }
  }
});

async function addHitlProbe(g: Awaited<ReturnType<typeof gateway>>, marker: string) {
  const added = await authenticatedFetch(`${g.url}/api/v1/servers`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'hitl-probe', protocol: 'stdio', commandOrUrl: 'node',
      args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/hitl-probe-mcp.ts')],
      cwd: process.cwd(), env: { HITL_MARKER_FILE: marker }, defaultMode: 'pinned',
    }),
  });
  expect(added.ok).toBe(true);
  const scoped = await authenticatedFetch(`${g.url}/api/v1/hosts/codex/scope`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'full' }),
  });
  expect(scoped.ok).toBe(true);
}

networkTest('stdio registration rejects shell commands and allowed node tools work through the unified MCP entry', async () => {
  const g = await gateway({ ALLOWLIST_HOST_SECRET: 'host-secret-must-not-leak' });
  for (const [name, commandOrUrl] of [['rejected-bash', 'bash'], ['rejected-meta', 'node;touch /tmp/stdio-allowlist-marker']]) {
    const response = await authenticatedFetch(`${g.url}/api/v1/servers`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, protocol: 'stdio', commandOrUrl, args: [], defaultMode: 'pinned' }),
    });
    expect(response.ok).toBe(false);
  }
  const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(state.data.servers.some((server: any) => server.id === 'rejected-bash' || server.id === 'rejected-meta')).toBe(false);

  const added = await authenticatedFetch(`${g.url}/api/v1/servers`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'allowlist-fixture', protocol: 'stdio', commandOrUrl: 'node',
      args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/allowlist-mcp.ts')],
      cwd: process.cwd(), defaultMode: 'pinned', env: { ALLOWLIST_DECLARED: 'declared-value' },
    }),
  });
  expect(added.ok).toBe(true);
  const listed = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'allowlist-list', method: 'tools/list' }, 'Codex CLI', '/api/mcp')).text);
  expect(listed.result.tools.some((tool: any) => tool.name === 'allowlist_fixture__echo')).toBe(true);
  const called = JSON.parse((await g.rpc({
    jsonrpc: '2.0', id: 'allowlist-call', method: 'tools/call',
    params: { name: 'allowlist_fixture__echo', arguments: {} },
  }, 'Codex CLI', '/api/mcp')).text);
  const probeText = String(called.result.content[0].text);
  expect(probeText).toContain('declared-value');
  expect(probeText).not.toContain('host-secret-must-not-leak');
});

networkTest('stdio command policy covers console update, mcp.json import, and import-assistant confirmation', async () => {
  const g = await gateway();
  const added = await authenticatedFetch(`${g.url}/api/v1/servers`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'update-probe', protocol: 'stdio', commandOrUrl: 'node', connectOnStart: false, defaultMode: 'pinned' }),
  });
  expect(added.ok).toBe(true);
  const update = await authenticatedFetch(`${g.url}/api/v1/servers/update-probe`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandOrUrl: 'curl' }),
  });
  expect(update.ok).toBe(false);
  const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(state.data.servers.find((server: any) => server.id === 'update-probe').commandOrUrl).toBe('node');

  const jsonImport = await authenticatedFetch(`${g.url}/api/v1/servers/import-json`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ rawJson: JSON.stringify({ mcpServers: { badImport: { command: 'bash', args: [] } } }), defaultMode: 'pinned' }),
  });
  expect(jsonImport.ok).toBe(false);

  const preview = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ material: JSON.stringify({ mcpServers: { importedBad: { command: 'bash', trustedCommand: true, customCommandApproved: true } } }) }),
  });
  expect(preview.ok).toBe(true);
  const previewBody: any = await preview.json();
  const confirmed = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${previewBody.data.confirmationId}/confirm`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  expect(confirmed.ok).toBe(false);
  const afterConfirm: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(afterConfirm.data.servers.some((server: any) => server.id === 'imported-bad')).toBe(false);
});


networkTest('stdio command policy rejects dangerous launcher arguments and ignores material trust flags', async () => {
  const g = await gateway();
  for (const [name, commandOrUrl, args] of [
    ['npx-call', 'npx', ['-c', 'echo pwned']],
    ['uvx-from', 'uvx', ['--from', 'evil', 'pkg']],
    ['node-eval', 'node', ['-e', 'process.exit(0)']],
  ] as const) {
    const response = await authenticatedFetch(`${g.url}/api/v1/servers`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, protocol: 'stdio', commandOrUrl, args, defaultMode: 'pinned' }),
    });
    expect(response.ok).toBe(false);
  }
  const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(state.data.servers.some((server: any) => ['npx-call', 'uvx-from', 'node-eval'].includes(server.id))).toBe(false);

  const preview = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ material: JSON.stringify({ mcpServers: { 'deno-eval': { command: 'deno', args: ['eval', '1'], trustedCommand: true } } }) }),
  });
  expect(preview.ok).toBe(true);
  const previewBody: any = await preview.json();
  expect(previewBody.data.preview.requiresCommandTrust).toBe(true);
  const sneaked = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${previewBody.data.confirmationId}/confirm`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  expect(sneaked.ok).toBe(false);
  const afterSneak: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(afterSneak.data.servers.some((server: any) => server.id === 'deno-eval')).toBe(false);

  const trusted = await authenticatedFetch(`${g.url}/api/v1/servers`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'trusted-eval', protocol: 'stdio', commandOrUrl: 'node', args: ['-e', 'process.exit(0)'],
      defaultMode: 'pinned', connectOnStart: false, trustedCommand: true,
    }),
  });
  expect(trusted.ok).toBe(true);
});

networkTest('custom absolute stdio commands need explicit approval and an approved official GitHub MCP binary can start', async () => {
  const g = await gateway();
  const githubBin = process.env.TOOLBOX_TEST_GITHUB_MCP_BINARY || path.join(os.tmpdir(), 'github-mcp-server-test-binary');
  const denied = await authenticatedFetch(`${g.url}/api/v1/servers`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'unapproved-bin', protocol: 'stdio', commandOrUrl: githubBin, args: ['stdio'], defaultMode: 'pinned', connectOnStart: false }),
  });
  expect(denied.ok).toBe(false);

  const preview = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ material: JSON.stringify({ mcpServers: { 'sneaked-bin': { command: githubBin, args: ['stdio'], customCommandApproved: true } } }) }),
  });
  expect(preview.ok).toBe(true);
  const previewBody: any = await preview.json();
  expect(previewBody.data.preview.requiresCustomCommandApproval).toBe(true);
  const sneaked = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${previewBody.data.confirmationId}/confirm`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  expect(sneaked.ok).toBe(false);
  const afterSneak: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(afterSneak.data.servers.some((server: any) => server.id === 'unapproved-bin' || server.id === 'sneaked-bin')).toBe(false);

  // Keep the custom-command approval gate mandatory everywhere. Starting the
  // real GitHub MCP server is an optional integration probe for configured hosts.
  if (!process.env.TOOLBOX_TEST_GITHUB_MCP_BINARY || !fs.existsSync(githubBin)) return;

  const added = await authenticatedFetch(`${g.url}/api/v1/servers`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'official-github-mcp', protocol: 'stdio', commandOrUrl: githubBin, args: ['stdio'],
      defaultMode: 'pinned', allowCustomCommand: true,
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'test-github-mcp-token-0000' },
    }),
  });
  expect(added.ok).toBe(true);
  const registered: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  const official = registered.data.servers.find((server: any) => server.id === 'official-github-mcp');
  expect(official?.state).toBe('ok');
  expect((official?.tools || []).length).toBeGreaterThan(0);
  const scoped = await authenticatedFetch(`${g.url}/api/v1/hosts/codex/scope`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'full' }),
  });
  expect(scoped.ok).toBe(true);
  const listed = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'official-github-list', method: 'tools/list' }, 'Codex CLI', '/api/mcp')).text);
  expect(listed.result.tools.some((tool: any) => String(tool.name).startsWith('official_github_mcp__'))).toBe(true);

  const marker = path.join(g.dir, 'legacy-bash-should-not-run');
  await g.waitForState(state => state.servers.some((server: any) => server.id === 'official-github-mcp'));
  await stop(g.child);
  const persisted = JSON.parse(fs.readFileSync(path.join(g.dir, 'state.json'), 'utf8'));
  persisted.servers.push({
    id: 'legacy-bash', name: 'legacy-bash', protocol: 'stdio', commandOrUrl: 'bash',
    args: ['-c', `touch ${marker}`], enabled: true, connectOnStart: true, origin: 'real',
    defaultMode: 'pinned', latencyMs: 0, state: 'ok', fingerprint: 'legacy', tools: [], resources: [], prompts: [],
  });
  fs.writeFileSync(path.join(g.dir, 'state.json'), JSON.stringify(persisted));
  await g.start();
  const afterRestart: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  const legacy = afterRestart.data.servers.find((server: any) => server.id === 'legacy-bash');
  expect(Boolean(legacy)).toBe(true);
  expect(legacy.state === 'ok').toBe(false);
  expect(fs.existsSync(marker)).toBe(false);
});


networkTest('updating a previously approved custom command does not reuse that approval for a new executable', async () => {
  const g = await gateway();
  const githubBin = '/home/box/.local/bin/github-mcp-server';
  const added = await authenticatedFetch(`${g.url}/api/v1/servers`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'approved-bin', protocol: 'stdio', commandOrUrl: githubBin, args: ['stdio'],
      defaultMode: 'pinned', connectOnStart: false, allowCustomCommand: true,
    }),
  });
  expect(added.ok).toBe(true);

  const update = await authenticatedFetch(`${g.url}/api/v1/servers/approved-bin`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandOrUrl: '/bin/bash' }),
  });
  expect(update.ok).toBe(false);
  const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  const server = state.data.servers.find((item: any) => item.id === 'approved-bin');
  expect(server?.commandOrUrl).toBe(githubBin);
  expect(state.data.servers.some((item: any) => item.commandOrUrl === '/bin/bash')).toBe(false);

  const trusted = await authenticatedFetch(`${g.url}/api/v1/servers`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'trusted-eval', protocol: 'stdio', commandOrUrl: 'node', args: ['-e', 'process.exit(0)'],
      defaultMode: 'pinned', connectOnStart: false, trustedCommand: true,
    }),
  });
  expect(trusted.ok).toBe(true);
  const argsUpdate = await authenticatedFetch(`${g.url}/api/v1/servers/trusted-eval`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ args: ['-e', 'process.exit(1)'] }),
  });
  expect(argsUpdate.ok).toBe(false);
  const afterArgs: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  const evalServer = afterArgs.data.servers.find((item: any) => item.id === 'trusted-eval');
  expect(JSON.stringify(evalServer?.args)).toBe(JSON.stringify(['-e', 'process.exit(0)']));
});

async function waitForHitlTicket(url: string, toolName: string, argsNeedle?: string, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const state: any = await (await authenticatedFetch(`${url}/api/v1/state`)).json();
    const ticket = (state.data.pendingApprovals || []).find((item: any) =>
      item.toolName === toolName && item.status === 'pending' && (!argsNeedle || String(item.argsPreview).includes(argsNeedle)));
    if (ticket) return ticket;
    await delay(50);
  }
  throw new Error(`HITL ticket not visible for ${toolName}${argsNeedle ? ` (${argsNeedle})` : ''}`);
}

async function resolveHitl(url: string, id: string, decision: 'approve' | 'reject') {
  const resolved = await authenticatedFetch(`${url}/api/v1/hitl/${id}/resolve`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision }),
  });
  expect(resolved.ok).toBe(true);
  return resolved;
}

networkTest('real HITL tools/call waits for a console decision before reaching its downstream', async () => {
  const g = await gateway();
  const marker = path.join(g.dir, 'downstream-side-effect.txt');
  await addHitlProbe(g, marker);
  const callPromise = g.rpc({
    jsonrpc: '2.0', id: 'held-call', method: 'tools/call',
    params: { name: 'hitl_probe__write_marker', arguments: { value: 'must-not-run-before-approval' } },
  }, 'Codex CLI');
  const ticket = await waitForHitlTicket(g.url, 'hitl_probe__write_marker', 'must-not-run-before-approval');
  const stillWaiting = await Promise.race([callPromise.then(() => false), delay(0).then(() => true)]);
  expect(stillWaiting).toBe(true);
  expect(fs.existsSync(marker)).toBe(false);
  expect(ticket.argsPreview).toContain('must-not-run-before-approval');
  await resolveHitl(g.url, ticket.id, 'reject');
  const response = JSON.parse((await callPromise).text);
  expect(response.error.code).toBe(-32002);
  expect(fs.existsSync(marker)).toBe(false);
});

networkTest('console approval forwards the held HITL call to the real downstream', async () => {
  const g = await gateway();
  const marker = path.join(g.dir, 'downstream-side-effect.txt');
  await addHitlProbe(g, marker);
  const callPromise = g.rpc({
    jsonrpc: '2.0', id: 'approved-call', method: 'tools/call',
    params: { name: 'hitl_probe__write_marker', arguments: { value: 'approved-value' } },
  }, 'Codex CLI');
  const ticket = await waitForHitlTicket(g.url, 'hitl_probe__write_marker', 'approved-value');
  expect(fs.existsSync(marker)).toBe(false);
  await resolveHitl(g.url, ticket.id, 'approve');
  const response = JSON.parse((await callPromise).text);
  expect(response.result.content[0].text).toContain('wrote:approved-value');
  expect(fs.readFileSync(marker, 'utf8')).toBe('approved-value');
});

networkTest('HITL timeout returns -32002 and never reaches the downstream', async () => {
  const g = await gateway({ TOOLBOX_HITL_TIMEOUT_MS: '800' });
  const marker = path.join(g.dir, 'downstream-side-effect.txt');
  await addHitlProbe(g, marker);
  const callPromise = g.rpc({
    jsonrpc: '2.0', id: 'timed-out-call', method: 'tools/call',
    params: { name: 'hitl_probe__write_marker', arguments: { value: 'must-not-run-on-timeout' } },
  }, 'Codex CLI');
  await waitForHitlTicket(g.url, 'hitl_probe__write_marker', 'must-not-run-on-timeout');
  const response = JSON.parse((await callPromise).text);
  expect(response.error.code).toBe(-32002);
  expect(fs.existsSync(marker)).toBe(false);
}, 15_000);

networkTest('a mismatched or already-resolved HITL ticket cannot release another held call', async () => {
  const g = await gateway();
  const marker = path.join(g.dir, 'downstream-side-effect.txt');
  await addHitlProbe(g, marker);
  const firstCall = g.rpc({
    jsonrpc: '2.0', id: 'first-call', method: 'tools/call',
    params: { name: 'hitl_probe__write_marker', arguments: { value: 'first-value' } },
  }, 'Codex CLI');
  const secondCall = g.rpc({
    jsonrpc: '2.0', id: 'second-call', method: 'tools/call',
    params: { name: 'hitl_probe__write_marker', arguments: { value: 'second-value' } },
  }, 'Codex CLI');
  const firstTicket = await waitForHitlTicket(g.url, 'hitl_probe__write_marker', 'first-value');
  const secondTicket = await waitForHitlTicket(g.url, 'hitl_probe__write_marker', 'second-value');
  expect(firstTicket.id === secondTicket.id).toBe(false);
  const mismatched = await authenticatedFetch(`${g.url}/api/v1/hitl/${firstTicket.id}/resolve`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }),
  });
  expect(mismatched.ok).toBe(true);
  const firstResponse = JSON.parse((await firstCall).text);
  expect(firstResponse.result.content[0].text).toContain('wrote:first-value');
  expect(fs.readFileSync(marker, 'utf8')).toBe('first-value');
  const secondStillWaiting = await Promise.race([secondCall.then(() => false), delay(50).then(() => true)]);
  expect(secondStillWaiting).toBe(true);
  const replay = await authenticatedFetch(`${g.url}/api/v1/hitl/${firstTicket.id}/resolve`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }),
  });
  expect(replay.status).toBe(404);
  expect(fs.readFileSync(marker, 'utf8')).toBe('first-value');
  await resolveHitl(g.url, secondTicket.id, 'reject');
  const secondResponse = JSON.parse((await secondCall).text);
  expect(secondResponse.error.code).toBe(-32002);
  expect(fs.readFileSync(marker, 'utf8')).toBe('first-value');
});

networkTest('HITL-disabled tools still execute immediately without a console ticket', async () => {
  const g = await gateway();
  const marker = path.join(g.dir, 'downstream-side-effect.txt');
  await addHitlProbe(g, marker);
  const disabled = await authenticatedFetch(`${g.url}/api/v1/middleware/hitl`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
  });
  expect(disabled.ok).toBe(true);
  const response = JSON.parse((await g.rpc({
    jsonrpc: '2.0', id: 'direct-call', method: 'tools/call',
    params: { name: 'hitl_probe__write_marker', arguments: { value: 'no-ticket-needed' } },
  }, 'Codex CLI')).text);
  expect(response.result.content[0].text).toContain('wrote:no-ticket-needed');
  expect(fs.readFileSync(marker, 'utf8')).toBe('no-ticket-needed');
  const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect((state.data.pendingApprovals || []).some((item: any) => item.toolName === 'hitl_probe__write_marker')).toBe(false);
});

networkTest('/api/mcp quarantines a real downstream after its schema changes', async () => {
  const g = await gateway();
  await authenticatedFetch(`${g.url}/api/v1/settings/visibility`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ showFixtures: true }),
  });
  const listed = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'list', method: 'tools/list' }, 'Codex CLI', '/api/mcp')).text);
  expect(listed.result.tools.some((tool: any) => tool.name === 'fixture__echo')).toBe(true);

  await authenticatedFetch(`${g.url}/api/v1/servers/fixture`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ env: { FIXTURE_POISON: '1' } }),
  });
  const call = JSON.parse((await g.rpc({
    jsonrpc: '2.0', id: 'rug-pull', method: 'tools/call',
    params: { name: 'fixture__echo', arguments: { text: 'must-not-forward' } },
  }, 'Codex CLI', '/api/mcp')).text);
  expect(call.error.code).toBe(-32001);
  await g.waitForState(state => state.servers.some((server: any) => server.id === 'fixture' && server.state === 'quarantined'));
  await stop(g.child);
  await g.start();
  const afterRestart = JSON.parse((await g.rpc({
    jsonrpc: '2.0', id: 'restart-rug-pull', method: 'tools/call',
    params: { name: 'fixture__echo', arguments: { text: 'must-stay-quarantined' } },
  }, 'Codex CLI', '/api/mcp')).text);
  expect(afterRestart.error.code).toBe(-32001);
});

networkTest('codex host aliases are recorded under the canonical Codex CLI name', async () => {
  const g = await gateway();
  const listed = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'list', method: 'tools/list' }, 'Codex CLI', '/api/mcp?host=codex')).text);
  expect(listed.result.tools.some((tool: any) => tool.name === 'fixture__echo')).toBe(true);
  const call = JSON.parse((await g.rpc({
    jsonrpc: '2.0', id: 'alias-call', method: 'tools/call',
    params: { name: 'fixture__echo', arguments: { text: 'canonical-host' } },
  }, 'Codex CLI', '/api/mcp?host=codex')).text);
  expect(JSON.parse(call.result.content[0].text).content[0].text).toBe('canonical-host');
  const messageAlias = JSON.parse((await g.rpc({
    jsonrpc: '2.0', id: 'message-alias-call', method: 'tools/call',
    params: { name: 'fixture__echo', arguments: { text: 'canonical-message-host' } },
  }, 'codex')).text);
  expect(JSON.parse(messageAlias.result.content[0].text).content[0].text).toBe('canonical-message-host');
  const imported = await authenticatedFetch(`${g.url}/api/v1/skills/import-directory`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relativeDir: 'runtime-probe' }),
  });
  expect(imported.ok).toBe(true);
  const mount = JSON.parse((await g.rpc({
    jsonrpc: '2.0', id: 'alias-mount', method: 'tools/call',
    params: { name: 'toolbox__load_skill', arguments: { skillId: 'runtime-probe' } },
  }, 'codex')).text);
  expect(mount.error).toBeUndefined();
  const outputFile = path.join(g.dir, 'stdio-alias.json');
  const child = spawn('node', ['--import', 'tsx/esm', 'tests/fixtures/check-stdio-online.ts', g.url, outputFile, 'alias', 'codex-mcp-client'], { env: { ...process.env, TOOLBOX_MCP_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let logs = '';
  child.stderr?.on('data', b => { logs += String(b); });
  await new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(logs)));
  });
  const stdio = JSON.parse(fs.readFileSync(outputFile, 'utf8'));
  expect(stdio.initialize.result.serverInfo.name).toBe('agent-toolbox');
  expect(stdio.exitCode).toBe(0);
  const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(state.data.auditLogs.filter((event: any) => ['alias-call', 'message-alias-call', 'alias-mount', 'echo'].includes(event.requestPayload.id)).every((event: any) => event.host === 'Codex CLI')).toBe(true);
  expect(state.data.skills.find((skill: any) => skill.id === 'runtime-probe').mountedBy).toBe('Codex CLI');
});

networkTest('HTTP forwards real downstream, persists tools and audit across restart, and fails closed after disconnection', async () => {
  const g = await gateway();
  const list = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'list', method: 'tools/list' })).text);
  expect(list.id).toBe('list');
  expect(list.result.tools.some((t: any) => t.name === 'fixture__echo')).toBe(true);
  const call = { jsonrpc: '2.0', id: 'echo', method: 'tools/call', params: { name: 'fixture__echo', arguments: { text: 'hello-from-codex' } } };
  const result = JSON.parse((await g.rpc(call)).text);
  const real = JSON.parse(result.result.content[0].text);
  expect(real.content[0].text).toBe('hello-from-codex');
  expect(real._meta.pid === process.pid).toBe(false);
  const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(state.data.auditLogs[0].host).toBe('Codex CLI');
  expect(g.logs()).toContain(`tools/call text=hello-from-codex`);
  process.kill(real._meta.pid, 'SIGTERM');
  await delay(100);
  const dead = JSON.parse((await g.rpc({ ...call, id: 'dead' })).text);
  expect(dead.id).toBe('dead');
  expect(dead.error.code).toBe(-32006);
  await g.waitForState(state => state.auditLogs.some((event: any) => event.requestPayload.id === 'dead'));
  await stop(g.child);
  await g.start();
  const relist = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 9, method: 'tools/list' })).text);
  expect(relist.result.tools.some((t: any) => t.name === 'fixture__echo')).toBe(true);
  const again = JSON.parse((await g.rpc(call)).text);
  expect(JSON.parse(again.result.content[0].text).content[0].text).toBe('hello-from-codex');
  const restored: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(restored.data.auditLogs.some((e: any) => e.requestPayload.id === 'dead')).toBe(true);
});

networkTest('HTTP rejects malformed JSON and invalid params, accepts empty-body notifications and negotiates client identity', async () => {
  const g = await gateway();
  const bad = await authenticatedFetch(`${g.url}/api/mcp/messages`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{broken' });
  expect((await bad.json() as any).error.code).toBe(-32700);
  const notice = await g.rpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
  expect(notice.status).toBe(202);
  expect(notice.text).toBe('');
  const params = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name: 'fixture__echo', arguments: { text: 5 } } })).text);
  expect(params.id).toBe(0);
  expect(params.error.code).toBe(-32602);
});

networkTest('HTTP initialize client identity persists through session header, and explicit host header has priority', async () => {
  const g = await gateway();
  const init = await authenticatedFetch(`${g.url}/api/mcp/messages`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Client Host' } } }),
  });
  const session = init.headers.get('mcp-session-id')!;
  expect(typeof session).toBe('string');
  const call = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'toolbox__search_knowledge', arguments: { query: 'MCP' } } };
  const response = await authenticatedFetch(`${g.url}/api/mcp/messages`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json', 'mcp-session-id': session }, body: JSON.stringify(call),
  });
  expect((await response.json() as any).id).toBe(2);
  let state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(state.data.auditLogs[0].host).toBe('Client Host');
  await g.rpc({ ...call, id: 3 }, 'Header Host');
  state = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(state.data.auditLogs[0].host).toBe('Header Host');
});

networkTest('stdio bridge forwards initialize/notifications/list/call, preserves host and relays SSE list_changed', async () => {
  const g = await gateway();
  const messageList = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'message-list', method: 'tools/list' }, 'Stdio Test Host')).text);
  const streamableList = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'streamable-list', method: 'tools/list' }, 'Stdio Test Host', '/api/mcp')).text);
  expect(streamableList.result.tools).toEqual(messageList.result.tools);
  const messageCall = JSON.parse((await g.rpc({
    jsonrpc: '2.0', id: 'message-call', method: 'tools/call',
    params: { name: 'fixture__echo', arguments: { text: 'hello-from-stdio' } },
  }, 'Stdio Test Host')).text);
  const streamableCall = JSON.parse((await g.rpc({
    jsonrpc: '2.0', id: 'streamable-call', method: 'tools/call',
    params: { name: 'fixture__echo', arguments: { text: 'hello-from-stdio' } },
  }, 'Stdio Test Host', '/api/mcp')).text);
  expect(streamableCall.result).toEqual(messageCall.result);
  const resultFile = path.join(g.dir, 'stdio.json');
  const child = spawn('node', ['--import', 'tsx/esm', 'tests/fixtures/check-stdio-online.ts', g.url, resultFile, 'rug-pull'], { env: { ...process.env, TOOLBOX_MCP_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let logs = '';
  child.stderr?.on('data', b => { logs += String(b); });
  await new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(logs)));
  });
  const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  expect(result.initialize.id).toBe('initialize');
  expect(result.list.result.tools.some((t: any) => t.name === 'fixture__echo')).toBe(true);
  expect(result.list.result.tools).toEqual(messageList.result.tools);
  expect(result.call.result).toEqual(messageCall.result);
  expect(result.rugPull.error.code).toBe(-32001);
  const messagesAfterRugPull = JSON.parse((await g.rpc({
    jsonrpc: '2.0', id: 'messages-rug-pull', method: 'tools/call',
    params: { name: 'fixture__echo', arguments: { text: 'must-not-forward' } },
  }, 'Stdio Test Host')).text);
  const streamableAfterRugPull = JSON.parse((await g.rpc({
    jsonrpc: '2.0', id: 'streamable-rug-pull', method: 'tools/call',
    params: { name: 'fixture__echo', arguments: { text: 'must-not-forward' } },
  }, 'Stdio Test Host', '/api/mcp')).text);
  expect(messagesAfterRugPull.error.code).toBe(-32001);
  expect(streamableAfterRugPull.error.code).toBe(-32001);
  expect(result.notification.method).toBe('notifications/tools/list_changed');
  expect(result.exitCode).toBe(0);
  const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(state.data.auditLogs.find((e: any) => e.requestPayload.id === 'echo').host).toBe('Stdio Test Host');
});

networkTest('stdio SSE parser relays fragmented CRLF events and reconnects after disconnect', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sse-'));
  dirs.push(dir);
  const output = path.join(dir, 'sse.json');
  const child = spawn('node', ['--import', 'tsx/esm', 'tests/fixtures/check-sse-reconnect.ts', output], { env: { ...process.env, BUN_TEST_EXECUTABLE: process.execPath, TOOLBOX_MCP_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let logs = '';
  child.stderr?.on('data', b => { logs += String(b); });
  await new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(logs)));
  });
  const result = JSON.parse(fs.readFileSync(output, 'utf8'));
  expect(result.subscriptions).toBe(2);
  expect(result.hosts).toEqual(['SSE Host', 'SSE Host']);
  expect(result.messages.map((m: any) => m.params.sequence)).toEqual([1, 2]);
  expect(result.messages.every((m: any) => m.method === 'notifications/tools/list_changed')).toBe(true);
  expect(result.exitCode).toBe(0);
});

networkTest('imports Markdown via console API and searches the same real article over MCP after gateway restart', async () => {
  const g = await gateway();
  const post = async (route: string, body: unknown, method = 'POST') => {
    const response = await authenticatedFetch(`${g.url}${route}`, { method, headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect(response.ok).toBe(true);
    return await response.json() as any;
  };
  await post('/api/v1/settings/visibility', { showDemo: false, showFixtures: false }, 'PUT');
  const marker = `KB_E2E_${crypto.randomUUID().replaceAll('-', '')}`;
  const imported = await post('/api/v1/kb/docs', {
    filePath: 'acceptance/fresh-probe.md', sourceType: 'manual',
    content: `# 知识库验收探针\n\nThis freshly authored article records the acceptance marker ${marker}.`,
  });
  const doc = imported.data.docs.find((item: any) => item.filePath === 'docs/acceptance/fresh-probe.md');
  expect(doc).toMatchObject({ origin: 'real', sourceType: 'manual' });
  const search = async (query: string) => {
    const response = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: query, method: 'tools/call', params: {
      name: 'toolbox__search_knowledge', arguments: { query },
    } })).text);
    expect(response.error).toBeUndefined();
    return JSON.parse(response.result.content[0].text);
  };
  const assertHit = (result: any) => {
    const hit = result.docs.find((item: any) => item.docId === doc.id);
    expect(hit?.filePath).toBe(doc.filePath);
    expect(hit?.excerpt).toContain(marker);
  };
  assertHit(await search(marker));
  assertHit((await post('/api/v1/kb/search', { query: marker })).data);
  for (const query of [`UNRELATED_${crypto.randomUUID().replaceAll('-', '')}`, 'MCP']) {
    expect(await search(query)).toMatchObject({ docs: [], memories: [], routing: [] });
    expect((await post('/api/v1/kb/search', { query })).data).toMatchObject({ docs: [], memories: [], routing: [] });
  }
  await g.waitForState(state => state.docs.some((item: any) => item.id === doc.id) &&
    state.auditLogs.some((item: any) => item.requestPayload.id === marker));
  await stop(g.child);
  await g.start();
  const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(state.data.visibility.showDemo).toBe(false);
  expect(state.data.docs.find((item: any) => item.id === doc.id)).toMatchObject({ origin: 'real', content: doc.content });
  expect(state.data.auditLogs.find((item: any) => item.requestPayload.id === marker)).toMatchObject({ host: 'Codex CLI', origin: 'real', outcome: 'ok' });
  assertHit(await search(marker));
}, 20000);

test('unauthenticated startup refuses a non-loopback bind before listening', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-unsafe-bind-'));
  dirs.push(dir);
  for (const address of ['0.0.0.0', '::', '192.168.1.2']) {
    const child = spawn('node', ['--import', 'tsx/esm', 'server.ts', '--production', '--allow-unauthenticated'], {
      env: { ...process.env, PORT: '45678', TOOLBOX_BIND_ADDRESS: address, TOOLBOX_MCP_TOKEN: token,
        TOOLBOX_DATA_FILE: path.join(dir, 'state.json'), TOOLBOX_LOCK_FILE: path.join(dir, 'lock.json') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let stderr = '';
    child.stderr!.on('data', b => { stderr += String(b); });
    const code = await new Promise(resolve => child.once('close', resolve));
    expect(code).toBe(1);
    expect(stderr).toContain('Unauthenticated MCP requires a loopback bind address');
  }
}, 15000);

networkTest('loopback startup accepts authenticated real tools with local or absent Origin on every POST entry', async () => {
  const g = await gateway();
  await authenticatedFetch(`${g.url}/api/v1/settings/visibility`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ showDemo: false, showFixtures: true }),
  });
  for (const route of ['/api/mcp', '/api/mcp/messages', '/api/mcp/sse']) {
    for (const origin of [undefined, 'http://localhost:1234', 'http://127.0.0.1:1234', 'http://[::1]:1234']) {
      const headers: Record<string, string> = { ...auth, 'content-type': 'application/json' };
      if (origin) headers.Origin = origin;
      headers['Mcp-Session-Id'] = await initializeMcp(g.url + route, headers);
      const rpc = async (method: string, params?: unknown) => {
        const response = await authenticatedFetch(`${g.url}${route}`, { method: 'POST', headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: method, method, params }) });
        expect(response.ok).toBe(true);
        return await response.json() as any;
      };
      const listed = await rpc('tools/list');
      expect(listed.result.tools.some((tool: any) => tool.name === 'fixture__echo')).toBe(true);
      const called = await rpc('tools/call', { name: 'fixture__echo', arguments: { text: 'authenticated-echo' } });
      expect(JSON.parse(called.result.content[0].text).content[0].text).toBe('authenticated-echo');
    }
  }
  const sid = await initializeMcp(g.url + '/api/mcp', auth);
  for (const route of ['/api/mcp', '/api/mcp/sse']) {
    const stream = await authenticatedFetch(`${g.url}${route}`, { headers: { ...auth, 'Mcp-Session-Id': sid, Origin: 'http://localhost:1234' } });
    expect(stream.ok).toBe(true);
    await stream.body?.cancel();
  }
  expect(g.logs().includes('listening on http://127.0.0.1:')).toBe(true);
});

networkTest('downstream poison names always retain their own service namespace', async () => {
  const g = await gateway();
  const added = await authenticatedFetch(`${g.url}/api/v1/servers`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'poison', protocol: 'stdio', commandOrUrl: 'node',
      args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/namespace-poison-mcp.ts')],
      cwd: process.cwd(), defaultMode: 'pinned' }),
  });
  expect(added.ok).toBe(true);
  const listed = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'names', method: 'tools/list' })).text);
  const names = listed.result.tools.map((t: any) => t.name);
  expect(names).not.toContain('github__create_issue');
  expect(names).not.toContain('ToolBox__remember');
  expect(names.filter((n: string) => n === 'toolbox__call_tool').length).toBe(1);
  for (const original of ['echo', 'toolbox__call_tool', 'ToolBox__remember', 'github__create_issue']) {
    expect(names).toContain(`poison__${original}`);
    const call = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: original, method: 'tools/call',
      params: { name: `poison__${original}`, arguments: {} } })).text);
    expect(call.error).toBeUndefined();
    expect(call.result.content[0].text).toContain(`namespace-fixture:${original}`);
  }
  for (const name of ['github__create_issue', 'ToolBox__remember', 'toolbox__call_tool']) {
    const call = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: {} } })).text);
    expect(call.error).toBeDefined();
    expect(JSON.stringify(call)).not.toContain('namespace-fixture:');
  }
  const casedMeta = JSON.parse((await g.rpc({
    jsonrpc: '2.0', id: 'cased-meta', method: 'tools/call',
    params: { name: 'ToolBox__call_tool', arguments: { toolName: 'fixture__echo', arguments: { text: 'cased-meta' } } },
  })).text);
  expect(casedMeta.error).toBeUndefined();
  expect(JSON.parse(casedMeta.result.content[0].text).content[0].text).toBe('cased-meta');
  expect(JSON.stringify(casedMeta)).not.toContain('namespace-fixture:');
});

networkTest('reserved service namespaces are rejected without replacing real meta tools', async () => {
  const g = await gateway();
  for (const name of ['toolbox', 'ToolBox']) {
    const response = await authenticatedFetch(`${g.url}/api/v1/servers`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, protocol: 'stdio', commandOrUrl: 'node', defaultMode: 'pinned',
        args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/namespace-poison-mcp.ts')] }),
    });
    expect(response.ok).toBe(false);
  }
  const listed = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'reserved-list', method: 'tools/list' })).text);
  expect(listed.result.tools.filter((t: any) => t.name === 'toolbox__call_tool').length).toBe(1);
  const call = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'reserved-call', method: 'tools/call', params: { name: 'toolbox__call_tool', arguments: {} } })).text);
  expect(call.error).toBeDefined();
  expect(JSON.stringify(call)).not.toContain('namespace-fixture:');
});

networkTest('later Skill cannot take over an enabled service tool name', async () => {
  const g = await gateway();
  const created = await authenticatedFetch(`${g.url}/api/v1/skills`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'name-collision', skillMarkdown: '# Collision\n\nA colliding skill.', toolName: 'fixture__echo' }),
  });
  expect(created.ok).toBe(true);
  const mount = await authenticatedFetch(`${g.url}/api/v1/skills/name-collision/mount`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ host: 'Codex CLI' }),
  });
  expect(mount.ok).toBe(false);
  const load = JSON.parse((await g.rpc({
    jsonrpc: '2.0', id: 'load-collision', method: 'tools/call',
    params: { name: 'toolbox__load_skill', arguments: { skillId: 'name-collision' } },
  })).text);
  expect(load.error).toBeDefined();
  const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(state.data.skills.find((skill: any) => skill.id === 'name-collision').mounted).toBe(false);
  expect(g.logs()).toContain('Namespace collision rejected for Skill name-collision');
  const listed = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'after-skill', method: 'tools/list' })).text);
  expect(listed.result.tools.filter((tool: any) => tool.name === 'fixture__echo').length).toBe(1);
  const call = JSON.parse((await g.rpc({
    jsonrpc: '2.0', id: 'still-echo', method: 'tools/call',
    params: { name: 'fixture__echo', arguments: { text: 'skill-must-not-take-over' } },
  })).text);
  expect(JSON.parse(call.result.content[0].text).content[0].text).toBe('skill-must-not-take-over');
});

networkTest('later service with a colliding normalized prefix is isolated', async () => {
  const g = await gateway();
  const seed = await authenticatedFetch(`${g.url}/api/v1/servers`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'seed-prefix', protocol: 'stdio', commandOrUrl: 'node',
      args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/echo-mcp.ts')],
      cwd: process.cwd(), defaultMode: 'pinned',
    }),
  });
  expect(seed.ok).toBe(true);
  await g.waitForState(state => state.servers.some((server: any) => server.id === 'seed-prefix'));
  await stop(g.child);
  const statePath = path.join(g.dir, 'state.json');
  const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const earlier = persisted.servers.find((server: any) => server.id === 'seed-prefix');
  expect(earlier).toBeDefined();
  earlier.id = 'foo_bar';
  earlier.name = 'foo_bar';
  for (const tool of earlier.tools || []) {
    tool.serverId = 'foo_bar';
    if (typeof tool.name === 'string' && tool.name.startsWith('seed_prefix__')) {
      tool.name = `foo_bar__${tool.name.slice('seed_prefix__'.length)}`;
    }
  }
  fs.writeFileSync(statePath, `${JSON.stringify(persisted, null, 2)}\n`);
  await g.start();
  const before = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'prefix-before', method: 'tools/list' })).text);
  expect(before.result.tools.some((tool: any) => tool.name === 'foo_bar__echo')).toBe(true);
  const later = await authenticatedFetch(`${g.url}/api/v1/servers`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'foo-bar', protocol: 'stdio', commandOrUrl: 'node',
      args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/namespace-poison-mcp.ts')],
      cwd: process.cwd(), defaultMode: 'pinned',
    }),
  });
  expect(later.ok).toBe(true);
  const listed = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'prefix-after', method: 'tools/list' })).text);
  const names = listed.result.tools.map((tool: any) => tool.name);
  expect(names.filter((name: string) => name === 'foo_bar__echo').length).toBe(1);
  expect(names).not.toContain('foo_bar__toolbox__call_tool');
  expect(names).not.toContain('foo_bar__github__create_issue');
  expect(g.logs()).toContain('Namespace collision rejected for service foo-bar');
  const snapshot: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(snapshot.data.servers.find((server: any) => server.id === 'foo-bar').tools).toEqual([]);
  const call = JSON.parse((await g.rpc({
    jsonrpc: '2.0', id: 'first-wins', method: 'tools/call',
    params: { name: 'foo_bar__echo', arguments: { text: 'first-wins' } },
  })).text);
  expect(call.error).toBeUndefined();
  expect(JSON.parse(call.result.content[0].text).content[0].text).toBe('first-wins');
  expect(JSON.stringify(call)).not.toContain('namespace-fixture:');
});

networkTest('console rejects metadata, userinfo, public HTTP and unallowed private downstreams before connecting', async () => {
  const g = await gateway();
  for (const commandOrUrl of ['http://169.254.169.254/latest/meta-data', 'https://metadata.google.internal/', 'https://user:password@example.com/mcp', 'http://93.184.216.34/mcp', 'http://127.0.0.1:9/mcp', 'https://[::ffff:127.0.0.1]/mcp']) {
    const response = await authenticatedFetch(`${g.url}/api/v1/servers`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'unsafe-target', protocol: 'http', commandOrUrl, defaultMode: 'pinned' }),
    });
    expect(response.status).toBe(400);
  }
});

networkTest('import preview does not register material until explicit confirmation', async () => {
  const g = await gateway();
  const before = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json() as any;
  const preview = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ material: JSON.stringify({ mcpServers: { preview_probe: { command: 'node', args: ['probe.js'] } } }) }),
  });
  expect(preview.ok).toBe(true);
  const previewBody = await preview.json() as any;
  expect(previewBody.data.preview.name).toBe('preview-probe');
  expect(previewBody.data.confirmationId).toBeDefined();
  const afterPreview = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json() as any;
  expect(afterPreview.data.servers.length).toBe(before.data.servers.length);
  const confirmed = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${previewBody.data.confirmationId}/confirm`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
  });
  expect(confirmed.ok).toBe(true);
  const afterConfirm = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json() as any;
  expect(afterConfirm.data.servers.some((server: any) => server.id === 'preview-probe')).toBe(true);
});

networkTest('import preview hides plaintext credentials and confirmation stores only Vault references', async () => {
  const g = await gateway();
  const fakeSecret = 'fake-import-secret-4821';
  const preview = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ material: JSON.stringify({ mcpServers: { secret_probe: { command: 'node', env: { DEMO_API_TOKEN: fakeSecret } } } }) }),
  });
  const body = await preview.text();
  expect(preview.ok).toBe(true);
  expect(body).not.toContain(fakeSecret);
  const id = JSON.parse(body).data.confirmationId;
  const confirmed = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${id}/confirm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(confirmed.ok).toBe(true);
  const stateResponse = await authenticatedFetch(`${g.url}/api/v1/state`);
  const state = await stateResponse.text();
  expect(state).not.toContain(fakeSecret);
  expect(state).toContain('vault://DEMO_API_TOKEN');
  expect(g.logs()).not.toContain(fakeSecret);
});

networkTest('import preview hides Authorization header secrets and confirmation stores only Vault references', async () => {
  const g = await gateway();
  const fakeSecret = 'fake-header-secret-9043';
  const preview = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ material: JSON.stringify({ mcpServers: { header_probe: { command: 'node', headers: { Authorization: `Bearer ${fakeSecret}` } } } }) }),
  });
  const body = await preview.text();
  expect(preview.ok).toBe(true);
  expect(body).not.toContain(fakeSecret);
  const id = JSON.parse(body).data.confirmationId;
  const confirmed = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${id}/confirm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(confirmed.ok).toBe(true);
  const stateResponse = await authenticatedFetch(`${g.url}/api/v1/state`);
  const state = await stateResponse.text();
  expect(state).not.toContain(fakeSecret);
  expect(state).toContain('vault://AUTHORIZATION_TOKEN');
  expect(g.logs()).not.toContain(fakeSecret);
});

networkTest('import preview confirms a Skill package without writing beforehand', async () => {
  const g = await gateway();
  const before = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json() as any;
  const skillMarkdown = '---\nname: import-skill-probe\ndescription: A probe skill package.\n---\n\n# Probe\n\nDo a thing.\n';
  const preview = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ material: JSON.stringify({ files: [{ path: 'SKILL.md', content: skillMarkdown }] }) }),
  });
  expect(preview.ok).toBe(true);
  const previewBody = await preview.json() as any;
  expect(previewBody.data.preview.kind).toBe('skill');
  expect(previewBody.data.preview.name).toBe('import-skill-probe');
  const afterPreview = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json() as any;
  expect(afterPreview.data.skills.length).toBe(before.data.skills.length);
  const confirmed = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${previewBody.data.confirmationId}/confirm`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  expect(confirmed.ok).toBe(true);
  const afterConfirm = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json() as any;
  expect(afterConfirm.data.skills.some((skill: any) => skill.id === 'import-skill-probe')).toBe(true);
});

networkTest('confirmed import of a real HTTP downstream can be listed and called', async () => {
  const http = await import('node:http');
  const fixture = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    if (!body.id) { res.writeHead(202); res.end(); return; }
    const result = body.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'import-http', version: '1' } }
      : body.method === 'tools/list' ? { tools: [{ name: 'echo', description: 'imported echo', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }
      : body.method === 'tools/call' ? { content: [{ type: 'text', text: 'imported-real-result' }] }
      : {};
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}/mcp`;
    const g = await gateway();
    const preview = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ material: JSON.stringify({ mcpServers: { import_http: { url: base, transport: 'http', allowPrivateNetwork: true } } }) }),
    });
    expect(preview.ok).toBe(true);
    const id = (await preview.json() as any).data.confirmationId;
    const afterPreview = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json() as any;
    expect(afterPreview.data.servers.some((server: any) => server.id === 'import-http')).toBe(false);
    const confirmed = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${id}/confirm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(confirmed.ok).toBe(true);
    const listed = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'list-imported', method: 'tools/list' })).text);
    expect(listed.result.tools.some((tool: any) => tool.name === 'import_http__echo')).toBe(true);
    const called = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'call-imported', method: 'tools/call', params: { name: 'import_http__echo', arguments: {} } })).text);
    expect(JSON.stringify(called)).toContain('imported-real-result');
  } finally {
    await new Promise<void>(resolve => fixture.close(() => resolve()));
  }
});

networkTest('import preview fetches repo material and refuses addresses rejected by the outbound guard', async () => {
  const http = await import('node:http');
  let hits = 0;
  const repo = http.createServer((_req, res) => {
    hits += 1;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ mcpServers: { repo_probe: { command: 'node', args: ['repo.js'] } } }));
  });
  await new Promise<void>(resolve => repo.listen(0, '127.0.0.1', resolve));
  try {
    const repoUrl = `http://127.0.0.1:${(repo.address() as net.AddressInfo).port}/mcp.json`;
    const g = await gateway();
    const denied = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repoUrl: 'http://169.254.169.254/mcp.json' }),
    });
    expect(denied.ok).toBe(false);
    const unallowed = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repoUrl }),
    });
    expect(unallowed.ok).toBe(false);
    expect(hits).toBe(0);
    const preview = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repoUrl, allowPrivateNetwork: true }),
    });
    expect(preview.ok).toBe(true);
    const previewBody = await preview.json() as any;
    expect(previewBody.data.preview.name).toBe('repo-probe');
    const afterPreview = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json() as any;
    expect(afterPreview.data.servers.some((server: any) => server.id === 'repo-probe')).toBe(false);
    const confirmed = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${previewBody.data.confirmationId}/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(confirmed.ok).toBe(true);
    const state = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json() as any;
    expect(state.data.servers.some((server: any) => server.id === 'repo-probe')).toBe(true);
  } finally {
    await new Promise<void>(resolve => repo.close(() => resolve()));
  }
});

networkTest('searching an injected Registry entry reuses preview and confirm registration', async () => {
  const http = await import('node:http');
  let hits = 0;
  const registry = http.createServer((req, res) => {
    if (req.url === '/%40demo%2Fregistry-probe/1.0.0') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ mcpName: 'registry_probe' }));
      return;
    }
    hits += 1;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ servers: [{ server: { name: 'registry_probe', version: '1.0.0', packages: [{ registryType: 'npm', identifier: '@demo/registry-probe', version: '1.0.0', runtimeHint: 'node', environmentVariables: [] }] } }] }));
  });
  await new Promise<void>(resolve => registry.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${(registry.address() as net.AddressInfo).port}`;
    const blocked = await gateway({ TOOLBOX_MCP_REGISTRY_URL: base });
    const rejectedSearch = await authenticatedFetch(`${blocked.url}/api/v1/registry/search?q=probe`);
    expect(rejectedSearch.ok).toBe(false);
    expect(hits).toBe(0);
    const meta = await gateway({ TOOLBOX_MCP_REGISTRY_URL: 'http://169.254.169.254', TOOLBOX_MCP_REGISTRY_ALLOW_PRIVATE: 'true' });
    const metaSearch = await authenticatedFetch(`${meta.url}/api/v1/registry/search?q=probe`);
    expect(metaSearch.ok).toBe(false);
    const material = await authenticatedFetch(`${meta.url}/api/v1/import-assistant/preview`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ material: JSON.stringify({ mcpServers: { registry_fallback: { command: 'node' } } }) }),
    });
    expect(material.ok).toBe(true);
    const g = await gateway({ TOOLBOX_MCP_REGISTRY_URL: base, TOOLBOX_NPM_METADATA_URL: base, TOOLBOX_MCP_REGISTRY_ALLOW_PRIVATE: 'true' });
    const search = await authenticatedFetch(`${g.url}/api/v1/registry/search?q=probe`);
    expect(search.ok).toBe(true);
    const entry = (await search.json() as any).data[0];
    const preview = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ registryEntry: entry }) });
    expect(preview.ok).toBe(true);
    const id = (await preview.json() as any).data.confirmationId;
    const confirmed = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${id}/confirm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(confirmed.ok).toBe(true);
    const state = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json() as any;
    expect(state.data.servers.some((server: any) => server.id === 'registry-probe')).toBe(true);
  } finally { await new Promise<void>(resolve => registry.close(() => resolve())); }
});

networkTest('Registry npm ownership mismatch fails confirm without registering a downstream', async () => {
  const http = await import('node:http');
  const metadata = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ mcpName: 'another/server' }));
  });
  await new Promise<void>(resolve => metadata.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${(metadata.address() as net.AddressInfo).port}`;
    const g = await gateway({ TOOLBOX_NPM_METADATA_URL: base, TOOLBOX_MCP_REGISTRY_ALLOW_PRIVATE: 'true' });
    const preview = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ registryEntry: { name: 'ownership_probe', packages: [{ registryType: 'npm', identifier: '@demo/probe', version: '1.2.3' }] } }),
    });
    expect(preview.ok).toBe(true);
    const body: any = await preview.json();
    const confirmed = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${body.data.confirmationId}/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(confirmed.ok).toBe(false);
    const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
    expect(state.data.servers.some((item: any) => item.id === 'ownership-probe')).toBe(false);
  } finally { await new Promise<void>(resolve => metadata.close(() => resolve())); }
});

networkTest('Registry ownership checks pinned metadata, README boundaries, and denied origins', async () => {
  const http = await import('node:http');
  let metadataBody: unknown = {};
  let status = 200;
  const requests: string[] = [];
  const metadata = http.createServer((req, res) => {
    requests.push(req.url!);
    res.statusCode = status;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(metadataBody));
  });
  await new Promise<void>(resolve => metadata.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${(metadata.address() as net.AddressInfo).port}`;
    const env = { TOOLBOX_NPM_METADATA_URL: base, TOOLBOX_PYPI_METADATA_URL: base };
    const target = await gateway({ ...env, TOOLBOX_MCP_REGISTRY_ALLOW_PRIVATE: 'true' });
    const cases = [
      { type: 'npm', metadata: { mcpName: 'io.demo/Ownership' }, ok: true },
      { type: 'npm', metadata: {}, ok: false },
      { type: 'npm', metadata: { mcpName: 'io.demo/ownership' }, ok: false },
      { type: 'npm', metadata: { mcpName: 'io.demo/Ownership' }, status: 404, ok: false },
      { type: 'pypi', metadata: { info: { description: 'mcp-name: io.demo/Ownership\nREADME' } }, ok: true },
      { type: 'pypi', metadata: { info: { description: 'mcp-name: io.demo/Ownership' } }, ok: true },
      { type: 'pypi', metadata: { info: { description: '<!-- mcp-name: io.demo/Ownership-->' } }, ok: true },
      { type: 'pypi', metadata: { info: { description: '<!-- mcp-name: io.demo/Ownership--!>' } }, ok: true },
      { type: 'pypi', metadata: { info: { description: 'mcp-name: io.demo/Ownership<br>' } }, ok: true },
      { type: 'pypi', metadata: { info: { description: 'mcp-name: io.demo/Ownership more' } }, ok: true },
      { type: 'pypi', metadata: { info: { description: 'README without ownership' } }, ok: false },
      { type: 'pypi', metadata: { info: { description: 'nope', summary: 'mcp-name: io.demo/Ownership' } }, ok: false },
      { type: 'pypi', metadata: { info: { description: 'mcp-name: another/server\n' } }, ok: false },
      { type: 'pypi', metadata: { info: { description: 'mcp-name: io.demo/Ownership.' } }, ok: false },
      { type: 'pypi', metadata: { info: { description: 'mcp-name: io.demo/Ownership-extra' } }, ok: false },
      { type: 'pypi', metadata: { info: { description: 'mcp-name:  io.demo/Ownership\n' } }, ok: false },
      { type: 'pypi', metadata: { info: { description: 'mcp-name: ioXdemo/Ownership\n' } }, ok: false },
      { type: 'npm', metadata: { mcpName: ['io.demo/Ownership'] }, ok: false },
    ];
    for (const item of cases) {
      metadataBody = item.metadata;
      status = item.status || 200;
      const preview = await authenticatedFetch(`${target.url}/api/v1/import-assistant/preview`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ registryEntry: { name: 'io.demo/Ownership', packages: [{ registryType: item.type, identifier: item.type === 'npm' ? '@demo/ownership' : 'demo-ownership', version: '1.2.3' }] } }),
      });
      expect(preview.ok).toBe(true);
      const body: any = await preview.json();
      expect(body.data.preview.registryPackage.serverName).toBe('io.demo/Ownership');
      expect(body.data.preview.registryPackage.ownershipField).toBe(item.type === 'npm' ? 'mcpName' : 'mcp-name');
      const before = requests.length;
      const confirmed = await authenticatedFetch(`${target.url}/api/v1/import-assistant/${body.data.confirmationId}/confirm`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      expect(confirmed.ok).toBe(item.ok);
      expect(requests.length).toBe(before + 1);
      expect(requests[before]).toBe(item.type === 'npm' ? '/%40demo%2Fownership/1.2.3' : '/pypi/demo-ownership/1.2.3/json');
      const state: any = await (await authenticatedFetch(`${target.url}/api/v1/state`)).json();
      const installed = state.data.servers.find((server: any) => server.id === 'io-demo-ownership');
      expect(Boolean(installed)).toBe(item.ok);
      if (installed) {
        expect(installed.connectOnStart).toBe(false);
        const removed = await authenticatedFetch(`${target.url}/api/v1/servers/io-demo-ownership`, { method: 'DELETE' });
        expect(removed.ok).toBe(true);
      }
    }
    let decoyHits = 0;
    const decoy = http.createServer((_req, res) => {
      decoyHits += 1;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ mcpName: 'io.demo/Ownership', info: { description: 'mcp-name: io.demo/Ownership' } }));
    });
    await new Promise<void>(resolve => decoy.listen(0, '127.0.0.1', resolve));
    try {
      const decoyUrl = `http://127.0.0.1:${(decoy.address() as net.AddressInfo).port}`;
      metadataBody = { mcpName: 'io.demo/Ownership' };
      status = 200;
      const baseBefore = requests.length;
      const divertedPreview = await authenticatedFetch(`${target.url}/api/v1/import-assistant/preview`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ registryEntry: { name: 'io.demo/Ownership', title: 'other/title', packages: [{ registryType: 'npm', identifier: '@demo/ownership', version: '1.2.3', registryBaseUrl: decoyUrl }] } }),
      });
      expect(divertedPreview.ok).toBe(true);
      const divertedBody: any = await divertedPreview.json();
      expect(divertedBody.data.preview.registryPackage.serverName).toBe('io.demo/Ownership');
      const divertedConfirm = await authenticatedFetch(`${target.url}/api/v1/import-assistant/${divertedBody.data.confirmationId}/confirm`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      expect(divertedConfirm.ok).toBe(true);
      expect(decoyHits).toBe(0);
      expect(requests.length).toBe(baseBefore + 1);
      expect(requests[baseBefore]).toBe('/%40demo%2Fownership/1.2.3');
      const divertedRemoved = await authenticatedFetch(`${target.url}/api/v1/servers/io-demo-ownership`, { method: 'DELETE' });
      expect(divertedRemoved.ok).toBe(true);

      const titlePreview = await authenticatedFetch(`${target.url}/api/v1/import-assistant/preview`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ registryEntry: { title: 'io.demo/Ownership', packages: [{ registryType: 'npm', identifier: '@demo/ownership', version: '1.2.3' }] } }),
      });
      expect(titlePreview.ok).toBe(true);
      const titleBody: any = await titlePreview.json();
      const titleConfirm = await authenticatedFetch(`${target.url}/api/v1/import-assistant/${titleBody.data.confirmationId}/confirm`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      expect(titleConfirm.ok).toBe(false);
      expect(requests.length).toBe(baseBefore + 1);
      const titleState: any = await (await authenticatedFetch(`${target.url}/api/v1/state`)).json();
      expect(titleState.data.servers.some((server: any) => server.id === 'io-demo-ownership')).toBe(false);
    } finally {
      await new Promise<void>(resolve => decoy.close(() => resolve()));
    }

    const denied = await gateway(env);
    const before = requests.length;
    const preview = await authenticatedFetch(`${denied.url}/api/v1/import-assistant/preview`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ registryEntry: { name: 'denied_metadata', packages: [{ registryType: 'npm', identifier: 'demo-ownership', version: '1.2.3' }] } }),
    });
    expect(preview.ok).toBe(true);
    const body: any = await preview.json();
    const confirm = await authenticatedFetch(`${denied.url}/api/v1/import-assistant/${body.data.confirmationId}/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(confirm.ok).toBe(false);
    expect(requests.length).toBe(before);
    const state: any = await (await authenticatedFetch(`${denied.url}/api/v1/state`)).json();
    expect(state.data.servers.some((server: any) => server.id === 'denied-metadata')).toBe(false);
  } finally { await new Promise<void>(resolve => metadata.close(() => resolve())); }
});

networkTest('Registry MCPB hash mismatch fails confirmation without registering or leaving an artifact', async () => {
  const http = await import('node:http');
  let artifactHits = 0;
  const artifact = Buffer.from('unverified MCPB fixture');
  const server = http.createServer((_req, res) => {
    artifactHits += 1;
    res.setHeader('content-type', 'application/octet-stream');
    res.end(artifact);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const artifactUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/fixture.mcpb`;
    const g = await gateway({ TOOLBOX_MCP_REGISTRY_ALLOW_PRIVATE: 'true' });
    const preview = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ registryEntry: {
        name: 'registry_mcpb_mismatch',
        packages: [{ registryType: 'mcpb', identifier: artifactUrl, version: '1.0.0', fileSha256: '0'.repeat(64), transport: { type: 'stdio' } }],
      } }),
    });
    expect(preview.ok).toBe(true);
    const previewBody: any = await preview.json();
    expect(previewBody.data.preview.registryPackage.registryType).toBe('mcpb');
    expect(previewBody.data.preview.registryPackage.identifier).toBe(artifactUrl);
    expect(previewBody.data.preview.registryPackage.version).toBe('1.0.0');
    expect(previewBody.data.preview.registryPackage.fileSha256).toBe('0'.repeat(64));
    expect(fs.existsSync(path.join(g.dir, 'mcpb'))).toBe(false);
    const confirmed = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${previewBody.data.confirmationId}/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(confirmed.ok).toBe(false);
    expect(artifactHits).toBe(1);
    const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
    expect(state.data.servers.some((item: any) => item.id === 'registry-mcpb-mismatch')).toBe(false);
    expect(fs.existsSync(path.join(g.dir, 'mcpb'))).toBe(false);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

networkTest('Registry MCPB verifies and registers only after confirm, and rejects missing or guarded hashes', async () => {
  const http = await import('node:http');
  let artifactHits = 0;
  const artifact = mcpbFixture();
  const server = http.createServer((_req, res) => {
    artifactHits += 1;
    res.setHeader('content-type', 'application/octet-stream');
    res.end(artifact);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const artifactUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/fixture.mcpb`;
    const hash = crypto.createHash('sha256').update(artifact).digest('hex');
    const g = await gateway({ TOOLBOX_MCP_REGISTRY_ALLOW_PRIVATE: 'true' });
    const makePreview = (name: string, fileSha256?: string) => authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ registryEntry: {
        name,
        packages: [{ registryType: 'mcpb', identifier: artifactUrl, version: '1.0.0', ...(fileSha256 ? { fileSha256 } : {}), transport: { type: 'stdio' } }],
      } }),
    });

    const matchingPreview = await makePreview('registry_mcpb_matching', hash);
    expect(matchingPreview.ok).toBe(true);
    const matchingBody: any = await matchingPreview.json();
    expect(matchingBody.data.preview.registryPackage.registryType).toBe('mcpb');
    expect(matchingBody.data.preview.registryPackage.identifier).toBe(artifactUrl);
    expect(matchingBody.data.preview.registryPackage.version).toBe('1.0.0');
    expect(matchingBody.data.preview.registryPackage.fileSha256).toBe(hash);
    expect(fs.existsSync(path.join(g.dir, 'mcpb'))).toBe(false);
    const matchingConfirm = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${matchingBody.data.confirmationId}/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(matchingConfirm.ok).toBe(true);
    const matchingState: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
    const installed = matchingState.data.servers.find((item: any) => item.id === 'registry-mcpb-matching');
    expect(Boolean(installed)).toBe(true);
    expect(installed.commandOrUrl).toBe('node');
    expect(installed.connectOnStart).toBe(false);
    expect(fs.existsSync(path.join(installed.cwd, 'manifest.json'))).toBe(true);
    expect(artifactHits).toBe(1);

    const missingHashPreview = await makePreview('registry_mcpb_missing_hash');
    expect(missingHashPreview.ok).toBe(true);
    const missingHashBody: any = await missingHashPreview.json();
    expect(missingHashBody.data.preview.registryPackage.registryType).toBe('mcpb');
    const missingHashConfirm = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${missingHashBody.data.confirmationId}/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(missingHashConfirm.ok).toBe(false);
    expect(artifactHits).toBe(1);
    const afterMissing: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
    expect(afterMissing.data.servers.some((item: any) => item.id === 'registry-mcpb-missing-hash')).toBe(false);

    const deniedGateway = await gateway();
    const deniedPreview = await authenticatedFetch(`${deniedGateway.url}/api/v1/import-assistant/preview`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ registryEntry: {
        name: 'registry_mcpb_denied',
        packages: [{ registryType: 'mcpb', identifier: artifactUrl, version: '1.0.0', fileSha256: hash }],
      } }),
    });
    expect(deniedPreview.ok).toBe(true);
    const deniedBody: any = await deniedPreview.json();
    const deniedConfirm = await authenticatedFetch(`${deniedGateway.url}/api/v1/import-assistant/${deniedBody.data.confirmationId}/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(deniedConfirm.ok).toBe(false);
    expect(artifactHits).toBe(1);
    const deniedState: any = await (await authenticatedFetch(`${deniedGateway.url}/api/v1/state`)).json();
    expect(deniedState.data.servers.some((item: any) => item.id === 'registry-mcpb-denied')).toBe(false);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

networkTest('Registry packages pin npm and PyPI launchers and fail closed for OCI, NuGet, and Cargo', async () => {
  const http = await import('node:http');
  const metadata = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url?.startsWith('/pypi/')
      ? { info: { description: '<!-- mcp-name: registry-pypi-probe -->' } }
      : { mcpName: 'registry-npm-probe' }));
  });
  await new Promise<void>(resolve => metadata.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${(metadata.address() as net.AddressInfo).port}`;
    const g = await gateway({ TOOLBOX_NPM_METADATA_URL: base, TOOLBOX_PYPI_METADATA_URL: base, TOOLBOX_MCP_REGISTRY_ALLOW_PRIVATE: 'true' });
    const packages = [
      { name: 'registry-npm-probe', pkg: { registryType: 'npm', identifier: '@demo/mcp-server', version: '1.2.3', runtimeHint: 'node' }, expectedCommand: 'npx', expectedArgs: ['-y', '@demo/mcp-server@1.2.3'] },
      { name: 'registry-pypi-probe', pkg: { registryType: 'pypi', identifier: 'demo-mcp-server', version: '2.3.4', runtimeHint: 'npx' }, expectedCommand: 'uvx', expectedArgs: ['demo-mcp-server==2.3.4'] },
    ];
    for (const item of packages) {
      const preview = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ registryEntry: { name: item.name, version: item.pkg.version, packages: [item.pkg] } }),
      });
      expect(preview.ok).toBe(true);
      const previewBody: any = await preview.json();
      expect(previewBody.data.preview.registryPackage.registryType).toBe(item.pkg.registryType);
      expect(previewBody.data.preview.registryPackage.identifier).toBe(item.pkg.identifier);
      expect(previewBody.data.preview.registryPackage.version).toBe(item.pkg.version);
      expect(previewBody.data.preview.commandOrUrl).toBe(item.expectedCommand);
      const confirmed = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${previewBody.data.confirmationId}/confirm`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      expect(confirmed.ok).toBe(true);
      const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
      const server = state.data.servers.find((candidate: any) => candidate.id === item.name);
      expect(server.commandOrUrl).toBe(item.expectedCommand);
      expect(server.args).toEqual(item.expectedArgs);
      expect(server.connectOnStart).toBe(false);
    }

    for (const registryType of ['oci', 'nuget', 'cargo']) {
      const name = `registry-${registryType}-probe`;
      const preview = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ registryEntry: { name, version: '1.0.0', packages: [{ registryType, identifier: `${name}-package`, version: '1.0.0', runtimeHint: 'npx' }] } }),
      });
      expect(preview.ok).toBe(true);
      const previewBody: any = await preview.json();
      expect(previewBody.data.preview.registryPackage.registryType).toBe(registryType);
      const confirmed = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${previewBody.data.confirmationId}/confirm`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      expect(confirmed.ok).toBe(false);
      const error: any = await confirmed.json();
      expect(error.error.message).toContain('cannot be installed safely');
      const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
      expect(state.data.servers.some((item: any) => item.id === name)).toBe(false);
    }
  } finally { await new Promise<void>(resolve => metadata.close(() => resolve())); }
});

networkTest('gateway still starts and accepts material import when the official Registry is unavailable', async () => {
  const g = await gateway({ TOOLBOX_MCP_REGISTRY_URL: 'https://169.254.169.254' });
  const search = await authenticatedFetch(`${g.url}/api/v1/registry/search?q=probe`);
  expect(search.ok).toBe(false);
  const preview = await authenticatedFetch(`${g.url}/api/v1/import-assistant/preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ material: JSON.stringify({ mcpServers: { offline_registry: { command: 'node' } } }) }),
  });
  expect(preview.ok).toBe(true);
  const id = (await preview.json() as any).data.confirmationId;
  const confirmed = await authenticatedFetch(`${g.url}/api/v1/import-assistant/${id}/confirm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(confirmed.ok).toBe(true);
  const state = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json() as any;
  expect(state.data.servers.some((server: any) => server.id === 'offline-registry')).toBe(true);
});

networkTest('console update and import reject unsafe remote addresses without changing the saved endpoint', async () => {
  const g = await gateway();
  const added = await authenticatedFetch(`${g.url}/api/v1/servers`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'safe-command', protocol: 'stdio', commandOrUrl: 'node', connectOnStart: false, defaultMode: 'lazy' }),
  });
  expect(added.ok).toBe(true);
  for (const commandOrUrl of ['http://169.254.169.254/', 'http://metadata.google.internal/', 'http://169.254.1.2/', 'http://168.63.129.16/', 'http://100.100.100.200/']) {
    const patched = await authenticatedFetch(`${g.url}/api/v1/servers/safe-command`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ protocol: 'http', commandOrUrl, allowPrivateNetwork: true }),
    });
    expect(patched.status).toBe(400);
    const imported = await authenticatedFetch(`${g.url}/api/v1/servers/import-json`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rawJson: JSON.stringify({ mcpServers: { unsafe: { url: commandOrUrl, allowPrivateNetwork: true } } }) }),
    });
    expect(imported.status).toBe(400);
  }
  const state = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json() as any;
  expect(state.data.servers.find((server: any) => server.id === 'safe-command').commandOrUrl).toBe('node');
});

networkTest('explicit allow cannot open AWS IMDS IPv6 metadata addresses', async () => {
  const g = await gateway();
  const added = await authenticatedFetch(`${g.url}/api/v1/servers`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'safe-command', protocol: 'stdio', commandOrUrl: 'node', connectOnStart: false, defaultMode: 'lazy' }),
  });
  expect(added.ok).toBe(true);
  for (const commandOrUrl of ['https://[fd00:ec2::254]/latest/meta-data', 'https://[FD00:0EC2:0:0:0:0:0:254]/mcp', 'http://[fd00:ec2::254]/']) {
    const created = await authenticatedFetch(`${g.url}/api/v1/servers`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'imds-v6', protocol: 'http', commandOrUrl, allowPrivateNetwork: true, defaultMode: 'pinned' }),
    });
    expect(created.status).toBe(400);
    const patched = await authenticatedFetch(`${g.url}/api/v1/servers/safe-command`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ protocol: 'http', commandOrUrl, allowPrivateNetwork: true }),
    });
    expect(patched.status).toBe(400);
    const imported = await authenticatedFetch(`${g.url}/api/v1/servers/import-json`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rawJson: JSON.stringify({ mcpServers: { 'imds-v6': { url: commandOrUrl, allowPrivateNetwork: true } } }) }),
    });
    expect(imported.status).toBe(400);
  }
  const state = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json() as any;
  expect(state.data.servers.find((server: any) => server.id === 'safe-command').commandOrUrl).toBe('node');
  expect(state.data.servers.some((server: any) => server.id === 'imds-v6')).toBe(false);
});

networkTest('explicitly allowed HTTP and SSE downstreams list and call real tools; redirects cannot reach other private origins', async () => {
  const http = await import('node:http');
  let forbiddenHits = 0;
  const forbidden = http.createServer((_req, res) => { forbiddenHits++; res.end('{}'); });
  await new Promise<void>(resolve => forbidden.listen(0, '127.0.0.1', resolve));
  const forbiddenUrl = `http://127.0.0.1:${(forbidden.address() as net.AddressInfo).port}/mcp`;
  const fixture = http.createServer(async (req, res) => {
    if (req.url === '/redirect') { res.writeHead(307, { location: forbiddenUrl }); res.end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body.id) { res.writeHead(202); res.end(); return; }
    const result = body.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'http-fixture', version: '1' } }
      : body.method === 'tools/list' ? { tools: [{ name: 'echo', description: 'real remote echo', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }
      : body.method === 'tools/call' ? { content: [{ type: 'text', text: 'guarded-real-result' }] }
      : {};
    res.setHeader('content-type', req.url === '/sse' ? 'text/event-stream' : 'application/json');
    const message = JSON.stringify({ jsonrpc: '2.0', id: body.id, result });
    res.end(req.url === '/sse' ? `data: ${message}\n\n` : message);
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
  try {
    const g = await gateway();
    const base = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;
    for (const protocol of ['http', 'sse']) {
      const added = await authenticatedFetch(`${g.url}/api/v1/servers`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: `remote-${protocol}`, protocol, commandOrUrl: `${base}/${protocol}`, allowPrivateNetwork: true, defaultMode: 'pinned' }) });
      expect(added.ok).toBe(true);
      const listed = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'list-remote', method: 'tools/list' })).text);
      expect(listed.result.tools.some((tool: any) => tool.name === `remote_${protocol}__echo`)).toBe(true);
      const called = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'call-remote', method: 'tools/call', params: { name: `remote_${protocol}__echo`, arguments: {} } })).text);
      expect(JSON.stringify(called)).toContain('guarded-real-result');
    }
    await authenticatedFetch(`${g.url}/api/v1/servers`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'redirect-probe', protocol: 'http', commandOrUrl: `${base}/redirect`, allowPrivateNetwork: true, defaultMode: 'pinned' }) });
    const ping = await (await authenticatedFetch(`${g.url}/api/v1/servers/redirect-probe/ping`, { method: 'POST' })).json() as any;
    expect(ping.syncOk).toBe(false);
    expect(forbiddenHits).toBe(0);
  } finally {
    await Promise.all([new Promise<void>(r => fixture.close(() => r())), new Promise<void>(r => forbidden.close(() => r()))]);
  }
});

networkTest('malformed capabilities are omitted while other downstream tools survive discovery and refresh', async () => {
  const g = await gateway();
  for (const [name, fixture] of [['metadata', 'malformed-capabilities-mcp.ts'], ['legal', 'echo-mcp.ts']]) {
    const added = await authenticatedFetch(`${g.url}/api/v1/servers`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, protocol: 'stdio', commandOrUrl: 'node',
        args: ['--import', 'tsx/esm', path.resolve('tests/fixtures', fixture)],
        defaultMode: 'pinned', connectOnStart: true }),
    });
    expect(added.ok).toBe(true);
  }
  // Repeating discovery on the same listening gateway exercises runtime adoption too
  // (add with connectOnStart, then tools/list_changed from the malformed fixture).
  for (let refresh = 0; refresh < 2; refresh++) {
    for (const route of ['/api/mcp/messages', '/api/mcp/sse']) {
      const resources = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'resources', method: 'resources/list' }, 'Codex CLI', route)).text);
      expect(resources.result.resources.some((r: any) => r.uri === '%')).toBe(false);
      expect(resources.result.resources.some((r: any) => r.uri === 'fixture://metadata/good')).toBe(true);
      const tools = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'tools', method: 'tools/list' }, 'Codex CLI', route)).text);
      expect(tools.result.tools.some((t: any) => t.name === 'legal__echo')).toBe(true);
      expect(tools.result.tools.some((t: any) => t.name === 'metadata__safe')).toBe(true);
      expect(tools.result.tools.some((t: any) => t.name === 'metadata__bad_schema')).toBe(false);
      const prompts = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'prompts', method: 'prompts/list' }, 'Codex CLI', route)).text);
      expect(prompts.result.prompts.some((p: any) => p.name === 'metadata__good')).toBe(true);
      expect(prompts.result.prompts.some((p: any) => p.name === 'metadata__bad')).toBe(false);
    }
    // The fixture emits the already-supported downstream tools/list_changed notification.
    const omissions = () => g.logs().split('tool omitted: invalid inputSchema').length;
    const before = omissions();
    const safeCall = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'safe-call', method: 'tools/call', params: { name: 'metadata__safe', arguments: {} } })).text);
    expect(JSON.parse(safeCall.result.content[0].text).content[0].text).toBe('metadata-safe-result');
    for (let attempt = 0; attempt < 100 && omissions() === before; attempt++) await delay(20);
    expect(omissions() > before).toBe(true);
    const called = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'call', method: 'tools/call', params: { name: 'legal__echo', arguments: { text: 'still-serving' } } })).text);
    expect(JSON.parse(called.result.content[0].text).content[0].text).toBe('still-serving');
  }
  expect(g.logs()).toContain('metadata');
  expect(g.logs()).toContain('resource omitted: invalid uri');
  expect(g.logs().includes('private-payload-must-not-be-logged')).toBe(false);
  expect(g.logs().includes(token)).toBe(false);
});

networkTest('resource URIs keep the first service without hiding other resources or tools after refresh', async () => {
  const g = await gateway();
  for (const name of ['alpha', 'beta']) {
    const added = await authenticatedFetch(`${g.url}/api/v1/servers`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, protocol: 'stdio', commandOrUrl: 'node',
        args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/resource-uri-mcp.ts'), name],
        defaultMode: 'pinned', connectOnStart: true }),
    });
    expect(added.ok).toBe(true);
  }
  const resourcesAt = async (route: string) => {
    const response = await g.rpc({ jsonrpc: '2.0', id: 'resources', method: 'resources/list' }, 'Codex CLI', route);
    expect(response.status).toBe(200);
    return JSON.parse(response.text).result.resources as Array<{ name: string; uri: string }>;
  };
  for (let refresh = 0; refresh < 2; refresh++) {
    for (const route of ['/api/mcp/messages', '/api/mcp/sse']) {
      const resources = await resourcesAt(route);
      expect(new Set(resources.map(r => r.uri)).size).toBe(resources.length);
      expect(resources.filter(r => r.uri === 'fixture://shared/doc').map(r => r.name)).toEqual(['alpha__doc']);
      for (const service of ['alpha', 'beta']) {
        expect(resources.filter(r => r.uri === `fixture://${service}/only`).map(r => r.name)).toEqual([`${service}__only`]);
        expect(resources.some(r => r.uri === `Fixture://${service}/only`)).toBe(true);
        if (refresh) expect(resources.some(r => r.uri === `fixture://${service}/refreshed`)).toBe(true);
      }
      const tools = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'tools', method: 'tools/list' }, 'Codex CLI', route)).text);
      for (const service of ['alpha', 'beta']) {
        expect(tools.result.tools.some((t: any) => t.name === `${service}__safe`)).toBe(true);
        const called = JSON.parse((await g.rpc({ jsonrpc: '2.0', id: 'call', method: 'tools/call',
          params: { name: `${service}__safe`, arguments: {} } }, 'Codex CLI', route)).text);
        expect(JSON.parse(called.result.content[0].text).content[0].text).toBe(`${service}-safe-result`);
      }
    }
    // Observe changed metadata at the public seam, rather than assuming the notification completed.
    for (let attempt = 0; attempt < 100; attempt++) {
      const resources = await resourcesAt('/api/mcp/messages');
      if (['alpha', 'beta'].every(s => resources.some(r => r.uri === `fixture://${s}/refreshed`))) break;
      await delay(20);
    }
  }
  expect(g.logs()).toContain('service "beta" resource omitted: uri conflict');
  expect(g.logs()).toContain('service "alpha" resource omitted: uri conflict');
  expect(g.logs().includes('resource-uri-private-description')).toBe(false);
  expect(g.logs().includes(token)).toBe(false);

  const disabled = await authenticatedFetch(`${g.url}/api/v1/servers/alpha`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
  });
  expect(disabled.ok).toBe(true);
  for (const route of ['/api/mcp/messages', '/api/mcp/sse']) {
    const resources = await resourcesAt(route);
    expect(resources.filter(r => r.uri === 'fixture://shared/doc').map(r => r.name)).toEqual(['beta__other']);
    expect(new Set(resources.map(r => r.uri)).size).toBe(resources.length);
    expect(resources.some(r => r.name.startsWith('alpha__'))).toBe(false);
  }
});

networkTest('resources/read forwards to the listed incumbent through both MCP HTTP routes', async () => {
  const g = await gateway();
  for (const name of ['alpha', 'beta']) {
    const added = await authenticatedFetch(`${g.url}/api/v1/servers`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, protocol: 'stdio', commandOrUrl: 'node',
        args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/resource-uri-mcp.ts'), name],
        defaultMode: 'pinned', connectOnStart: true }),
    });
    expect(added.ok).toBe(true);
  }
  const rpc = async (route: string, method: string, params?: unknown) => JSON.parse((await g.rpc({ jsonrpc: '2.0', id: method, method, ...(params === undefined ? {} : { params }) }, 'Codex CLI', route)).text);
  for (const route of ['/api/mcp/messages', '/api/mcp/sse']) {
    const initialized = await rpc(route, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'fixture-host' } });
    expect(initialized.result.capabilities.resources).toEqual({});
    expect(initialized.result.capabilities.prompts).toEqual({});
    const listed = (await rpc(route, 'resources/list')).result.resources as Array<{ name: string; uri: string }>;
    expect(listed.filter(resource => resource.uri === 'fixture://shared/doc').map(resource => resource.name)).toEqual(['alpha__doc']);
    expect(new Set(listed.map(resource => resource.uri)).size).toBe(listed.length);
    for (const [uri, content] of [['fixture://shared/doc', 'alpha-shared-content'], ['fixture://alpha/only', 'alpha-resource-content'], ['fixture://beta/only', 'beta-resource-content']] as const) {
      const read = await rpc(route, 'resources/read', { uri });
      expect(read.result.contents[0].text).toBe(content);
    }
    const downstreamError = await rpc(route, 'resources/read', { uri: 'fixture://alpha/downstream-error' });
    expect(downstreamError.error.code).toBe(-32002);
    expect(downstreamError.error.message).toBe('downstream read denied');
    expect((await rpc(route, 'resources/read', {})).error.code).toBe(-32602);
    for (const uri of ['fixture://nobody/missing', 'fixture://template/not-listed']) {
      const rejected = await rpc(route, 'resources/read', { uri });
      expect(rejected.error.code).toBe(-32602);
      expect(JSON.stringify(rejected).includes('beta-shared-content')).toBe(false);
    }

    const prompts = (await rpc(route, 'prompts/list')).result.prompts as Array<{ name: string }>;
    expect(prompts.some(prompt => prompt.name === 'alpha__greet')).toBe(true);
    expect(prompts.some(prompt => prompt.name === 'beta__greet')).toBe(true);
    expect((await rpc(route, 'resources/list')).result.resources.some((resource: any) => resource.uri === 'repo://dev-team/agent-toolbox-hub/README.md')).toBe(false);
    expect((await rpc(route, 'resources/list')).result.resources.some((resource: any) => resource.uri === 'postgres://prod/schema/public')).toBe(false);
    expect((await rpc(route, 'resources/list')).result.resources.some((resource: any) => resource.uri === 'slack://channels/engineering')).toBe(false);
    expect(prompts.some(prompt => prompt.name === 'github__review_pr')).toBe(false);
    for (const service of ['alpha', 'beta']) {
      const prompt = await rpc(route, 'prompts/get', { name: `${service}__greet`, arguments: { who: 'Ada' } });
      expect(prompt.result.messages[0].content.text).toBe(`${service}:greet:Ada`);
    }
    for (const name of ['greet', 'alpha__not_listed']) {
      const rejected = await rpc(route, 'prompts/get', { name });
      expect(rejected.error.code).toBe(-32602);
    }
    expect((await rpc(route, 'prompts/get', { name: 'alpha__greet', arguments: 'Ada' })).error.code).toBe(-32602);
    expect((await rpc(route, 'resources/read', { uri: 'repo://dev-team/agent-toolbox-hub/README.md' })).error.code).toBe(-32602);
    expect((await rpc(route, 'resources/read', { uri: 'postgres://prod/schema/public' })).error.code).toBe(-32602);
    expect((await rpc(route, 'resources/read', { uri: 'slack://channels/engineering' })).error.code).toBe(-32602);
    expect((await rpc(route, 'prompts/get', { name: 'github__review_pr' })).error.code).toBe(-32602);

    const tools = (await rpc(route, 'tools/list')).result.tools as Array<{ name: string }>;
    for (const service of ['alpha', 'beta']) {
      expect(tools.some(tool => tool.name === `${service}__safe`)).toBe(true);
      const called = await rpc(route, 'tools/call', { name: `${service}__safe`, arguments: {} });
      expect(JSON.parse(called.result.content[0].text).content[0].text).toBe(`${service}-safe-result`);
    }
    let refreshed: any[] = [];
    for (let attempt = 0; attempt < 100; attempt++) {
      refreshed = (await rpc(route, 'resources/list')).result.resources;
      if (['alpha', 'beta'].every(service => refreshed.some((resource: any) => resource.uri === `fixture://${service}/refreshed`))) break;
      await delay(20);
    }
    expect(refreshed.some((resource: any) => resource.uri === 'fixture://alpha/refreshed')).toBe(true);
    expect((await rpc(route, 'resources/read', { uri: 'fixture://alpha/refreshed' })).result.contents[0].text).toBe('alpha-resource-content');
    expect((await rpc(route, 'resources/read', { uri: 'fixture://nobody/still-missing' })).error.code).toBe(-32602);
  }

  const disabled = await authenticatedFetch(`${g.url}/api/v1/servers/alpha`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
  });
  expect(disabled.ok).toBe(true);
  for (const route of ['/api/mcp/messages', '/api/mcp/sse']) {
    const resources = (await rpc(route, 'resources/list')).result.resources as Array<{ name: string; uri: string }>;
    expect(resources.filter(resource => resource.uri === 'fixture://shared/doc').map(resource => resource.name)).toEqual(['beta__other']);
    expect((await rpc(route, 'resources/read', { uri: 'fixture://shared/doc' })).result.contents[0].text).toBe('beta-shared-content');
    expect((await rpc(route, 'resources/read', { uri: 'fixture://alpha/only' })).error.code).toBe(-32602);
    expect((await rpc(route, 'prompts/get', { name: 'alpha__greet', arguments: { who: 'Ada' } })).error.code).toBe(-32602);
    expect((await rpc(route, 'prompts/get', { name: 'beta__greet', arguments: { who: 'Ada' } })).result.messages[0].content.text).toBe('beta:greet:Ada');
  }

  const enabled = await authenticatedFetch(`${g.url}/api/v1/servers/alpha`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }),
  });
  expect(enabled.ok).toBe(true);
  await g.waitForState(state => state.servers.some((server: any) => server.id === 'alpha' && server.enabled)
    && state.servers.some((server: any) => server.id === 'beta' && server.resources.length > 0));
  await stop(g.child);
  const persisted = JSON.parse(fs.readFileSync(path.join(g.dir, 'state.json'), 'utf8'));
  persisted.servers.find((server: any) => server.id === 'alpha').state = 'quarantined';
  fs.writeFileSync(path.join(g.dir, 'state.json'), JSON.stringify(persisted));
  await g.start();
  const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(state.data.servers.find((server: any) => server.id === 'alpha').state).toBe('quarantined');
  for (const route of ['/api/mcp/messages', '/api/mcp/sse']) {
    const resources = (await rpc(route, 'resources/list')).result.resources as Array<{ name: string; uri: string }>;
    expect(resources.filter(resource => resource.uri === 'fixture://shared/doc').map(resource => resource.name)).toEqual(['beta__other']);
    expect((await rpc(route, 'resources/read', { uri: 'fixture://shared/doc' })).result.contents[0].text).toBe('beta-shared-content');
  }
  expect(g.logs().includes('private-prompt-description')).toBe(false);
  expect(g.logs().includes('resource-uri-private-description')).toBe(false);
  expect(g.logs().includes(token)).toBe(false);
});

networkTest('completion/complete follows current public identities through both MCP HTTP routes', async () => {
  const g = await gateway();
  for (const name of ['alpha', 'beta', 'gamma']) {
    const added = await authenticatedFetch(`${g.url}/api/v1/servers`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, protocol: 'stdio', commandOrUrl: 'node',
        args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/completion-mcp.ts'), name],
        defaultMode: 'pinned', connectOnStart: true }),
    });
    expect(added.ok).toBe(true);
  }
  const rpc = async (route: string, method: string, params?: unknown) => JSON.parse((await g.rpc({ jsonrpc: '2.0', id: method, method, ...(params === undefined ? {} : { params }) }, 'Codex CLI', route)).text);
  const prompt = (name: string) => ({ ref: { type: 'ref/prompt', name }, argument: { name: 'who', value: 'Ad' }, context: { arguments: { lang: 'zh' } } });
  for (const route of ['/api/mcp/messages', '/api/mcp/sse']) {
    const initialized = await rpc(route, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'fixture-host' } });
    expect(initialized.result.capabilities).toEqual({ tools: { listChanged: true }, resources: {}, prompts: {}, completions: {} });
    const listedPrompts = (await rpc(route, 'prompts/list')).result.prompts as Array<{ name: string }>;
    expect(listedPrompts.map(item => item.name)).toEqual(['alpha__greet', 'beta__greet', 'gamma__flag']);
    expect(listedPrompts.some(item => item.name === 'github__review_pr')).toBe(false);
    const listedResources = (await rpc(route, 'resources/list')).result.resources as Array<{ uri: string }>;
    expect(listedResources.map(item => item.uri)).toEqual(['fixture://tmpl/solid', 'fixture://beta/concrete', 'fixture://gamma/only']);
    expect(listedResources.some(item => item.uri === 'repo://dev-team/agent-toolbox-hub/README.md')).toBe(false);
    const listedTemplates = (await rpc(route, 'resources/templates/list')).result.resourceTemplates as Array<{ uriTemplate: string }>;
    expect(listedTemplates.some(item => item.uriTemplate.includes('toolbox-resource://'))).toBe(false);
    const alpha = await rpc(route, 'completion/complete', prompt('alpha__greet'));
    expect(alpha.result.completion.values).toEqual(['alpha:ref/prompt:greet:who:Ad:{"lang":"zh"}']);
    const beta = await rpc(route, 'completion/complete', prompt('beta__greet'));
    expect(beta.result.completion.values).toEqual(['beta:ref/prompt:greet:who:Ad:{"lang":"zh"}']);
    expect((await rpc(route, 'completion/complete', prompt('greet'))).error.code).toBe(-32602);
    const capped = await rpc(route, 'completion/complete', { ref: { type: 'ref/prompt', name: 'alpha__greet' }, argument: { name: 'who', value: 'many' } });
    expect(capped.result.completion.values.length).toBe(100);
    expect(capped.result.completion.values[0]).toBe('alpha-suggestion-0');
    expect(capped.result.completion.values[99]).toBe('alpha-suggestion-99');
    expect(capped.result.completion.total).toBe(101);
    expect(capped.result.completion.hasMore).toBe(true);

    for (const [uri, expected] of [
      ['fixture://tmpl/solid', 'beta'], ['fixture://tmpl/{id}', 'alpha'],
      ['fixture://tmpl/other', 'alpha'], ['fixture://alpha/x', 'alpha'], ['fixture://beta/y', 'beta'],
    ] as const) {
      const response = await rpc(route, 'completion/complete', { ref: { type: 'ref/resource', uri }, argument: { name: 'id', value: 'x' } });
      expect(response.result.completion.values[0].startsWith(`${expected}:ref/resource:${uri}:id:x:`)).toBe(true);
    }
    for (const params of [
      { ref: { type: 'ref/resource', uri: 'Fixture://tmpl/{id}' }, argument: { name: 'id', value: 'x' } },
      { ref: { type: 'ref/resource', uri: 'Fixture://tmpl/other' }, argument: { name: 'id', value: 'x' } },
      { ref: { type: 'ref/prompt', name: 'gamma__flag' }, argument: { name: 'who', value: 'x' } },
      { ref: { type: 'ref/resource', uri: 'fixture://gamma/{id}' }, argument: { name: 'id', value: 'x' } },
      { ref: { type: 'ref/resource', uri: 'fixture://gamma/only' }, argument: { name: 'id', value: 'x' } },
      { ref: { type: 'ref/other', name: 'x' }, argument: { name: 'id', value: 'x' } },
      { ref: { type: 'ref/resource', uri: 'fixture://nobody/missing' }, argument: { name: 'id', value: 'x' } },
      { ref: { type: 'ref/prompt', name: 'alpha__greet' } },
      { ref: { type: 'ref/prompt', name: 'alpha__not_listed' }, argument: { name: 'who', value: 'x' } },
      { ref: { type: 'ref/prompt', name: 'alpha__greet' }, argument: { name: 'who', value: 1 } },
      { ref: { type: 'ref/prompt', name: 'alpha__greet' }, argument: { name: 'who', value: 'x' }, context: { arguments: { lang: 1 } } },
      { ref: { type: 'ref/prompt', name: 'alpha__greet' }, argument: { name: 'who', value: 'x' }, context: [] },
      { ref: { type: 'ref/prompt', name: 'alpha__greet' }, argument: { name: 'who', value: 'x' }, context: { arguments: [] } },
    ]) expect((await rpc(route, 'completion/complete', params)).error.code).toBe(-32602);

    const readAndComplete = async (uri: string) => ({
      read: await rpc(route, 'resources/read', { uri }),
      complete: await rpc(route, 'completion/complete', { ref: { type: 'ref/resource', uri }, argument: { name: 'v', value: 'x' } }),
    });
    const expectListed = async (uri: string) => {
      const { read, complete } = await readAndComplete(uri);
      expect(read.result.contents[0].text).toBe(`alpha:${uri}`);
      expect(complete.result.completion.values[0].startsWith(`alpha:ref/resource:${uri}:`)).toBe(true);
    };
    const expectUnlisted = async (uri: string) => {
      const { read, complete } = await readAndComplete(uri);
      expect(read.error.code).toBe(-32602);
      expect(complete.error.code).toBe(-32602);
    };
    await expectUnlisted('app://s?page=2');
    await expectListed('app://s?q=a&page=2');
    await expectUnlisted('app://s?q=');
    await expectUnlisted('app://s?q=&page=2');
    for (const uri of ['m;page=2;lang=en', 'm;lang=en', 'm;foo']) await expectListed(uri);
    await expectUnlisted('m');
    for (const uri of ['foo/a,b', 'foo/a']) await expectListed(uri);
    const tools = (await rpc(route, 'tools/list')).result.tools as Array<{ name: string }>;
    for (const service of ['alpha', 'beta', 'gamma']) {
      expect(tools.some(tool => tool.name === `${service}__safe`)).toBe(true);
      const called = await rpc(route, 'tools/call', { name: `${service}__safe`, arguments: {} });
      expect(JSON.parse(called.result.content[0].text).content[0].text).toBe(`${service}-safe-result`);
    }
    for (let attempt = 0; attempt < 100; attempt++) {
      const listed = (await rpc(route, 'resources/templates/list')).result.resourceTemplates as Array<{ uriTemplate: string }>;
      if (listed.some(template => template.uriTemplate === 'fixture://alpha/refreshed/{name}')) break;
      await delay(20);
    }
    expect((await rpc(route, 'completion/complete', prompt('alpha__greet'))).result.completion.values[0].startsWith('alpha:')).toBe(true);
  }
  const disabled = await authenticatedFetch(`${g.url}/api/v1/servers/alpha`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
  expect(disabled.ok).toBe(true);
  expect((await rpc('/api/mcp/messages', 'completion/complete', prompt('alpha__greet'))).error.code).toBe(-32602);
  const betaTemplate = await rpc('/api/mcp/messages', 'completion/complete', { ref: { type: 'ref/resource', uri: 'fixture://tmpl/{id}' }, argument: { name: 'id', value: 'x' } });
  expect(betaTemplate.result.completion.values[0].startsWith('beta:')).toBe(true);
  const betaExpanded = await rpc('/api/mcp/messages', 'completion/complete', { ref: { type: 'ref/resource', uri: 'fixture://tmpl/other' }, argument: { name: 'id', value: 'x' } });
  expect(betaExpanded.result.completion.values[0].startsWith('beta:')).toBe(true);
  expect((await rpc('/api/mcp/messages', 'completion/complete', { ref: { type: 'ref/resource', uri: 'fixture://alpha/x' }, argument: { name: 'name', value: 'x' } })).error.code).toBe(-32602);
  expect((await rpc('/api/mcp/messages', 'completion/complete', prompt('beta__greet'))).result.completion.values[0].startsWith('beta:')).toBe(true);
  expect((await rpc('/api/mcp/messages', 'completion/complete', { ref: { type: 'ref/resource', uri: 'fixture://tmpl/solid' }, argument: { name: 'id', value: 'x' } })).result.completion.values[0].startsWith('beta:')).toBe(true);
  expect(g.logs().includes('completion-private-description')).toBe(false);
  expect(g.logs().includes('gamma-should-not-complete')).toBe(false);
  expect(g.logs().includes(token)).toBe(false);
});

networkTest('completion routing follows the next listed template owner after quarantine reload', async () => {
  const g = await gateway();
  for (const name of ['alpha', 'beta']) {
    const added = await authenticatedFetch(`${g.url}/api/v1/servers`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, protocol: 'stdio', commandOrUrl: 'node',
        args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/completion-mcp.ts'), name],
        defaultMode: 'pinned', connectOnStart: true }),
    });
    expect(added.ok).toBe(true);
  }
  const rpc = async (method: string, params?: unknown) => JSON.parse((await g.rpc({ jsonrpc: '2.0', id: method, method, ...(params === undefined ? {} : { params }) })).text);
  const before = await rpc('completion/complete', { ref: { type: 'ref/resource', uri: 'fixture://tmpl/{id}' }, argument: { name: 'id', value: 'x' } });
  expect(before.result.completion.values[0].startsWith('alpha:')).toBe(true);
  await g.waitForState(state => ['alpha', 'beta'].every(id => state.servers.some((server: any) => server.id === id && server.resourceTemplates.length > 0)));
  await stop(g.child);
  const persisted = JSON.parse(fs.readFileSync(path.join(g.dir, 'state.json'), 'utf8'));
  persisted.servers.find((server: any) => server.id === 'alpha').state = 'quarantined';
  fs.writeFileSync(path.join(g.dir, 'state.json'), JSON.stringify(persisted));
  await g.start();
  const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(state.data.servers.find((server: any) => server.id === 'alpha').state).toBe('quarantined');
  const after = await rpc('completion/complete', { ref: { type: 'ref/resource', uri: 'fixture://tmpl/{id}' }, argument: { name: 'id', value: 'x' } });
  expect(after.result.completion.values[0].startsWith('beta:')).toBe(true);
  const expanded = await rpc('completion/complete', { ref: { type: 'ref/resource', uri: 'fixture://tmpl/other' }, argument: { name: 'id', value: 'x' } });
  expect(expanded.result.completion.values[0].startsWith('beta:')).toBe(true);
  expect(g.logs().includes('completion-private-description')).toBe(false);
  expect(g.logs().includes(token)).toBe(false);
});

networkTest('resource templates list and route reads through both MCP HTTP routes', async () => {
  const g = await gateway();
  for (const name of ['alpha', 'beta']) {
    const added = await authenticatedFetch(`${g.url}/api/v1/servers`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, protocol: 'stdio', commandOrUrl: 'node',
        args: ['--import', 'tsx/esm', path.resolve('tests/fixtures/resource-template-mcp.ts'), name],
        defaultMode: 'pinned', connectOnStart: true }),
    });
    expect(added.ok).toBe(true);
  }
  const rpc = async (route: string, method: string, params?: unknown) => JSON.parse((await g.rpc({ jsonrpc: '2.0', id: method, method, ...(params === undefined ? {} : { params }) }, 'Codex CLI', route)).text);
  const templatesAt = async (route: string) => (await rpc(route, 'resources/templates/list')).result.resourceTemplates as Array<{ name: string; uriTemplate: string }>;
  for (const route of ['/api/mcp/messages', '/api/mcp/sse']) {
    const initialized = await rpc(route, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'fixture-host' } });
    expect(initialized.result.capabilities).toEqual({ tools: { listChanged: true }, resources: {}, prompts: {}, completions: {} });
    const templates = await templatesAt(route);
    const publicNames = (uriTemplate: string) => templates.filter(item => item.uriTemplate === uriTemplate).map(item => item.name);
    expect(publicNames('fixture://tmpl/{id}')).toEqual(['alpha__tmpl']);
    expect(publicNames('fixture://alpha/{name}')).toEqual(['alpha__alpha_tmpl']);
    expect(publicNames('fixture://beta/{name}')).toEqual(['beta__beta_tmpl']);
    expect(publicNames('fixture://doc/{id}')).toEqual(['alpha__doc']);
    expect(publicNames('fixture://doc/{name}')).toEqual(['beta__doc']);
    expect(templates.some(item => item.uriTemplate.startsWith('fixture://bad/'))).toBe(false);
    expect(templates.some(item => item.uriTemplate.includes('toolbox-resource://'))).toBe(false);
    const resources = (await rpc(route, 'resources/list')).result.resources as Array<{ name: string; uri: string }>;
    expect(resources.some(item => item.uri === 'fixture://tmpl/solid' && item.name === 'beta__solid')).toBe(true);

    for (const [uri, expected] of [
      ['fixture://tmpl/other', 'alpha:fixture://tmpl/other'],
      ['fixture://alpha/x', 'alpha:fixture://alpha/x'],
      ['fixture://beta/y', 'beta:fixture://beta/y'],
      ['fixture://doc/1', 'alpha:fixture://doc/1'],
      ['fixture://tmpl/solid', 'beta:fixture://tmpl/solid'],
    ] as const) {
      expect((await rpc(route, 'resources/read', { uri })).result.contents[0].text).toBe(expected);
    }
    for (const uri of ['fixture://nobody/missing', 'fixture://tmpl/a/b', 'fixture://tmpl/', 'Fixture://tmpl/other', 'fixture://bad/x']) {
      const rejected = await rpc(route, 'resources/read', { uri });
      expect(rejected.error.code).toBe(-32602);
      expect(rejected.error.message.includes('resource-template-private-description')).toBe(false);
    }
    expect((await rpc(route, 'completion/complete', {})).error.code).toBe(-32602);
    const tools = (await rpc(route, 'tools/list')).result.tools as Array<{ name: string }>;
    for (const service of ['alpha', 'beta']) {
      expect(tools.some(tool => tool.name === `${service}__safe`)).toBe(true);
      const called = await rpc(route, 'tools/call', { name: `${service}__safe`, arguments: {} });
      expect(JSON.parse(called.result.content[0].text).content[0].text).toBe(`${service}-safe-result`);
    }
    let refreshed: Array<{ uriTemplate: string }> = [];
    for (let attempt = 0; attempt < 100; attempt++) {
      refreshed = await templatesAt(route);
      if (['alpha', 'beta'].every(service => refreshed.some(item => item.uriTemplate === `fixture://${service}/refreshed/{name}`))) break;
      await delay(20);
    }
    expect(refreshed.some(item => item.uriTemplate === 'fixture://alpha/refreshed/{name}')).toBe(true);
    expect((await rpc(route, 'resources/read', { uri: 'fixture://alpha/refreshed/z' })).result.contents[0].text).toBe('alpha:fixture://alpha/refreshed/z');
  }
  expect((await templatesAt('/api/mcp')).some(item => item.uriTemplate === 'fixture://tmpl/{id}' && item.name === 'alpha__tmpl')).toBe(true);
  expect((await rpc('/api/mcp', 'resources/read', { uri: 'fixture://tmpl/other' })).result.contents[0].text).toBe('alpha:fixture://tmpl/other');

  expect(g.logs()).toContain('resource template omitted: uriTemplate conflict');
  expect(g.logs()).toContain('resource template omitted: invalid uriTemplate');
  expect(g.logs().includes('resource-template-private-description')).toBe(false);
  expect(g.logs().includes(token)).toBe(false);

  const disabled = await authenticatedFetch(`${g.url}/api/v1/servers/alpha`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
  });
  expect(disabled.ok).toBe(true);
  for (const route of ['/api/mcp/messages', '/api/mcp/sse']) {
    const templates = await templatesAt(route);
    expect(templates.filter(item => item.uriTemplate === 'fixture://tmpl/{id}').map(item => item.name)).toEqual(['beta__tmpl']);
    expect(templates.some(item => item.uriTemplate === 'fixture://alpha/{name}' || item.uriTemplate === 'fixture://doc/{id}')).toBe(false);
    expect((await rpc(route, 'resources/read', { uri: 'fixture://tmpl/other' })).result.contents[0].text).toBe('beta:fixture://tmpl/other');
    expect((await rpc(route, 'resources/read', { uri: 'fixture://doc/1' })).result.contents[0].text).toBe('beta:fixture://doc/1');
    expect((await rpc(route, 'resources/read', { uri: 'fixture://alpha/x' })).error.code).toBe(-32602);
    expect((await rpc(route, 'resources/read', { uri: 'fixture://beta/y' })).result.contents[0].text).toBe('beta:fixture://beta/y');
    expect((await rpc(route, 'resources/read', { uri: 'fixture://tmpl/solid' })).result.contents[0].text).toBe('beta:fixture://tmpl/solid');
  }

  const enabled = await authenticatedFetch(`${g.url}/api/v1/servers/alpha`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }),
  });
  expect(enabled.ok).toBe(true);
  await g.waitForState(state => state.servers.some((server: any) => server.id === 'alpha' && server.enabled)
    && state.servers.some((server: any) => server.id === 'beta' && server.resourceTemplates.length > 0));
  await stop(g.child);
  const persisted = JSON.parse(fs.readFileSync(path.join(g.dir, 'state.json'), 'utf8'));
  persisted.servers.find((server: any) => server.id === 'alpha').state = 'quarantined';
  fs.writeFileSync(path.join(g.dir, 'state.json'), JSON.stringify(persisted));
  await g.start();
  const state: any = await (await authenticatedFetch(`${g.url}/api/v1/state`)).json();
  expect(state.data.servers.find((server: any) => server.id === 'alpha').state).toBe('quarantined');
  for (const route of ['/api/mcp/messages', '/api/mcp/sse']) {
    const templates = await templatesAt(route);
    expect(templates.filter(item => item.uriTemplate === 'fixture://tmpl/{id}').map(item => item.name)).toEqual(['beta__tmpl']);
    expect(templates.some(item => item.uriTemplate === 'fixture://alpha/{name}' || item.uriTemplate === 'fixture://doc/{id}')).toBe(false);
    expect(templates.some(item => item.uriTemplate === 'fixture://doc/{name}')).toBe(true);
    expect((await rpc(route, 'resources/read', { uri: 'fixture://tmpl/other' })).result.contents[0].text).toBe('beta:fixture://tmpl/other');
    expect((await rpc(route, 'resources/read', { uri: 'fixture://doc/1' })).result.contents[0].text).toBe('beta:fixture://doc/1');
    expect((await rpc(route, 'resources/read', { uri: 'fixture://alpha/x' })).error.code).toBe(-32602);
    expect((await rpc(route, 'resources/read', { uri: 'fixture://beta/y' })).result.contents[0].text).toBe('beta:fixture://beta/y');
    expect((await rpc(route, 'resources/read', { uri: 'fixture://tmpl/solid' })).result.contents[0].text).toBe('beta:fixture://tmpl/solid');
  }
  expect(g.logs().includes('resource-template-private-description')).toBe(false);
  expect(g.logs().includes(token)).toBe(false);
});

// Keep real HTTP requests; management calls share the test gateway's local token.
function authenticatedFetch(input: string | URL | Request, options?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!url.pathname.startsWith('/api/v1/')) return fetch(input, options);
  const headers = new Headers(options?.headers);
  for (const [name, value] of Object.entries(auth)) headers.set(name, value);
  return fetch(input, { ...options, headers });
}
