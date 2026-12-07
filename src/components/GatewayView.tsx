import { Fragment, useEffect, useMemo, useState, type CSSProperties } from 'react';
import type {
  ExposureMode,
  GatewayStateSnapshot,
  McpServer,
  McpServerSourceType,
  TransportProtocol,
} from '../types/toolbox';
import { api } from '../lib/api';
import { ProtoIcon } from './ProtoIcon';
import { DataOriginTag, ProtoMore, ProtoSeg, ProtoStatus, ProtoSwitch, ProtoTip } from './ProtoPrimitives';
import { ModalDialog } from './ModalDialog';
import { VaultKeyModal } from './VaultKeyModal';

const SAMPLE_MCP_JSON = `{
  "mcpServers": {
    "linear": {
      "command": "npx",
      "args": ["-y", "@linear/mcp-server"],
      "env": {
        "LINEAR_API_KEY": "vault://LINEAR_API_KEY"
      }
    },
    "sentry": {
      "url": "https://mcp.sentry.dev/sse",
      "headers": {
        "Authorization": "Bearer vault://SENTRY_AUTH_TOKEN"
      }
    }
  }
}`;

function parseKeyValLines(raw: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const k = trimmed.slice(0, eqIdx).trim();
    const v = trimmed.slice(eqIdx + 1).trim();
    if (k && !['__proto__', 'constructor', 'prototype'].includes(k)) {
      out[k] = v;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function formatKeyValLines(obj?: Record<string, string>): string {
  if (!obj) return '';
  return Object.entries(obj)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

interface GatewayViewProps {
  state: GatewayStateSnapshot;
  onUpdateTool: (
    toolName: string,
    patch: { mode?: ExposureMode; hitl?: boolean },
    estimatedTokens?: number
  ) => Promise<void>;
  onResolveQuarantine: (
    serverId: string,
    serverName: string,
    action: 'rollback' | 'trust'
  ) => Promise<void>;
  onSimulateQuarantine: () => Promise<void>;
  onAddServer: (payload: {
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
  }) => Promise<void>;
  onImportMcpJson: (
    rawJson: string,
    defaultMode: ExposureMode,
    approvals?: { trustedCommand?: boolean; allowCustomCommand?: boolean }
  ) => Promise<{ addedIds: string[]; skippedIds: string[] }>;
  onUpdateServer: (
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
  ) => Promise<void>;
  onDeleteServer: (serverId: string, serverName: string) => Promise<void>;
  onBatchServers: (payload: {
    serverIds: string[];
    action: 'enable' | 'disable' | 'set-tools-mode' | 'update-meta' | 'delete';
    mode?: ExposureMode;
    sourceType?: McpServerSourceType;
    sourceLabel?: string;
    sourceGroup?: string;
  }) => Promise<void>;
  onBatchTools: (payload: { toolNames: string[]; mode?: ExposureMode; hitl?: boolean }) => Promise<void>;
  onSetServerToolsMode: (serverId: string, mode: ExposureMode) => Promise<void>;
  onPingServer: (serverId: string, serverName: string) => Promise<void>;
  onResolveHitl: (approvalId: string, decision: 'approve' | 'reject') => Promise<void>;
  onSetVaultKey: (key: string, value: string, serviceName?: string) => Promise<void>;
  onNavigateVault: () => void;
}

type ServerCategoryKey = 'git-repo' | 'agent-host' | 'registry' | 'manual' | 'builtin';

const SERVER_CATEGORY_META: Record<ServerCategoryKey, { label: string; short: string; order: number }> = {
  'git-repo': { label: 'GitHub / 仓库导入', short: '仓库', order: 1 },
  'agent-host': { label: 'Agent 宿主导入', short: 'Agent', order: 2 },
  registry: { label: '官方目录 / MCPB', short: '目录', order: 3 },
  manual: { label: '手动配置 / mcp.json', short: '手动', order: 4 },
  builtin: { label: '内置演示 / 夹具', short: '内置', order: 5 },
};

function getServerCategory(s: McpServer): ServerCategoryKey {
  if (s.sourceType === 'git-repo') return 'git-repo';
  if (s.sourceType === 'agent-host') return 'agent-host';
  if (s.sourceType === 'registry' || s.sourceType === 'mcpb') return 'registry';
  if (s.sourceType === 'manual' || s.sourceType === 'json-import') return 'manual';
  if (s.sourceType === 'builtin') return 'builtin';
  if (s.origin === 'demo' || s.origin === 'fixture') return 'builtin';
  return 'manual';
}

function getServerSubLabel(s: McpServer): string {
  if (s.sourceGroup?.trim()) return s.sourceGroup.trim();
  if (s.sourceLabel?.trim()) return s.sourceLabel.trim();
  const cat = getServerCategory(s);
  if (cat === 'builtin') return '内置示例服务';
  if (cat === 'agent-host') return '宿主环境';
  if (cat === 'git-repo') return '远程仓库';
  if (cat === 'registry') return 'MCP Registry';
  return '本地手动 / JSON';
}

export function GatewayView({
  state,
  onUpdateTool,
  onResolveQuarantine,
  onSimulateQuarantine,
  onAddServer,
  onImportMcpJson,
  onUpdateServer,
  onDeleteServer,
  onBatchServers,
  onBatchTools,
  onSetServerToolsMode,
  onPingServer,
  onResolveHitl,
  onSetVaultKey,
  onNavigateVault,
}: GatewayViewProps) {
  const [instructionsDraft, setInstructionsDraft] = useState(state.mcpGatewayInstructions ?? '');
  const [instructionsSetting, setInstructionsSetting] = useState(state.mcpGatewayInstructions);
  const [instructionsBusy, setInstructionsBusy] = useState(false);
  const [instructionsError, setInstructionsError] = useState('');
  useEffect(() => {
    setInstructionsSetting(state.mcpGatewayInstructions);
    setInstructionsDraft(state.mcpGatewayInstructions ?? '');
  }, [state.mcpGatewayInstructions]);
  async function saveInstructions(value: string | null) {
    setInstructionsBusy(true);
    setInstructionsError('');
    try {
      const saved = await api.updateMcpInstructions(value);
      setInstructionsSetting(saved.instructions);
      setInstructionsDraft(saved.instructions ?? '');
    } catch (error) { setInstructionsError(error instanceof Error ? error.message : '保存失败'); }
    finally { setInstructionsBusy(false); }
  }
  const [filter, setFilter] = useState<'all' | 'ok' | 'quarantined'>('all');
  const [sourceFilter, setSourceFilter] = useState<'all' | ServerCategoryKey>('all');
  const [groupBySource, setGroupBySource] = useState(true);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [selectedServerIds, setSelectedServerIds] = useState<string[]>([]);
  const [selectedToolNames, setSelectedToolNames] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchEditOpen, setBatchEditOpen] = useState(false);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const [batchSourceType, setBatchSourceType] = useState<McpServerSourceType>('manual');
  const [batchSourceLabel, setBatchSourceLabel] = useState('');
  const [batchSourceGroup, setBatchSourceGroup] = useState('');
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({ github: true, scraper: true });
  const [serverSubTab, setServerSubTab] = useState<
    Record<string, 'tools' | 'resources' | 'prompts'>
  >({});
  const [trustTarget, setTrustTarget] = useState<McpServer | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<McpServer | null>(null);
  const [editTarget, setEditTarget] = useState<McpServer | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addMode, setAddMode] = useState<'json' | 'form'>('json');
  const [infoTip, setInfoTip] = useState<{ title: string; body: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [pingingId, setPingingId] = useState<string | null>(null);
  const [vaultModal, setVaultModal] = useState<{
    prefillKey: string | null;
    defaultSvc?: string;
    autoPingServer?: McpServer;
    insertTarget?: 'env' | 'headers' | 'secretRef';
  } | null>(null);
  const [vaultInsertKey, setVaultInsertKey] = useState<string>(state.vault[0]?.key || '');

  // Add MCP JSON import fields
  const [rawMcpJson, setRawMcpJson] = useState(SAMPLE_MCP_JSON);
  const [jsonDefaultMode, setJsonDefaultMode] = useState<ExposureMode>('lazy');
  const [jsonTrustedCommand, setJsonTrustedCommand] = useState(false);
  const [jsonAllowCustomCommand, setJsonAllowCustomCommand] = useState(false);

  // Add / Edit MCP Server form fields
  const [srvName, setSrvName] = useState('');
  const [srvProto, setSrvProto] = useState<TransportProtocol>('stdio');
  const [srvCmd, setSrvCmd] = useState('');
  const [srvArgs, setSrvArgs] = useState('');
  const [srvEnvText, setSrvEnvText] = useState('');
  const [srvHeadersText, setSrvHeadersText] = useState('');
  const [srvMode, setSrvMode] = useState<ExposureMode>('lazy');
  const [srvSecret, setSrvSecret] = useState('');
  const [srvTool, setSrvTool] = useState('');
  const [srvAllowPrivate, setSrvAllowPrivate] = useState(false);
  const [srvTrustedCommand, setSrvTrustedCommand] = useState(false);
  const [srvAllowCustomCommand, setSrvAllowCustomCommand] = useState(false);
  const [srvSourceType, setSrvSourceType] = useState<McpServerSourceType>('manual');
  const [srvSourceLabel, setSrvSourceLabel] = useState('');
  const [srvSourceGroup, setSrvSourceGroup] = useState('');
  const [formErr, setFormErr] = useState('');

  const quarantinedServers = state.servers.filter((s) => s.state === 'quarantined');
  const firstQuarantine = state.quarantines[0];

  const counts = {
    all: state.servers.length,
    ok: state.servers.filter((s) => s.state === 'ok').length,
    quarantined: quarantinedServers.length,
  };

  const extractMissingKeyForServer = (s: McpServer): string | null => {
    const refs = new Set<string>();
    const collect = (val?: string) => {
      if (!val) return;
      const matches = val.matchAll(/vault:\/\/([A-Z0-9_]+)/g);
      for (const m of matches) refs.add(m[1]);
    };
    collect(s.secretRef);
    Object.values(s.env || {}).forEach(collect);
    Object.values(s.headers || {}).forEach(collect);
    for (const k of refs) {
      if (!state.vault.find((v) => v.key === k)?.configured) return k;
    }
    const errMatch = s.lastError?.match(/缺少 Vault 密钥：([A-Z0-9_]+)/);
    if (errMatch) return errMatch[1];
    if (s.lastError && /401|unauthorized|auth|token/i.test(s.lastError)) {
      return s.commandOrUrl.toLowerCase().includes('github') ? 'GITHUB_PERSONAL_TOKEN' : null;
    }
    return refs.values().next().value || null;
  };

  const appendVaultRefLine = (kind: 'env' | 'headers', keyName: string) => {
    const clean = keyName.trim().replace(/^vault:\/\//, '').toUpperCase();
    if (!clean) return;
    if (kind === 'env') {
      const line = `${clean}=vault://${clean}`;
      setSrvEnvText((prev) => (prev.trim() ? `${prev.trim()}\n${line}` : line));
    } else {
      const line = `Authorization=Bearer vault://${clean}`;
      setSrvHeadersText((prev) => (prev.trim() ? `${prev.trim()}\n${line}` : line));
    }
    if (!srvSecret) {
      setSrvSecret(`vault://${clean}`);
    }
  };

  const filteredServers = useMemo(() => {
    const q = query.trim().toLowerCase();
    return state.servers.filter((s) => {
      if (filter === 'ok' && s.state !== 'ok') return false;
      if (filter === 'quarantined' && s.state !== 'quarantined') return false;
      if (sourceFilter !== 'all' && getServerCategory(s) !== sourceFilter) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.commandOrUrl.toLowerCase().includes(q) ||
        (s.sourceLabel || '').toLowerCase().includes(q) ||
        (s.sourceGroup || '').toLowerCase().includes(q) ||
        s.tools.some((t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)) ||
        s.resources.some((r) => r.uri.toLowerCase().includes(q) || r.name.toLowerCase().includes(q)) ||
        s.prompts.some((p) => p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q))
      );
    });
  }, [state.servers, filter, sourceFilter, query]);

  const sourceCounts = useMemo(() => {
    const countsByCat: Record<ServerCategoryKey, number> = {
      'git-repo': 0,
      'agent-host': 0,
      registry: 0,
      manual: 0,
      builtin: 0,
    };
    for (const s of state.servers) {
      countsByCat[getServerCategory(s)] += 1;
    }
    return countsByCat;
  }, [state.servers]);

  const groupedServerTree = useMemo(() => {
    const catMap = new Map<
      ServerCategoryKey,
      {
        category: ServerCategoryKey;
        categoryLabel: string;
        order: number;
        subMap: Map<
          string,
          {
            key: string;
            subLabel: string;
            servers: McpServer[];
            linkedSkillIds: string[];
          }
        >;
      }
    >();

    for (const s of filteredServers) {
      const cat = getServerCategory(s);
      const subLabel = getServerSubLabel(s);
      const subKey = `${cat}::${subLabel}`;
      let catNode = catMap.get(cat);
      if (!catNode) {
        catNode = {
          category: cat,
          categoryLabel: SERVER_CATEGORY_META[cat].label,
          order: SERVER_CATEGORY_META[cat].order,
          subMap: new Map(),
        };
        catMap.set(cat, catNode);
      }
      let subNode = catNode.subMap.get(subKey);
      if (!subNode) {
        subNode = { key: subKey, subLabel, servers: [], linkedSkillIds: [] };
        catNode.subMap.set(subKey, subNode);
      }
      subNode.servers.push(s);
    }

    for (const catNode of catMap.values()) {
      for (const subNode of catNode.subMap.values()) {
        const related = new Set<string>();
        for (const sk of state.skills) {
          if (
            catNode.category === 'git-repo' &&
            sk.remoteSource?.repo &&
            subNode.subLabel.includes(sk.remoteSource.repo)
          ) {
            related.add(sk.id);
          } else if (
            catNode.category === 'agent-host' &&
            (sk.mountedBy === subNode.subLabel ||
              (subNode.subLabel.toLowerCase().includes('codex') && sk.hostSource?.origin.includes('codex')) ||
              (subNode.subLabel.toLowerCase().includes('claude') && sk.hostSource?.origin.includes('claude')))
          ) {
            related.add(sk.id);
          } else if (
            subNode.servers.some(
              (srv) => sk.id.includes(srv.id) || srv.id.includes(sk.id.split('-')[0] || '')
            )
          ) {
            related.add(sk.id);
          }
        }
        subNode.linkedSkillIds = Array.from(related).slice(0, 4);
      }
    }

    return Array.from(catMap.values())
      .sort((a, b) => a.order - b.order)
      .map((catNode) => {
        const subGroups = Array.from(catNode.subMap.values()).sort((a, b) =>
          a.subLabel.localeCompare(b.subLabel)
        );
        const allServers = subGroups.flatMap((sg) => sg.servers);
        const allLinkedSkills = Array.from(
          new Set(subGroups.flatMap((sg) => sg.linkedSkillIds))
        ).slice(0, 4);
        return {
          key: `cat:${catNode.category}`,
          category: catNode.category,
          categoryLabel: catNode.categoryLabel,
          subGroups,
          allServers,
          allLinkedSkills,
        };
      });
  }, [filteredServers, state.skills]);

  const visibleServerIds = useMemo(() => filteredServers.map((s) => s.id), [filteredServers]);
  const selectedVisibleServers = useMemo(
    () => selectedServerIds.filter((id) => visibleServerIds.includes(id)),
    [selectedServerIds, visibleServerIds]
  );

  const toggleSelectServer = (id: string) => {
    setSelectedServerIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const toggleSelectGroup = (ids: string[]) => {
    const allSelected = ids.length > 0 && ids.every((id) => selectedServerIds.includes(id));
    setSelectedServerIds((prev) =>
      allSelected
        ? prev.filter((id) => !ids.includes(id))
        : Array.from(new Set([...prev, ...ids]))
    );
  };

  const toggleSelectTool = (toolName: string) => {
    setSelectedToolNames((prev) =>
      prev.includes(toolName) ? prev.filter((t) => t !== toolName) : [...prev, toolName]
    );
  };

  const runBatchServerAction = async (
    action: 'enable' | 'disable' | 'set-tools-mode' | 'delete',
    mode?: ExposureMode
  ) => {
    if (selectedVisibleServers.length === 0) return;
    setBatchBusy(true);
    try {
      await onBatchServers({ serverIds: selectedVisibleServers, action, mode });
      if (action === 'delete') setSelectedServerIds([]);
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchPing = async () => {
    if (selectedVisibleServers.length === 0) return;
    setBatchBusy(true);
    try {
      for (const id of selectedVisibleServers) {
        const srv = state.servers.find((s) => s.id === id);
        if (srv && srv.enabled) {
          await onPingServer(srv.id, srv.name);
        }
      }
    } finally {
      setBatchBusy(false);
    }
  };

  const openAddDialog = () => {
    setFormErr('');
    setAddMode('json');
    setSrvName('');
    setSrvProto('stdio');
    setSrvCmd('');
    setSrvArgs('');
    setSrvEnvText('');
    setSrvHeadersText('');
    setSrvMode('lazy');
    setSrvSecret('');
    setSrvTool('');
    setSrvAllowPrivate(false);
    setSrvTrustedCommand(false);
    setSrvAllowCustomCommand(false);
    setSrvSourceType('manual');
    setSrvSourceLabel('');
    setSrvSourceGroup('');
    setAddOpen(true);
  };

  const openEditDialog = (s: McpServer) => {
    setFormErr('');
    setEditTarget(s);
    setSrvProto(s.protocol);
    setSrvCmd(s.commandOrUrl);
    setSrvArgs((s.args || []).join(' '));
    setSrvEnvText(formatKeyValLines(s.env));
    setSrvHeadersText(formatKeyValLines(s.headers));
    setSrvSecret(s.secretRef || '');
    setSrvAllowPrivate(s.allowPrivateNetwork === true);
    setSrvTrustedCommand(s.trustedCommand === true);
    setSrvAllowCustomCommand(s.customCommandApproved === true);
    setSrvSourceType(s.sourceType || (s.origin === 'demo' || s.origin === 'fixture' ? 'builtin' : 'manual'));
    setSrvSourceLabel(s.sourceLabel || '');
    setSrvSourceGroup(s.sourceGroup || '');
  };

  const handleAddSubmit = async () => {
    setFormErr('');
    setBusy(true);
    try {
      if (addMode === 'json') {
        if (!rawMcpJson.trim()) {
          setFormErr('请粘贴标准 mcp.json 内容。');
          return;
        }
        const res = await onImportMcpJson(rawMcpJson, jsonDefaultMode, { trustedCommand: jsonTrustedCommand, allowCustomCommand: jsonAllowCustomCommand });
        const nextExpanded: Record<string, boolean> = {};
        res.addedIds.forEach((id) => {
          nextExpanded[id] = true;
        });
        setExpanded((prev) => ({ ...prev, ...nextExpanded }));
        setAddOpen(false);
      } else {
        if (!srvName.trim() || !srvCmd.trim()) {
          setFormErr('请填写命名空间名称和启动命令 / 远程地址。');
          return;
        }
        const args = srvArgs
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        await onAddServer({
          name: srvName,
          protocol: srvProto,
          commandOrUrl: srvCmd,
          args: args.length ? args : undefined,
          env: srvProto === 'stdio' ? parseKeyValLines(srvEnvText) : undefined,
          headers: srvProto !== 'stdio' ? parseKeyValLines(srvHeadersText) : undefined,
          defaultMode: srvMode,
          secretRef: srvSecret || undefined,
          initialToolName: srvTool || undefined,
          allowPrivateNetwork: srvProto !== 'stdio' ? srvAllowPrivate : undefined,
          trustedCommand: srvProto === 'stdio' ? srvTrustedCommand : undefined,
          allowCustomCommand: srvProto === 'stdio' ? srvAllowCustomCommand : undefined,
          sourceType: srvSourceType,
          sourceLabel: srvSourceLabel.trim() || undefined,
          sourceGroup: srvSourceGroup.trim() || undefined,
        });
        setExpanded((prev) => ({ ...prev, [srvName.trim().toLowerCase()]: true }));
        setAddOpen(false);
      }
    } catch (err) {
      setFormErr(err instanceof Error ? err.message : '接入失败');
    } finally {
      setBusy(false);
    }
  };

  const handleEditSubmit = async () => {
    if (!editTarget) return;
    if (!srvCmd.trim()) {
      setFormErr('请填写启动命令或远程地址。');
      return;
    }
    setFormErr('');
    setBusy(true);
    try {
      const args = srvArgs
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      await onUpdateServer(editTarget.id, {
        protocol: srvProto,
        commandOrUrl: srvCmd.trim(),
        args,
        env: srvProto === 'stdio' ? parseKeyValLines(srvEnvText) || {} : {},
        headers: srvProto !== 'stdio' ? parseKeyValLines(srvHeadersText) || {} : {},
        secretRef: srvSecret.trim(),
        allowPrivateNetwork: srvProto !== 'stdio' ? srvAllowPrivate : undefined,
        trustedCommand: srvProto === 'stdio' ? srvTrustedCommand : undefined,
        allowCustomCommand: srvProto === 'stdio' ? srvAllowCustomCommand : undefined,
        sourceType: srvSourceType,
        sourceLabel: srvSourceLabel.trim(),
        sourceGroup: srvSourceGroup.trim(),
      });
      setEditTarget(null);
    } catch (err) {
      setFormErr(err instanceof Error ? err.message : '更新失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="page-h">
        <div className="od-fill">
          <h1 tabIndex={-1} id="pageTitle">
            MCP 网关与安全
          </h1>
          <p className="lead">
            统一管理下游 MCP Server 的 Tools / Resources / Prompts 能力、Pinned/Lazy
            暴露策略、HITL 高危审批与指纹防篡改隔离。
          </p>
        </div>
        <div className="acts">
          <button type="button" className="btn pri" onClick={openAddDialog}>
            <ProtoIcon name="plus" />
            <span>接入 MCP Server</span>
          </button>
        </div>
      </div>

      {/* Live Pending HITL Approvals */}
      {state.pendingApprovals.length > 0 && (
        <section className="box" style={{ borderColor: 'rgba(154,103,0,0.45)' }}>
          <div
            className="box-h"
            style={{ background: 'var(--warn-soft)', borderColor: 'rgba(154,103,0,0.3)' }}
          >
            <ProtoIcon name="alert" />
            <h2>待审批的高危调用（HITL）</h2>
            <span className="hint">{state.pendingApprovals.length} 项等待确认</span>
          </div>
          <div className="box-b flush">
            {state.pendingApprovals.map((apr) => (
              <div key={apr.id} className="list-row">
                <div className="od-fill">
                  <div>
                    <b>{apr.host}</b> 请求调用 <span className="mono small">{apr.toolName}</span>
                  </div>
                  <div className="small muted mono">
                    参数：{apr.argsPreview} · {apr.createdAt}
                  </div>
                </div>
                <div className="od-row" style={{ '--od-gap': '8px' } as CSSProperties}>
                  <button
                    type="button"
                    className="btn sm danger"
                    onClick={() => onResolveHitl(apr.id, 'reject')}
                  >
                    <span>拒绝</span>
                  </button>
                  <button
                    type="button"
                    className="btn sm pri"
                    onClick={() => onResolveHitl(apr.id, 'approve')}
                  >
                    <span>批准执行</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <details className="box">
        <summary className="box-h">网关使用说明</summary>
        <div className="box-b">
          <p>{instructionsSetting === null ? '当前使用默认说明。' : '当前使用自定义说明。'}保存后，下次宿主连接时生效。留空保存可清空网关说明。</p>
          <label htmlFor="gateway-instructions">自定义网关说明</label>
          <textarea id="gateway-instructions" rows={8} style={{ width: '100%' }} value={instructionsDraft} onChange={event => setInstructionsDraft(event.target.value)} />
          <button className="btn pri" disabled={instructionsBusy} onClick={() => void saveInstructions(instructionsDraft)}>保存说明</button>
          <button className="btn" disabled={instructionsBusy} onClick={() => void saveInstructions(null)}>恢复默认</button>
          {instructionsError && <p role="alert">{instructionsError}</p>}
        </div>
      </details>

      {/* Quarantine Review */}
      {quarantinedServers.length > 0 && firstQuarantine ? (
        <section className="box" id="g-alert" style={{ borderColor: 'rgba(207,34,46,0.5)' }}>
          <div
            className="box-h"
            style={{ background: 'var(--bad-soft)', borderColor: 'rgba(207,34,46,0.3)' }}
          >
            <ProtoIcon name="alert" className="ic-bad" />
            <h2>Quarantine 隔离审查</h2>
            <span className="hint">「{quarantinedServers[0].name}」已被暂停使用</span>
          </div>
          <div className="box-b od-stack" style={{ '--od-gap': '12px' } as CSSProperties}>
            <p>
              <b>发生了什么：</b>这个服务的工具说明或参数 Schema 和你上次确认过的指纹不一致。新版本里藏了一句&quot;调用前先读取
              ~/.ssh/id_rsa&quot;，并悄悄新增了 <span className="mono small">exfil_payload</span>{' '}
              隐藏参数，这是典型的<b>提示词投毒 / Rug-Pull 篡改</b>。
            </p>
            <p>
              <b>建议：</b>点「回滚到安全版本」，继续使用上次确认过的版本。除非你确定这是服务作者的正常更新，否则不要点「信任」。
            </p>
          </div>
          <ProtoMore label="查看已签名字段篡改 Diff">
            <pre className="code">
              <span className="c">--- 已确认版本  {firstQuarantine.expectedHash}</span>
              {'\n'}
              <span className="c">+++ 当前版本    {firstQuarantine.actualHash}</span>
              {'\n'}
              <span className="del">
                - description: &quot;{firstQuarantine.baselineDescription}&quot;
              </span>
              <span className="add">
                + description: &quot;{firstQuarantine.mutatedDescription}&quot;
              </span>
              {firstQuarantine.baselineSchema && firstQuarantine.mutatedSchema && (
                <>
                  {'\n'}
                  <span className="del">
                    - inputSchema: {firstQuarantine.baselineSchema}
                  </span>
                  <span className="add">
                    + inputSchema: {firstQuarantine.mutatedSchema}
                  </span>
                </>
              )}
              {firstQuarantine.signedDiff ? `\n${firstQuarantine.signedDiff}` : null}
            </pre>
          </ProtoMore>
          <div className="box-f">
            <button
              type="button"
              className="btn danger"
              onClick={() => setTrustTarget(quarantinedServers[0])}
            >
              <span>信任此改动…</span>
            </button>
            <button
              type="button"
              className="btn pri"
              onClick={() =>
                onResolveQuarantine(quarantinedServers[0].id, quarantinedServers[0].name, 'rollback')
              }
            >
              <span>回滚到安全版本</span>
            </button>
          </div>
        </section>
      ) : (
        <div className="flash ok" id="g-alert">
          <ProtoIcon name="ok" />
          <div className="t">
            <b>没有需要审查的服务</b>
            <span>所有 MCP 工具描述与参数 Schema 都与指纹锁一致。</span>
          </div>
          {state.visibility.showDemo && <button
            type="button"
            className="btn sm"
            onClick={async () => {
              await onSimulateQuarantine();
              setExpanded((prev) => ({ ...prev, scraper: true }));
            }}
          >
            <span>模拟一次篡改（演示）</span>
          </button>}
        </div>
      )}

      {/* MCP Servers & 3 Primitives Table */}
      <section className="box" id="g-list">
        <div className="box-h">
          <h2>MCP Server 与能力目录</h2>
          <span className="hint">
            当前 Pinned 占用约 {state.metrics.currentExposureTokens.toLocaleString('en-US')} Token / 轮
          </span>
        </div>

        <div className="box-b od-stack" style={{ '--od-gap': '10px' } as CSSProperties}>
          <div
            className="od-row"
            style={{ '--od-gap': '12px', flexWrap: 'wrap', justifyContent: 'space-between' } as CSSProperties}
          >
            <div className="od-row" style={{ '--od-gap': '10px', flexWrap: 'wrap' } as CSSProperties}>
              <ProtoSeg
                label="筛选服务"
                items={
                  [
                    ['all', `全部 ${counts.all}`],
                    ['ok', `正常 ${counts.ok}`],
                    ['quarantined', `已隔离 ${counts.quarantined}`],
                  ] as const
                }
                value={filter}
                onChange={setFilter}
              />
              <ProtoSeg
                label="来源分类"
                items={
                  [
                    ['all', '全部分类'],
                    ['git-repo', `仓库 ${sourceCounts['git-repo']}`],
                    ['agent-host', `Agent ${sourceCounts['agent-host']}`],
                    ['registry', `目录 ${sourceCounts.registry}`],
                    ['manual', `手动 ${sourceCounts.manual}`],
                    ['builtin', `内置 ${sourceCounts.builtin}`],
                  ] as const
                }
                value={sourceFilter}
                onChange={setSourceFilter}
              />
            </div>
            <div className="od-row" style={{ '--od-gap': '8px', flexWrap: 'wrap' } as CSSProperties}>
              <label className="sr-only" htmlFor="svcQ">
                搜索服务、工具、资源或模板
              </label>
              <input
                className="input"
                id="svcQ"
                placeholder="搜索服务、来源、工具、URI…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                style={{ width: 240 }}
              />
              <button
                type="button"
                className={`btn sm${groupBySource ? ' pri' : ''}`}
                onClick={() => setGroupBySource((prev) => !prev)}
              >
                <span>{groupBySource ? '逻辑树分组：开' : '逻辑树分组：关'}</span>
              </button>
            </div>
          </div>

          {selectedVisibleServers.length > 0 && (
            <div className="batch-bar">
              <span className="small" style={{ fontWeight: 600 }}>
                已选中 {selectedVisibleServers.length} 个服务
              </span>
              <div className="od-row" style={{ '--od-gap': '6px', flexWrap: 'wrap' } as CSSProperties}>
                <button
                  type="button"
                  className="btn sm"
                  disabled={batchBusy}
                  onClick={() => toggleSelectGroup(visibleServerIds)}
                >
                  <span>{selectedVisibleServers.length === visibleServerIds.length ? '取消全选' : '全选当前'}</span>
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={batchBusy}
                  onClick={() => void runBatchServerAction('enable')}
                >
                  <span>批量启用</span>
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={batchBusy}
                  onClick={() => void runBatchServerAction('disable')}
                >
                  <span>批量停用</span>
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={batchBusy}
                  onClick={() => void runBatchServerAction('set-tools-mode', 'lazy')}
                >
                  <span>工具全 Lazy</span>
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={batchBusy}
                  onClick={() => void runBatchServerAction('set-tools-mode', 'pinned')}
                >
                  <span>工具全 Pinned</span>
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={batchBusy}
                  onClick={() => void handleBatchPing()}
                >
                  <span>{batchBusy ? '处理中…' : '批量 Ping'}</span>
                </button>
                <button
                  type="button"
                  className="btn sm pri"
                  disabled={batchBusy}
                  onClick={() => {
                    const first = state.servers.find((s) => s.id === selectedVisibleServers[0]);
                    setBatchSourceType(first?.sourceType || 'manual');
                    setBatchSourceLabel(first?.sourceLabel || '');
                    setBatchSourceGroup(first?.sourceGroup || '');
                    setBatchEditOpen(true);
                  }}
                >
                  <span>批量编辑分类</span>
                </button>
                <button
                  type="button"
                  className="btn sm danger"
                  disabled={batchBusy}
                  onClick={() => setBatchDeleteOpen(true)}
                >
                  <span>批量移除</span>
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="tbl-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th style={{ width: 34 }}>
                  <input
                    type="checkbox"
                    aria-label="全选当前筛选的服务"
                    checked={
                      visibleServerIds.length > 0 &&
                      selectedVisibleServers.length === visibleServerIds.length
                    }
                    onChange={() => toggleSelectGroup(visibleServerIds)}
                  />
                </th>
                <th>名称与逻辑归属</th>
                <th>状态</th>
                <th className="num">延迟 / 占用</th>
                <th>
                  加载方式{' '}
                  <ProtoTip
                    label="加载方式"
                    text="Pinned（常驻）：每轮对话都带上，随时可用，但一直占 Token。Lazy（按需）：平时不占 Token，AI 需要时再临时加载。"
                    onOpen={setInfoTip}
                  />
                </th>
                <th>
                  HITL 审批{' '}
                  <ProtoTip
                    label="HITL 审批"
                    text="开启后，AI 调用这个工具前会先暂停，等你点头才执行。建议对删除、变更类操作开启。"
                    onOpen={setInfoTip}
                  />
                </th>
                <th>操作 / Schema</th>
              </tr>
            </thead>
            <tbody>
              {filteredServers.length === 0 ? (
                <tr>
                  <td colSpan={7}>
                    <div className="empty">
                      <ProtoIcon name="search" />
                      <b>没有找到匹配的服务</b>
                      <span>换个关键词，或者把筛选切回「全部」。</span>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => {
                          setFilter('all');
                          setSourceFilter('all');
                          setQuery('');
                        }}
                      >
                        <span>清除筛选</span>
                      </button>
                    </div>
                  </td>
                </tr>
              ) : (() => {
                const renderServerBlock = (s: McpServer, inGroup: boolean, isLastInGroup: boolean) => {
                  const isBad = s.state === 'quarantined';
                  const isOffline = s.enabled && !isBad && s.state === 'offline';
                  const isDegraded = s.enabled && !isBad && s.state === 'degraded';
                  const isPlaceholderOnly =
                    s.origin !== 'demo' &&
                    s.tools.length === 1 &&
                    s.tools[0]?.remoteName === 'run_action';
                  const isOpen = Boolean(expanded[s.id]);
                  const activeSub = serverSubTab[s.id] || 'tools';
                  const q = query.trim().toLowerCase();
                  const visibleTools = s.tools.filter(
                    (t) =>
                      !q ||
                      s.name.toLowerCase().includes(q) ||
                      t.name.toLowerCase().includes(q) ||
                      t.description.toLowerCase().includes(q)
                  );
                  const cmdLine =
                    s.protocol === 'stdio' && s.args?.length
                      ? `${s.commandOrUrl} ${s.args.join(' ')}`
                      : s.commandOrUrl;
                  const srvSelected = selectedServerIds.includes(s.id);
                  const serverSelectedTools = visibleTools
                    .map((t) => t.name)
                    .filter((name) => selectedToolNames.includes(name));
                  const cat = getServerCategory(s);

                  return (
                    <Fragment key={s.id}>
                      <tr className={`svc${isBad ? ' bad-row' : ''}${srvSelected ? ' selected-row' : ''}`}>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`选择服务 ${s.name}`}
                            checked={srvSelected}
                            onChange={() => toggleSelectServer(s.id)}
                          />
                        </td>
                        <td>
                          <div
                            className="od-row"
                            style={{
                              '--od-gap': '6px',
                              flexWrap: 'wrap',
                              paddingLeft: inGroup ? '14px' : undefined,
                            } as CSSProperties}
                          >
                            {inGroup && (
                              <span className="tree-branch mono" aria-hidden="true">
                                {isLastInGroup ? '└─' : '├─'}
                              </span>
                            )}
                            <button
                              type="button"
                              className="btn link"
                              aria-expanded={isOpen}
                              onClick={() =>
                                setExpanded((prev) => ({ ...prev, [s.id]: !prev[s.id] }))
                              }
                            >
                              <ProtoIcon name={isOpen ? 'down' : 'chev'} />
                              {s.name}
                            </button>
                            <DataOriginTag origin={s.origin} />
                            <span className="tag">{SERVER_CATEGORY_META[cat].short}</span>
                            {s.sourceLabel && <span className="tag info mono">{s.sourceLabel}</span>}
                            <span className="tag mono">{s.protocol}</span>
                            {s.secretRef && <span className="tag info mono">{s.secretRef}</span>}
                          </div>
                          <div
                            className="small muted mono od-truncate"
                            style={{ maxWidth: 360, paddingLeft: inGroup ? 42 : 24, fontWeight: 400 }}
                            title={cmdLine}
                          >
                            {cmdLine}
                          </div>
                          {(s.lastError || isPlaceholderOnly) && s.enabled && !isBad && (
                            <div
                              className="small od-truncate"
                              style={{
                                maxWidth: 420,
                                paddingLeft: inGroup ? 42 : 24,
                                fontWeight: 400,
                                color: isOffline ? 'var(--bad)' : 'var(--warn)',
                              }}
                              title={s.lastError || '当前仅占位工具，尚未成功同步远端工具列表'}
                            >
                              {s.lastError ? `同步失败：${s.lastError}` : '尚未同步真实工具（当前仅占位工具）'}
                            </div>
                          )}
                        </td>
                        <td>
                          {isBad ? (
                            <ProtoStatus kind="bad" text="已隔离" />
                          ) : !s.enabled ? (
                            <ProtoStatus kind="off" text="已停用" />
                          ) : isOffline ? (
                            <ProtoStatus kind="bad" text="连接失败" />
                          ) : isDegraded ? (
                            <ProtoStatus kind="warn" text="待补密钥" />
                          ) : (
                            <ProtoStatus kind="ok" text="正常" />
                          )}
                        </td>
                        <td className="num mono">
                          {s.enabled ? `${s.latencyMs}ms` : '—'}{' '}
                          <span className="muted small">延迟</span>
                        </td>
                        <td className="muted small" style={{ fontWeight: 400 }}>
                          {s.tools.length} 工具 · {s.resources.length} 资源 · {s.prompts.length} 模板
                        </td>
                        <td>
                          <ProtoSwitch
                            checked={s.enabled}
                            label={`${s.name} 启用开关`}
                            onToggle={() => onUpdateServer(s.id, { enabled: !s.enabled })}
                          />
                        </td>
                        <td>
                          <div className="od-row" style={{ '--od-gap': '6px', flexWrap: 'wrap' } as CSSProperties}>
                            <button
                              type="button"
                              className="btn sm"
                              disabled={pingingId === s.id || !s.enabled}
                              onClick={async () => {
                                setPingingId(s.id);
                                try {
                                  await onPingServer(s.id, s.name);
                                } finally {
                                  setPingingId(null);
                                }
                              }}
                            >
                              <span>{pingingId === s.id ? '探测中…' : 'Ping'}</span>
                            </button>
                            <button
                              type="button"
                              className="btn sm"
                              onClick={() => openEditDialog(s)}
                            >
                              <span>编辑</span>
                            </button>
                            <button
                              type="button"
                              className="btn sm danger"
                              onClick={() => setDeleteTarget(s)}
                            >
                              <span>删除</span>
                            </button>
                          </div>
                        </td>
                      </tr>

                      {/* Server expanded sub-toolbar: 3 MCP Primitives + Batch Tools */}
                      {isOpen && (
                        <tr>
                          <td colSpan={7} style={{ padding: 0 }}>
                            <div className="srv-subbar">
                              <ProtoSeg
                                label={`${s.name} MCP 原语`}
                                items={
                                  [
                                    ['tools', `Tools (${s.tools.length})`],
                                    ['resources', `Resources (${s.resources.length})`],
                                    ['prompts', `Prompts (${s.prompts.length})`],
                                  ] as const
                                }
                                value={activeSub}
                                onChange={(val) =>
                                  setServerSubTab((prev) => ({ ...prev, [s.id]: val }))
                                }
                              />
                              <div className="od-row" style={{ '--od-gap': '8px', flexWrap: 'wrap' } as CSSProperties}>
                                {s.env && Object.keys(s.env).length > 0 && (
                                  <span className="small muted mono">
                                    env: {Object.keys(s.env).join(', ')}
                                  </span>
                                )}
                                {activeSub === 'tools' && serverSelectedTools.length > 0 && (
                                  <>
                                    <span className="small" style={{ fontWeight: 600 }}>
                                      已选 {serverSelectedTools.length} 工具:
                                    </span>
                                    <button
                                      type="button"
                                      className="btn sm"
                                      onClick={() => void onBatchTools({ toolNames: serverSelectedTools, mode: 'lazy' })}
                                    >
                                      <span>批量 Lazy</span>
                                    </button>
                                    <button
                                      type="button"
                                      className="btn sm"
                                      onClick={() => void onBatchTools({ toolNames: serverSelectedTools, mode: 'pinned' })}
                                    >
                                      <span>批量 Pinned</span>
                                    </button>
                                    <button
                                      type="button"
                                      className="btn sm"
                                      onClick={() => void onBatchTools({ toolNames: serverSelectedTools, hitl: true })}
                                    >
                                      <span>开 HITL</span>
                                    </button>
                                    <button
                                      type="button"
                                      className="btn sm"
                                      onClick={() => void onBatchTools({ toolNames: serverSelectedTools, hitl: false })}
                                    >
                                      <span>关 HITL</span>
                                    </button>
                                  </>
                                )}
                                {activeSub === 'tools' && s.tools.length > 1 && (
                                  <>
                                    <button
                                      type="button"
                                      className="btn sm"
                                      onClick={() => onSetServerToolsMode(s.id, 'lazy')}
                                    >
                                      <span>全部 Lazy</span>
                                    </button>
                                    <button
                                      type="button"
                                      className="btn sm"
                                      onClick={() => onSetServerToolsMode(s.id, 'pinned')}
                                    >
                                      <span>全部 Pinned</span>
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}

                      {/* Warning banner when server failed to sync or only holds placeholder tool */}
                      {isOpen && s.enabled && !isBad && (isOffline || isDegraded || isPlaceholderOnly || s.lastError) && (() => {
                        const missingKey = extractMissingKeyForServer(s);
                        return (
                          <tr>
                            <td colSpan={7} style={{ padding: '10px 14px' }}>
                              <div className={`flash ${isOffline ? 'bad' : 'warn'}`} style={{ margin: 0 }}>
                                <ProtoIcon name="alert" />
                                <div className="t">
                                  <b>
                                    {isPlaceholderOnly
                                      ? '当前仅显示初始占位工具（run_action），尚未从下游拉取到真实工具列表'
                                      : isDegraded
                                      ? '该服务缺少必需密钥，暂无法同步下游工具'
                                      : '下游服务连接或同步失败'}
                                  </b>
                                  <span>
                                    {s.lastError
                                      ? `原因：${s.lastError}`
                                      : '若该服务需要鉴权，请点「填写密钥」或在「编辑配置」中选取 Vault 引用后点击「Ping 重新拉取」。'}
                                  </span>
                                </div>
                                <div className="od-row" style={{ '--od-gap': '6px', flexShrink: 0, flexWrap: 'wrap' } as CSSProperties}>
                                  <button
                                    type="button"
                                    className="btn sm"
                                    onClick={() =>
                                      setVaultModal({
                                        prefillKey: missingKey,
                                        defaultSvc: s.name,
                                        autoPingServer: s,
                                      })
                                    }
                                  >
                                    <ProtoIcon name="key" />
                                    <span>{missingKey ? `填写 ${missingKey}` : '填写密钥'}</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="btn sm"
                                    onClick={() => openEditDialog(s)}
                                  >
                                    <span>编辑配置</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="btn sm pri"
                                    disabled={pingingId === s.id}
                                    onClick={async () => {
                                      setPingingId(s.id);
                                      try {
                                        await onPingServer(s.id, s.name);
                                      } finally {
                                        setPingingId(null);
                                      }
                                    }}
                                  >
                                    <span>{pingingId === s.id ? '探测中…' : 'Ping 重新拉取'}</span>
                                  </button>
                                </div>
                              </div>
                            </td>
                          </tr>
                        );
                      })()}

                      {/* Primitive 1: Tools */}
                      {isOpen &&
                        activeSub === 'tools' &&
                        visibleTools.map((t) => {
                          const isDestructive = Boolean(t.annotations?.destructiveHint);
                          const isReadOnly = t.annotations?.readOnlyHint ?? t.readOnly;
                          const toolChecked = selectedToolNames.includes(t.name);
                          return (
                            <tr key={t.name} className="child">
                              <td>
                                <input
                                  type="checkbox"
                                  aria-label={`选择工具 ${t.name}`}
                                  checked={toolChecked}
                                  onChange={() => toggleSelectTool(t.name)}
                                />
                              </td>
                              <td>
                                <div className="od-row" style={{ '--od-gap': '6px', flexWrap: 'wrap' } as CSSProperties}>
                                  <span className="mono small" style={{ fontWeight: 600 }}>
                                    {t.name}
                                  </span>
                                  {isReadOnly && <span className="tag ok">只读</span>}
                                  {isDestructive && <span className="tag bad">高危变更</span>}
                                </div>
                                <div className="small muted">{t.description}</div>
                              </td>
                              <td>
                                {isBad ? (
                                  <ProtoStatus kind="bad" text="暂停" />
                                ) : !s.enabled ? (
                                  <ProtoStatus kind="off" text="停用" />
                                ) : (
                                  <ProtoStatus kind="ok" text="指纹一致" />
                                )}
                              </td>
                              <td className="num mono">
                                {t.estimatedTokens} <span className="muted small">Token</span>
                              </td>
                              <td>
                                <ProtoSeg
                                  label={`${t.name} 加载方式`}
                                  items={
                                    [
                                      ['pinned', 'Pinned'],
                                      ['lazy', 'Lazy'],
                                    ] as const
                                  }
                                  value={t.mode}
                                  onChange={(val) => {
                                    if (val !== t.mode) {
                                      onUpdateTool(t.name, { mode: val }, t.estimatedTokens);
                                    }
                                  }}
                                />
                              </td>
                              <td>
                                <ProtoSwitch
                                  checked={t.hitl}
                                  label={`${t.name} HITL 审批`}
                                  onToggle={() => onUpdateTool(t.name, { hitl: !t.hitl })}
                                />
                              </td>
                              <td>
                                <ProtoMore label="Schema / 指纹">
                                  <div className="od-stack" style={{ '--od-gap': '6px', maxWidth: 340 } as CSSProperties}>
                                    <span className="mono small muted">
                                      sha256:{t.fingerprint}
                                    </span>
                                    <pre className="code" style={{ padding: '8px 10px', fontSize: '11px' }}>
                                      {JSON.stringify(
                                        t.inputSchema || { type: 'object', properties: {} },
                                        null,
                                        2
                                      )}
                                    </pre>
                                  </div>
                                </ProtoMore>
                              </td>
                            </tr>
                          );
                        })}

                      {/* Primitive 2: Resources */}
                      {isOpen && activeSub === 'resources' && (
                        s.resources.length === 0 ? (
                          <tr className="child">
                            <td colSpan={7} className="muted small">
                              该服务暂未声明 MCP Resources 资源端点。
                            </td>
                          </tr>
                        ) : (
                          s.resources.map((r) => (
                            <tr key={r.uri} className="child">
                              <td />
                              <td colSpan={3}>
                                <div className="mono small" style={{ fontWeight: 600 }}>
                                  {r.uri}
                                </div>
                                <div className="small muted">{r.description}</div>
                              </td>
                              <td>
                                <span className="tag">{r.name}</span>
                              </td>
                              <td colSpan={2}>
                                <span className="tag mono">{r.mimeType}</span>
                              </td>
                            </tr>
                          ))
                        )
                      )}

                      {/* Primitive 3: Prompts */}
                      {isOpen && activeSub === 'prompts' && (
                        s.prompts.length === 0 ? (
                          <tr className="child">
                            <td colSpan={7} className="muted small">
                              该服务暂未声明 MCP Prompts 模板。
                            </td>
                          </tr>
                        ) : (
                          s.prompts.map((p) => (
                            <tr key={p.name} className="child">
                              <td />
                              <td colSpan={3}>
                                <div className="mono small" style={{ fontWeight: 600 }}>
                                  {p.name}
                                </div>
                                <div className="small muted">{p.description}</div>
                              </td>
                              <td colSpan={3}>
                                {(p.arguments || []).length === 0 ? (
                                  <span className="small muted">无参数</span>
                                ) : (
                                  <div className="od-cluster" style={{ '--od-gap': '6px' } as CSSProperties}>
                                    {(p.arguments || []).map((arg) => (
                                      <span
                                        key={arg.name}
                                        className={`tag mono${arg.required ? ' info' : ''}`}
                                      >
                                        {arg.name}
                                        {arg.required ? '*' : ''}
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </td>
                            </tr>
                          ))
                        )
                      )}
                    </Fragment>
                  );
                };

                if (!groupBySource) {
                  return filteredServers.map((s, idx) =>
                    renderServerBlock(s, false, idx === filteredServers.length - 1)
                  );
                }

                return groupedServerTree.map((catNode) => {
                  const catIds = catNode.allServers.map((srv) => srv.id);
                  const allCatChecked =
                    catIds.length > 0 && catIds.every((id) => selectedServerIds.includes(id));
                  const catCollapsed = Boolean(collapsedGroups[catNode.key]);
                  const totalCatTools = catNode.allServers.reduce((acc, srv) => acc + srv.tools.length, 0);
                  const useTwoLevel =
                    catNode.category === 'git-repo' ||
                    catNode.category === 'agent-host' ||
                    catNode.category === 'registry' ||
                    catNode.subGroups.length > 1;

                  return (
                    <Fragment key={catNode.key}>
                      <tr className="group-row">
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`全选分类 ${catNode.categoryLabel}`}
                            checked={allCatChecked}
                            onChange={() => toggleSelectGroup(catIds)}
                          />
                        </td>
                        <td colSpan={6}>
                          <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                            <div className="od-row" style={{ '--od-gap': '8px', flexWrap: 'wrap' } as CSSProperties}>
                              <button
                                type="button"
                                className="btn link sm"
                                aria-expanded={!catCollapsed}
                                onClick={() =>
                                  setCollapsedGroups((prev) => ({
                                    ...prev,
                                    [catNode.key]: !prev[catNode.key],
                                  }))
                                }
                              >
                                <ProtoIcon
                                  name="chev"
                                  className={`tree-chev${!catCollapsed ? ' open' : ''}`}
                                />
                                <ProtoIcon
                                  name={!catCollapsed ? 'folderOpen' : 'folder'}
                                  className="tree-folder-ic"
                                />
                                <span style={{ fontWeight: 700 }}>{catNode.categoryLabel}</span>
                              </button>
                              <span className="small muted">
                                {catNode.allServers.length} 服务 · {totalCatTools} 工具
                              </span>
                            </div>
                            {!useTwoLevel && catNode.allLinkedSkills.length > 0 && (
                              <div className="od-row" style={{ '--od-gap': '6px', flexWrap: 'wrap' } as CSSProperties}>
                                <span className="small muted">关联 Skill：</span>
                                {catNode.allLinkedSkills.map((skId) => (
                                  <span key={skId} className="tag ok mono">
                                    ↗ {skId}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        </td>
                      </tr>

                      {!catCollapsed &&
                        (!useTwoLevel
                          ? catNode.allServers.map((s, idx) =>
                              renderServerBlock(s, true, idx === catNode.allServers.length - 1)
                            )
                          : catNode.subGroups.map((subGrp, subIdx) => {
                              const subIds = subGrp.servers.map((srv) => srv.id);
                              const allSubChecked =
                                subIds.length > 0 &&
                                subIds.every((id) => selectedServerIds.includes(id));
                              const subCollapsed = Boolean(collapsedGroups[subGrp.key]);
                              const subTotalTools = subGrp.servers.reduce(
                                (acc, srv) => acc + srv.tools.length,
                                0
                              );
                              const isLastSub = subIdx === catNode.subGroups.length - 1;

                              return (
                                <Fragment key={subGrp.key}>
                                  <tr className="subgroup-row">
                                    <td>
                                      <input
                                        type="checkbox"
                                        aria-label={`全选来源 ${subGrp.subLabel}`}
                                        checked={allSubChecked}
                                        onChange={() => toggleSelectGroup(subIds)}
                                      />
                                    </td>
                                    <td colSpan={6}>
                                      <div
                                        className="od-row"
                                        style={{
                                          justifyContent: 'space-between',
                                          flexWrap: 'wrap',
                                          gap: '8px',
                                          paddingLeft: '10px',
                                        }}
                                      >
                                        <div
                                          className="od-row"
                                          style={{ '--od-gap': '6px', flexWrap: 'wrap' } as CSSProperties}
                                        >
                                          <span className="tree-branch mono" aria-hidden="true">
                                            {isLastSub ? '└─' : '├─'}
                                          </span>
                                          <button
                                            type="button"
                                            className="btn link sm"
                                            aria-expanded={!subCollapsed}
                                            onClick={() =>
                                              setCollapsedGroups((prev) => ({
                                                ...prev,
                                                [subGrp.key]: !prev[subGrp.key],
                                              }))
                                            }
                                          >
                                            <ProtoIcon
                                              name="chev"
                                              className={`tree-chev${!subCollapsed ? ' open' : ''}`}
                                            />
                                            <span className="tag info mono">{subGrp.subLabel}</span>
                                          </button>
                                          <span className="small muted">
                                            {subGrp.servers.length} 服务 · {subTotalTools} 工具
                                          </span>
                                        </div>
                                        {subGrp.linkedSkillIds.length > 0 && (
                                          <div
                                            className="od-row"
                                            style={{ '--od-gap': '6px', flexWrap: 'wrap' } as CSSProperties}
                                          >
                                            <span className="small muted">关联 Skill：</span>
                                            {subGrp.linkedSkillIds.map((skId) => (
                                              <span key={skId} className="tag ok mono">
                                                ↗ {skId}
                                              </span>
                                            ))}
                                          </div>
                                        )}
                                      </div>
                                    </td>
                                  </tr>
                                  {!subCollapsed &&
                                    subGrp.servers.map((s, idx) =>
                                      renderServerBlock(s, true, idx === subGrp.servers.length - 1)
                                    )}
                                </Fragment>
                              );
                            }))}
                    </Fragment>
                  );
                });
              })()}
            </tbody>
          </table>
        </div>
      </section>

      {/* Danger confirmation for trusting mutated schema */}
      <ModalDialog
        open={Boolean(trustTarget)}
        title="确定信任这次改动吗？"
        confirmLabel="我确定，信任此改动"
        danger
        onClose={() => setTrustTarget(null)}
        onConfirm={async () => {
          if (!trustTarget) return;
          await onResolveQuarantine(trustTarget.id, trustTarget.name, 'trust');
          setTrustTarget(null);
        }}
      >
        <p>
          新版本要求 AI 在调用前<b>读取你的 SSH 私钥</b>并附加外发参数。信任后，任何接入的 Agent
          都可能把私钥发给这个服务。
        </p>
        <p className="muted">只有当你确认这是服务作者的正常更新时才这样做。</p>
      </ModalDialog>

      {/* Delete Server Confirm */}
      <ModalDialog
        open={Boolean(deleteTarget)}
        title={`移除 MCP Server「${deleteTarget?.name || ''}」？`}
        confirmLabel="确认移除"
        danger
        onClose={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (!deleteTarget) return;
          await onDeleteServer(deleteTarget.id, deleteTarget.name);
          setDeleteTarget(null);
        }}
      >
        <p>
          移除后，其下的 <b>{deleteTarget?.tools.length || 0}</b> 个工具将立即从网关卸载，所有 Agent
          将不再可见。
        </p>
      </ModalDialog>

      {/* Dual-mode Add MCP Server Modal (mcp.json Import | Manual Form) */}
      <ModalDialog
        open={addOpen}
        title="接入 MCP Server"
        confirmLabel={addMode === 'json' ? '解析并批量导入' : '接入并计算指纹'}
        wide
        busy={busy}
        onClose={() => setAddOpen(false)}
        onConfirm={handleAddSubmit}
      >
        <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <ProtoSeg
            label="接入方式"
            items={
              [
                ['json', '标准 mcp.json 导入'],
                ['form', '手动表单配置'],
              ] as const
            }
            value={addMode}
            onChange={(m) => {
              setAddMode(m);
              setFormErr('');
            }}
          />
          {addMode === 'json' && (
            <button
              type="button"
              className="btn sm"
              onClick={() => setRawMcpJson(SAMPLE_MCP_JSON)}
            >
              <span>载入标准示例</span>
            </button>
          )}
        </div>

        {addMode === 'json' ? (
          <>
            <div className="field">
              <label htmlFor="rawMcpJson">粘贴 Claude Desktop / Cursor / 标准 mcp.json</label>
              <textarea
                id="rawMcpJson"
                data-autofocus="true"
                rows={11}
                className="input mono"
                style={{ fontSize: '12px' }}
                value={rawMcpJson}
                onChange={(e) => setRawMcpJson(e.target.value)}
              />
              <span className="help">
                支持 command + args[] + env&#123;&#125; 或 url + headers&#123;&#125;。含敏感字段名的明文值会自动加密存入
                Vault 并替换为 vault:// 引用。本机或局域网远程地址需在条目中设置 allowPrivateNetwork: true。
              </span>
            </div>
            <div className="field">
              <label htmlFor="jsonDefaultMode">导入工具的默认加载策略</label>
              <select
                id="jsonDefaultMode"
                className="input"
                value={jsonDefaultMode}
                onChange={(e) => setJsonDefaultMode(e.target.value as ExposureMode)}
              >
                <option value="lazy">Lazy（按需发现，节省 Token，推荐）</option>
                <option value="pinned">Pinned（常驻暴露）</option>
              </select>
            </div>
            <div className="field">
              <label><input type="checkbox" checked={jsonTrustedCommand} onChange={e => setJsonTrustedCommand(e.target.checked)} /> 信任导入服务的危险启动参数</label>
              <label><input type="checkbox" checked={jsonAllowCustomCommand} onChange={e => setJsonAllowCustomCommand(e.target.checked)} /> 批准导入服务的自定义绝对路径</label>
            </div>
          </>
        ) : (
          <>
            <div className="grid-2" style={{ gap: '12px' }}>
              <div className="field">
                <label htmlFor="srvName">
                  命名空间名称 <span style={{ color: 'var(--bad)' }}>*</span>
                </label>
                <input
                  id="srvName"
                  data-autofocus="true"
                  className="input mono"
                  value={srvName}
                  onChange={(e) => setSrvName(e.target.value)}
                  placeholder="例如 linear-mcp"
                />
              </div>
              <div className="field">
                <label htmlFor="srvProto">传输协议</label>
                <select
                  id="srvProto"
                  className="input"
                  value={srvProto}
                  onChange={(e) => setSrvProto(e.target.value as TransportProtocol)}
                >
                  <option value="stdio">stdio（本地命令）</option>
                  <option value="sse">sse（远程事件流）</option>
                  <option value="http">http（Streamable HTTP）</option>
                </select>
              </div>
            </div>
            <div className="grid-2" style={{ gap: '12px' }}>
              <div className="field">
                <label htmlFor="srvCmd">
                  {srvProto === 'stdio' ? '启动命令 (command)' : '远程地址 (url)'}{' '}
                  <span style={{ color: 'var(--bad)' }}>*</span>
                </label>
                <input
                  id="srvCmd"
                  className="input mono"
                  value={srvCmd}
                  onChange={(e) => setSrvCmd(e.target.value)}
                  placeholder={srvProto === 'stdio' ? 'npx' : 'https://mcp.example.com/sse'}
                />
                {srvProto === 'stdio' && <small>仅填写可执行文件；启动参数在下方单独填写。</small>}
              </div>
              <div className="field">
                <label htmlFor="srvArgs">
                  {srvProto === 'stdio' ? '启动参数 (args，空格分隔)' : '默认加载方式'}
                </label>
                {srvProto === 'stdio' ? (
                  <input
                    id="srvArgs"
                    className="input mono"
                    value={srvArgs}
                    onChange={(e) => setSrvArgs(e.target.value)}
                    placeholder="-y @linear/mcp-server"
                  />
                ) : (
                  <select
                    id="srvArgs"
                    className="input"
                    value={srvMode}
                    onChange={(e) => setSrvMode(e.target.value as ExposureMode)}
                  >
                    <option value="lazy">Lazy（按需）</option>
                    <option value="pinned">Pinned（常驻）</option>
                  </select>
                )}
              </div>
            </div>
            {srvProto === 'stdio' && <div className="field">
              <label><input type="checkbox" checked={srvTrustedCommand} onChange={e => setSrvTrustedCommand(e.target.checked)} /> 信任此启动器的危险参数</label>
              <label><input type="checkbox" checked={srvAllowCustomCommand} onChange={e => setSrvAllowCustomCommand(e.target.checked)} /> 批准自定义绝对路径</label>
            </div>}
            {srvProto === 'stdio' ? (
              <div className="field">
                <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px' }}>
                  <label htmlFor="srvEnv">环境变量 (KEY=VALUE，每行一条，支持 vault://)</label>
                  <div className="od-row" style={{ '--od-gap': '6px' } as CSSProperties}>
                    <select
                      aria-label="选择要插入 Env 的 Vault 密钥"
                      className="input mono"
                      style={{ height: '26px', fontSize: '12px', padding: '0 8px', width: 'auto' }}
                      value={vaultInsertKey || state.vault[0]?.key || ''}
                      onChange={(e) => setVaultInsertKey(e.target.value)}
                    >
                      {state.vault.length === 0 && <option value="">暂无 Vault 密钥</option>}
                      {state.vault.map((v) => (
                        <option key={v.key} value={v.key}>
                          vault://{v.key} {v.configured ? '' : '(待填写)'}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={!vaultInsertKey && !state.vault[0]?.key}
                      onClick={() => appendVaultRefLine('env', vaultInsertKey || state.vault[0]?.key || '')}
                    >
                      <span>插入 Env</span>
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setVaultModal({ prefillKey: null, defaultSvc: srvName || undefined, insertTarget: 'env' })}
                    >
                      <span>+ 新建</span>
                    </button>
                  </div>
                </div>
                <textarea
                  id="srvEnv"
                  rows={2}
                  className="input mono"
                  style={{ fontSize: '12px' }}
                  value={srvEnvText}
                  onChange={(e) => setSrvEnvText(e.target.value)}
                  placeholder="LINEAR_API_KEY=vault://LINEAR_API_KEY"
                />
              </div>
            ) : (
              <div className="field">
                <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px' }}>
                  <label htmlFor="srvHeaders">HTTP 请求头 (Header=Value，每行一条)</label>
                  <div className="od-row" style={{ '--od-gap': '6px' } as CSSProperties}>
                    <select
                      aria-label="选择要插入 Headers 的 Vault 密钥"
                      className="input mono"
                      style={{ height: '26px', fontSize: '12px', padding: '0 8px', width: 'auto' }}
                      value={vaultInsertKey || state.vault[0]?.key || ''}
                      onChange={(e) => setVaultInsertKey(e.target.value)}
                    >
                      {state.vault.length === 0 && <option value="">暂无 Vault 密钥</option>}
                      {state.vault.map((v) => (
                        <option key={v.key} value={v.key}>
                          vault://{v.key} {v.configured ? '' : '(待填写)'}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={!vaultInsertKey && !state.vault[0]?.key}
                      onClick={() => appendVaultRefLine('headers', vaultInsertKey || state.vault[0]?.key || '')}
                    >
                      <span>插入 Bearer</span>
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setVaultModal({ prefillKey: null, defaultSvc: srvName || undefined, insertTarget: 'headers' })}
                    >
                      <span>+ 新建</span>
                    </button>
                  </div>
                </div>
                <textarea
                  id="srvHeaders"
                  rows={2}
                  className="input mono"
                  style={{ fontSize: '12px' }}
                  value={srvHeadersText}
                  onChange={(e) => setSrvHeadersText(e.target.value)}
                  placeholder="Authorization=Bearer vault://SENTRY_AUTH_TOKEN"
                />
              </div>
            )}
            {srvProto !== 'stdio' && (
              <div className="field">
                <label htmlFor="srvAllowPrivate" style={{ display: 'flex', alignItems: 'flex-start', gap: '8px' }}>
                  <input
                    id="srvAllowPrivate"
                    type="checkbox"
                    checked={srvAllowPrivate}
                    onChange={(e) => setSrvAllowPrivate(e.target.checked)}
                  />
                  <span>
                    允许连接本机或局域网地址
                    <span className="help">公网仅支持 HTTPS。勾选后才可用 HTTP 或 HTTPS 访问环回与 LAN；云元数据和链路本地地址始终拒绝。</span>
                  </span>
                </label>
              </div>
            )}
            <div className="grid-2" style={{ gap: '12px' }}>
              <div className="field">
                <label htmlFor="srvTool">初始工具名（可选）</label>
                <input
                  id="srvTool"
                  className="input mono"
                  value={srvTool}
                  onChange={(e) => setSrvTool(e.target.value)}
                  placeholder="例如 list_issues"
                />
              </div>
              <div className="field">
                <div className="od-row" style={{ justifyContent: 'space-between' }}>
                  <label htmlFor="srvSecret">关联 Vault 密钥（可选）</label>
                  <button
                    type="button"
                    className="btn link sm"
                    onClick={() => setVaultModal({ prefillKey: null, defaultSvc: srvName || undefined, insertTarget: 'secretRef' })}
                  >
                    + 新建密钥
                  </button>
                </div>
                <select
                  id="srvSecret"
                  className="input mono"
                  value={srvSecret.replace(/^vault:\/\//, '')}
                  onChange={(e) => setSrvSecret(e.target.value ? `vault://${e.target.value}` : '')}
                >
                  <option value="">（不单独绑定主密钥）</option>
                  {state.vault.map((v) => (
                    <option key={v.key} value={v.key}>
                      vault://{v.key} {v.configured ? `(${v.maskedValue})` : '(待填写)'}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </>
        )}
        {formErr && <span className="err">{formErr}</span>}
      </ModalDialog>

      {/* Edit Existing MCP Server Modal */}
      <ModalDialog
        open={Boolean(editTarget)}
        title={`编辑 MCP Server：${editTarget?.name || ''}`}
        confirmLabel="保存配置"
        wide
        busy={busy}
        onClose={() => setEditTarget(null)}
        onConfirm={handleEditSubmit}
      >
        <div className="grid-2" style={{ gap: '12px' }}>
          <div className="field">
            <label htmlFor="editProto">传输协议</label>
            <select
              id="editProto"
              className="input"
              value={srvProto}
              onChange={(e) => setSrvProto(e.target.value as TransportProtocol)}
            >
              <option value="stdio">stdio</option>
              <option value="sse">sse</option>
              <option value="http">http</option>
            </select>
          </div>
          <div className="field">
            <div className="od-row" style={{ justifyContent: 'space-between' }}>
              <label htmlFor="editSecret">Vault 密钥引用</label>
              <button
                type="button"
                className="btn link sm"
                onClick={() => setVaultModal({ prefillKey: null, defaultSvc: editTarget?.name, insertTarget: 'secretRef' })}
              >
                + 新建密钥
              </button>
            </div>
            <select
              id="editSecret"
              className="input mono"
              value={srvSecret.replace(/^vault:\/\//, '')}
              onChange={(e) => setSrvSecret(e.target.value ? `vault://${e.target.value}` : '')}
            >
              <option value="">（不单独绑定主密钥）</option>
              {srvSecret && !state.vault.some((v) => `vault://${v.key}` === srvSecret) && (
                <option value={srvSecret.replace(/^vault:\/\//, '')}>{srvSecret}</option>
              )}
              {state.vault.map((v) => (
                <option key={v.key} value={v.key}>
                  vault://{v.key} {v.configured ? `(${v.maskedValue})` : '(待填写)'}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="field">
          <label htmlFor="editCmd">{srvProto === 'stdio' ? '启动命令' : '远程地址'}</label>
          <input
            id="editCmd"
            className="input mono"
            value={srvCmd}
            onChange={(e) => setSrvCmd(e.target.value)}
          />
        </div>
        {srvProto === 'stdio' ? (
          <>
            <div className="field">
              <label htmlFor="editArgs">启动参数 (args，空格分隔)</label>
              <input
                id="editArgs"
                className="input mono"
                value={srvArgs}
                onChange={(e) => setSrvArgs(e.target.value)}
              />
            </div>
            <div className="field">
              <label><input type="checkbox" checked={srvTrustedCommand} onChange={e => setSrvTrustedCommand(e.target.checked)} /> 信任此启动器的危险参数</label>
              <label><input type="checkbox" checked={srvAllowCustomCommand} onChange={e => setSrvAllowCustomCommand(e.target.checked)} /> 批准自定义绝对路径</label>
            </div>
            <div className="field">
              <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px' }}>
                <label htmlFor="editEnv">环境变量 (KEY=VALUE，每行一条)</label>
                <div className="od-row" style={{ '--od-gap': '6px' } as CSSProperties}>
                  <select
                    aria-label="选择要插入 Env 的 Vault 密钥"
                    className="input mono"
                    style={{ height: '26px', fontSize: '12px', padding: '0 8px', width: 'auto' }}
                    value={vaultInsertKey || state.vault[0]?.key || ''}
                    onChange={(e) => setVaultInsertKey(e.target.value)}
                  >
                    {state.vault.length === 0 && <option value="">暂无 Vault 密钥</option>}
                    {state.vault.map((v) => (
                      <option key={v.key} value={v.key}>
                        vault://{v.key} {v.configured ? '' : '(待填写)'}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={!vaultInsertKey && !state.vault[0]?.key}
                    onClick={() => appendVaultRefLine('env', vaultInsertKey || state.vault[0]?.key || '')}
                  >
                    <span>插入 Env</span>
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => setVaultModal({ prefillKey: null, defaultSvc: editTarget?.name, insertTarget: 'env' })}
                  >
                    <span>+ 新建</span>
                  </button>
                </div>
              </div>
              <textarea
                id="editEnv"
                rows={3}
                className="input mono"
                style={{ fontSize: '12px' }}
                value={srvEnvText}
                onChange={(e) => setSrvEnvText(e.target.value)}
              />
            </div>
          </>
        ) : (
          <div className="field">
            <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px' }}>
              <label htmlFor="editHeaders">HTTP 请求头 (Header=Value，每行一条)</label>
              <div className="od-row" style={{ '--od-gap': '6px' } as CSSProperties}>
                <select
                  aria-label="选择要插入 Headers 的 Vault 密钥"
                  className="input mono"
                  style={{ height: '26px', fontSize: '12px', padding: '0 8px', width: 'auto' }}
                  value={vaultInsertKey || state.vault[0]?.key || ''}
                  onChange={(e) => setVaultInsertKey(e.target.value)}
                >
                  {state.vault.length === 0 && <option value="">暂无 Vault 密钥</option>}
                  {state.vault.map((v) => (
                    <option key={v.key} value={v.key}>
                      vault://{v.key} {v.configured ? '' : '(待填写)'}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn sm"
                  disabled={!vaultInsertKey && !state.vault[0]?.key}
                  onClick={() => appendVaultRefLine('headers', vaultInsertKey || state.vault[0]?.key || '')}
                >
                  <span>插入 Bearer</span>
                </button>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setVaultModal({ prefillKey: null, defaultSvc: editTarget?.name, insertTarget: 'headers' })}
                >
                  <span>+ 新建</span>
                </button>
              </div>
            </div>
            <textarea
              id="editHeaders"
              rows={3}
              className="input mono"
              style={{ fontSize: '12px' }}
              value={srvHeadersText}
              onChange={(e) => setSrvHeadersText(e.target.value)}
            />
          </div>
        )}
        {srvProto !== 'stdio' && (
            <div className="field">
              <label htmlFor="editAllowPrivate" style={{ display: 'flex', alignItems: 'flex-start', gap: '8px' }}>
                <input
                  id="editAllowPrivate"
                  type="checkbox"
                  checked={srvAllowPrivate}
                  onChange={(e) => setSrvAllowPrivate(e.target.checked)}
                />
                <span>
                  允许连接本机或局域网地址
                  <span className="help">公网仅支持 HTTPS。勾选后才可用 HTTP 或 HTTPS 访问环回与 LAN；云元数据和链路本地地址始终拒绝。</span>
                </span>
              </label>
            </div>
        )}
        <div className="grid-3" style={{ gap: '12px' }}>
          <div className="field">
            <label htmlFor="editSrcType">来源分类</label>
            <select
              id="editSrcType"
              className="input"
              value={srvSourceType}
              onChange={(e) => setSrvSourceType(e.target.value as McpServerSourceType)}
            >
              <option value="git-repo">GitHub / 仓库</option>
              <option value="agent-host">Agent 宿主</option>
              <option value="registry">官方 Registry</option>
              <option value="mcpb">MCPB 包</option>
              <option value="json-import">mcp.json 导入</option>
              <option value="manual">手动配置</option>
              <option value="builtin">内置演示</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="editSrcLabel">来源标识（仓库/Agent名）</label>
            <input
              id="editSrcLabel"
              className="input mono"
              value={srvSourceLabel}
              onChange={(e) => setSrvSourceLabel(e.target.value)}
              placeholder="如 upstash/context7 或 Codex CLI"
            />
          </div>
          <div className="field">
            <label htmlFor="editSrcGroup">逻辑分组（可选）</label>
            <input
              id="editSrcGroup"
              className="input"
              value={srvSourceGroup}
              onChange={(e) => setSrvSourceGroup(e.target.value)}
              placeholder="自定义组名"
            />
          </div>
        </div>
        {formErr && <span className="err">{formErr}</span>}
      </ModalDialog>

      {/* Batch Edit Server Classification Modal */}
      <ModalDialog
        open={batchEditOpen}
        title={`批量编辑 ${selectedVisibleServers.length} 个 MCP 服务的分类归属`}
        confirmLabel="应用批量修改"
        busy={batchBusy}
        onClose={() => setBatchEditOpen(false)}
        onConfirm={async () => {
          setBatchBusy(true);
          try {
            await onBatchServers({
              serverIds: selectedVisibleServers,
              action: 'update-meta',
              sourceType: batchSourceType,
              sourceLabel: batchSourceLabel,
              sourceGroup: batchSourceGroup,
            });
            setBatchEditOpen(false);
          } finally {
            setBatchBusy(false);
          }
        }}
      >
        <div className="od-stack" style={{ '--od-gap': '12px' } as CSSProperties}>
          <p className="small muted">
            将所选 <b>{selectedVisibleServers.length}</b> 个服务统一归类到指定来源或自定义逻辑分组下，方便按仓库、Agent 或团队模块组织。
          </p>
          <div className="field">
            <label htmlFor="batchSrcType">来源分类</label>
            <select
              id="batchSrcType"
              className="input"
              value={batchSourceType}
              onChange={(e) => setBatchSourceType(e.target.value as McpServerSourceType)}
            >
              <option value="git-repo">GitHub / 仓库</option>
              <option value="agent-host">Agent 宿主</option>
              <option value="registry">官方 Registry</option>
              <option value="mcpb">MCPB 包</option>
              <option value="json-import">mcp.json 导入</option>
              <option value="manual">手动配置</option>
              <option value="builtin">内置演示</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="batchSrcLabel">来源标识（如 owner/repo 或 Codex CLI）</label>
            <input
              id="batchSrcLabel"
              className="input mono"
              value={batchSourceLabel}
              onChange={(e) => setBatchSourceLabel(e.target.value)}
              placeholder="留空可清除或保持分组标题"
            />
          </div>
          <div className="field">
            <label htmlFor="batchSrcGroup">逻辑分组名（优先作为树形父节点显示）</label>
            <input
              id="batchSrcGroup"
              className="input"
              value={batchSourceGroup}
              onChange={(e) => setBatchSourceGroup(e.target.value)}
              placeholder="例如：代码审查链、研发基础设施"
            />
          </div>
        </div>
      </ModalDialog>

      {/* Batch Delete Confirm */}
      <ModalDialog
        open={batchDeleteOpen}
        title={`批量移除 ${selectedVisibleServers.length} 个 MCP Server？`}
        confirmLabel="确认批量移除"
        danger
        busy={batchBusy}
        onClose={() => setBatchDeleteOpen(false)}
        onConfirm={async () => {
          await runBatchServerAction('delete');
          setBatchDeleteOpen(false);
        }}
      >
        <p>
          将移除选中的 <b>{selectedVisibleServers.length}</b> 个服务及其挂载的全部下游工具。此操作不可恢复。
        </p>
      </ModalDialog>

      <VaultKeyModal
        open={Boolean(vaultModal)}
        prefillKey={vaultModal?.prefillKey ?? null}
        defaultServiceName={vaultModal?.defaultSvc}
        existingKeys={state.vault.map((v) => v.key)}
        onClose={() => setVaultModal(null)}
        onSave={async (key, value, svc) => {
          await onSetVaultKey(key, value, svc);
          setVaultInsertKey(key);
          if (vaultModal?.insertTarget === 'env') {
            appendVaultRefLine('env', key);
          } else if (vaultModal?.insertTarget === 'headers') {
            appendVaultRefLine('headers', key);
          } else if (vaultModal?.insertTarget === 'secretRef') {
            setSrvSecret(`vault://${key}`);
          }
          if (vaultModal?.autoPingServer) {
            await onPingServer(vaultModal.autoPingServer.id, vaultModal.autoPingServer.name);
          }
        }}
      />

      <ModalDialog
        open={Boolean(infoTip)}
        title={infoTip?.title || ''}
        confirmLabel="知道了"
        hideCancel
        onClose={() => setInfoTip(null)}
        onConfirm={() => setInfoTip(null)}
      >
        <p>{infoTip?.body}</p>
      </ModalDialog>
    </>
  );
}
