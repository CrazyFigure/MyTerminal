import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyConnectionDraft, emptyJumpHostDraft } from './model';
import { searchConnections } from './search';

const server = {
  ...emptyConnectionDraft(), name: 'Web-01', groupPath: '生产/华北', host: '192.168.1.5',
  username: 'Operator', port: 40026, note: '夜间备份', password: 'secret',
  jumpHosts: [
    { ...emptyJumpHostDraft(), name: '入口', password: 'secret' },
    { ...emptyJumpHostDraft(), host: 'relay.local', port: 3022, username: 'alice', privateKeyText: 'secret' },
  ],
  proxy: { enabled: false, type: 'http' as const, host: 'gateway', port: 8080, username: 'bob', password: 'secret' },
};
const other = { ...emptyConnectionDraft(), name: 'Desktop', protocol: 'rdp' as const };
const search = (query: string) => searchConnections(query, [other, server], ['生产', '生产/华北', '空目录'], '未分组');

test('忽略大小写，支持分组路径和连接字段跨词匹配', () => {
  assert.equal(search('  '), null);
  const result = search('  生产 WEB 168.1 0026  PER 备份 ');
  assert.deepEqual(result?.connections, [server]);
  assert.deepEqual(result?.groupPaths, ['生产/华北']);
  assert.equal(result?.showUngrouped, false);
  assert.deepEqual(search('空目')?.groupPaths, ['空目录']);
  assert.deepEqual(search('未分 desk')?.connections, [other]);
  assert.equal(search('desk')?.showUngrouped, true);
});

test('匹配多级跳板和停用代理，忽略空代理默认值和凭证', () => {
  assert.deepEqual(search('入口 relay 3022 lic HTTP gate 8080 bob')?.connections, [server]);
  for (const term of ['1080', 'socks5', 'secret']) {
    assert.deepEqual(search(term)?.connections, []);
  }
});
