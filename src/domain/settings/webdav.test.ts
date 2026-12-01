/* WebDAV 同步领域规则单元测试：验证默认配置、间隔钳制与保留份数归一化。 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { defaultSettings } from './defaults';
import {
  DEFAULT_WEBDAV_AUTO_SYNC_INTERVAL_MINUTES,
  DEFAULT_WEBDAV_MAX_BACKUPS,
  MAX_WEBDAV_AUTO_SYNC_INTERVAL_MINUTES,
  MAX_WEBDAV_MAX_BACKUPS,
  normalizeWebDavAutoSyncIntervalMinutes,
  normalizeWebDavMaxBackups,
  normalizeWebDavSettings,
} from './webdav';

test('defaultSettings.webdav 提供定时同步默认值', () => {
  assert.equal(defaultSettings.webdav.autoSyncEnabled, false);
  assert.equal(
    defaultSettings.webdav.autoSyncIntervalMinutes,
    DEFAULT_WEBDAV_AUTO_SYNC_INTERVAL_MINUTES,
  );
  assert.equal(defaultSettings.webdav.maxBackups, DEFAULT_WEBDAV_MAX_BACKUPS);
  assert.equal(defaultSettings.webdav.autoSyncIntervalMinutes, 60);
  assert.equal(defaultSettings.webdav.maxBackups, 10);
});

test('normalizeWebDavAutoSyncIntervalMinutes 与 normalizeWebDavMaxBackups 正确处理默认值和越界值', () => {
  assert.equal(normalizeWebDavAutoSyncIntervalMinutes(undefined), 60);
  assert.equal(normalizeWebDavAutoSyncIntervalMinutes(0), 60);
  assert.equal(normalizeWebDavAutoSyncIntervalMinutes(-5), 60);
  assert.equal(normalizeWebDavAutoSyncIntervalMinutes(15.8), 15);
  assert.equal(
    normalizeWebDavAutoSyncIntervalMinutes(999_999),
    MAX_WEBDAV_AUTO_SYNC_INTERVAL_MINUTES,
  );

  assert.equal(normalizeWebDavMaxBackups(undefined), 10);
  assert.equal(normalizeWebDavMaxBackups(0), 10);
  assert.equal(normalizeWebDavMaxBackups(-3), 10);
  assert.equal(normalizeWebDavMaxBackups(3.9), 3);
  assert.equal(normalizeWebDavMaxBackups(999_999), MAX_WEBDAV_MAX_BACKUPS);
});

test('normalizeWebDavSettings 兼容缺少定时同步字段的旧版配置对象', () => {
  const normalized = normalizeWebDavSettings({
    baseUrl: 'https://dav.example.com',
    remotePath: '/backup',
  });
  assert.deepEqual(normalized, {
    baseUrl: 'https://dav.example.com',
    username: '',
    password: '',
    syncPassphrase: '',
    remotePath: '/backup',
    autoSyncEnabled: false,
    autoSyncIntervalMinutes: 60,
    maxBackups: 10,
  });
});
