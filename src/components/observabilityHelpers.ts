import type { AuditAgentSummary, AuditRpcEvent } from '../types/toolbox';

export interface AuditBadge {
  label: string;
  cls: string;
}

export const OUTCOME_LABELS: Record<string, AuditBadge> = {
  ok: { label: '成功', cls: 'tag ok' },
  redacted: { label: '已脱敏', cls: 'tag warn' },
  blocked: { label: '已拦截', cls: 'tag bad' },
  pending_approval: { label: '待审批', cls: 'tag info' },
  trusted: { label: '已信任', cls: 'tag info' },
  error: { label: '异常', cls: 'tag bad' },
};

const DOWNSTREAM_METHOD_LABELS: Record<string, AuditBadge> = {
  'downstream/failure': { label: '下游异常', cls: 'tag bad' },
  'downstream/circuit_open': { label: '已熔断', cls: 'tag bad' },
  'downstream/restart_attempt': { label: '尝试重启', cls: 'tag warn' },
  'downstream/circuit_half_open': { label: '半开探测', cls: 'tag info' },
  'downstream/circuit_closed': { label: '熔断关闭', cls: 'tag ok' },
  'downstream/recovered': { label: '已恢复', cls: 'tag ok' },
};

export function isInternalGatewayHost(host: string | undefined): boolean {
  return (host || '').trim().toLowerCase() === 'gateway';
}

export function filterVisibleCallers(callers: AuditAgentSummary[]): AuditAgentSummary[] {
  return callers.filter((caller) => !isInternalGatewayHost(caller.host));
}

export function formatAuditHostLabel(host: string, includeRawForGateway = false): string {
  if (isInternalGatewayHost(host)) {
    return includeRawForGateway ? '网关内部 (gateway)' : '网关内部';
  }
  return host;
}

export function getAuditOutcomeBadge(entry: Pick<AuditRpcEvent, 'method' | 'outcome'>): AuditBadge {
  if (entry.method && DOWNSTREAM_METHOD_LABELS[entry.method]) {
    return DOWNSTREAM_METHOD_LABELS[entry.method];
  }
  if (entry.method?.startsWith('downstream/') && (entry.outcome === 'blocked' || entry.outcome === 'error')) {
    return { label: '下游异常', cls: 'tag bad' };
  }
  return OUTCOME_LABELS[entry.outcome] || { label: entry.outcome, cls: 'tag' };
}
