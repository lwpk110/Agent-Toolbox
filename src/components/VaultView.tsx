import { useState, type CSSProperties } from 'react';
import type { GatewayStateSnapshot, VaultEntry } from '../types/toolbox';
import { ProtoIcon } from './ProtoIcon';
import { ProtoSeg, ProtoStatus, ProtoTip } from './ProtoPrimitives';
import { ModalDialog } from './ModalDialog';
import { VaultKeyModal } from './VaultKeyModal';

interface VaultViewProps {
  state: GatewayStateSnapshot;
  onSetVaultKey: (key: string, value: string, serviceName?: string) => Promise<void>;
  onDeleteVaultKey: (key: string) => Promise<void>;
  onNavigate: (view: 'gateway' | 'sync') => void;
  onCopy: (text: string, label: string) => void;
}

type VaultCategoryKey = 'mcp' | 'sync' | 'unassigned';

const VAULT_CATEGORY_META: Record<VaultCategoryKey, { label: string; order: number }> = {
  mcp: { label: 'MCP 服务凭据', order: 1 },
  sync: { label: 'GitHub / 同步凭据', order: 2 },
  unassigned: { label: '通用 / 未绑定凭据', order: 3 },
};

function getVaultCategory(v: VaultEntry, syncSecretRef?: string): VaultCategoryKey {
  const refs = v.referencedBy || [];
  if (
    refs.includes('GitHub 同步') ||
    syncSecretRef === `vault://${v.key}` ||
    v.key.startsWith('GITHUB_')
  ) {
    return 'sync';
  }
  if (refs.length > 0 || (v.serviceName && v.serviceName !== '未绑定服务')) {
    return 'mcp';
  }
  return 'unassigned';
}

export function VaultView({
  state,
  onSetVaultKey,
  onDeleteVaultKey,
  onNavigate,
  onCopy,
}: VaultViewProps) {
  const [filter, setFilter] = useState<'all' | 'missing' | 'configured'>('all');
  const [categoryFilter, setCategoryFilter] = useState<'all' | VaultCategoryKey>('all');
  const [query, setQuery] = useState('');
  const [keyModal, setKeyModal] = useState<{
    prefillKey: string | null;
    defaultSvc?: string;
    isRotate?: boolean;
  } | null>(null);
  const [delKeyTarget, setDelKeyTarget] = useState<VaultEntry | null>(null);
  const [infoTip, setInfoTip] = useState<{ title: string; body: string } | null>(null);

  const missingEntries = state.vault.filter((v) => !v.configured);
  const configuredEntries = state.vault.filter((v) => v.configured);
  const categoryCounts: Record<VaultCategoryKey, number> = { mcp: 0, sync: 0, unassigned: 0 };
  for (const v of state.vault) {
    categoryCounts[getVaultCategory(v, state.sync.secretRef)] += 1;
  }

  const filteredEntries = state.vault.filter((v) => {
    if (filter === 'missing' && v.configured) return false;
    if (filter === 'configured' && !v.configured) return false;
    if (categoryFilter !== 'all' && getVaultCategory(v, state.sync.secretRef) !== categoryFilter) {
      return false;
    }
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const refs = (v.referencedBy || []).join(' ').toLowerCase();
    return (
      v.key.toLowerCase().includes(q) ||
      v.serviceName.toLowerCase().includes(q) ||
      refs.includes(q)
    );
  });

  const groupedVault = (['mcp', 'sync', 'unassigned'] as const)
    .map((key) => ({
      key,
      label: VAULT_CATEGORY_META[key].label,
      entries: filteredEntries.filter((v) => getVaultCategory(v, state.sync.secretRef) === key),
    }))
    .filter((g) => g.entries.length > 0);

  const isTargetReferenced = Boolean(
    delKeyTarget &&
      ((delKeyTarget.referencedBy && delKeyTarget.referencedBy.length > 0) ||
        state.sync.secretRef === `vault://${delKeyTarget.key}`)
  );

  return (
    <>
      <div className="page-h">
        <div className="od-fill">
          <h1 tabIndex={-1} id="pageTitle">
            密钥管理 (Vault)
          </h1>
          <p className="lead">
            统一管理本地加密凭据，供 MCP 服务、GitHub 同步等模块通过 <span className="mono">vault://密钥名</span> 引用。
          </p>
        </div>
        <div className="acts">
          <button
            type="button"
            className="btn pri"
            onClick={() => setKeyModal({ prefillKey: null })}
          >
            <ProtoIcon name="plus" />
            <span>新增密钥</span>
          </button>
        </div>
      </div>

      {missingEntries.length > 0 && (
        <div className="flash warn" id="v-alert">
          <ProtoIcon name="key" />
          <div className="t">
            <b>有 {missingEntries.length} 个被引用密钥尚未填写</b>
            <span>
              {missingEntries
                .map((m) =>
                  m.referencedBy?.length
                    ? `${m.key}（${m.referencedBy.join('、')}）`
                    : m.key
                )
                .join('；')}
              。填写后对应服务即可恢复正常拉取与调用。
            </span>
          </div>
          <button
            type="button"
            className="btn pri"
            onClick={() =>
              setKeyModal({
                prefillKey: missingEntries[0].key,
                defaultSvc: missingEntries[0].serviceName,
              })
            }
          >
            <span>填写 {missingEntries[0].key}</span>
          </button>
        </div>
      )}

      <section className="box" id="v-list">
        <div className="box-h">
          <h2>
            本地密钥保险箱
            <ProtoTip
              label="Vault 机制"
              text="密钥值在本地经 AES-256-GCM 加密保存，永不写入导出清单或明文配置；导入或配置服务时会自动登记缺失密钥到这里。"
              onOpen={setInfoTip}
            />
          </h2>
          <div className="od-row" style={{ '--od-gap': '8px', flexWrap: 'wrap' } as CSSProperties}>
            <ProtoSeg
              label="筛选密钥状态"
              items={
                [
                  ['all', `全部 (${state.vault.length})`],
                  ['missing', `待填写 (${missingEntries.length})`],
                  ['configured', `已就绪 (${configuredEntries.length})`],
                ] as const
              }
              value={filter}
              onChange={setFilter}
            />
            <input
              type="search"
              aria-label="搜索密钥名或引用服务"
              className="input"
              style={{ width: 220 }}
              placeholder="搜索密钥名或引用服务…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </div>

        <div className="box-b flush">
          {state.vault.length > 0 && (
            <div className="filter">
              <span className="small muted">用途分类：</span>
              {(
                [
                  ['all', `全部分类 ${state.vault.length}`],
                  ['mcp', `MCP 服务 ${categoryCounts.mcp}`],
                  ['sync', `GitHub 同步 ${categoryCounts.sync}`],
                  ['unassigned', `未绑定 ${categoryCounts.unassigned}`],
                ] as const
              ).map(([catKey, label]) => (
                <button
                  key={catKey}
                  type="button"
                  className="chip-btn"
                  aria-pressed={categoryFilter === catKey}
                  onClick={() => setCategoryFilter(catKey)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          {filteredEntries.length === 0 ? (
            <div className="empty">
              <ProtoIcon name="key" />
              <b>{state.vault.length === 0 ? '尚未登记任何密钥' : '没有匹配的密钥'}</b>
              <span>
                {state.vault.length === 0
                  ? '点击右上角「新增密钥」提前存入常用凭据，或导入需要鉴权的 MCP 服务。'
                  : '尝试切换筛选条件或清除搜索关键词。'}
              </span>
            </div>
          ) : (
            groupedVault.map((grp) => {
              const renderEntryRow = (v: VaultEntry) => {
                const refs = v.referencedBy || [];
                const hasRefs = refs.length > 0;
                return (
                  <div key={v.key} className="list-row">
                    <div className="od-fill">
                      <div className="od-row" style={{ '--od-gap': '6px', flexWrap: 'wrap' } as CSSProperties}>
                        <span className="mono small" style={{ fontWeight: 600 }}>
                          vault://{v.key}
                        </span>
                        <button
                          type="button"
                          className="chip-btn mono"
                          title="复制引用表达式"
                          onClick={() => onCopy(`vault://${v.key}`, `vault://${v.key}`)}
                        >
                          复制引用
                        </button>
                        {refs.map((refName) => (
                          <button
                            key={refName}
                            type="button"
                            className="chip-btn"
                            title={`跳转到引用方「${refName}」`}
                            onClick={() => onNavigate(refName === 'GitHub 同步' ? 'sync' : 'gateway')}
                          >
                            引用：{refName}
                          </button>
                        ))}
                      </div>
                      <div className="small muted" style={{ marginTop: '4px' }}>
                        {v.configured ? (
                          <>
                            已加密存储 · <span className="mono">{v.maskedValue}</span>
                            {v.updatedAt ? ` · 更新于 ${new Date(v.updatedAt).toLocaleString()}` : ''}
                          </>
                        ) : (
                          <>待填写 · 用于 {hasRefs ? refs.join('、') : v.serviceName || '未绑定服务'}</>
                        )}
                      </div>
                    </div>

                    {v.configured ? (
                      <span className="od-row" style={{ '--od-gap': '6px' } as CSSProperties}>
                        <ProtoStatus kind="ok" text="已就绪" />
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => setKeyModal({ prefillKey: v.key, defaultSvc: v.serviceName, isRotate: true })}
                        >
                          <span>轮换</span>
                        </button>
                        <button
                          type="button"
                          className="btn sm danger"
                          onClick={() => setDelKeyTarget(v)}
                        >
                          <span>{hasRefs ? '清空密文' : '删除'}</span>
                        </button>
                      </span>
                    ) : (
                      <span className="od-row" style={{ '--od-gap': '8px' } as CSSProperties}>
                        <ProtoStatus kind="warn" text="缺失" />
                        <button
                          type="button"
                          className="btn sm pri"
                          onClick={() => setKeyModal({ prefillKey: v.key, defaultSvc: v.serviceName })}
                        >
                          <span>填写</span>
                        </button>
                        {!hasRefs && (
                          <button
                            type="button"
                            className="btn sm danger"
                            onClick={() => setDelKeyTarget(v)}
                          >
                            <span>删除</span>
                          </button>
                        )}
                      </span>
                    )}
                  </div>
                );
              };

              if (groupedVault.length <= 1 && categoryFilter !== 'all') {
                return grp.entries.map(renderEntryRow);
              }

              return (
                <div key={grp.key} className="skill-group">
                  <div className="skill-group-h">
                    <span className="small" style={{ fontWeight: 700 }}>
                      {grp.label}
                    </span>
                    <span className="tag mono">{grp.entries.length} 项</span>
                  </div>
                  {grp.entries.map(renderEntryRow)}
                </div>
              );
            })
          )}
        </div>
      </section>

      <VaultKeyModal
        open={Boolean(keyModal)}
        prefillKey={keyModal?.prefillKey ?? null}
        defaultServiceName={keyModal?.defaultSvc}
        isRotate={keyModal?.isRotate}
        existingKeys={state.vault.map((v) => v.key)}
        onClose={() => setKeyModal(null)}
        onSave={onSetVaultKey}
      />

      <ModalDialog
        open={Boolean(delKeyTarget)}
        title={
          isTargetReferenced
            ? `清空「${delKeyTarget?.key || ''}」的加密值？`
            : `删除密钥「${delKeyTarget?.key || ''}」？`
        }
        confirmLabel={isTargetReferenced ? '清空密文' : '确认删除'}
        danger
        onClose={() => setDelKeyTarget(null)}
        onConfirm={async () => {
          if (!delKeyTarget) return;
          await onDeleteVaultKey(delKeyTarget.key);
          setDelKeyTarget(null);
        }}
      >
        {isTargetReferenced ? (
          <p>
            该密钥当前仍被{' '}
            <b>{delKeyTarget?.referencedBy?.join('、') || '服务'}</b>{' '}
            引用。为防止配置引用失效，清空后会移除本机加密密文并保留{' '}
            <span className="mono">vault://{delKeyTarget?.key}</span>{' '}
            条目为「待填写」状态。
          </p>
        ) : (
          <p>删除后，本机加密存储中的该项凭据将被彻底移除，此操作不可撤销。</p>
        )}
      </ModalDialog>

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
