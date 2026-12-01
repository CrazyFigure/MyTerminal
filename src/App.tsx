import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  Download,
  HardDrive,
  MemoryStick,
  RefreshCw,
} from 'lucide-react';

import { translate, type TranslationKey } from './i18n';
import { backend } from './backend';
import { localPathName, uploadTopLevelName } from './infrastructure/fileTransfer';
import { writeClipboardText } from './clipboard';
import { useAppStore } from './store';
// useShallow 让组件按“选中字段的浅比较”订阅 store，避免订阅整个 store 导致终端 cwd/status
// 等高频更新触发无关组件（尤其是未打开的弹窗）重渲染。
import { useShallow } from 'zustand/react/shallow';
import { UpdateModal, type UpdateDownloadProgress, type UpdateInstallPhase } from './UpdateModal';
import type { AgentBridgeRequest, AgentProvider, DownloadProgress, RemoteFileEntry, RuntimeResourceSource, TerminalSession, TunnelRecord } from './types';
import { useDraggableModals } from './useDraggableModals';
import { ConnectionFormModal } from './components/ConnectionFormModal';
import { ConnectionManagerModal } from './components/ConnectionManagerModal';
import { EditorModal } from './components/EditorModal';
import { LocalTerminalManagerModal } from './components/LocalTerminalManagerModal';
import { SettingsModal } from './components/SettingsModal';
import { FontPackPromptModal } from './components/FontPackPromptModal';
import { TooltipProvider } from './components/Tooltip';
import type { SettingsTab } from './features/settings';
import { TunnelFormModal } from './components/TunnelFormModal';
import { FavoriteCommandModal } from './components/FavoriteCommandModal';
import { beginResize, clamp } from './app/layout';
import { buildPreviewFontFamily, resolveUiFontFamily } from './app/fonts';
import { isTauriRuntime } from './app/runtime';
import { translateUpdateCheckError } from './app/updates';
import { updateReleasePage } from './domain/settings/updateChannel';
import {
  resolveSystemFontFallback,
  shouldPromptForFontPack,
  translateFontPackError,
} from './app/fontPack';
import { canAcceptCommandInput, isUsableRemoteSession } from './domain/sessions/model';
import {
  AgentRequestPanel,
  AgentSidebar,
  agentBridgeNotificationApproveActionId,
  agentBridgeNotificationRejectActionId,
  agentBridgeNotificationTagPrefix,
  getAgentRequestMachineLabel,
  getAgentRequestSummary,
} from './features/agent';
import {
  FileContextMenu,
  FileExplorerPanel,
  FilePromptModal,
  explorerColumnLimits,
  explorerDefaultColumnWidths,
  explorerOverscanRows,
  explorerRowHeight,
  formatBytes,
  formatSpeed,
  isEditableFile,
  nextExplorerModifiedSort,
  sortExplorerFiles,
  type ExplorerModifiedSort,
  type FileContextMenuTarget,
  type FilePromptTarget,
  type RemoteFileClipboard,
} from './features/files';
import { RuntimeSidebar } from './features/runtime';
import { SessionContextMenu, type SessionContextMenuTarget } from './features/sessions';
import {
  AppTitlebar,
  BottomDock,
  estimateInlineButtonWidth,
  type BottomPanelTab,
  mainWorkspaceMinWidth,
  resolveRuntimePanelMaxHeight,
  resolveSidePanelMaxWidth,
  sidePanelMinWidth,
  sidebarRuntimeMinHeight,
  TransferProgressStack,
  useSidebarLayout,
  useTransferProgress,
} from './features/workspace';
import { setTerminalProtocolReplySender } from './terminal/terminalOutputHub';
// 终端内核不是绘制应用骨架的前置条件；懒加载边界下沉到分屏容器内部，
// 让标题栏、侧栏和操作区先进入可用状态。
import { findSplitPaneBySession, TerminalSplitGrid, type SplitDropTarget } from './features/terminal';

export default function App() {
  // 所有业务弹窗复用标题栏拖动能力；偏移仅存在于本次打开的 DOM 节点，关闭后自动复位。
  useDraggableModals();
  // 标签拖到终端区时的落点：由标签栏在拖动过程中上报，分屏容器和四方格指示器共用同一份判定结果。
  const [splitDropTarget, setSplitDropTarget] = useState<SplitDropTarget | null>(null);
  // 指针是否正悬在终端区上方（决定指示器是否显示）；与具体落点分开，避免无有效落点时骨架闪烁。
  const [splitDragActive, setSplitDragActive] = useState(false);
  // 两侧栏共用窄窗口保护后的有效状态，窗口拉宽时恢复用户原先的折叠偏好。
  const {
    sidebarCollapsed,
    agentSidebarCollapsed,
    setSidebarCollapsed,
    setAgentSidebarCollapsed,
    sidebarsUnavailable,
  } = useSidebarLayout();
  // 标签栏判定落点与指示器渲染共用同一个网格矩形，必须指向同一个 DOM 节点。
  const splitGridRef = useRef<HTMLDivElement | null>(null);
  // 右侧 AI 栏分为对话与审批两个页签；默认停在对话，审批有新请求时会自动切过去。
  const [agentSidebarTab, setAgentSidebarTab] = useState<'chat' | 'requests'>('chat');
  // AI 端点列表（含明文密钥）缓存在前端，供侧边栏对话与设置页共用。
  const [agentProviders, setAgentProviders] = useState<AgentProvider[]>([]);
  // 左侧栏初始宽度默认取最小宽度稍多一点，避免打开时占用过多空间
  const [sidebarWidth, setSidebarWidth] = useState(sidePanelMinWidth + 20);
  // 运行状态默认展开，收起时保留用户调好的高度，文件管理接管剩余空间。
  const [runtimeCollapsed, setRuntimeCollapsed] = useState(false);
  const [runtimePanelHeight, setRuntimePanelHeight] = useState(() => {
    if (typeof window === 'undefined') {
      return 220;
    }
    // 左侧默认给运行状态约 1/3 高度，文件管理保持约 2/3，CPU 展开时不至于被文件区挤掉。
    return clamp(Math.round(window.innerHeight * 0.3), 190, Math.min(resolveRuntimePanelMaxHeight(), 300));
  });
  const [bottomHeight, setBottomHeight] = useState(180);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('appearance');
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const [localTerminalsOpen, setLocalTerminalsOpen] = useState(false);
  const [globalBottomTab, setGlobalBottomTab] = useState<BottomPanelTab>('commands');
  const [bottomTabByConnection, setBottomTabByConnection] = useState<Record<string, BottomPanelTab>>({});
  // AI 执行右侧栏宽度独立于左侧栏，避免 MCP 审批展开时影响用户已经调整好的主机列表宽度。
  // 对话栏默认取约 1/3 窗口宽：AI 回复常含多行说明与命令块，需要足够宽；
  // 上限仍套用拖拽钳制逻辑，小窗口或双侧栏展开时不会挤掉主工作区。
  const [agentSidebarWidth, setAgentSidebarWidth] = useState(() => {
    if (typeof window === 'undefined') {
      return 460;
    }
    const preferred = Math.round(window.innerWidth / 3);
    const ceiling = resolveSidePanelMaxWidth(!sidebarCollapsed, sidePanelMinWidth + 20, true);
    return clamp(preferred, 380, ceiling);
  });
  // 首次展开前不加载 AI 对话模块；展开过后保持挂载，收起侧栏也不能中断正在进行的流式响应。
  const [agentSidebarMounted, setAgentSidebarMounted] = useState(false);
  const [pathInput, setPathInput] = useState('~');
  const [fileContextMenu, setFileContextMenu] = useState<FileContextMenuTarget | null>(null);
  // 文件管理新建目录、新建文件或重命名的居中模态弹窗目标
  const [filePromptTarget, setFilePromptTarget] = useState<FilePromptTarget | null>(null);
  // 文件右键“复制”暂存待粘贴的远端路径；记录来源连接以便仅在同主机内启用粘贴。
  const [fileClipboard, setFileClipboard] = useState<RemoteFileClipboard | null>(null);
  const [sessionContextMenu, setSessionContextMenu] = useState<SessionContextMenuTarget | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState('');
  const [selectedFilePaths, setSelectedFilePaths] = useState<string[]>([]);
  const [explorerModifiedSort, setExplorerModifiedSort] = useState<ExplorerModifiedSort>('default');
  const [localFileDropActive, setLocalFileDropActive] = useState(false);
  const [agentChatDropActive, setAgentChatDropActive] = useState(false);
  const [remoteDownloadDragPaths, setRemoteDownloadDragPaths] = useState<string[]>([]);
  const [downloadDropActive, setDownloadDropActive] = useState(false);
  const [remoteDragPreview, setRemoteDragPreview] = useState<{ label: string; x: number; y: number } | null>(null);
  // 底部功能栏默认收起：日常操作集中在终端，命令/隧道/历史面板按需展开，把纵向空间让给终端。
  const [bottomDockCollapsed, setBottomDockCollapsed] = useState(true);
  const [agentBridgeRequests, setAgentBridgeRequests] = useState<AgentBridgeRequest[]>([]);
  const [agentCommandEdits, setAgentCommandEdits] = useState<Record<string, string>>({});
  const [agentExpandedRequestIds, setAgentExpandedRequestIds] = useState<Record<string, boolean>>({});
  const [explorerColumnWidths, setExplorerColumnWidths] = useState(explorerDefaultColumnWidths);
  const pathByConnectionRef = useRef<Record<string, string>>({});
  const explorerListRef = useRef<HTMLDivElement | null>(null);
  const bottomPanelActionsRef = useRef<HTMLDivElement | null>(null);
  const explorerScrollRafRef = useRef<number | null>(null);
  const explorerPanelRef = useRef<HTMLElement | null>(null);
  const explorerDownloadButtonRef = useRef<HTMLButtonElement | null>(null);
  const agentChatPanelRef = useRef<HTMLDivElement | null>(null);
  const agentChatDropHandlerRef = useRef<((paths: string[]) => void) | undefined>(undefined);
  const suppressNextExplorerClickRef = useRef(false);
  const nativeRemoteDragInFlightRef = useRef(false);
  const remoteRowDragCleanupRef = useRef<(() => void) | null>(null);
  const agentKnownRequestIdsRef = useRef<Set<string>>(new Set());
  // 右侧 AI 执行栏新请求追加在底部，记录滚动容器用于新请求到达后自动露出最新卡片。
  const agentSidebarBodyRef = useRef<HTMLDivElement | null>(null);
  // 上一轮审批状态用于识别 pending -> running/completed/rejected/error，保证执行后自动折叠一次。
  const agentRequestStatusRef = useRef<Record<string, string>>({});
  const [explorerViewport, setExplorerViewport] = useState({ height: 0, scrollTop: 0 });
  // 首页工具栏“更新”按钮触发的弹窗状态，与设置页内的更新弹窗独立，避免互相抢占打开状态。
  const [appUpdateModalOpen, setAppUpdateModalOpen] = useState(false);
  const [appUpdatePhase, setAppUpdatePhase] = useState<UpdateInstallPhase | null>(null);
  const [appUpdateProgress, setAppUpdateProgress] = useState<UpdateDownloadProgress | null>(null);
  const [appUpdateError, setAppUpdateError] = useState<string | null>(null);
  // 标题栏”更新”按钮主动检测时的进行态，用于图标旋转反馈并避免重复点击。
  const [appUpdateChecking, setAppUpdateChecking] = useState(false);
  // 标题栏手动检测失败时的错误文案，传给弹窗展示。
  const [appUpdateCheckError, setAppUpdateCheckError] = useState<string | null>(null);
  // 字体包提示在启动检测完成后只出现一次；下载失败保留弹窗供重试，拒绝后立即保存系统字体。
  const [fontPackPromptOpen, setFontPackPromptOpen] = useState(false);
  const [fontPackDownloading, setFontPackDownloading] = useState(false);
  const [fontPackProgress, setFontPackProgress] = useState<DownloadProgress | null>(null);
  const [fontPackPromptError, setFontPackPromptError] = useState<string | null>(null);
  const [fontPackPromptSystemFonts, setFontPackPromptSystemFonts] = useState<string[]>([]);
  const fontPackPromptEvaluatedRef = useRef(false);

  const {
    activeConnectionId,
    activeSessionId,
    bootstrapped,
    bootstrap,
    checkForUpdates,
    closeSession,
    closeTunnel,
    deleteTunnel,
    applyTunnelStatusChange,
    refreshTunnelStatuses,
    commandBuffers,
    connections,
    currentRemotePath,
    deleteRemotePaths,
    copyRemotePaths,
    createRemoteEntry,
    downloadRemotePaths,
    downloadFontPack,
    duplicateSession: duplicateSessionById,
    duplicateTunnel,
    editTunnel,
    files,
    filesLoading,
    fontPackStatus,
    adoptSession,
    history,
    historyLoading,
    installUpdate,
    openConnectionForm,
    openRemoteFile,
    openTunnel,
    persistSettings,
    pollTerminalOutputs,
    refreshFiles,
    refreshRemoteHistory,
    reconnectSession: reconnectSessionById,
    renameRemotePath,
    reorderSessions,
    reorderPaneSessions,
    selectSession,
    sendCommand,
    sendTerminalData,
    sendTerminalProtocolReply,
    clearLocalTerminalAlert,
    sessions,
    localTerminalAlerts,
    localTerminalCommands,
    setCommandBuffer,
    setStatusMessage,
    settings,
    splitLayout,
    applySplitDrop,
    closeSplitPane,
    startAllTunnels,
    startTunnel,
    stopAllTunnels,
    tunnels,
    updateCheckResult,
    deleteFavoriteCommand,
    favoriteCommands,
    openFavoriteModal,
    reorderFavoriteCommands,
    reorderFavoriteCommandsToEnd,
    uploadLocalFiles,
    uploadLocalPaths,
    findUploadConflicts,
  } = useAppStore(
    useShallow((state) => ({
      activeConnectionId: state.activeConnectionId,
      activeSessionId: state.activeSessionId,
      bootstrapped: state.bootstrapped,
      bootstrap: state.bootstrap,
      checkForUpdates: state.checkForUpdates,
      closeSession: state.closeSession,
      closeTunnel: state.closeTunnel,
      deleteTunnel: state.deleteTunnel,
      applyTunnelStatusChange: state.applyTunnelStatusChange,
      refreshTunnelStatuses: state.refreshTunnelStatuses,
      commandBuffers: state.commandBuffers,
      connections: state.connections,
      currentRemotePath: state.currentRemotePath,
      deleteRemotePaths: state.deleteRemotePaths,
      copyRemotePaths: state.copyRemotePaths,
      createRemoteEntry: state.createRemoteEntry,
      downloadRemotePaths: state.downloadRemotePaths,
      downloadFontPack: state.downloadFontPack,
      duplicateSession: state.duplicateSession,
      duplicateTunnel: state.duplicateTunnel,
      editTunnel: state.editTunnel,
      files: state.files,
      filesLoading: state.filesLoading,
      fontPackStatus: state.fontPackStatus,
      history: state.history,
      historyLoading: state.historyLoading,
      adoptSession: state.adoptSession,
      installUpdate: state.installUpdate,
      openConnectionForm: state.openConnectionForm,
      openRemoteFile: state.openRemoteFile,
      openTunnel: state.openTunnel,
      persistSettings: state.persistSettings,
      pollTerminalOutputs: state.pollTerminalOutputs,
      refreshFiles: state.refreshFiles,
      refreshRemoteHistory: state.refreshRemoteHistory,
      reconnectSession: state.reconnectSession,
      renameRemotePath: state.renameRemotePath,
      reorderSessions: state.reorderSessions,
      reorderPaneSessions: state.reorderPaneSessions,
      selectSession: state.selectSession,
      sendCommand: state.sendCommand,
      sendTerminalData: state.sendTerminalData,
      sendTerminalProtocolReply: state.sendTerminalProtocolReply,
      clearLocalTerminalAlert: state.clearLocalTerminalAlert,
      sessions: state.sessions,
      localTerminalAlerts: state.localTerminalAlerts,
      // 预设命令用于本地终端标签展示自定义图标。
      localTerminalCommands: state.localTerminals.commands,
      setCommandBuffer: state.setCommandBuffer,
      setStatusMessage: state.setStatusMessage,
      settings: state.settings,
      splitLayout: state.splitLayout,
      applySplitDrop: state.applySplitDrop,
      closeSplitPane: state.closeSplitPane,
      startAllTunnels: state.startAllTunnels,
      startTunnel: state.startTunnel,
      stopAllTunnels: state.stopAllTunnels,
      tunnels: state.tunnels,
      updateCheckResult: state.updateCheckResult,
      deleteFavoriteCommand: state.deleteFavoriteCommand,
      favoriteCommands: state.favoriteCommands,
      openFavoriteModal: state.openFavoriteModal,
      reorderFavoriteCommands: state.reorderFavoriteCommands,
      reorderFavoriteCommandsToEnd: state.reorderFavoriteCommandsToEnd,
      uploadLocalFiles: state.uploadLocalFiles,
      uploadLocalPaths: state.uploadLocalPaths,
      findUploadConflicts: state.findUploadConflicts,
    })),
  );

  const t = useCallback((key: TranslationKey, replacements?: Record<string, string | number>) =>
    translate(settings.uiLanguage, key, replacements), [settings.uiLanguage]);
  const {
    cancel: cancelTransferProgress,
    dismiss: dismissTransferProgress,
    finishExternal: finishExternalTransferProgress,
    items: transferProgressItems,
    report: reportTransferProgress,
    run: runTransferProgress,
    runTracked: runTrackedTransferProgress,
    startExternal: startExternalTransferProgress,
  } = useTransferProgress(t('transferCompleted'), t('transferCancelling'), t('transferCancelled'));
  useEffect(() => {
    let unlistenProgress: (() => void) | undefined;
    let unlistenDragState: (() => void) | undefined;
    let mounted = true;
    // Tauri 全局事件流按任务 ID 路由到对应卡片；监听失败只降级反馈，不得影响后端传输。
    void backend.listenSftpTransferProgress((progress) => {
      if (!mounted) {
        return;
      }
      if (progress.phase === 'preparing') {
        reportTransferProgress(progress.transferId, 0, t('transferPreparing'), true);
        return;
      }
      const percent = progress.totalBytes > 0
        ? (progress.transferredBytes / progress.totalBytes) * 100
        : 0;
      reportTransferProgress(
        progress.transferId,
        percent,
        t('transferProgressBytes', {
          transferred: formatBytes(progress.transferredBytes),
          total: formatBytes(progress.totalBytes),
        }),
        false,
        formatSpeed(progress.bytesPerSecond),
      );
    }).then((dispose) => {
      if (mounted) {
        unlistenProgress = dispose;
      } else {
        dispose();
      }
    }).catch(() => {
      // Web 预览或窗口销毁期间无法订阅事件时，保留任务完成/失败反馈，不阻断实际传输。
    });
    void backend.listenSftpDragDownloadState((event) => {
      if (!mounted) {
        return;
      }
      if (event.status === 'started') {
        startExternalTransferProgress(
          event.transferId,
          event.title,
          () => backend.cancelSftpTransfer(event.transferId),
        );
        return;
      }
      finishExternalTransferProgress(event.transferId, event.status, event.message);
      if (event.status === 'error' && event.message) {
        setStatusMessage(t('statusFileOperationFailed', { reason: event.message }));
      } else if (event.status === 'cancelled') {
        setStatusMessage(t('transferCancelled'));
      }
    }).then((dispose) => {
      if (mounted) {
        unlistenDragState = dispose;
      } else {
        dispose();
      }
    }).catch(() => undefined);
    let unlistenWebdavAutoSync: (() => void) | undefined;
    // 监听后端定时同步完成/异常事件，更新底部状态栏提示而不弹窗打扰当前终端操作。
    void backend.listenWebdavAutoSyncStatus((event) => {
      if (!mounted) {
        return;
      }
      if (event.status === 'success') {
        const prunedCount = event.prunedCount ?? 0;
        setStatusMessage(
          prunedCount > 0
            ? t('statusWebdavAutoSyncPruned', { count: prunedCount })
            : t('statusWebdavAutoSyncSucceeded'),
        );
        return;
      }
      if (event.status === 'warning') {
        setStatusMessage(t('statusWebdavAutoSyncPruneWarning', { reason: event.message ?? '' }));
        return;
      }
      setStatusMessage(t('statusWebdavAutoSyncFailed', { reason: event.message ?? '' }));
    }).then((dispose) => {
      if (mounted) {
        unlistenWebdavAutoSync = dispose;
      } else {
        dispose();
      }
    }).catch(() => undefined);
    return () => {
      mounted = false;
      unlistenProgress?.();
      unlistenDragState?.();
      unlistenWebdavAutoSync?.();
    };
  }, [finishExternalTransferProgress, reportTransferProgress, setStatusMessage, startExternalTransferProgress, t]);

  // 首页工具栏“更新”按钮和设置页共用后端安装接口，但下载进度与弹窗状态各自独立。
  const openAppExternalLink = useCallback((url: string) => {
    if (!isTauriRuntime()) {
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    void backend.openExternalUrl(url).catch(() => {
      window.open(url, '_blank', 'noopener,noreferrer');
    });
  }, []);
  const handleAppInstallUpdate = useCallback(async () => {
    if (!updateCheckResult || appUpdatePhase) {
      return;
    }
    setAppUpdatePhase('downloading');
    setAppUpdateError(null);
    setAppUpdateProgress(null);
    try {
      // 安装成功时由 Windows 安装器重新打开应用，旧弹窗保持安装状态直到退出。
      await installUpdate(updateCheckResult, () => setAppUpdatePhase('installing'));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      setAppUpdateError(t('statusUpdateInstallFailed', { reason }));
      setAppUpdatePhase(null);
      setAppUpdateProgress(null);
    }
  }, [appUpdatePhase, installUpdate, t, updateCheckResult]);

  // 推荐动作由应用自身下载并即时注册；安装器不参与网络请求，失败时主界面仍可继续使用系统字体。
  const handleFontPackDownload = useCallback(async () => {
    if (fontPackDownloading) {
      return;
    }
    setFontPackDownloading(true);
    setFontPackPromptError(null);
    setFontPackProgress(null);
    try {
      await downloadFontPack();
      setFontPackPromptOpen(false);
      setStatusMessage(t('fontPackActionInstalled'));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      setFontPackPromptError(translateFontPackError(reason, settings.uiLanguage));
    } finally {
      setFontPackDownloading(false);
      setFontPackProgress(null);
    }
  }, [downloadFontPack, fontPackDownloading, setStatusMessage, settings.uiLanguage, t]);

  // 拒绝下载是一个持久选择：保存真实可用的系统字体，避免下次启动继续提示或设置页显示与渲染不一致。
  const handleUseSystemFonts = useCallback(async () => {
    try {
      const installedFonts = fontPackPromptSystemFonts.length
        ? fontPackPromptSystemFonts
        : (await backend.listSystemFonts()).map(({ family }) => family);
      const fallback = resolveSystemFontFallback(installedFonts);
      await persistSettings({
        ...settings,
        shellLatinFontFamily: fallback.latin,
        shellCjkFontFamily: fallback.cjk,
        shellFontFamily: `${fallback.latin}, ${fallback.cjk}`,
      });
      setFontPackPromptOpen(false);
      setStatusMessage(t('fontPackActionSystemFonts'));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      setFontPackPromptError(t('fontPackErrorGeneric', { reason }));
    }
  }, [fontPackPromptSystemFonts, persistSettings, setStatusMessage, settings, t]);

  // 标题栏更新按钮：用户主动点击时立即检测一次；无论结果如何都弹窗展示，否则由 store 写入”已是最新”状态提示。
  const handleTitlebarCheckUpdate = useCallback(async () => {
    if (appUpdateChecking) {
      return;
    }
    setAppUpdateChecking(true);
    setAppUpdateCheckError(null);
    try {
      await checkForUpdates();
      // 无论是否有新版本，都弹窗展示结果。
      setAppUpdateModalOpen(true);
    } catch (error) {
      // 网络异常或 GitHub 不可达时弹窗展示错误；与设置页一致，后端错误码按当前界面语言翻译。
      const reason = error instanceof Error ? error.message : String(error);
      setAppUpdateCheckError(translateUpdateCheckError(reason, settings.uiLanguage));
      setAppUpdateModalOpen(true);
    } finally {
      setAppUpdateChecking(false);
    }
  }, [appUpdateChecking, checkForUpdates, t, settings.uiLanguage]);

  // 标题栏主题按钮：在深浅色之间切换并立即持久化，无需打开设置页。
  const handleToggleTheme = useCallback(() => {
    const nextMode = settings.themeMode === 'dark' ? 'light' : 'dark';
    void persistSettings({ ...settings, themeMode: nextMode }).catch(() => undefined);
  }, [persistSettings, settings]);

  // 标签栏在拖拽过程中持续上报预览；回调必须稳定，否则会让标签栏的上报 effect 反复重跑。
  const handleSplitDragPreview = useCallback((preview: { active: boolean; target: SplitDropTarget | null }) => {
    setSplitDragActive(preview.active);
    setSplitDropTarget(preview.target);
  }, []);

  // 提示语跟随落点语义变化：新开分屏 / 移入某格 / 改变跨度，让用户松手前就知道结果。
  const splitDropHint = splitDropTarget?.kind === 'split'
    ? t('splitDropHintSplit')
    : splitDropTarget?.kind === 'move'
      ? t('splitDropHintMove')
      : splitDropTarget?.kind === 'reshape'
        ? t('splitDropHintReshape')
        : '';

  // 侧栏与下栏跟随当前聚焦的标签：点到哪一格，文件树、运行状态和命令都指向那台机器。
  const focusedSession = useMemo(
    () => sessions.find((item) => item.id === activeSessionId),
    [activeSessionId, sessions],
  );
  // 终端能力协商（XTVERSION）由 terminalOutputHub 全局判定并按原会话 ID 回包：分屏后终端区会挂载多个
  // 实例，若由实例各自回包，同一条查询会被重复响应写进同一条 PTY。这里只注入专用协议写入通道，不计入用户输入。
  useEffect(() => {
    setTerminalProtocolReplySender((sessionId, data) => {
      void sendTerminalProtocolReply(sessionId, data);
    });
    return () => setTerminalProtocolReplySender(undefined);
  }, [sendTerminalProtocolReply]);

  // 点击本地终端系统通知后，切回对应会话标签并立即把焦点交还给该标签的 xterm 输入区。
  useEffect(() => {
    const activateTargetSession = (sessionId?: string) => {
      if (!sessionId) {
        return;
      }
      const exists = useAppStore.getState().sessions.some((item) => item.id === sessionId);
      if (!exists) {
        return;
      }
      selectSession(sessionId);
      window.dispatchEvent(
        new CustomEvent('myterminal-focus-session', { detail: sessionId }),
      );
    };

    const handleWebActivation = (event: Event) => {
      activateTargetSession((event as CustomEvent<string>).detail);
    };
    window.addEventListener('myterminal-activate-session', handleWebActivation);

    let unlistenFn: (() => void) | undefined;
    let isMounted = true;
    void backend
      .listenLocalTerminalNotificationActivated((payload) => {
        activateTargetSession(payload?.sessionId);
      })
      .then((unlisten) => {
        if (isMounted) {
          unlistenFn = unlisten;
        } else {
          unlisten();
        }
      })
      .catch(() => undefined);

    return () => {
      isMounted = false;
      window.removeEventListener('myterminal-activate-session', handleWebActivation);
      unlistenFn?.();
    };
  }, [selectSession]);

  // 窗口回到前台时，清理当前已激活标签遗留的未读提醒标记与系统操作中心条目。
  useEffect(() => {
    const handleWindowFocus = () => {
      if (activeSessionId) {
        clearLocalTerminalAlert(activeSessionId);
      }
    };
    window.addEventListener('focus', handleWindowFocus);
    return () => window.removeEventListener('focus', handleWindowFocus);
  }, [activeSessionId, clearLocalTerminalAlert]);
  // 远端文件、运行状态和历史都必须绑定到已经打开的终端会话，避免仅选中连接时提前拉取远端数据。
  const hasActiveRemoteSession = isUsableRemoteSession(focusedSession);
  const activeRemoteConnectionId = hasActiveRemoteSession ? focusedSession?.connectionId : undefined;
  const activeRemoteConnection = useMemo(
    () => connections.find((item) => item.id === activeRemoteConnectionId),
    [activeRemoteConnectionId, connections],
  );
  // 底部「命令」页签只要求当前聚焦会话能接收输入：本地终端与 SSH 走同一条 PTY 写入通道，
  // 因此这里用「可接收命令输入的会话」而不是「可用远端会话」，否则本地终端下输入框与发送按钮会被整体禁用。
  const hasActiveTerminalSession = canAcceptCommandInput(focusedSession);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return undefined;
    }

    const clampExpandedSidebars = () => {
      // 窗口变化或双侧栏同时展开时，只压缩超出预算的侧栏宽度，保留用户已经调小的宽度选择。
      setSidebarWidth((current) => {
        if (sidebarCollapsed) {
          return current;
        }
        return clamp(current, sidePanelMinWidth, resolveSidePanelMaxWidth(!agentSidebarCollapsed, agentSidebarWidth));
      });
      setAgentSidebarWidth((current) => {
        if (agentSidebarCollapsed) {
          return current;
        }
        return clamp(
          current,
          sidePanelMinWidth,
          resolveSidePanelMaxWidth(!sidebarCollapsed, sidebarWidth, true),
        );
      });
      // 窗口缩小时重新钳制运行状态高度，确保文件管理区仍保留最小可操作高度。
      setRuntimePanelHeight((current) => clamp(current, sidebarRuntimeMinHeight, resolveRuntimePanelMaxHeight()));
    };

    clampExpandedSidebars();
    window.addEventListener('resize', clampExpandedSidebars);
    return () => window.removeEventListener('resize', clampExpandedSidebars);
  }, [agentSidebarCollapsed, agentSidebarWidth, sidebarCollapsed, sidebarWidth]);

  const openAgentRequestPanel = useCallback(async () => {
    // MCP 审批入口已经迁到右侧栏，新请求只展开右栏，不再改动底部命令/隧道/历史的当前 tab。
    setAgentSidebarCollapsed(false);
    // 有待审批请求时必须切到审批页签，否则用户停在对话页会完全看不到卡片。
    setAgentSidebarTab('requests');

    if (!isTauriRuntime()) {
      return;
    }

    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const currentWindow = getCurrentWindow();
      await currentWindow.show();
      await currentWindow.unminimize();
      // 外部 MCP 人工审批必须把主窗口带到前台；后端也会做一次原生聚焦，覆盖 WebView 尚未订阅事件的时段。
      await currentWindow.setFocus();
    } catch {
      // Web 预览或系统拒绝聚焦时不影响审批列表本身展示。
    }
  }, []);

  const showAgentRequestNotification = useCallback(async (request: AgentBridgeRequest) => {
    if (typeof window === 'undefined') {
      return;
    }

    const machine = getAgentRequestMachineLabel(request, connections);
    const summary = getAgentRequestSummary(request);
    const body = t('agentRequestNotificationBody', { machine, summary });

    try {
      if (isTauriRuntime()) {
        const { isPermissionGranted, requestPermission } = await import('@tauri-apps/plugin-notification');
        let permissionGranted = await isPermissionGranted();
        if (!permissionGranted) {
          permissionGranted = (await requestPermission()) === 'granted';
        }
        if (!permissionGranted) {
          return;
        }

        try {
          await backend.showAgentBridgeNotification({
            requestId: request.id,
            title: t('agentRequestNotificationTitle'),
            body,
            approveLabel: t('approveAgentRequest'),
            rejectLabel: t('rejectAgentRequest'),
          });
          return;
        } catch {
          // 带动作 toast 不可用时退回普通系统通知；右侧栏已经自动展开，审批入口不会丢失。
        }

        if ('Notification' in window) {
          new window.Notification(t('agentRequestNotificationTitle'), {
            body,
          });
        }
        return;
      }

      if (!('Notification' in window)) {
        return;
      }
      let permissionGranted = window.Notification.permission === 'granted';
      if (!permissionGranted && window.Notification.permission !== 'denied') {
        permissionGranted = (await window.Notification.requestPermission()) === 'granted';
      }
      if (!permissionGranted) {
        return;
      }

      const notification = new window.Notification(t('agentRequestNotificationTitle'), {
        body,
        data: { source: 'agent-bridge', requestId: request.id },
        tag: `${agentBridgeNotificationTagPrefix}-${request.id}`,
      });
      notification.onclick = () => {
        notification.close();
        void openAgentRequestPanel();
      };
    } catch {
      // 通知权限、系统策略或 WebView 实现差异都不能阻塞 GUI 审批入口自动展开。
    }
  }, [connections, openAgentRequestPanel, t]);

  const refreshAgentBridgeRequests = useCallback(async () => {
    try {
      const requests = await backend.listAgentBridgeRequests();
      const previousRequestStatuses = agentRequestStatusRef.current;
      const pendingNewRequests = requests.filter((request) =>
        request.status === 'pending' && !agentKnownRequestIdsRef.current.has(request.id),
      );
      agentKnownRequestIdsRef.current = new Set(requests.map((request) => request.id));
      setAgentBridgeRequests(requests);
      setAgentCommandEdits((current) => {
        const activeIds = new Set(requests.map((request) => request.id));
        const next: Record<string, string> = {};
        Object.entries(current).forEach(([requestId, value]) => {
          if (activeIds.has(requestId)) {
            next[requestId] = value;
          }
        });
        requests.forEach((request) => {
          if (request.kind === 'run_command' && request.command && next[request.id] === undefined) {
            next[request.id] = request.command;
          }
        });
        return next;
      });
      setAgentExpandedRequestIds((current) => {
        const activeIds = new Set(requests.map((request) => request.id));
        const next: Record<string, boolean> = {};
        Object.entries(current).forEach(([requestId, value]) => {
          if (activeIds.has(requestId)) {
            next[requestId] = value;
          }
        });
        requests.forEach((request) => {
          if (previousRequestStatuses[request.id] === 'pending' && request.status !== 'pending') {
            next[request.id] = false;
          }
        });
        return next;
      });
      agentRequestStatusRef.current = Object.fromEntries(requests.map((request) => [request.id, request.status]));
      // 内置 AI 对话的审批直接挂在原工具调用下方；侧栏被收起时重新展开到对话页，确保审批入口可见。
      const pendingChatRequests = pendingNewRequests.filter((request) => Boolean(request.conversationId));
      if (pendingChatRequests.length) {
        setAgentSidebarCollapsed(false);
        setAgentSidebarTab('chat');
      }
      // 只有外部 MCP 请求才进入独立审批页。
      const pendingExternalRequests = pendingNewRequests.filter((request) => !request.conversationId);
      if (pendingExternalRequests.length) {
        void openAgentRequestPanel();
        void showAgentRequestNotification(pendingExternalRequests[0]);
      }
    } catch {
      setAgentBridgeRequests([]);
      agentRequestStatusRef.current = {};
    }
  }, [openAgentRequestPanel, showAgentRequestNotification]);

  useEffect(() => {
    if (!isTauriRuntime()) {
      return undefined;
    }

    let unlistenFn: (() => void) | undefined;
    let isMounted = true;
    void import('@tauri-apps/api/event').then(({ listen }) =>
      listen<{ requestId?: string; actionId?: string }>('agent-bridge-notification-action', (event) => {
        const actionId = event.payload.actionId;
        const requestId = event.payload.requestId;
        if (!requestId) {
          void openAgentRequestPanel();
          return;
        }

        if (actionId === agentBridgeNotificationApproveActionId) {
          void backend.approveAgentBridgeRequest(requestId).then(() => {
            void refreshAgentBridgeRequests();
          }).catch((error) => {
            setStatusMessage(error instanceof Error ? error.message : String(error));
          });
          return;
        }

        if (actionId === agentBridgeNotificationRejectActionId) {
          void backend.rejectAgentBridgeRequest(requestId, 'rejected from notification').then(() => {
            void refreshAgentBridgeRequests();
          }).catch((error) => {
            setStatusMessage(error instanceof Error ? error.message : String(error));
          });
          return;
        }

        void openAgentRequestPanel();
      }),
    ).then((unlisten) => {
      if (isMounted) {
        unlistenFn = unlisten;
      } else {
        unlisten();
      }
    }).catch(() => {
      // 自定义通知动作事件不可用时，右侧栏自动展开和普通按钮审批仍可使用。
    });

    return () => {
      isMounted = false;
      unlistenFn?.();
    };
  }, [openAgentRequestPanel, refreshAgentBridgeRequests, setStatusMessage]);

  useEffect(() => {
    if (!bootstrapped) {
      void bootstrap();
    }
  }, [bootstrap, bootstrapped]);

  useEffect(() => {
    if (
      fontPackPromptEvaluatedRef.current
      || !bootstrapped
      || !fontPackStatus
      || fontPackStatus.state === 'ready'
      || !isTauriRuntime()
    ) {
      return;
    }
    fontPackPromptEvaluatedRef.current = true;
    // 系统已安装同名字体或用户使用自定义字体时无需下载；枚举失败则按“字体缺失”保守提示一次。
    void backend.listSystemFonts()
      .catch(() => [])
      .then((fontCatalog) => {
        const installedFonts = fontCatalog.map(({ family }) => family);
        setFontPackPromptSystemFonts(installedFonts);
        if (shouldPromptForFontPack(settings, installedFonts)) {
          setFontPackPromptOpen(true);
        }
      });
  }, [bootstrapped, fontPackStatus, settings]);

  useEffect(() => {
    if (!agentSidebarCollapsed) {
      setAgentSidebarMounted(true);
    }
  }, [agentSidebarCollapsed]);

  // 设置读取完成后立即检测一次更新，之后每 10 分钟复检一次；网络失败时静默忽略，不打扰用户。
  // 必须等 bootstrapped：检测结果会回写更新渠道，过早执行会基于默认设置保存而覆盖用户配置。
  useEffect(() => {
    if (!isTauriRuntime() || !bootstrapped) {
      return undefined;
    }
    const runSilentCheck = () => {
      void checkForUpdates().catch(() => {
        // 网络异常或 GitHub 不可达时不报错，仅在后台静默失败。
      });
    };
    runSilentCheck();
    const timer = window.setInterval(runSilentCheck, 10 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [bootstrapped, checkForUpdates]);

  // 下载进度事件由后端统一发出，首页和设置页弹窗共用同一个事件名，分别更新各自进度状态。
  useEffect(() => {
    if (!isTauriRuntime()) {
      return undefined;
    }
    let unlistenFn: (() => void) | undefined;
    let isMounted = true;
    void import('@tauri-apps/api/event').then(({ listen }) =>
      listen('myterminal-update-download-progress', (event) => {
        const payload = event.payload as UpdateDownloadProgress;
        setAppUpdateProgress(payload);
      }),
    ).then((unlisten) => {
      if (isMounted) {
        unlistenFn = unlisten;
      } else {
        unlisten();
      }
    }).catch(() => undefined);
    return () => {
      isMounted = false;
      unlistenFn?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) {
      return undefined;
    }
    let unlistenFn: (() => void) | undefined;
    let isMounted = true;
    void import('@tauri-apps/api/event').then(({ listen }) =>
      listen<DownloadProgress>('myterminal-font-pack-download-progress', (event) => {
        setFontPackProgress(event.payload);
      }),
    ).then((unlisten) => {
      if (isMounted) {
        unlistenFn = unlisten;
      } else {
        unlisten();
      }
    }).catch(() => {
      // 监听失败只影响进度展示，不影响后端下载、哈希校验与最终启用。
    });
    return () => {
      isMounted = false;
      unlistenFn?.();
    };
  }, []);

  // 主题切换时同步 Tauri 窗口主题和 document 颜色方案，确保标题栏、表单控件立即跟随。
  useEffect(() => {
    const isDark = settings.themeMode === 'dark';
    document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
    document.body.classList.toggle('theme-dark', isDark);
    if (isTauriRuntime()) {
      void import('@tauri-apps/api/window').then(({ getCurrentWindow }) => {
        const currentWindow = getCurrentWindow();
        void currentWindow.setTheme(isDark ? 'dark' : 'light');
      }).catch(() => undefined);
    }
  }, [settings.themeMode]);

  useEffect(() => {
    const disableContextMenu = (event: MouseEvent) => event.preventDefault();
    window.addEventListener('contextmenu', disableContextMenu);
    return () => window.removeEventListener('contextmenu', disableContextMenu);
  }, []);

  useEffect(() => {
    // 原生层会统一关闭 WebView 浏览器加速键；这里专门兜底旧版 WebView2 的刷新键，避免任意面板或弹窗触发整页重载。
    const suppressWebviewReloadFallback = (event: KeyboardEvent) => {
      const isReloadShortcut = event.key === 'F5'
        || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r');
      if (!isReloadShortcut) {
        return;
      }

      // Monaco 需要把 Ctrl+R 映射为替换，xterm 也需要接收终端功能键；两者会自行消费按键并阻止浏览器默认行为。
      const target = event.target;
      if (target instanceof Element && target.closest('.monaco-editor, .xterm')) {
        return;
      }

      // 编辑器查找浮窗要自行把 Ctrl+R 处理为聚焦替换框：这里只阻止刷新，不截断事件传播。
      if (target instanceof Element && target.closest('.editor-find-replace-card')) {
        event.preventDefault();
        return;
      }

      event.preventDefault();
      event.stopImmediatePropagation();
    };

    window.addEventListener('keydown', suppressWebviewReloadFallback, true);
    return () => window.removeEventListener('keydown', suppressWebviewReloadFallback, true);
  }, []);

  useEffect(() => {
    const closeContextMenu = () => {
      setFileContextMenu(null);
      setSessionContextMenu(null);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setFileContextMenu(null);
        setSessionContextMenu(null);
      }
    };

    window.addEventListener('click', closeContextMenu);
    window.addEventListener('keydown', onEscape);
    return () => {
      window.removeEventListener('click', closeContextMenu);
      window.removeEventListener('keydown', onEscape);
    };
  }, []);

  useEffect(() => {
    if (!sessions.length) {
      return;
    }

    // 后端 shell 线程在读到数据后通过 Tauri 事件推送通知；事件携带 sessionId，前端只拉取对应会话输出。
    let outputPollInFlight = false;
    // dirty 标记：poll 进行中收到的事件不会丢失；多个会话同时变脏时降级为全量拉取。
    let outputDirty = false;
    let dirtyAllSessions = false;
    let dirtySessionId: string | undefined;
    const markDirtySession = (sessionId?: string) => {
      if (!sessionId || dirtyAllSessions) {
        dirtyAllSessions = true;
        dirtySessionId = undefined;
        return;
      }
      if (dirtySessionId && dirtySessionId !== sessionId) {
        dirtyAllSessions = true;
        dirtySessionId = undefined;
        return;
      }
      dirtySessionId = sessionId;
    };
    const pollOutputs = (sessionId?: string) => {
      if (outputPollInFlight) {
        outputDirty = true;
        markDirtySession(sessionId);
        return;
      }

      outputPollInFlight = true;
      outputDirty = false;
      dirtyAllSessions = false;
      dirtySessionId = undefined;
      void pollTerminalOutputs(sessionId).finally(() => {
        outputPollInFlight = false;
        // poll 期间有新事件到达，立即再拉一次
        if (outputDirty) {
          pollOutputs(dirtyAllSessions ? undefined : dirtySessionId);
        }
      });
    };

    pollOutputs();

    let unlistenFn: (() => void) | undefined;
    let isMounted = true;
    let fallbackTimer: number | undefined;
    // 仅在无法订阅后端事件时（非 Tauri 的 Web 开发模式或订阅失败）才启用定时轮询。
    const startFallbackPolling = () => {
      if (isMounted && fallbackTimer === undefined) {
        fallbackTimer = window.setInterval(() => pollOutputs(), 2000);
      }
    };
    // 窗口重新可见或获得焦点时补拉一次全量输出，作为事件驱动的兜底；空闲时不再周期性唤醒 IPC。
    const catchUpOutputs = () => {
      if (document.visibilityState === 'visible') {
        pollOutputs();
      }
    };

    if (isTauriRuntime()) {
      // Tauri 事件驱动：后端每次入队输出/状态/尺寸/cwd 后都会 emit "terminal-output-ready"，payload 为 sessionId。
      void import('@tauri-apps/api/event').then(({ listen }) =>
        listen<string>('terminal-output-ready', (event) => {
          pollOutputs(typeof event.payload === 'string' ? event.payload : undefined);
        }),
      ).then((unlisten) => {
        if (isMounted) {
          unlistenFn = unlisten;
          // 首次拉取与订阅生效之间存在异步空窗，订阅完成后补拉一次，避免这段时间入队的输出等到下次事件才显示。
          pollOutputs();
        } else {
          unlisten();
        }
      }).catch(() => {
        startFallbackPolling();
      });
      document.addEventListener('visibilitychange', catchUpOutputs);
      window.addEventListener('focus', catchUpOutputs);
    } else {
      startFallbackPolling();
    }

    return () => {
      isMounted = false;
      if (fallbackTimer !== undefined) {
        window.clearInterval(fallbackTimer);
      }
      document.removeEventListener('visibilitychange', catchUpOutputs);
      window.removeEventListener('focus', catchUpOutputs);
      unlistenFn?.();
    };
  }, [pollTerminalOutputs, sessions.length]);

  // 启动时加载 AI 端点列表（含明文密钥），供侧边栏对话与设置页共用。
  const refreshAgentProviders = useCallback(async () => {
    try {
      setAgentProviders(await backend.listAgentProviders());
    } catch {
      // 端点未配置或读取失败不影响其它功能，对话面板会提示去设置里添加。
    }
  }, []);

  useEffect(() => {
    void refreshAgentProviders();
  }, [refreshAgentProviders]);

  // AI 可见执行会在没有可用标签时自行开一个终端；前端未发起过 openSession，必须靠事件登记进标签栏。
  // 依赖数组刻意为空：首个由后端创建的会话到达时 sessions 还是空的，不能因依赖变化错过订阅。
  useEffect(() => {
    let unlistenFn: (() => void) | undefined;
    let isMounted = true;
    void import('@tauri-apps/api/event').then(({ listen }) =>
      listen<TerminalSession>('terminal-session-opened', (event) => {
        if (event.payload && typeof event.payload === 'object') {
          adoptSession(event.payload);
        }
      }),
    ).then((unlisten) => {
      if (isMounted) {
        unlistenFn = unlisten;
      } else {
        unlisten();
      }
    }).catch(() => {
      // 非 Tauri 环境没有该事件；可见执行本身也不可用，忽略即可。
    });

    return () => {
      isMounted = false;
      unlistenFn?.();
    };
  }, [adoptSession]);

  // 订阅状态变化，窗口恢复和订阅就绪时补读快照，覆盖后台暂停期间遗漏的事件。
  useEffect(() => {
    if (!isTauriRuntime()) {
      return;
    }
    let unlistenFn: (() => void) | undefined;
    let isMounted = true;
    const catchUpTunnels = () => {
      if (document.visibilityState === 'visible') {
        void refreshTunnelStatuses();
      }
    };
    window.addEventListener('focus', catchUpTunnels);
    document.addEventListener('visibilitychange', catchUpTunnels);
    void import('@tauri-apps/api/event').then(({ listen }) =>
      listen<TunnelRecord & { automaticStart?: boolean }>('tunnel-status-changed', (event) => {
        if (event.payload && typeof event.payload === 'object') {
          applyTunnelStatusChange(event.payload);
        }
      }),
    ).then((unlisten) => {
      if (isMounted) {
        unlistenFn = unlisten;
        catchUpTunnels();
      } else {
        unlisten();
      }
    }).catch(() => {
      // 非 Tauri 环境（Web 开发模式）下无事件通道，静默忽略。
    });

    return () => {
      isMounted = false;
      window.removeEventListener('focus', catchUpTunnels);
      document.removeEventListener('visibilitychange', catchUpTunnels);
      unlistenFn?.();
    };
  }, [applyTunnelStatusChange, refreshTunnelStatuses]);


  useEffect(() => {
    if (!isTauriRuntime()) {
      void refreshAgentBridgeRequests();
      const timer = window.setInterval(() => {
        void refreshAgentBridgeRequests();
      }, 1000);
      return () => window.clearInterval(timer);
    }

    let unlistenFn: (() => void) | undefined;
    let isMounted = true;
    void import('@tauri-apps/api/event').then(({ listen }) =>
      listen('agent-bridge-requests-changed', () => {
        void refreshAgentBridgeRequests();
      }),
    ).then((unlisten) => {
      if (isMounted) {
        unlistenFn = unlisten;
        // 必须先完成订阅再读取队列：这样请求无论发生在订阅前还是订阅后，都至少会被初次读取或事件捕获一次。
        void refreshAgentBridgeRequests();
      } else {
        unlisten();
      }
    }).catch(() => {
      // 事件监听失败时仍做一次直接读取；窗口重新获得焦点或用户进入审批页会继续主动对账。
      if (isMounted) {
        void refreshAgentBridgeRequests();
      }
    });

    const refreshVisibleRequests = () => {
      if (document.visibilityState === 'visible') {
        void refreshAgentBridgeRequests();
      }
    };
    window.addEventListener('focus', refreshVisibleRequests);
    document.addEventListener('visibilitychange', refreshVisibleRequests);

    return () => {
      isMounted = false;
      unlistenFn?.();
      window.removeEventListener('focus', refreshVisibleRequests);
      document.removeEventListener('visibilitychange', refreshVisibleRequests);
    };
  }, [refreshAgentBridgeRequests]);

  const handleAgentSidebarTabChange = useCallback((tab: 'chat' | 'requests') => {
    setAgentSidebarTab(tab);
    if (tab === 'requests') {
      // 手工进入审批页时直接与后端队列对账，修复事件丢失或页面挂起恢复后一直显示空列表的问题。
      void refreshAgentBridgeRequests();
    }
  }, [refreshAgentBridgeRequests]);

  // 命令输入框按会话分别暂存，切换标签时各自的半句命令都还在。
  const activeCommand = activeSessionId ? commandBuffers[activeSessionId] ?? '' : '';
  // 隧道配置与页签选择属于连接，握手、掉线和重连期间也要保留。
  const activeBottomTab = activeConnectionId ? bottomTabByConnection[activeConnectionId] ?? globalBottomTab : globalBottomTab;
  const sessionContextSession = useMemo(
    () => sessions.find((session) => session.id === sessionContextMenu?.sessionId),
    [sessionContextMenu?.sessionId, sessions],
  );
  const closeSessionBatch = useCallback((sessionIds: string[]) => {
    setSessionContextMenu(null);
    // 批量关闭标签按顺序执行，避免 activeSessionId 在多个异步关闭之间来回跳。
    void (async () => {
      for (const sessionId of sessionIds) {
        await closeSession(sessionId);
      }
    })().catch((error) => {
      setStatusMessage(error instanceof Error ? error.message : String(error));
    });
  }, [closeSession, setStatusMessage]);
  const reconnectSession = useCallback((session?: TerminalSession) => {
    if (!session) {
      return;
    }

    setSessionContextMenu(null);
    // 重连交给 store 在原标签位置替换会话，避免关闭后新标签被追加到最右侧。
    void reconnectSessionById(session.id).catch((error) => {
      setStatusMessage(error instanceof Error ? error.message : String(error));
    });
  }, [reconnectSessionById, setStatusMessage]);
  const duplicateSession = useCallback((session?: TerminalSession) => {
    if (!session) {
      return;
    }

    setSessionContextMenu(null);
    // 复制标签在源标签右侧新开一条同类会话；SSH 走登录默认目录，本地终端沿用原目录与启动命令。
    void duplicateSessionById(session.id).catch((error) => {
      setStatusMessage(error instanceof Error ? error.message : String(error));
    });
  }, [duplicateSessionById, setStatusMessage]);
  const approveAgentBridgeRequest = useCallback((request: AgentBridgeRequest) => {
    const editedCommand = request.kind === 'run_command' ? agentCommandEdits[request.id] : undefined;
    void backend.approveAgentBridgeRequest(request.id, editedCommand).then(() => {
      void refreshAgentBridgeRequests();
    }).catch((error) => {
      setStatusMessage(error instanceof Error ? error.message : String(error));
    });
  }, [agentCommandEdits, refreshAgentBridgeRequests, setStatusMessage]);
  const toggleAgentRequestExpanded = useCallback((request: AgentBridgeRequest) => {
    setAgentExpandedRequestIds((current) => {
      const defaultExpanded = request.status === 'pending';
      return { ...current, [request.id]: !(current[request.id] ?? defaultExpanded) };
    });
  }, []);
  const rejectAgentBridgeRequest = useCallback((request: AgentBridgeRequest) => {
    void backend.rejectAgentBridgeRequest(request.id, 'rejected by user').then(() => {
      void refreshAgentBridgeRequests();
    }).catch((error) => {
      setStatusMessage(error instanceof Error ? error.message : String(error));
    });
  }, [refreshAgentBridgeRequests, setStatusMessage]);
  const clearAgentBridgeRequests = useCallback(() => {
    void backend.clearAgentBridgeRequests().then(() => {
      void refreshAgentBridgeRequests();
    }).catch((error) => {
      setStatusMessage(error instanceof Error ? error.message : String(error));
    });
  }, [refreshAgentBridgeRequests, setStatusMessage]);
  const copySessionConnection = useCallback((session?: TerminalSession) => {
    if (!session) {
      return;
    }

    if (session.kind === 'local') {
      const text = `${session.title} ${session.cwd ?? ''}`.trim();
      setSessionContextMenu(null);
      void writeClipboardText(text).catch(() => undefined);
      setStatusMessage(t('statusLocalTerminalInfoCopied'));
      return;
    }

    const connection = connections.find((item) => item.id === session.connectionId);
    const text = connection
      ? `${connection.name} ${connection.username}@${connection.host}:${connection.port}`
      : session.title;
    setSessionContextMenu(null);
    // 复制连接信息只包含定位字段，不复制密码、私钥等敏感内容。
    void writeClipboardText(text).catch(() => undefined);
    setStatusMessage(t('statusConnectionInfoCopied'));
  }, [connections, setStatusMessage, t]);
  const connectionTunnels = useMemo(
    () => (activeConnectionId ? tunnels.filter((item) => item.connectionId === activeConnectionId) : []),
    [activeConnectionId, tunnels],
  );
  // 历史命令只属于已打开的远端会话；未连接时保持空列表，避免缓存历史被误认为当前会话内容。
  const connectionHistory = useMemo(
    () => activeRemoteConnectionId
      ? history.filter((item) => item.connectionId === activeRemoteConnectionId)
      : [],
    [activeRemoteConnectionId, history],
  );
  const shellClassName = [
    'app-shell',
    `theme-${settings.themeMode}`,
    settings.compactSidebar ? 'compact-sidebar' : '',
    sidebarCollapsed ? 'sidebar-collapsed' : '',
    agentSidebarCollapsed ? 'agent-sidebar-collapsed' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const explorerGridTemplate = useMemo(() => explorerColumnWidths.map((width) => `${width}px`).join(' '), [explorerColumnWidths]);
  const explorerGridMinWidth = useMemo(
    () => explorerColumnWidths.reduce((total, width) => total + width, 0) + 46,
    [explorerColumnWidths],
  );
  const explorerGridStyle = useMemo<CSSProperties>(
    () => ({ gridTemplateColumns: explorerGridTemplate, minWidth: explorerGridMinWidth }),
    [explorerGridMinWidth, explorerGridTemplate],
  );
  const selectedFilePathSet = useMemo(() => new Set(selectedFilePaths), [selectedFilePaths]);
  const sortedFiles = useMemo(
    () => sortExplorerFiles(files, explorerModifiedSort),
    [explorerModifiedSort, files],
  );
  const toggleExplorerModifiedSort = useCallback(() => {
    setExplorerModifiedSort((current) => nextExplorerModifiedSort(current));
  }, []);
  const explorerVirtualRange = useMemo(() => {
    const total = sortedFiles.length;
    if (!total) {
      return { start: 0, end: 0, entries: [] as Array<{ file: RemoteFileEntry; index: number }> };
    }

    const viewportHeight = explorerViewport.height || 360;
    const visibleCount = Math.ceil(viewportHeight / explorerRowHeight) + explorerOverscanRows * 2;
    const start = Math.max(0, Math.floor(explorerViewport.scrollTop / explorerRowHeight) - explorerOverscanRows);
    const end = Math.min(total, start + visibleCount);
    return {
      start,
      end,
      entries: sortedFiles.slice(start, end).map((file, offset) => ({ file, index: start + offset })),
    };
  }, [explorerViewport.height, explorerViewport.scrollTop, sortedFiles]);
  const updateExplorerViewport = useCallback(() => {
    const list = explorerListRef.current;
    if (!list) {
      return;
    }

    const nextViewport = { height: list.clientHeight, scrollTop: list.scrollTop };
    setExplorerViewport((current) => (
      current.height === nextViewport.height && current.scrollTop === nextViewport.scrollTop
        ? current
        : nextViewport
    ));
  }, []);
  const handleExplorerScroll = useCallback(() => {
    if (explorerScrollRafRef.current !== null) {
      return;
    }

    // 滚动事件可能一帧内触发多次，合并到下一帧再刷新可视行，避免 React 跟着滚轮高频重绘。
    explorerScrollRafRef.current = window.requestAnimationFrame(() => {
      explorerScrollRafRef.current = null;
      updateExplorerViewport();
    });
  }, [updateExplorerViewport]);
  useEffect(() => {
    updateExplorerViewport();
    const list = explorerListRef.current;
    if (!list || typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateExplorerViewport);
      return () => window.removeEventListener('resize', updateExplorerViewport);
    }

    const observer = new ResizeObserver(updateExplorerViewport);
    observer.observe(list);
    return () => observer.disconnect();
  }, [files.length, sidebarWidth, runtimePanelHeight, runtimeCollapsed, updateExplorerViewport]);
  useEffect(() => () => {
    if (explorerScrollRafRef.current !== null) {
      window.cancelAnimationFrame(explorerScrollRafRef.current);
    }
  }, []);
  const beginExplorerColumnResize = useCallback((event: ReactPointerEvent<HTMLButtonElement>, columnIndex: number) => {
    const startWidth = explorerColumnWidths[columnIndex] ?? explorerDefaultColumnWidths[columnIndex] ?? 100;
    const limits = explorerColumnLimits[columnIndex] ?? { min: 60, max: 240 };

    // 文件列宽只影响当前界面状态，不写入配置，避免一次临时拉宽引发设置文件迁移。
    beginResize(event, (moveEvent, startX) => {
      const nextWidth = clamp(startWidth + moveEvent.clientX - startX, limits.min, limits.max);
      setExplorerColumnWidths((current) => current.map((width, index) => (index === columnIndex ? nextWidth : width)));
    });
  }, [explorerColumnWidths]);

  useEffect(() => {
    if (!activeRemoteConnectionId) {
      return;
    }

    // 只在切换连接或聚焦会话时恢复文件路径；终端内 cd 的目录变化由 cwd 元数据单独刷新，避免旧记忆路径覆盖真实 PWD。
    const rememberedPath = pathByConnectionRef.current[activeRemoteConnectionId];
    void refreshFiles(rememberedPath ?? focusedSession?.cwd ?? '~');
  }, [activeRemoteConnectionId, activeSessionId, focusedSession?.status, refreshFiles]);

  useEffect(() => {
    if (!activeRemoteConnectionId) {
      return;
    }

    pathByConnectionRef.current[activeRemoteConnectionId] = currentRemotePath;
  }, [activeRemoteConnectionId, currentRemotePath]);

  useEffect(() => {
    if (!activeRemoteConnectionId || activeBottomTab !== 'history') {
      return;
    }

    void refreshRemoteHistory(activeRemoteConnectionId);
  }, [activeBottomTab, activeRemoteConnectionId, refreshRemoteHistory]);

  useEffect(() => {
    // 没有打开远端会话时地址栏保持空白，避免刚启动软件就像已经浏览某个远端目录。
    setPathInput(hasActiveRemoteSession ? currentRemotePath || '~' : '');
  }, [currentRemotePath, hasActiveRemoteSession]);

  const selectExplorerFile = useCallback((file: RemoteFileEntry, event?: ReactMouseEvent<HTMLElement>) => {
    if (suppressNextExplorerClickRef.current) {
      suppressNextExplorerClickRef.current = false;
      return;
    }
    const filePath = file.path;
    if (event?.ctrlKey || event?.metaKey) {
      const nextPaths = selectedFilePathSet.has(filePath)
        ? selectedFilePaths.filter((path) => path !== filePath)
        : [...selectedFilePaths, filePath];
      setSelectedFilePath(nextPaths.at(-1) ?? '');
      setSelectedFilePaths(nextPaths);
      return;
    }

    if (event?.shiftKey && selectedFilePath) {
      const anchorIndex = sortedFiles.findIndex((item) => item.path === selectedFilePath);
      const targetIndex = sortedFiles.findIndex((item) => item.path === filePath);
      if (anchorIndex >= 0 && targetIndex >= 0) {
        const [startIndex, endIndex] = anchorIndex < targetIndex ? [anchorIndex, targetIndex] : [targetIndex, anchorIndex];
        // Shift 范围选择遵循当前排序后的列表顺序，方便批量处理连续文件，同时保留最后点击项作为键盘锚点。
        setSelectedFilePath(filePath);
        setSelectedFilePaths(sortedFiles.slice(startIndex, endIndex + 1).map((item) => item.path));
        return;
      }
    }

    setSelectedFilePath(filePath);
    setSelectedFilePaths([filePath]);
  }, [selectedFilePath, selectedFilePathSet, selectedFilePaths, sortedFiles]);
  // 上传前检查远端同名项目并询问是否覆盖；返回 null 表示用户取消或检查失败，否则返回是否需要覆盖。
  const confirmUploadOverwrite = useCallback(async (names: string[]): Promise<boolean | null> => {
    let conflicts: string[];
    try {
      conflicts = await findUploadConflicts(names);
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : String(error));
      return null;
    }
    if (!conflicts.length) {
      return false;
    }

    // 冲突项过多时只列出前若干个，避免确认框超出屏幕。
    const maxListed = 10;
    const listedNames = conflicts.slice(0, maxListed).join('\n')
      + (conflicts.length > maxListed ? '\n…' : '');
    const confirmText = conflicts.length === 1
      ? t('uploadOverwriteConfirm', { name: conflicts[0] })
      : t('uploadOverwriteMultipleConfirm', { count: conflicts.length, names: listedNames });
    if (!window.confirm(confirmText)) {
      setStatusMessage(t('uploadCancelled'));
      return null;
    }
    return true;
  }, [findUploadConflicts, setStatusMessage, t]);
  const uploadFilesWithProgress = useCallback((uploadFiles: File[]) => {
    const filesToUpload = uploadFiles.filter((file) => file.name);
    if (!filesToUpload.length) {
      return;
    }

    const title = filesToUpload.length === 1
      ? `${t('upload')} ${filesToUpload[0].name}`
      : `${t('upload')} ${filesToUpload.length}`;
    void (async () => {
      // 浏览器上传会直接截断写入，必须先确认是否覆盖同名文件。
      if (await confirmUploadOverwrite(filesToUpload.map(uploadTopLevelName)) === null) {
        return;
      }
      await runTransferProgress(title, async (setPercent) => {
        setPercent(24);
        await uploadLocalFiles(filesToUpload);
        setPercent(92);
      }, t('transferUploaded'));
    })();
  }, [confirmUploadOverwrite, runTransferProgress, t, uploadLocalFiles]);
  const uploadFolderWithProgress = useCallback((folderFiles: File[]) => {
    const uploadFiles = folderFiles.filter((file) => file.name);
    if (!uploadFiles.length) {
      return;
    }

    // 浏览器目录选择会把根目录名放在 webkitRelativePath 第一段；没有该字段时用数量兜底，避免进度标题为空。
    const firstRelativePath = (uploadFiles[0] as File & { webkitRelativePath?: string }).webkitRelativePath ?? '';
    const folderName = firstRelativePath.split('/').filter(Boolean)[0] ?? `${uploadFiles.length} ${t('fileLabel')}`;
    void (async () => {
      if (await confirmUploadOverwrite(uploadFiles.map(uploadTopLevelName)) === null) {
        return;
      }
      await runTransferProgress(`${t('uploadFolder')} ${folderName}`, async (setPercent) => {
        setPercent(18);
        await uploadLocalFiles(uploadFiles);
        setPercent(92);
      }, t('transferUploaded'));
    })();
  }, [confirmUploadOverwrite, runTransferProgress, t, uploadLocalFiles]);
  const uploadLocalPathsWithProgress = useCallback((localPaths: string[]) => {
    const uploadPaths = Array.from(new Set(localPaths.map((path) => path.trim()).filter(Boolean)));
    if (!uploadPaths.length) {
      return;
    }

    const title = uploadPaths.length === 1
      ? `${t('upload')} ${localPathName(uploadPaths[0])}`
      : `${t('upload')} ${uploadPaths.length}`;
    void (async () => {
      // 远端已有同名文件时先询问；确认后才允许后端替换，否则后端会拒绝覆盖。
      const overwrite = await confirmUploadOverwrite(uploadPaths.map(localPathName));
      if (overwrite === null) {
        return;
      }
      await runTrackedTransferProgress(
        title,
        async (transferId) => uploadLocalPaths(uploadPaths, transferId, overwrite),
        (transferId) => backend.cancelSftpTransfer(transferId),
        t('transferUploaded'),
      );
    })();
  }, [confirmUploadOverwrite, runTrackedTransferProgress, t, uploadLocalPaths]);
  // 桌面文件选择器直接返回本机路径，统一走 Rust 流式上传，避免 File/base64 进入 WebView 内存。
  const selectUploadFiles = useCallback(() => {
    void openFileDialog({
      directory: false,
      multiple: true,
      title: t('selectUploadFiles'),
    }).then((selected) => {
      const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
      uploadLocalPathsWithProgress(paths);
    }).catch((error) => {
      setStatusMessage(error instanceof Error ? error.message : String(error));
    });
  }, [setStatusMessage, t, uploadLocalPathsWithProgress]);
  // 文件夹选择同样只传根路径，由 Rust 递归保留目录结构并统计真实总字节。
  const selectUploadFolder = useCallback(() => {
    void openFileDialog({
      directory: true,
      multiple: true,
      title: t('selectUploadFolder'),
    }).then((selected) => {
      const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
      uploadLocalPathsWithProgress(paths);
    }).catch((error) => {
      setStatusMessage(error instanceof Error ? error.message : String(error));
    });
  }, [setStatusMessage, t, uploadLocalPathsWithProgress]);
  const selectDownloadDirectory = useCallback(async () => {
    // 下载文件和文件夹前必须让用户明确选择本地目录，避免内容静默落到默认下载目录里找不到。
    const selected = await openFileDialog({
      directory: true,
      multiple: false,
      title: t('selectDownloadDirectory'),
    });
    return Array.isArray(selected) ? selected[0] : selected ?? undefined;
  }, [t]);
  const downloadPathsWithProgress = useCallback((paths: string[]) => {
    const downloadPaths = Array.from(new Set(paths.filter(Boolean)));
    if (!downloadPaths.length) {
      return;
    }

    void (async () => {
      const localDir = await selectDownloadDirectory();
      if (!localDir) {
        return;
      }

      const title = downloadPaths.length === 1
        ? `${t('download')} ${downloadPaths[0].split('/').filter(Boolean).at(-1) ?? downloadPaths[0]}`
        : `${t('download')} ${downloadPaths.length}`;
      void runTrackedTransferProgress(
        title,
        async (transferId) => downloadRemotePaths(downloadPaths, localDir, transferId),
        (transferId) => backend.cancelSftpTransfer(transferId),
        t('transferDownloaded'),
      );
    })().catch((error) => {
      setStatusMessage(error instanceof Error ? error.message : String(error));
    });
  }, [downloadRemotePaths, runTrackedTransferProgress, selectDownloadDirectory, setStatusMessage, t]);
  const downloadFileWithProgress = useCallback((path: string) => {
    downloadPathsWithProgress([path]);
  }, [downloadPathsWithProgress]);
  const isLogicalPointInsideElement = useCallback((element: HTMLElement | null, logicalX: number, logicalY: number) => {
    if (!element) {
      return false;
    }
    const rect = element.getBoundingClientRect();
    if (logicalX < rect.left || logicalX > rect.right || logicalY < rect.top || logicalY > rect.bottom) {
      return false;
    }
    // 弹窗遮罩盖住底层侧栏时，elementFromPoint 会命中弹窗而非侧栏，阻止穿窗误投。
    const hit = document.elementFromPoint(logicalX, logicalY);
    return !hit || element.contains(hit);
  }, []);

  const startNativeRemoteDragOut = useCallback(async (dragEntries: RemoteFileEntry[]) => {
    if (!activeRemoteConnectionId || !dragEntries.length || nativeRemoteDragInFlightRef.current) {
      return;
    }
    nativeRemoteDragInFlightRef.current = true;
    const transferId = crypto.randomUUID();
    const title = dragEntries.length === 1
      ? `${t('download')} ${dragEntries[0].name}`
      : `${t('download')} ${dragEntries.length}`;
    try {
      await backend.startRemoteFileDrag(
        activeRemoteConnectionId,
        dragEntries.map((entry) => ({
          path: entry.path,
          name: entry.name,
          isDir: entry.isDir,
          isSymlink: entry.isSymlink,
          size: entry.size,
          modifiedAt: entry.modifiedAt,
        })),
        transferId,
        title,
      );
    } catch (error) {
      setStatusMessage(t('statusFileOperationFailed', {
        reason: error instanceof Error ? error.message : String(error),
      }));
    } finally {
      nativeRemoteDragInFlightRef.current = false;
    }
  }, [activeRemoteConnectionId, setStatusMessage, t]);

  // 远端文件指针拖拽：窗口内可投放到下载按钮，指针离开窗口边缘立即切换为 Windows 原生 OLE 拖出下载。
  const beginRemoteRowDrag = useCallback((file: RemoteFileEntry, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || !hasActiveRemoteSession) {
      return;
    }

    remoteRowDragCleanupRef.current?.();
    const dragEntries = selectedFilePathSet.has(file.path)
      ? sortedFiles.filter((item) => selectedFilePathSet.has(item.path))
      : [file];
    const dragPaths = dragEntries.map((item) => item.path);
    const previewLabel = dragEntries.length === 1
      ? t('explorerDragDownloadBadge', { name: dragEntries[0].name })
      : t('explorerDragDownloadMultipleBadge', { count: dragEntries.length });

    let active = false;
    let handedOffToOs = false;
    const startX = event.clientX;
    const startY = event.clientY;
    const thresholdPx = 5;

    const isOverDownloadButton = (clientX: number, clientY: number) => {
      const button = explorerDownloadButtonRef.current;
      if (!button) {
        return false;
      }
      const rect = button.getBoundingClientRect();
      return clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerCancel, true);
      window.removeEventListener('blur', onWindowBlur);
      if (remoteRowDragCleanupRef.current === cleanup) {
        remoteRowDragCleanupRef.current = null;
      }
      setRemoteDownloadDragPaths([]);
      setDownloadDropActive(false);
      setRemoteDragPreview(null);
    };

    const releaseSuppressClickSoon = () => {
      window.setTimeout(() => {
        suppressNextExplorerClickRef.current = false;
      }, 0);
    };

    const finishInternalDrop = (clientX: number, clientY: number) => {
      const shouldDownload = active && !handedOffToOs && isOverDownloadButton(clientX, clientY);
      cleanup();
      releaseSuppressClickSoon();
      if (shouldDownload) {
        downloadPathsWithProgress(dragPaths);
      }
    };

    const onPointerMove = (moveEvent: PointerEvent) => {
      // Tauri WebView 在窗口外松手收不到 mouseup/pointerup，必须在捕获阶段复核左键状态。
      if ((moveEvent.buttons & 1) === 0) {
        finishInternalDrop(moveEvent.clientX, moveEvent.clientY);
        return;
      }

      if (!active) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < thresholdPx) {
          return;
        }
        active = true;
        suppressNextExplorerClickRef.current = true;
        if (!selectedFilePathSet.has(file.path)) {
          setSelectedFilePath(file.path);
          setSelectedFilePaths([file.path]);
        }
        setRemoteDownloadDragPaths(dragPaths);
      }

      const overDownload = isOverDownloadButton(moveEvent.clientX, moveEvent.clientY);
      const nearWindowEdge = (
        moveEvent.clientX <= 1
        || moveEvent.clientY <= 1
        || moveEvent.clientX >= window.innerWidth - 1
        || moveEvent.clientY >= window.innerHeight - 1
      );
      if (isTauriRuntime() && !overDownload && nearWindowEdge) {
        handedOffToOs = true;
        cleanup();
        releaseSuppressClickSoon();
        void startNativeRemoteDragOut(dragEntries);
        return;
      }

      setDownloadDropActive(overDownload);
      setRemoteDragPreview({
        label: previewLabel,
        x: moveEvent.clientX,
        y: moveEvent.clientY,
      });
    };

    const onPointerUp = (upEvent: PointerEvent) => {
      finishInternalDrop(upEvent.clientX, upEvent.clientY);
    };

    const onPointerCancel = () => {
      cleanup();
      releaseSuppressClickSoon();
    };

    const onWindowBlur = () => {
      cleanup();
      releaseSuppressClickSoon();
    };

    remoteRowDragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerCancel, true);
    window.addEventListener('blur', onWindowBlur);
  }, [
    downloadPathsWithProgress,
    hasActiveRemoteSession,
    selectedFilePathSet,
    sortedFiles,
    startNativeRemoteDragOut,
    t,
  ]);

  useEffect(() => () => {
    remoteRowDragCleanupRef.current?.();
  }, []);

  useEffect(() => {
    if (!hasActiveRemoteSession) {
      setLocalFileDropActive(false);
    }
  }, [hasActiveRemoteSession]);

  useEffect(() => {
    if (agentSidebarCollapsed || agentSidebarTab !== 'chat') {
      setAgentChatDropActive(false);
    }
  }, [agentSidebarCollapsed, agentSidebarTab]);

  // 统一路由 Tauri 原生文件拖放事件到文件树（上传）和 AI 对话（附加文件）。
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let isMounted = true;
    let dropInsideExplorer = false;
    let dropInsideChat = false;
    const updateDropState = (nextExplorer: boolean, nextChat: boolean) => {
      if (dropInsideExplorer !== nextExplorer) {
        dropInsideExplorer = nextExplorer;
        setLocalFileDropActive(nextExplorer);
      }
      if (dropInsideChat !== nextChat) {
        dropInsideChat = nextChat;
        setAgentChatDropActive(nextChat);
      }
    };
    const resolveDropTargets = (position: { x: number; y: number }) => {
      const scale = window.devicePixelRatio || 1;
      const logicalX = position.x / scale;
      const logicalY = position.y / scale;
      const explorer = Boolean(
        hasActiveRemoteSession
        && !sidebarCollapsed
        && isLogicalPointInsideElement(explorerPanelRef.current, logicalX, logicalY),
      );
      const chat = Boolean(
        !explorer
        && !agentSidebarCollapsed
        && agentSidebarTab === 'chat'
        && isLogicalPointInsideElement(agentChatPanelRef.current, logicalX, logicalY),
      );
      return { explorer, chat };
    };
    void import('@tauri-apps/api/window').then(({ getCurrentWindow }) =>
      getCurrentWindow().onDragDropEvent((event) => {
        if (event.payload.type === 'enter' || event.payload.type === 'over') {
          const targets = resolveDropTargets(event.payload.position);
          updateDropState(targets.explorer, targets.chat);
          return;
        }
        if (event.payload.type === 'drop') {
          const targets = resolveDropTargets(event.payload.position);
          const shouldUpload = dropInsideExplorer || targets.explorer;
          const shouldAttach = !shouldUpload && (dropInsideChat || targets.chat);
          updateDropState(false, false);
          if (shouldUpload && event.payload.paths.length) {
            uploadLocalPathsWithProgress(event.payload.paths);
          } else if (shouldAttach && event.payload.paths.length) {
            agentChatDropHandlerRef.current?.(event.payload.paths);
          }
          return;
        }
        updateDropState(false, false);
      }),
    ).then((nextUnlisten) => {
      if (isMounted) {
        unlisten = nextUnlisten;
      } else {
        nextUnlisten();
      }
    }).catch(() => {
      // Web 预览环境没有 Tauri Webview 拖放 API，由各面板的 HTML5 drag/drop 兜底。
    });

    return () => {
      isMounted = false;
      unlisten?.();
    };
  }, [
    agentSidebarCollapsed,
    agentSidebarTab,
    hasActiveRemoteSession,
    isLogicalPointInsideElement,
    sidebarCollapsed,
    uploadLocalPathsWithProgress,
  ]);

  const openRemoteFileWithProgress = useCallback((path: string) => {
    const fileName = path.split('/').filter(Boolean).at(-1) ?? path;
    void runTransferProgress(`SFTP ${fileName}`, async (setPercent) => {
      setPercent(26);
      await openRemoteFile(path);
      setPercent(92);
    }, t('transferCompleted'));
  }, [openRemoteFile, runTransferProgress, t]);
  const saveRemoteFileWithProgress = useCallback((path: string, saveTask: () => Promise<void>) => {
    const fileName = path.split('/').filter(Boolean).at(-1) ?? path;
    void runTransferProgress(`${t('saveToRemote')} ${fileName}`, async (setPercent) => {
      setPercent(28);
      await saveTask();
      setPercent(92);
    }, t('saved'));
  }, [runTransferProgress, t]);
  const deleteSelectedRemotePaths = useCallback((paths: string[]) => {
    const normalizedPaths = Array.from(new Set(paths.filter(Boolean)));
    if (!normalizedPaths.length) {
      return;
    }

    const confirmText = normalizedPaths.length === 1
      ? t('deleteConfirm', { path: normalizedPaths[0] })
      : t('deleteMultipleConfirm', { count: normalizedPaths.length });
    if (!window.confirm(confirmText)) {
      return;
    }

    setFileContextMenu(null);
    void runTransferProgress(`${t('delete')} ${normalizedPaths.length}`, async (setPercent) => {
      setPercent(20);
      await deleteRemotePaths(normalizedPaths);
      setPercent(92);
      setSelectedFilePath('');
      setSelectedFilePaths([]);
    }, t('transferDeleted'));
  }, [deleteRemotePaths, runTransferProgress, t]);
  // 复制名称：写入系统剪贴板，name 为文件名、fullPath 为从 / 起的完整路径。
  const copyFileNameToClipboard = useCallback((text: string) => {
    setFileContextMenu(null);
    void writeClipboardText(text)
      .then(() => setStatusMessage(t('statusCopiedName', { name: text })))
      .catch((error) => setStatusMessage(error instanceof Error ? error.message : String(error)));
  }, [setStatusMessage, t]);
  // 复制：把选中（或右键命中）的远端路径暂存到内部剪贴板，供后续在目标目录粘贴。
  const copyRemoteSelection = useCallback((paths: string[]) => {
    const normalizedPaths = Array.from(new Set(paths.filter(Boolean)));
    setFileContextMenu(null);
    if (!activeConnectionId || !normalizedPaths.length) {
      return;
    }
    setFileClipboard({ connectionId: activeConnectionId, paths: normalizedPaths });
    setStatusMessage(t('statusClipboardReady', { count: normalizedPaths.length }));
  }, [activeConnectionId, setStatusMessage, t]);
  // 粘贴：仅当剪贴板来源与当前连接一致时可用，复制走后端服务器本地 cp，无需经客户端中转。
  const pasteRemoteClipboard = useCallback(() => {
    setFileContextMenu(null);
    if (!fileClipboard || fileClipboard.connectionId !== activeConnectionId || !fileClipboard.paths.length) {
      return;
    }
    const sources = fileClipboard.paths;
    void runTransferProgress(`${t('fileMenuPaste')} ${sources.length}`, async (setPercent) => {
      setPercent(24);
      await copyRemotePaths(sources, currentRemotePath);
      setPercent(92);
    }, t('transferCompleted'));
  }, [activeConnectionId, copyRemotePaths, currentRemotePath, fileClipboard, runTransferProgress, t]);
  const openRemoteFileEntry = useCallback((file: RemoteFileEntry) => {
    // 打开动作统一从文件条目入口走，保证单击选中、双击打开和回车打开使用同一套规则。
    setSelectedFilePath(file.path);
    setSelectedFilePaths([file.path]);
    if (file.isDir) {
      void refreshFiles(file.path);
      return;
    }
    if (isEditableFile(file.path)) {
      openRemoteFileWithProgress(file.path);
      return;
    }
    downloadFileWithProgress(file.path);
  }, [downloadFileWithProgress, openRemoteFileWithProgress, refreshFiles]);
  const handleExplorerKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!hasActiveRemoteSession || !sortedFiles.length) {
      return;
    }

    const selectedIndex = sortedFiles.findIndex((file) => file.path === selectedFilePath);
    const moveSelection = (nextIndex: number) => {
      event.preventDefault();
      const nextPath = sortedFiles[clamp(nextIndex, 0, sortedFiles.length - 1)].path;
      setSelectedFilePath(nextPath);
      setSelectedFilePaths([nextPath]);
    };

    // 文件列表只接管导航键和回车键，不影响终端本体的输入体验。
    if (event.key === 'Delete' && selectedFilePaths.length) {
      event.preventDefault();
      deleteSelectedRemotePaths(selectedFilePaths);
      return;
    }
    if (event.key === 'ArrowDown') {
      moveSelection(selectedIndex < 0 ? 0 : selectedIndex + 1);
      return;
    }
    if (event.key === 'ArrowUp') {
      moveSelection(selectedIndex < 0 ? sortedFiles.length - 1 : selectedIndex - 1);
      return;
    }
    if (event.key === 'Home') {
      moveSelection(0);
      return;
    }
    if (event.key === 'End') {
      moveSelection(sortedFiles.length - 1);
      return;
    }
    if (event.key === 'Enter' && selectedIndex >= 0) {
      event.preventDefault();
      openRemoteFileEntry(sortedFiles[selectedIndex]);
    }
  }, [deleteSelectedRemotePaths, hasActiveRemoteSession, openRemoteFileEntry, selectedFilePath, selectedFilePaths, sortedFiles]);

  useEffect(() => {
    // 目录刷新或断开连接后清理悬空选择，避免键盘上下键落到上一个目录的旧文件。
    const existingPaths = new Set(files.map((file) => file.path));
    if (!hasActiveRemoteSession || (selectedFilePath && !existingPaths.has(selectedFilePath))) {
      setSelectedFilePath('');
      setSelectedFilePaths([]);
      return;
    }
    setSelectedFilePaths((current) => current.filter((path) => existingPaths.has(path)));
  }, [files, hasActiveRemoteSession, selectedFilePath]);

  const orderedAgentBridgeRequests = useMemo(() => {
    // 右侧栏按消息流惯例从旧到新排列；后端仍保留 newest-first 队列，避免改变 MCP 等待逻辑。
    return agentBridgeRequests
      .map((request, index) => ({ request, index }))
      .sort((left, right) => {
        const leftTime = Date.parse(left.request.createdAt);
        const rightTime = Date.parse(right.request.createdAt);
        if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
          return leftTime - rightTime;
        }
        // createdAt 极端相同时，按后端原始 newest-first 下标反转，尽量维持真实入队先后。
        return right.index - left.index;
      })
      .map(({ request }) => request);
  }, [agentBridgeRequests]);
  // AI 对话审批仍保留在执行审批列表作为审计记录，同时传回对话面板完成原位审批。
  const agentChatApprovalRequests = useMemo(
    () => agentBridgeRequests.filter((request) => Boolean(request.conversationId && request.toolCallId)),
    [agentBridgeRequests],
  );
  const newestAgentRequestId = orderedAgentBridgeRequests.length
    ? orderedAgentBridgeRequests[orderedAgentBridgeRequests.length - 1].id
    : '';
  const bottomActionLabels = useMemo(() => {
    const labels = [bottomDockCollapsed ? t('expandBottomDock') : t('collapseBottomDock')];
    if (activeBottomTab === 'commands') {
      labels.push(t('sendToTerminal'));
    } else if (activeBottomTab === 'tunnels') {
      labels.push(t('tunnelStartAll'), t('tunnelStopAll'), t('newTunnel'));
    } else if (activeBottomTab === 'history') {
      labels.push(t('refresh'));
    }
    return labels;
  }, [activeBottomTab, bottomDockCollapsed, t]);
  const [bottomPanelActionsWidth, setBottomPanelActionsWidth] = useState(0);
  const bottomPanelNeedsCompactActions = useMemo(() => {
    if (!bottomPanelActionsWidth) {
      return false;
    }
    // 动作区宽度判断基于底部工具栏容器整体宽度，包含 Tab 列表占用（约 175px）、历史 Tab 搜索框保底（约 80px）与动作按钮自然展开宽度
    const tabListWidth = 175;
    const searchWidth = activeBottomTab === 'history' ? 80 : 0;
    const actionsRequiredWidth = bottomActionLabels.reduce((total, label) => total + estimateInlineButtonWidth(label), 0)
      + Math.max(0, bottomActionLabels.length - 1) * 6
      + 8;
    const totalRequiredWidth = tabListWidth + searchWidth + actionsRequiredWidth + 12;
    return totalRequiredWidth > bottomPanelActionsWidth;
  }, [activeBottomTab, bottomActionLabels, bottomPanelActionsWidth]);

  useLayoutEffect(() => {
    if (agentSidebarCollapsed || !newestAgentRequestId) {
      return;
    }
    const sidebarBody = agentSidebarBodyRef.current;
    if (!sidebarBody) {
      return;
    }
    // 新请求显示在底部，侧栏展开时同步滚到底部，避免用户只看到旧审批卡片。
    sidebarBody.scrollTop = sidebarBody.scrollHeight;
  }, [agentSidebarCollapsed, newestAgentRequestId]);

  useLayoutEffect(() => {
    const actionsElement = bottomPanelActionsRef.current;
    if (!actionsElement) {
      return undefined;
    }

    const updateActionsWidth = () => setBottomPanelActionsWidth(actionsElement.clientWidth);
    updateActionsWidth();

    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateActionsWidth);
      return () => window.removeEventListener('resize', updateActionsWidth);
    }

    const resizeObserver = new ResizeObserver(updateActionsWidth);
    resizeObserver.observe(actionsElement);
    return () => resizeObserver.disconnect();
  }, [activeBottomTab, agentSidebarCollapsed, sidebarCollapsed]);

  // 终端中英文字体栈：优先按设置中的英文字体 + 中文字体构建，字体包激活后同步刷新
  const terminalFontFamily = useMemo(
    () => buildPreviewFontFamily(settings),
    [settings.shellFontFamily, settings.shellLatinFontFamily, settings.shellCjkFontFamily, fontPackStatus],
  );

  // 全局系统 UI 字体栈：未设置时默认跟随终端设置，并监听字体包状态防止停留在无衬线回退字体
  const uiFontFamily = useMemo(
    () => resolveUiFontFamily(settings),
    [
      settings.uiLatinFontFamily,
      settings.uiCjkFontFamily,
      settings.shellFontFamily,
      settings.shellLatinFontFamily,
      settings.shellCjkFontFamily,
      fontPackStatus,
    ],
  );

  // 全局系统 UI 基础字号固定为 15px，保持与组件高度、内边距和图标尺寸严格协调
  const uiFontSize = '15px';

  // 全局系统字体同步至根文档变量，确保主界面、Portal 挂载的下拉菜单及 Tooltip 统一生效
  useEffect(() => {
    document.documentElement.style.setProperty('--app-ui-font-family', uiFontFamily);
    document.documentElement.style.setProperty('--app-ui-font-size', uiFontSize);
    document.documentElement.style.removeProperty('--app-ui-letter-spacing');
  }, [uiFontFamily]);

  const appShellStyle = {
    // 主窗口列结构由左右侧栏折叠状态驱动，保证右侧 AI 栏展开时不会挤乱左侧栏和终端主体的顺序。
    '--app-grid-columns': `${sidebarCollapsed ? '' : 'auto 4px '}minmax(0, 1fr)${agentSidebarCollapsed ? '' : ' 4px auto'}`,
    '--main-workspace-min-width': `${mainWorkspaceMinWidth}px`,
    '--app-terminal-font-family': terminalFontFamily,
    '--app-ui-font-family': uiFontFamily,
    '--app-ui-font-size': uiFontSize,
  } as CSSProperties;
  // 审批视图通过功能组件复用；App 只提供排序结果和审批用例。
  const agentRequestPanel = (
    <AgentRequestPanel
      approveRequest={approveAgentBridgeRequest}
      commandEdits={agentCommandEdits}
      connections={connections}
      expandedRequestIds={agentExpandedRequestIds}
      rejectRequest={rejectAgentBridgeRequest}
      requests={orderedAgentBridgeRequests}
      setCommandEdits={setAgentCommandEdits}
      t={t}
      toggleExpanded={toggleAgentRequestExpanded}
    />
  );

  return (
    <TooltipProvider delayDuration={100} skipDelayDuration={300}>
      <div className={shellClassName} style={appShellStyle}>
      {/* 自定义标题栏：关闭原生装饰后承载操作入口和窗口控制，中间空白区作为拖动手柄。 */}
      <AppTitlebar
        agentSidebarCollapsed={agentSidebarCollapsed}
        checkingUpdate={appUpdateChecking}
        onCheckUpdate={handleTitlebarCheckUpdate}
        onCreateConnection={() => openConnectionForm()}
        onManageConnections={() => setConnectionsOpen(true)}
        onManageLocalTerminals={() => setLocalTerminalsOpen(true)}
        onOpenSettings={() => {
          setSettingsTab('appearance');
          setSettingsOpen(true);
        }}
        onToggleAgentSidebar={() => setAgentSidebarCollapsed((current) => !current)}
        onToggleSidebar={() => setSidebarCollapsed((current) => !current)}
        onToggleTheme={handleToggleTheme}
        sidebarCollapsed={sidebarCollapsed}
        sidebarsUnavailable={sidebarsUnavailable}
        t={t}
        themeMode={settings.themeMode}
        updateAvailable={Boolean(updateCheckResult?.updateAvailable)}
      />

      <div className="app-body">
      {!sidebarCollapsed ? (
      <aside className={`sidebar card ${runtimeCollapsed ? 'is-runtime-collapsed' : ''}`} style={{ minWidth: sidePanelMinWidth, width: sidebarWidth }}>
        <RuntimeSidebar
          activeRemoteConnectionId={activeRemoteConnectionId}
          activeRemoteConnectionHost={activeRemoteConnection?.host}
          collapsed={runtimeCollapsed}
          hasActiveRemoteSession={hasActiveRemoteSession}
          height={runtimePanelHeight}
          setCollapsed={setRuntimeCollapsed}
          settings={settings}
          t={t}
        />
        {!runtimeCollapsed ? <div
          className="resize-handle resize-handle-sidebar-horizontal"
          onPointerDown={(event) => {
            const startHeight = runtimePanelHeight;
            beginResize(event, (moveEvent, _startX, startY) => {
              setRuntimePanelHeight(clamp(startHeight + (moveEvent.clientY - startY), sidebarRuntimeMinHeight, resolveRuntimePanelMaxHeight()));
            });
          }}
        /> : null}

        <FileExplorerPanel
          beginColumnResize={beginExplorerColumnResize}
          beginRemoteRowDrag={beginRemoteRowDrag}
          currentRemotePath={currentRemotePath}
          downloadButtonRef={explorerDownloadButtonRef}
          downloadDropActive={downloadDropActive}
          downloadPaths={downloadPathsWithProgress}
          explorerGridMinWidth={explorerGridMinWidth}
          explorerGridStyle={explorerGridStyle}
          explorerListRef={explorerListRef}
          explorerPanelRef={explorerPanelRef}
          files={sortedFiles}
          filesLoading={filesLoading}
          handleKeyDown={handleExplorerKeyDown}
          handleScroll={handleExplorerScroll}
          hasActiveRemoteSession={hasActiveRemoteSession}
          localFileDropActive={localFileDropActive}
          modifiedSort={explorerModifiedSort}
          nativeUploadPathSelection={isTauriRuntime()}
          onToggleModifiedSort={toggleExplorerModifiedSort}
          openEntry={openRemoteFileEntry}
          pathInput={pathInput}
          refreshFiles={refreshFiles}
          remoteDownloadDragPaths={remoteDownloadDragPaths}
          selectFile={selectExplorerFile}
          selectUploadFiles={selectUploadFiles}
          selectUploadFolder={selectUploadFolder}
          selectedFilePathSet={selectedFilePathSet}
          selectedFilePaths={selectedFilePaths}
          setFileContextMenu={setFileContextMenu}
          setLocalFileDropActive={setLocalFileDropActive}
          setPathInput={setPathInput}
          setSelectedFilePath={setSelectedFilePath}
          setSelectedFilePaths={setSelectedFilePaths}
          t={t}
          uploadFiles={uploadFilesWithProgress}
          uploadFolder={uploadFolderWithProgress}
          virtualEntries={explorerVirtualRange.entries}
        />
      </aside>
      ) : null}

      {fileContextMenu ? (
        <FileContextMenu
          activeConnectionId={activeConnectionId}
          clipboard={fileClipboard}
          copyName={copyFileNameToClipboard}
          copySelection={copyRemoteSelection}
          createEntry={createRemoteEntry}
          deletePaths={deleteSelectedRemotePaths}
          downloadFile={downloadFileWithProgress}
          downloadPaths={downloadPathsWithProgress}
          onClose={() => setFileContextMenu(null)}
          onRequestCreate={(remoteDir, isDirectory) => {
            setFilePromptTarget(isDirectory ? { mode: 'newDirectory', remoteDir } : { mode: 'newFile', remoteDir });
          }}
          onRequestRename={(path, currentName) => {
            setFilePromptTarget({ mode: 'rename', path, currentName });
          }}
          openEditor={openRemoteFileWithProgress}
          pasteClipboard={pasteRemoteClipboard}
          refreshFiles={refreshFiles}
          renamePath={renameRemotePath}
          selectedFilePathSet={selectedFilePathSet}
          selectedFilePaths={selectedFilePaths}
          t={t}
          target={fileContextMenu}
        />
      ) : null}

      {filePromptTarget ? (
        <FilePromptModal
          createEntry={createRemoteEntry}
          onClose={() => setFilePromptTarget(null)}
          renamePath={renameRemotePath}
          t={t}
          target={filePromptTarget}
        />
      ) : null}

      {sessionContextMenu && sessionContextSession ? (
        <SessionContextMenu
          closeSessionBatch={closeSessionBatch}
          copyConnection={copySessionConnection}
          duplicateSession={duplicateSession}
          reconnectSession={reconnectSession}
          session={sessionContextSession}
          sessions={sessions}
          tabSessionIds={findSplitPaneBySession(splitLayout, sessionContextSession.id)?.sessionIds ?? []}
          t={t}
          target={sessionContextMenu}
        />
      ) : null}

      {!sidebarCollapsed ? (
        <div
          className="resize-handle resize-handle-main"
          onPointerDown={(event) => {
            const startWidth = sidebarWidth;
            beginResize(event, (moveEvent, startX) => {
              setSidebarWidth(clamp(
                startWidth + (moveEvent.clientX - startX),
                sidePanelMinWidth,
                resolveSidePanelMaxWidth(!agentSidebarCollapsed, agentSidebarWidth),
              ));
            });
          }}
        />
      ) : null}

      <main className="workspace">
        <div className={`terminal-area ${bottomDockCollapsed ? 'is-bottom-collapsed' : ''}`}>
          {/* 标签栏已下沉到每个分屏格子内部（见 SplitPaneTabBar），窗口级不再保留统一工具栏，
              省下的高度全部还给终端。侧栏开关在标题栏。 */}
          <TerminalSplitGrid
            activeSessionId={activeSessionId}
            connections={connections}
            containerRef={splitGridRef}
            dragActive={splitDragActive}
            dropHint={splitDropHint}
            dropTarget={splitDropTarget}
            layout={splitLayout}
            localTerminalAlerts={localTerminalAlerts}
            localTerminalCommands={localTerminalCommands}
            onCloseSession={closeSession}
            onOpenContextMenu={(sessionId, x, y) => {
              setSessionContextMenu({ sessionId, x, y });
            }}
            onReorderPaneSessions={reorderPaneSessions}
            onSelectSession={selectSession}
            onSendTerminalData={(sessionId, data) => {
              void sendTerminalData(sessionId, data);
            }}
            onSplitDragPreview={handleSplitDragPreview}
            onSplitDrop={(target, sessionId) => {
              setSplitDragActive(false);
              setSplitDropTarget(null);
              applySplitDrop(target, sessionId);
            }}
            onUpdateSettings={(partial) => {
              // 行号栏右键切换的显示项直接落盘持久化，保证重启和多端同步后仍生效。
              void persistSettings({ ...settings, ...partial }).catch(() => undefined);
            }}
            sessions={sessions}
            settings={settings}
            t={t}
          />

          <div
            className="resize-handle resize-handle-horizontal"
            onPointerDown={(event) => {
              if (bottomDockCollapsed) {
                return;
              }
              const startHeight = bottomHeight;
              beginResize(event, (moveEvent, _startX, startY) => {
                setBottomHeight(clamp(startHeight + (startY - moveEvent.clientY), 180, Math.min(window.innerHeight * 0.58, 460)));
              });
            }}
          />

          <BottomDock
            actionsRef={bottomPanelActionsRef}
            activeBottomTab={activeBottomTab}
            activeCommand={activeCommand}
            activeConnectionId={activeConnectionId}
            activeRemoteConnectionId={activeRemoteConnectionId}
            collapsed={bottomDockCollapsed}
            commandFontFamily={terminalFontFamily}
            compactActions={bottomPanelNeedsCompactActions}
            connectionHistory={connectionHistory}
            connectionTunnels={connectionTunnels}
            favoriteCommands={favoriteCommands}
            hasActiveTerminalSession={hasActiveTerminalSession}
            height={bottomHeight}
            historyLoading={historyLoading}
            onChangeCommand={(command) => {
              if (activeSessionId) {
                setCommandBuffer(activeSessionId, command);
              }
            }}
            onChangeTab={(tab) => {
              setGlobalBottomTab(tab);
              if (activeConnectionId) {
                setBottomTabByConnection((current) => ({ ...current, [activeConnectionId]: tab }));
              }
            }}
            onCloseTunnel={closeTunnel}
            onDeleteFavorite={deleteFavoriteCommand}
            onDeleteTunnel={deleteTunnel}
            onDuplicateTunnel={duplicateTunnel}
            onEditTunnel={editTunnel}
            onOpenFavoriteModal={openFavoriteModal}
            onOpenTunnel={openTunnel}
            onRefreshHistory={() => activeRemoteConnectionId ? refreshRemoteHistory(activeRemoteConnectionId) : undefined}
            onReorderFavorites={reorderFavoriteCommands}
            onReorderFavoritesToEnd={reorderFavoriteCommandsToEnd}
            // 单击收藏项：写入命令草稿并自动切换至「命令」Tab
            onSelectFavorite={(command) => {
              if (activeSessionId) {
                setCommandBuffer(activeSessionId, command);
              }
              setGlobalBottomTab('commands');
              if (activeConnectionId) {
                setBottomTabByConnection((current) => ({ ...current, [activeConnectionId]: 'commands' }));
              }
              if (bottomDockCollapsed) {
                setBottomDockCollapsed(false);
              }
            }}
            onSelectHistory={(command) => {
              if (!activeSessionId) {
                return;
              }
              setCommandBuffer(activeSessionId, command);
              if (activeRemoteConnectionId) {
                setBottomTabByConnection((current) => ({ ...current, [activeRemoteConnectionId]: 'commands' }));
              }
            }}
            onSendCommand={() => activeSessionId ? sendCommand(activeSessionId) : undefined}
            onStartAllTunnels={startAllTunnels}
            onStartTunnel={startTunnel}
            onStopAllTunnels={stopAllTunnels}
            onToggleCollapsed={() => setBottomDockCollapsed((current) => !current)}
            t={t}
            uiLanguage={settings.uiLanguage}
          />
        </div>
      </main>

      {/* AI 侧栏默认收起时不创建重组件；展开后的页签切换仍只隐藏 DOM，保留流式对话状态。 */}
      <>
        {(!agentSidebarCollapsed || agentSidebarMounted) ? <>
        <div
          className={`resize-handle resize-handle-main resize-handle-agent-sidebar ${agentSidebarCollapsed ? 'is-hidden' : ''}`}
          onPointerDown={(event) => {
            const startWidth = agentSidebarWidth;
            beginResize(event, (moveEvent, startX) => {
              setAgentSidebarWidth(clamp(
                startWidth + (startX - moveEvent.clientX),
                sidePanelMinWidth,
                resolveSidePanelMaxWidth(!sidebarCollapsed, sidebarWidth, true),
              ));
            });
          }}
        />
        <AgentSidebar
          approvalRequests={agentChatApprovalRequests}
          bodyRef={agentSidebarBodyRef}
          chatNativeDropActive={agentChatDropActive}
          chatPanelRef={agentChatPanelRef}
          collapsed={agentSidebarCollapsed}
          mounted={agentSidebarMounted}
          onApproveRequest={approveAgentBridgeRequest}
          onClearRequests={clearAgentBridgeRequests}
          onRegisterChatDropHandler={(handler) => {
            agentChatDropHandlerRef.current = handler;
          }}
          onRejectRequest={rejectAgentBridgeRequest}
          onTabChange={handleAgentSidebarTabChange}
          providers={agentProviders}
          requestPanel={agentRequestPanel}
          settings={settings}
          t={t}
          tab={agentSidebarTab}
          width={agentSidebarWidth}
        />
        </> : null}
      </>
      </div>

      <ConnectionManagerModal open={connectionsOpen} onClose={() => setConnectionsOpen(false)} />
      <LocalTerminalManagerModal open={localTerminalsOpen} onClose={() => setLocalTerminalsOpen(false)} />
      <FontPackPromptModal
        downloading={fontPackDownloading}
        error={fontPackPromptError}
        onDownload={() => void handleFontPackDownload()}
        onUseSystem={() => void handleUseSystemFonts()}
        open={fontPackPromptOpen}
        progress={fontPackProgress}
        status={fontPackStatus}
        t={t}
      />
      <SettingsModal
        activeTab={settingsTab}
        onAgentProvidersSaved={setAgentProviders}
        onClose={() => setSettingsOpen(false)}
        onTabChange={setSettingsTab}
        open={settingsOpen}
      />
      <UpdateModal
        channel={settings.updateChannel}
        onSelectChannel={(channel) => { void useAppStore.getState().setUpdateChannel(channel).catch((error) => setAppUpdateCheckError(String(error))); }}
        releaseUrl={updateReleasePage(settings.updateChannel)}
        checkError={appUpdateCheckError}
        phase={appUpdatePhase}
        error={appUpdateError}
        onClose={() => {
          setAppUpdateModalOpen(false);
          setAppUpdateProgress(null);
          setAppUpdateError(null);
          setAppUpdateCheckError(null);
        }}
        onDownload={() => void handleAppInstallUpdate()}
        onErrorDismiss={() => setAppUpdateError(null)}
        onOpenRelease={(url) => openAppExternalLink(url)}
        open={appUpdateModalOpen}
        progress={appUpdateProgress}
        result={updateCheckResult}
        t={t}
      />
      <EditorModal onSaveWithProgress={saveRemoteFileWithProgress} />
      <ConnectionFormModal />
      <TunnelFormModal />
      {/* 收藏命令新建/编辑弹窗 */}
      <FavoriteCommandModal />
      <TransferProgressStack
        cancel={cancelTransferProgress}
        cancelLabel={t('cancelTransfer')}
        dismiss={dismissTransferProgress}
        items={transferProgressItems}
      />
      {remoteDragPreview ? (
        <div
          className="drag-preview"
          style={{ left: remoteDragPreview.x + 12, top: remoteDragPreview.y + 12 }}
        >
          <Download size={14} />
          <span>{remoteDragPreview.label}</span>
        </div>
      ) : null}
    </div>
  </TooltipProvider>
  );
}
