import { Fragment, useEffect, useMemo, useState } from 'react';
import type { AuditAgentSummary, AuditQueryResponse, AuditRpcEvent, GatewayStateSnapshot } from '../types/toolbox';
import { api } from '../lib/api';
import {
  AUDIT_CATEGORY_META,
  AUDIT_CATEGORY_ORDER,
  classifyAuditEvent,
  type AuditCapabilityCategory,
  type AuditScope,
} from '../lib/auditClassification';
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
  const [scopeFilter, setScopeFilter] = useState<AuditScope>('business');
  const [botFilter, setBotFilter] = useState<string>('');
  const [hostFilter, setHostFilter] = useState<string>('');
  const [serverFilter, setServerFilter] = useState<string>('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [outcomeFilter, setOutcomeFilter] = useState<string>('all');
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
    scopeFilter !== 'business',
    Boolean(botFilter),
    Boolean(hostFilter),
    Boolean(serverFilter),
    categoryFilter !== 'all',
    outcomeFilter !== 'all',
    Boolean(searchFilter.trim()),
    timeRange !== 'all',
  ].filter(Boolean).length;

  const resetFilters = () => {
    setScopeFilter('business');
    setBotFilter('');
    setHostFilter('');
    setServerFilter('');
    setCategoryFilter('all');
    setOutcomeFilter('all');
    setSearchFilter('');
    setTimeRange('all');
  };

  const queryParams = useMemo(
    () => ({
      scope: scopeFilter,
      bot: botFilter || undefined,
      host: hostFilter || undefined,
      server: serverFilter || undefined,
      category: categoryFilter !== 'all' ? categoryFilter : undefined,
      outcome: outcomeFilter !== 'all' ? outcomeFilter : undefined,
      q: searchFilter.trim() || undefined,
      timeRange,
      retry,
      showDemo: state.visibility.showDemo,
      showFixtures: state.visibility.showFixtures,
      limit: 120,
    }),
    [
      scopeFilter,
      botFilter,
      hostFilter,
      serverFilter,
      categoryFilter,
      outcomeFilter,
      searchFilter,
      timeRange,
      retry,
      state.visibility.showDemo,
      state.visibility.showFixtures,
    ]
  );

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(async () => {
      const { scope, bot, host, server, category, outcome, q, limit, timeRange: range } = queryParams;
      const from = computeFromIso(range);
      try {
        const res = await api.getAuditLogs({ scope, bot, host, server, category, outcome, q, from, limit });
        if (!active) return;
        setResult({ query: queryParams, from, data: res });
      } catch (err) {
        if (active) {
          setResult({
            query: queryParams,
            error: err instanceof Error ? err.message : '加载审计日志失败',
          });
        }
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
  const facets = currentData?.facets;
  const summary = currentData?.summary ?? {
    totalCalls: 0,
    businessCalls: 0,
    protocolCalls: 0,
    gatewayEvents: 0,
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

  const botOptions = useMemo(() => {
    const names = new Set<string>(facets?.bots ?? []);
    for (const c of callers) {
      if (c.bot) names.add(c.bot);
    }
    if (botFilter) names.add(botFilter);
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [facets?.bots, callers, botFilter]);

  const serverOptions = useMemo(() => {
    const names = new Set<string>(facets?.servers ?? []);
    for (const s of state.servers) names.add(s.id);
    if (serverFilter) names.add(serverFilter);
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [facets?.servers, state.servers, serverFilter]);

  const categoryOptions = useMemo(() => {
    const countMap = new Map<string, number>();
    for (const item of facets?.categories ?? []) {
      countMap.set(item.key, item.count);
    }
    return AUDIT_CATEGORY_ORDER.map((key) => ({
      key,
      label: AUDIT_CATEGORY_META[key].label,
      count: countMap.get(key) ?? 0,
    }));
  }, [facets?.categories]);

  const handleExport = (format: 'json' | 'jsonl' | 'csv') => {
    if (!currentData?.total) return;
    const url = api.getAuditExportUrl(format, {
      scope: queryParams.scope,
      bot: queryParams.bot,
      host: queryParams.host,
      server: queryParams.server,
      category: queryParams.category,
      outcome: queryParams.outcome,
      q: queryParams.q,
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
    if (caller.bot) {
      setHostFilter('');
      setBotFilter((prev) => (prev === caller.bot ? '' : caller.bot!));
    } else {
      setBotFilter('');
      setHostFilter((prev) => (prev === caller.host ? '' : caller.host));
    }
  };

  const hiddenProtocolCount = scopeFilter === 'business' ? (facets?.counts.protocol ?? 0) : 0;

  return (
    <>
      {/* KPI Summary */}
      <div className="stats od-grid" id="a-stats">
        <div className="stat">
          <span className="lbl">符合筛选的审计记录</span>
          <span className="num">{currentData?.total ?? '—'}</span>
          <span className="sub">
            {scopeFilter === 'business'
              ? `业务 ${summary.businessCalls} · 已隐藏 ${hiddenProtocolCount} 条协议轮询`
              : `业务 ${summary.businessCalls} · 协议 ${summary.protocolCalls} · 网关 ${summary.gatewayEvents}`}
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
          <h2>Agent / Bot 路由验证与活跃度</h2>
          <span className="hint">区分业务调用与协议轮询，一眼确认各 Bot 是否真正走了 Toolbox 能力，点击卡片可按调用方过滤</span>
        </div>
        <div className="box-b">
          {callers.length === 0 ? (
            <div className="small muted">
              暂无符合当前筛选条件的 Agent 调用记录。当 Codex、Claude Code 或其他 Bot 通过 stdio / HTTP / SSE 调用网关时，这里会立即显示路由证明。
            </div>
          ) : (
            <div className="grid-2">
              {callers.map((caller) => {
                const active = caller.bot ? botFilter === caller.bot : hostFilter === caller.host;
                const hasBusiness = caller.businessCalls > 0;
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
                        <b>{caller.bot || caller.host}</b>
                        {caller.bot && <span className="tag">{caller.host}</span>}
                        {caller.clientName && caller.clientName !== caller.host && (
                          <span className="tag">{caller.clientName}</span>
                        )}
                        {caller.transport && <span className="tag">{caller.transport}</span>}
                      </div>
                      <span className={hasBusiness ? 'tag ok' : 'tag warn'}>
                        {hasBusiness ? `业务调用 ${caller.businessCalls}` : `仅协议轮询 ${caller.protocolCalls}`}
                      </span>
                    </div>

                    <div className="small muted" style={{ marginTop: 6 }}>
                      业务 <b>{caller.businessCalls}</b> 次 · 协议 {caller.protocolCalls} 次 · 成功 {caller.okCount}
                      {caller.redactedCount > 0 ? ` · 脱敏 ${caller.redactedCount}` : ''}
                      {caller.blockedCount > 0 ? ` · 拦截 ${caller.blockedCount}` : ''}
                      {caller.errorCount > 0 ? ` · 异常 ${caller.errorCount}` : ''}
                      {' · '}均耗 {caller.avgLatencyMs}ms
                    </div>

                    <div className="small muted" style={{ marginTop: 4 }}>
                      最近调用: <span className="mono">{formatDateTime(caller.lastSeenAt)}</span>
                      {caller.lastBusinessToolName || caller.lastToolName ? (
                        <>
                          {' · '}{caller.lastBusinessToolName ? '最近业务工具' : '最近协议'}:{' '}
                          <span className="mono">{caller.lastBusinessToolName || caller.lastToolName}</span>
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

        {/* Scope / Denoise Switch + Multi-dimensional Filters */}
        <div className="box-b" style={{ display: 'grid', gap: 10, borderBottom: '1px solid var(--line)' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <div role="group" aria-label="事件范围切换" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn"
                data-scope="business"
                aria-pressed={scopeFilter === 'business'}
                style={scopeFilter === 'business' ? { borderColor: 'var(--link)', background: 'var(--link-soft)', fontWeight: 600 } : undefined}
                onClick={() => setScopeFilter('business')}
              >
                仅看业务调用 ({(facets?.counts.business ?? 0) + (facets?.counts.gateway ?? 0)})
              </button>
              <button
                type="button"
                className="btn"
                data-scope="all"
                aria-pressed={scopeFilter === 'all'}
                style={scopeFilter === 'all' ? { borderColor: 'var(--link)', background: 'var(--link-soft)', fontWeight: 600 } : undefined}
                onClick={() => setScopeFilter('all')}
              >
                包含协议轮询 ({facets?.counts.total ?? 0})
              </button>
              <button
                type="button"
                className="btn"
                data-scope="protocol"
                aria-pressed={scopeFilter === 'protocol'}
                style={scopeFilter === 'protocol' ? { borderColor: 'var(--link)', background: 'var(--link-soft)', fontWeight: 600 } : undefined}
                onClick={() => setScopeFilter('protocol')}
              >
                仅看协议轮询 ({facets?.counts.protocol ?? 0})
              </button>
            </div>

            {activeFilterCount > 0 && (
              <button
                type="button"
                className="btn"
                onClick={resetFilters}
              >
                重置筛选 ({activeFilterCount})
              </button>
            )}
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <select
              aria-label="按 Bot 过滤"
              value={botFilter}
              onChange={(e) => setBotFilter(e.target.value)}
              style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--line)' }}
            >
              <option value="">全部 Bot</option>
              {botOptions.map((b) => (
                <option key={b} value={b}>
                  Bot: {b}
                </option>
              ))}
            </select>

            <select
              aria-label="按目标服务过滤"
              value={serverFilter}
              onChange={(e) => setServerFilter(e.target.value)}
              style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--line)' }}
            >
              <option value="">全部目标服务</option>
              {serverOptions.map((s) => (
                <option key={s} value={s}>
                  {s === 'gateway' ? '网关内部 (gateway)' : s}
                </option>
              ))}
            </select>

            <select
              aria-label="按能力类别过滤"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value as AuditCapabilityCategory | 'all')}
              style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--line)' }}
            >
              <option value="all">全部能力类别</option>
              {categoryOptions.map((cat) => (
                <option key={cat.key} value={cat.key}>
                  {cat.label} ({cat.count})
                </option>
              ))}
            </select>

            <select
              aria-label="按状态过滤"
              value={outcomeFilter}
              onChange={(e) => setOutcomeFilter(e.target.value)}
              style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--line)' }}
            >
              <option value="all">全部状态</option>
              <option value="ok">成功 (ok)</option>
              <option value="redacted">已脱敏 (redacted)</option>
              <option value="blocked">已拦截 (blocked)</option>
              <option value="pending_approval">待审批 (pending_approval)</option>
              <option value="error">异常 (error)</option>
              <option value="trusted">已信任 (trusted)</option>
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
              aria-label="关键词搜索"
              placeholder="搜 Trace ID、工具名、参数/结果摘要、Bot/Host"
              value={searchFilter}
              onChange={(e) => setSearchFilter(e.target.value)}
              style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--line)', flex: 1, minWidth: 220 }}
            />
          </div>
        </div>

        <div className="tbl-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th>时间</th>
                <th>调用方 (Bot / Host)</th>
                <th>能力链路 (类别 → 工具 → 目标服务)</th>
                <th>状态</th>
                <th className="num">耗时</th>
                <th>Trace ID</th>
                <th>详情</th>
              </tr>
            </thead>
            <tbody>
              {loading && entries.length === 0 ? (
                <tr>
                  <td colSpan={7} className="small muted">
                    正在加载审计日志...
                  </td>
                </tr>
              ) : loadError ? (
                <tr>
                  <td colSpan={7} className="small" role="alert">
                    无法加载审计记录。{loadError}{' '}
                    <button type="button" className="btn" onClick={() => setRetry((n) => n + 1)}>重试</button>
                  </td>
                </tr>
              ) : entries.length === 0 ? (
                <tr>
                  <td colSpan={7} className="small muted" style={{ padding: 24, textAlign: 'center' }}>
                    {activeFilterCount > 0 ? (
                      <>
                        <div>没有符合当前组合筛选条件的审计记录。</div>
                        <button type="button" className="btn" style={{ marginTop: 10 }} onClick={resetFilters}>
                          重置筛选并查看业务调用
                        </button>
                      </>
                    ) : scopeFilter === 'business' && (facets?.counts.protocol ?? 0) > 0 ? (
                      <>
                        <div>
                          当前「仅看业务调用」已隐藏 {facets?.counts.protocol} 条协议轮询记录，暂无业务调用记录。
                        </div>
                        <button
                          type="button"
                          className="btn"
                          style={{ marginTop: 10 }}
                          onClick={() => setScopeFilter('all')}
                        >
                          包含协议轮询查看全部记录
                        </button>
                      </>
                    ) : (
                      <div>当前没有可见的审计记录。通过网关发起调用后，记录会显示在这里。</div>
                    )}
                  </td>
                </tr>
              ) : (
                entries.map((entry) => {
                  const badge = getAuditOutcomeBadge(entry);
                  const classified = classifyAuditEvent(entry);
                  const isSelected = selectedEvent?.id === entry.id;
                  const primaryTool = entry.toolName || entry.method;
                  const summaryPreview = entry.errorMessage || entry.requestSummary || entry.responseSummary;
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
                            ) : entry.bot ? (
                              <>
                                <b>{entry.bot}</b>
                                <span className="small muted">{entry.host}</span>
                              </>
                            ) : (
                              <b>{entry.host}</b>
                            )}
                            {entry.transport && <span className="tag mono">{entry.transport}</span>}
                            {entry.origin === 'demo' && <span className="tag warn">演示</span>}
                            {entry.origin === 'fixture' && <span className="tag warn">测试样例</span>}
                          </div>
                        </td>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <span className={classified.categoryMeta.tagClass}>{classified.categoryMeta.label}</span>
                            <b className="mono small">{primaryTool}</b>
                            {entry.targetServer && (
                              <span className="mono small muted">→ {entry.targetServer}</span>
                            )}
                          </div>
                          {(entry.metaTool && entry.metaTool !== primaryTool) || summaryPreview ? (
                            <div
                              className="small muted mono"
                              style={{
                                marginTop: 2,
                                maxWidth: 460,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                              title={summaryPreview}
                            >
                              {entry.metaTool && entry.metaTool !== primaryTool ? `via ${entry.metaTool}` : ''}
                              {entry.metaTool && entry.metaTool !== primaryTool && summaryPreview ? ' · ' : ''}
                              {summaryPreview || ''}
                            </div>
                          ) : null}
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
                          <td colSpan={7}>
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
  const classified = classifyAuditEvent(entry);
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
          <span className={classified.categoryMeta.tagClass}>{classified.categoryMeta.label}</span>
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
