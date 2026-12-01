import { useEffect, useState } from "react";
import { Download, Eye, EyeOff, RefreshCw, Save, Upload } from "lucide-react";

import type { TranslationKey } from "../../i18n";
import type { AppSettings } from "../../types";
import { Tooltip } from "../../components/Tooltip";
import {
  DEFAULT_WEBDAV_AUTO_SYNC_INTERVAL_MINUTES,
  DEFAULT_WEBDAV_MAX_BACKUPS,
  MAX_WEBDAV_AUTO_SYNC_INTERVAL_MINUTES,
  MAX_WEBDAV_MAX_BACKUPS,
  normalizeWebDavAutoSyncIntervalMinutes,
  normalizeWebDavMaxBackups,
} from "../../domain/settings/webdav";
import { numericSettingInputProps } from "./model";

type Props = {
  hasChanges: boolean;
  onDownload: () => void | Promise<unknown>;
  onExportLocal: () => void | Promise<unknown>;
  onImportLocal: (file: File) => void | Promise<unknown>;
  onSave: () => void | Promise<unknown>;
  onTestConnection: () => void | Promise<unknown>;
  onTogglePassword: () => void;
  onUpdate: (updater: (settings: AppSettings) => AppSettings) => void;
  onUpload: () => void | Promise<unknown>;
  passwordRevealed: boolean;
  passwordToggleLabel: string;
  runningAction: string;
  settings: AppSettings;
  t: (
    key: TranslationKey,
    replacements?: Record<string, string | number>,
  ) => string;
};

// 管理受控数字输入框的局部文本态，允许用户清空后重输，失焦时再回落默认值或合法范围。
function useBoundedIntegerField(
  externalValue: number,
  maxDigits: number,
  maxValue: number,
  normalize: (value: unknown) => number,
  onCommit: (nextValue: number) => void,
) {
  const [text, setText] = useState(() => String(externalValue));

  useEffect(() => {
    setText(String(externalValue));
  }, [externalValue]);

  const handleChange = (rawValue: string) => {
    const digits = rawValue.replace(/\D/g, "").slice(0, maxDigits);
    if (!digits) {
      setText("");
      return;
    }
    const parsed = Number(digits);
    if (parsed <= 0) {
      setText(digits);
      return;
    }
    const clamped = Math.min(maxValue, parsed);
    setText(String(clamped));
    onCommit(clamped);
  };

  const handleBlur = () => {
    const normalized = normalize(text);
    setText(String(normalized));
    if (normalized !== externalValue) {
      onCommit(normalized);
    }
  };

  return { text, handleChange, handleBlur };
}

// 同步设置分区只呈现 WebDAV 草稿和传输意图；远程调用、备份选择及恢复后的跨域刷新由编排层处理。
export function SyncSettingsSection({
  hasChanges,
  onDownload,
  onExportLocal,
  onImportLocal,
  onSave,
  onTestConnection,
  onTogglePassword,
  onUpdate,
  onUpload,
  passwordRevealed,
  passwordToggleLabel,
  runningAction,
  settings,
  t,
}: Props) {
  const autoSyncEnabled = Boolean(settings.webdav.autoSyncEnabled);
  const effectiveInterval =
    settings.webdav.autoSyncIntervalMinutes ?? DEFAULT_WEBDAV_AUTO_SYNC_INTERVAL_MINUTES;
  const effectiveMaxBackups =
    settings.webdav.maxBackups ?? DEFAULT_WEBDAV_MAX_BACKUPS;

  const intervalField = useBoundedIntegerField(
    effectiveInterval,
    5,
    MAX_WEBDAV_AUTO_SYNC_INTERVAL_MINUTES,
    normalizeWebDavAutoSyncIntervalMinutes,
    (nextValue) =>
      onUpdate((current) => ({
        ...current,
        webdav: { ...current.webdav, autoSyncIntervalMinutes: nextValue },
      })),
  );

  const maxBackupsField = useBoundedIntegerField(
    effectiveMaxBackups,
    4,
    MAX_WEBDAV_MAX_BACKUPS,
    normalizeWebDavMaxBackups,
    (nextValue) =>
      onUpdate((current) => ({
        ...current,
        webdav: { ...current.webdav, maxBackups: nextValue },
      })),
  );

  return (
    <div className="stack gap-16">
      <section className="settings-section-block">
        <div className="section-row">
          <div>
            <h3>{t("webdavSaveTitle")}</h3>
          </div>
          <div className="section-row compact">
            <button
              className="secondary-button"
              disabled={Boolean(runningAction)}
              onClick={() => void onTestConnection()}
              type="button"
            >
              <RefreshCw size={16} />{" "}
              {runningAction === "test-webdav"
                ? t("working")
                : t("testWebdavConnection")}
            </button>
            <button
              className="primary-button"
              disabled={Boolean(runningAction) || !hasChanges}
              onClick={() => void onSave()}
              type="button"
            >
              <Save size={16} /> {t("saveWebdavSettings")}
            </button>
          </div>
        </div>
        <div className="form-grid">
          <label className="span-2">
            <span>{t("webdavBaseUrl")}</span>
            <input
              value={settings.webdav.baseUrl}
              onChange={(event) =>
                onUpdate((current) => ({
                  ...current,
                  webdav: { ...current.webdav, baseUrl: event.target.value },
                }))
              }
            />
          </label>
          <label>
            <span>{t("fieldUsername")}</span>
            <input
              value={settings.webdav.username}
              onChange={(event) =>
                onUpdate((current) => ({
                  ...current,
                  webdav: { ...current.webdav, username: event.target.value },
                }))
              }
            />
          </label>
          <label>
            <span>{t("fieldPassword")}</span>
            <div className="password-field">
              <input
                type={passwordRevealed ? "text" : "password"}
                value={settings.webdav.password}
                onChange={(event) =>
                  onUpdate((current) => ({
                    ...current,
                    webdav: { ...current.webdav, password: event.target.value },
                  }))
                }
              />
              <Tooltip content={passwordToggleLabel} side="top">
                <button
                  aria-label={passwordToggleLabel}
                  className="secondary-button slim password-toggle-button"
                  onClick={onTogglePassword}
                  type="button"
                >
                  {passwordRevealed ? <EyeOff size={16} /> : <Eye size={16} />}
                  <span>{passwordToggleLabel}</span>
                </button>
              </Tooltip>
            </div>
          </label>
          <label className="span-2">
            <span>{t("webdavRemoteDir")}</span>
            <input
              placeholder="/myterminal"
              value={settings.webdav.remotePath}
              onChange={(event) =>
                onUpdate((current) => ({
                  ...current,
                  webdav: { ...current.webdav, remotePath: event.target.value },
                }))
              }
            />
          </label>
          {/* 定时同步开关行：打开时确保间隔分钟和保留份数均处于合法默认范围（默认 60 分钟 / 10 份）。 */}
          <div className="agent-toggle-field settings-toggle-row settings-inline-toggle sync-auto-sync-toggle span-2">
            <Tooltip content={t("webdavAutoSyncHint")} side="top">
              <span>{t("webdavAutoSync")}</span>
            </Tooltip>
            <div className="settings-inline-toggle-control">
              <input
                aria-label={t("webdavAutoSync")}
                checked={autoSyncEnabled}
                type="checkbox"
                onChange={(event) => {
                  const enabled = event.target.checked;
                  onUpdate((current) => ({
                    ...current,
                    webdav: {
                      ...current.webdav,
                      autoSyncEnabled: enabled,
                      autoSyncIntervalMinutes: enabled
                        ? normalizeWebDavAutoSyncIntervalMinutes(
                            current.webdav.autoSyncIntervalMinutes,
                          )
                        : current.webdav.autoSyncIntervalMinutes,
                      maxBackups: enabled
                        ? normalizeWebDavMaxBackups(current.webdav.maxBackups)
                        : current.webdav.maxBackups,
                    },
                  }));
                }}
              />
              <strong>{autoSyncEnabled ? t("enabled") : t("disabled")}</strong>
            </div>
          </div>
          <label className={!autoSyncEnabled ? "is-disabled" : undefined}>
            <Tooltip content={t("webdavAutoSyncIntervalHint")} side="top">
              <span>{t("webdavAutoSyncIntervalMinutes")}</span>
            </Tooltip>
            <input
              {...numericSettingInputProps}
              aria-label={t("webdavAutoSyncIntervalMinutes")}
              disabled={!autoSyncEnabled}
              onBlur={intervalField.handleBlur}
              onChange={(event) => intervalField.handleChange(event.target.value)}
              value={intervalField.text}
            />
          </label>
          <label className={!autoSyncEnabled ? "is-disabled" : undefined}>
            <Tooltip content={t("webdavMaxBackupsHint")} side="top">
              <span>{t("webdavMaxBackups")}</span>
            </Tooltip>
            <input
              {...numericSettingInputProps}
              aria-label={t("webdavMaxBackups")}
              disabled={!autoSyncEnabled}
              onBlur={maxBackupsField.handleBlur}
              onChange={(event) => maxBackupsField.handleChange(event.target.value)}
              value={maxBackupsField.text}
            />
          </label>
        </div>
      </section>

      <section className="settings-section-block">
        <div>
          <h3>{t("webdavTransferTitle")}</h3>
          <p>{t("webdavTransferDesc")}</p>
        </div>

        <div className="sync-transfer-actions">
          <button
            className="primary-button"
            disabled={Boolean(runningAction)}
            onClick={() => void onUpload()}
            type="button"
          >
            <Upload size={16} />{" "}
            {runningAction === "upload-config"
              ? t("working")
              : t("uploadConfig")}
          </button>
          <button
            className="secondary-button"
            disabled={Boolean(runningAction)}
            onClick={() => void onDownload()}
            type="button"
          >
            <Download size={16} />{" "}
            {runningAction === "download-config"
              ? t("working")
              : t("downloadConfig")}
          </button>
        </div>
      </section>

      <section className="settings-section-block">
        <div>
          <h3>{t("syncSectionLocal")}</h3>
        </div>

        <div className="sync-transfer-actions">
          <button
            className="primary-button"
            disabled={Boolean(runningAction)}
            onClick={() => void onExportLocal()}
            type="button"
          >
            <Download size={16} />{" "}
            {runningAction === "export-local"
              ? t("working")
              : t("exportLocalConfig")}
          </button>
          <label
            className={`secondary-button file-upload-button ${runningAction ? "is-disabled" : ""}`}
          >
            <Upload size={16} />{" "}
            {runningAction === "import-local"
              ? t("working")
              : t("importLocalConfig")}
            <input
              accept="application/json,.json"
              className="hidden-file-input"
              disabled={Boolean(runningAction)}
              type="file"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) {
                  void onImportLocal(file);
                }
                // 允许连续选择同一个文件，浏览器仍会再次触发 change。
                event.currentTarget.value = "";
              }}
            />
          </label>
        </div>
      </section>
    </div>
  );
}
