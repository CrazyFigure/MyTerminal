import type { WebDavSettings } from '../../types';

/** WebDAV 定时同步默认间隔（分钟）。 */
export const DEFAULT_WEBDAV_AUTO_SYNC_INTERVAL_MINUTES = 60;
/** WebDAV 定时同步最小间隔（分钟）。 */
export const MIN_WEBDAV_AUTO_SYNC_INTERVAL_MINUTES = 1;
/** WebDAV 定时同步最大间隔（分钟，7 天）。 */
export const MAX_WEBDAV_AUTO_SYNC_INTERVAL_MINUTES = 10_080;

/** WebDAV 远端配置备份默认保留份数。 */
export const DEFAULT_WEBDAV_MAX_BACKUPS = 10;
/** WebDAV 远端配置备份最少保留份数。 */
export const MIN_WEBDAV_MAX_BACKUPS = 1;
/** WebDAV 远端配置备份最多保留份数。 */
export const MAX_WEBDAV_MAX_BACKUPS = 1_000;

/** 规范化正整数配置：非正数或非法值回落默认值，其余值钳制到 [min, max]。 */
const normalizePositiveIntWithFallback = (
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number => {
  const numeric = Math.trunc(Number(value));
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return fallback;
  }
  return Math.min(max, Math.max(min, numeric));
};

/** 规范化定时同步间隔（分钟）：非正数或非法值回落默认 60 分钟，超出范围则钳制。 */
export const normalizeWebDavAutoSyncIntervalMinutes = (value: unknown): number =>
  normalizePositiveIntWithFallback(
    value,
    MIN_WEBDAV_AUTO_SYNC_INTERVAL_MINUTES,
    MAX_WEBDAV_AUTO_SYNC_INTERVAL_MINUTES,
    DEFAULT_WEBDAV_AUTO_SYNC_INTERVAL_MINUTES,
  );

/** 规范化远端保留备份份数：非正数或非法值回落默认 10 份，超出范围则钳制。 */
export const normalizeWebDavMaxBackups = (value: unknown): number =>
  normalizePositiveIntWithFallback(
    value,
    MIN_WEBDAV_MAX_BACKUPS,
    MAX_WEBDAV_MAX_BACKUPS,
    DEFAULT_WEBDAV_MAX_BACKUPS,
  );

/** 统一规范化 WebDAV 配置，保证新老版本缺失字段都能安全回落到默认值。 */
export const normalizeWebDavSettings = (webdav?: Partial<WebDavSettings>): WebDavSettings => ({
  baseUrl: webdav?.baseUrl ?? '',
  username: webdav?.username ?? '',
  password: webdav?.password ?? '',
  syncPassphrase: webdav?.syncPassphrase ?? '',
  remotePath: webdav?.remotePath ?? '/myterminal',
  autoSyncEnabled: Boolean(webdav?.autoSyncEnabled),
  autoSyncIntervalMinutes: normalizeWebDavAutoSyncIntervalMinutes(webdav?.autoSyncIntervalMinutes),
  maxBackups: normalizeWebDavMaxBackups(webdav?.maxBackups),
});
