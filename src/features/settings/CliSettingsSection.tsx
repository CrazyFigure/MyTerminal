import { Copy, Download, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { CustomSelect } from '../../CustomSelect';
import { backend } from '../../backend';
import { writeClipboardText } from '../../clipboard';
import type { TranslationKey } from '../../i18n';

type Setup = Awaited<ReturnType<typeof backend.cliSetup>>;
type Target = Parameters<typeof backend.cliSetup>[0];
type Props = {
  t: (key: TranslationKey) => string;
  feedback: (tone: 'success' | 'error', message: string) => void;
};

// 示例直接引用当前安装路径，避免要求用户修改 PATH 或手动处理空格和单引号。
function quotePath(path: string, powershell: boolean) {
  return powershell
    ? `'${path.replaceAll("'", "''")}'`
    : `'${path.replaceAll("'", "'\\''")}'`;
}

// Skill 安装是即时文件操作，切换目标时丢弃上一个目录的迟到响应。
export function CliSettingsSection({ t, feedback }: Props) {
  const [target, setTarget] = useState<Target>('codex');
  const [setup, setSetup] = useState<Setup>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    let current = true;
    setError('');
    setSetup(undefined);
    void backend.cliSetup(target).then(
      (result) => { if (current) setSetup(result); },
      (reason) => { if (current) setError(String(reason)); },
    );
    return () => { current = false; };
  }, [target]);

  // 只对当前选中的客户端执行操作。确认后由后端再次验证安装凭据。
  const changeSkill = async () => {
    if (!setup || setup.conflict || busy) return;
    const remove = setup.installed;
    if (remove && !confirming) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    setBusy(true);
    try {
      setSetup(await backend.cliSetup(target, remove ? 'uninstall' : 'install'));
      feedback('success', t(remove ? 'cliUninstalledHint' : 'cliInstalledHint'));
    } catch (reason) {
      // 确认期间可能有编辑器改写文件，刷新状态，避免继续展示可卸载按钮。
      const latest = await backend.cliSetup(target).catch(() => undefined);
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
  const list = `${powershell ? '& ' : ''}${quoted} connections list`;
  const shell = powershell ? 'PowerShell' : 'Bash';
  const variable = powershell ? '& $mt' : '"$mt"';
  const examples = [
    `${powershell ? '$mt = ' : 'mt='}${quoted}`,
    `${variable} connections list`,
    `${variable} exec --session ID -- 'uname -a'`,
    `${variable} exec --session ID --file 'script.sh'`,
  ].join('\n');
  return (
    <>
      <section className="settings-section-block cli-settings">
        <div className="section-row">
          <h3>{t('cliTitle')} · {shell}</h3>
          <button className="secondary-button slim" type="button" disabled={!path} onClick={() => void copy(list)}>
            <Copy size={14} /> {t('cliCopyList')}
          </button>
        </div>
        {error && <p role="alert">{error}</p>}
        {setup && !path && <p role="alert">{t('cliMissing')}</p>}
        {path && (
          <div className="agent-bridge-code-grid">
            <textarea readOnly rows={5} spellCheck={false} aria-label={t('cliTitle')}
              value={examples} />
            <p className="settings-helper-text">{t('cliUsage')}</p>
          </div>
        )}
      </section>
      <section className="settings-section-block cli-settings">
        <div className="section-row">
          <h3>{t('cliSkill')}</h3>
          <button className="secondary-button slim" type="button" disabled={!setup?.content}
            onClick={() => setup && void copy(setup.content)}>
            <Copy size={14} /> {t('cliCopySkill')}
          </button>
        </div>
        <div className="section-row">
          <CustomSelect
            aria-label={t('cliSkill')}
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
              { value: 'agents', label: '.agents' },
            ]}
          />
          <button className="secondary-button slim" type="button" onClick={() => void changeSkill()}
            disabled={busy || confirming || !setup || setup.conflict || (!setup.installed && !path)}>
            {setup?.installed ? <Trash2 size={14} /> : <Download size={14} />}
            {t(setup?.installed ? 'cliUninstall' : 'cliInstall')}
          </button>
        </div>
        {confirming && <p role="alert" className="settings-helper-text">{t('cliUninstallConfirm')}</p>}
        <p className="settings-helper-text">{setup?.path}</p>
        {confirming && (
          <div className="section-row compact">
            <button className="secondary-button slim" type="button" onClick={() => setConfirming(false)}>
              {t('cancel')}
            </button>
            <button className="secondary-button slim" type="button" onClick={() => void changeSkill()}>
              <Trash2 size={14} /> {t('cliConfirmRemove')}
            </button>
          </div>
        )}
        {setup?.conflict && <p className="settings-helper-text">{t('cliConflict')}</p>}
      </section>
    </>
  );
}
