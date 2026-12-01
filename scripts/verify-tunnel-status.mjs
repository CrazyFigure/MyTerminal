// 校验自动启动状态归并及手动停止后的迟到探测保护；不启动界面、SSH 或开发服务。
// 用法：node scripts/verify-tunnel-status.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const workDir = mkdtempSync(join(tmpdir(), 'myterminal-tunnel-status-'));
try {
  const bundlePath = join(workDir, 'tunnelActions.mjs');
  await build({
    stdin: {
      contents: `
        export { createTunnelActions } from './src/application/store/tunnelActions.ts';
        export { isTunnelActive } from './src/domain/tunnels/model.ts';
        export { backend } from './src/backend.ts';
      `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    define: { 'import.meta.env.VITE_APP_VERSION': '"test"' },
    outfile: bundlePath,
    logLevel: 'silent',
  });
  const { backend, createTunnelActions, isTunnelActive } = await import(pathToFileURL(bundlePath).href);
  const original = { id: 'configured', connectionId: 'connection', name: '隧道', status: 'stopped' };
  let state = { tunnels: [original] };
  const actions = createTunnelActions(
    (change) => { state = { ...state, ...(typeof change === 'function' ? change(state) : change) }; },
    () => state,
  );

  // 健康探测不能把用户手动停止的隧道重新显示为运行或异常。
  actions.applyTunnelStatusChange({ ...original, status: 'running' });
  assert.equal(state.tunnels[0].status, 'stopped');
  actions.applyTunnelStatusChange({ ...original, status: 'error' });
  assert.equal(state.tunnels[0].status, 'stopped');

  // SSH 自动启动必须能更新停止态；事件元数据与旧配置不应写入配置记录。
  actions.applyTunnelStatusChange({ ...original, name: '旧名称', status: 'running', automaticStart: true });
  assert.equal(state.tunnels[0].status, 'running');
  assert.equal(state.tunnels[0].name, '隧道');
  assert.equal(state.tunnels[0].automaticStart, undefined);
  const unchanged = state.tunnels;
  actions.applyTunnelStatusChange({ ...original, status: 'running', automaticStart: true });
  assert.equal(state.tunnels, unchanged);

  actions.applyTunnelStatusChange({ ...original, status: 'error' });
  assert.equal(state.tunnels[0].status, 'error');
  actions.applyTunnelStatusChange({ ...original, status: 'running' });
  assert.equal(state.tunnels[0].status, 'running');
  state.tunnels = [{ ...original }];
  actions.applyTunnelStatusChange({ ...original, status: 'error', automaticStart: true });
  assert.equal(state.tunnels[0].status, 'error');
  actions.applyTunnelStatusChange({ ...original, id: 'deleted', status: 'running', automaticStart: true });
  assert.equal(state.tunnels.length, 1);

  for (const status of ['checking', 'running', 'unreachable']) {
    assert.equal(isTunnelActive({ status }), true);
  }
  for (const status of ['error', 'stopped']) {
    assert.equal(isTunnelActive({ status }), false);
  }
  // 恢复前台时补齐漏收的状态，快照提交前收到的新事件优先。
  backend.listTunnels = async () => [{ ...original, status: 'unreachable' }];
  await actions.refreshTunnelStatuses();
  assert.equal(state.tunnels[0].status, 'unreachable');
  let resolveSnapshot;
  backend.listTunnels = () => new Promise((resolve) => { resolveSnapshot = resolve; });
  const refresh = actions.refreshTunnelStatuses();
  actions.applyTunnelStatusChange({ ...original, status: 'running' });
  resolveSnapshot([{ ...original, status: 'checking' }]);
  await refresh;
  assert.equal(state.tunnels[0].status, 'running');
  console.log('隧道状态回归验证通过，覆盖自动启动、异常恢复、手动停止及前台快照同步。');
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
