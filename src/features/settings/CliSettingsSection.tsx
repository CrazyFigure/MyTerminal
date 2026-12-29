import { Copy, Download, RefreshCw, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { CustomSelect } from '../../CustomSelect';
import { backend } from '../../backend';
import { writeClipboardText } from '../../clipboard';
import type { TranslationKey } from '../../i18n';

type Setup = Awaited<ReturnType<typeof backend.cliSetup>>;
type Target = Parameters<typeof backend.cliSetup>[0];
type Report = Awaited<ReturnType<typeof backend.skillStatus>>;
const names: Record<string, string> = {
  codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity', agents: '.agents', ccSwitch: 'CC Switch',
};
const labels = {
  current: 'skillCurrent', outdated: 'skillOutdated', conflict: 'skillConflict', missing: 'skillMissing',
  external: 'skillExternal', copyOutdated: 'skillCopyOutdated',
} as const;

type Props = {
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
export function CliSettingsSection({ t, feedback, mcp }: Props) {
  const [target, setTarget] = useState<Target>('codex');
  const [setup, setSetup] = useState<Setup>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [report, setReport] = useState<Report>();
  const [review, setReview] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const managedCopy = mcp ? setup?.managedCopy : ['external', 'copyOutdated'].includes(report?.clients[target] ?? '');
  useEffect(() => {
    let current = true;
    setError('');
    setSetup(undefined);
    if (!mcp) {
      void backend.skillStatus().then(
        (result) => { if (current) setReport(result); },
        (reason) => { if (current) { setReport(undefined); setError(String(reason)); } },
      );
    }
    void backend.cliSetup(target, 'inspect', mcp).then(
      (result) => { if (current) setSetup(result); },
      (reason) => { if (current) setError(String(reason)); },
    );
    return () => { current = false; };
  }, [target, mcp, refresh]);

  // 预览期间锁定目标；失败后重新检查，不复用过期的确认。
  const syncCopies = async () => {
    if (!report?.revision || busy) return;
    setBusy(true);
    try {
      setReport(await backend.skillStatus(report.revision));
      feedback('success', t('skillSynced'));
    } catch (reason) {
      feedback('error', String(reason));
    } finally {
      setReview(false);
      setBusy(false);
      setRefresh((value) => value + 1);
    }
  };

  // 只对当前选中的客户端执行操作。确认后由后端再次验证安装凭据。
  const changeInstallation = async (remove = false) => {
    if (!setup || setup.conflict || busy) return;
    const update = setup.outdated && !remove;
    if (remove && !confirming) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    setBusy(true);
    try {
      setSetup(await backend.cliSetup(target, remove ? 'uninstall' : update ? 'update' : 'install', mcp));
      if (!mcp) setRefresh((value) => value + 1);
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
  const command = `${prefix} connections list`;
  const available = mcp ? setup?.available : Boolean(path);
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
            disabled={busy || confirming || review}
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
              <button className="secondary-button slim" type="button" disabled={busy || confirming || review}
                onClick={() => void changeInstallation(true)}>
                <Trash2 size={14} /> {t(mcp ? 'mcpRemove' : 'cliUninstall')}
              </button>
            )}
            {managedCopy ? (
              <span className="settings-helper-text">{t('skillManaged')}</span>
            ) : mcp && setup?.conflict ? (
              <span className="settings-helper-text">{t('mcpUnmanaged')}</span>
            ) : (!setup?.installed || setup.outdated) && (
              <button className="secondary-button slim" type="button" onClick={() => void changeInstallation()}
                disabled={busy || confirming || review || !setup || setup.conflict || !available}>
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
        {mcp && !managedCopy && setup?.outdated && !setup.installed && <p className="settings-helper-text">{t('mcpLegacy')}</p>}
        {setup?.conflict && !managedCopy && <p className="settings-helper-text">{t('cliConflict')}</p>}
        {!mcp && (
          <>
            <div className="section-row">
              <strong>{t('skillStatus')}</strong>
              <div className="section-row compact">
                <button className="secondary-button slim" type="button" disabled={busy || confirming || review}
                  onClick={() => setRefresh((value) => value + 1)}>
                  <RefreshCw size={14} /> {t('skillCheck')}
                </button>
                {report?.revision && !review && (
                  <button className="secondary-button slim" type="button" disabled={busy || confirming}
                    onClick={() => setReview(true)}>{t('skillSync')}</button>
                )}
              </div>
            </div>
            <div className="skill-client-status" aria-live="polite">
              {Object.entries(names).map(([key, name]) => {
                const status = report?.clients[key];
                return status && (
                  <span key={key} data-status={status}>{name} <strong>{t(labels[status])}</strong></span>
                );
              })}
            </div>
            {report?.clients.ccSwitch === 'conflict' && <p className="settings-helper-text">{t('skillCcConflict')}</p>}
            {review && report?.revision && (
              <>
                <p className="settings-helper-text" role="alert">
                  {t('skillConfirm')} {report.targets.map((key) => names[key]).join(' · ')}
                </p>
                <div className="section-row compact">
                  <button className="secondary-button slim" type="button" disabled={busy}
                    onClick={() => setReview(false)}>{t('cancel')}</button>
                  <button className="primary-button slim" type="button" disabled={busy}
                    onClick={() => void syncCopies()}>{t('skillConfirmSync')}</button>
                </div>
              </>
            )}
          </>
        )}
        <p className="settings-helper-text">{t(mcp ? 'mcpUsage' : 'cliUsage')}</p>
      </section>
      {!mcp && path && (
        <details className="settings-section-block cli-settings">
          <summary>{t('cliTitle')} · {shell}</summary>
          <div className="agent-bridge-code-grid">
            <textarea readOnly rows={3} spellCheck={false} aria-label={t('cliTitle')} value={command} />
          </div>
          <button className="secondary-button slim" type="button" onClick={() => void copy(command)}>
            <Copy size={14} /> {t('cliCopyCommand')}
          </button>
        </details>
      )}
    </>
  );
}
