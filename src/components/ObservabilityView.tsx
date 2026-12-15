import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AuditAgentSummary, AuditQueryResponse, AuditRpcEvent, GatewayStateSnapshot } from '../types/toolbox';
import { api } from '../lib/api';
import { ProtoIcon } from './ProtoIcon';
import {
  filterVisibleCallers,
  formatAuditHostLabel,
  getAuditOutcomeBadge,
  isInternalGatewayHost,
} from './observabilityHelpers';

interface ObservabilityViewProps {
  state: GatewayStateSnapshot;
  liveTick: number;
  onToast: (msg: string) => void;
  onCopy: (text: string, label: string) => void;
}

type TimeRangePreset = '15m' | '1h' | '24h' | 'all';

function formatTime(isoOrDisplay: string): string {
  const ms = Date.parse(isoOrDisplay);
  if (!Number.isFinite(ms)) return isoOrDisplay;
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });
}

function formatDateTime(isoOrDisplay: string): string {
  const ms = Date.parse(isoOrDisplay);
  if (!Number.isFinite(ms)) return isoOrDisplay;
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

function computeFromIso(preset: TimeRangePreset): string | undefined {
  if (preset === 'all') return undefined;
  const minutes = preset === '15m' ? 15 : preset === '1h' ? 60 : 24 * 60;
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

export function ObservabilityView({ state, liveTick, onToast, onCopy }: ObservabilityViewProps) {
  const [hostFilter, setHostFilter] = useState<string>('');
  const [outcomeFilter, setOutcomeFilter] = useState<string>('all');
  const [toolFilter, setToolFilter] = useState<string>('');
  const [searchFilter, setSearchFilter] = useState<string>('');
  const [timeRange, setTimeRange] = useState<TimeRangePreset>('all');
  const [data, setData] = useState<AuditQueryResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const queryParams = useMemo(
    () => ({
      host: hostFilter || undefined,
      outcome: outcomeFilter !== 'all' ? outcomeFilter : undefined,
      tool: toolFilter.trim() || undefined,
      q: searchFilter.trim() || undefined,
      from: computeFromIso(timeRange),
      limit: 120,
    }),
    [hostFilter, outcomeFilter, toolFilter, searchFilter, timeRange]
  );

  const fetchAudit = useCallback(async () => {
    try {
      const res = await api.getAuditLogs(queryParams);
      setData(res);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '加载审计日志失败');
    } finally {
      setLoading(false);
    }
  }, [queryParams, onToast]);

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      if (active) void fetchAudit();
    }, 80);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [fetchAudit, liveTick, state.visibility.showDemo]);

  const entries = data?.entries ?? [];
  const callers = useMemo(() => filterVisibleCallers(data?.callers ?? []), [data?.callers]);
  const summary = data?.summary ?? {
    totalCalls: 0,
    okCount: 0,
    blockedCount: 0,
    errorCount: 0,
    redactedCount: 0,
    pendingApprovalCount: 0,
    activeCallers: 0,
    avgLatencyMs: 0,
  };

  const selectedEvent: AuditRpcEvent | null = useMemo(() => {
    if (!entries.length) return null;
    if (selectedId) {
      const found = entries.find((e) => e.id === selectedId);
      if (found) return found;
    }
    return null;
  }, [entries, selectedId]);

  const hostOptions = useMemo(() => {
    const names = new Set<string>();
    for (const h of state.hosts) names.add(h.name);
    for (const c of callers) names.add(c.host);
    if (entries.some((e) => isInternalGatewayHost(e.host)) || isInternalGatewayHost(hostFilter)) {
      names.add('gateway');
    }
    return Array.from(names);
  }, [state.hosts, callers, entries, hostFilter]);

  const handleExport = (format: 'json' | 'jsonl' | 'csv') => {
    const url = api.getAuditExportUrl(format, {
      host: queryParams.host,
      outcome: queryParams.outcome,
      tool: queryParams.tool,
      q: queryParams.q,
      from: queryParams.from,
    });
    const link = document.createElement('a');
    link.href = url;
    link.download = `agent-toolbox-audit.${format}`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    onToast(`正在导出 ${format.toUpperCase()} 审计日志`);
  };

  const handleCallerClick = (caller: AuditAgentSummary) => {
    const target = caller.bot || caller.host;
    setHostFilter((prev) => (prev === target ? '' : target));
  };

  return (
    <>
      {/* KPI Summary */}
      <div className="stats od-grid" id="a-stats">
        <div className="stat">
          <span className="lbl">网关审计调用总数</span>
          <span className="num">{data?.total ?? 0}</span>
          <span className="sub">
            {state.visibility.showDemo ? '含演示流量（已标记来源）' : '仅真实网关调用'}
          </span>
        </div>

        <div className="stat">
          <span className="lbl">已验证路由的 Agent / Bot</span>
          <span className="num">{summary.activeCallers}</span>
          <span className="sub ok">通过网关可观测归因</span>
        </div>

        <div className="stat">
          <span className="lbl">成功 / 脱敏 / 拦截</span>
          <span className="num">
            {summary.okCount} / {summary.redactedCount} / {summary.blockedCount + summary.errorCount}
          </span>
          <span className={`sub ${summary.blockedCount + summary.errorCount > 0 ? 'bad' : 'ok'}`}>
            拦截 {summary.blockedCount} · 异常 {summary.errorCount}
          </span>
        </div>

        <div className="stat">
          <span className="lbl">平均调用延迟</span>
          <span className="num">{summary.avgLatencyMs} ms</span>
          <span className="sub">本地持久化保留最新 2000 条</span>
        </div>
      </div>

      {/* Agent/Host Activity & Routing Proof */}
      <section className="box" id="a-callers">
        <div className="box-h">
          <h2>Agent / Host 路由验证与活跃度</h2>
          <span className="hint">一眼确认各 Agent / Bot 是否实际经过 Agent-Toolbox 路由，点击卡片可按调用方过滤日志</span>
        </div>
        <div className="box-b">
          {callers.length === 0 ? (
            <div className="small muted">
              暂无符合当前筛选条件的 Agent 调用记录。当 Codex、Claude Code 或其他 Agent 通过 stdio / HTTP / SSE 调用网关时，这里会立即显示路由证明。
            </div>
          ) : (
            <div className="grid-2">
              {callers.map((caller) => {
                const filterTarget = caller.bot || caller.host;
                const active = hostFilter === filterTarget;
                return (
                  <button
                    key={caller.callerKey}
                    type="button"
                    className="stat"
                    style={{
                      textAlign: 'left',
                      cursor: 'pointer',
                      borderColor: active ? 'var(--link)' : undefined,
                      background: active ? 'var(--link-soft)' : undefined,
                    }}
                    onClick={() => handleCallerClick(caller)}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <ProtoIcon name="dot" />
                        <b>{caller.host}</b>
                        {caller.bot && <span className="tag info">bot: {caller.bot}</span>}
                        {caller.clientName && caller.clientName !== caller.host && (
                          <span className="tag">{caller.clientName}</span>
                        )}
                        {caller.transport && <span className="tag">{caller.transport}</span>}
                      </div>
                      <span className="tag ok">已路由</span>
                    </div>

                    <div className="small muted" style={{ marginTop: 6 }}>
                      调用 <b>{caller.totalCalls}</b> 次 · 成功 {caller.okCount}
                      {caller.redactedCount > 0 ? ` · 脱敏 ${caller.redactedCount}` : ''}
                      {caller.blockedCount > 0 ? ` · 拦截 ${caller.blockedCount}` : ''}
                      {caller.errorCount > 0 ? ` · 异常 ${caller.errorCount}` : ''}
                      {' · '}均耗 {caller.avgLatencyMs}ms
                    </div>

                    <div className="small muted" style={{ marginTop: 4 }}>
                      最近调用: <span className="mono">{formatDateTime(caller.lastSeenAt)}</span>
                      {caller.lastToolName ? (
                        <>
                          {' · '}最近工具: <span className="mono">{caller.lastToolName}</span>
                        </>
                      ) : null}
                    </div>

                    {caller.recentTools.length > 0 && (
                      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 6 }}>
                        {caller.recentTools.map((tool) => (
                          <span key={tool} className="tag mono">
                            {tool}
                          </span>
                        ))}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Structured Audit Log Table & Filters */}
      <section className="box" id="a-logs">
        <div className="box-h">
          <div>
            <h2>结构化调用审计日志</h2>
            <span className="hint">
              实时同步 · 共 {data?.total ?? 0} 条{entries.length < (data?.total ?? 0) ? `（当前显示最新 ${entries.length} 条）` : ''}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button type="button" className="btn" onClick={() => handleExport('json')}>
              <ProtoIcon name="download" />
              导出 JSON
            </button>
            <button type="button" className="btn" onClick={() => handleExport('jsonl')}>
              <ProtoIcon name="download" />
              导出 JSONL
            </button>
            <button type="button" className="btn" onClick={() => handleExport('csv')}>
              <ProtoIcon name="download" />
              导出 CSV
            </button>
          </div>
        </div>

        <div className="box-b" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', borderBottom: '1px solid var(--line)' }}>
          <select
            aria-label="按调用方过滤"
            value={hostFilter}
            onChange={(e) => setHostFilter(e.target.value)}
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--line)' }}
          >
            <option value="">全部 Agent / Host</option>
            {hostOptions.map((h) => (
              <option key={h} value={h}>
                {formatAuditHostLabel(h, true)}
              </option>
            ))}
          </select>

          <select
            aria-label="按结果过滤"
            value={outcomeFilter}
            onChange={(e) => setOutcomeFilter(e.target.value)}
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--line)' }}
          >
            <option value="all">全部结果</option>
            <option value="ok">成功 (ok)</option>
            <option value="redacted">已脱敏 (redacted)</option>
            <option value="blocked">已拦截 (blocked)</option>
            <option value="pending_approval">待审批 (pending_approval)</option>
            <option value="error">异常 (error)</option>
          </select>

          <select
            aria-label="按时间范围过滤"
            value={timeRange}
            onChange={(e) => setTimeRange(e.target.value as TimeRangePreset)}
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--line)' }}
          >
            <option value="all">全部时间</option>
            <option value="15m">最近 15 分钟</option>
            <option value="1h">最近 1 小时</option>
            <option value="24h">最近 24 小时</option>
          </select>

          <input
            type="text"
            aria-label="按工具或服务器过滤"
            placeholder="工具 / Server 名..."
            value={toolFilter}
            onChange={(e) => setToolFilter(e.target.value)}
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--line)', minWidth: 160 }}
          />

          <input
            type="text"
            aria-label="关键词搜索"
            placeholder="搜索 traceId / 摘要 / 关键字..."
            value={searchFilter}
            onChange={(e) => setSearchFilter(e.target.value)}
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--line)', flex: 1, minWidth: 200 }}
          />

          {(hostFilter || outcomeFilter !== 'all' || toolFilter || searchFilter || timeRange !== 'all') && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                setHostFilter('');
                setOutcomeFilter('all');
                setToolFilter('');
                setSearchFilter('');
                setTimeRange('all');
              }}
            >
              重置筛选
            </button>
          )}
        </div>

        <div className="tbl-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th>时间</th>
                <th>调用方 (Host / Bot)</th>
                <th>传输</th>
                <th>工具 / 操作</th>
                <th>结果</th>
                <th className="num">延迟</th>
                <th>Trace ID</th>
              </tr>
            </thead>
            <tbody>
              {loading && entries.length === 0 ? (
                <tr>
                  <td colSpan={7} className="small muted">
                    正在加载审计日志...
                  </td>
                </tr>
              ) : entries.length === 0 ? (
                <tr>
                  <td colSpan={7} className="small muted">
                    暂无匹配的审计记录。
                  </td>
                </tr>
              ) : (
                entries.map((entry) => {
                  const badge = getAuditOutcomeBadge(entry);
                  const isSelected = selectedEvent?.id === entry.id;
                  return (
                    <tr
                      key={entry.id}
                      className="pick"
                      aria-selected={isSelected}
                      onClick={() => setSelectedId((prev) => (prev === entry.id ? null : entry.id))}
                    >
                      <td className="mono small" title={formatDateTime(entry.timestamp)}>
                        {formatTime(entry.timestamp)}
                      </td>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          {isInternalGatewayHost(entry.host) ? (
                            <span className="tag" title="gateway">
                              {formatAuditHostLabel(entry.host)}
                            </span>
                          ) : (
                            <b>{entry.host}</b>
                          )}
                          {entry.bot && <span className="tag info">{entry.bot}</span>}
                          {entry.origin === 'demo' && <span className="tag warn">demo</span>}
                        </div>
                      </td>
                      <td className="mono small">{entry.transport || '-'}</td>
                      <td>
                        <div className="mono small">
                          {entry.targetServer ? <span className="muted">{entry.targetServer} / </span> : null}
                          <b>{entry.toolName || entry.method}</b>
                        </div>
                        {entry.metaTool && entry.metaTool !== entry.toolName && (
                          <div className="small muted mono">via {entry.metaTool}</div>
                        )}
                      </td>
                      <td>
                        <span className={badge.cls}>{badge.label}</span>
                      </td>
                      <td className="num mono small">{entry.latencyMs}ms</td>
                      <td className="mono small muted">{(entry.correlationId || entry.id).slice(0, 8)}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Expandable Structured Detail Drawer */}
      {selectedEvent && (
        <section className="box" id="a-detail">
          <div className="box-h">
            <div>
              <h2>调用详情 · {selectedEvent.toolName || selectedEvent.method}</h2>
              <span className="hint mono">
                traceId: {selectedEvent.correlationId || selectedEvent.id} · {formatDateTime(selectedEvent.timestamp)}
              </span>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="btn"
                onClick={() => onCopy(selectedEvent.correlationId || selectedEvent.id, 'Trace ID')}
              >
                <ProtoIcon name="copy" />
                复制 Trace ID
              </button>
              <button type="button" className="btn" onClick={() => setSelectedId(null)}>
                关闭
              </button>
            </div>
          </div>
          <div className="box-b" style={{ display: 'grid', gap: 12 }}>
            <div className="grid-2">
              <div className="stat">
                <span className="lbl">调用归因</span>
                <div className="small" style={{ marginTop: 4 }}>
                  Host: <b>{formatAuditHostLabel(selectedEvent.host, true)}</b>
                  {selectedEvent.bot ? ` · Bot: ${selectedEvent.bot}` : ''}
                  {selectedEvent.clientName ? ` · Client: ${selectedEvent.clientName}` : ''}
                </div>
                <div className="small muted mono" style={{ marginTop: 4 }}>
                  Transport: {selectedEvent.transport || '-'} · Session: {selectedEvent.sessionId || '-'}
                </div>
              </div>
              <div className="stat">
                <span className="lbl">路由目标与结果</span>
                <div className="small" style={{ marginTop: 4 }}>
                  RPC: <span className="mono">{selectedEvent.rpcMethod || selectedEvent.method}</span>
                  {selectedEvent.metaTool ? ` · Meta: ${selectedEvent.metaTool}` : ''}
                </div>
                <div className="small muted mono" style={{ marginTop: 4 }}>
                  Server: {selectedEvent.targetServer || '-'} · Tool: {selectedEvent.toolName || '-'} · {selectedEvent.latencyMs}ms
                </div>
              </div>
            </div>

            {selectedEvent.errorMessage && (
              <div className="flash bad">
                <ProtoIcon name="alert" />
                <div className="t">
                  <b>错误信息（已脱敏）</b>
                  <span className="mono small">{selectedEvent.errorMessage}</span>
                </div>
              </div>
            )}

            {selectedEvent.requestSummary && (
              <div>
                <div className="small muted" style={{ marginBottom: 4 }}>
                  请求摘要（已脱敏）
                </div>
                <pre className="mono small" style={{ margin: 0, padding: 10, background: 'var(--subtle)', borderRadius: 6, overflowX: 'auto' }}>
                  {selectedEvent.requestSummary}
                </pre>
              </div>
            )}

            {selectedEvent.responseSummary && (
              <div>
                <div className="small muted" style={{ marginBottom: 4 }}>
                  响应摘要（已脱敏）
                </div>
                <pre className="mono small" style={{ margin: 0, padding: 10, background: 'var(--subtle)', borderRadius: 6, overflowX: 'auto' }}>
                  {selectedEvent.responseSummary}
                </pre>
              </div>
            )}

            <details className="more">
              <summary className="small">查看完整脱敏 JSON Payload</summary>
              <div className="inner" style={{ display: 'grid', gap: 8 }}>
                <pre className="mono small" style={{ margin: 0, padding: 10, background: 'var(--subtle)', borderRadius: 6, overflowX: 'auto' }}>
                  {JSON.stringify(
                    {
                      requestPayload: selectedEvent.requestPayload,
                      responsePayload: selectedEvent.responsePayload,
                    },
                    null,
                    2
                  )}
                </pre>
              </div>
            </details>
          </div>
        </section>
      )}
    </>
  );
}
