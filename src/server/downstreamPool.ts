import { onMcpCancellation, mcpCancellation, isCancellableMethod } from './mcpCancellation';
import type { DownstreamProgress, ProgressFactory } from './mcpProgress';
import { validatedCapabilities } from './capabilityMetadata';
import { guardedFetch } from './outboundUrlGuard';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import fs from 'node:fs';
import type {
  McpPrompt,
  McpResource,
  McpResourceTemplate,
  McpServer,
  McpToolAnnotations,
} from '../types/toolbox';
import { assertStdioServerAllowed } from './stdioCommandPolicy';

export interface DownstreamDiscoveredTool {
  remoteName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface DownstreamDiscoverResult {
  tools: DownstreamDiscoveredTool[];
  resources: McpResource[];
  resourceTemplates: McpResourceTemplate[];
  prompts: McpPrompt[];
  latencyMs: number;
  serverInfo?: { name?: string; version?: string };
}

export interface DownstreamCallResult {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  latencyMs: number;
}

interface JsonRpcResponse {
  jsonrpc: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

interface PendingRequest {
  resolve: (value: JsonRpcResponse) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
  progress?: DownstreamProgress;
}


function childrenOf(ppid: number): number[] {
  try {
    const raw = fs.readFileSync(`/proc/${ppid}/task/${ppid}/children`, 'utf8').trim();
    if (raw) return raw.split(/\s+/).map(Number).filter(Boolean);
  } catch { /* fall through to a status scan */ }
  const kids: number[] = [];
  try {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const status = fs.readFileSync(`/proc/${entry}/status`, 'utf8');
        const match = status.match(/^PPid:\s+(\d+)/m);
        if (match && Number(match[1]) === ppid) kids.push(Number(entry));
      } catch { /* process exited mid-scan */ }
    }
  } catch { /* /proc is unavailable */ }
  return kids;
}

function collectDescendantPids(root: number): number[] {
  const found = new Set<number>();
  const visit = (pid: number) => {
    if (!pid || found.has(pid)) return;
    found.add(pid);
    for (const child of childrenOf(pid)) visit(child);
  };
  visit(root);
  return [...found];
}

function signalPids(pids: number[], signal: NodeJS.Signals | number) {
  for (const pid of pids) {
    try { process.kill(pid, signal); } catch { /* already exited */ }
  }
}

function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function collectPidsByTreeToken(token: string): number[] {
  if (!token) return [];
  const needle = `TOOLBOX_STDIO_TREE=${token}`;
  const found: number[] = [];
  try {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid) continue;
      try {
        const env = fs.readFileSync(`/proc/${entry}/environ`, 'latin1');
        if (env.split('\0').includes(needle)) found.push(pid);
      } catch { /* no permission or process exited */ }
    }
  } catch { /* /proc is unavailable */ }
  return found;
}



class StdioMcpConnection {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private stderrTail: string[] = [];
  private completionSupport = false;
  private instructions?: string;
  private childPid: number | null = null;
  private closing: Promise<void> | null = null;
  private knownPids = new Set<number>();
  private treeRecorder: NodeJS.Timeout | null = null;
  private treeToken = '';

  constructor(
    private readonly serverId: string,
    private readonly command: string,
    private readonly args: string[],
    private readonly env: Record<string, string>
  ) {}

  private recordDescendants(): void {
    const pid = this.childPid;
    if (pid) {
      this.knownPids.add(pid);
      for (const child of collectDescendantPids(pid)) this.knownPids.add(child);
    }
    if (this.treeToken) {
      for (const child of collectPidsByTreeToken(this.treeToken)) this.knownPids.add(child);
    }
  }

  private stopTreeRecorder(): void {
    if (this.treeRecorder) {
      clearInterval(this.treeRecorder);
      this.treeRecorder = null;
    }
  }

  private ensureProcess(): void {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return;
    }

    const mergedEnv: Record<string, string> = { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...this.env };
    this.treeToken = `tb-${this.serverId}-${process.pid}-${Date.now()}`;
    mergedEnv.TOOLBOX_STDIO_TREE = this.treeToken;
    this.child = spawn(this.command, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: mergedEnv,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    this.childPid = this.child.pid ?? null;
    this.closing = null;
    this.knownPids = new Set();
    this.recordDescendants();
    this.stopTreeRecorder();
    this.treeRecorder = setInterval(() => this.recordDescendants(), 50);

    this.buffer = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      let newlineIdx = this.buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = this.buffer.slice(0, newlineIdx).trim();
        this.buffer = this.buffer.slice(newlineIdx + 1);
        newlineIdx = this.buffer.indexOf('\n');
        if (!line) continue;
        this.handleLine(line);
      }
    });

    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      const lines = chunk.split(/\r?\n/).filter(Boolean);
      this.stderrTail.push(...lines);
      if (this.stderrTail.length > 20) {
        this.stderrTail = this.stderrTail.slice(-20);
      }
    });

    this.child.on('error', (err) => {
      this.rejectAllPending(new Error(`Downstream "${this.serverId}" spawn error: ${err.message}`));
      this.initialized = false;
      this.initPromise = null;
    });

    this.child.on('exit', (code, signal) => {
      const stderrNote = this.stderrTail.length ? ` (${this.stderrTail.slice(-3).join(' | ')})` : '';
      this.rejectAllPending(
        new Error(
          `Downstream "${this.serverId}" exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})${stderrNote}`
        )
      );
      this.initialized = false;
      this.initPromise = null;
      this.child = null;
      this.recordDescendants();
      this.stopTreeRecorder();
      // A detached or bun-spawned grandchild may have left the child's process group.
      if (!this.closing && process.platform !== 'win32') {
        const pid = this.childPid;
        if (pid) {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* group already gone */ }
        }
        signalPids([...this.knownPids], 'SIGKILL');
      }
    });
  }

  private handleLine(line: string): void {
    let parsed: JsonRpcResponse;
    try {
      parsed = JSON.parse(line) as JsonRpcResponse;
    } catch {
      return;
    }
    if (parsed && typeof parsed === 'object' && !('id' in parsed)) {
      for (const pending of this.pending.values()) relayProgress(parsed, pending.progress);
      return;
    }
    if (typeof parsed?.id === 'number') {
      const pending = this.pending.get(parsed.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(parsed.id);
        pending.resolve(parsed);
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  public request(method: string, params?: Record<string, unknown>, timeoutMs = 15000, progress?: DownstreamProgress): Promise<JsonRpcResponse> {
    if (isCancellableMethod(method)) mcpCancellation.getStore()?.throwIfAborted();
    this.ensureProcess();
    if (!this.child || !this.child.stdin.writable) {
      return Promise.reject(new Error(`Downstream "${this.serverId}" stdin is not writable.`));
    }

    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    let unbind = () => {};
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Downstream "${this.serverId}" timed out after ${timeoutMs}ms on ${method}.`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer, progress });
      unbind = onMcpCancellation(method, reason => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        this.notify('notifications/cancelled', { requestId: id, ...(reason === undefined ? {} : { reason }) });
        reject(new Error('MCP request cancelled'));
      });
      this.child!.stdin.write(`${payload}\n`, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    }).finally(() => unbind());
  }

  public notify(method: string, params?: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin.writable) return;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    });
    this.child.stdin.write(`${payload}\n`);
  }

  public async ensureInitialized(): Promise<{ serverInfo?: { name?: string; version?: string } }> {
    if (this.initialized && this.child && this.child.exitCode === null) {
      return {};
    }
    if (this.initPromise) {
      await this.initPromise;
      return {};
    }

    let capturedServerInfo: { name?: string; version?: string } | undefined;
    this.initPromise = (async () => {
      const res = await this.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'agent-toolbox-gateway', version: '0.1.0' },
      });
      if (res.error) {
        throw new Error(`Initialize failed: ${res.error.message}`);
      }
      if (res.result?.serverInfo && typeof res.result.serverInfo === 'object') {
        capturedServerInfo = res.result.serverInfo as { name?: string; version?: string };
      }
      this.completionSupport = Boolean(res.result?.capabilities && (res.result.capabilities as Record<string, unknown>).completions);
      this.instructions = typeof res.result?.instructions === 'string' && res.result.instructions.length > 0 ? res.result.instructions : undefined;
      this.notify('notifications/initialized', {});
      this.initialized = true;
    })();

    try {
      await this.initPromise;
      return { serverInfo: capturedServerInfo };
    } finally {
      this.initPromise = null;
    }
  }

  public getInstructions() { return this.initialized ? this.instructions : undefined; }

  public supportsCompletions() { return this.completionSupport; }

  public close(): void {
    void this.closeTree();
  }

  public closeTree(): Promise<void> {
    if (this.closing) return this.closing;
    this.rejectAllPending(new Error(`Downstream "${this.serverId}" connection closed.`));
    this.initialized = false;
    this.initPromise = null;
    const child = this.child;
    const pid = child?.pid ?? this.childPid;
    this.recordDescendants();
    this.stopTreeRecorder();
    this.child = null;
    this.closing = new Promise((resolve) => {
      let settled = false;
      const finish = () => { if (!settled) { settled = true; resolve(); } };
      if (!pid) { finish(); return; }
      const tree = [...new Set([...this.knownPids, ...collectDescendantPids(pid)])];
      if (process.platform !== 'win32') {
        try { process.kill(-pid, 'SIGTERM'); } catch { /* group may not exist */ }
        signalPids(tree, 'SIGTERM');
        try { child?.kill('SIGTERM'); } catch { /* already exiting */ }
        const timer = setTimeout(() => {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* the process tree already exited */ }
          signalPids(tree, 'SIGKILL');
          try { child?.kill('SIGKILL'); } catch { /* already exiting */ }
          const deadline = Date.now() + 500;
          const wait = () => {
            const leftover = new Set([...tree, ...this.knownPids, ...collectDescendantPids(pid)]);
            if ([...leftover].every(p => !isPidAlive(p)) || Date.now() >= deadline) finish();
            else setTimeout(wait, 25);
          };
          wait();
        }, 300);
        // Do not finish early when the leader exits: bun-spawned grandchildren may
        // have been reparented or moved into another process group.
      } else {
        if (child && child.exitCode === null) {
          child.once('exit', finish);
          try { child.kill(); } catch { finish(); }
        } else finish();
      }
    });
    return this.closing;
  }
}

function relayProgress(message: any, progress?: DownstreamProgress): void {
  if (!progress || !message || typeof message !== 'object' || 'id' in message
    || message.method !== 'notifications/progress' || message.params?.progressToken !== progress.token) return;
  try { progress.onNotification(message); } catch { /* Progress must not fail the call. */ }
}

async function parseHttpMcpResponse(res: Response, requestId: number, progress?: DownstreamProgress): Promise<JsonRpcResponse> {
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (res.headers.get('content-type')?.includes('text/event-stream') && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let data: string[] = [];
    const event = (): JsonRpcResponse | undefined => {
      if (!data.length) return;
      const raw = data.join('\n');
      data = [];
      let parsed: any;
      try { parsed = JSON.parse(raw); } catch { return; }
      if (!parsed || typeof parsed !== 'object') return;
      if ('id' in parsed) {
        if (parsed.id === requestId && ('result' in parsed || 'error' in parsed)) return parsed;
        return;
      }
      relayProgress(parsed, progress);
    };
    try {
      while (true) {
        const { value, done } = await reader.read();
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, '');
          buffer = buffer.slice(newline + 1);
          if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
          else if (line === '') { const result = event(); if (result) return result; }
        }
        if (done) {
          if (buffer.startsWith('data:')) data.push(buffer.slice(5).trimStart());
          const result = event();
          if (result) return result;
          break;
        }
      }
      throw new Error('SSE response did not contain a JSON-RPC payload.');
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  const text = await res.text();
  if (!text.trim()) return { jsonrpc: '2.0', result: {} };
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || parsed.id !== requestId || !('result' in parsed || 'error' in parsed)) {
    throw new Error('HTTP response did not contain the matching JSON-RPC response.');
  }
  return parsed as JsonRpcResponse;
}

class HttpMcpSession {
  private sessionId: string | null = null;
  private nextId = 1;
  private initialized = false;
  private completionSupport = false;
  private instructions?: string;

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly allowPrivateNetwork = false
  ) {}

  public async request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 15000,
    progress?: DownstreamProgress
  ): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    if (isCancellableMethod(method)) mcpCancellation.getStore()?.throwIfAborted();
    const controller = new AbortController();
    const unbind = onMcpCancellation(method, () => controller.abort());
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const reqHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...this.headers,
      };
      if (this.sessionId) {
        reqHeaders['Mcp-Session-Id'] = this.sessionId;
      }

      const res = await guardedFetch(this.url, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        }),
        signal: controller.signal,
      }, { allowPrivateNetwork: this.allowPrivateNetwork }, Boolean(progress));

      const returnedSid = res.headers.get('mcp-session-id');
      if (returnedSid) {
        this.sessionId = returnedSid;
      }
      return await parseHttpMcpResponse(res, id, progress);
    } finally {
      unbind();
      clearTimeout(timer);
    }
  }

  public async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    const reqHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...this.headers,
    };
    if (this.sessionId) {
      reqHeaders['Mcp-Session-Id'] = this.sessionId;
    }
    await guardedFetch(this.url, {
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        method,
        ...(params !== undefined ? { params } : {}),
      }),
    }, { allowPrivateNetwork: this.allowPrivateNetwork }).catch(() => {});
  }

  public async ensureInitialized(): Promise<{ serverInfo?: { name?: string; version?: string } }> {
    if (this.initialized) return {};
    const res = await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'agent-toolbox-gateway', version: '0.1.0' },
    });
    if (res.error) {
      throw new Error(`HTTP MCP initialize failed: ${res.error.message}`);
    }
    this.completionSupport = Boolean(res.result?.capabilities && (res.result.capabilities as Record<string, unknown>).completions);
    this.instructions = typeof res.result?.instructions === 'string' && res.result.instructions.length > 0 ? res.result.instructions : undefined;
    await this.notify('notifications/initialized', {});
    this.initialized = true;
    const serverInfo =
      res.result?.serverInfo && typeof res.result.serverInfo === 'object'
        ? (res.result.serverInfo as { name?: string; version?: string })
        : undefined;
    return { serverInfo };
  }

  public getInstructions() { return this.initialized ? this.instructions : undefined; }

  public supportsCompletions() { return this.completionSupport; }
}

export class DownstreamPool {
  private stdioConnections = new Map<string, { key: string; conn: StdioMcpConnection }>();
  private httpSessions = new Map<string, { key: string; conn: HttpMcpSession }>();

  public getInstructions(server: McpServer): string | undefined {
    return (server.protocol === 'stdio' ? this.stdioConnections.get(server.id) : this.httpSessions.get(server.id))?.conn.getInstructions();
  }

  private getStdioConnection(
    server: McpServer,
    resolvedEnv: Record<string, string>
  ): StdioMcpConnection {
    assertStdioServerAllowed({ ...server, args: server.args || [] });
    const signature = JSON.stringify({
      cmd: server.commandOrUrl,
      args: server.args || [],
      env: resolvedEnv,
    });
    const existing = this.stdioConnections.get(server.id);
    if (existing && existing.key === signature) {
      return existing.conn;
    }
    if (existing) {
      existing.conn.close();
    }
    const conn = new StdioMcpConnection(server.id, server.commandOrUrl, server.args || [], resolvedEnv);
    this.stdioConnections.set(server.id, { key: signature, conn });
    return conn;
  }

  private getHttpSession(server: McpServer, resolvedHeaders: Record<string, string>): HttpMcpSession {
    const signature = JSON.stringify({ url: server.commandOrUrl, headers: resolvedHeaders, allowPrivateNetwork: server.allowPrivateNetwork });
    const existing = this.httpSessions.get(server.id);
    if (existing && existing.key === signature) {
      return existing.conn;
    }
    const conn = new HttpMcpSession(server.commandOrUrl, resolvedHeaders, server.allowPrivateNetwork === true);
    this.httpSessions.set(server.id, { key: signature, conn });
    return conn;
  }

  public async connectAndDiscover(
    server: McpServer,
    resolvedEnv: Record<string, string>,
    resolvedHeaders: Record<string, string>
  ): Promise<DownstreamDiscoverResult> {
    const start = Date.now();
    if (server.protocol === 'stdio') {
      const conn = this.getStdioConnection(server, resolvedEnv);
      const { serverInfo } = await conn.ensureInitialized();
      const toolsRes = await conn.request('tools/list', {});
      if (toolsRes.error) {
        throw new Error(toolsRes.error.message);
      }
      const resourcesRes = await conn.request('resources/list', {}).catch(() => ({ jsonrpc: '2.0', result: {} }));
      const resourceTemplatesRes = await conn.request('resources/templates/list', {}).catch(() => ({ jsonrpc: '2.0', result: {} }));
      const promptsRes = await conn.request('prompts/list', {}).catch(() => ({ jsonrpc: '2.0', result: {} }));
      return {
        tools: mapDiscoveredTools(toolsRes.result, server.id),
        resources: mapDiscoveredResources(resourcesRes.result, server.id),
        resourceTemplates: mapDiscoveredResourceTemplates(resourceTemplatesRes.result, server.id),
        prompts: mapDiscoveredPrompts(promptsRes.result, server.id),
        latencyMs: Math.max(1, Date.now() - start),
        serverInfo,
      };
    }

    const session = this.getHttpSession(server, resolvedHeaders);
    const { serverInfo } = await session.ensureInitialized();
    const toolsRes = await session.request('tools/list', {});
    if (toolsRes.error) {
      throw new Error(toolsRes.error.message);
    }
    const resourcesRes = await session.request('resources/list', {}).catch(() => ({ jsonrpc: '2.0', result: {} }));
    const resourceTemplatesRes = await session.request('resources/templates/list', {}).catch(() => ({ jsonrpc: '2.0', result: {} }));
    const promptsRes = await session.request('prompts/list', {}).catch(() => ({ jsonrpc: '2.0', result: {} }));
    return {
      tools: mapDiscoveredTools(toolsRes.result, server.id),
      resources: mapDiscoveredResources(resourcesRes.result, server.id),
      resourceTemplates: mapDiscoveredResourceTemplates(resourceTemplatesRes.result, server.id),
      prompts: mapDiscoveredPrompts(promptsRes.result, server.id),
      latencyMs: Math.max(1, Date.now() - start),
      serverInfo,
    };
  }

  public async ping(
    server: McpServer,
    resolvedEnv: Record<string, string>,
    resolvedHeaders: Record<string, string>
  ): Promise<number> {
    const start = Date.now();
    if (server.protocol === 'stdio') {
      const conn = this.getStdioConnection(server, resolvedEnv);
      await conn.ensureInitialized();
      const res = await conn.request('ping', {}, 8000);
      if (res.error && res.error.code !== -32601) {
        throw new Error(res.error.message);
      }
      return Math.max(1, Date.now() - start);
    }
    const session = this.getHttpSession(server, resolvedHeaders);
    await session.ensureInitialized();
    const res = await session.request('ping', {}, 8000);
    if (res.error && res.error.code !== -32601) {
      throw new Error(res.error.message);
    }
    return Math.max(1, Date.now() - start);
  }

  public async callTool(
    server: McpServer,
    remoteToolName: string,
    args: Record<string, unknown>,
    resolvedEnv: Record<string, string>,
    resolvedHeaders: Record<string, string>,
    startProgress?: DownstreamProgress | ProgressFactory
  ): Promise<DownstreamCallResult> {
    const start = Date.now();
    let res: JsonRpcResponse;
    const timeoutMs = Number(process.env.TOOLBOX_DOWNSTREAM_TIMEOUT_MS) || 30000;
    if (server.protocol === 'stdio') {
      const conn = this.getStdioConnection(server, resolvedEnv);
      await conn.ensureInitialized();
      const progress = typeof startProgress === 'function' ? startProgress() : startProgress;
      const params = { name: remoteToolName, arguments: args, ...(progress ? { _meta: { progressToken: progress.token } } : {}) };
      res = await conn.request('tools/call', params, timeoutMs, progress);
    } else {
      const session = this.getHttpSession(server, resolvedHeaders);
      await session.ensureInitialized();
      const progress = typeof startProgress === 'function' ? startProgress() : startProgress;
      const params = { name: remoteToolName, arguments: args, ...(progress ? { _meta: { progressToken: progress.token } } : {}) };
      res = await session.request('tools/call', params, timeoutMs, progress);
    }

    const latencyMs = Math.max(1, Date.now() - start);
    if (res.error) {
      throw new Error(res.error.message);
    }

    const resultObj = res.result || {};
    const content = Array.isArray(resultObj.content)
      ? (resultObj.content as Array<{ type: string; text?: string; [key: string]: unknown }>)
      : [{ type: 'text', text: JSON.stringify(resultObj, null, 2) }];

    return {
      content,
      isError: Boolean(resultObj.isError),
      structuredContent:
        resultObj.structuredContent && typeof resultObj.structuredContent === 'object'
          ? (resultObj.structuredContent as Record<string, unknown>)
          : undefined,
      latencyMs,
    };
  }

  public async readResource(
    server: McpServer,
    uri: string,
    resolvedEnv: Record<string, string>,
    resolvedHeaders: Record<string, string>
  ): Promise<JsonRpcResponse> {
    if (server.protocol === 'stdio') {
      const conn = this.getStdioConnection(server, resolvedEnv);
      await conn.ensureInitialized();
      return conn.request('resources/read', { uri }, 30000);
    }
    const session = this.getHttpSession(server, resolvedHeaders);
    await session.ensureInitialized();
    return session.request('resources/read', { uri }, 30000);
  }

  public async getPrompt(
    server: McpServer,
    name: string,
    args: Record<string, unknown> | undefined,
    resolvedEnv: Record<string, string>,
    resolvedHeaders: Record<string, string>
  ): Promise<JsonRpcResponse> {
    const params = { name, ...(args === undefined ? {} : { arguments: args }) };
    if (server.protocol === 'stdio') {
      const conn = this.getStdioConnection(server, resolvedEnv);
      await conn.ensureInitialized();
      return conn.request('prompts/get', params, 30000);
    }
    const session = this.getHttpSession(server, resolvedHeaders);
    await session.ensureInitialized();
    return session.request('prompts/get', params, 30000);
  }

  public async complete(
    server: McpServer,
    params: Record<string, unknown>,
    resolvedEnv: Record<string, string>,
    resolvedHeaders: Record<string, string>
  ): Promise<JsonRpcResponse> {
    if (server.protocol === 'stdio') {
      const conn = this.getStdioConnection(server, resolvedEnv);
      await conn.ensureInitialized();
      if (!conn.supportsCompletions()) throw new Error('Completion is not available');
      return conn.request('completion/complete', params, 30000);
    }
    const session = this.getHttpSession(server, resolvedHeaders);
    await session.ensureInitialized();
    if (!session.supportsCompletions()) throw new Error('Completion is not available');
    return session.request('completion/complete', params, 30000);
  }

  public disconnect(serverId: string): void {
    const stdio = this.stdioConnections.get(serverId);
    if (stdio) {
      stdio.conn.close();
      this.stdioConnections.delete(serverId);
    }
    this.httpSessions.delete(serverId);
  }

  public disconnectAll(): Promise<void> {
    const pending = [...this.stdioConnections.values()].map(entry => entry.conn.closeTree());
    this.stdioConnections.clear();
    this.httpSessions.clear();
    return Promise.all(pending).then(() => undefined);
  }
}

function mapDiscoveredTools(result: Record<string, unknown> | undefined, serviceId: string): DownstreamDiscoveredTool[] {
  const rawTools = Array.isArray(result?.tools) ? result.tools : [];
  const out: DownstreamDiscoveredTool[] = [];
  for (const item of validatedCapabilities(serviceId, 'tool', rawTools)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (!name) continue;
    out.push({
      remoteName: name,
      description: typeof obj.description === 'string' ? obj.description : `Downstream tool ${name}`,
      inputSchema:
        obj.inputSchema && typeof obj.inputSchema === 'object'
          ? (obj.inputSchema as Record<string, unknown>)
          : { type: 'object', properties: {} },
      annotations:
        obj.annotations && typeof obj.annotations === 'object'
          ? (obj.annotations as McpToolAnnotations)
          : undefined,
    });
  }
  return out;
}

export function mapDiscoveredResources(result: Record<string, unknown> | undefined, serviceId: string): McpResource[] {
  const raw = Array.isArray(result?.resources) ? result.resources : [];
  const out: McpResource[] = [];
  for (const item of validatedCapabilities(serviceId, 'resource', raw)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.uri !== 'string' || !obj.uri) continue;
    out.push({
      uri: obj.uri,
      name: typeof obj.name === 'string' && obj.name.trim() ? obj.name : obj.uri,
      mimeType: typeof obj.mimeType === 'string' ? obj.mimeType : 'text/plain',
      description: typeof obj.description === 'string' ? obj.description : '',
    });
  }
  return out;
}

export function mapDiscoveredResourceTemplates(result: Record<string, unknown> | undefined, serviceId: string): McpResourceTemplate[] {
  const raw = Array.isArray(result?.resourceTemplates) ? result.resourceTemplates : [];
  const out: McpResourceTemplate[] = [];
  for (const item of validatedCapabilities(serviceId, 'resourceTemplate', raw)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.uriTemplate !== 'string' || !obj.uriTemplate || typeof obj.name !== 'string' || !obj.name.trim()) continue;
    out.push({
      uriTemplate: obj.uriTemplate,
      name: obj.name,
      mimeType: typeof obj.mimeType === 'string' ? obj.mimeType : 'text/plain',
      description: typeof obj.description === 'string' ? obj.description : '',
    });
  }
  return out;
}

export function mapDiscoveredPrompts(result: Record<string, unknown> | undefined, serviceId: string): McpPrompt[] {
  const raw = Array.isArray(result?.prompts) ? result.prompts : [];
  const out: McpPrompt[] = [];
  for (const item of validatedCapabilities(serviceId, 'prompt', raw)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.name !== 'string' || !obj.name.trim()) continue;
    out.push({
      name: obj.name,
      description: typeof obj.description === 'string' ? obj.description : '',
      arguments: Array.isArray(obj.arguments) ? (obj.arguments as McpPrompt['arguments']) : undefined,
    });
  }
  return out;
}

export const downstreamPool = new DownstreamPool();
