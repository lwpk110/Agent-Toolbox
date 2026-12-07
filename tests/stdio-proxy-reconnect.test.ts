import { afterEach, expect, test } from 'bun:test';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const WORKSPACE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROXY_BIN = path.join(WORKSPACE_ROOT, 'bin', 'stdio-proxy.mjs');

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // best-effort cleanup
    }
  }
});

interface MockGatewayOptions {
  token: string;
  onMessage?: (body: any, req: http.IncomingMessage, res: http.ServerResponse, state: MockGatewayState) => boolean | Promise<boolean>;
}

interface MockGatewayState {
  port: number;
  url: string;
  token: string;
  sessions: Set<string>;
  sseStreams: Set<http.ServerResponse>;
  methodsSeen: string[];
  close: () => Promise<void>;
  broadcast: (msg: unknown) => void;
}

async function startMockGateway(options: MockGatewayOptions): Promise<MockGatewayState> {
  let sessionSeq = 0;
  const state: MockGatewayState = {
    port: 0,
    url: '',
    token: options.token,
    sessions: new Set<string>(),
    sseStreams: new Set<http.ServerResponse>(),
    methodsSeen: [],
    close: async () => {},
    broadcast: (msg: unknown) => {
      const line = `event: message\ndata: ${JSON.stringify(msg)}\n\n`;
      for (const stream of state.sseStreams) {
        if (!stream.writableEnded) stream.write(line);
      }
    },
  };

  const server = http.createServer(async (req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', mode: 'agent-toolbox-gateway' }));
      return;
    }

    const authHeader = req.headers.authorization;
    if (authHeader !== `Bearer ${state.token}`) {
      res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
      res.end(JSON.stringify({ error: 'MCP authentication required' }));
      return;
    }

    if (req.method === 'DELETE' && req.url === '/api/mcp') {
      const sid = String(req.headers['mcp-session-id'] || '');
      state.sessions.delete(sid);
      res.writeHead(204).end();
      return;
    }

    if (req.method === 'GET' && req.url === '/api/mcp/sse') {
      const sid = String(req.headers['mcp-session-id'] || '');
      if (!sid || !state.sessions.has(sid)) {
        res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Session not found' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('event: endpoint\ndata: /api/mcp/messages\n\n');
      state.sseStreams.add(res);
      res.on('close', () => state.sseStreams.delete(res));
      return;
    }

    if (req.method === 'POST' && req.url === '/api/mcp/messages') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const method = body?.method;
      if (method) state.methodsSeen.push(method);

      if (options.onMessage && (await options.onMessage(body, req, res, state))) {
        return;
      }

      const sidHeader = req.headers['mcp-session-id'];
      const sid = typeof sidHeader === 'string' ? sidHeader : undefined;

      if (method === 'initialize') {
        const newSid = `mock-session-${++sessionSeq}-${state.port}`;
        state.sessions.add(newSid);
        res.writeHead(200, {
          'content-type': 'application/json',
          'Mcp-Session-Id': newSid,
        });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: body.params?.protocolVersion || '2025-06-18',
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: `mock-gw-${state.port}`, version: '1.0.0' },
          },
        }));
        return;
      }

      if (!sid || !state.sessions.has(sid)) {
        res.writeHead(sid ? 404 : 400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body?.id ?? null,
          error: { code: -32000, message: sid ? 'Session not found' : 'Missing session ID' },
        }));
        return;
      }

      if (!('id' in body)) {
        res.writeHead(202).end();
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json', 'Mcp-Session-Id': sid });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { port: state.port, sessionId: sid, method },
      }));
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as import('node:net').AddressInfo;
  state.port = address.port;
  state.url = `http://127.0.0.1:${state.port}`;
  state.close = async () => {
    for (const s of state.sseStreams) s.end();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(state.close);
  return state;
}

function createTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbox-proxy-test-'));
  const homeDir = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const dataFile = path.join(dataDir, 'toolbox-data.json');
  const tokenFile = path.join(dataDir, 'mcp-token');
  const lockFile = path.join(homeDir, 'daemon.lock');

  cleanups.push(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  return {
    root,
    homeDir,
    dataDir,
    dataFile,
    tokenFile,
    lockFile,
    writeToken(token: string) {
      fs.writeFileSync(tokenFile, token, 'utf8');
    },
    writeLock(port: number) {
      fs.writeFileSync(lockFile, JSON.stringify({
        pid: process.pid,
        port,
        startedAt: new Date().toISOString(),
        workspaceRoot: WORKSPACE_ROOT,
      }), 'utf8');
    },
  };
}

function spawnProxy(args: string[], envOverrides: Record<string, string | undefined>) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== 'TOOLBOX_MCP_TOKEN' && k !== 'TOOLBOX_GATEWAY_URL') {
      env[k] = v;
    }
  }
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }

  const child: ChildProcessWithoutNullStreams = spawn('node', [PROXY_BIN, ...args], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });

  const messages: any[] = [];
  const waiters: Array<(msg: any) => void> = [];
  const rl = createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const parsed = JSON.parse(line);
    messages.push(parsed);
    for (let i = waiters.length - 1; i >= 0; i--) {
      waiters[i](parsed);
    }
  });

  cleanups.push(async () => {
    rl.close();
    if (child.exitCode === null && !child.killed) {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          resolve();
        }, 1500);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  });

  const send = (msg: unknown) => {
    child.stdin.write(JSON.stringify(msg) + '\n');
  };

  const waitForMessage = (predicate: (msg: any) => boolean, timeoutMs = 5000): Promise<any> => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for JSON-RPC message. stderr=${stderr}`));
      }, timeoutMs);
      const onMsg = (msg: any) => {
        if (!predicate(msg)) return;
        clearTimeout(timer);
        const idx = waiters.indexOf(onMsg);
        if (idx !== -1) waiters.splice(idx, 1);
        resolve(msg);
      };
      waiters.push(onMsg);
    });
  };

  const request = async (body: { id: string | number; [key: string]: unknown }, timeoutMs = 5000) => {
    send(body);
    return waitForMessage((msg) => msg.id === body.id, timeoutMs);
  };

  const closeStdin = async () => {
    const exitPromise = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.stdin.end();
    return exitPromise;
  };

  return { child, messages, send, request, waitForMessage, closeStdin, getStderr: () => stderr };
}

test('recovers transparently when gateway restarts and changes port in daemon.lock', async () => {
  const env = createTempEnv();
  const token = 'test-token-restart-1';
  env.writeToken(token);

  const gw1 = await startMockGateway({ token });
  env.writeLock(gw1.port);

  const proxy = spawnProxy(['--host', 'codex', '--port', String(gw1.port)], {
    TOOLBOX_HOME: env.homeDir,
    TOOLBOX_DATA_FILE: env.dataFile,
  });

  const initReply = await proxy.request({
    jsonrpc: '2.0',
    id: 'init-1',
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: { roots: {} }, clientInfo: { name: 'TestHost' } },
  });
  expect(initReply.result.serverInfo.name).toBe(`mock-gw-${gw1.port}`);
  proxy.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  const list1 = await proxy.request({ jsonrpc: '2.0', id: 'list-1', method: 'tools/list' });
  expect(list1.result.port).toBe(gw1.port);

  // Restart gateway on a brand-new ephemeral port and update daemon.lock
  const gw2 = await startMockGateway({ token });
  env.writeLock(gw2.port);
  await gw1.close();

  // Next call should transparently re-resolve daemon.lock, re-initialize, and succeed without extra stdout lines
  const call2 = await proxy.request({ jsonrpc: '2.0', id: 'call-2', method: 'tools/call', params: { name: 'demo' } });
  expect(call2.result.port).toBe(gw2.port);
  expect(call2.result.sessionId).toContain(`-${gw2.port}`);

  // Verify gw2 received initialize + notifications/initialized + tools/call, and stdout was not polluted
  expect(gw2.methodsSeen).toContain('initialize');
  expect(gw2.methodsSeen).toContain('notifications/initialized');
  expect(gw2.methodsSeen).toContain('tools/call');
  expect(proxy.messages.filter((m) => m.id === 'init-1').length).toBe(1);
  expect(proxy.messages.filter((m) => String(m.id || '').startsWith('__bridge_reinit_')).length).toBe(0);

  // Verify SSE stream on gw2 is active after reconnect
  const cursor = proxy.messages.length;
  gw2.broadcast({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  const notif = await proxy.waitForMessage((m) => proxy.messages.indexOf(m) >= cursor && m.method === 'notifications/tools/list_changed');
  expect(notif.method).toBe('notifications/tools/list_changed');

  expect(await proxy.closeStdin()).toBe(0);
}, 15_000);

test('hot-reloads rotated mcp-token on 401 Unauthorized and retries cleanly', async () => {
  const env = createTempEnv();
  env.writeToken('token-v1');

  const gw = await startMockGateway({ token: 'token-v1' });
  env.writeLock(gw.port);

  const proxy = spawnProxy(['--host', 'codex', '--url', gw.url], {
    TOOLBOX_HOME: env.homeDir,
    TOOLBOX_DATA_FILE: env.dataFile,
  });

  const initReply = await proxy.request({
    jsonrpc: '2.0',
    id: 'init-auth',
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', clientInfo: { name: 'AuthHost' } },
  });
  expect(initReply.result.serverInfo.name).toBe(`mock-gw-${gw.port}`);
  proxy.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  const list1 = await proxy.request({ jsonrpc: '2.0', id: 'list-v1', method: 'tools/list' });
  expect(list1.result.port).toBe(gw.port);

  // Rotate token on both gateway and disk
  gw.token = 'token-v2';
  env.writeToken('token-v2');

  const callAfterRotate = await proxy.request({
    jsonrpc: '2.0',
    id: 'call-v2',
    method: 'tools/call',
    params: { name: 'after_rotate' },
  });
  expect(callAfterRotate.error).toBeUndefined();
  expect(callAfterRotate.result.port).toBe(gw.port);
  expect(proxy.messages.filter((m) => m.id === 'call-v2').length).toBe(1);

  expect(await proxy.closeStdin()).toBe(0);
}, 15_000);

test('recovers from connection drop and request timeout, and fails boundedly when gateway stays down', async () => {
  const env = createTempEnv();
  const token = 'token-drop-test';
  env.writeToken(token);

  let dropNextToolCall = true;
  let hangNextProgressCall = true;

  const gw = await startMockGateway({
    token,
    onMessage: async (body, req, res) => {
      if (body?.method === 'tools/call' && body?.params?.name === 'drop_once' && dropNextToolCall) {
        dropNextToolCall = false;
        req.socket.destroy();
        return true;
      }
      if (body?.method === 'tools/call' && body?.params?.name === 'hang_once' && hangNextProgressCall) {
        hangNextProgressCall = false;
        // Hang longer than TOOLBOX_DOWNSTREAM_TIMEOUT_MS (250ms) without responding
        await new Promise((resolve) => setTimeout(resolve, 600));
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { late: true } }));
        }
        return true;
      }
      return false;
    },
  });

  const proxy = spawnProxy(['--host', 'codex', '--url', gw.url], {
    TOOLBOX_HOME: env.homeDir,
    TOOLBOX_DATA_FILE: env.dataFile,
    TOOLBOX_DOWNSTREAM_TIMEOUT_MS: '250',
  });

  const initReply = await proxy.request({
    jsonrpc: '2.0',
    id: 'init-drop',
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', clientInfo: { name: 'DropHost' } },
  });
  expect(initReply.result.serverInfo.name).toBe(`mock-gw-${gw.port}`);
  proxy.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  // 1. Socket drop -> reconnect + retry succeeds
  const dropReply = await proxy.request({
    jsonrpc: '2.0',
    id: 'drop-1',
    method: 'tools/call',
    params: { name: 'drop_once' },
  });
  expect(dropReply.error).toBeUndefined();
  expect(dropReply.result.port).toBe(gw.port);

  // 2. Request timeout -> reconnect + single retry succeeds
  const timeoutReply = await proxy.request({
    jsonrpc: '2.0',
    id: 'timeout-1',
    method: 'tools/call',
    params: { name: 'hang_once', _meta: { progressToken: 'p-1' } },
  });
  expect(timeoutReply.error).toBeUndefined();
  expect(timeoutReply.result.port).toBe(gw.port);

  // 3. Gateway permanently down -> bounded failure with JSON-RPC -32006
  await gw.close();
  const startedAt = Date.now();
  const downReply = await proxy.request({
    jsonrpc: '2.0',
    id: 'down-1',
    method: 'tools/list',
  });
  const elapsedMs = Date.now() - startedAt;
  expect(elapsedMs < 3000).toBe(true);
  expect(downReply.error?.code).toBe(-32006);

  expect(await proxy.closeStdin()).toBe(0);
}, 15_000);
