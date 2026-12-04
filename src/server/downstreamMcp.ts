import { onMcpCancellation, mcpCancellation, isCancellableMethod } from './mcpCancellation';
import type { DownstreamProgress, ProgressFactory } from './mcpProgress';
import { validatedCapabilities } from './capabilityMetadata';
import { mapDiscoveredPrompts, mapDiscoveredResourceTemplates, mapDiscoveredResources } from './downstreamPool';
import type { McpPrompt, McpResource, McpResourceTemplate } from '../types/toolbox';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { McpServer } from '../types/toolbox';
import { RpcError } from './rpcError';
import { assertStdioServerAllowed } from './stdioCommandPolicy';
import { createStdioTreeToken, killProcessTree } from './processTree';
import { CircuitBreaker, resilienceOptionsFromEnv, type HealthEvent, type ResilienceOptions } from './downstreamHealth';
import type { DownstreamHealth } from '../types/toolbox';

export interface DownstreamTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

class StdioSession {
  private child: ChildProcessWithoutNullStreams;
  private childPid: number | null = null;
  private treeToken = '';
  private closing: Promise<void> | null = null;
  private sequence = 0;
  private failed?: RpcError;
  private initialized = false;
  private pending = new Map<number, { resolve: (result: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; progress?: DownstreamProgress }>();
  private resourceList = false;
  private resourceTemplateList = false;
  private promptList = false;
  private completionSupport = false;
  private instructions?: string;
  readonly ready: Promise<void>;

  constructor(private readonly server: McpServer, private readonly onFail: (reason: string) => void, onToolsChanged: () => void) {
    assertStdioServerAllowed(server);
    this.treeToken = createStdioTreeToken(server.id);
    this.child = spawn(server.commandOrUrl, server.args || [], {
      cwd: server.cwd,
      env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...server.env, TOOLBOX_STDIO_TREE: this.treeToken },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    this.childPid = this.child.pid ?? null;
    const fail = (reason: string) => this.fail(reason);
    this.child.on('error', error => fail(error.message));
    this.child.on('exit', (code, signal) => fail(`process exited (${signal || code})`));
    this.child.stdin.on('error', error => fail(error.message));
    this.child.stderr.on('data', chunk => writeSync(2, `[downstream:${server.id}] ${String(chunk).replace(/(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]+)/g, '[REDACTED]')}`));
    createInterface({ input: this.child.stdout }).on('line', line => {
      try {
        const msg = JSON.parse(line);
        if (msg.jsonrpc === '2.0' && !('id' in msg) && msg.method === 'notifications/tools/list_changed') {
          onToolsChanged();
          return;
        }
        if (msg.jsonrpc === '2.0' && !('id' in msg) && msg.method === 'notifications/progress') {
          for (const entry of this.pending.values()) {
            if (entry.progress && entry.progress.token === msg.params?.progressToken) entry.progress.onNotification(msg);
          }
          return;
        }
        const p = this.pending.get(msg.id);
        if (!p) return;
        if (msg.jsonrpc !== '2.0' || (!('result' in msg) && !msg.error)) { fail('invalid JSON-RPC response'); return; }
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new RpcError(msg.error.code, msg.error.message));
        else p.resolve(msg.result);
      } catch { fail('invalid JSON on stdout'); }
    });
    this.ready = this.request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent-toolbox', version: '0.0.0' },
    }).then(result => {
      if (!result?.serverInfo || !result.capabilities || !['2025-06-18', '2025-03-26', '2024-11-05'].includes(result.protocolVersion)) throw new Error('invalid initialize response');
      this.resourceList = Boolean(result.capabilities.resources);
      this.resourceTemplateList = Boolean(result.capabilities.resources);
      this.promptList = Boolean(result.capabilities.prompts);
      this.completionSupport = Boolean(result.capabilities.completions);
      this.instructions = typeof result.instructions === 'string' && result.instructions.length > 0 ? result.instructions : undefined;
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      this.initialized = true;
    }).catch(error => { fail(`handshake failed: ${String(error)}`); throw this.failed; });
  }

  /** Marks the session dead once: rejects in-flight requests, tears down the tree, reports upward. */
  fail(reason: string) {
    if (this.failed) return;
    this.failed = new RpcError(-32006, `Downstream ${this.server.id} unavailable: ${reason}`);
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(this.failed); }
    this.pending.clear();
    void this.closeTree();
    this.onFail(reason);
  }

  get pid() { return this.childPid ?? undefined; }
  isReady() { return this.initialized && !this.failed; }
  isFailed() { return Boolean(this.failed); }

  /** Cheap pre-call liveness check that needs no round trip. */
  alive() {
    return !this.failed && this.child.exitCode === null && this.child.signalCode === null && this.child.stdin.writable;
  }

  /**
   * Health probe: MCP ping with a bounded timeout. Any JSON-RPC reply (including
   * -32601 from servers without ping) proves liveness; a timeout fails the session.
   */
  async probe(timeoutMs: number): Promise<void> {
    try {
      await this.request('ping', {}, undefined, timeoutMs);
    } catch (error) {
      if (this.failed) throw this.failed;
      if (error instanceof RpcError) return;
      throw error;
    }
  }

  request(method: string, params: unknown, progress?: DownstreamProgress, timeoutMs?: number): Promise<any> {
    if (this.failed) return Promise.reject(this.failed);
    if (isCancellableMethod(method)) mcpCancellation.getStore()?.throwIfAborted();
    const id = ++this.sequence;
    let unbind = () => {};
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError(-32006, `Downstream timeout: ${method}`));
        this.fail(`request timed out: ${method}`);
      }, timeoutMs ?? (Number(process.env.TOOLBOX_DOWNSTREAM_TIMEOUT_MS) || 30000));
      this.pending.set(id, { resolve, reject, timer, progress });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      unbind = onMcpCancellation(method, reason => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, ...(reason === undefined ? {} : { reason }) } }) + '\n');
        reject(new Error('MCP request cancelled'));
      });
    }).finally(() => unbind());
  }

  listsResources() { return this.resourceList; }
  listsResourceTemplates() { return this.resourceTemplateList; }
  listsPrompts() { return this.promptList; }
  getInstructions() { return this.failed ? undefined : this.instructions; }
  supportsCompletions() { return this.completionSupport; }

  // Optional lists must not disconnect the session on timeout or a malformed reply.
  requestOptional(method: string, params: unknown): Promise<any> {
    if (this.failed) return Promise.reject(this.failed);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError(-32006, `Downstream timeout: ${method}`));
      }, Number(process.env.TOOLBOX_DOWNSTREAM_TIMEOUT_MS) || 30000);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  close(): void { void this.closeTree(); }

  closeTree(): Promise<void> {
    if (this.closing) return this.closing;
    this.instructions = undefined;
    this.closing = killProcessTree({ pid: this.child.pid ?? this.childPid, child: this.child, token: this.treeToken });
    return this.closing;
  }
}

interface SessionEntry {
  signature: string;
  server: McpServer;
  resolved: McpServer;
  breaker: CircuitBreaker;
  session?: StdioSession;
  /** Teardown of the previous (failed) process tree; awaited before respawning. */
  closing?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  /** True from a failure until the backoff restart has spawned a replacement. */
  restartPending: boolean;
  disposed: boolean;
}

/**
 * Stdio downstream sessions with self-healing: a crashed, hung or unhealthy child is
 * restarted with exponential backoff; repeated failures open a per-service circuit
 * that fails fast until a half-open probe succeeds. Never falls back to demo data.
 */
export class DownstreamMcp {
  private entries = new Map<string, SessionEntry>();
  private healthTimer?: ReturnType<typeof setInterval>;
  private healthRunning = false;
  constructor(
    private onDisconnect: (server: McpServer) => void,
    private onToolsChanged: (server: McpServer) => void = () => {},
    private resolveServer: (server: McpServer) => McpServer = server => server,
    private onHealth: (server: McpServer, event: HealthEvent) => void = () => {},
    private options: () => ResilienceOptions = () => resilienceOptionsFromEnv(),
  ) {}

  private entryFor(server: McpServer): SessionEntry {
    if (!server.enabled || server.protocol !== 'stdio' || server.connectOnStart === false) throw new RpcError(-32006, `Downstream ${server.id} is not connected`);
    const resolved = this.resolveServer(server);
    const signature = JSON.stringify([resolved.commandOrUrl, resolved.args, resolved.cwd, resolved.env]);
    let entry = this.entries.get(server.id);
    if (entry && entry.signature !== signature) {
      // Changed configuration starts from a clean slate.
      void this.dispose(entry);
      entry = undefined;
    }
    if (!entry) {
      const created: SessionEntry = {
        signature, server, resolved, restartPending: false, disposed: false,
        breaker: new CircuitBreaker(server.id, this.options, event => this.onHealth(created.server, event)),
      };
      entry = created;
      this.entries.set(server.id, entry);
    }
    entry.server = server;
    entry.resolved = resolved;
    return entry;
  }

  private async session(server: McpServer): Promise<StdioSession> {
    const entry = this.entryFor(server);
    // Pre-call liveness: a child that died without an exit event yet must not take the request.
    if (entry.session && !entry.session.alive()) entry.session.fail('process is not running');
    if (entry.breaker.admit() === 'probe') return this.probeHalfOpen(entry);
    if (!entry.session) {
      if (entry.restartPending) throw entry.breaker.restartingError();
      entry.session = this.spawn(entry);
    }
    const session = entry.session;
    await session.ready;
    return session;
  }

  private spawn(entry: SessionEntry): StdioSession {
    const session: StdioSession = new StdioSession(entry.resolved,
      reason => this.onSessionFailed(entry, session, reason),
      () => this.onToolsChanged(entry.server));
    entry.breaker.pid = session.pid;
    this.ensureHealthTimer();
    return session;
  }

  private onSessionFailed(entry: SessionEntry, session: StdioSession, reason: string) {
    if (entry.disposed || entry.session !== session) return;
    entry.session = undefined;
    entry.closing = session.closeTree();
    this.registerFailure(entry, reason);
    this.onDisconnect(entry.server);
  }

  private registerFailure(entry: SessionEntry, reason: string) {
    const delayMs = entry.breaker.recordFailure(reason);
    clearTimeout(entry.timer);
    if (delayMs === undefined) {
      // Circuit opened: no restarts until the cooldown elapses, then one half-open probe.
      entry.restartPending = false;
      const probeWhenDue = () => {
        entry.timer = undefined;
        if (entry.disposed) return;
        // Timers may fire a few ms before Date.now() reaches openUntil (coarse clocks on Windows).
        const wait = entry.breaker.openUntil - Date.now();
        if (entry.breaker.state === 'open' && wait > 0) {
          entry.timer = setTimeout(probeWhenDue, wait + 5);
          entry.timer.unref?.();
          return;
        }
        void this.session(entry.server).catch(() => {});
      };
      entry.timer = setTimeout(probeWhenDue, entry.breaker.opts.cooldownMs + 5);
    } else {
      entry.restartPending = true;
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        if (!entry.disposed) void this.restart(entry);
      }, delayMs);
    }
    entry.timer.unref?.();
  }

  private async restart(entry: SessionEntry) {
    entry.breaker.beginRestart();
    await entry.closing?.catch(() => {});
    if (entry.disposed || entry.session || entry.breaker.state !== 'closed') { entry.restartPending = false; return; }
    let session: StdioSession;
    try {
      session = this.spawn(entry);
    } catch (error) {
      entry.restartPending = false;
      this.registerFailure(entry, error instanceof Error ? error.message : String(error));
      return;
    }
    entry.session = session;
    entry.restartPending = false;
    try {
      await session.ready;
      await session.probe(entry.breaker.opts.healthTimeoutMs);
      if (entry.session === session && !entry.disposed) entry.breaker.recovered(session.pid);
    } catch { /* the failure is already routed through onSessionFailed */ }
  }

  private async probeHalfOpen(entry: SessionEntry): Promise<StdioSession> {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    try {
      await entry.closing?.catch(() => {});
      if (entry.disposed) throw new RpcError(-32006, `Downstream ${entry.server.id} is not connected`);
      entry.breaker.beginRestart();
      const session = entry.session ?? this.spawn(entry);
      entry.session = session;
      await session.ready;
      await session.probe(entry.breaker.opts.healthTimeoutMs);
      if (entry.session !== session || session.isFailed()) throw new RpcError(-32006, `Downstream ${entry.server.id} unavailable`);
      entry.breaker.recovered(session.pid);
      return session;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Failures not routed through the session (e.g. spawn policy errors) still re-open.
      if (entry.breaker.state === 'half_open' && !entry.disposed) {
        const stale = entry.session;
        entry.session = undefined;
        if (stale) entry.closing = stale.closeTree();
        this.registerFailure(entry, message);
      }
      entry.breaker.probing = false;
      if (entry.breaker.state === 'open') throw entry.breaker.openError(`half-open probe failed: ${message}`);
      throw error;
    }
  }

  private ensureHealthTimer() {
    const interval = this.options().healthIntervalMs;
    if (this.healthTimer || interval <= 0) return;
    this.healthTimer = setInterval(() => void this.runHealthChecks(), interval);
    this.healthTimer.unref?.();
  }

  /** Periodic ping of every live session; a timeout or dead child triggers the restart path. */
  async runHealthChecks(): Promise<void> {
    if (this.healthRunning) return;
    this.healthRunning = true;
    try {
      await Promise.all([...this.entries.values()].map(async entry => {
        const session = entry.session;
        if (!session || !session.isReady() || entry.breaker.probing) return;
        if (!session.alive()) { session.fail('process is not running'); return; }
        try {
          await session.probe(entry.breaker.opts.healthTimeoutMs);
          entry.breaker.lastCheckedAt = Date.now();
        } catch { /* routed through onSessionFailed */ }
      }));
    } finally {
      this.healthRunning = false;
    }
  }

  /** On-demand probe for one service: starts it if needed, pings it, reports health. */
  async healthCheck(server: McpServer): Promise<{ ok: boolean; error?: string; health?: DownstreamHealth }> {
    try {
      const session = await this.session(server);
      await session.probe(this.options().healthTimeoutMs);
      const entry = this.entries.get(server.id);
      if (entry) entry.breaker.lastCheckedAt = Date.now();
      return { ok: true, health: this.health(server.id) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), health: this.health(server.id) };
    }
  }

  health(serverId: string): DownstreamHealth | undefined {
    return this.entries.get(serverId)?.breaker.snapshot();
  }

  /** Runs a real request and ends the failure streak when it succeeds. */
  private async run<T>(server: McpServer, fn: (session: StdioSession) => Promise<T>): Promise<T> {
    const session = await this.session(server);
    const result = await fn(session);
    const entry = this.entries.get(server.id);
    if (entry?.session === session) entry.breaker.recordSuccess();
    return result;
  }

  getInstructions(serverId: string): string | undefined {
    return this.entries.get(serverId)?.session?.getInstructions();
  }

  async list(server: McpServer): Promise<DownstreamTool[]> {
    const result = await this.run(server, session => session.request('tools/list', {}));
    if (!Array.isArray(result?.tools)) throw new RpcError(-32006, 'Invalid downstream tools/list result');
    return validatedCapabilities(server.id, 'tool', result.tools);
  }

  /** Best-effort. A downstream that does not list resources/prompts must not isolate the service. */
  async listResources(server: McpServer): Promise<McpResource[] | undefined> {
    try {
      const session = await this.session(server);
      if (!session.listsResources()) return undefined;
      const result = await session.requestOptional('resources/list', {});
      if (result == null || typeof result !== 'object' || Array.isArray(result)) return undefined;
      return mapDiscoveredResources(result as Record<string, unknown>, server.id);
    } catch {
      return undefined;
    }
  }

  async listPrompts(server: McpServer): Promise<McpPrompt[] | undefined> {
    try {
      const session = await this.session(server);
      if (!session.listsPrompts()) return undefined;
      const result = await session.requestOptional('prompts/list', {});
      if (result == null || typeof result !== 'object' || Array.isArray(result)) return undefined;
      return mapDiscoveredPrompts(result as Record<string, unknown>, server.id);
    } catch {
      return undefined;
    }
  }

  async listResourceTemplates(server: McpServer): Promise<McpResourceTemplate[] | undefined> {
    try {
      const session = await this.session(server);
      if (!session.listsResourceTemplates()) return undefined;
      const result = await session.requestOptional('resources/templates/list', {});
      if (result == null || typeof result !== 'object' || Array.isArray(result) || !Array.isArray(result.resourceTemplates)) return undefined;
      return mapDiscoveredResourceTemplates(result as Record<string, unknown>, server.id);
    } catch {
      return undefined;
    }
  }

  async call(server: McpServer, name: string, args: Record<string, unknown>, startProgress?: ProgressFactory) {
    const result = await this.run(server, session => {
      const progress = startProgress?.();
      return session.request('tools/call', { name, arguments: args,
        ...(progress ? { _meta: { progressToken: progress.token } } : {}),
      }, progress);
    });
    if (!Array.isArray(result?.content)) throw new RpcError(-32006, 'Invalid downstream tools/call result');
    return result;
  }

  async readResource(server: McpServer, uri: string) {
    return this.run(server, session => session.request('resources/read', { uri }));
  }

  async getPrompt(server: McpServer, name: string, args?: Record<string, unknown>) {
    return this.run(server, session => session.request('prompts/get', { name, ...(args === undefined ? {} : { arguments: args }) }));
  }

  async complete(server: McpServer, params: Record<string, unknown>) {
    return this.run(server, session => {
      if (!session.supportsCompletions()) throw new RpcError(-32602, 'Completion is not available');
      return session.request('completion/complete', params);
    });
  }

  /** Stops timers and tears down the process tree; the entry can no longer restart. */
  private dispose(entry: SessionEntry): Promise<void> {
    entry.disposed = true;
    entry.restartPending = false;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    if (this.entries.get(entry.server.id) === entry) this.entries.delete(entry.server.id);
    const session = entry.session;
    entry.session = undefined;
    return Promise.all([session?.closeTree(), entry.closing?.catch(() => {})]).then(() => undefined);
  }

  reconcile(servers: McpServer[]) {
    for (const [id, entry] of this.entries) {
      if (!servers.some(s => s.id === id && s.enabled && s.protocol === 'stdio' && s.connectOnStart !== false)) void this.dispose(entry);
    }
  }

  close(): Promise<void> {
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = undefined;
    return Promise.all([...this.entries.values()].map(entry => this.dispose(entry))).then(() => undefined);
  }
}
