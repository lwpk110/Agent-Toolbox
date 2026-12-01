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
  private pending = new Map<number, { resolve: (result: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; progress?: DownstreamProgress }>();
  private resourceList = false;
  private resourceTemplateList = false;
  private promptList = false;
  private completionSupport = false;
  private instructions?: string;
  readonly ready: Promise<void>;

  constructor(server: McpServer, onDisconnect: () => void, onToolsChanged: () => void) {
    assertStdioServerAllowed(server);
    this.treeToken = createStdioTreeToken(server.id);
    this.child = spawn(server.commandOrUrl, server.args || [], {
      cwd: server.cwd,
      env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...server.env, TOOLBOX_STDIO_TREE: this.treeToken },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });
    this.childPid = this.child.pid ?? null;
    const fail = (reason: string) => {
      if (this.failed) return;
      this.failed = new RpcError(-32006, `Downstream ${server.id} unavailable: ${reason}`);
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(this.failed); }
      this.pending.clear();
      void this.closeTree();
      onDisconnect();
    };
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
    }).catch(error => { fail(`handshake failed: ${String(error)}`); throw this.failed; });
  }

  request(method: string, params: unknown, progress?: DownstreamProgress): Promise<any> {
    if (this.failed) return Promise.reject(this.failed);
    if (isCancellableMethod(method)) mcpCancellation.getStore()?.throwIfAborted();
    const id = ++this.sequence;
    let unbind = () => {};
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError(-32006, `Downstream timeout: ${method}`));
        this.close();
      }, Number(process.env.TOOLBOX_DOWNSTREAM_TIMEOUT_MS) || 30000);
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

export class DownstreamMcp {
  private sessions = new Map<string, { signature: string; session: StdioSession }>();
  constructor(
    private onDisconnect: (server: McpServer) => void,
    private onToolsChanged: (server: McpServer) => void = () => {},
    private resolveServer: (server: McpServer) => McpServer = server => server,
  ) {}

  private async session(server: McpServer) {
    if (!server.enabled || server.protocol !== 'stdio' || server.connectOnStart === false) throw new RpcError(-32006, `Downstream ${server.id} is not connected`);
    const resolvedServer = this.resolveServer(server);
    const signature = JSON.stringify([resolvedServer.commandOrUrl, resolvedServer.args, resolvedServer.cwd, resolvedServer.env]);
    let entry = this.sessions.get(server.id);
    if (!entry || entry.signature !== signature) {
      entry?.session.close();
      const session = new StdioSession(resolvedServer, () => {
        if (this.sessions.get(server.id)?.session === session) this.onDisconnect(server);
      }, () => this.onToolsChanged(server));
      entry = { signature, session };
      this.sessions.set(server.id, entry);
    }
    await entry.session.ready;
    return entry.session;
  }

  getInstructions(serverId: string): string | undefined {
    return this.sessions.get(serverId)?.session.getInstructions();
  }

  async list(server: McpServer): Promise<DownstreamTool[]> {
    const result = await (await this.session(server)).request('tools/list', {});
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
    const session = await this.session(server);
    const progress = startProgress?.();
    const result = await session.request('tools/call', { name, arguments: args,
      ...(progress ? { _meta: { progressToken: progress.token } } : {}),
    }, progress);
    if (!Array.isArray(result?.content)) throw new RpcError(-32006, 'Invalid downstream tools/call result');
    return result;
  }

  async readResource(server: McpServer, uri: string) {
    return (await this.session(server)).request('resources/read', { uri });
  }

  async getPrompt(server: McpServer, name: string, args?: Record<string, unknown>) {
    return (await this.session(server)).request('prompts/get', { name, ...(args === undefined ? {} : { arguments: args }) });
  }

  async complete(server: McpServer, params: Record<string, unknown>) {
    const session = await this.session(server);
    if (!session.supportsCompletions()) throw new RpcError(-32602, 'Completion is not available');
    return session.request('completion/complete', params);
  }

  reconcile(servers: McpServer[]) {
    for (const [id, entry] of this.sessions) {
      if (!servers.some(s => s.id === id && s.enabled && s.protocol === 'stdio' && s.connectOnStart !== false)) {
        this.sessions.delete(id);
        entry.session.close();
      }
    }
  }

  close(): Promise<void> {
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    return Promise.all(entries.map(({ session }) => session.closeTree())).then(() => undefined);
  }
}
