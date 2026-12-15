import type { AuditRpcEvent } from '../types/toolbox';

export type AuditEventKind = 'business' | 'protocol' | 'gateway';

export type AuditScope = 'business' | 'all' | 'protocol';

export type AuditCapabilityCategory =
  | 'github_mcp'
  | 'memory'
  | 'knowledge'
  | 'skill'
  | 'meta'
  | 'downstream'
  | 'protocol'
  | 'gateway';

export interface AuditCategoryMeta {
  key: AuditCapabilityCategory;
  label: string;
  tagClass: string;
}

export const AUDIT_CATEGORY_META: Record<AuditCapabilityCategory, AuditCategoryMeta> = {
  github_mcp: { key: 'github_mcp', label: 'GitHub MCP', tagClass: 'tag info' },
  memory: { key: 'memory', label: '记忆 (Memory)', tagClass: 'tag ok' },
  knowledge: { key: 'knowledge', label: '知识库 (KB/Docs)', tagClass: 'tag info' },
  skill: { key: 'skill', label: 'Skill', tagClass: 'tag warn' },
  meta: { key: 'meta', label: '元工具 (Meta)', tagClass: 'tag' },
  downstream: { key: 'downstream', label: '其他下游工具', tagClass: 'tag' },
  protocol: { key: 'protocol', label: '协议轮询', tagClass: 'tag' },
  gateway: { key: 'gateway', label: '网关内部', tagClass: 'tag warn' },
};

export const AUDIT_CATEGORY_ORDER: AuditCapabilityCategory[] = [
  'github_mcp',
  'memory',
  'knowledge',
  'skill',
  'meta',
  'downstream',
  'protocol',
  'gateway',
];

const PROTOCOL_RPC_METHODS = new Set([
  'initialize',
  'tools/list',
  'ping',
  'resources/list',
  'resources/templates/list',
  'prompts/list',
  'logging/setlevel',
  'completion/complete',
]);

export function isGatewayHost(host: string | undefined): boolean {
  return (host || '').trim().toLowerCase() === 'gateway';
}

export function classifyEventKind(
  event: Pick<AuditRpcEvent, 'host' | 'method' | 'rpcMethod' | 'metaTool' | 'toolName'>
): AuditEventKind {
  if (isGatewayHost(event.host) || (event.method || '').startsWith('downstream/')) {
    return 'gateway';
  }

  const rpc = (event.rpcMethod || event.method || '').trim().toLowerCase();
  if (PROTOCOL_RPC_METHODS.has(rpc) || rpc.startsWith('notifications/')) {
    return 'protocol';
  }

  if (
    event.rpcMethod &&
    rpc !== 'tools/call' &&
    !event.toolName &&
    !event.metaTool &&
    !rpc.startsWith('toolbox__')
  ) {
    return 'protocol';
  }

  return 'business';
}

function extractRequestArgs(payload: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!payload || typeof payload !== 'object') return {};
  const params = payload.params;
  if (params && typeof params === 'object') {
    const p = params as Record<string, unknown>;
    if (p.arguments && typeof p.arguments === 'object') {
      return p.arguments as Record<string, unknown>;
    }
    return p;
  }
  if (payload.arguments && typeof payload.arguments === 'object') {
    return payload.arguments as Record<string, unknown>;
  }
  return payload;
}

function hasMemoryHitInSearchKnowledge(
  event: Pick<AuditRpcEvent, 'requestPayload' | 'responsePayload' | 'requestSummary' | 'responseSummary'>
): boolean {
  const args = extractRequestArgs(event.requestPayload);
  if (args.includeMemory === false) return false;
  if (args.scope === 'memory' || args.source === 'memory') return true;

  const res =
    (event.responsePayload?.result as Record<string, unknown> | undefined) ||
    event.responsePayload ||
    {};
  const memories = Array.isArray(res.memories) ? res.memories : undefined;
  const knowledge = Array.isArray(res.knowledge) ? res.knowledge : undefined;
  const docs = Array.isArray(res.docs) ? res.docs : undefined;
  const chunks = Array.isArray(res.chunks) ? res.chunks : undefined;

  if (memories && memories.length > 0) {
    const hasKbHits = Boolean(
      (knowledge && knowledge.length > 0) ||
      (docs && docs.length > 0) ||
      (chunks && chunks.length > 0)
    );
    if (!hasKbHits) return true;
  }

  const respSummary = (event.responseSummary || '').toLowerCase();
  if (
    respSummary.includes('"memories":[{') &&
    !respSummary.includes('"knowledge":[{') &&
    !respSummary.includes('"docs":[{') &&
    !respSummary.includes('"chunks":[{')
  ) {
    return true;
  }

  return false;
}

export function classifyAuditEvent(
  event: Pick<
    AuditRpcEvent,
    | 'host'
    | 'method'
    | 'rpcMethod'
    | 'metaTool'
    | 'targetServer'
    | 'toolName'
    | 'requestPayload'
    | 'responsePayload'
    | 'requestSummary'
    | 'responseSummary'
  >
): { eventKind: AuditEventKind; category: AuditCapabilityCategory; categoryMeta: AuditCategoryMeta } {
  const eventKind = classifyEventKind(event);
  if (eventKind === 'gateway') {
    return { eventKind, category: 'gateway', categoryMeta: AUDIT_CATEGORY_META.gateway };
  }
  if (eventKind === 'protocol') {
    return { eventKind, category: 'protocol', categoryMeta: AUDIT_CATEGORY_META.protocol };
  }

  const toolName = (event.toolName || '').trim().toLowerCase();
  const metaTool = (event.metaTool || '').trim().toLowerCase();
  const method = (event.method || '').trim().toLowerCase();
  const targetServer = (event.targetServer || '').trim().toLowerCase();
  const effectiveTool = toolName || metaTool || method;

  let category: AuditCapabilityCategory = 'downstream';

  if (
    targetServer.includes('github') ||
    effectiveTool.includes('github_mcp_server') ||
    effectiveTool.startsWith('io_github_')
  ) {
    category = 'github_mcp';
  } else if (
    effectiveTool === 'toolbox__remember' ||
    targetServer === 'memory' ||
    effectiveTool.includes('memory')
  ) {
    category = 'memory';
  } else if (effectiveTool === 'toolbox__search_knowledge') {
    category = hasMemoryHitInSearchKnowledge(event) ? 'memory' : 'knowledge';
  } else if (
    effectiveTool === 'toolbox__load_skill' ||
    effectiveTool === 'toolbox__read_skill_file' ||
    targetServer === 'skill' ||
    targetServer === 'skills' ||
    effectiveTool.includes('skill')
  ) {
    category = 'skill';
  } else if (targetServer === 'knowledge' || effectiveTool.includes('knowledge')) {
    category = 'knowledge';
  } else if (effectiveTool.startsWith('toolbox__')) {
    category = 'meta';
  }

  return {
    eventKind,
    category,
    categoryMeta: AUDIT_CATEGORY_META[category],
  };
}
