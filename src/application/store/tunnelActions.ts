import { backend } from '../../backend';
import { isTunnelActive } from '../../domain/tunnels/model';
import type { StoreGet, StoreSet, StoreState } from './contracts';
import { statusText } from './status';

type TunnelActionKeys =
  | 'openTunnel'
  | 'duplicateTunnel'
  | 'editTunnel'
  | 'startTunnel'
  | 'startAllTunnels'
  | 'stopAllTunnels'
  | 'closeTunnel'
  | 'deleteTunnel'
  | 'applyTunnelStatusChange'
  | 'refreshTunnelStatuses';

export type TunnelActions = Pick<StoreState, TunnelActionKeys>;

// 隧道 action factory 是应用服务切片：限制批量操作的连接边界，并把后端状态统一归并回 Store。
export const createTunnelActions = (set: StoreSet, get: StoreGet): TunnelActions => ({
  openTunnel: async () => {
    const { activeConnectionId, connections } = get();
    if (!activeConnectionId) {
      return;
    }

    const connection = connections.find((item) => item.id === activeConnectionId);
    if (!connection) {
      return;
    }

    set({
      showTunnelForm: true,
      tunnelDraft: {
        id: '',
        connectionId: activeConnectionId,
        name: `${connection.name} DB tunnel`,
        bindAddress: '127.0.0.1',
        localPort: 15432,
        remoteHost: '127.0.0.1',
        remotePort: 5432,
      },
      activePanel: 'tunnels',
    });
  },

  // 复制已有隧道配置并打开新建弹窗，将名称与端口置空，仅保留监听与远端主机（id 置空以走新建分支）。
  duplicateTunnel: (tunnel) => {
    set({
      showTunnelForm: true,
      tunnelDraft: {
        id: '',
        connectionId: tunnel.connectionId,
        name: '',
        bindAddress: tunnel.bindAddress,
        localPort: '',
        remoteHost: tunnel.remoteHost,
        remotePort: '',
      },
      activePanel: 'tunnels',
    });
  },

  editTunnel: (tunnel) => {
    set({
      showTunnelForm: true,
      // 编辑时保留原始连接归属，活动连接切换后也不能把配置误保存到另一主机。
      tunnelDraft: {
        id: tunnel.id,
        connectionId: tunnel.connectionId,
        name: tunnel.name,
        bindAddress: tunnel.bindAddress,
        localPort: tunnel.localPort,
        remoteHost: tunnel.remoteHost,
        remotePort: tunnel.remotePort,
      },
      activePanel: 'tunnels',
    });
  },

  startTunnel: async (tunnelId) => {
    const previous = get().tunnels.find((item) => item.id === tunnelId);
    try {
      const tunnel = await backend.startTunnel(tunnelId);
      set((state) => ({
        tunnels: state.tunnels.map((item) => (item === previous ? tunnel : item)),
        statusMessage: statusText(state.settings, 'statusTunnelStarted'),
      }));
    } catch (error) {
      set((state) => ({
        statusMessage: statusText(state.settings, 'statusTunnelStartFailed', {
          reason: error instanceof Error ? error.message : String(error),
        }),
      }));
    }
  },

  startAllTunnels: async () => {
    const { activeConnectionId } = get();
    if (!activeConnectionId) {
      return;
    }
    // 批量开启只作用于当前连接，与底部面板当前可见范围保持一致。
    const stoppedTunnels = get().tunnels.filter(
      (item) => item.connectionId === activeConnectionId && !isTunnelActive(item),
    );
    if (!stoppedTunnels.length) {
      return;
    }

    // 某个本地端口冲突时，已经启动的其他隧道仍要更新到面板。
    const results = await Promise.allSettled(stoppedTunnels.map((item) => backend.startTunnel(item.id)));
    const restarted = new Map(stoppedTunnels.flatMap((item, index) => {
      const result = results[index];
      return result.status === 'fulfilled' ? [[item, result.value] as const] : [];
    }));
    const failure = results.find((result) => result.status === 'rejected');
    set((state) => ({
      tunnels: state.tunnels.map((item) => restarted.get(item) ?? item),
      statusMessage: failure
        ? statusText(state.settings, 'statusTunnelStartFailed', { reason: String(failure.reason) })
        : statusText(state.settings, 'statusAllTunnelsStarted'),
    }));
  },

  stopAllTunnels: async () => {
    const { activeConnectionId } = get();
    if (!activeConnectionId) {
      return;
    }
    const runningTunnels = get().tunnels.filter(
      (item) => item.connectionId === activeConnectionId && isTunnelActive(item),
    );
    if (!runningTunnels.length) {
      return;
    }

    await Promise.all(runningTunnels.map((item) => backend.closeTunnel(item.id)));
    set((state) => ({
      tunnels: state.tunnels.map((item) => (
        runningTunnels.some((running) => running.id === item.id)
          ? { ...item, status: 'stopped' }
          : item
      )),
      statusMessage: statusText(state.settings, 'statusAllTunnelsStopped'),
    }));
  },

  closeTunnel: async (tunnelId) => {
    await backend.closeTunnel(tunnelId);
    set((state) => ({
      tunnels: state.tunnels.map((item) => (
        item.id === tunnelId ? { ...item, status: 'stopped' } : item
      )),
      statusMessage: statusText(state.settings, 'statusTunnelStopped'),
    }));
  },

  // 删除隧道记录；若正在运行后端会自动停止监听并释放通道。
  deleteTunnel: async (tunnelId) => {
    try {
      await backend.deleteTunnel(tunnelId);
      set((state) => ({
        tunnels: state.tunnels.filter((item) => item.id !== tunnelId),
        statusMessage: statusText(state.settings, 'statusTunnelDeleted'),
      }));
    } catch (error) {
      set((state) => ({
        statusMessage: statusText(state.settings, 'statusTunnelDeleteFailed', {
          reason: error instanceof Error ? error.message : String(error),
        }),
      }));
    }
  },

  applyTunnelStatusChange: (tunnel) => {
    set((state) => {
      const existing = state.tunnels.find((item) => item.id === tunnel.id);
      // 自动启动可从停止态进入运行/异常；用户停止后仍拒绝迟到的健康探测事件。
      if (!existing || existing.status === tunnel.status || (existing.status === 'stopped' && !tunnel.automaticStart)) {
        return {};
      }
      return {
        tunnels: state.tunnels.map((item) => (
          item.id === tunnel.id ? { ...item, status: tunnel.status } : item
        )),
      };
    });
  },

  // 恢复窗口后只对账运行状态，期间已收到新事件或已编辑的记录由更新后的对象保留。
  refreshTunnelStatuses: async () => {
    const before = get().tunnels;
    if (!before.length) {
      return;
    }
    try {
      const statuses = new Map((await backend.listTunnels()).map(({ id, status }) => [id, status]));
      const unchanged = new Set(before);
      set((state) => {
        let changed = false;
        const tunnels = state.tunnels.map((tunnel) => {
          const status = statuses.get(tunnel.id);
          if (!unchanged.has(tunnel) || !status || tunnel.status === status) {
            return tunnel;
          }
          changed = true;
          return { ...tunnel, status };
        });
        return changed ? { tunnels } : state;
      });
    } catch {
      // 保留当前列表，下一次前台恢复或后端事件可继续同步。
    }
  },
});
