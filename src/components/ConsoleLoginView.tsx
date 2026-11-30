import { useState, type CSSProperties, type FormEvent } from 'react';
import { api } from '../lib/api';
import { ProtoIcon } from './ProtoIcon';

interface ConsoleLoginViewProps {
  onLoggedIn: () => Promise<void> | void;
  onCopy: (text: string, label: string) => void;
}

export function ConsoleLoginView({ onLoggedIn, onCopy }: ConsoleLoginViewProps) {
  const [credential, setCredential] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = credential.trim();
    if (!trimmed) {
      setErrorMsg('请输入本地 MCP Token 或一次性登录码。');
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    try {
      await api.loginConsole(trimmed);
      setCredential('');
      await onLoggedIn();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '登录失败，请检查凭证后重试。');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      style={{
        minHeight: 'calc(100vh - 56px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '24px 16px',
      }}
    >
      <section className="box" style={{ width: '100%', maxWidth: '480px' }} aria-labelledby="loginTitle">
        <div className="box-h">
          <div className="od-row" style={{ '--od-gap': '8px' } as CSSProperties}>
            <ProtoIcon name="key" />
            <h1 id="loginTitle" style={{ fontSize: '16px', margin: 0 }}>
              登录 Agent-Toolbox 控制台
            </h1>
          </div>
          <span className="hint">仅限本机同源会话</span>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="box-b">
            <div className="od-stack" style={{ '--od-gap': '14px' } as CSSProperties}>
              <p className="muted small" style={{ margin: 0, lineHeight: 1.6 }}>
                为防止第三方网页跨站操控本地 MCP 服务与 Vault 密钥，控制台需要验证本机访问凭证。
              </p>

              <div className="field">
                <label htmlFor="consoleCredential">
                  本地 MCP Token / 登录码 <span style={{ color: 'var(--bad)' }}>*</span>
                </label>
                <div className="od-row" style={{ '--od-gap': '8px' } as CSSProperties}>
                  <input
                    id="consoleCredential"
                    type={showSecret ? 'text' : 'password'}
                    className="input mono od-fill"
                    autoFocus
                    autoComplete="current-password"
                    value={credential}
                    onChange={(e) => {
                      setCredential(e.target.value);
                      if (errorMsg) setErrorMsg(null);
                    }}
                    placeholder="粘贴 data/mcp-token、登录 code 或完整登录链接"
                    aria-invalid={Boolean(errorMsg)}
                    disabled={submitting}
                  />
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setShowSecret((prev) => !prev)}
                    disabled={submitting}
                  >
                    <span>{showSecret ? '隐藏' : '显示'}</span>
                  </button>
                </div>
                {errorMsg && <span className="err">{errorMsg}</span>}
              </div>

              <div
                className="od-stack"
                style={
                  {
                    '--od-gap': '8px',
                    paddingTop: '10px',
                    borderTop: '1px solid var(--line)',
                  } as CSSProperties
                }
              >
                <span className="small muted">
                  如何获取凭证（支持固定自定义密码：在 <code className="mono">.env</code> 设置{' '}
                  <code className="mono">TOOLBOX_MCP_TOKEN</code>）：
                </span>
                <div className="od-row" style={{ '--od-gap': '8px', justifyContent: 'space-between' } as CSSProperties}>
                  <code className="small mono muted" style={{ wordBreak: 'break-all' }}>
                    cat data/mcp-token
                  </code>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => onCopy('cat data/mcp-token', '查看 Token 命令')}
                  >
                    <ProtoIcon name="copy" />
                    <span>复制</span>
                  </button>
                </div>
                <div className="od-row" style={{ '--od-gap': '8px', justifyContent: 'space-between' } as CSSProperties}>
                  <code className="small mono muted" style={{ wordBreak: 'break-all' }}>
                    pnpm cli console --open
                  </code>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => onCopy('pnpm cli console --open', '一键打开命令')}
                  >
                    <ProtoIcon name="copy" />
                    <span>复制</span>
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div className="box-f" style={{ justifyContent: 'flex-end' }}>
            <button type="submit" className="btn pri" disabled={submitting}>
              <span>{submitting ? '正在验证…' : '登录控制台'}</span>
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
