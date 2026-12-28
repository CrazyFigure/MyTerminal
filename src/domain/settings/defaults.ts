/* 本模块从 Store 中按业务边界提取；领域规则不得依赖 Zustand，应用服务只暴露稳定操作。 */
import type { AppSettings, LocalTerminalSettings } from '../../types';
import { defaultTerminalCommandInputLightColor } from './commandInputColor';
import {
  DEFAULT_WEBDAV_AUTO_SYNC_INTERVAL_MINUTES,
  DEFAULT_WEBDAV_MAX_BACKUPS,
} from './webdav';

export const defaultSettings: AppSettings = {
  uiLanguage: 'zh-CN',
  themeMode: 'light',
  updateChannel: 'github',
  // 进程/线程和连接明细只在对应行展开时刷新，默认 3 秒；概览固定每秒由后端推送。
  runtimeResourceRefreshIntervalSec: 3,
  runtimeResourceSource: 'system',
  sshKeepaliveIntervalSec: 30,
  // 默认终端西文字体：内置 JetBrains Mono
  shellLatinFontFamily: 'JetBrains Mono',
  // 默认终端中文字体：内置 Maple Mono Normal NF CN
  shellCjkFontFamily: 'Maple Mono Normal NF CN',
  shellFontFamily: 'JetBrains Mono',
  shellFontSize: 15,
  // 系统界面默认字号 15px。
  uiFontSize: 15,
  // 终端行高沿用历史硬编码值，升级后画面密度保持不变。
  shellLineHeight: 1.18,
  // 自动压缩默认开启，阈值留 35% 余量给本轮新输出与工具结果。
  agentChatAutoCompact: true,
  agentChatCompactThreshold: 0.65,
  // 超过 500 字的粘贴折叠成文本块，避免长日志把输入框撑满。
  agentChatPasteBlockThreshold: 500,
  terminalBackground: '#f7f7f7',
  terminalForeground: '#111111',
  accentColor: '#4f46e5',
  backgroundImage: '',
  terminalBackgroundImageOpacity: 0.18,
  terminalBackgroundImageFit: 'cover',
  // 默认开启终端右键菜单。
  terminalRightClickBehavior: 'menu',
  terminalLineWrapMode: 'wrap',
  terminalMatchSelection: true,
  terminalCommandInputHighlight: true,
  terminalCommandInputColor: defaultTerminalCommandInputLightColor,
  terminalCommandInputBold: true,
  // 行号栏默认显示行号与时间戳，与常见远程终端习惯保持一致。
  terminalGutterShowLineNumber: true,
  terminalGutterShowTimestamp: true,
  compactSidebar: false,
  showCommandGhost: true,
  localTerminalNotificationEnabled: true,
  localTerminalNotificationOnlyWhenBackground: true,
  connectionGroups: [],
  connectionOrder: [],
  quickCommands: ['pwd', 'ls -la', 'docker ps'],
  webdav: {
    baseUrl: '',
    username: '',
    password: '',
    syncPassphrase: '',
    remotePath: '/myterminal',
    autoSyncEnabled: false,
    autoSyncIntervalMinutes: DEFAULT_WEBDAV_AUTO_SYNC_INTERVAL_MINUTES,
    maxBackups: DEFAULT_WEBDAV_MAX_BACKUPS,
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



// 本地终端默认仅提供内置“纯 shell”，不再默认预填外部命令，完全由用户按需新增与管理。
export const defaultLocalTerminals: LocalTerminalSettings = {
  shellPath: '',
  // 默认终端不预设具体 Shell，留空由后端按已开启的系统终端自动回落。
  defaultShellId: '',
  shells: [],
  commands: [
    { id: 'shell', name: '本地终端', command: '', builtIn: true },
  ],
  profiles: [],
};
