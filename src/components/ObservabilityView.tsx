import { Fragment, useEffect, useMemo, useState } from 'react';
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

function describeAuditOutcome(entry: AuditRpcEvent): string {
  if (entry.method === 'downstream/circuit_open') return '连续失败触发熔断，后续请求会暂时停止转发。';
  if (entry.method === 'downstream/circuit_half_open') return '熔断器正在进行恢复探测。';
  if (entry.method === 'downstream/recovered') return '下游服务已通过健康检查。';
  if (entry.method === 'downstream/circuit_closed') return '熔断已解除，可以继续转发请求。';
  if (entry.method === 'downstream/restart_attempt') return '网关已尝试重启下游服务。';
  if (entry.method === 'downstream/failure') return '网关检测到下游服务异常，请查看错误信息。';
  switch (entry.outcome) {
    case 'ok': return '请求已完成。';
    case 'trusted': return '网关已按信任规则处理请求。';
    case 'redacted': return '请求已完成，网关对敏感内容做了脱敏处理。';
    case 'blocked': return '网关记录了拦截，具体原因请查看错误信息。';
    case 'pending_approval': return '请求正在等待审批，尚未完成执行。';
    case 'error': return '请求执行失败，请结合下方错误信息和摘要排查。';
    default: return '查看 RPC、路由目标与摘要以了解本次调用。';
  }
}

export function ObservabilityView({ state, liveTick, onToast, onCopy }: ObservabilityViewProps) {
  const [hostFilter, setHostFilter] = useState<string>('');
  const [outcomeFilter, setOutcomeFilter] = useState<string>('all');
  const [toolFilter, setToolFilter] = useState<string>('');
  const [serverFilter, setServerFilter] = useState('');
  const [searchFilter, setSearchFilter] = useState<string>('');
  const [timeRange, setTimeRange] = useState<TimeRangePreset>('all');
  const [result, setResult] = useState<{
    query: unknown;
    data?: AuditQueryResponse;
    from?: string;
    error?: string;
  } | null>(null);
  const [retry, setRetry] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const activeFilterCount = [
    Boolean(hostFilter),
    outcomeFilter !== 'all',
    Boolean(toolFilter.trim()),
    Boolean(serverFilter.trim()),
    Boolean(searchFilter.trim()),
    timeRange !== 'all',
  ].filter(Boolean).length;

  const resetFilters = () => {
    setHostFilter('');
    setOutcomeFilter('all');
    setToolFilter('');
    setServerFilter('');
    setSearchFilter('');
    setTimeRange('all');
  };

  const queryParams = useMemo(
    () => ({
      host: hostFilter || undefined,
      outcome: outcomeFilter !== 'all' ? outcomeFilter : undefined,
      tool: toolFilter.trim() || undefined,
      q: searchFilter.trim() || undefined,
      server: serverFilter.trim() || undefined,
      timeRange,
      retry,
      showDemo: state.visibility.showDemo,
      showFixtures: state.visibility.showFixtures,
      limit: 120,
    }),
    [hostFilter, outcomeFilter, toolFilter, serverFilter, searchFilter, timeRange, retry, state.visibility.showDemo, state.visibility.showFixtures]
  );

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(async () => {
      const { host, outcome, tool, server, q, limit, timeRange } = queryParams;
      const from = computeFromIso(timeRange);
      try {
        const res = await api.getAuditLogs({ host, outcome, tool, server, q, from, limit });
        if (!active) return;
        setResult({ query: queryParams, from, data: res });
      } catch (err) {
        if (active) setResult({
          query: queryParams,
          error: err instanceof Error ? err.message : '加载审计日志失败',
        });
      }
    }, 100);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [queryParams, liveTick]);

  useEffect(() => {
    setSelectedId(null);
  }, [queryParams]);

  const loading = result?.query !== queryParams;
  const loadError = loading ? undefined : result?.error;
  const currentData = loading ? undefined : result?.data;
  const entries = currentData?.entries ?? [];
  const callers = useMemo(() => filterVisibleCallers(currentData?.callers ?? []), [currentData?.callers]);
  const summary = currentData?.summary ?? {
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
    for (const c of callers) {
      names.add(c.host);
      if (c.bot) names.add(c.bot);
    }
    names.add('gateway');
    if (hostFilter) names.add(hostFilter);
    return Array.from(names);
  }, [state.hosts, callers, hostFilter]);

  const handleExport = (format: 'json' | 'jsonl' | 'csv') => {
    if (!currentData?.total) return;
    const url = api.getAuditExportUrl(format, {
      host: queryParams.host,
      outcome: queryParams.outcome,
      tool: queryParams.tool,
      q: queryParams.q,
      server: queryParams.server,
      from: result?.from,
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
          <span className="lbl">符合筛选的审计记录</span>
          <span className="num">{currentData?.total ?? '—'}</span>
          <span className="sub">
            {state.visibility.showDemo ? '含演示记录' : state.visibility.showFixtures ? '含测试样例' : '真实调用及网关内部事件'}
          </span>
        </div>

        <div className="stat">
          <span className="lbl">已验证路由的 Agent / Bot</span>
          <span className="num">{currentData ? summary.activeCallers : '—'}</span>
          <span className="sub ok">通过网关可观测归因</span>
        </div>

        <div className="stat">
          <span className="lbl">记录状态</span>
          {currentData ? (
            <div className="small" style={{ lineHeight: 1.8 }}>
              完成或已信任 {summary.okCount} · 已脱敏 {summary.redactedCount}<br />
              拦截或熔断 {summary.blockedCount} · 异常 {summary.errorCount} · 待审批 {summary.pendingApprovalCount}
            </div>
          ) : '—'}
          <span className="sub">含网关内部事件</span>
        </div>

        <div className="stat">
          <span className="lbl">审计记录平均耗时</span>
          <span className="num">{currentData ? summary.avgLatencyMs + ' ms' : '—'}</span>
          <span className="sub">含内部事件中的等待时间</span>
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
              {loading ? '正在加载筛选结果…' : loadError ? '审计记录同步失败' : (
                <>符合条件 {currentData?.total ?? 0} 条 · 当前展示 {entries.length} 条</>
              )}
              {(currentData?.total ?? 0) > entries.length ? ' · 导出包含全部匹配记录' : ''}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button type="button" className="btn" disabled={!currentData?.total} onClick={() => handleExport('json')}>
              <ProtoIcon name="download" />
              导出 JSON
            </button>
            <button type="button" className="btn" disabled={!currentData?.total} onClick={() => handleExport('jsonl')}>
              <ProtoIcon name="download" />
              导出 JSONL
            </button>
            <button type="button" className="btn" disabled={!currentData?.total} onClick={() => handleExport('csv')}>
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
            <option value="ok">完成或状态更新</option>
            <option value="trusted">已信任</option>
            <option value="redacted">已完成并脱敏</option>
            <option value="blocked">拦截或熔断</option>
            <option value="pending_approval">待审批</option>
            <option value="error">执行异常</option>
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
            aria-label="按工具或操作过滤"
            placeholder="工具名或操作"
            value={toolFilter}
            onChange={(e) => setToolFilter(e.target.value)}
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--line)', minWidth: 160 }}
          />

          <input
            type="text"
            aria-label="按目标服务过滤"
            placeholder="目标服务"
            value={serverFilter}
            onChange={(e) => setServerFilter(e.target.value)}
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--line)', minWidth: 140 }}
          />

          <input
            type="text"
            aria-label="关键词搜索"
            placeholder="搜 Trace ID、调用方、摘要或错误信息"
            value={searchFilter}
            onChange={(e) => setSearchFilter(e.target.value)}
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--line)', flex: 1, minWidth: 200 }}
          />

          {activeFilterCount > 0 && (
            <button
              type="button"
              className="btn"
              onClick={resetFilters}
            >
              清除 {activeFilterCount} 项筛选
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
                <th className="num">耗时 / 等待</th>
                <th>Trace ID</th>
                <th>详情</th>
              </tr>
            </thead>
            <tbody>
              {loading && entries.length === 0 ? (
                <tr>
                  <td colSpan={8} className="small muted">
                    正在加载审计日志...
                  </td>
                </tr>
              ) : loadError ? (
                <tr>
                  <td colSpan={8} className="small" role="alert">
                    无法加载审计记录。{loadError}{' '}
                    <button type="button" className="btn" onClick={() => setRetry((n) => n + 1)}>重试</button>
                  </td>
                </tr>
              ) : entries.length === 0 ? (
                <tr>
                  <td colSpan={8} className="small muted" style={{ padding: 20, textAlign: 'center' }}>
                    <div>{activeFilterCount ? '没有符合当前条件的记录。' : '当前没有可见的审计记录。通过网关发起调用后，记录会显示在这里。'}</div>
                    {activeFilterCount > 0 && (
                      <button type="button" className="btn" style={{ marginTop: 8 }} onClick={resetFilters}>
                        清除筛选并查看全部记录
                      </button>
                    )}
                  </td>
                </tr>
              ) : (
                entries.map((entry) => {
                  const badge = getAuditOutcomeBadge(entry);
                  const isSelected = selectedEvent?.id === entry.id;
                  return (
                    <Fragment key={entry.id}>
                      <tr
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
                            {entry.origin === 'demo' && <span className="tag warn">演示</span>}
                            {entry.origin === 'fixture' && <span className="tag warn">测试样例</span>}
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
                        <td className="num mono small">
                          {entry.method.startsWith('downstream/')
                            ? entry.latencyMs > 0 ? entry.latencyMs + ' ms 等待' : '—'
                            : entry.latencyMs + ' ms'}
                        </td>
                        <td className="mono small muted">{(entry.correlationId || entry.id).slice(0, 8)}</td>
                        <td>
                          <button
                            type="button"
                            className="btn"
                            id={isSelected ? 'audit-detail-trigger' : undefined}
                            aria-expanded={isSelected}
                            aria-controls={isSelected ? 'a-detail' : undefined}
                            onClick={(event) => {
                              event.stopPropagation();
                              setSelectedId(isSelected ? null : entry.id);
                            }}
                          >
                            {isSelected ? '收起详情' : '查看详情'}
                          </button>
                        </td>
                      </tr>
                      {isSelected && (
                        <tr>
                          <td colSpan={8}>
                            <AuditDetails
                              entry={entry}
                              onCopy={onCopy}
                              onClose={() => {
                                document.getElementById('audit-detail-trigger')?.focus();
                                setSelectedId(null);
                              }}
                            />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

    </>
  );
}

function AuditDetails({ entry, onCopy, onClose }: {
  entry: AuditRpcEvent;
  onCopy: ObservabilityViewProps['onCopy'];
  onClose: () => void;
}) {
  const badge = getAuditOutcomeBadge(entry);
  const healthError = entry.method.startsWith('downstream/') ? entry.responsePayload?.error : undefined;
  const errorMessage = entry.errorMessage || (typeof healthError === 'string' ? healthError : undefined);

  return (
    <section className="box" id="a-detail" aria-label="调用详情">
      <div className="box-h">
        <div>
          <h3>调用详情 · {entry.toolName || entry.method}</h3>
          <span className="hint mono">
            Trace ID {entry.correlationId || entry.id} · {formatDateTime(entry.timestamp)}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button
            type="button"
            className="btn"
            onClick={() => onCopy(entry.correlationId || entry.id, 'Trace ID')}
          >
            <ProtoIcon name="copy" />
            复制 Trace ID
          </button>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
      <div className="box-b" style={{ display: 'grid', gap: 12 }}>
        <div className="flash" style={{ borderColor: 'var(--line)' }}>
          <span className={badge.cls}>
            {badge.label}
          </span>
          <span className="small">{describeAuditOutcome(entry)}</span>
        </div>
        <div className="grid-2">
          <div className="stat">
            <span className="lbl">调用归因</span>
            <div className="small" style={{ marginTop: 4 }}>
              宿主 <b>{formatAuditHostLabel(entry.host, true)}</b>
              {entry.bot ? ` · Bot ${entry.bot}` : ''}
              {entry.clientName ? ` · 客户端 ${entry.clientName}` : ''}
            </div>
            <div className="small muted mono" style={{ marginTop: 4 }}>
              传输 {entry.transport || '-'} · 会话 {entry.sessionId || '-'}
            </div>
          </div>
          <div className="stat">
            <span className="lbl">路由目标</span>
            <div className="small" style={{ marginTop: 4 }}>
              RPC <span className="mono">{entry.rpcMethod || entry.method}</span>
              {entry.metaTool ? ` · 网关入口 ${entry.metaTool}` : ''}
            </div>
            <div className="small muted mono" style={{ marginTop: 4 }}>
              目标服务 {entry.targetServer || '未记录'} · 工具 {entry.toolName || '未记录'}
            </div>
          </div>
        </div>

        {errorMessage && (
          <div className="flash bad">
            <ProtoIcon name="alert" />
            <div className="t">
              <b>错误信息（已脱敏）</b>
              <span className="mono small">{errorMessage}</span>
            </div>
          </div>
        )}

        {entry.requestSummary && (
          <div>
            <div className="small muted" style={{ marginBottom: 4 }}>
              请求摘要（已脱敏）
            </div>
            <pre className="mono small" style={{ margin: 0, padding: 10, background: 'var(--subtle)', borderRadius: 6, overflowX: 'auto' }}>
              {entry.requestSummary}
            </pre>
          </div>
        )}

        {entry.responseSummary && (
          <div>
            <div className="small muted" style={{ marginBottom: 4 }}>
              响应摘要（已脱敏）
            </div>
            <pre className="mono small" style={{ margin: 0, padding: 10, background: 'var(--subtle)', borderRadius: 6, overflowX: 'auto' }}>
              {entry.responseSummary}
            </pre>
          </div>
        )}

        <details className="more">
          <summary className="small">查看已记录的脱敏 JSON</summary>
          <div className="inner" style={{ display: 'grid', gap: 8 }}>
            <pre className="mono small" style={{ margin: 0, padding: 10, background: 'var(--subtle)', borderRadius: 6, overflowX: 'auto' }}>
              {JSON.stringify(
                {
                  requestPayload: entry.requestPayload,
                  responsePayload: entry.responsePayload,
                },
                null,
                2
              )}
            </pre>
          </div>
        </details>
      </div>
    </section>
  );
}
