import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';

import type { LocalTerminalNotificationKind } from './domain/terminal/localTerminalNotifications';
import type {
  AgentBridgeRequest,
  AgentBridgeStatus,
  AgentProvider,
  AgentRunOptions,
  AppSettings,
  BootstrapState,
  ConnectionProfile,
  EditorDocument,
  FavoriteCommand,
  FileTransferSummary,
  FontPackStatus,
  HistoryEntry,
  LocalAgentAttachmentFile,
  LocalTerminalProfile,
  LocalTerminalSettings,
  LocalTerminalShellConfig,
  RemoteDragEntryInput,
  RemoteDragOutcome,
  RemoteFileEntry,
  RuntimeConnectionList,
  RuntimeOverviewEvent,
  RuntimeOverviewSnapshot,
  RuntimeResourceUsage,
  RuntimeResourceUsageRequest,
  SftpDragDownloadStateEvent,
  SftpTransferProgress,
  StoredAgentConversation,
  SystemFontFamily,
  TerminalOutputChunk,
  TerminalSession,
  TunnelOpenRequest,
  TunnelRecord,
  TunnelUpdateRequest,
  UpdateCheckResult,
  WebDavAutoSyncStatusEvent,
} from './types';

import {
  clampU16,
  isTauriRuntime,
  normalizeConnection,
  normalizeFavoriteCommands,
  normalizeLocalTerminalSettings,
  normalizeRuntimeResourceSource,
  normalizeSettings,
  normalizeTunnelRequest,
  nowIso,
} from './backend/normalizers';
import {
  mockAgentBridgeStatus,
  mockConnections,
  mockFavoriteCommands,
  mockFiles,
  mockFontPackStatus,
  mockHistory,
  mockLocalTerminals,
  mockRuntimeConnectionList,
  mockRuntimeOverviewSnapshot,
  mockRuntimeResourceUsage,
  mockState,
  mockTunnels,
  mockUpdateCheckResult,
} from './backend/mockState';

const call = async <T>(command: string, args?: Record<string, unknown>, fallback?: T): Promise<T> => {
  if (!isTauriRuntime()) {
    if (fallback === undefined) {
      throw new Error(`Mock response missing for ${command}`);
    }
    return structuredClone(fallback);
  }

  return invoke<T>(command, args);
};

export const backend = {
  bootstrap: async () => {
    const state = await call<BootstrapState>('bootstrap_state', undefined, mockState);
    return {
      ...state,
      settings: normalizeSettings(state.settings),
      localTerminals: normalizeLocalTerminalSettings(state.localTerminals ?? mockLocalTerminals),
      // 规范化收藏命令，避免后端空字段或脏数据引起渲染异常
      favoriteCommands: normalizeFavoriteCommands(state.favoriteCommands ?? mockFavoriteCommands),
    };
  },
  saveSettings: (settings: AppSettings) => {
    const normalized = normalizeSettings(settings);
    return call<AppSettings>('save_app_settings', { settings: normalized }, normalized);
  },
  loadFavoriteCommands: async () => {
    const items = await call<FavoriteCommand[]>('load_favorite_commands', undefined, mockFavoriteCommands);
    return normalizeFavoriteCommands(items);
  },
  saveFavoriteCommands: (favorites: FavoriteCommand[]) => {
    const normalized = normalizeFavoriteCommands(favorites);
    return call<FavoriteCommand[]>('save_favorite_commands', { favorites: normalized }, normalized);
  },
  loadLocalTerminals: async () => {
    const settings = await call<LocalTerminalSettings>('load_local_terminal_settings', undefined, mockLocalTerminals);
    return normalizeLocalTerminalSettings(settings);
  },
  saveLocalTerminals: (settings: LocalTerminalSettings) => {
    const normalized = normalizeLocalTerminalSettings(settings);
    return call<LocalTerminalSettings>('save_local_terminal_settings', { settings: normalized }, normalized);
  },
  detectSystemShells: () =>
    call<LocalTerminalShellConfig[]>('detect_system_shells', undefined, []),
  // 枚举本机字体的规范族名与本地化显示名；Web 预览或后端失败时返回空列表，由前端补齐推荐字体。
  listSystemFonts: () => call<SystemFontFamily[]>('list_system_fonts', undefined, []),
  // 字体资源包只写入 MyTerminal 应用数据目录；下载地址固定在后端，前端不能注入任意远程 URL。
  getFontPackStatus: () => call<FontPackStatus>('get_font_pack_status', undefined, mockFontPackStatus),
  downloadFontPack: () => call<FontPackStatus>('download_font_pack', undefined, mockFontPackStatus),
  importFontPack: (sourcePath: string) =>
    call<FontPackStatus>('import_font_pack', { sourcePath }, mockFontPackStatus),
  removeFontPack: () => call<FontPackStatus>('remove_font_pack', undefined, mockFontPackStatus),
  // 浏览器预览只展示示例，不模拟实际安装成功。
  cliSetup: (target: 'codex' | 'claude' | 'antigravity' | 'agents', action: 'inspect' | 'install' | 'update' | 'uninstall' = 'inspect', mcp = false) =>
    call<{ executable?: string | null; available?: boolean; managedCopy?: boolean; path: string; installed: boolean; outdated: boolean; conflict: boolean; content: string }>(
      mcp ? 'mcp_setup' : 'cli_setup', { target, action }, action !== 'inspect' ? undefined : {
        executable: 'C:/Program Files/MyTerminal/myterminal-cli.exe',
        path: mcp
          ? ({ codex: '~/.codex/config.toml', claude: '~/.claude.json', antigravity: '~/.gemini/config/mcp_config.json', agents: '' })[target]
          : `~/.${target === 'antigravity' ? 'gemini/config' : target}/skills/myterminal/SKILL.md`,
        outdated: false, available: false,
        installed: false, conflict: false, content: '',
      },
    ),
  // 不传指纹只做检查。同步时后端重新核对预览，不接受前端传入文件名或正文。
  skillStatus: (revision?: string) =>
    call<{
      clients: Record<string, 'current' | 'outdated' | 'conflict' | 'missing' | 'external' | 'copyOutdated'>;
      targets: string[];
      revision?: string | null;
    }>('skill_status', { revision }, revision ? undefined : {
      clients: { codex: 'missing', claude: 'missing', antigravity: 'missing', agents: 'missing' },
      targets: [],
    }),
  agentBridgeStatus: () => call<AgentBridgeStatus>('agent_bridge_status', undefined, mockAgentBridgeStatus),
  listAgentBridgeRequests: () => call<AgentBridgeRequest[]>('list_agent_bridge_requests', undefined, []),
  approveAgentBridgeRequest: (requestId: string, editedCommand?: string) =>
    call<boolean>('approve_agent_bridge_request', { requestId, editedCommand }, true),
  rejectAgentBridgeRequest: (requestId: string, reason?: string) =>
    call<boolean>('reject_agent_bridge_request', { requestId, reason }, true),
  clearAgentBridgeRequests: () => call<boolean>('clear_agent_bridge_requests', undefined, true),
  // MCP 审批通知走 Rust 命令创建带动作按钮的系统 toast，按钮结果再通过 Tauri 事件回到前端。
  showAgentBridgeNotification: (request: {
    requestId: string;
    title: string;
    body: string;
    approveLabel: string;
    rejectLabel: string;
  }) => call<boolean>('show_agent_bridge_notification', { request }, true),
  // 本地终端任务完成、失败或等待输入时发送系统提醒，点击后聚焦窗口并回传对应会话 ID。
  showLocalTerminalNotification: (request: {
    sessionId: string;
    kind: LocalTerminalNotificationKind;
    title: string;
    body: string;
    onlyWhenBackground: boolean;
    sessionIsActive: boolean;
  }) => call<boolean>('show_local_terminal_notification', { request }, false),
  clearLocalTerminalNotification: (sessionId: string) =>
    call<boolean>('clear_local_terminal_notification', { sessionId }, true),
  listenLocalTerminalNotificationActivated: (
    handler: (payload: { sessionId: string; kind: string }) => void,
  ): Promise<UnlistenFn> => {
    if (!isTauriRuntime()) {
      return Promise.resolve(() => undefined);
    }
    return listen<{ sessionId: string; kind: string }>(
      'local-terminal-notification-activated',
      (event) => handler(event.payload),
    );
  },
  resetAgentBridgeToken: () => call<AgentBridgeStatus>('reset_agent_bridge_token', undefined, mockAgentBridgeStatus),
  setAgentBridgeEnabled: (enabled: boolean, cli: boolean) =>
    call<AgentBridgeStatus>('set_agent_bridge_enabled', { enabled, cli }, {
      ...mockAgentBridgeStatus, [cli ? 'cliEnabled' : 'enabled']: enabled,
    }),
  testConnection: (connection: ConnectionProfile) => {
    const normalized = normalizeConnection(connection);
    return call<boolean>('test_connection', { connection: normalized }, true);
  },
  upsertConnection: (connection: ConnectionProfile, isExisting = false) => {
    const normalized = normalizeConnection(connection);
    return call<ConnectionProfile>(isExisting ? 'update_connection' : 'create_connection', { connection: normalized }, normalized);
  },
  deleteConnection: (connectionId: string) => call<boolean>('delete_connection', { connectionId }, true),
  // 内置 Agent：端点配置读写与对话驱动。API Key 只上行不下行。
  listAgentProviders: () => call<AgentProvider[]>('list_agent_providers', undefined, []),
  saveAgentProviders: (providers: AgentProvider[]) =>
    call<AgentProvider[]>('save_agent_providers', { providers }, providers),
  startAgentChat: (payload: {
    conversationId: string;
    providerId: string;
    modelId: string;
    history: { role: string; content: string; toolCalls: unknown[]; toolResults: unknown[] }[];
    options: AgentRunOptions;
  }) => call<boolean>('start_agent_chat', payload, true),
  // 读取用户主动添加的本地附件；路径规范化与格式识别在后端完成。
  readAgentAttachment: (path: string) =>
    call<LocalAgentAttachmentFile>('read_agent_attachment', { path }),
  cancelAgentChat: (conversationId: string) =>
    call<boolean>('cancel_agent_chat', { conversationId }, true),
  listAgentConversations: () =>
    call<StoredAgentConversation[]>('list_agent_conversations', undefined, []),
  saveAgentConversation: (conversation: StoredAgentConversation) =>
    call<boolean>('save_agent_conversation', { conversation }, true),
  deleteAgentConversation: (conversationId: string) =>
    call<boolean>('delete_agent_conversation', { conversationId }, true),
  openSession: (connectionId: string) =>
    call<TerminalSession>(
      'open_ssh_session',
      { connectionId },
      {
        id: crypto.randomUUID(),
        kind: 'ssh',
        connectionId,
        localProfileId: undefined,
        title: `SSH ${connectionId}`,
        status: 'stub',
        cwd: '~',
      },
    ),
  // RDP 连接由后端写入当前登录会话的临时凭据，并启动 Windows 自带 mstsc，不创建内置终端标签。
  openRdpConnection: (connectionId: string) =>
    call<boolean>('open_rdp_connection', { connectionId }, true),
  openLocalTerminal: (profile: LocalTerminalProfile) =>
    call<TerminalSession>(
      'open_local_terminal_session',
      { profile },
      {
        id: crypto.randomUUID(),
        kind: 'local',
        connectionId: '',
        localProfileId: profile.id,
        // 本地命令回传给终端渲染层，确保 Web mock 也走 AI TUI 专用策略。
        localCommand: profile.command,
        title: profile.title || (profile.command ? `${profile.command} · ${profile.cwd}` : profile.cwd),
        status: 'stub',
        cwd: profile.cwd,
      },
    ),
  closeSession: (sessionId: string) => call<boolean>('close_ssh_session', { sessionId }, true),
  writeTerminalInput: (sessionId: string, data: string) => call<boolean>('write_terminal_input', { sessionId, data }, true),
  readTerminalOutput: (sessionId: string) =>
    call<TerminalOutputChunk[]>('read_terminal_output', { sessionId }, [
      { sessionId, content: `[stub] ${new Date().toLocaleTimeString()} waiting for Rust session bridge...\r\n` },
    ]),
  resizeTerminal: (sessionId: string, cols: number, rows: number) =>
    call<boolean>('resize_terminal', { sessionId, cols: clampU16(cols, 80), rows: clampU16(rows, 24) }, true),
  listRemoteFiles: (connectionId: string, path: string) =>
    call<RemoteFileEntry[]>('list_remote_files', { connectionId, path }, mockFiles),
  uploadRemoteFile: (connectionId: string, remoteDir: string, fileName: string, contentBase64: string) =>
    call<boolean>('upload_remote_file', { connectionId, remoteDir, fileName, contentBase64 }, true),
  // 上传前检查目标目录里已存在的同名项目，返回冲突的名称列表。
  findRemoteUploadConflicts: (connectionId: string, remoteDir: string, names: string[]) =>
    call<string[]>('find_remote_upload_conflicts', { connectionId, remoteDir, names }, []),
  uploadLocalPaths: (connectionId: string, remoteDir: string, localPaths: string[], transferId: string, overwrite = false) =>
    call<FileTransferSummary>('upload_local_paths', { connectionId, remoteDir, localPaths, transferId, overwrite }, {
      files: localPaths.length,
      directories: 0,
      bytes: 0,
      destinations: localPaths.map((path) => `${remoteDir.replace(/\/$/, '')}/${path.split(/[\\/]/).pop() ?? 'upload'}`),
    }),
  cancelSftpTransfer: (transferId: string) =>
    call<boolean>('cancel_sftp_transfer', { transferId }, false),
  // 单一全局事件流按 transferId 路由；Web 预览返回空清理器，调用方无需分支处理生命周期。
  listenSftpTransferProgress: (handler: (progress: SftpTransferProgress) => void): Promise<UnlistenFn> => {
    if (!isTauriRuntime()) {
      return Promise.resolve(() => undefined);
    }
    return listen<SftpTransferProgress>('sftp-transfer-progress', (event) => handler(event.payload));
  },
  // 拖出远端文件到系统桌面/资源管理器时，Windows OLE 拖放通过事件回传真实的开始/结束态。
  listenSftpDragDownloadState: (handler: (event: SftpDragDownloadStateEvent) => void): Promise<UnlistenFn> => {
    if (!isTauriRuntime()) {
      return Promise.resolve(() => undefined);
    }
    return listen<SftpDragDownloadStateEvent>('sftp-drag-download-state', (event) => handler(event.payload));
  },
  startRemoteFileDrag: (
    connectionId: string,
    entries: RemoteDragEntryInput[],
    transferId: string,
    title: string,
  ) =>
    call<RemoteDragOutcome>('start_remote_file_drag', { connectionId, entries, transferId, title }, {
      dropped: false,
      startedAsync: false,
    }),
  downloadRemoteFile: (connectionId: string, path: string) =>
    call<string>('download_remote_file', { connectionId, path }, `C:/Software/WorkSpace/MyTerminal/.myterminal-data/downloads/${path.split('/').pop() ?? 'download.bin'}`),
  downloadRemotePaths: (connectionId: string, paths: string[], localDir: string | undefined, transferId: string) =>
    call<FileTransferSummary>('download_remote_paths', { connectionId, paths, localDir, transferId }, {
      files: paths.length,
      directories: 0,
      bytes: 0,
      destinations: paths.map((path) => `${localDir || 'C:/Software/WorkSpace/MyTerminal/.myterminal-data/downloads'}/${path.split('/').pop() ?? 'download'}`),
    }),
  deleteRemotePath: (connectionId: string, path: string) =>
    call<boolean>('delete_remote_path', { connectionId, path }, true),
  deleteRemotePaths: (connectionId: string, paths: string[]) =>
    call<boolean>('delete_remote_paths', { connectionId, paths }, true),
  renameRemotePath: (connectionId: string, path: string, newPath: string) =>
    call<boolean>('rename_remote_path', { connectionId, path, newPath }, true),
  copyRemotePaths: (connectionId: string, sources: string[], targetDir: string) =>
    call<boolean>('copy_remote_paths', { connectionId, sources, targetDir }, true),
  createRemoteEntry: (connectionId: string, remoteDir: string, name: string, isDirectory: boolean) =>
    call<string>('create_remote_entry', { connectionId, remoteDir, name, isDirectory }, `${remoteDir.replace(/\/$/, '')}/${name}`),
  loadEditorDocument: (connectionId: string, path: string) =>
    call<EditorDocument>('load_editor_document', { connectionId, path }, {
      connectionId,
      path,
      language: path.endsWith('.conf') ? 'ini' : 'shell',
      dirty: false,
      content: `# Stub document for ${path}\n# Replace with remote content after SSH + SFTP backend is wired.\n`,
    }),
  saveEditorDocument: (connectionId: string, path: string, content: string) =>
    call<boolean>('save_editor_document', { connectionId, path, content }, true),
  // 概览订阅 ID 由前端在 effect 启动前生成；Rust 只接受匹配 ID 的控制命令，避免 StrictMode 旧 cleanup 停掉新 worker。
  startRuntimeOverviewMonitor: (connectionId: string, subscriptionId: string, generation: number) =>
    isTauriRuntime()
      ? invoke<void>('start_runtime_overview_monitor', { connectionId, subscriptionId, generation })
      : Promise.resolve(),
  setRuntimeOverviewMonitorPaused: (subscriptionId: string, paused: boolean) =>
    isTauriRuntime()
      ? invoke<void>('set_runtime_overview_monitor_paused', { subscriptionId, paused })
      : Promise.resolve(),
  refreshRuntimeOverviewMonitor: (subscriptionId: string) =>
    isTauriRuntime()
      ? invoke<void>('refresh_runtime_overview_monitor', { subscriptionId })
      : Promise.resolve(),
  stopRuntimeOverviewMonitor: (subscriptionId: string) =>
    isTauriRuntime()
      ? invoke<void>('stop_runtime_overview_monitor', { subscriptionId })
      : Promise.resolve(),
  listenRuntimeOverview: (
    subscriptionId: string,
    connectionId: string,
    handler: (event: RuntimeOverviewEvent) => void,
  ): Promise<UnlistenFn> => {
    if (!isTauriRuntime()) {
      let seq = 0;
      // 浏览器预览直接产生与当前订阅匹配的 typed mock；首帧立即到达，后续固定 1 秒模拟实时推送。
      const pushSnapshot = () => {
        seq += 1;
        handler({
          kind: 'snapshot',
          subscriptionId,
          connectionId,
          sequence: seq,
          snapshot: {
            ...mockRuntimeOverviewSnapshot,
            capturedAt: nowIso(),
          },
        });
      };
      const firstFrame = window.setTimeout(pushSnapshot, 0);
      const interval = window.setInterval(pushSnapshot, 1000);
      return Promise.resolve(() => {
        window.clearTimeout(firstFrame);
        window.clearInterval(interval);
      });
    }
    // Rust 使用 emit_to 定向发送，必须在当前 WebviewWindow 上监听；全局 event.listen 收不到定向事件。
    return getCurrentWebviewWindow().listen<RuntimeOverviewEvent>('runtime-overview-updated', (event) => {
      handler(event.payload);
    });
  },
  getRuntimeResourceUsage: (connectionId: string, request: RuntimeResourceUsageRequest) =>
    call<RuntimeResourceUsage>('get_runtime_resource_usage', { connectionId, request }, {
      ...mockRuntimeResourceUsage,
      source: normalizeRuntimeResourceSource(request.source),
      metric: request.metric,
      target: request.target,
      capturedAt: nowIso(),
    }),
  getRuntimeConnectionList: (connectionId: string) =>
    call<RuntimeConnectionList>('get_runtime_connection_list', { connectionId }, {
      ...mockRuntimeConnectionList,
      capturedAt: nowIso(),
    }),
  // 明细全部收起时主动释放专用 SSH 会话；浏览器预览没有真实会话，直接成功。
  releaseRuntimeDetailSession: (connectionId: string) =>
    call<boolean>('release_runtime_detail_session', { connectionId }, true),
  listTunnels: () => call<TunnelRecord[]>('list_tunnels', undefined, mockTunnels),
  openTunnel: (request: TunnelOpenRequest) => {
    const normalized = normalizeTunnelRequest(request);
    return call<TunnelRecord>('open_tunnel', { request: normalized }, { ...normalized, id: crypto.randomUUID(), status: 'stopped' });
  },
  updateTunnel: (request: TunnelUpdateRequest) => {
    const normalized = normalizeTunnelRequest(request);
    const fallback = mockTunnels.find((item) => item.id === request.id);
    return call<TunnelRecord>('update_tunnel', { request: { ...normalized, id: request.id } }, {
      ...fallback,
      ...normalized,
      id: request.id,
      status: 'stopped',
    } as TunnelRecord);
  },
  startTunnel: (tunnelId: string) =>
    call<TunnelRecord>('start_tunnel', { tunnelId }, {
      ...mockTunnels.find((item) => item.id === tunnelId),
      id: tunnelId,
      connectionId: mockTunnels.find((item) => item.id === tunnelId)?.connectionId ?? mockConnections[0]?.id ?? 'local-demo-1',
      name: mockTunnels.find((item) => item.id === tunnelId)?.name ?? 'Tunnel',
      bindAddress: mockTunnels.find((item) => item.id === tunnelId)?.bindAddress ?? '127.0.0.1',
      localPort: mockTunnels.find((item) => item.id === tunnelId)?.localPort ?? 15432,
      remoteHost: mockTunnels.find((item) => item.id === tunnelId)?.remoteHost ?? '127.0.0.1',
      remotePort: mockTunnels.find((item) => item.id === tunnelId)?.remotePort ?? 5432,
      status: 'running',
    } as TunnelRecord),
  closeTunnel: (tunnelId: string) => call<boolean>('close_tunnel', { tunnelId }, true),
  deleteTunnel: (tunnelId: string) => call<boolean>('delete_tunnel', { tunnelId }, true),
  // 历史列表以远端 Shell 历史文件为准，避免只记录命令面板输入而漏掉终端直接输入。
  readRemoteHistory: (connectionId: string, limit = 100) =>
    call<HistoryEntry[]>('read_remote_shell_history', { connectionId, limit }, mockHistory
      .filter((item) => item.connectionId === connectionId)
      .slice(0, limit)),
  appendHistory: (entry: Omit<HistoryEntry, 'id' | 'executedAt'> & Partial<Pick<HistoryEntry, 'id' | 'executedAt'>>) =>
    call<HistoryEntry>('append_command_history', { entry }, {
      id: entry.id ?? crypto.randomUUID(),
      connectionId: entry.connectionId,
      command: entry.command,
      executedAt: entry.executedAt ?? nowIso(),
    }),
  getSuggestions: (connectionId: string | undefined, prefix: string) =>
    call<string[]>('get_command_suggestions', { connectionId, prefix, limit: 5 }, mockHistory
      .map((item) => item.command)
      .filter((command) => command.startsWith(prefix))
      .slice(0, 5)),
  uploadConfig: () => call<string>('upload_config_to_webdav', undefined, '/myterminal/myterminal-config-20260611-142530.enc.json'),
  listConfigBackups: () => call<string[]>('list_config_backups', undefined, []),
  downloadConfig: async (remotePath: string) => {
    const state = await call<BootstrapState>('download_config_from_webdav', { remotePath }, mockState);
    return { ...state, settings: normalizeSettings(state.settings) };
  },
  testWebdavConnection: (settings: AppSettings) =>
    call<boolean>('test_webdav_connection', { webdav: normalizeSettings(settings).webdav }, true),
  // 后台 WebDAV 定时同步完成或异常时通过事件推送结果，由主视图更新底部状态栏。
  listenWebdavAutoSyncStatus: (
    handler: (event: WebDavAutoSyncStatusEvent) => void,
  ): Promise<UnlistenFn> => {
    if (!isTauriRuntime()) {
      return Promise.resolve(() => undefined);
    }
    return listen<WebDavAutoSyncStatusEvent>('webdav-auto-sync-status', (event) =>
      handler(event.payload),
    );
  },
  exportLocalConfig: (targetPath: string) =>
    call<string>('export_local_config', { targetPath }, targetPath || 'C:/Software/WorkSpace/MyTerminal/.myterminal-data/exports/myterminal-config-demo.json'),
  importLocalConfig: async (content: string) => {
    const state = await call<BootstrapState>('import_local_config', { content }, mockState);
    return { ...state, settings: normalizeSettings(state.settings) };
  },
  // 更新检测优先当前保存的渠道，失败后尝试另一来源；Web 预览返回当前版本。
  checkForUpdates: () => call<UpdateCheckResult>('check_for_updates', undefined, mockUpdateCheckResult),
  // 两步 IPC 共用检测结果的实际渠道；安装只接收后端验签通过的包 ID。
  prepareUpdate: (result: UpdateCheckResult) =>
    call<string>('prepare_windows_update', { version: result.latestVersion, channel: result.channel }, ''),
  applyUpdate: (id: string) => call<void>('apply_windows_update', { id }, undefined),
  // 外链打开在桌面端交给后端调用系统浏览器；Web 预览下保持成功返回，方便本地界面调试。
  openExternalUrl: (url: string) => call<boolean>('open_external_url', { url }, true),
  // 远程背景图经后端 reqwest 下载并转为 data URL，绕开 WebView 自动附带的 Referer，避免图床防盗链返回 403。Web 预览无后端时回退为原始地址。
  fetchRemoteBackgroundImage: (url: string) =>
    call<string>('fetch_remote_background_image', { url }, url),
};
