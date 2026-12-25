import { Copy, Download, RefreshCw, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';
import type { ConnectionProfile } from '../../types';
import { CustomSelect } from '../../CustomSelect';
import { backend } from '../../backend';
import { writeClipboardText } from '../../clipboard';
import type { TranslationKey } from '../../i18n';

type Setup = Awaited<ReturnType<typeof backend.cliSetup>>;
type Target = Parameters<typeof backend.cliSetup>[0];
type Props = {
  connections: ConnectionProfile[];
  mcp: boolean;
  t: (key: TranslationKey) => string;
  feedback: (tone: 'success' | 'error', message: string) => void;
};

// 示例直接引用当前安装路径，避免要求用户修改 PATH 或手动处理空格和单引号。
function quotePath(path: string, powershell: boolean) {
  return powershell
    ? `'${path.replaceAll("'", "''")}'`
    : `'${path.replaceAll("'", "'\\''")}'`;
}

// Skill 和 MCP 安装是即时文件操作，切换目标时丢弃上一个目录的迟到响应。
export function CliSettingsSection({ t, feedback, mcp, connections }: Props) {
  const [connectionId, setConnectionId] = useState('');
  const [script, setScript] = useState('');
  const [target, setTarget] = useState<Target>('codex');
  const [setup, setSetup] = useState<Setup>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    let current = true;
    setError('');
    setSetup(undefined);
    void backend.cliSetup(target, 'inspect', mcp).then(
      (result) => { if (current) setSetup(result); },
      (reason) => { if (current) setError(String(reason)); },
    );
    return () => { current = false; };
  }, [target, mcp]);

  // 只对当前选中的客户端执行操作。确认后由后端再次验证安装凭据。
  const changeInstallation = async (remove = false) => {
    if (!setup || setup.conflict || busy) return;
    const update = setup.installed && !remove;
    if (remove && !confirming) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    setBusy(true);
    try {
      setSetup(await backend.cliSetup(target, remove ? 'uninstall' : update ? 'update' : 'install', mcp));
      feedback('success', t(remove ? 'cliUninstalledHint' : update ? 'cliUpdated' : 'cliInstalledHint'));
    } catch (reason) {
      // 确认期间可能有编辑器改写文件，刷新状态，避免继续展示可卸载按钮。
      const latest = await backend.cliSetup(target, 'inspect', mcp).catch(() => undefined);
      setSetup(latest);
      feedback('error', latest?.conflict ? t('cliConflict') : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const copy = async (value: string) => {
    try {
      await writeClipboardText(value);
      feedback('success', t('cliCopied'));
    } catch (reason) {
      feedback('error', String(reason));
    }
  };

  const path = setup?.executable;
  const powershell = Boolean(path && !path.startsWith('/'));
  const quoted = quotePath(path ?? '', powershell);
  const prefix = `${powershell ? '& ' : ''}${quoted}`;
  const shell = powershell ? 'PowerShell' : 'Bash';
  // 未选择时只生成列出连接的命令，切换后使用精确 ID，避免重名误选。
  const selected = connections.find((item) => item.id === connectionId);
  const input = script ? `--file ${quotePath(script, powershell)}` : "-- 'uname -a'";
  const command = selected
    ? `${prefix} exec --session ${quotePath(selected.id, powershell)} ${input}`
    : `${prefix} connections list`;
  const available = mcp ? setup?.available : Boolean(path);
  const chooseScript = async () => {
    try {
      const result = await openFileDialog({ multiple: false, directory: false });
      if (typeof result === 'string') setScript(result);
    } catch (reason) {
      feedback('error', String(reason));
    }
  };
  return (
    <>
      <section className="settings-section-block cli-settings">
        <div className="section-row">
          <h3>{t(mcp ? 'mcpClient' : 'cliSkill')}</h3>
          <button className="secondary-button slim" type="button" disabled={!available || !setup?.content}
            onClick={() => setup && void copy(setup.content)}>
            <Copy size={14} /> {t(mcp ? 'copyAgentBridgeConfig' : 'cliCopySkill')}
          </button>
        </div>
        <div className="section-row">
          <CustomSelect
            aria-label={t(mcp ? 'mcpClient' : 'cliSkill')}
            value={target}
            disabled={busy || confirming}
            onChange={(value) => {
              if (value === target) return;
              setSetup(undefined);
              setTarget(value as Target);
            }}
            options={[
              { value: 'codex', label: 'Codex' },
              { value: 'claude', label: 'Claude Code' },
              { value: 'antigravity', label: 'Antigravity' },
              ...(!mcp ? [{ value: 'agents', label: '.agents' }] : []),
            ]}
          />
          <div className="section-row compact">
            {setup?.installed && (
              <button className="secondary-button slim" type="button" disabled={busy || confirming}
                onClick={() => void changeInstallation(true)}>
                <Trash2 size={14} /> {t(mcp ? 'mcpRemove' : 'cliUninstall')}
              </button>
            )}
            {(!setup?.installed || setup.outdated) && (
              <button className="secondary-button slim" type="button" onClick={() => void changeInstallation()}
                disabled={busy || confirming || !setup || setup.conflict || !available}>
                {setup?.outdated ? <RefreshCw size={14} /> : <Download size={14} />}
                {t(setup?.outdated ? 'cliUpdate' : 'cliInstall')}
              </button>
            )}
          </div>
        </div>
        {error && <p role="alert">{error}</p>}
        {setup && !available && <p role="alert">{t('cliMissing')}</p>}
        {confirming && <p role="alert" className="settings-helper-text">{t(mcp ? 'mcpRemoveConfirm' : 'cliUninstallConfirm')}</p>}
        <p className="settings-helper-text">{setup?.path}</p>
        {confirming && (
          <div className="section-row compact">
            <button className="secondary-button slim" type="button" onClick={() => setConfirming(false)}>
              {t('cancel')}
            </button>
            <button className="secondary-button slim" type="button" onClick={() => void changeInstallation(true)}>
              <Trash2 size={14} /> {t(mcp ? 'mcpRemoveNow' : 'cliConfirmRemove')}
            </button>
          </div>
        )}
        {setup?.conflict && <p className="settings-helper-text">{t('cliConflict')}</p>}
        <p className="settings-helper-text">{t(mcp ? 'mcpUsage' : 'cliUsage')}</p>
      </section>
      {!mcp && path && (
        <section className="settings-section-block cli-settings">
          <div className="section-row">
            <h3>{t('cliTitle')} · {shell}</h3>
            <button className="secondary-button slim" type="button" onClick={() => void copy(command)}>
              <Copy size={14} /> {t('cliCopyCommand')}
            </button>
          </div>
          <div className="section-row">
            <CustomSelect
              aria-label={t('cliSelectConnection')}
              className="cli-connection-select"
              searchable
              value={selected?.id ?? ''}
              onChange={(value) => { setConnectionId(value); setScript(''); }}
              options={[
                { value: '', label: t('cliList') },
                ...connections.map((item) => ({
                  value: item.id,
                  label: `${item.groupPath ? item.groupPath + ' / ' : ''}${item.name} · ${item.username}@${item.host}:${item.port}`,
                })),
              ]}
            />
            {selected && (
              <button className="secondary-button slim" type="button"
                onClick={() => script ? setScript('') : void chooseScript()}>
                {t(script ? 'cliResetScript' : 'cliChooseScript')}
              </button>
            )}
          </div>
          <div className="agent-bridge-code-grid">
            <textarea readOnly rows={3} spellCheck={false} aria-label={t('cliTitle')} value={command} />
          </div>
          <p className="settings-helper-text">{t(selected ? 'cliCommandHint' : 'cliSelectConnection')}</p>
        </section>
      )}
    </>
  );
}
