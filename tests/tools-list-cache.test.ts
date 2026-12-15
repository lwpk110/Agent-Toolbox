import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'bun:test';
import { GatewayStore } from '../src/server/gatewayStore';
import { createMcpHandler } from '../src/server/mcpHandler';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const savedEnv = {
  TOOLBOX_DATA_FILE: process.env.TOOLBOX_DATA_FILE,
  TOOLBOX_LOCK_FILE: process.env.TOOLBOX_LOCK_FILE,
  TOOLBOX_DEMO_DATA: process.env.TOOLBOX_DEMO_DATA,
  TOOLBOX_FIXTURE_DATA: process.env.TOOLBOX_FIXTURE_DATA,
  TOOLBOX_TOOLS_CACHE_TTL_MS: process.env.TOOLBOX_TOOLS_CACHE_TTL_MS,
  TOOLBOX_TOOLS_REFRESH_COOLDOWN_MS: process.env.TOOLBOX_TOOLS_REFRESH_COOLDOWN_MS,
};

function makeTempPaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbox-tools-cache-'));
  tempDirs.push(dir);
  const dataFile = path.join(dir, 'gateway-state.json');
  const lockFile = path.join(dir, 'toolbox.lock.json');
  process.env.TOOLBOX_DATA_FILE = dataFile;
  process.env.TOOLBOX_LOCK_FILE = lockFile;
  process.env.TOOLBOX_DEMO_DATA = 'false';
  process.env.TOOLBOX_FIXTURE_DATA = 'false';
  return { dir, dataFile, lockFile };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface MockRemoteOptions {
  delayMs?: number;
  mode?: 'ok' | '429' | 'hangup';
  tools?: Array<{ name: string; description: string }>;
}

async function startMockRemoteMcp(initial: MockRemoteOptions = {}) {
  const state: Required<MockRemoteOptions> & {
    initializeCount: number;
    toolsListCount: number;
  } = {
    delayMs: initial.delayMs ?? 0,
    mode: initial.mode ?? 'ok',
    tools: initial.tools ?? [
      { name: 'list_commits', description: 'List commits from repo' },
      { name: 'get_issue', description: 'Get issue details' },
    ],
    initializeCount: 0,
    toolsListCount: 0,
  };

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

    if (state.delayMs > 0) {
      await new Promise((r) => setTimeout(r, state.delayMs));
    }

    if (body.method === 'tools/list') {
      state.toolsListCount += 1;
      if (state.mode === '429') {
        res.statusCode = 429;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: 'HTTP 429 Too Many Requests' }));
        return;
      }
      if (state.mode === 'hangup') {
        req.socket.destroy(new Error('socket hang up'));
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: state.tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          })),
        },
      }));
      return;
    }

    if (body.method === 'initialize') {
      state.initializeCount += 1;
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-remote', version: '1.0.0' },
        },
      }));
      return;
    }

    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    state,
  };
}

test('tools/list hits in-memory cache without invoking syncRealServer after cold start', async () => {
  const { dataFile } = makeTempPaths();
  const remote = await startMockRemoteMcp({ delayMs: 25 });
  const store = new GatewayStore({ dataFile });
  cleanups.push(() => store.closeMcpConnections());

  const added = store.addServer({
    name: 'remote-gh',
    protocol: 'http',
    commandOrUrl: remote.url,
    allowPrivateNetwork: true,
    defaultMode: 'pinned',
    connectOnStart: true,
  });
  expect(added.error).toBeUndefined();

  await store.refreshMcpTools(undefined, { force: true });
  expect(remote.state.toolsListCount).toBe(1);

  const handler = createMcpHandler(store);
  const start = performance.now();
  for (let i = 0; i < 20; i++) {
    const res = await handler({ jsonrpc: '2.0', id: i, method: 'tools/list' }, { hostName: 'Codex CLI' });
    expect(res.error).toBeUndefined();
    expect(res.result.tools.some((t: any) => t.name === 'remote_gh__list_commits')).toBe(true);
  }
  const elapsedMs = performance.now() - start;

  expect(remote.state.toolsListCount).toBe(1);
  expect(elapsedMs < 100).toBe(true);
});

test('concurrent cold-start tools/list and refreshMcpTools share a singleflight upstream request', async () => {
  const { dataFile } = makeTempPaths();
  const remote = await startMockRemoteMcp({ delayMs: 40 });
  const store = new GatewayStore({ dataFile });
  cleanups.push(() => store.closeMcpConnections());

  store.addServer({
    name: 'remote-sf',
    protocol: 'http',
    commandOrUrl: remote.url,
    allowPrivateNetwork: true,
    defaultMode: 'pinned',
    connectOnStart: true,
  });

  const handler = createMcpHandler(store);
  const results = await Promise.all([
    handler({ jsonrpc: '2.0', id: 'c1', method: 'tools/list' }, { hostName: 'Antigravity' }),
    handler({ jsonrpc: '2.0', id: 'c2', method: 'tools/list' }, { hostName: 'Codex CLI' }),
    handler({ jsonrpc: '2.0', id: 'c3', method: 'tools/list' }, { hostName: 'Claude Code' }),
    store.refreshMcpTools('remote-sf', { force: true }),
  ]);

  expect(remote.state.toolsListCount).toBe(1);
  for (const res of results.slice(0, 3) as Array<{ result: { tools: any[] } }>) {
    expect(res.result.tools.some((t) => t.name === 'remote_sf__list_commits')).toBe(true);
  }
});

test('TTL skips non-force refresh while force and explicit ping bypass TTL', async () => {
  const { dataFile } = makeTempPaths();
  process.env.TOOLBOX_TOOLS_CACHE_TTL_MS = '60000';
  const remote = await startMockRemoteMcp();
  const store = new GatewayStore({ dataFile });
  cleanups.push(() => store.closeMcpConnections());

  store.addServer({
    name: 'remote-ttl',
    protocol: 'http',
    commandOrUrl: remote.url,
    allowPrivateNetwork: true,
    defaultMode: 'pinned',
    connectOnStart: true,
  });

  await store.refreshMcpTools(undefined, { force: true });
  expect(remote.state.toolsListCount).toBe(1);

  // Non-force refresh within TTL hits cache
  await store.refreshMcpTools();
  const nonForceSync = await store.syncRealServer('remote-ttl', { force: false });
  expect(nonForceSync.cached).toBe(true);
  expect(nonForceSync.skippedReason).toBe('ttl');
  expect(remote.state.toolsListCount).toBe(1);

  // Explicit force/ping bypasses TTL and picks up newly added remote tool
  remote.state.tools.push({ name: 'create_issue', description: 'Create a new issue' });
  const forcedPing = await store.syncRealServer('remote-ttl', { force: true });
  expect(forcedPing.ok).toBe(true);
  expect(remote.state.toolsListCount).toBe(2);
  expect(store.getMcpTools('Codex CLI').some((t) => t.name === 'remote_ttl__create_issue')).toBe(true);
});

test('preserves cached tools and enters cooldown on HTTP 429 and socket hang up', async () => {
  const { dataFile } = makeTempPaths();
  process.env.TOOLBOX_TOOLS_CACHE_TTL_MS = '0';
  process.env.TOOLBOX_TOOLS_REFRESH_COOLDOWN_MS = '5000';
  const remote = await startMockRemoteMcp();
  const store = new GatewayStore({ dataFile });
  cleanups.push(() => store.closeMcpConnections());

  store.addServer({
    name: 'remote-flaky',
    protocol: 'http',
    commandOrUrl: remote.url,
    allowPrivateNetwork: true,
    defaultMode: 'pinned',
    connectOnStart: true,
  });

  // Initial successful discovery
  await store.refreshMcpTools(undefined, { force: true });
  expect(remote.state.toolsListCount).toBe(1);
  expect(store.getMcpTools('Codex CLI').some((t) => t.name === 'remote_flaky__list_commits')).toBe(true);

  // Simulate HTTP 429 on explicit refresh
  remote.state.mode = '429';
  const fail429 = await store.syncRealServer('remote-flaky', { force: true });
  expect(fail429.ok).toBe(false);
  expect(remote.state.toolsListCount).toBe(2);
  // Cached tools are preserved and server enters degraded + cooldown
  expect(store.getMcpTools('Codex CLI').some((t) => t.name === 'remote_flaky__list_commits')).toBe(true);
  const metaAfter429 = store.getToolsCacheMeta('remote-flaky');
  expect(metaAfter429?.consecutiveFailures).toBe(1);
  expect((metaAfter429?.cooldownUntil ?? 0) > Date.now()).toBe(true);
  expect(store.getSnapshot().servers.find((s) => s.id === 'remote-flaky')?.state).toBe('degraded');

  // Non-force refresh during cooldown must NOT hit upstream
  await store.refreshMcpTools('remote-flaky');
  expect(remote.state.toolsListCount).toBe(2);

  // Simulate socket hang up on forced ping
  remote.state.mode = 'hangup';
  const failHangup = await store.syncRealServer('remote-flaky', { force: true });
  expect(failHangup.ok).toBe(false);
  expect(remote.state.toolsListCount).toBe(3);
  expect(store.getMcpTools('Codex CLI').some((t) => t.name === 'remote_flaky__list_commits')).toBe(true);
  expect(store.getToolsCacheMeta('remote-flaky')?.consecutiveFailures).toBe(2);

  // Recovery via explicit ping restores ok state and resets consecutiveFailures
  remote.state.mode = 'ok';
  const recovered = await store.syncRealServer('remote-flaky', { force: true });
  expect(recovered.ok).toBe(true);
  expect(store.getToolsCacheMeta('remote-flaky')?.consecutiveFailures).toBe(0);
  expect(store.getSnapshot().servers.find((s) => s.id === 'remote-flaky')?.state).toBe('ok');
});

test('stdio notifications/tools/list_changed triggers forced refresh even within TTL', async () => {
  const { dir, dataFile } = makeTempPaths();
  process.env.TOOLBOX_TOOLS_CACHE_TTL_MS = '60000';
  const countFile = path.join(dir, 'stdio-count.txt');
  const scriptFile = path.join(dir, 'stdio-list-changed.mjs');
  fs.writeFileSync(scriptFile, `
import fs from 'node:fs';
import readline from 'node:readline';
const countFile = process.argv[2];
let listCount = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'stdio-lc', version: '1.0.0' } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    listCount += 1;
    fs.writeFileSync(countFile, String(listCount));
    const tools = listCount === 1
      ? [{ name: 'first_tool', description: 'First', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }]
      : [{ name: 'first_tool', description: 'First', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }, { name: 'second_tool', description: 'Second', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }];
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }) + '\\n');
    if (listCount === 1) {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\\n');
      }, 60);
    }
    return;
  }
  if (typeof msg.id === 'number' || typeof msg.id === 'string') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  }
});
`);

  const store = new GatewayStore({ dataFile });
  cleanups.push(() => store.closeMcpConnections());
  const added = store.addServer({
    name: 'stdio-lc',
    protocol: 'stdio',
    commandOrUrl: 'node',
    args: [scriptFile, countFile],
    trustedCommand: true,
    allowCustomCommand: true,
    approvedByUser: true,
    defaultMode: 'pinned',
    connectOnStart: true,
  });
  expect(added.error).toBeUndefined();

  await store.refreshMcpTools('stdio-lc', { force: true });
  expect(store.getMcpTools('Antigravity').some((t) => t.name === 'stdio_lc__first_tool')).toBe(true);

  for (let i = 0; i < 40; i++) {
    if (store.getMcpTools('Antigravity').some((t) => t.name === 'stdio_lc__second_tool')) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  expect(store.getMcpTools('Antigravity').some((t) => t.name === 'stdio_lc__second_tool')).toBe(true);
  expect(Number(fs.readFileSync(countFile, 'utf8'))).toBe(2);
});
