//! 非 Tauri 环境的预览数据，只为浏览器开发回退提供稳定契约。

import type {
  AgentBridgeStatus,
  AppSettings,
  BootstrapState,
  ConnectionProfile,
  FavoriteCommand,
  FontPackStatus,
  HistoryEntry,
  LocalTerminalSettings,
  RemoteFileEntry,
  RuntimeConnectionList,
  RuntimeOverviewSnapshot,
  RuntimeResourceUsage,
  TunnelRecord,
  UpdateCheckResult,
} from "../types";
import { defaultSettings } from '../domain/settings/defaults';
import { normalizeProxyConfig, nowIso } from "./normalizers";

export const mockSettings: AppSettings = {
  updateChannel: 'github',
  uiLanguage: "zh-CN",
  themeMode: "light",
  runtimeResourceRefreshIntervalSec: 3,
  runtimeResourceSource: "system",
  sshKeepaliveIntervalSec: 30,
  shellLatinFontFamily: "JetBrains Mono",
  shellCjkFontFamily: "Microsoft YaHei UI",
  shellFontFamily: "JetBrains Mono",
  shellFontSize: 15,
  shellLineHeight: 1.18,
  terminalBackground: "#f7f7f7",
  terminalForeground: "#111111",
  accentColor: "#4f46e5",
  backgroundImage: "",
  terminalBackgroundImageOpacity: 0.18,
  terminalBackgroundImageFit: "cover",
  terminalRightClickBehavior: defaultSettings.terminalRightClickBehavior,
  terminalLineWrapMode: "wrap",
  terminalMatchSelection: true,
  terminalCommandInputHighlight: true,
  terminalCommandInputColor: "#2f37a8",
  terminalCommandInputBold: true,
  terminalGutterShowLineNumber: true,
  terminalGutterShowTimestamp: true,
  compactSidebar: false,
  showCommandGhost: true,
  localTerminalNotificationEnabled: true,
  localTerminalNotificationOnlyWhenBackground: true,
  connectionGroups: ["ology", "ology/ology-old"],
  connectionOrder: ["windows-demo-1", "local-demo-1"],
  quickCommands: ["pwd", "ls -la", "docker ps"],
  webdav: {
    baseUrl: "",
    username: "",
    password: "",
    syncPassphrase: "",
    remotePath: "/myterminal",
    autoSyncEnabled: false,
    autoSyncIntervalMinutes: 60,
    maxBackups: 10,
  },
  agentBridge: {
    cliEnabled: true,
    enabled: false,
    autoExecute: false,
    cliConfigAutoExecute: false,
    allowedConnectionIds: [],
    defaultTimeoutSec: 60,
    maxOutputBytes: 200000,
    visibleExecution: true,
  },
};

export const mockLocalTerminals: LocalTerminalSettings = {
  shellPath: "",
  defaultShellId: "",
  shells: [],
  commands: [
    { id: "shell", name: "本地终端", command: "", builtIn: true },
  ],
  profiles: [],
};

export const mockConnections: ConnectionProfile[] = [
  {
    id: "windows-demo-1",
    protocol: "rdp",
    name: "Windows Build Server",
    groupPath: "ology/ology-old",
    host: "192.168.12.36",
    port: 3389,
    username: "Administrator",
    authMethod: "password",
    password: "password",
    jumpHosts: [],
    proxy: normalizeProxyConfig(undefined),
    note: "Windows 远程桌面预览连接。",
  },
  {
    id: "local-demo-1",
    protocol: "ssh",
    name: "Ubuntu Demo",
    groupPath: "ology/ology-old",
    host: "192.168.12.28",
    port: 22,
    username: "root",
    authMethod: "password",
    password: "password",
    jumpHosts: [],
    proxy: {
      enabled: false,
      type: "socks5",
      host: "",
      port: 1080,
    },
    note: "Stub connection for UI preview.",
  },
];

export const mockHistory: HistoryEntry[] = [
  {
    id: "hist-1",
    connectionId: "local-demo-1",
    command: "ls -la",
    executedAt: nowIso(),
  },
  {
    id: "hist-2",
    connectionId: "local-demo-1",
    command: "docker ps",
    executedAt: nowIso(),
  },
  {
    id: "hist-3",
    connectionId: "local-demo-1",
    command: "tail -f /var/log/syslog",
    executedAt: nowIso(),
  },
];

export const mockFiles: RemoteFileEntry[] = [
  { name: "etc", path: "/etc", isDir: true, size: 0, modifiedAt: nowIso() },
  { name: "var", path: "/var", isDir: true, size: 0, modifiedAt: nowIso() },
  {
    name: "logs",
    path: "/srv/app/logs",
    isDir: true,
    isSymlink: true,
    size: 0,
    modifiedAt: nowIso(),
  },
  {
    name: "nginx.conf",
    path: "/etc/nginx/nginx.conf",
    isDir: false,
    size: 4380,
    modifiedAt: nowIso(),
  },
  {
    name: "app.env",
    path: "/srv/app/.env",
    isDir: false,
    size: 214,
    modifiedAt: nowIso(),
  },
];

export const mockRuntimeOverviewSnapshot: RuntimeOverviewSnapshot = {
  schemaVersion: 1,
  host: "192.168.12.28",
  os: "Linux demo-host 6.8 x86_64",
  primaryAddress: "192.168.12.28",
  capturedAt: nowIso(),
  cpu: { percent: 21 },
  cpuCores: [
    { name: "CPU 0", percent: 18 },
    { name: "CPU 1", percent: 24 },
    { name: "CPU 2", percent: 11 },
    { name: "CPU 3", percent: 35 },
  ],
  memory: {
    percent: 34.7,
    usedKib: 1423 * 1024,
    totalKib: 4096 * 1024,
  },
  storage: {
    percent: 28.1,
    mount: "/",
    usedKib: 18 * 1024 * 1024,
    totalKib: 64 * 1024 * 1024,
  },
  connections: {
    tcpEstablished: 18,
    sshEstablished: 1,
  },
  uptimeSeconds: 3 * 86400 + 4 * 3600,
};

export const mockRuntimeResourceUsage: RuntimeResourceUsage = {
  source: "system",
  metric: "memory",
  target: "process",
  capturedAt: nowIso(),
  items: [
    {
      rank: 1,
      id: "3241",
      name: "postgres",
      context: "postgres",
      cpu: "4.3%",
      memory: "812 MB",
      detail: "postgres: writer",
      cpuPercent: 4.3,
      memoryPercent: 18.2,
    },
    {
      rank: 2,
      id: "1180",
      name: "java",
      context: "spring",
      cpu: "12.5%",
      memory: "640 MB",
      detail: "java -jar app.jar",
      cpuPercent: 12.5,
      memoryPercent: 14.4,
    },
    {
      rank: 3,
      id: "902",
      name: "node",
      context: "node",
      cpu: "2.1%",
      memory: "310 MB",
      detail: "node server.js",
      cpuPercent: 2.1,
      memoryPercent: 7.1,
    },
  ],
};

// 本地预览时模拟远端连接明细，SSH 管理连接置顶并带标记，便于非 Tauri 环境查看展开效果。
export const mockRuntimeConnectionList: RuntimeConnectionList = {
  capturedAt: nowIso(),
  total: 4,
  items: [
    { local: "192.168.12.28:22", remote: "192.168.12.10:54231", isSsh: true },
    {
      local: "192.168.12.28:5432",
      remote: "192.168.12.10:48110",
      isSsh: false,
    },
    { local: "192.168.12.28:43210", remote: "10.0.0.9:3306", isSsh: false },
    { local: "[::1]:8080", remote: "[::1]:52344", isSsh: false },
  ],
};

export const mockTunnels: TunnelRecord[] = [
  {
    id: "tunnel-demo-1",
    connectionId: "local-demo-1",
    name: "Postgres 5432",
    bindAddress: "127.0.0.1",
    localPort: 15432,
    remoteHost: "127.0.0.1",
    remotePort: 5432,
    status: "stub",
  },
];

// 浏览器离线/预览环境默认收藏命令模拟数据
export const mockFavoriteCommands: FavoriteCommand[] = [
  {
    id: "fav-1",
    command: "docker ps -a --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'",
    remark: "查看所有 Docker 容器简要状态",
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
  },
  {
    id: "fav-2",
    command: "df -h",
    remark: "查看磁盘空间占用",
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
  },
  {
    id: "fav-3",
    command: "git status",
    remark: "查看当前仓库改动",
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
  },
];

export const mockState: BootstrapState = {
  settings: mockSettings,
  localTerminals: mockLocalTerminals,
  connections: mockConnections,
  history: mockHistory,
  sessions: [],
  tunnels: mockTunnels,
  favoriteCommands: mockFavoriteCommands,
};

export const mockAgentBridgeStatus: AgentBridgeStatus = {
  cliEnabled: true,
  enabled: false,
  running: true,
  discoveryPath:
    "C:/Software/WorkSpace/MyTerminal/.myterminal-data/agent-bridge-discovery.json",
  cliCommand: "myterminal-cli bridge status --json",
  mcpCommand: "myterminal-cli mcp --stdio",
  cliPath:
    "C:/Users/User/AppData/Roaming/com.myterminal.app/mcp-runtime/myterminal-cli-preview.exe",
  dataDir: "C:/Software/WorkSpace/MyTerminal/.myterminal-data",
};

// 前端预览环境没有后端版本接口时，沿用 Vite 从 package.json 注入的版本作为展示与更新检查兜底。
export const mockAppVersion = import.meta.env.VITE_APP_VERSION;

export const mockUpdateCheckResult: UpdateCheckResult = {
  channel: 'github',
  currentVersion: mockAppVersion,
  latestVersion: mockAppVersion,
  releaseName: "MyTerminal local preview",
  // 本地预览的更新结果也保持真实 Release 地址，便于关于页和安装链路一致跳转。
  releaseUrl: "https://github.com/CrazyFigure/MyTerminal/releases/latest",
  updateAvailable: false,
  canUpdateInPlace: false,
  releaseBody: "本地预览环境没有可用的更新内容。",
  releases: [],
  releaseHistoryComplete: true,
};

// 浏览器预览不读取本机字体资源目录，固定走系统字体回退并展示可下载状态。
export const mockFontPackStatus: FontPackStatus = {
  id: 'core',
  version: '1.0.0',
  state: 'missing',
  installedSizeBytes: 73_469_156,
  downloadSizeBytes: 37 * 1024 * 1024,
  downloadUrl: 'https://github.com/CrazyFigure/MyTerminal/releases/download/fonts-v1.0.0/MyTerminal-fontpack-core-v1.0.0.zip',
  faces: [],
};
