import { mcpCancellation, isCancellableMethod, onMcpCancellation } from './mcpCancellation';
import { isProgressToken, type McpCallContext, type ProgressFactory } from './mcpProgress';
import { executeMeta } from './mcpMetaExecutor';
import { gatewayStore, type GatewayStore } from './gatewayStore';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { RpcError, rpcError } from './rpcError';
export { rpcError } from './rpcError';

const META_TOOL_NAMES = [
  'toolbox__discover_capabilities',
  'toolbox__inspect_schema',
  'toolbox__call_tool',
  'toolbox__load_skill',
  'toolbox__unload_skill',
  'toolbox__read_skill_file',
  'toolbox__search_knowledge',
  'toolbox__remember',
] as const;

function canonicalizeMcpName(name: string): string {
  return META_TOOL_NAMES.find(item => item.toLowerCase() === name.toLowerCase()) ?? name;
}

function isReservedToolboxName(name: string): boolean {
  return /^toolbox__/i.test(name);
}

export function isObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

async function executeSkillTool(store: GatewayStore, name: string, args: Record<string, unknown>, hostName: string): Promise<unknown> {
  const skill = store.getSnapshot().skills.find(item => item.origin !== 'demo' && item.mounted && item.mountedBy === hostName && item.attachedTools.some(tool => tool.name === name));
  if (!skill) throw new RpcError(-32602, 'Skill tool is not mounted for this host');
  const attached = skill.attachedTools.find(tool => tool.name === name)!;
  const namedScript = name.slice(name.indexOf('__') + 2);
  const filePath = skill.files.find(file => file.category === 'script' && file.path.startsWith('scripts/')
    && file.path.replace(/^scripts\//, '').replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9_]/g, '_') === namedScript)?.path
    || (skill.attachedTools.length === 1 ? skill.files.find(file => file.category === 'script' && file.path.startsWith('scripts/'))?.path : undefined);
  const sourcePath = skill.sourcePath;
  if (!filePath || !sourcePath?.startsWith('skills/') || !/^scripts\/[\w.-]+\.(?:[cm]?js|ts)$/.test(filePath)) throw new RpcError(-32602, 'Skill tool has no executable package script');
  const skillsRoot = fs.realpathSync(path.resolve(process.cwd(), 'skills'));
  const packageRoot = path.resolve(process.cwd(), sourcePath);
  const scriptPath = path.resolve(packageRoot, filePath);
  const relative = path.relative(packageRoot, scriptPath);
  const realPackageRoot = fs.realpathSync(packageRoot);
  const realScriptPath = fs.realpathSync(scriptPath);
  if (path.relative(skillsRoot, realPackageRoot).startsWith('..') || relative.startsWith('..') || path.isAbsolute(relative) || !realScriptPath.startsWith(`${realPackageRoot}${path.sep}`)) throw new RpcError(-32602, 'Skill script is outside its package');
  if (!skill.files.some(file => file.path === filePath && file.category === 'script')) throw new RpcError(-32602, 'Skill script is not classified as a script');
  const token = args.token;
  if (typeof token !== 'string') throw new RpcError(-32602, 'Missing argument: arguments.token');
  const executable = 'node';
  const scriptArgs = filePath.endsWith('.ts') ? ['--import', 'tsx/esm', scriptPath, token] : [scriptPath, token];
  return await new Promise((resolve, reject) => {
    const outputFile = path.join(requireTmpDir(), `toolbox-skill-${crypto.randomUUID()}.out`);
    const outputFd = fs.openSync(outputFile, 'wx', 0o600);
    const child = spawn(executable, scriptArgs, { cwd: packageRoot, stdio: ['ignore', outputFd, 'pipe'], shell: false });
    const unbind = onMcpCancellation('tools/call', () => child.kill('SIGKILL'));
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', error => { unbind(); clearTimeout(timer); fs.closeSync(outputFd); fs.rmSync(outputFile, { force: true }); reject(new RpcError(-32602, `Could not start skill script: ${error.message}`)); });
    child.on('close', code => {
      unbind();
      clearTimeout(timer);
      fs.closeSync(outputFd);
      const stdout = fs.readFileSync(outputFile, 'utf8');
      fs.rmSync(outputFile, { force: true });
      if (code !== 0) return reject(new RpcError(-32602, `Skill script failed${stderr ? `: ${stderr.trim()}` : ''}`));
      const output = stdout.trimEnd();
      try { resolve(JSON.parse(output)); } catch { resolve(output); }
    });
  });
}

function requireTmpDir(): string {
  return os.tmpdir();
}

function validateArguments(value: unknown, schema: any, path = 'arguments'): void {
  if (!schema || typeof schema !== 'object') return;
  const matchesType = (type: string) => {
    switch (type) {
      case 'object': return isObject(value);
      case 'array': return Array.isArray(value);
      case 'null': return value === null;
      case 'integer': return Number.isInteger(value);
      default: return typeof value === type;
    }
  };
  const types = schema.type ? (Array.isArray(schema.type) ? schema.type : [schema.type]) : [];
  if (types.length && !types.some(matchesType)) throw new RpcError(-32602, `Invalid type: ${path}`);
  if (typeof value === 'string' && schema.minLength !== undefined && value.length < schema.minLength) throw new RpcError(-32602, `Invalid length: ${path}`);
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) throw new RpcError(-32602, `Invalid minimum: ${path}`);
  if (isObject(value)) {
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) throw new RpcError(-32602, `Missing argument: ${path}.${key}`);
    for (const [key, item] of Object.entries(value)) {
      const rule = schema.properties?.[key];
      if (!rule && schema.additionalProperties === false) throw new RpcError(-32602, `Unknown argument: ${path}.${key}`);
      if (rule) validateArguments(item, rule, `${path}.${key}`);
    }
  }
  if (Array.isArray(value) && schema.items) value.forEach((item, index) => validateArguments(item, schema.items, `${path}[${index}]`));
}

export function createMcpHandler(store: GatewayStore) {
  const inFlight = new Map<string, Map<string | number, AbortController>>();
  const occupied = new Map<string, Set<string | number>>();
  return async function handle(msg: unknown, context: McpCallContext = {}): Promise<any> {
    if (Array.isArray(msg)) {
      if (!msg.length) return rpcError(null, -32600, 'Invalid Request');
      const results = [];
      for (const item of msg) {
        const result = await handle(item, context);
        if (result !== null) results.push(result);
      }
      return results.length ? results : null;
    }
    if (isObject(msg) && msg.method === 'notifications/cancelled') {
      const params = msg.params;
      if (msg.jsonrpc === '2.0' && !('id' in msg) && isObject(params)
        && (typeof params.requestId === 'string' || (typeof params.requestId === 'number' && Number.isInteger(params.requestId)))
        && (!('reason' in params) || typeof params.reason === 'string') && context.sessionId) {
        inFlight.get(context.sessionId)?.get(params.requestId)?.abort(
          typeof params.reason === 'string' ? store.redactSensitiveText(params.reason) : undefined);
      }
      return null;
    }
    if (!isObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' ||
        ('id' in msg && msg.id !== null && typeof msg.id !== 'string' && typeof msg.id !== 'number')) {
      return rpcError(null, -32600, 'Invalid Request');
    }
    if (!('id' in msg)) return null;
    const controller = new AbortController();
    const key = context.sessionId || crypto.randomUUID();
    const calls = inFlight.get(key) || new Map<string | number, AbortController>();
    const tracked = isCancellableMethod(msg.method) && (typeof msg.id === 'string' || Number.isInteger(msg.id));
    if (tracked) { calls.set(msg.id, controller); inFlight.set(key, calls); }
    try {
      return await mcpCancellation.run(controller.signal, () => execute(msg, context, controller.signal));
    } finally {
      if (calls.get(msg.id) === controller) calls.delete(msg.id);
      if (!calls.size) inFlight.delete(key);
    }
  };
  async function execute(msg: Record<string, any>, context: McpCallContext, signal: AbortSignal): Promise<any> {
    const started = Date.now();
    const hostName = context.hostName || msg.params?.clientInfo?.name || 'Unknown Host';
    let response: any;
    let mintedToken: string | undefined;
    let active = true;
    let release: (() => void) | undefined;
    let progress: ProgressFactory | undefined;
    const hostToken = msg.method === 'tools/call' ? msg.params?._meta?.progressToken : undefined;
    if (isProgressToken(hostToken)) {
      // Requests without a session have private ownership, never a shared host-name bucket.
      const key = context.sessionId || crypto.randomUUID();
      const tokens = occupied.get(key) || new Set<string | number>();
      if (!tokens.has(hostToken)) {
        tokens.add(hostToken);
        occupied.set(key, tokens);
        release = () => {
          if (!active) return;
          active = false;
          tokens.delete(hostToken);
          if (!tokens.size) occupied.delete(key);
        };
        context.onResponseWritten?.(release);
        progress = () => {
          mintedToken = crypto.randomUUID();
          const send = context.startProgress?.();
          let last = -Infinity;
          return { token: mintedToken, onNotification: notification => {
            if (signal.aborted || !active || notification?.jsonrpc !== '2.0' || 'id' in notification
              || notification.method !== 'notifications/progress') return;
            const params = notification.params;
            if (!params || params.progressToken !== mintedToken || typeof params.progress !== 'number'
              || !(params.progress > last)) return;
            const clean = { progressToken: hostToken, progress: params.progress,
              ...(typeof params.total === 'number' ? { total: params.total } : {}),
              ...(typeof params.message === 'string' ? { message: store.redactSensitiveText(params.message) } : {}),
            };
            if (send?.({ jsonrpc: '2.0', method: 'notifications/progress', params: clean })) last = params.progress;
          } };
        };
      }
    }
    try {
      if (msg.params !== undefined && !isObject(msg.params)) {
        throw new RpcError(-32602, msg.method === 'completion/complete' ? 'Invalid completion/complete params' : 'Invalid params');
      }
      const params = msg.params || {};
      let result: unknown;
      switch (msg.method) {
        case 'initialize': {
          if (typeof params.protocolVersion !== 'string' || !isObject(params.clientInfo) || typeof params.clientInfo.name !== 'string') throw new RpcError(-32602, 'Invalid initialize params');
          const instructions = store.getMcpInstructions();
          result = {
            ...(instructions === undefined ? {} : { instructions }),
            protocolVersion: ['2025-06-18', '2025-03-26', '2024-11-05'].includes(params.protocolVersion) ? params.protocolVersion : '2025-06-18',
            capabilities: { tools: { listChanged: true }, resources: {}, prompts: {}, completions: {} },
            serverInfo: { name: 'agent-toolbox', version: '0.0.0' },
          };
          break;
        }
        case 'ping': result = {}; break;
        case 'tools/list': await store.refreshMcpTools(); result = { tools: store.getMcpTools(hostName) }; break;
        case 'resources/list': result = { resources: store.getResourcesListForMcp() }; break;
        case 'resources/templates/list': result = { resourceTemplates: store.getResourceTemplatesListForMcp() }; break;
        case 'prompts/list': result = { prompts: store.getPromptsListForMcp() }; break;
        case 'resources/read':
          if (typeof params.uri !== 'string') throw new RpcError(-32602, 'Invalid resources/read params');
          result = await store.readMcpResource(params.uri);
          break;
        case 'prompts/get':
          if (typeof params.name !== 'string' || (params.arguments !== undefined && !isObject(params.arguments))) throw new RpcError(-32602, 'Invalid prompts/get params');
          result = await store.getMcpPrompt(params.name, params.arguments);
          break;
        case 'completion/complete': {
          const ref = params.ref;
          const argument = params.argument;
          const contextValid = params.context === undefined || (isObject(params.context)
            && (params.context.arguments === undefined || (isObject(params.context.arguments)
              && Object.values(params.context.arguments).every(value => typeof value === 'string'))));
          if (!isObject(ref) || !contextValid || !isObject(argument)
            || typeof argument.name !== 'string' || typeof argument.value !== 'string'
            || !((ref.type === 'ref/prompt' && typeof ref.name === 'string')
              || (ref.type === 'ref/resource' && typeof ref.uri === 'string'))) {
            throw new RpcError(-32602, 'Invalid completion/complete params');
          }
          result = await store.completeMcp({ ref, argument, ...(params.context === undefined ? {} : { context: params.context }) });
          break;
        }
        case 'tools/call': {
          if (typeof params.name !== 'string' || (params.arguments !== undefined && !isObject(params.arguments))) throw new RpcError(-32602, 'Invalid tools/call params');
          let name = canonicalizeMcpName(params.name);
          let args = params.arguments || {};
          if (name === 'toolbox__call_tool') {
            const innerName = canonicalizeMcpName(String(args.toolName || args.name || '').trim());
            const innerArgs = isObject(args.arguments) ? args.arguments : {};
            if (!innerName || innerName === 'toolbox__call_tool') throw new RpcError(-32602, 'Valid target toolName is required for toolbox__call_tool.');
            name = innerName;
            args = innerArgs;
          }
          const matchingSkill = store.getSnapshot().skills.find(skill => skill.origin !== 'demo' && skill.mounted && skill.mountedBy === hostName && skill.attachedTools.some(tool => tool.name === name));
          if (!isReservedToolboxName(name) && !matchingSkill) await store.validateMcpTool(name);
          signal.throwIfAborted();
          const definition = store.getMcpTool(name, hostName);
          const schema = definition.inputSchema as any;
          validateArguments(args, schema);
          if (!isReservedToolboxName(name) && store.isMiddlewareEnabled('redact')
            && store.containsSensitiveText(JSON.stringify(args))) {
            throw new RpcError(-32007, 'Tool call blocked: secret detected in arguments');
          }
          if (!isReservedToolboxName(name) && store.requiresHitlApproval(definition)) {
            const approval = store.createHitlHold({ toolName: name, args, host: hostName, sessionId: context.sessionId });
            const decision = await store.awaitHitlDecision(approval);
            signal.throwIfAborted();
            if (decision !== 'approve') {
              throw new RpcError(-32002, decision === 'timeout'
                ? 'HITL approval timed out before execution'
                : 'Operation rejected by HITL human approval gate');
            }
          }
          const skillTool = Boolean(matchingSkill);
          signal.throwIfAborted();
          const actual: any = isReservedToolboxName(name) ? executeMeta(store, name, args, hostName) : skillTool
            ? await executeSkillTool(store, name, args, hostName)
            : await store.callDownstream(name, args, progress);
          const responseText = typeof actual === 'string' ? actual : JSON.stringify(actual);
          const redactRule = store.getSnapshot().middleware.find(rule => rule.id === 'redact');
          if (store.isMiddlewareEnabled('redact') && redactRule?.config?.responsePolicy === 'reject'
            && !isReservedToolboxName(name) && store.containsSensitiveText(responseText)) {
            throw new RpcError(-32008, 'Tool call blocked: secret detected in response');
          }
          result = { content: [{ type: 'text', text: store.redactSensitiveText(responseText) }], ...(actual?.isError ? { isError: true } : {}) };
          break;
        }
        default: throw new RpcError(-32601, `Method not found: ${msg.method}`);
      }
      response = { jsonrpc: '2.0', id: msg.id, result };
    } catch (error) {
      response = rpcError(msg.id, error instanceof RpcError ? error.code : -32603, error instanceof Error ? error.message : String(error), error instanceof RpcError ? error.data : undefined);
    }
    if (signal.aborted) { release?.(); return null; }
    if (msg.method === 'tools/call') {
      // A downstream can echo its token in a result. Keep that ephemeral value out of audit/state.
      const auditResponse = mintedToken ? JSON.parse(JSON.stringify(response).split(mintedToken).join('[REDACTED_BY_TOOLBOX]')) : response;
      store.recordMcpCall(hostName, msg, auditResponse, started);
    }
    if (!context.onResponseWritten) release?.();
    return response;
  }
}
export const handleMcpMessage = createMcpHandler(gatewayStore);
