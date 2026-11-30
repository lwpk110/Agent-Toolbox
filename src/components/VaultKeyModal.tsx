import { useEffect, useState } from 'react';
import { ModalDialog } from './ModalDialog';

interface VaultKeyModalProps {
  open: boolean;
  prefillKey: string | null;
  defaultServiceName?: string;
  isRotate?: boolean;
  existingKeys: string[];
  onClose: () => void;
  onSave: (key: string, value: string, serviceName?: string) => Promise<void>;
}

export function VaultKeyModal({
  open,
  prefillKey,
  defaultServiceName,
  isRotate = false,
  existingKeys,
  onClose,
  onSave,
}: VaultKeyModalProps) {
  const [keyName, setKeyName] = useState('');
  const [keyVal, setKeyVal] = useState('');
  const [serviceName, setServiceName] = useState('');
  const [nameErr, setNameErr] = useState('');
  const [valErr, setValErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setKeyName(prefillKey || '');
    setKeyVal('');
    setServiceName(defaultServiceName || '');
    setNameErr('');
    setValErr('');
  }, [open, prefillKey, defaultServiceName]);

  const isNewKey = !prefillKey;

  const handleSave = async () => {
    const finalName = (prefillKey || keyName).trim().toUpperCase();
    let ok = true;

    if (isNewKey) {
      if (!finalName) {
        setNameErr('请填写密钥名称。');
        ok = false;
      } else if (!/^[A-Z0-9_]+$/.test(finalName)) {
        setNameErr('名称仅允许大写字母、数字和下划线（如 GITHUB_PERSONAL_TOKEN）。');
        ok = false;
      } else if (existingKeys.includes(finalName)) {
        setNameErr('该名称已存在，请在列表中直接点击「轮换」更新。');
        ok = false;
      } else {
        setNameErr('');
      }
    }

    const trimmedVal = keyVal.trim();
    if (trimmedVal.length < 8) {
      setValErr('密钥值太短，至少需要 8 个字符。请粘贴完整的密钥。');
      ok = false;
    } else {
      setValErr('');
    }

    if (!ok) return;

    setBusy(true);
    try {
      await onSave(finalName, trimmedVal, serviceName.trim() || undefined);
      onClose();
    } catch (err) {
      setValErr(err instanceof Error ? err.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalDialog
      open={open}
      title={
        isNewKey
          ? '新增本地密钥'
          : isRotate
          ? `轮换密钥：${prefillKey}`
          : `填写密钥：${prefillKey}`
      }
      confirmLabel="加密存入 Vault"
      busy={busy}
      onClose={onClose}
      onConfirm={handleSave}
    >
      {isNewKey ? (
        <div className="field">
          <label htmlFor="vaultKeyNameInput">
            密钥名称 <span style={{ color: 'var(--bad)' }}>*</span>
          </label>
          <input
            id="vaultKeyNameInput"
            data-autofocus="true"
            className="input mono"
            value={keyName}
            onChange={(e) => setKeyName(e.target.value.toUpperCase())}
            placeholder="例如 GITHUB_PERSONAL_TOKEN"
            aria-invalid={Boolean(nameErr)}
          />
          <span className="help">
            只用大写字母、数字和下划线。保存后可用 <span className="mono">vault://密钥名</span> 引用。
          </span>
          {nameErr && <span className="err">{nameErr}</span>}
        </div>
      ) : (
        <p className="muted">
          正在更新 <span className="mono">{prefillKey}</span> 的本地加密值（所有引用此键的服务会自动生效）。
        </p>
      )}

      {isNewKey && (
        <div className="field">
          <label htmlFor="vaultKeyServiceInput">用途备注 / 默认关联服务（可选）</label>
          <input
            id="vaultKeyServiceInput"
            className="input"
            value={serviceName}
            onChange={(e) => setServiceName(e.target.value)}
            placeholder="例如 github / GitHub 同步 / openai"
          />
        </div>
      )}

      <div className="field">
        <label htmlFor="vaultKeyValueInput">
          真实密钥值 <span style={{ color: 'var(--bad)' }}>*</span>
        </label>
        <input
          id="vaultKeyValueInput"
          type="password"
          autoComplete="off"
          data-autofocus={!isNewKey ? 'true' : undefined}
          className="input mono"
          value={keyVal}
          onChange={(e) => setKeyVal(e.target.value)}
          placeholder="粘贴完整的 Token / API Key / DSN"
          aria-invalid={Boolean(valErr)}
        />
        <span className="help">只经 AES-256-GCM 加密后保存在本机，永不随配置明文导出或回传前端。</span>
        {valErr && <span className="err">{valErr}</span>}
      </div>
    </ModalDialog>
  );
}
