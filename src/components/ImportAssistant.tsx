import { useState } from 'react';
import { api } from '../lib/api';
import type { GatewayStateSnapshot } from '../types/toolbox';

export function ImportAssistant({ onState }: { onState: (state: GatewayStateSnapshot) => void }) {
  const [material, setMaterial] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [query, setQuery] = useState('');
  const [allowPrivateNetwork, setAllowPrivateNetwork] = useState(false);
  const [entries, setEntries] = useState<any[]>([]);
  const [preview, setPreview] = useState<any>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [trustedCommand, setTrustedCommand] = useState(false);
  const [allowCustomCommand, setAllowCustomCommand] = useState(false);

  async function submit(input: { material?: string; repoUrl?: string; registryEntry?: unknown }) {
    setError('');
    setBusy(true);
    try {
      setPreview(await api.previewImport({ ...input, allowPrivateNetwork }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="box" aria-labelledby="import-assistant-title">
      <div className="box-h">
        <h2 id="import-assistant-title">导入助手</h2>
      </div>
      <div className="box-b" style={{ display: 'grid', gap: 12 }}>
        <label>
          安装物料
          <textarea
            value={material}
            onChange={(e) => setMaterial(e.target.value)}
            rows={5}
            placeholder="粘贴标准 mcp.json、宿主配置片段，或包含 SKILL.md 的 Skill 包"
          />
        </label>
        <label>
          仓库或文件地址
          <input
            value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value)}
            placeholder="https://github.com/org/repo 或 mcp.json / SKILL.md 的 URL"
          />
        </label>
        <label className="row" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input
            type="checkbox"
            checked={allowPrivateNetwork}
            onChange={(e) => setAllowPrivateNetwork(e.target.checked)}
          />
          <span>允许拉取本机或局域网地址（受出站守护约束）</span>
        </label>
        <button
          className="btn primary"
          disabled={busy || (!material.trim() && !repoUrl.trim())}
          onClick={() => submit(repoUrl.trim() ? { repoUrl } : { material })}
        >
          预览
        </button>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            aria-label="搜索官方 MCP Registry"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索官方 MCP Registry"
          />
          <button
            className="btn"
            disabled={busy}
            onClick={async () => {
              setError('');
              try {
                setEntries(await api.searchRegistry(query));
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            搜索
          </button>
        </div>
        {entries.map((entry, index) => (
          <div key={`${entry.name || entry.title || index}`} style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
            <span>{entry.name || entry.title}</span>
            <button className="btn" onClick={() => submit({ registryEntry: entry })}>
              预览该条目
            </button>
          </div>
        ))}
        {error && <div className="flash bad">{error}</div>}
        {preview && (
          <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12 }}>
            <h3>{preview.preview.name}</h3>
            <pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(preview.preview, null, 2)}</pre>
            {preview.preview.protocol === 'stdio' && <div style={{ display: 'grid', gap: 8, marginBottom: 12 }}>
              {preview.preview.requiresCommandTrust && <label><input type="checkbox" checked={trustedCommand} onChange={e => setTrustedCommand(e.target.checked)} /> 信任此启动器的危险参数</label>}
              {preview.preview.requiresCustomCommandApproval && <label><input type="checkbox" checked={allowCustomCommand} onChange={e => setAllowCustomCommand(e.target.checked)} /> 批准此自定义绝对路径</label>}
            </div>}
            <button
              className="btn primary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  onState(await api.confirmImport(preview.confirmationId, { trustedCommand, allowCustomCommand }));
                  setPreview(undefined);
                  setTrustedCommand(false);
                  setAllowCustomCommand(false);
                  setMaterial('');
                  setRepoUrl('');
                } catch (e) {
                  setError((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              确认登记
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
