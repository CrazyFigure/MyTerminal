import type { ConnectionProfile } from '../../types';
import { normalizeConnectionGroupPath } from './model';

// 空白分隔的关键词允许跨字段命中，保持原始连接及分组顺序。
export function searchConnections(
  query: string,
  connections: ConnectionProfile[],
  groupPaths: string[],
  ungroupedLabel: string,
) {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return null;

  const terms = trimmed.split(/\s+/);
  const matches = (fields: (string | number | undefined)[]) => {
    const values = fields.map((value) => String(value ?? '').toLowerCase());
    return terms.every((term) => values.some((value) => value.includes(term)));
  };

  const matchedPaths = new Set<string>();
  const results = connections.filter((connection) => {
    const path = normalizeConnectionGroupPath(connection.groupPath);
    // 仅收集可展示的配置，避免通过搜索推测密码、私钥或口令。
    const fields = [
      path || ungroupedLabel, connection.name, connection.host, connection.port,
      connection.username, connection.note,
    ];
    for (const jump of connection.jumpHosts ?? []) {
      fields.push(jump.name, jump.host, jump.port, jump.username);
    }
    // 保留已配置但临时停用的代理，跳过空草稿自带的 SOCKS5 和 1080。
    const proxy = connection.proxy;
    if (proxy && (proxy.enabled || proxy.host.trim() || proxy.username?.trim())) {
      fields.push(proxy.type, proxy.host, proxy.port, proxy.username);
    }
    if (!matches(fields)) return false;
    matchedPaths.add(path);
    return true;
  });

  // 空分组也可按路径匹配，祖先节点由分组树自动补齐。
  return {
    connections: results,
    groupPaths: groupPaths.filter((path) => matchedPaths.has(path) || matches([path])),
    showUngrouped: matchedPaths.has('') || matches([ungroupedLabel]),
  };
}
