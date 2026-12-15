import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ExposureMode,
  GatewayStateSnapshot,
  HostScope,
  McpServerSourceType,
  MiddlewareId,
  MiddlewareRule,
  SkillHostOrigin,
  SkillSourceType,
  TransportProtocol,
} from './types/toolbox';
import { api } from './lib/api';
import { ProtoIcon, type ProtoIconName } from './components/ProtoIcon';
import { OverviewView } from './components/OverviewView';
import { GatewayView } from './components/GatewayView';
import { ImportAssistant } from './components/ImportAssistant';
import { SkillsView } from './components/SkillsView';
import { KnowledgeView } from './components/KnowledgeView';
import { VaultView } from './components/VaultView';
import { SyncVaultView } from './components/SyncVaultView';
import { SandboxDocsView } from './components/SandboxDocsView';
import { ObservabilityView } from './components/ObservabilityView';
import { ConsoleLoginView } from './components/ConsoleLoginView';

type ViewId = 'home' | 'gateway' | 'skills' | 'kb' | 'vault' | 'audit' | 'sync' | 'sandbox';

const VIEWS: Array<{ id: Exclude<ViewId, 'sync'>; name: string; ic: ProtoIconName }> = [
  { id: 'home', name: '总览', ic: 'home' },
  { id: 'gateway', name: 'MCP 网关与安全', ic: 'server' },
  { id: 'skills', name: 'Skill 中心', ic: 'puzzle' },
  { id: 'kb', name: '知识库 RAG', ic: 'book' },
  { id: 'vault', name: '密钥管理', ic: 'key' },
  { id: 'audit', name: '调用审计', ic: 'inbox' },
  { id: 'sandbox', name: 'JSON-RPC 沙箱与报告', ic: 'terminal' },
];

export default function App() {
  const gatewayOrigin = window.location.origin;
  const [view, setView] = useState<ViewId>('home');
  const [sandboxTab, setSandboxTab] = useState<'sim' | 'report'>('sim');
  const [state, setState] = useState<GatewayStateSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [authRequired, setAuthRequired] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [activeAnchor, setActiveAnchor] = useState<string>('h-alert');
  const [liveTick, setLiveTick] = useState<number>(0);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const getSections = useCallback(
    (v: ViewId): Array<[string, string]> => {
      switch (v) {
        case 'home':
          return [
            ['h-alert', '需要处理'],
            ['h-stats', '关键数字'],
            ['h-topo', '连接关系'],
            ['h-pipe', '安全防线'],
            ['h-hosts', '接入与权限'],
          ];
        case 'gateway':
          return [
            ['g-alert', 'Quarantine 隔离审查'],
            ['g-list', 'MCP Server 列表'],
          ];
        case 'skills':
          return [
            ['s-list', 'Skill 列表'],
            ['s-detail', 'Skill 详情'],
          ];
        case 'kb':
          return [
            ['k-health', '健康状况'],
            ['k-analytics', '索引与缓存分析'],
            ['k-search', '统一检索'],
            ['k-pool', '知识库与 Memory'],
          ];
        case 'vault':
          return [
            ['v-alert', '缺失提醒'],
            ['v-list', '密钥保险箱'],
          ];
        case 'audit':
          return [
            ['a-stats', '调用概览'],
            ['a-callers', 'Agent 路由证明'],
            ['a-logs', '结构化审计日志'],
          ];
        case 'sync':
          return [
            ['y-check', '同步前检查'],
            ['y-files', '变更内容'],
            ['y-auth', '同步凭据'],
          ];
        case 'sandbox':
          return [['x-main', sandboxTab === 'sim' ? 'JSON-RPC 沙箱' : '报告正文']];
      }
    },
    [sandboxTab]
  );

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(null), 2600);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const requireLogin = () => {
      setAuthRequired(true);
      setState(null);
      setError(null);
    };
    window.addEventListener('console-auth-required', requireLogin);
    return () => window.removeEventListener('console-auth-required', requireLogin);
  }, []);

  const loadState = useCallback(async () => {
    try {
      setError(null);
      const data = await api.getState();
      setAuthRequired(false);
      setState(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法连接本地网关服务');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadState();
  }, [loadState]);

  const isAuthenticated = Boolean(state) && !authRequired;

  useEffect(() => {
    if (!isAuthenticated) return;
    const es = new EventSource('/api/v1/events');
    let refreshTimer: number | undefined;
    const refresh = () => {
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        refreshTimer = undefined;
        setLiveTick((tick) => tick + 1);
        api
          .getState()
          .then(setState)
          .catch(() => {});
      }, 150);
    };
    const eventNames = [
      'quarantine.detected',
      'quarantine.resolved',
      'server.added',
      'server.updated',
      'server.deleted',
      'host.added',
      'host.deleted',
      'host.scope_changed',
      'host.heartbeat',
      'rpc.executed',
      'skill.mounted',
      'skill.unmounted',
      'skill.created',
      'skill.updated',
      'kb.doc_added',
      'kb.doc_updated',
      'kb.doc_deleted',
      'kb.memory_added',
      'kb.memory_updated',
      'kb.memory_deleted',
      'kb.rebuilt',
      'hitl.pending',
      'hitl.resolved',
      'vault.updated',
      'vault.deleted',
      'sync.pushed',
      'sync.config_updated',
      'settings.changed',
    ];
    eventNames.forEach((ev) => es.addEventListener(ev, refresh));
    return () => {
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      es.close();
    };
  }, [isAuthenticated]);

  const navigate = (next: ViewId) => {
    setView(next);
    const secs = getSections(next);
    setActiveAnchor(secs[0]?.[0] || '');
    window.scrollTo(0, 0);
    requestAnimationFrame(() => {
      const h = document.getElementById('pageTitle');
      if (h) h.focus({ preventScroll: true });
    });
  };

  const jumpToSection = (id: string) => {
    setActiveAnchor(id);
    const el = document.getElementById(id);
    if (el) {
      const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      el.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
      el.setAttribute('tabindex', '-1');
      el.focus({ preventScroll: true });
    }
  };

  const handleCopy = (text: string, label: string) => {
    try {
      if (navigator.clipboard) navigator.clipboard.writeText(text).catch(() => {});
    } catch {
      // Clipboard may be restricted in preview iframes
    }
    showToast(`已复制${label}`);
  };

  /* ---------- Action Handlers Wired to Real Backend REST APIs ---------- */
  const handleToggleMiddleware = async (rule: MiddlewareRule, nextEnabled: boolean) => {
    const next = await api.toggleMiddleware(rule.id, nextEnabled);
    setState(next);
    showToast(`${rule.name}${nextEnabled ? ' 已开启' : ' 已关闭'}`);
  };

  const handleUpdateMiddlewareConfig = async (
    id: MiddlewareId,
    config: { maxTokensPerTurn?: number }
  ) => {
    const next = await api.updateMiddlewareConfig(id, config);
    setState(next);
    if (typeof config.maxTokensPerTurn === 'number') {
      showToast(`Token 预算上限已调整为 ${config.maxTokensPerTurn.toLocaleString('en-US')} / 轮`);
    }
  };

  const handleChangeHostScope = async (hostId: string, scope: HostScope) => {
    const next = await api.updateHostScope(hostId, scope);
    setState(next);
    showToast('已更新宿主权限策略');
  };

  const handleAddHost = async (payload: {
    name: string;
    scope: HostScope;
    transport?: 'stdio' | 'sse';
  }) => {
    const res = await api.addHost(payload);
    setState(res.data);
    showToast(`已新增自定义宿主：${payload.name}`);
    return res.hostId;
  };

  const handleDeleteHost = async (hostId: string, hostName: string) => {
    const next = await api.deleteHost(hostId);
    setState(next);
    showToast(`已移除自定义宿主：${hostName}`);
  };

  const handleUpdateTool = async (
    toolName: string,
    patch: { mode?: ExposureMode; hitl?: boolean },
    estimatedTokens?: number
  ) => {
    const next = await api.updateTool(toolName, patch);
    setState(next);
    if (patch.mode) {
      const tokText = typeof estimatedTokens === 'number' ? estimatedTokens : '';
      showToast(
        `${toolName}${patch.mode === 'pinned' ? ` 改为 Pinned（+${tokText} Token / 轮）` : ` 改为 Lazy（-${tokText} Token / 轮）`}`
      );
    } else if (typeof patch.hitl === 'boolean') {
      showToast(patch.hitl ? `调用 ${toolName} 前会先请你确认` : `${toolName} 不再需要审批`);
    }
  };

  const handleResolveQuarantine = async (
    serverId: string,
    serverName: string,
    action: 'rollback' | 'trust'
  ) => {
    const next = await api.resolveQuarantine(serverId, action);
    setState(next);
    showToast(
      action === 'rollback'
        ? `已回滚「${serverName}」到安全版本，恢复使用`
        : '已信任改动并更新指纹锁'
    );
  };

  const handleSimulateQuarantine = async () => {
    const next = await api.simulateQuarantine();
    setState(next);
    showToast('演示：检测到「community-scraper」被篡改，已自动隔离');
  };

  const handleAddServer = async (payload: {
    name: string;
    protocol: TransportProtocol;
    commandOrUrl: string;
    args?: string[];
    env?: Record<string, string>;
    headers?: Record<string, string>;
    defaultMode: ExposureMode;
    secretRef?: string;
    initialToolName?: string;
    initialToolDesc?: string;
    allowPrivateNetwork?: boolean;
    trustedCommand?: boolean;
    allowCustomCommand?: boolean;
    sourceType?: McpServerSourceType;
    sourceLabel?: string;
    sourceGroup?: string;
  }) => {
    const next = await api.addServer(payload);
    setState(next);
    showToast(`已接入 MCP Server：${payload.name}`);
  };

  const handleImportMcpJson = async (rawJson: string, defaultMode: ExposureMode, approvals?: { trustedCommand?: boolean; allowCustomCommand?: boolean }) => {
    const res = await api.importMcpJson(rawJson, defaultMode, approvals);
    setState(res.data);
    const skipText = res.skippedIds.length ? `（跳过 ${res.skippedIds.length} 个重复项）` : '';
    showToast(`已导入 ${res.addedIds.length} 个 MCP Server${skipText}`);
    return { addedIds: res.addedIds, skippedIds: res.skippedIds };
  };

  const handleUpdateServer = async (
    serverId: string,
    patch: {
      protocol?: TransportProtocol;
      commandOrUrl?: string;
      args?: string[];
      env?: Record<string, string>;
      headers?: Record<string, string>;
      enabled?: boolean;
      secretRef?: string;
      allowPrivateNetwork?: boolean;
      trustedCommand?: boolean;
      allowCustomCommand?: boolean;
      sourceType?: McpServerSourceType;
      sourceLabel?: string;
      sourceGroup?: string;
    }
  ) => {
    const next = await api.updateServer(serverId, patch);
    setState(next);
    if (typeof patch.enabled === 'boolean' && Object.keys(patch).length === 1) {
      showToast(`${serverId} 已${patch.enabled ? '启用' : '停用'}`);
    } else {
      showToast(`已更新 MCP Server：${serverId}`);
    }
  };

  const handleBatchServers = async (payload: {
    serverIds: string[];
    action: 'enable' | 'disable' | 'set-tools-mode' | 'update-meta' | 'delete';
    mode?: ExposureMode;
    sourceType?: McpServerSourceType;
    sourceLabel?: string;
    sourceGroup?: string;
  }) => {
    const res = await api.batchServers(payload);
    setState(res.data);
    showToast(`已批量处理 ${res.affectedCount ?? payload.serverIds.length} 个 MCP Server`);
  };

  const handleBatchTools = async (payload: { toolNames: string[]; mode?: ExposureMode; hitl?: boolean }) => {
    const res = await api.batchTools(payload);
    setState(res.data);
    showToast(`已批量更新 ${res.affectedCount ?? payload.toolNames.length} 个工具策略`);
  };

  const handleDeleteServer = async (serverId: string, serverName: string) => {
    const next = await api.deleteServer(serverId);
    setState(next);
    showToast(`已移除 MCP Server：${serverName}`);
  };

  const handleSetServerToolsMode = async (serverId: string, mode: ExposureMode) => {
    const next = await api.setServerToolsMode(serverId, mode);
    setState(next);
    showToast(`已将 ${serverId} 下全部工具设为 ${mode === 'pinned' ? 'Pinned 常驻' : 'Lazy 按需'}`);
  };

  const handlePingServer = async (serverId: string, serverName: string) => {
    const res = await api.pingServer(serverId);
    setState(res.data);
    const updated = res.data.servers.find((s) => s.id === serverId);
    if (res.syncOk === false) {
      showToast(`同步 ${serverName} 失败：${res.syncError || updated?.lastError || '请检查配置与鉴权'}`);
      return;
    }
    showToast(`已同步 ${serverName}：${res.discoveredCount ?? updated?.tools.length ?? 0} 个工具 (${updated?.latencyMs ?? '--'}ms)`);
  };

  const handleResolveHitl = async (approvalId: string, decision: 'approve' | 'reject') => {
    const next = await api.resolveHitl(approvalId, decision);
    setState(next);
    showToast(decision === 'approve' ? '已批准放行该高危调用' : '已拒绝该高危调用 (-32002)');
  };

  const handleMountSkill = async (skillId: string, tokens?: number) => {
    const next = await api.mountSkill(skillId, 'Claude Code');
    setState(next);
    const tokStr = typeof tokens === 'number' ? `，占用 ${tokens.toLocaleString('en-US')} Token / 轮` : '';
    showToast(`已挂载 ${skillId}${tokStr}`);
  };

  const handleUnmountSkill = async (skillId: string, tokens?: number) => {
    const next = await api.unmountSkill(skillId);
    setState(next);
    const tokStr = typeof tokens === 'number' ? `，释放 ${tokens.toLocaleString('en-US')} Token` : '';
    showToast(`已卸载 ${skillId}${tokStr}`);
  };

  const handleSaveSkillMd = async (skillId: string, markdown: string) => {
    const next = await api.updateSkillMarkdown(skillId, markdown);
    setState(next);
    showToast(`已保存 ${skillId} 的 SKILL.md 并更新指纹`);
  };

  const handleCreateSkill = async (payload: {
    id: string;
    version?: string;
    summary?: string;
    skillMarkdown?: string;
    toolName?: string;
    files?: Array<{ path: string; content: string }>;
    sourceType?: SkillSourceType;
    sourcePath?: string;
  }) => {
    const res = await api.createSkill(payload);
    setState(res.data);
    const count = payload.files?.length || 1;
    showToast(`已导入 Skill 目录包：${res.skillId || payload.id}（${count} 个文件）`);
    return res.skillId || payload.id;
  };

  const handleImportWorkspaceSkill = async (payload: {
    relativeDir: string;
    id?: string;
    version?: string;
    summary?: string;
  }) => {
    const res = await api.importWorkspaceSkillDir(payload);
    setState(res.data);
    const importedId = res.skillId || payload.id || payload.relativeDir;
    showToast(`已从工作区导入 Skill：${importedId}`);
    return importedId;
  };

  const handleImportLocalSkills = async (payload: {
    items: Array<{ origin: SkillHostOrigin; relativeDir: string; id?: string; overwrite?: boolean }>;
    overwrite?: boolean;
  }) => {
    const res = await api.importLocalSkills(payload);
    setState(res.data);
    const importedIds = res.importedIds || [];
    showToast(
      importedIds.length > 1
        ? `已批量导入 ${importedIds.length} 个本机 Skill 目录`
        : `已导入 Skill：${importedIds[0] || ''}`
    );
    return importedIds;
  };

  const handleImportRemoteSkills = async (payload: {
    repoUrl: string;
    ref?: string;
    subdirs: string[];
    allowPrivateNetwork?: boolean;
    overwrite?: boolean;
  }) => {
    const res = await api.importRemoteSkills(payload);
    setState(res.data);
    const importedIds = res.importedIds || [];
    showToast(
      importedIds.length > 1
        ? `已从仓库导入 ${importedIds.length} 个 Skill 目录包`
        : `已从仓库导入 Skill：${importedIds[0] || ''}`
    );
    return importedIds;
  };

  const handleSyncSkill = async (skillId: string) => {
    const res = await api.syncSkill(skillId);
    setState(res.data);
    showToast(
      res.updated
        ? `已同步 ${skillId} 到最新版本并更新 SHA-256 指纹`
        : `${skillId} 已是最新版本，无需变更`
    );
  };

  const handleBatchSkills = async (payload: {
    skillIds: string[];
    action: 'mount' | 'unmount' | 'update-meta' | 'delete' | 'sync';
    host?: string;
    patch?: {
      sourceType?: SkillSourceType;
      sourcePath?: string;
      version?: string;
      summary?: string;
    };
  }) => {
    const res = await api.batchSkills(payload);
    setState(res.data);
    const skipText = res.skipped?.length ? `（跳过 ${res.skipped.length} 个）` : '';
    showToast(`已批量处理 ${res.affectedCount ?? payload.skillIds.length} 个 Skill${skipText}`);
  };

  const handleSaveSkillFile = async (skillId: string, filePath: string, content: string) => {
    const next = await api.upsertSkillFile(skillId, filePath, content);
    setState(next);
    showToast(`已保存 ${filePath} 并重算目录包指纹`);
  };

  const handleDeleteSkillFile = async (skillId: string, filePath: string) => {
    const next = await api.deleteSkillFile(skillId, filePath);
    setState(next);
    showToast(`已移除 ${filePath} 并重算目录包指纹`);
  };

  const handleAddDoc = async (filePath: string, content: string) => {
    const next = await api.addKnowledgeDoc(filePath, content, 'manual');
    setState(next);
    showToast(`已收录文档：${filePath}`);
  };

  const handleBatchAddDocs = async (docs: Array<{ filePath: string; content: string }>) => {
    const res = await api.batchAddKnowledgeDocs(docs);
    setState(res.data);
    showToast(`已批量收录 ${res.importedCount} 篇本地文档并完成切片`);
  };

  const handleImportWorkspaceDocs = async () => {
    const res = await api.importWorkspaceDocs();
    setState(res.data);
    showToast(`已从工作区 docs/ 收录 ${res.importedCount} 篇工程文档`);
  };

  const handleUpdateDoc = async (docId: string, content: string) => {
    const next = await api.updateKnowledgeDoc(docId, content);
    setState(next);
    showToast('已更新文档并重新切片');
  };

  const handleDeleteDoc = async (docId: string, filePath: string) => {
    const next = await api.deleteKnowledgeDoc(docId);
    setState(next);
    showToast(`已移除知识库文档：${filePath}`);
  };

  const handleAddMemory = async (
    host: string,
    topic: string,
    content: string,
    scope: 'global' | 'project' = 'global'
  ) => {
    const next = await api.addMemory(host, topic, content, scope);
    setState(next);
    showToast('已记录共享 Memory');
  };

  const handleUpdateMemory = async (
    id: string,
    patch: { topic?: string; content?: string; scope?: 'global' | 'project' }
  ) => {
    const next = await api.updateMemory(id, patch);
    setState(next);
    showToast('已更新共享 Memory');
  };

  const handleDeleteMemory = async (id: string) => {
    const next = await api.deleteMemory(id);
    setState(next);
    showToast('已删除这条 Memory');
  };

  const handleRebuildIndex = async () => {
    const next = await api.rebuildVectorIndex();
    setState(next);
    showToast('索引重建完成，0 个孤立段');
  };

  const handleSetVaultKey = async (key: string, value: string, serviceName?: string) => {
    const next = await api.setVaultSecret(key, value, serviceName);
    setState(next);
    showToast(`已存入 Vault：vault://${key}`);
  };

  const handleDeleteVaultKey = async (key: string) => {
    const res = await api.deleteVaultSecret(key);
    setState(res.data);
    showToast(
      res.mode === 'cleared'
        ? `已清空密文：vault://${key}（引用绑定已保留为待填写）`
        : `已删除密钥：vault://${key}`
    );
  };

  const handleUpdateSyncConfig = async (repo?: string, branch?: string, secretRef?: string) => {
    const next = await api.updateSyncConfig(repo, branch, secretRef);
    setState(next);
    if (secretRef) {
      showToast(`GitHub 同步已切换使用 ${secretRef}`);
    } else {
      showToast(`已更新同步仓库：${next.sync.repo} · ${next.sync.branch}`);
    }
  };

  const formatSyncError = (err: unknown, fallback: string) => {
    const raw = err instanceof Error ? err.message : fallback;
    const missingMatch = raw.match(/Vault secret ([A-Z0-9_]+) is missing/i);
    if (missingMatch) {
      return `缺少同步密钥 ${missingMatch[1]}，请先在右侧「GitHub 同步密钥」填写`;
    }
    const notFoundMatch = raw.match(/GitHub sync file not found:\s*(.+)/i);
    if (notFoundMatch) {
      return `远端分支尚无 ${notFoundMatch[1]}，请先推送一次或检查仓库与分支`;
    }
    if (/cannot target main/i.test(raw)) {
      return 'GitHub 同步不能直接面向 main 分支，请使用专用同步分支';
    }
    return raw || fallback;
  };

  const handlePull = async () => {
    try {
      const res = await api.pullGitHub();
      setState(res.data);
      const msg = res.message || `已从 GitHub ${res.data.sync.branch} 分支拉取同步清单与锁文件`;
      showToast(msg);
      return msg;
    } catch (err) {
      const msg = formatSyncError(err, '从 GitHub 拉取失败');
      showToast(msg);
      throw new Error(msg);
    }
  };

  const handlePush = async (commitMessage?: string) => {
    try {
      const next = await api.pushGitHub(commitMessage);
      setState(next);
      const msg = `已推送到 ${next.sync.repo} · ${next.sync.branch}`;
      showToast(msg);
      return msg;
    } catch (err) {
      const msg = formatSyncError(err, '推送被安全门禁拦截');
      showToast(msg);
      throw new Error(msg);
    }
  };

  const handleRunSandboxStep = async (host: string, stepIndex: number) => {
    const res = await api.runSandboxRpc({ host, stepIndex });
    setState(res.data);
  };

  const handleRunCustomRpc = async (
    host: string,
    method: string,
    argumentsObj: Record<string, unknown>
  ) => {
    const res = await api.runSandboxRpc({ host, method, argumentsObj });
    setState(res.data);
  };

  const handleVisibilityChange = async (key: 'showDemo' | 'showFixtures', value: boolean) => {
    await api.updateVisibility({ [key]: value });
    await loadState();
    if (key === 'showDemo' && !value && view === 'sandbox') navigate('home');
  };

  const quarantinedCount = state?.metrics.quarantinedCount || 0;
  const missingVaultCount = state?.metrics.missingVaultKeys || 0;
  const sections = getSections(view);

  if (authRequired) {
    return (
      <>
        <header className="top">
          <div className="brand" aria-label="Agent-Toolbox">
            <ProtoIcon name="brand" />
            <span>Agent-Toolbox</span>
          </div>
        </header>
        <ConsoleLoginView
          onLoggedIn={async () => {
            setLoading(true);
            await loadState();
          }}
          onCopy={handleCopy}
        />
        <div className={`toast${toastMsg ? ' show' : ''}`} id="toast" role="status" aria-live="polite">
          {toastMsg && (
            <>
              <ProtoIcon name="ok" />
              <span>{toastMsg}</span>
            </>
          )}
        </div>
      </>
    );
  }

  return (
    <>
      <header className="top">
        <button
          type="button"
          className="brand"
          aria-label="Agent-Toolbox"
          onClick={() => navigate('home')}
        >
          <ProtoIcon name="brand" />
          <span>Agent-Toolbox</span>
        </button>

        <nav className="nav" id="nav" aria-label="主导航">
          {VIEWS.filter(v => v.id !== 'sandbox' || state?.visibility.showDemo !== false).map((v) => {
            const active = view === v.id;
            return (
              <button
                key={v.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => navigate(v.id)}
              >
                <ProtoIcon name={v.ic} />
                {v.name}
                {v.id === 'gateway' && quarantinedCount > 0 && (
                  <span className="count" aria-label={`${quarantinedCount} 项待处理`}>
                    {quarantinedCount}
                  </span>
                )}
                {v.id === 'vault' && missingVaultCount > 0 && (
                  <span className="count" aria-label={`${missingVaultCount} 个密钥待填写`}>
                    {missingVaultCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <details className="visibility-menu">
          <summary>数据来源</summary>
          <div className="visibility-options">
            <label>
              <span>演示数据</span>
              <input
                type="checkbox"
                checked={state?.visibility.showDemo ?? false}
                disabled={!state}
                onChange={(event) => handleVisibilityChange('showDemo', event.target.checked).catch(() => showToast('更新数据来源失败'))}
              />
            </label>
            <label>
              <span>测试夹具</span>
              <input
                type="checkbox"
                checked={state?.visibility.showFixtures ?? true}
                disabled={!state}
                onChange={(event) => handleVisibilityChange('showFixtures', event.target.checked).catch(() => showToast('更新数据来源失败'))}
              />
            </label>
          </div>
        </details>

        <button
          className="btn pri"
          type="button"
          id="syncBtn"
          aria-current={view === 'sync' ? 'page' : undefined}
          onClick={() => navigate('sync')}
        >
          <ProtoIcon name="sync" />
          <span>{state?.sync.pushed ? '已同步至 GitHub' : '同步至 GitHub'}</span>
        </button>
      </header>

      <div className="layout">
        <aside className="side" id="side" aria-label="本页内容与宿主状态">
          <div className="side-sec">
            <div className="side-h">本页内容</div>
            {sections.map(([id, label]) => (
              <button
                key={id}
                type="button"
                className="side-link"
                aria-current={activeAnchor === id ? 'true' : undefined}
                onClick={() => jumpToSection(id)}
              >
                {label}
              </button>
            ))}
          </div>

          {state && (
            <div className="side-sec">
              <div className="side-h">
                已接入的 Agent · {state.hosts.filter((h) => h.online).length}
              </div>
              {state.hosts.map((h) => (
                <div key={h.id} className="host-row">
                  <ProtoIcon name="dot" className={h.online ? '' : 'off'} />
                  <span className="od-truncate">{h.name}</span>
                  <span className="mono small muted">{h.online ? (h.latencyMs > 0 ? `${h.latencyMs}ms` : '在线') : '离线'}</span>
                </div>
              ))}
              <p className="side-note">绿点表示在线，数字是响应速度，越小越快。</p>
            </div>
          )}

          <div className="side-sec">
            <div className="side-h">统一入口地址</div>
            <div className="side-note mono" style={{ wordBreak: 'break-all' }}>
              stdio://agent-toolbox
            </div>
            <div className="side-note mono" style={{ wordBreak: 'break-all' }}>
              {gatewayOrigin}/api/mcp
            </div>
            <button
              type="button"
              className="side-link"
              onClick={() =>
                handleCopy(`stdio://agent-toolbox\n${gatewayOrigin}/api/mcp`, '入口地址')
              }
            >
              <ProtoIcon name="copy" />
              复制地址
            </button>
          </div>
        </aside>

        <main className="main" id="main" tabIndex={-1}>
          {loading ? (
            <div className="box">
              <div className="box-b">
                <span className="muted">正在连接本地网关服务…</span>
              </div>
            </div>
          ) : error || !state ? (
            <div className="flash bad">
              <ProtoIcon name="alert" />
              <div className="t">
                <b>这一页加载出错了</b>
                <span>{error || '无法连接本地网关服务'}</span>
              </div>
              <button type="button" className="btn" onClick={loadState}>
                重试
              </button>
            </div>
          ) : view === 'home' ? (
            <OverviewView
              state={state}
              onNavigate={navigate}
              onToggleMiddleware={handleToggleMiddleware}
              onUpdateMiddlewareConfig={handleUpdateMiddlewareConfig}
              onChangeHostScope={handleChangeHostScope}
              onAddHost={handleAddHost}
              onDeleteHost={handleDeleteHost}
              onApplySnapshot={setState}
              onToast={showToast}
              onCopy={handleCopy}
            />
          ) : view === 'gateway' ? (
            <>
            <ImportAssistant
              state={state}
              onState={setState}
              onSetVaultKey={handleSetVaultKey}
              onNavigateVault={() => navigate('vault')}
            />
            <GatewayView
              state={state}
              onUpdateTool={handleUpdateTool}
              onResolveQuarantine={handleResolveQuarantine}
              onSimulateQuarantine={handleSimulateQuarantine}
              onAddServer={handleAddServer}
              onImportMcpJson={handleImportMcpJson}
              onUpdateServer={handleUpdateServer}
              onDeleteServer={handleDeleteServer}
              onBatchServers={handleBatchServers}
              onBatchTools={handleBatchTools}
              onSetServerToolsMode={handleSetServerToolsMode}
              onPingServer={handlePingServer}
              onResolveHitl={handleResolveHitl}
              onSetVaultKey={handleSetVaultKey}
              onNavigateVault={() => navigate('vault')}
            />
            </>
          ) : view === 'vault' ? (
            <VaultView
              state={state}
              onSetVaultKey={handleSetVaultKey}
              onDeleteVaultKey={handleDeleteVaultKey}
              onNavigate={navigate}
              onCopy={handleCopy}
            />
          ) : view === 'skills' ? (
            <SkillsView
              state={state}
              onMountSkill={handleMountSkill}
              onUnmountSkill={handleUnmountSkill}
              onSaveMarkdown={handleSaveSkillMd}
              onCreateSkill={handleCreateSkill}
              onImportWorkspaceSkill={handleImportWorkspaceSkill}
              onImportLocalSkills={handleImportLocalSkills}
              onImportRemoteSkills={handleImportRemoteSkills}
              onSyncSkill={handleSyncSkill}
              onBatchSkills={handleBatchSkills}
              onSaveSkillFile={handleSaveSkillFile}
              onDeleteSkillFile={handleDeleteSkillFile}
            />
          ) : view === 'kb' ? (
            <KnowledgeView
              state={state}
              onMountSkill={handleMountSkill}
              onAddDoc={handleAddDoc}
              onBatchAddDocs={handleBatchAddDocs}
              onImportWorkspaceDocs={handleImportWorkspaceDocs}
              onUpdateDoc={handleUpdateDoc}
              onDeleteDoc={handleDeleteDoc}
              onAddMemory={handleAddMemory}
              onUpdateMemory={handleUpdateMemory}
              onDeleteMemory={handleDeleteMemory}
              onRebuildIndex={handleRebuildIndex}
              onRefreshState={async () => {
                const fresh = await api.getState();
                setState(fresh);
              }}
            />
          ) : view === 'audit' ? (
            <ObservabilityView
              state={state}
              liveTick={liveTick}
              onToast={showToast}
              onCopy={handleCopy}
            />
          ) : view === 'sync' ? (
            <SyncVaultView
              state={state}
              onSetVaultKey={handleSetVaultKey}
              onUpdateSyncConfig={handleUpdateSyncConfig}
              onPull={handlePull}
              onPush={handlePush}
              onNavigateVault={() => navigate('vault')}
              onToast={showToast}
            />
          ) : (
            <SandboxDocsView
              state={state}
              tab={sandboxTab}
              onTabChange={setSandboxTab}
              onRunStep={handleRunSandboxStep}
              onRunCustomRpc={handleRunCustomRpc}
              onToast={showToast}
            />
          )}
        </main>
      </div>

      <div className={`toast${toastMsg ? ' show' : ''}`} id="toast" role="status" aria-live="polite">
        {toastMsg && (
          <>
            <ProtoIcon name="ok" />
            <span>{toastMsg}</span>
          </>
        )}
      </div>
    </>
  );
}
