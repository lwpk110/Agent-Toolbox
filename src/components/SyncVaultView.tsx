import { useState, type CSSProperties } from 'react';
import type { GatewayStateSnapshot } from '../types/toolbox';
import { ProtoIcon } from './ProtoIcon';
import { ProtoSeg, ProtoStatus, ProtoTip } from './ProtoPrimitives';
import { ModalDialog } from './ModalDialog';
import { VaultKeyModal } from './VaultKeyModal';

interface SyncVaultViewProps {
  state: GatewayStateSnapshot;
  onSetVaultKey: (key: string, value: string, serviceName?: string) => Promise<void>;
  onUpdateSyncConfig: (repo?: string, branch?: string, secretRef?: string) => Promise<void>;
  onPull: () => Promise<string | void>;
  onPush: (commitMessage?: string) => Promise<string | void>;
  onNavigateVault: () => void;
  onToast: (msg: string) => void;
}

export function SyncVaultView({
  state,
  onSetVaultKey,
  onUpdateSyncConfig,
  onPull,
  onPush,
  onNavigateVault,
  onToast,
}: SyncVaultViewProps) {
  const [gitTab, setGitTab] = useState<'manifest' | 'lock' | 'diff'>('manifest');
  const [commitMsg, setCommitMsg] = useState('chore(toolbox): sync mcp servers & skill lockfile');
  const [keyModal, setKeyModal] = useState<{
    prefillKey: string | null;
    defaultSvc?: string;
    isRotate?: boolean;
  } | null>(null);
  const [repoModalOpen, setRepoModalOpen] = useState(false);
  const [repoInput, setRepoInput] = useState(state.sync.repo);
  const [branchInput, setBranchInput] = useState(state.sync.branch);
  const [busy, setBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState<'pull' | 'push' | null>(null);
  const [syncNotice, setSyncNotice] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null);
  const [infoTip, setInfoTip] = useState<{ title: string; body: string } | null>(null);

  const handlePullClick = async () => {
    setSyncBusy('pull');
    setSyncNotice(null);
    try {
      const msg = await onPull();
      setSyncNotice({
        kind: 'ok',
        text: msg || `已从 ${state.sync.repo} (${state.sync.branch}) 拉取远端同步清单与锁文件。`,
      });
    } catch (err) {
      setSyncNotice({
        kind: 'bad',
        text: err instanceof Error ? err.message : '从 GitHub 拉取失败。',
      });
    } finally {
      setSyncBusy(null);
    }
  };

  const handlePushClick = async () => {
    setSyncBusy('push');
    setSyncNotice(null);
    try {
      const msg = await onPush(commitMsg);
      setSyncNotice({
        kind: 'ok',
        text: msg || `已推送到 ${state.sync.repo} (${state.sync.branch})。`,
      });
    } catch (err) {
      setSyncNotice({
        kind: 'bad',
        text: err instanceof Error ? err.message : '推送失败。',
      });
    } finally {
      setSyncBusy(null);
    }
  };

  const handleExportManifest = () => {
    const filename = gitTab === 'lock' ? 'toolbox.lock.json' : 'toolbox.manifest.json';
    const content =
      gitTab === 'lock' ? state.preflight.lockfileJson : state.preflight.manifestJson;
    const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    onToast(`已导出 ${filename}`);
  };

  const currentSyncRef = state.sync.secretRef || 'vault://GITHUB_SYNC_PAT';
  const currentSyncKeyName = currentSyncRef.replace(/^vault:\/\//, '').toUpperCase();
  const currentSyncEntry = state.vault.find((v) => v.key === currentSyncKeyName);
  const selectableVaultKeys = Array.from(
    new Set([currentSyncKeyName, ...state.vault.map((v) => v.key)])
  );

  const canPush = state.preflight.ready && !state.sync.pushed;
  const changedLinesCount = state.preflight.diffLines.filter((d) => d.kind !== 'ctx').length;

  return (
    <>
      <div className="page-h">
        <div className="od-fill">
          <h1 tabIndex={-1} id="pageTitle">
            同步至 GitHub
          </h1>
          <p className="lead">
            把脱敏配置与指纹锁备份到 GitHub，换电脑时一键恢复。真实密钥保留在本机{' '}
            <button type="button" className="btn link" onClick={onNavigateVault}>
              密钥管理 (Vault)
            </button>{' '}
            中。
          </p>
        </div>
        <div className="acts">
          <button type="button" className="btn" onClick={handleExportManifest}>
            <ProtoIcon name="download" />
            <span>导出 JSON</span>
          </button>
        </div>
      </div>

      <div className="grid-main">
        <div className="od-stack" style={{ '--od-gap': '16px' } as CSSProperties}>
          {/* 3-Gate Preflight Checks */}
          <section className="box" id="y-check">
            <div className="box-h">
              <h2 className="od-fill">推送前检查</h2>
              <span className="hint mono">
                {state.sync.repo} · {state.sync.branch}
              </span>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  setRepoInput(state.sync.repo);
                  setBranchInput(state.sync.branch);
                  setRepoModalOpen(true);
                }}
              >
                <span>配置仓库</span>
              </button>
            </div>
            <div className="box-b flush">
              {state.preflight.checks.map((c) => (
                <div key={c.id} className="list-row">
                  <ProtoStatus kind={c.passed ? 'ok' : 'warn'} />
                  <div className="od-fill">
                    <b>{c.title}</b>
                    <div className="small muted">{c.detail}</div>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Manifest, Lockfile & Diff Preview */}
          <section className="box" id="y-files">
            <div className="box-h">
              <h2>这次要同步的内容</h2>
              <span className="hint">
                {state.sync.pushed
                  ? `已与远端同步 (@${state.sync.commitHash ? state.sync.commitHash.slice(0, 7) : '最新'})`
                  : `${changedLinesCount} 行配置变更`}
              </span>
            </div>
            <div className="box-b">
              <div className="od-stack" style={{ '--od-gap': '12px' } as CSSProperties}>
                <p className="muted small">
                  {state.sync.pushed
                    ? `最近提交：${state.sync.lastCommitMessage || '已同步'}（@${state.sync.commitHash ? state.sync.commitHash.slice(0, 7) : '最新'}）。`
                    : `本地比 GitHub 多 ${state.sync.ahead} 处改动（基准 @${state.sync.commitHash ? state.sync.commitHash.slice(0, 7) : '初始'}）。`}
                </p>
                <ProtoSeg
                  label="选择文件"
                  items={
                    [
                      ['manifest', '配置清单'],
                      ['lock', '指纹锁'],
                      ['diff', `变更 Diff (${changedLinesCount})`],
                    ] as const
                  }
                  value={gitTab}
                  onChange={setGitTab}
                />

                {gitTab === 'diff' ? (
                  <pre className="code" aria-label="配置变更对比" style={{ maxHeight: 340 }}>
                    {changedLinesCount === 0 ? (
                      <span className="c">// 当前本地配置与最近一次推送完全一致，无行级差异。</span>
                    ) : (
                      state.preflight.diffLines.map((line, idx) => (
                        <span
                          key={idx}
                          className={
                            line.kind === 'add' ? 'add' : line.kind === 'del' ? 'del' : 'c'
                          }
                        >
                          {line.kind === 'add' ? '+ ' : line.kind === 'del' ? '- ' : '  '}
                          {line.text}
                          {line.kind === 'ctx' ? '\n' : ''}
                        </span>
                      ))
                    )}
                  </pre>
                ) : (
                  <pre
                    className="code"
                    style={{ maxHeight: 340 }}
                    aria-label={gitTab === 'manifest' ? 'toolbox.manifest.json' : 'toolbox.lock.json'}
                  >
                    {gitTab === 'manifest'
                      ? state.preflight.manifestJson
                      : state.preflight.lockfileJson}
                  </pre>
                )}

                <div className="field">
                  <label htmlFor="syncCommitMsg" className="small">
                    提交说明 (Commit Message)
                  </label>
                  <input
                    id="syncCommitMsg"
                    className="input mono"
                    style={{ fontSize: '12px' }}
                    value={commitMsg}
                    onChange={(e) => setCommitMsg(e.target.value)}
                    placeholder="例如 feat(mcp): add linear server and update lockfile"
                  />
                </div>
              </div>
            </div>
            <div className="box-f">
              <button
                type="button"
                className="btn"
                disabled={syncBusy !== null}
                title="从 GitHub 同步分支拉取 sync/toolbox.manifest.json 与 sync/toolbox.lock.json"
                onClick={handlePullClick}
              >
                <ProtoIcon name="download" />
                <span>{syncBusy === 'pull' ? '拉取中…' : '从 GitHub 拉取'}</span>
              </button>
              <button
                type="button"
                className="btn pri"
                disabled={!canPush || syncBusy !== null}
                aria-describedby={!canPush && state.preflight.blockingReason ? 'pushWhy' : undefined}
                onClick={handlePushClick}
              >
                <ProtoIcon name="sync" />
                <span>
                  {syncBusy === 'push'
                    ? '推送中…'
                    : state.sync.pushed
                    ? '已推送'
                    : `推送 ${state.sync.ahead} 处改动`}
                </span>
              </button>
              {syncNotice ? (
                <span
                  className={`small ${syncNotice.kind === 'bad' ? 'bad' : 'ok'}`}
                  role="status"
                  style={{
                    flexBasis: '100%',
                    textAlign: 'right',
                    color: syncNotice.kind === 'bad' ? 'var(--bad)' : 'var(--ok)',
                  }}
                >
                  {syncNotice.text}
                </span>
              ) : (
                !state.sync.pushed &&
                state.preflight.blockingReason && (
                  <span
                    className="small muted"
                    id="pushWhy"
                    style={{ flexBasis: '100%', textAlign: 'right' }}
                  >
                    {state.preflight.blockingReason}
                  </span>
                )
              )}
            </div>
          </section>
        </div>

        {/* Right: GitHub Sync Vault Credential Binding */}
        <section className="box" id="y-auth">
          <div className="box-h">
            <h2>
              GitHub 同步凭据
              <ProtoTip
                label="Vault 凭据"
                text="推送和拉取 GitHub 同步分支时使用的 PAT。你可以直接从本地 Vault 密钥管理中选取任意已有密钥（如共用 GITHUB_PERSONAL_TOKEN），或新建一条专用于同步的密钥。"
                onOpen={setInfoTip}
              />
            </h2>
            <button type="button" className="btn sm" onClick={onNavigateVault}>
              <span>管理全部密钥</span>
            </button>
          </div>
          <div className="box-b">
            <div className="od-stack" style={{ '--od-gap': '12px' } as CSSProperties}>
              <div className="field">
                <label htmlFor="syncSecretSelect">选用 Vault 密钥引用</label>
                <select
                  id="syncSecretSelect"
                  className="input mono"
                  value={currentSyncKeyName}
                  disabled={busy}
                  onChange={async (e) => {
                    const nextKey = e.target.value;
                    setBusy(true);
                    try {
                      await onUpdateSyncConfig(undefined, undefined, `vault://${nextKey}`);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {selectableVaultKeys.map((k) => {
                    const entry = state.vault.find((v) => v.key === k);
                    return (
                      <option key={k} value={k}>
                        vault://{k} {entry?.configured ? `(${entry.maskedValue})` : '(待填写)'}
                      </option>
                    );
                  })}
                </select>
                <span className="help">
                  更换引用后立即生效，无需重复填写明文密码。
                </span>
              </div>

              <div
                className="list-row"
                style={{ border: '1px solid var(--line)', borderRadius: 'var(--r)', padding: '10px 12px' }}
              >
                <div className="od-fill">
                  <div className="mono small" style={{ fontWeight: 600 }}>
                    {currentSyncRef}
                  </div>
                  <div className="small muted" style={{ marginTop: '2px' }}>
                    {currentSyncEntry?.configured ? (
                      <>
                        已就绪 · <span className="mono">{currentSyncEntry.maskedValue}</span>
                      </>
                    ) : (
                      '尚未填写密钥值，填写后即可推送/拉取 GitHub'
                    )}
                  </div>
                </div>
                {currentSyncEntry?.configured ? (
                  <span className="od-row" style={{ '--od-gap': '6px' } as CSSProperties}>
                    <ProtoStatus kind="ok" text="已就绪" />
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() =>
                        setKeyModal({
                          prefillKey: currentSyncKeyName,
                          defaultSvc: 'GitHub 同步',
                          isRotate: true,
                        })
                      }
                    >
                      <span>轮换</span>
                    </button>
                  </span>
                ) : (
                  <span className="od-row" style={{ '--od-gap': '6px' } as CSSProperties}>
                    <ProtoStatus kind="warn" text="缺失" />
                    <button
                      type="button"
                      className="btn sm pri"
                      onClick={() =>
                        setKeyModal({
                          prefillKey: currentSyncKeyName,
                          defaultSvc: 'GitHub 同步',
                        })
                      }
                    >
                      <span>填写</span>
                    </button>
                  </span>
                )}
              </div>
            </div>
          </div>
          <div className="box-f" style={{ justifyContent: 'space-between' }}>
            <button
              type="button"
              className="btn"
              onClick={() => setKeyModal({ prefillKey: null, defaultSvc: 'GitHub 同步' })}
            >
              <ProtoIcon name="plus" />
              <span>新建并选用密钥</span>
            </button>
            <button type="button" className="btn link" onClick={onNavigateVault}>
              <span>前往密钥管理 →</span>
            </button>
          </div>
        </section>
      </div>

      <VaultKeyModal
        open={Boolean(keyModal)}
        prefillKey={keyModal?.prefillKey ?? null}
        defaultServiceName={keyModal?.defaultSvc}
        isRotate={keyModal?.isRotate}
        existingKeys={state.vault.map((v) => v.key)}
        onClose={() => setKeyModal(null)}
        onSave={async (key, value, svc) => {
          await onSetVaultKey(key, value, svc);
          if (!keyModal?.prefillKey) {
            await onUpdateSyncConfig(undefined, undefined, `vault://${key}`);
          }
        }}
      />

      {/* Edit GitHub Sync Repository & Branch */}
      <ModalDialog
        open={repoModalOpen}
        title="配置 GitHub 同步仓库"
        confirmLabel="保存仓库设置"
        busy={busy}
        onClose={() => setRepoModalOpen(false)}
        onConfirm={async () => {
          if (!repoInput.trim() || !branchInput.trim()) return;
          setBusy(true);
          try {
            await onUpdateSyncConfig(repoInput.trim(), branchInput.trim());
            setRepoModalOpen(false);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="field">
          <label htmlFor="syncRepoInput">GitHub 仓库（owner/repo）</label>
          <input
            id="syncRepoInput"
            data-autofocus="true"
            className="input mono"
            value={repoInput}
            onChange={(e) => setRepoInput(e.target.value)}
            placeholder="owner/repo"
          />
        </div>
        <div className="field">
          <label htmlFor="syncBranchInput">目标分支（非 main 专用分支）</label>
          <input
            id="syncBranchInput"
            className="input mono"
            value={branchInput}
            onChange={(e) => setBranchInput(e.target.value)}
            placeholder="toolbox-sync"
          />
        </div>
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
