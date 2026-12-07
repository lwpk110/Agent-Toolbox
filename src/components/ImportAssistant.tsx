import { useState, type CSSProperties } from 'react';
import { api } from '../lib/api';
import type { GatewayStateSnapshot } from '../types/toolbox';
import { ProtoIcon } from './ProtoIcon';
import { ProtoSeg, ProtoStatus } from './ProtoPrimitives';
import { VaultKeyModal } from './VaultKeyModal';

type ImportTab = 'paste' | 'url' | 'registry';

const SAMPLE_MCP_CONFIG = JSON.stringify(
  {
    mcpServers: {
      filesystem: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
      },
    },
  },
  null,
  2
);

const SAMPLE_SKILL_MD = `---
name: api-contract-reviewer
version: 1.0.0
description: 检查 REST / JSON-RPC 接口定义与错误码规范
---
# API 契约审查 SOP
1. 检查接口返回信封与错误码一致性
2. 核对入参校验与敏感字段脱敏`;

interface ImportAssistantProps {
  state: GatewayStateSnapshot;
  onState: (state: GatewayStateSnapshot) => void;
  onSetVaultKey: (key: string, value: string, serviceName?: string) => Promise<void>;
  onNavigateVault: () => void;
}

export function ImportAssistant({
  state,
  onState,
  onSetVaultKey,
  onNavigateVault,
}: ImportAssistantProps) {
  const [tab, setTab] = useState<ImportTab>('paste');
  const [material, setMaterial] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [query, setQuery] = useState('');
  const [allowPrivateNetwork, setAllowPrivateNetwork] = useState(false);
  const [entries, setEntries] = useState<any[]>([]);
  const [searchedOnce, setSearchedOnce] = useState(false);
  const [preview, setPreview] = useState<any>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [trustedCommand, setTrustedCommand] = useState(false);
  const [allowCustomCommand, setAllowCustomCommand] = useState(false);
  const [selectedOptionalKeys, setSelectedOptionalKeys] = useState<string[]>([]);
  const [selectedSkillSubdirs, setSelectedSkillSubdirs] = useState<string[]>([]);
  const [overwriteSkill, setOverwriteSkill] = useState(false);
  const [fillKeyModal, setFillKeyModal] = useState<{ key: string; serviceName?: string } | null>(null);

  async function submit(input: { material?: string; repoUrl?: string; registryEntry?: unknown }) {
    setError('');
    setBusy(true);
    setTrustedCommand(false);
    setAllowCustomCommand(false);
    setSelectedOptionalKeys([]);
    setSelectedSkillSubdirs([]);
    setOverwriteSkill(false);
    try {
      const nextPreview = await api.previewImport({ ...input, allowPrivateNetwork });
      setPreview(nextPreview);
      if (nextPreview?.preview?.kind === 'skill-collection' && Array.isArray(nextPreview.preview.candidates)) {
        const defaults = nextPreview.preview.candidates
          .filter((c: any) => !c.alreadyImported)
          .map((c: any) => String(c.subdir));
        setSelectedSkillSubdirs(
          defaults.length > 0
            ? defaults
            : nextPreview.preview.candidates[0]
              ? [String(nextPreview.preview.candidates[0].subdir)]
              : []
        );
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleRegistrySearch() {
    setError('');
    setBusy(true);
    setSearchedOnce(true);
    try {
      setEntries(await api.searchRegistry(query));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const p = preview?.preview;
  const previewTitle = p?.name || p?.id || p?.repo || '待导入项目';
  const previewKindLabel = p?.protocol
    ? `MCP 服务 (${p.protocol})`
    : p?.kind === 'skill-collection'
      ? `Skill 合集 (${Array.isArray(p?.candidates) ? p.candidates.length : 0} 个)`
      : 'Skill 技能包';

  return (
    <section className="box" aria-labelledby="import-assistant-title">
      <div className="box-h">
        <div className="od-fill">
          <h2 id="import-assistant-title">快捷导入（MCP 服务 / Skill 技能包）</h2>
          <span className="hint">支持粘贴配置、填写 GitHub / 文件链接或搜索官方目录；导入前会先做安全检查与预览</span>
        </div>
        <ProtoSeg
          label="选择导入方式"
          items={
            [
              ['paste', '粘贴配置'],
              ['url', '网址 / GitHub'],
              ['registry', '官方目录'],
            ] as const
          }
          value={tab}
          onChange={(next) => {
            setTab(next);
            setError('');
          }}
        />
      </div>

      <div className="box-b">
        <div className="od-stack" style={{ '--od-gap': '12px' } as CSSProperties}>
          {tab === 'paste' && (
            <div className="field">
              <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                <label htmlFor="importMaterialInput">粘贴 mcp.json、单个服务配置或 SKILL.md</label>
                <div className="od-row" style={{ '--od-gap': '6px' } as CSSProperties}>
                  <button
                    type="button"
                    className="chip-btn"
                    onClick={() => {
                      setMaterial(SAMPLE_MCP_CONFIG);
                      setError('');
                    }}
                  >
                    填入 MCP 示例
                  </button>
                  <button
                    type="button"
                    className="chip-btn"
                    onClick={() => {
                      setMaterial(SAMPLE_SKILL_MD);
                      setError('');
                    }}
                  >
                    填入 Skill 示例
                  </button>
                </div>
              </div>
              <textarea
                id="importMaterialInput"
                className="input mono"
                value={material}
                onChange={(e) => setMaterial(e.target.value)}
                rows={5}
                placeholder={'{\n  "mcpServers": {\n    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"] }\n  }\n}'}
              />
              <div className="od-row" style={{ justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="btn pri"
                  disabled={busy || !material.trim()}
                  onClick={() => submit({ material })}
                >
                  <span>{busy ? '解析中…' : '解析并预览'}</span>
                </button>
              </div>
            </div>
          )}

          {tab === 'url' && (
            <div className="od-stack" style={{ '--od-gap': '10px' } as CSSProperties}>
              <div className="field">
                <label htmlFor="importRepoUrlInput">GitHub 仓库或配置文件 URL</label>
                <input
                  id="importRepoUrlInput"
                  className="input mono"
                  value={repoUrl}
                  onChange={(e) => setRepoUrl(e.target.value)}
                  placeholder="https://github.com/org/repo 或 mcp.json / SKILL.md 文件直链"
                />
                <span className="help">会自动识别仓库中的 mcp.json 或 SKILL.md，并校验外网出站地址安全性。</span>
              </div>
              <label className="od-row small muted" style={{ '--od-gap': '8px', cursor: 'pointer' } as CSSProperties}>
                <input
                  type="checkbox"
                  checked={allowPrivateNetwork}
                  onChange={(e) => setAllowPrivateNetwork(e.target.checked)}
                />
                <span>允许访问本机或内网地址（如 localhost / 192.168.x.x，默认关闭以防内网探测）</span>
              </label>
              <div className="od-row" style={{ justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="btn pri"
                  disabled={busy || !repoUrl.trim()}
                  onClick={() => submit({ repoUrl })}
                >
                  <span>{busy ? '拉取中…' : '拉取并预览'}</span>
                </button>
              </div>
            </div>
          )}

          {tab === 'registry' && (
            <div className="od-stack" style={{ '--od-gap': '10px' } as CSSProperties}>
              <div className="field">
                <label htmlFor="importRegistryInput">搜索官方 MCP Registry（registry.modelcontextprotocol.io）</label>
                <div className="od-row" style={{ '--od-gap': '8px' } as CSSProperties}>
                  <input
                    id="importRegistryInput"
                    className="input od-fill"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !busy) {
                        e.preventDefault();
                        void handleRegistrySearch();
                      }
                    }}
                    placeholder="输入服务名或关键词，例如 github、postgres、fetch"
                  />
                  <button
                    type="button"
                    className="btn pri"
                    disabled={busy}
                    onClick={handleRegistrySearch}
                  >
                    <span>{busy ? '搜索中…' : '搜索'}</span>
                  </button>
                </div>
              </div>

              {entries.length > 0 ? (
                <div className="od-stack" style={{ '--od-gap': '6px' } as CSSProperties}>
                  {entries.map((entry, index) => (
                    <div
                      key={`${entry.name || entry.title || index}`}
                      className="list-row"
                      style={{ border: '1px solid var(--line)', borderRadius: 'var(--r)', padding: '8px 12px' }}
                    >
                      <div className="od-fill">
                        <div style={{ fontWeight: 600 }}>{entry.name || entry.title}</div>
                        {entry.description && <div className="small muted od-truncate">{entry.description}</div>}
                      </div>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={busy}
                        onClick={() => submit({ registryEntry: entry })}
                      >
                        <span>解析预览</span>
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                searchedOnce && !busy && !error && (
                  <p className="small muted">未搜索到匹配的官方 MCP 服务，可尝试更换关键词。</p>
                )
              )}
            </div>
          )}

          {error && (
            <div className="flash bad">
              <ProtoIcon name="alert" />
              <div className="t">
                <b>导入解析失败</b>
                <span>{error}</span>
              </div>
            </div>
          )}

          {preview && p && (
            <div
              className="od-stack"
              style={
                {
                  '--od-gap': '10px',
                  borderTop: '1px solid var(--line)',
                  paddingTop: '14px',
                } as CSSProperties
              }
            >
              <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                <div className="od-row" style={{ '--od-gap': '8px' } as CSSProperties}>
                  <ProtoStatus kind="ok" text="预览就绪" />
                  <b>{previewTitle}</b>
                  <span className="tag">{previewKindLabel}</span>
                </div>
                <span className="small muted mono">{p.commandOrUrl || ''}</span>
              </div>

              {p.kind === 'skill-collection' && Array.isArray(p.candidates) ? (
                <div className="od-stack" style={{ '--od-gap': '8px' } as CSSProperties}>
                  <div className="od-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                    <span className="small muted">
                      仓库 <span className="mono">{p.repo}@{p.ref}</span> 检测到多个 Skill，请勾选要导入到 Skill 中心的目录包：
                    </span>
                    <div className="od-row" style={{ '--od-gap': '6px' } as CSSProperties}>
                      <button
                        type="button"
                        className="chip-btn"
                        onClick={() => setSelectedSkillSubdirs(p.candidates.map((c: any) => String(c.subdir)))}
                      >
                        全选
                      </button>
                      <button
                        type="button"
                        className="chip-btn"
                        onClick={() => setSelectedSkillSubdirs([])}
                      >
                        清空
                      </button>
                    </div>
                  </div>
                  <div className="od-stack" style={{ '--od-gap': '6px', maxHeight: '220px', overflowY: 'auto' } as CSSProperties}>
                    {p.candidates.map((cand: any) => {
                      const checked = selectedSkillSubdirs.includes(cand.subdir);
                      return (
                        <label
                          key={cand.subdir || cand.id}
                          className="list-row"
                          style={{ border: '1px solid var(--line)', borderRadius: 'var(--r)', padding: '8px 10px', cursor: 'pointer' }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              setSelectedSkillSubdirs((prev) =>
                                e.target.checked
                                  ? [...prev, cand.subdir]
                                  : prev.filter((item) => item !== cand.subdir)
                              );
                            }}
                          />
                          <div className="od-fill">
                            <div className="od-row" style={{ '--od-gap': '6px', flexWrap: 'wrap' } as CSSProperties}>
                              <span className="mono" style={{ fontWeight: 600 }}>{cand.id}</span>
                              <span className="tag mono">v{cand.version}</span>
                              {cand.subdir && <span className="small muted mono">{cand.subdir}</span>}
                              {cand.hasScripts && <span className="tag">含脚本</span>}
                              {cand.alreadyImported && <span className="tag">已存在</span>}
                            </div>
                            <div className="small muted">{cand.summary}</div>
                          </div>
                          <span className="small muted mono">{cand.fileCount} 文件</span>
                        </label>
                      );
                    })}
                  </div>
                  {p.candidates.some((c: any) => selectedSkillSubdirs.includes(c.subdir) && c.hasScripts) && (
                    <div className="flash warn">
                      <ProtoIcon name="alert" />
                      <div className="t">
                        <b>包含可执行脚本</b>
                        <span>所选 Skill 目录中含有 scripts/* 脚本文件，请确认仓库来源可信后再导入。</span>
                      </div>
                    </div>
                  )}
                  {p.candidates.some((c: any) => selectedSkillSubdirs.includes(c.subdir) && c.alreadyImported) && (
                    <label className="od-row small" style={{ '--od-gap': '8px', cursor: 'pointer' } as CSSProperties}>
                      <input
                        type="checkbox"
                        checked={overwriteSkill}
                        onChange={(e) => setOverwriteSkill(e.target.checked)}
                      />
                      <span>覆盖已存在的同名 Skill</span>
                    </label>
                  )}
                </div>
              ) : (
                <>
                  <pre className="code">{JSON.stringify(p, null, 2)}</pre>
                  {p.kind === 'skill' && p.hasScripts && (
                    <div className="flash warn">
                      <ProtoIcon name="alert" />
                      <div className="t">
                        <b>Skill 目录包含可执行脚本</b>
                        <span>检测到 {(p.scriptPaths as string[] | undefined)?.join(', ')}，导入后受整包 SHA-256 指纹锁保护。</span>
                      </div>
                    </div>
                  )}
                  {p.kind === 'skill' && p.alreadyImported && (
                    <label className="od-row small" style={{ '--od-gap': '8px', cursor: 'pointer' } as CSSProperties}>
                      <input
                        type="checkbox"
                        checked={overwriteSkill}
                        onChange={(e) => setOverwriteSkill(e.target.checked)}
                      />
                      <span>覆盖已存在的同名 Skill（当前版本 v{p.existingVersion || '?'}）</span>
                    </label>
                  )}
                </>
              )}

              {(Array.isArray(p.vaultRefs) && p.vaultRefs.length > 0) && (
                <div className="od-stack" style={{ '--od-gap': '6px' } as CSSProperties}>
                  <div className="od-row" style={{ justifyContent: 'space-between' }}>
                    <span className="small" style={{ fontWeight: 600 }}>关联的 Vault 密钥</span>
                    <button type="button" className="btn link sm" onClick={onNavigateVault}>
                      打开密钥管理 →
                    </button>
                  </div>
                  {(p.vaultRefs as string[]).map((refStr) => {
                    const keyName = refStr.replace(/^vault:\/\//, '');
                    const entry = state.vault.find((v) => v.key === keyName);
                    const ready = Boolean(entry?.configured);
                    return (
                      <div
                        key={refStr}
                        className="list-row"
                        style={{ border: '1px solid var(--line)', borderRadius: 'var(--r)', padding: '6px 10px' }}
                      >
                        <span className="mono small od-fill">{refStr}</span>
                        <ProtoStatus kind={ready ? 'ok' : 'warn'} text={ready ? '已就绪' : '待填写'} />
                        {!ready && (
                          <button
                            type="button"
                            className="btn sm pri"
                            onClick={() => setFillKeyModal({ key: keyName, serviceName: previewTitle })}
                          >
                            <span>立即填写</span>
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {Array.isArray(p.optionalEnvVars) && p.optionalEnvVars.length > 0 && (
                <div className="od-stack" style={{ '--od-gap': '6px' } as CSSProperties}>
                  <span className="small" style={{ fontWeight: 600 }}>
                    可选环境变量（不勾选也可免费导入，勾选后将自动绑定至 Vault 供后续填写）
                  </span>
                  {(p.optionalEnvVars as Array<{ name: string; description?: string; defaultVaultKey: string }>).map(
                    (opt) => {
                      const checked = selectedOptionalKeys.includes(opt.name);
                      const entry = state.vault.find((v) => v.key === opt.defaultVaultKey);
                      return (
                        <div
                          key={opt.name}
                          className="list-row"
                          style={{ border: '1px solid var(--line)', borderRadius: 'var(--r)', padding: '6px 10px' }}
                        >
                          <label className="od-row od-fill small" style={{ '--od-gap': '8px', cursor: 'pointer' } as CSSProperties}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                setSelectedOptionalKeys((prev) =>
                                  e.target.checked
                                    ? [...prev, opt.name]
                                    : prev.filter((item) => item !== opt.name)
                                );
                              }}
                            />
                            <span className="mono">{opt.name}</span>
                            {opt.description && <span className="muted">· {opt.description}</span>}
                          </label>
                          {checked && (
                            entry?.configured ? (
                              <ProtoStatus kind="ok" text="Vault 已就绪" />
                            ) : (
                              <button
                                type="button"
                                className="btn sm"
                                onClick={() =>
                                  setFillKeyModal({ key: opt.defaultVaultKey, serviceName: previewTitle })
                                }
                              >
                                <span>预填密钥</span>
                              </button>
                            )
                          )}
                        </div>
                      );
                    }
                  )}
                </div>
              )}

              {p.protocol === 'stdio' && (p.requiresCommandTrust || p.requiresCustomCommandApproval) && (
                <div className="flash warn">
                  <ProtoIcon name="alert" />
                  <div className="od-stack" style={{ '--od-gap': '6px', flex: 1 } as CSSProperties}>
                    <b>需要人工安全确认</b>
                    {p.requiresCommandTrust && (
                      <label className="od-row small" style={{ '--od-gap': '8px', cursor: 'pointer' } as CSSProperties}>
                        <input
                          type="checkbox"
                          checked={trustedCommand}
                          onChange={(e) => setTrustedCommand(e.target.checked)}
                        />
                        <span>我确认信任该命令的启动参数</span>
                      </label>
                    )}
                    {p.requiresCustomCommandApproval && (
                      <label className="od-row small" style={{ '--od-gap': '8px', cursor: 'pointer' } as CSSProperties}>
                        <input
                          type="checkbox"
                          checked={allowCustomCommand}
                          onChange={(e) => setAllowCustomCommand(e.target.checked)}
                        />
                        <span>我确认批准执行该自定义本地绝对路径程序</span>
                      </label>
                    )}
                  </div>
                </div>
              )}

              <div className="od-row" style={{ justifyContent: 'flex-end', '--od-gap': '8px' } as CSSProperties}>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => {
                    setPreview(undefined);
                    setTrustedCommand(false);
                    setAllowCustomCommand(false);
                  }}
                >
                  <span>取消</span>
                </button>
                <button
                  type="button"
                  className="btn pri"
                  disabled={busy || (p.kind === 'skill-collection' && selectedSkillSubdirs.length === 0)}
                  onClick={async () => {
                    setBusy(true);
                    setError('');
                    try {
                      if (p.kind === 'skill-collection') {
                        const res = await api.importRemoteSkills({
                          repoUrl: p.repoUrl || repoUrl,
                          ref: p.ref,
                          subdirs: selectedSkillSubdirs,
                          allowPrivateNetwork,
                          overwrite: overwriteSkill,
                        });
                        onState(res.data);
                      } else {
                        onState(
                          await api.confirmImport(preview.confirmationId, {
                            trustedCommand,
                            allowCustomCommand,
                            selectedOptionalEnvKeys: selectedOptionalKeys,
                            overwrite: overwriteSkill,
                          })
                        );
                      }
                      setPreview(undefined);
                      setTrustedCommand(false);
                      setAllowCustomCommand(false);
                      setSelectedOptionalKeys([]);
                      setSelectedSkillSubdirs([]);
                      setOverwriteSkill(false);
                      setMaterial('');
                      setRepoUrl('');
                    } catch (e) {
                      setError((e as Error).message);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  <span>
                    {busy
                      ? '导入中…'
                      : p.kind === 'skill-collection'
                        ? `导入所选 Skill (${selectedSkillSubdirs.length})`
                        : '确认导入到网关'}
                  </span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      <VaultKeyModal
        open={Boolean(fillKeyModal)}
        prefillKey={fillKeyModal?.key ?? null}
        defaultServiceName={fillKeyModal?.serviceName}
        existingKeys={state.vault.map((v) => v.key)}
        onClose={() => setFillKeyModal(null)}
        onSave={onSetVaultKey}
      />
    </section>
  );
}
