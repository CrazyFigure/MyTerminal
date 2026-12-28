import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type WheelEvent as ReactWheelEvent } from 'react';
import { Terminal } from '@xterm/xterm';
import { ClipboardPaste, Copy, Search, Star } from 'lucide-react';
import { FitAddon } from '@xterm/addon-fit';
import { UnicodeGraphemesAddon } from '@xterm/addon-unicode-graphemes';

import { backend } from './backend';
import {
  formatClipboardAttachmentPaths,
  readClipboardAttachment,
  readClipboardText,
  writeClipboardText,
} from './clipboard';
import { translate } from './i18n';
import {
  markTerminalInputKey,
  markTerminalOutputArrived,
  markTerminalOutputParsed,
} from './shared/diagnostics/inputLatencyProbe';
import { ViewportClampedMenu } from './shared/ui/ViewportClampedMenu';
import { useAppStore } from './store';
import { initialTerminalReplaySize, type TerminalReplayEntry } from './terminalCache';
import { buildTerminalFontFamily } from './terminalFonts';
import type { AppSettings, TerminalOutputChunk, TerminalSession } from './types';
import { useTerminalGutterController } from './terminal/useTerminalGutterController';
import { useTerminalHighlightController } from './terminal/useTerminalHighlightController';
import { TerminalSearch } from './terminal/TerminalSearch';
import { useTerminalLayoutController } from './terminal/useTerminalLayoutController';
import { useTerminalPromptClickController } from './terminal/useTerminalPromptClickController';
import { useTerminalVerticalScrollbarController } from './terminal/useTerminalVerticalScrollbarController';
import { attachTerminalScrollController } from './terminal/attachTerminalScrollController';
import {
  replayTerminalEntries,
  subscribeTerminalOutput,
} from './terminal/terminalOutputHub';
import {
  notifyLocalTerminalViewportUpdated,
  recordLocalTerminalResize,
  registerLocalTerminalViewportReader,
} from './application/terminal/localTerminalNotifier';
import { isLocalTerminalShellPrompt } from './domain/terminal/localTerminalNotifications';

import {
  buildTerminalTheme,
  canAcceptTerminalInput,
  detectTerminalClaudeInputFrame,
  findTerminalInverseCursorColumn,
  isTerminalAiAgentSession,
  isTerminalNonPromptRowText,
  isWindowsConptySession,
  isWindowsTerminalHost,
  measureTerminalBufferLineContentColumns,
  measureTerminalPromptGlyphEndColumn,
  parseTerminalOscRgbColor,
  parseTerminalRgbColor,
  resizeTerminalWithConptySync,
  resolveTerminalCellVisualBackgroundRgb,
  resolveTerminalColorContrastRatio,
  resolveTerminalColors,
  resolveTerminalMinimumContrastRatio,
  resolveTerminalPromptInputColors,
  shouldAnchorTerminalImeToPrompt,
  shouldHideLocalTerminalCursor,
  shouldUseBarTerminalCursor,
  shouldUseManagedTerminalCursor,
  shouldUseNativeCtrlVPaste,
  shouldUseSoftDarkBlocks,
  terminalAiAgentScrollbackRows,
  terminalBracketedPasteEndSequence,
  terminalBracketedPasteStartSequence,
  terminalCursorFollowAfterInputMs,
  terminalCursorHideSequence,
  terminalCursorMinimumContrastRatio,
  terminalCursorRecoveryIdleMs,
  terminalCursorShowSequence,
  terminalDefaultScrollbackRows,
  terminalHighlightSvgNamespace,
  terminalManagedCursorInputGraceMs,
  terminalManagedCursorOutputIdleMs,
  terminalPromptBorderMinCharacters,
  terminalPromptBorderSearchDistanceRows,
  terminalPromptGlyphs,
  terminalPromptHighlightDarkColors,
  terminalPromptHighlightLightColors,
  terminalPromptSearchRows,
  terminalPromptUpperBorderSearchDistanceRows,
  windowsConptyTerminalOptions,
  type TerminalGutterMarkerEntry,
  type TerminalPromptAnchor,
  type TerminalPromptRowCache,
  type TerminalReplayDeferredOutput,
  type TerminalReplayState,
  type TerminalRgbColor,
} from './terminal/support';

import '@xterm/xterm/css/xterm.css';

// 输入法锚点使用的 CSS 变量；只挂在 IME 辅助元素上，样式表里的 !important 规则据此锁定坐标。
const terminalImeAnchorProperties = [
  '--terminal-ime-anchor-left',
  '--terminal-ime-anchor-top',
  '--terminal-ime-anchor-width',
  '--terminal-ime-anchor-height',
] as const;

type Props = {
  // 标签切走时保留独立 xterm 解析器，仅隐藏渲染面；后台动态输出因此不需要靠原始 ANSI 重放恢复状态。
  isVisible: boolean;
  session?: TerminalSession;
  settings: AppSettings;
  onTerminalData: (data: string) => void;
  // 行号栏右键菜单切换显示项后，需要把设置写回并持久化。
  onUpdateSettings: (partial: Partial<AppSettings>) => void;
  // 当前仍存活的会话 ID 列表；用于回收本实例的按会话渲染状态。
  // 全局的输出缓存与行号时间线由分屏容器统一回收，不在这里按实例重复执行。
  liveSessionIds: string[];
};

// 附件粘贴去重窗口：足以合并同一次按键的重复 paste 事件，又不会吞掉用户有意的连续粘贴。
const clipboardAttachmentPasteDedupMs = 400;

export function TerminalWorkspace({
  isVisible,
  session,
  settings,
  onTerminalData,
  onUpdateSettings,
  liveSessionIds,
}: Props) {
  // 监听字体包激活状态，确保在设置页下载或删除字体包后，已打开的终端标签即时刷新字符网格。
  const fontPackStatus = useAppStore((state) => state.fontPackStatus);
  const [terminalContextMenu, setTerminalContextMenu] = useState<{ x: number; y: number; selectedText: string } | null>(null);
  // 重复打开只聚焦并选中已有关键词，切换标签时随本格面板一起关闭。
  const [searchRequest, setSearchRequest] = useState(0);
  // 行号栏右键菜单只承载“显示行号/时间戳”两个开关，与正文区右键复制/粘贴互不干扰。
  const [terminalGutterContextMenu, setTerminalGutterContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [terminalHasHorizontalOverflow, setTerminalHasHorizontalOverflow] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  // 上次粘贴剪贴板文件/图片的时间，用于合并同一次按键触发的重复 paste。
  const lastClipboardAttachmentPasteAtRef = useRef(Number.NEGATIVE_INFINITY);
  // xterm 单独挂在无内边距的承载层，FitAddon 才能按实际可绘制高度计算行数。
  const terminalHostRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  // ResizeObserver、重放回调和焦点回调均可能晚于 React 渲染；通过 ref 读取标签此刻的真实可见性。
  const sessionVisibleRef = useRef(isVisible);
  // 行号控制器通过稳定引用延迟调用后方定义的尺寸同步函数，避免 Hook 初始化阶段访问未初始化闭包。
  const scheduleTerminalSizeSyncRef = useRef<() => void>(() => undefined);
  // 终端原始输出的分片缓存、协议回包状态机和行号时间线都由 terminalOutputHub 全局持有：
  // 分屏后本组件会同时挂载多份，这些状态与渲染实例数量无关，绝不能每个实例各存一份。
  // 提示符命令行覆盖层基于 xterm 已解析缓冲区绘制，因此实时输出、标签切换和缓存重放共用同一条路径。
  const terminalContrastCursorRef = useRef<HTMLDivElement | null>(null);
  const terminalContrastCursorFrameRef = useRef<number | null>(null);
  // Codex 输入区上下边线覆盖层。
  const terminalManagedInputFrameRef = useRef<HTMLDivElement | null>(null);
  // Codex 托管光标只在提交和持续输出期间暂停；输出稳定后即使输入框为空也必须自动恢复。
  const terminalManagedCursorSuppressedRef = useRef(false);
  const terminalManagedCursorInputGraceUntilRef = useRef(0);
  const terminalManagedCursorOutputIdleTimerRef = useRef<number | null>(null);
  // 自绘滚动条以独立交互控制器管理帧、计时器和拖拽状态；工作区仅负责编排 DOM 生命周期。
  const {
    disposeTerminalVerticalScrollbarController,
    handleTerminalMouseMove,
    handleTerminalVerticalScrollbarMouseEnter,
    handleTerminalVerticalScrollbarMouseLeave,
    hideTerminalVerticalScrollbar,
    scheduleTerminalVerticalScrollbarSync,
    startTerminalVerticalScrollbarDrag,
    stopTerminalVerticalScrollbarDrag,
    syncTerminalVerticalScrollbarDrag,
    terminalVerticalScrollbarRef,
    terminalVerticalScrollbarThumbRef,
  } = useTerminalVerticalScrollbarController({ containerRef, terminalRef });
  // 行号栏容器与逐行行数据、时间戳追踪状态；追踪状态随会话切换重置。
  const terminalGutterRef = useRef<HTMLDivElement | null>(null);
  const terminalGutterFrameRef = useRef<number | null>(null);
  const terminalGutterWidthRef = useRef(0);
  // 按注册顺序保存逻辑行 marker 与稳定行号；同一 buffer 行被 ANSI 控制序列覆盖时不重复登记。
  const terminalGutterMarkersRef = useRef<TerminalGutterMarkerEntry[]>([]);
  // 缓存重放期间先按重放顺序建立临时编号，完成后再与会话累计编号从末端对齐。
  const terminalGutterReplayActiveRef = useRef(false);
  const terminalGutterReplayNextLogicalNumberRef = useRef(1);
  const terminalReplayGenerationRef = useRef(0);
  const terminalActiveReplayRef = useRef<TerminalReplayState | null>(null);
  const terminalReplayDeferredOutputRef = useRef<TerminalReplayDeferredOutput | null>(null);
  const terminalReplayInputBlockedRef = useRef(false);
  const onTerminalDataRef = useRef(onTerminalData);
  const sessionRef = useRef<TerminalSession | undefined>(session);
  const resizeFrameRef = useRef<number | null>(null);
  // 追踪远端最近一次 DECTCEM 是否把光标设为隐藏,配合空闲看门狗做悬空隐藏光标的自愈。
  const terminalRemoteCursorHiddenRef = useRef(false);
  // 程序是否通过 ?1007h 主动要求“备用屏滚轮转方向键”（Codex 的全屏记录页依赖它翻页）。
  const terminalAlternateScrollRequestedRef = useRef(false);
  const terminalCursorRecoveryTimerRef = useRef<number | null>(null);
  const terminalImeCompositionFrameRef = useRef<number | null>(null);
  const terminalImeComposingRef = useRef(false);
  const terminalPromptRowCacheRef = useRef<TerminalPromptRowCache | null>(null);
  const lastLocalTerminalInputAtRef = useRef(0);
  const terminalLocalInputEditingRef = useRef(false);
  // 记录尚未解析完的 xterm 异步写入数量，供 ConPTY 缩放同步区分“空闲立即回正”与“流式屏障回正”。
  const pendingTerminalWritesRef = useRef(0);
  const remoteTerminalSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const pendingFocusSessionIdRef = useRef<string | null>(session?.id ?? null);
  const terminalLineWrapMode = settings.terminalLineWrapMode ?? 'wrap';
  const isAiAgentTerminalSession = useMemo(
    () => isTerminalAiAgentSession(session),
    [session?.kind, session?.localCommand, session?.title],
  );
  const hideLocalCursorForSession = useMemo(
    () => shouldHideLocalTerminalCursor(session),
    [session?.kind, session?.localCommand, session?.title],
  );
  const useManagedCursorForSession = useMemo(
    () => shouldUseManagedTerminalCursor(session),
    [session?.kind, session?.localCommand, session?.title],
  );
  const useBarCursorForSession = useMemo(
    () => shouldUseBarTerminalCursor(session),
    [session?.kind, session?.localCommand, session?.title],
  );
  const useSoftDarkBlocksForSession = useMemo(
    () => shouldUseSoftDarkBlocks(session),
    [session?.kind, session?.localCommand, session?.title],
  );
  const minimumContrastRatioForSession = useMemo(
    () => resolveTerminalMinimumContrastRatio(session),
    [session?.kind, session?.localCommand, session?.title],
  );
  const anchorImeToPromptForSession = useMemo(
    () => shouldAnchorTerminalImeToPrompt(session),
    [session?.kind, session?.localCommand, session?.title],
  );
  // 启动命令识别不出 Claude 时（Shell 内手敲、npx/pwsh 包裹、SSH 到远端再运行）的运行时兜底开关。
  const terminalClaudeInputFrameDetectedRef = useRef(false);
  // 本地终端（包含纯 Shell 与 AI TUI）必须始终按可视宽度自动换行；长行展示设置只影响 SSH 会话。
  const effectiveTerminalLineWrapMode: AppSettings['terminalLineWrapMode'] = session?.kind === 'local' ? 'wrap' : terminalLineWrapMode;
  const terminalScrollbackRows = isAiAgentTerminalSession ? terminalAiAgentScrollbackRows : terminalDefaultScrollbackRows;
  const terminalLineWrapModeRef = useRef<AppSettings['terminalLineWrapMode']>(effectiveTerminalLineWrapMode);
  const terminalScrollbackRowsRef = useRef(terminalScrollbackRows);
  const terminalMinimumContrastRatioRef = useRef(minimumContrastRatioForSession);
  const isAiAgentTerminalSessionRef = useRef(isAiAgentTerminalSession);
  const hideLocalCursorForSessionRef = useRef(hideLocalCursorForSession);
  const useManagedCursorForSessionRef = useRef(useManagedCursorForSession);
  const useBarCursorForSessionRef = useRef(useBarCursorForSession);
  // 细竖线 / Codex 托管光标上次绘制的位置；位置变化时重启闪烁动画，保证输入/移动光标期间始终先亮起。
  const terminalBarCursorPositionKeyRef = useRef('');
  const anchorImeToPromptForSessionRef = useRef(anchorImeToPromptForSession);
  const terminalMatchSelectionRef = useRef(settings.terminalMatchSelection ?? true);
  const terminalCommandInputHighlightRef = useRef(settings.terminalCommandInputHighlight ?? true);
  const terminalCommandInputBoldRef = useRef(settings.terminalCommandInputBold ?? true);
  const terminalCommandInputColorRef = useRef(settings.terminalCommandInputColor);
  // 命令输入颜色按终端实际底色解析；在帧回调中调用，届时各 ref 都已是最新值。
  const resolveCurrentTerminalPromptInputColors = () => resolveTerminalPromptInputColors(
    terminalBackgroundColorRef.current,
    isDarkThemeRef.current,
    terminalCommandInputColorRef.current,
  );
  // 命令式覆盖层从 ref 读取当前主题，避免终端实例的一次性事件回调持有挂载时的旧配色。
  const terminalPromptHighlightColorsRef = useRef(
    settings.themeMode === 'dark' ? terminalPromptHighlightDarkColors : terminalPromptHighlightLightColors,
  );
  const isDarkThemeRef = useRef(settings.themeMode === 'dark');
  // 三类终端高亮共享缓冲区测量和选区快照，由一个渲染域控制器保证重排与销毁顺序一致。
  const {
    captureTerminalSelectionSnapshot,
    clearTerminalMatchOverlay,
    clearTerminalPromptHighlights,
    clearTerminalSelectionSnapshot,
    disposeTerminalHighlightController,
    reconcileTerminalSelectionDragState,
    resolveTerminalSelectionSnapshot,
    scheduleTerminalMatchHighlightRefresh,
    scheduleTerminalPromptHighlightRefresh,
    scheduleTerminalSelectionOverlaySync,
    startTerminalSelectionDragSync,
    stopTerminalSelectionDragSync,
    syncTerminalAuxiliaryLayerSizes,
    syncTerminalSelectionOverlay,
    terminalMatchOverlayRef,
    searchResultsRef,
    terminalPromptHighlightOverlayRef,
    terminalSelectionOverlayRef,
    terminalSelectionRestoreActiveRef,
    verifyTerminalSelectionDragPointerState,
    terminalPromptInputRowsRef,
  } = useTerminalHighlightController({
    containerRef,
    isAiAgentTerminalSessionRef,
    isDarkThemeRef,
    // 以下回调在帧回调中才执行，届时引用的 ref 与行号栏控制器都已初始化。
    isTerminalGutterVisible: () => Boolean(sessionRef.current)
      && sessionRef.current?.kind !== 'local'
      && (gutterShowLineNumberRef.current || gutterShowTimestampRef.current),
    onTerminalPromptInputRowsChange: () => scheduleTerminalGutterSync(),
    resolveTerminalPromptInputColors: resolveCurrentTerminalPromptInputColors,
    sessionRef,
    terminalCommandInputHighlightRef,
    terminalCommandInputBoldRef,
    terminalMatchSelectionRef,
    terminalPromptHighlightColorsRef,
    terminalRef,
    terminalVerticalScrollbarRef,
  });
  // 行号栏两个开关缓存进 ref，命令式同步逻辑读取时无需依赖闭包中的最新 props。
  const gutterShowLineNumber = settings.terminalGutterShowLineNumber !== false;
  const gutterShowTimestamp = settings.terminalGutterShowTimestamp !== false;
  const gutterShowLineNumberRef = useRef(gutterShowLineNumber);
  const gutterShowTimestampRef = useRef(gutterShowTimestamp);
  const terminalFontSizeRef = useRef(settings.shellFontSize);
  const terminalTheme = useMemo(
    () => buildTerminalTheme(settings, {
      softenDarkBlocks: useSoftDarkBlocksForSession,
    }),
    [
      settings.terminalBackground,
      settings.terminalForeground,
      settings.themeMode,
      useSoftDarkBlocksForSession,
    ],
  );
  const terminalThemeRef = useRef(terminalTheme);
  // 记录 xterm 当前真实光标色；TUI 可通过 OSC 12 覆盖主题值，低对比兜底必须使用协议生效后的颜色。
  const terminalCursorColorRef = useRef<TerminalRgbColor | undefined>(parseTerminalRgbColor(terminalTheme.cursor));
  // 外层容器的实际背景色：跟随主题自动切换，xterm canvas 始终透明以便选区覆盖层透出。
  const terminalBackgroundColor = useMemo(
    () => resolveTerminalColors(settings).background,
    [settings.terminalBackground, settings.themeMode],
  );
  const terminalBackgroundColorRef = useRef(terminalBackgroundColor);
  // 背景图由外层分屏网格统一绘制（所有格子与标签栏共用一张），终端自身在有背景图时让底色透明。
  const hasBackgroundImage = Boolean(settings.backgroundImage?.trim());
  const terminalFontFamily = useMemo(
    () => buildTerminalFontFamily(
      settings.shellLatinFontFamily ?? settings.shellFontFamily,
      settings.shellCjkFontFamily ?? settings.shellFontFamily,
    ),
    [settings.shellCjkFontFamily, settings.shellFontFamily, settings.shellLatinFontFamily, fontPackStatus],
  );
  terminalLineWrapModeRef.current = effectiveTerminalLineWrapMode;
  terminalScrollbackRowsRef.current = terminalScrollbackRows;
  terminalMinimumContrastRatioRef.current = minimumContrastRatioForSession;
  terminalThemeRef.current = terminalTheme;
  terminalBackgroundColorRef.current = terminalBackgroundColor;
  isAiAgentTerminalSessionRef.current = isAiAgentTerminalSession;
  hideLocalCursorForSessionRef.current = hideLocalCursorForSession;
  useManagedCursorForSessionRef.current = useManagedCursorForSession;
  useBarCursorForSessionRef.current = useBarCursorForSession;
  anchorImeToPromptForSessionRef.current = anchorImeToPromptForSession;
  terminalMatchSelectionRef.current = settings.terminalMatchSelection ?? true;
  terminalCommandInputHighlightRef.current = settings.terminalCommandInputHighlight ?? true;
  terminalCommandInputBoldRef.current = settings.terminalCommandInputBold ?? true;
  terminalCommandInputColorRef.current = settings.terminalCommandInputColor;
  terminalPromptHighlightColorsRef.current = settings.themeMode === 'dark'
    ? terminalPromptHighlightDarkColors
    : terminalPromptHighlightLightColors;
  isDarkThemeRef.current = settings.themeMode === 'dark';
  gutterShowLineNumberRef.current = gutterShowLineNumber;
  gutterShowTimestampRef.current = gutterShowTimestamp;
  terminalFontSizeRef.current = settings.shellFontSize;
  sessionVisibleRef.current = isVisible;

  useEffect(() => {
    onTerminalDataRef.current = onTerminalData;
  }, [onTerminalData]);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  // 终端焦点恢复只面向可输入会话，避免关闭或异常会话重新抢占页面焦点。
  const focusTerminalInput = () => {
    const terminal = terminalRef.current;
    if (
      !terminal
      || !sessionVisibleRef.current
      || terminalActiveReplayRef.current
      || terminalReplayInputBlockedRef.current
      || !canAcceptTerminalInput(sessionRef.current)
    ) {
      return;
    }

    terminal.focus();
  };

  // 点击顶部会话标签后先记住目标会话，等 SSH 从 connecting 进入可输入状态时再把焦点交回 xterm。
  const focusPendingTerminalInput = () => {
    const targetSessionId = pendingFocusSessionIdRef.current;
    if (
      terminalActiveReplayRef.current
      || terminalReplayInputBlockedRef.current
      || !targetSessionId
      || sessionRef.current?.id !== targetSessionId
      || !canAcceptTerminalInput(sessionRef.current)
    ) {
      return;
    }

    pendingFocusSessionIdRef.current = null;
    focusTerminalInput();
  };

  // 重放期间除协议自动回复外禁止真实用户输入；移出 Tab 顺序可避免隐藏 textarea 被意外聚焦并上报焦点协议。
  const setTerminalReplayInputBlocked = (blocked: boolean) => {
    terminalReplayInputBlockedRef.current = blocked;
    const textarea = terminalRef.current?.element?.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea');
    if (textarea) {
      textarea.tabIndex = blocked || !sessionVisibleRef.current ? -1 : 0;
    }
  };

  // 自绘型 TUI 与 Codex 托管模式都在协议层隐藏 xterm 原生光标；其它程序的显隐仍由标准终端协议接管。
  const syncLocalCursorVisibility = () => {
    const terminal = terminalRef.current;
    if (!terminal || !canAcceptTerminalInput(sessionRef.current)) {
      return;
    }

    if (hideLocalCursorForSessionRef.current || useManagedCursorForSessionRef.current) {
      terminal.write(terminalCursorHideSequence);
    }
  };

  // Claude 自绘输入框时真实 xterm cursor 可能停在状态栏；从可见输入行解析中文输入法锚点。
  const resolveTerminalPromptAnchor = (): TerminalPromptAnchor | undefined => {
    const terminal = terminalRef.current;
    const container = containerRef.current;
    const screen = terminal?.element?.querySelector<HTMLElement>('.xterm-screen');
    if (!terminal || !container || !screen || terminal.cols <= 0 || terminal.rows <= 0) {
      return undefined;
    }

    const buffer = terminal.buffer.active;
    const firstVisibleRow = buffer.viewportY;
    const lastVisibleRow = Math.min(buffer.length - 1, firstVisibleRow + terminal.rows - 1);
    // 启动命令能识别出 Claude 时直接启用；否则复用 IME 入口按画面结构探测出的运行时结果，
    // 覆盖在已打开 Shell 内手敲、经 npx/pwsh 包裹、以及 SSH 到远端再运行 Claude 的情况。
    const anchorImeToPrompt = anchorImeToPromptForSessionRef.current
      || terminalClaudeInputFrameDetectedRef.current;
    // Claude 在侧栏展开、窗口 resize 或启动期重排后，输入框可能停在视口上半部；专用会话扫描整个可见区。
    // 默认分支仍限制在底部，避免未来复用此解析器时把历史回答里的提示符误判为输入行。
    const promptSearchStartRow = anchorImeToPrompt
      ? firstVisibleRow
      : Math.max(firstVisibleRow, lastVisibleRow - terminalPromptSearchRows + 1);

    // Claude 新版在首词提交后可能连提示符也一起擦掉；上下输入框边线可为无提示符行提供可信结构锚点。
    const promptBorderRowCache = new Map<number, boolean>();
    const isPromptBorderRow = (row: number) => {
      const cached = promptBorderRowCache.get(row);
      if (cached !== undefined) {
        return cached;
      }
      const text = buffer.getLine(row)?.translateToString(true).replace(/\s/g, '') ?? '';
      const isBorder = text.length >= terminalPromptBorderMinCharacters && /^[─━═-]+$/.test(text);
      // 全视口扫描会反复检查邻近行；单次解析内缓存结果，避免每个候选行重复翻译整条 xterm buffer。
      promptBorderRowCache.set(row, isBorder);
      return isBorder;
    };
    const isFramedFallbackPrompt = (row: number) => {
      let hasUpperBorder = false;
      let hasLowerBorder = false;
      // 上边框必须紧贴：Claude 的 spinner 行与输入框之间只隔一条边线，放宽搜索距离会让 spinner 行也算被框住。
      for (
        let candidate = row - 1;
        candidate >= Math.max(promptSearchStartRow, row - terminalPromptUpperBorderSearchDistanceRows);
        candidate -= 1
      ) {
        if (isPromptBorderRow(candidate)) {
          hasUpperBorder = true;
          break;
        }
      }
      for (
        let candidate = row + 1;
        candidate <= Math.min(lastVisibleRow, row + terminalPromptBorderSearchDistanceRows);
        candidate += 1
      ) {
        if (isPromptBorderRow(candidate)) {
          hasLowerBorder = true;
          break;
        }
      }
      return hasUpperBorder && hasLowerBorder;
    };

    // 缓存行必须重新校验后才能复用：Claude 追加输出会把输入框整体下移，旧的绝对行号可能已指向别的内容。
    const resolveUsableCachedPromptRow = () => {
      const cachedPrompt = terminalPromptRowCacheRef.current;
      if (!cachedPrompt || cachedPrompt.sessionId !== sessionRef.current?.id) {
        return -1;
      }
      const cachedLine = buffer.getLine(cachedPrompt.row);
      if (
        !cachedLine
        || !isPromptLogicalLineStart(cachedPrompt.row)
        || cachedPrompt.row < firstVisibleRow
        || cachedPrompt.row > lastVisibleRow
        || isPromptBorderRow(cachedPrompt.row)
        || isTerminalNonPromptRowText(cachedLine.translateToString(true) ?? '')
      ) {
        return -1;
      }
      return cachedPrompt.row;
    };

    // ConPTY 重绘时会把铺满整行的留白行（如 Codex 输入区上方的底色行）直接写满让其自动折行，
    // 导致紧随其后的 `›` 行被标记为软换行续行。前一物理行全空白时不可能是真实输入的续行，仍视为独立行。
    const isPromptLogicalLineStart = (row: number) => {
      const line = buffer.getLine(row);
      if (!line?.isWrapped) {
        return true;
      }
      return !(buffer.getLine(row - 1)?.translateToString(true).trim());
    };

    // 带提示符的行永远优先于无提示符兜底；两者在同一轮循环里并列时，自底向上会让更靠下的兜底行先胜出。
    const findPromptStartRow = () => {
      for (let row = lastVisibleRow; row >= promptSearchStartRow; row -= 1) {
        const line = buffer.getLine(row);
        // 边线本身不能充当输入行；多段分隔线相邻时否则可能把中间边线误判成被框住的内容。
        if (!line || !isPromptLogicalLineStart(row) || isPromptBorderRow(row)) {
          continue;
        }
        const trimmedText = (line.translateToString(true) ?? '').trimStart();
        if (terminalPromptGlyphs.some((glyph) => trimmedText.startsWith(glyph))) {
          // 只有真提示符行可信到能写进缓存；兜底命中的行不写，避免错误行污染后续帧。
          if (anchorImeToPrompt && sessionRef.current?.id) {
            terminalPromptRowCacheRef.current = { sessionId: sessionRef.current.id, row };
          }
          return row;
        }
      }

      if (!anchorImeToPrompt) {
        return -1;
      }

      // 组合输入期间提示符已消失时，优先沿用上一条可信输入行：agent 的流式输出不应把候选框挪到别处。
      // 放在提示符扫描之后，是因为提示符行始终比缓存更可信（输入框可能已被新输出整体下移）。
      if (terminalImeComposingRef.current) {
        const frozenRow = resolveUsableCachedPromptRow();
        if (frozenRow >= 0) {
          return frozenRow;
        }
      }

      // Claude 新版在首词提交后可能连提示符也一起擦掉；此时才退回“被上下边线框住”的结构锚点。
      for (let row = lastVisibleRow; row >= promptSearchStartRow; row -= 1) {
        const line = buffer.getLine(row);
        if (!line || !isPromptLogicalLineStart(row) || isPromptBorderRow(row)) {
          continue;
        }
        // spinner、token 计数和快捷键状态栏同样被边线夹住，必须显式排除后才能作为锚点。
        if (isTerminalNonPromptRowText(line.translateToString(true) ?? '')) {
          continue;
        }
        if (isFramedFallbackPrompt(row)) {
          return row;
        }
      }
      return -1;
    };

    // 首个中文词提交后 Claude 可能擦掉提示符；两轮扫描都落空时复用上一条可信输入行并重新测量当前列。
    const resolvePromptStartRow = () => {
      const scannedRow = findPromptStartRow();
      if (scannedRow >= 0 || !anchorImeToPrompt) {
        return scannedRow;
      }

      const cachedRow = resolveUsableCachedPromptRow();
      if (cachedRow < 0) {
        terminalPromptRowCacheRef.current = null;
      }
      return cachedRow;
    };

    const promptStartRow = resolvePromptStartRow();
    if (promptStartRow < firstVisibleRow) {
      return undefined;
    }

    // 输入行的最后一个软换行物理行；无反色光标时退回这一行的行末内容列。
    let promptEndRow = promptStartRow;
    // ConPTY 会把铺满整行底色的输入行写满后自动折行，下方的空白留白行也会被标成续行；
    // 只有带内容、或真实光标正停在上面的续行才属于输入内容，否则输入区会被多算一行。
    const absoluteCursorRow = buffer.baseY + buffer.cursorY;
    const isPromptContinuationRow = (row: number) => {
      const line = buffer.getLine(row);
      return Boolean(line?.isWrapped)
        && (row === absoluteCursorRow || Boolean(line?.translateToString(true).trim()));
    };
    while (promptEndRow < lastVisibleRow && isPromptContinuationRow(promptEndRow + 1)) {
      promptEndRow += 1;
    }

    // 优先在整条软换行组内定位 Claude 自绘的反色光标块：光标移到行中间/靠上的续行时，
    // 候选窗才能跟随真实光标列，而不是笼统停在最后一行的行末。
    let promptRow = promptEndRow;
    let promptColumn = -1;
    for (let row = promptStartRow; row <= promptEndRow; row += 1) {
      const line = buffer.getLine(row);
      if (!line) {
        continue;
      }
      // `›` 提示符及其后空格有时自带反色；从提示符之后起扫，避免候选框被吸到行首而非真实光标处。
      const promptGlyphEndColumn = row === promptStartRow
        ? measureTerminalPromptGlyphEndColumn(line, terminal.cols)
        : 0;
      const inverseCursorColumn = findTerminalInverseCursorColumn(line, terminal.cols, promptGlyphEndColumn);
      if (inverseCursorColumn >= 0) {
        promptRow = row;
        promptColumn = inverseCursorColumn;
        break;
      }
    }

    // 未找到反色光标（例如光标停在行尾空白处）时，退回最后一物理行的行末内容列。
    if (promptColumn < 0) {
      const promptEndLine = buffer.getLine(promptEndRow);
      promptColumn = promptEndLine ? measureTerminalBufferLineContentColumns(promptEndLine, terminal.cols) : 0;
    }
    promptColumn = Math.min(terminal.cols - 1, Math.max(0, promptColumn));

    const screenRect = screen.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const cellWidth = screenRect.width / terminal.cols;
    const cellHeight = screenRect.height / terminal.rows;
    const screenLeft = promptColumn * cellWidth;
    const screenTop = (promptRow - firstVisibleRow) * cellHeight;
    return {
      row: promptRow,
      column: promptColumn,
      promptStartRow,
      promptEndRow,
      screenLeft,
      screenTop,
      containerLeft: screenRect.left - containerRect.left + container.scrollLeft + screenLeft,
      containerTop: screenRect.top - containerRect.top + container.scrollTop + screenTop,
      cellWidth,
      cellHeight,
    };
  };

  // 清除 CSS 级 IME 锁定；提交/切换会话时同时丢弃旧输入行，普通重绘失败则只撤销当前视觉锁定。
  const clearTerminalImePromptAnchor = (clearCachedRow = true) => {
    if (clearCachedRow) {
      terminalPromptRowCacheRef.current = null;
    }
    const terminalElement = terminalRef.current?.element;
    if (!terminalElement) {
      return;
    }
    terminalElement.classList.remove('is-claude-ime-prompt-anchored');
    for (const element of resolveTerminalImeAnchorElements(terminalElement)) {
      for (const property of terminalImeAnchorProperties) {
        element.style.removeProperty(property);
      }
    }
  };

  // 锚点变量只写到 textarea 与组词视图本身：写在 .xterm 根上时，变量每变一次（每次按键列号都会变）
  // 都会让整棵 xterm DOM 渲染行重算继承样式，长对话铺满彩色 span 后输入和移动光标会明显发顿。
  const resolveTerminalImeAnchorElements = (terminalElement: HTMLElement) => [
    terminalElement.querySelector<HTMLElement>('.xterm-helper-textarea'),
    terminalElement.querySelector<HTMLElement>('.composition-view'),
  ].filter((element): element is HTMLElement => Boolean(element));

  // 值未变化时跳过写入，避免无意义的样式失效。
  const setTerminalImeAnchorProperty = (element: HTMLElement, property: string, value: string) => {
    if (element.style.getPropertyValue(property) !== value) {
      element.style.setProperty(property, value);
    }
  };

  // 输入法候选框跟随隐藏 textarea；CSS 变量配合 !important 锁住坐标，阻止 xterm 的真实状态栏 cursor 抢回位置。
  const syncTerminalImeCompositionAnchor = () => {
    const terminal = terminalRef.current;
    // 启动命令识别不出 Claude 时（Shell 内手敲、npx/pwsh 包裹、SSH 远端运行）按画面结构探测。
    // 每帧重新判定，这样用户退出 Claude 回到 Shell 后锚定会自动失效，不会继续接管普通提示符；
    // 但组词进行中不重新探测：Claude 重绘中途可能短暂缺少完整边框，否则候选框会中途弹回原生位置。
    if (!anchorImeToPromptForSessionRef.current) {
      const canDetect = Boolean(terminal)
        && (terminal?.rows ?? 0) > 0
        && canAcceptTerminalInput(sessionRef.current);
      if (!canDetect) {
        terminalClaudeInputFrameDetectedRef.current = false;
      } else if (!terminalImeComposingRef.current && terminal) {
        const buffer = terminal.buffer.active;
        const firstVisibleRow = buffer.viewportY;
        terminalClaudeInputFrameDetectedRef.current = detectTerminalClaudeInputFrame(
          (row) => buffer.getLine(row)?.translateToString(true),
          firstVisibleRow,
          Math.min(buffer.length - 1, firstVisibleRow + terminal.rows - 1),
        );
      }
    }

    // 普通 Shell 的 `❯` 提示符不能被锚定接管，否则会把候选框钉在命令行行首而不是跟随光标。
    if (!anchorImeToPromptForSessionRef.current && !terminalClaudeInputFrameDetectedRef.current) {
      clearTerminalImePromptAnchor();
      return;
    }

    const textarea = terminal?.element?.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea');
    const compositionView = terminal?.element?.querySelector<HTMLElement>('.composition-view');
    const anchor = resolveTerminalPromptAnchor();
    if (!terminal || !terminal.element || !textarea || !compositionView || !anchor) {
      clearTerminalImePromptAnchor(false);
      return;
    }

    const left = `${anchor.screenLeft}px`;
    const top = `${anchor.screenTop}px`;
    const height = `${anchor.cellHeight}px`;
    const compositionWidth = terminalImeComposingRef.current
      ? compositionView.getBoundingClientRect().width
      : 0;
    const width = `${Math.max(anchor.cellWidth, compositionWidth || 1)}px`;
    for (const element of [textarea, compositionView]) {
      setTerminalImeAnchorProperty(element, '--terminal-ime-anchor-left', left);
      setTerminalImeAnchorProperty(element, '--terminal-ime-anchor-top', top);
      setTerminalImeAnchorProperty(element, '--terminal-ime-anchor-width', width);
      setTerminalImeAnchorProperty(element, '--terminal-ime-anchor-height', height);
    }
    if (!terminal.element.classList.contains('is-claude-ime-prompt-anchored')) {
      terminal.element.classList.add('is-claude-ime-prompt-anchored');
    }
    const compositionFontFamily = terminal.options.fontFamily ?? terminalFontFamily;
    const compositionFontSize = `${terminal.options.fontSize ?? settings.shellFontSize}px`;
    if (compositionView.style.fontFamily !== compositionFontFamily) {
      compositionView.style.fontFamily = compositionFontFamily;
    }
    if (compositionView.style.fontSize !== compositionFontSize) {
      compositionView.style.fontSize = compositionFontSize;
    }
  };

  const scheduleTerminalImeCompositionAnchorSync = () => {
    if (terminalImeCompositionFrameRef.current !== null) {
      return;
    }

    terminalImeCompositionFrameRef.current = window.requestAnimationFrame(() => {
      terminalImeCompositionFrameRef.current = null;
      syncTerminalImeCompositionAnchor();
    });
  };

  const hideTerminalContrastCursor = () => {
    const cursor = terminalContrastCursorRef.current;
    if (cursor) {
      cursor.style.display = 'none';
    }
  };

  // 所有 TUI 都以 xterm 的真实 buffer cursor 为唯一位置来源；Codex 额外过滤输入区外的重绘中间坐标。
  const syncTerminalContrastCursor = () => {
    const terminal = terminalRef.current;
    const container = containerRef.current;
    const cursor = terminalContrastCursorRef.current;
    const screen = terminal?.element?.querySelector<HTMLElement>('.xterm-screen');
    const useManagedCursor = useManagedCursorForSessionRef.current;
    const terminalHasFocus = Boolean(terminal?.element?.classList.contains('focus'));
    if (
      !terminal ||
      !container ||
      !cursor ||
      !screen ||
      !canAcceptTerminalInput(sessionRef.current) ||
      hideLocalCursorForSessionRef.current ||
      (!useManagedCursor && terminalRemoteCursorHiddenRef.current) ||
      (useManagedCursor && terminalManagedCursorSuppressedRef.current) ||
      !terminalHasFocus ||
      terminal.cols <= 0 ||
      terminal.rows <= 0
    ) {
      hideTerminalContrastCursor();
      return;
    }

    const buffer = terminal.buffer.active;
    const absoluteCursorRow = buffer.baseY + buffer.cursorY;
    const visibleCursorRow = absoluteCursorRow - buffer.viewportY;
    if (visibleCursorRow < 0 || visibleCursorRow >= terminal.rows) {
      hideTerminalContrastCursor();
      return;
    }

    // Codex 绘制状态栏时 buffer cursor 会短暂落到状态栏末尾；输入框仍存在时持续隐藏原生层，
    // 只有最终 cursor 回到提示符及其软换行组内才显示替代光标，从根源上消除中间帧闪烁。
    const promptAnchor = useManagedCursor ? resolveTerminalPromptAnchor() : undefined;
    if (
      useManagedCursor &&
      (!promptAnchor || absoluteCursorRow < promptAnchor.promptStartRow || absoluteCursorRow > promptAnchor.promptEndRow)
    ) {
      hideTerminalContrastCursor();
      return;
    }

    const cursorColumn = Math.min(Math.max(buffer.cursorX, 0), terminal.cols - 1);
    const line = buffer.getLine(absoluteCursorRow);
    const cursorCell = line?.getCell(cursorColumn);
    const background = resolveTerminalCellVisualBackgroundRgb(
      cursorCell,
      terminalThemeRef.current,
      terminalBackgroundColorRef.current,
    );
    const nativeCursorColor = terminalCursorColorRef.current;
    // 细竖线模式下原生光标已被 CSS 隐藏，宿主层必须常驻绘制，不能按对比度达标而退出。
    const useBarCursor = useBarCursorForSessionRef.current;
    if (
      !useManagedCursor &&
      !useBarCursor &&
      background &&
      nativeCursorColor &&
      resolveTerminalColorContrastRatio(background, nativeCursorColor) >= terminalCursorMinimumContrastRatio
    ) {
      hideTerminalContrastCursor();
      return;
    }

    const screenRect = screen.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const cellWidth = screenRect.width / terminal.cols;
    const cellHeight = screenRect.height / terminal.rows;
    if (cellWidth <= 0 || cellHeight <= 0) {
      hideTerminalContrastCursor();
      return;
    }

    const blackCursor: TerminalRgbColor = { red: 17, green: 24, blue: 39 };
    const whiteCursor: TerminalRgbColor = { red: 248, green: 250, blue: 252 };
    const useDarkCursor = !background || resolveTerminalColorContrastRatio(background, blackCursor)
      >= resolveTerminalColorContrastRatio(background, whiteCursor);
    const cursorColor = useDarkCursor ? '#111827' : '#f8fafc';
    const outlineColor = useDarkCursor ? 'rgba(248, 250, 252, 0.9)' : 'rgba(17, 24, 39, 0.9)';
    const cursorWidth = Math.max(2, Math.min(3, cellWidth * 0.18));
    // 下限保证小字号下光标仍可见，但绝不超过行高本身，否则会溢出到相邻行。
    const cursorHeight = Math.max(Math.min(10, cellHeight), cellHeight * 0.78);
    const cursorLeft = screenRect.left - containerRect.left + container.scrollLeft + cursorColumn * cellWidth;
    const cursorTop = screenRect.top - containerRect.top + container.scrollTop + visibleCursorRow * cellHeight;
    const maxLeft = Math.max(0, container.scrollWidth - cursorWidth);

    cursor.style.display = 'block';
    cursor.style.left = `${Math.min(cursorLeft, maxLeft)}px`;
    cursor.style.top = `${cursorTop + (cellHeight - cursorHeight) / 2}px`;
    cursor.style.width = `${cursorWidth}px`;
    cursor.style.height = `${cursorHeight}px`;
    cursor.style.background = cursorColor;
    cursor.style.boxShadow = `0 0 0 1px ${outlineColor}`;

    // 光标换位时重置闪烁相位：连续打字或方向键移动时竖线保持常亮，停下后才恢复闪烁。
    const positionKey = `${absoluteCursorRow}:${cursorColumn}`;
    if ((useBarCursor || useManagedCursor) && positionKey !== terminalBarCursorPositionKeyRef.current) {
      terminalBarCursorPositionKeyRef.current = positionKey;
      // 在两套相同的关键帧之间轮换：动画名变化即从第一帧重播，无需读取 offsetWidth 强制同步布局
      // （DOM 渲染器下每次移动光标都整页回流，是连续按方向键时发顿的来源之一）。
      cursor.classList.toggle('is-blink-phase-alt');
    }
  };

  const hideTerminalManagedInputFrame = () => {
    const frame = terminalManagedInputFrameRef.current;
    if (frame) {
      frame.style.display = 'none';
    }
  };

  // Codex 输入区只靠极淡底色区分，叠加背景图后几乎看不出边界；宿主按提示符行组补画上下边线。
  // 与光标不同，边框不受焦点和输出抑制影响，只要输入区在可视范围内就常驻。
  const syncTerminalManagedInputFrame = () => {
    const terminal = terminalRef.current;
    const container = containerRef.current;
    const screen = terminal?.element?.querySelector<HTMLElement>('.xterm-screen');
    if (
      !terminal
      || !container
      || !screen
      || !useManagedCursorForSessionRef.current
      || !canAcceptTerminalInput(sessionRef.current)
      || terminal.cols <= 0
      || terminal.rows <= 0
    ) {
      hideTerminalManagedInputFrame();
      return;
    }

    const promptAnchor = resolveTerminalPromptAnchor();
    const buffer = terminal.buffer.active;
    const promptLine = promptAnchor ? buffer.getLine(promptAnchor.promptStartRow) : undefined;
    if (!promptAnchor || !promptLine) {
      hideTerminalManagedInputFrame();
      return;
    }
    // Codex 的选项菜单同样以 `›` 开头但整行反色；只框真正的输入区，菜单高亮行不能被误判。
    for (let column = 0; column < terminal.cols; column += 1) {
      const cell = promptLine.getCell(column);
      if (cell && cell.getChars().trim()) {
        if (cell.isInverse()) {
          hideTerminalManagedInputFrame();
          return;
        }
        break;
      }
    }

    const frame = terminalManagedInputFrameRef.current;
    if (!frame) {
      return;
    }
    const screenRect = screen.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const { cellHeight } = promptAnchor;
    const firstVisibleRow = buffer.viewportY;
    // 上下各留半行，让边线落在 Codex 输入区自带的留白行里，不压住提示文字。
    const frameTop = screenRect.top - containerRect.top + container.scrollTop
      + (promptAnchor.promptStartRow - firstVisibleRow - 0.5) * cellHeight;
    const frameHeight = (promptAnchor.promptEndRow - promptAnchor.promptStartRow + 2) * cellHeight;
    frame.style.display = 'block';
    frame.style.left = `${screenRect.left - containerRect.left + container.scrollLeft}px`;
    frame.style.top = `${frameTop}px`;
    frame.style.width = `${screenRect.width}px`;
    frame.style.height = `${frameHeight}px`;
  };

  const scheduleTerminalContrastCursorSync = () => {
    if (terminalContrastCursorFrameRef.current !== null) {
      return;
    }

    terminalContrastCursorFrameRef.current = window.requestAnimationFrame(() => {
      terminalContrastCursorFrameRef.current = null;
      syncTerminalContrastCursor();
      syncTerminalManagedInputFrame();
    });
  };

  // 重放结束或重新聚焦时，若 Codex 近期没有输出（没有待结算的 idle 定时器），画面已稳定，立即恢复光标；
  // 否则交给输出 idle 定时器结算。修复切回空闲 Codex 标签或点击终端后光标一直不出现的问题。
  const releaseTerminalManagedCursorWhenQuiet = () => {
    if (!useManagedCursorForSessionRef.current || terminalManagedCursorOutputIdleTimerRef.current !== null) {
      return;
    }
    terminalManagedCursorSuppressedRef.current = false;
    scheduleTerminalContrastCursorSync();
  };

  // 提交后立即暂停 Codex 光标；普通编辑、取消或方向键则开启短暂保护期，保证交互时光标即时可见。
  const updateTerminalManagedCursorForInput = (inputAction: 'submit' | 'cancel' | 'edit') => {
    if (!useManagedCursorForSessionRef.current) {
      return;
    }
    if (terminalManagedCursorOutputIdleTimerRef.current !== null) {
      window.clearTimeout(terminalManagedCursorOutputIdleTimerRef.current);
      terminalManagedCursorOutputIdleTimerRef.current = null;
    }
    terminalManagedCursorInputGraceUntilRef.current = inputAction === 'submit'
      ? 0
      : performance.now() + terminalManagedCursorInputGraceMs;
    terminalManagedCursorSuppressedRef.current = inputAction === 'submit';
    scheduleTerminalContrastCursorSync();
  };

  // Codex 流式帧持续到达时保持光标暂停；输出稳定后恢复输入区光标，空输入框无需等到首次按键才出现。
  const updateTerminalManagedCursorForOutput = () => {
    if (!useManagedCursorForSessionRef.current) {
      return;
    }
    if (terminalManagedCursorOutputIdleTimerRef.current !== null) {
      window.clearTimeout(terminalManagedCursorOutputIdleTimerRef.current);
    }
    if (performance.now() >= terminalManagedCursorInputGraceUntilRef.current) {
      terminalManagedCursorSuppressedRef.current = true;
      scheduleTerminalContrastCursorSync();
    }
    terminalManagedCursorOutputIdleTimerRef.current = window.setTimeout(() => {
      terminalManagedCursorOutputIdleTimerRef.current = null;
      if (!useManagedCursorForSessionRef.current) {
        return;
      }
      // 最后一帧稳定后由输入框锚点继续校验位置；这里只结束输出抑制，确保空提示行也能显示稳定光标。
      terminalManagedCursorSuppressedRef.current = false;
      terminalManagedCursorInputGraceUntilRef.current = 0;
      scheduleTerminalContrastCursorSync();
    }, terminalManagedCursorOutputIdleMs);
  };

  // 点击定位生成的方向键与键盘输入走同一写入通道；重放期或会话不可输入时拒绝发送。
  const sendTerminalPromptNavigationInput = (data: string) => {
    if (
      !canAcceptTerminalInput(sessionRef.current)
      || terminalActiveReplayRef.current
      || terminalImeComposingRef.current
    ) {
      return false;
    }
    lastLocalTerminalInputAtRef.current = performance.now();
    updateTerminalManagedCursorForInput('edit');
    onTerminalDataRef.current(data);
    scheduleTerminalContrastCursorSync();
    return true;
  };

  // Claude 类 TUI 的输入框点击定位：单击输入区即把光标移到点击处，交互与普通编辑框一致。
  const {
    cancelPendingPromptClick,
    disposeTerminalPromptClickController,
    handleTerminalPromptClickMouseDown,
    handleTerminalPromptClickMouseUp,
    notifyTerminalPromptClickOutput,
  } = useTerminalPromptClickController({
    terminalRef,
    isPromptClickEnabled: () => useBarCursorForSessionRef.current
      || anchorImeToPromptForSessionRef.current
      || terminalClaudeInputFrameDetectedRef.current,
    resolveTerminalPromptAnchor,
    sendTerminalInput: sendTerminalPromptNavigationInput,
  });

  // 右键菜单动作完成后延后一帧恢复焦点，确保 React 已经卸载菜单按钮。
  const restoreTerminalFocusAfterContextMenuAction = () => {
    // 右键菜单按钮会短暂拿走焦点；等待菜单卸载后再聚焦 xterm，避免复制/粘贴后键盘输入停在旧光标状态。
    window.requestAnimationFrame(() => {
      focusTerminalInput();
    });
  };

  // 会话切换或缓存重放前只回收 marker（定位信息），不触碰按会话持久保存的稳定行号与时间线。
  const {
    finishTerminalGutterReplay,
    registerTerminalGutterLine,
    resetTerminalGutterMarkers,
    scheduleTerminalGutterSync,
  } = useTerminalGutterController({
    containerRef,
    gutterShowLineNumberRef,
    gutterShowTimestampRef,
    scheduleTerminalSizeSync: () => scheduleTerminalSizeSyncRef.current(),
    sessionRef,
    terminalActiveReplayRef,
    terminalFontSizeRef,
    terminalGutterFrameRef,
    terminalGutterMarkersRef,
    terminalGutterRef,
    terminalGutterReplayActiveRef,
    terminalGutterReplayNextLogicalNumberRef,
    terminalGutterWidthRef,
    terminalPromptInputRowsRef,
    resolveTerminalPromptInputMarkColor: () => resolveCurrentTerminalPromptInputColors().mark,
    terminalRef,
    terminalScrollbackRowsRef,
  });

  // 本地键盘输入和粘贴会触发行编辑回显；记录时间后，后续短时间内的光标移动才允许自动横向跟随。
  const markLocalTerminalInputForCursorFollow = () => {
    lastLocalTerminalInputAtRef.current = performance.now();
  };

  // 只有主缓冲区承载 Shell 行编辑；alternate buffer 中的 top/vim/less 按键不能伪装成长命令输入。
  const isTerminalShellInputBufferActive = () =>
    terminalRef.current?.buffer.active.type === 'normal';

  // 远端程序定时刷新也会移动 xterm 光标；超过本地输入窗口后不再把它视为需要跟随的编辑光标。
  const hasRecentLocalTerminalInputForCursorFollow = () =>
    performance.now() - lastLocalTerminalInputAtRef.current <= terminalCursorFollowAfterInputMs;

  // 长行布局控制器集中维护按会话高水位、扩列证据和光标跟随帧；工作区只调用布局用例。
  const {
    applyTerminalLayoutSize,
    disposeTerminalLayoutController,
    resolveTerminalLayoutSize,
    scheduleTerminalCursorFollow,
    terminalHorizontalContentColsBySessionRef,
    terminalHorizontalContentColsRef,
    terminalHorizontalFullBufferMeasurePendingRef,
    terminalHorizontalOverflowEvidenceRef,
    terminalHorizontalPostShrinkCeilingRef,
  } = useTerminalLayoutController({
    containerRef,
    terminalHostRef,
    fitAddonRef,
    hasPendingTerminalWrites: () => pendingTerminalWritesRef.current > 0,
    hasRecentLocalTerminalInputForCursorFollow,
    scheduleTerminalSizeSync: () => scheduleTerminalSizeSyncRef.current(),
    sessionRef,
    setTerminalHasHorizontalOverflow,
    syncTerminalAuxiliaryLayerSizes,
    terminalActiveReplayRef,
    terminalLineWrapModeRef,
    terminalLocalInputEditingRef,
    terminalRef,
  });

  // 会话级渲染选项必须先于缓存重放生效，保证切换普通终端和 AI TUI 时滚屏历史策略一致。
  const applyTerminalSessionBehaviorOptions = () => {
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }

    // Codex 从启动加载起就完全托管光标，避免输入框尚未出现时 xterm 原生光标在重绘位置闪烁；切出后立即恢复。
    const useManagedCursor = useManagedCursorForSessionRef.current;
    const useBarCursor = useBarCursorForSessionRef.current;
    terminal.element?.classList.toggle('is-managed-tui-cursor-active', useManagedCursor);
    // Claude 等标准光标协议 TUI 同样隐藏原生方块，由宿主细竖线接管；显隐仍跟随程序的 ?25h/?25l。
    terminal.element?.classList.toggle('is-host-bar-cursor-active', useBarCursor);
    terminalContrastCursorRef.current?.classList.toggle('is-managed-tui-cursor', useManagedCursor);
    terminalContrastCursorRef.current?.classList.toggle('is-bar-cursor', useBarCursor);
    terminalBarCursorPositionKeyRef.current = '';
    // xterm 会动态注入光标动画，不能只靠外层 CSS 隐藏；渲染选项同步禁用 Codex 原生闪烁作为第二层兜底。
    const nativeCursorBlink = !useManagedCursor && !useBarCursor;
    if (terminal.options.cursorBlink !== nativeCursorBlink) {
      terminal.options.cursorBlink = nativeCursorBlink;
    }

    if (terminal.options.scrollback !== terminalScrollbackRowsRef.current) {
      terminal.options.scrollback = terminalScrollbackRowsRef.current;
    }
    if (terminal.options.minimumContrastRatio !== terminalMinimumContrastRatioRef.current) {
      terminal.options.minimumContrastRatio = terminalMinimumContrastRatioRef.current;
    }
    // Windows 本地终端经由 ConPTY 托管，必须开启 windowsPty 让行数增大时向底部补空行而非拉回 scrollback；
    // SSH 会话保持空对象，沿用远端 Unix PTY 语义。
    const useWindowsConpty = isWindowsConptySession(sessionRef.current);
    const currentWindowsPty = terminal.options.windowsPty;
    if (useWindowsConpty) {
      if (
        currentWindowsPty?.backend !== windowsConptyTerminalOptions.backend
        || currentWindowsPty?.buildNumber !== windowsConptyTerminalOptions.buildNumber
      ) {
        terminal.options.windowsPty = windowsConptyTerminalOptions;
      }
    } else if (currentWindowsPty?.backend !== undefined || currentWindowsPty?.buildNumber !== undefined) {
      terminal.options.windowsPty = {};
    }
  };

  // 远端悬空隐藏光标的自愈:输出空闲后,若仍处于 Shell 主缓冲区且光标被判定为隐藏,补发一次显示序列。
  const recoverTerminalCursorIfStuck = () => {
    const terminal = terminalRef.current;
    if (
      !terminal
      || terminalActiveReplayRef.current                   // 重放期不介入
      || !canAcceptTerminalInput(sessionRef.current)       // 只处理可交互会话
      || isAiAgentTerminalSessionRef.current               // AI TUI 自行管理光标显隐，宿主不能在忙碌态强行显示
      || hideLocalCursorForSessionRef.current              // 已确认自绘光标的 TUI 保持宿主级隐藏
      || !isTerminalShellInputBufferActive()               // 仅主缓冲区(排除 top/vim/less)
      || !terminalRemoteCursorHiddenRef.current             // 仅在确实隐藏时补写
    ) {
      return;
    }
    terminal.write(terminalCursorShowSequence);
    terminalRemoteCursorHiddenRef.current = false;
  };

  // 每来一块输出重置计时;输出真正停止 idle 时长后才触发自愈检查,避免高频进度帧期间误触发。
  const scheduleTerminalCursorRecovery = () => {
    if (terminalCursorRecoveryTimerRef.current !== null) {
      window.clearTimeout(terminalCursorRecoveryTimerRef.current);
    }
    terminalCursorRecoveryTimerRef.current = window.setTimeout(() => {
      terminalCursorRecoveryTimerRef.current = null;
      recoverTerminalCursorIfStuck();
    }, terminalCursorRecoveryIdleMs);
  };

  // 设置切换或会话切换后重放当前会话缓存，让已显示内容立即按新的列宽重新排版。
  const replayCurrentSessionOutput = () => {
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }

    const replaySessionId = sessionRef.current?.id;
    const replayState: TerminalReplayState = {
      generation: terminalReplayGenerationRef.current + 1,
      sessionId: replaySessionId,
    };
    terminalReplayGenerationRef.current = replayState.generation;
    terminalActiveReplayRef.current = replayState;
    terminalReplayDeferredOutputRef.current = { ...replayState, entries: [] };
    terminalGutterReplayActiveRef.current = Boolean(replaySessionId);
    const wasImeComposing = terminalImeComposingRef.current;
    // 先关闭 stdin 再暂时放行 blur/compositionend，让 xterm 清掉旧会话组合态；其延迟 finalize 仍会被 activeReplay 丢弃。
    terminal.options.disableStdin = true;
    setTerminalReplayInputBlocked(false);
    terminal.blur();
    terminalImeComposingRef.current = false;
    // 画面结构探测的是「当前会话正在跑 Claude」；切换会话后必须重新探测，不能让上一个会话的结论生效。
    terminalClaudeInputFrameDetectedRef.current = false;
    clearTerminalImePromptAnchor();
    if (terminalImeCompositionFrameRef.current !== null) {
      // blur 的 compositionend 可能排过一次旧锚点刷新；切换会话后必须取消，避免它用旧画面重新定位新 textarea。
      window.cancelAnimationFrame(terminalImeCompositionFrameRef.current);
      terminalImeCompositionFrameRef.current = null;
    }

    const startReplayBarrier = () => {
      const scheduledReplay = terminalActiveReplayRef.current;
      if (
        !scheduledReplay
        || scheduledReplay.generation !== replayState.generation
        || scheduledReplay.sessionId !== replayState.sessionId
        || sessionRef.current?.id !== replayState.sessionId
      ) {
        return;
      }
      setTerminalReplayInputBlocked(true);
      // 空 write 充当 FIFO 屏障：xterm reset 不会取消旧输入，必须等上一会话的待解析块完成后才能清屏重放新会话。
      terminal.write('', () => {
      const activeReplay = terminalActiveReplayRef.current;
      if (
        !activeReplay
        || activeReplay.generation !== replayState.generation
        || activeReplay.sessionId !== replayState.sessionId
        || sessionRef.current?.id !== replayState.sessionId
      ) {
        return;
      }

      clearTerminalSelectionSnapshot();
      applyTerminalSessionBehaviorOptions();
      // 只回收 marker（定位）并清空 buffer，保留按会话持久保存的稳定时间线；重放完成后从末端恢复编号。
      resetTerminalGutterMarkers();
      clearTerminalPromptHighlights();
      terminalGutterReplayNextLogicalNumberRef.current = 1;
      pendingTerminalWritesRef.current = 0;
      terminal.reset();
      // reset 会恢复 xterm 内部的主题光标色和显示状态；Codex 托管模式必须在重放缓存前立刻重新隐藏，避免 reset 与首个输出块之间漏出原生块光标。
      if (useManagedCursorForSessionRef.current) {
        terminal.write(terminalCursorHideSequence);
      } else if (!hideLocalCursorForSessionRef.current) {
        // xterm 的 isCursorHidden 由 CoreService 持有，terminal.reset() 不会清除它。终端实例跨会话复用，
        // 上一个自绘光标会话（Codex/Claude 等）写入的 ?25l 会残留到本会话；若远端不主动发 ?25h，
        // 光标将永久不可见。非托管且非自绘的会话在重放前显式恢复，让 xterm 内部状态与宿主认知对齐。
        terminal.write(terminalCursorShowSequence);
      }
      // 同步观测值后，缓存里的 OSC/DECTCEM 会按原顺序重新覆盖；托管模式的自绘光标不依赖该远端显隐值。
      terminalCursorColorRef.current = parseTerminalRgbColor(terminalThemeRef.current.cursor);
      terminalRemoteCursorHiddenRef.current = useManagedCursorForSessionRef.current;
      const nextLayoutSize = resolveTerminalLayoutSize();
      if (nextLayoutSize) {
        applyTerminalLayoutSize(nextLayoutSize);
      }
      // 为会话首行（row0，从不触发 onLineFeed）登记初始 marker；始终登记以保证第一条逻辑行也可定位。
      registerTerminalGutterLine();
      const deferredBeforeSnapshot = terminalReplayDeferredOutputRef.current;
      if (
        deferredBeforeSnapshot?.generation === replayState.generation
        && deferredBeforeSnapshot.sessionId === replayState.sessionId
      ) {
        // 屏障前到达的实时块已经进入 outputCache，将由本次快照统一重放，不能再作为 deferred 重复写入。
        deferredBeforeSnapshot.entries = [];
      }
      const replayEntries = replaySessionId
        ? replayTerminalEntries(replaySessionId)
        : [];

      // 同一尺寸的相邻分片作为一组送入 xterm；组间等待 write FIFO 落地后再 resize，严格复现输出生成时的 PTY 几何。
      // 如果先按当前窗口一次性解析，scp 的 CR 覆盖帧可能因软换行而把每次进度刷新永久变成一条新行。
      const writeReplayEntries = (entries: TerminalReplayEntry[], onComplete: () => void) => {
        let nextEntryIndex = 0;
        const writeNextSizeGroup = () => {
          if (
            terminalReplayGenerationRef.current !== replayState.generation
            || sessionRef.current?.id !== replayState.sessionId
          ) {
            return;
          }
          if (nextEntryIndex >= entries.length) {
            onComplete();
            return;
          }

          const firstEntry = entries[nextEntryIndex];
          if (terminal.cols !== firstEntry.cols || terminal.rows !== firstEntry.rows) {
            resizeTerminalWithConptySync(
              terminal,
              firstEntry.cols,
              firstEntry.rows,
              {
                isWindowsConpty: isWindowsConptySession(sessionRef.current),
                hasPendingWrites: false,
              },
            );
          }
          let groupEnd = nextEntryIndex + 1;
          while (
            groupEnd < entries.length
            && entries[groupEnd].cols === firstEntry.cols
            && entries[groupEnd].rows === firstEntry.rows
          ) {
            groupEnd += 1;
          }

          for (let index = nextEntryIndex; index < groupEnd; index += 1) {
            terminal.write(entries[index].content, index === groupEnd - 1 ? () => {
              nextEntryIndex = groupEnd;
              writeNextSizeGroup();
            } : undefined);
          }
        };
        writeNextSizeGroup();
      };
      const finishReplay = () => {
        if (!finishTerminalGutterReplay(Date.now(), replayState)) {
          return;
        }

        // 历史解析已结束，先恢复 xterm 自动协议回包；DOM 捕获层仍阻止真实用户输入，直到 deferred 全部落屏。
        terminal.options.disableStdin = !sessionVisibleRef.current || !canAcceptTerminalInput(sessionRef.current);

        const runReplayVisualCompletion = () => {
          if (
            terminalReplayGenerationRef.current !== replayState.generation
            || sessionRef.current?.id !== replayState.sessionId
          ) {
            return;
          }
          // 重放和期间积累的实时块全部落屏后再测量，避免按半帧 buffer 扩列或刷新覆盖层。
          setTerminalReplayInputBlocked(false);
          terminal.options.disableStdin = !sessionVisibleRef.current || !canAcceptTerminalInput(sessionRef.current);
          terminalHorizontalFullBufferMeasurePendingRef.current = true;
          scheduleTerminalSizeSync();
          syncLocalCursorVisibility();
          scheduleTerminalCursorFollow();
          scheduleTerminalMatchHighlightRefresh();
          scheduleTerminalPromptHighlightRefresh();
          scheduleTerminalSelectionOverlaySync();
          // 重放只经过 xterm parser、不走实时输出状态机；切回空闲 Codex 标签时需在此结算光标抑制态。
          releaseTerminalManagedCursorWhenQuiet();
          scheduleTerminalContrastCursorSync();
          scheduleTerminalVerticalScrollbarSync();
          scheduleTerminalGutterSync();
          window.requestAnimationFrame(focusPendingTerminalInput);
        };
        // 分尺寸组写入需要等待上一组解析后才能 resize；期间新到实时块继续进入 deferred，循环排空后才能开放输入。
        const flushDeferredEntries = () => {
          const deferredOutput = terminalReplayDeferredOutputRef.current;
          const deferredEntries = deferredOutput?.generation === replayState.generation
            && deferredOutput.sessionId === replayState.sessionId
            ? deferredOutput.entries.splice(0)
            : [];
          if (deferredEntries.length > 0) {
            writeReplayEntries(deferredEntries, flushDeferredEntries);
            return;
          }
          if (deferredOutput?.generation === replayState.generation) {
            terminalReplayDeferredOutputRef.current = null;
          }
          runReplayVisualCompletion();
        };
        flushDeferredEntries();
      };
      if (replayEntries.length > 0) {
        writeReplayEntries(replayEntries, finishReplay);
        return;
      }

      finishReplay();
      });
    };

    if (wasImeComposing) {
      // xterm 在 compositionend 后用 0ms 定时器提取最终文本；下一轮任务再启动屏障，确保其内部组合态先完整复位。
      window.setTimeout(startReplayBarrier, 0);
    } else {
      startReplayBarrier();
    }
  };

  useEffect(() => {
    const closeTerminalContextMenu = () => {
      setTerminalContextMenu(null);
      setTerminalGutterContextMenu(null);
    };
    window.addEventListener('click', closeTerminalContextMenu);
    window.addEventListener('keydown', closeTerminalContextMenu);
    return () => {
      window.removeEventListener('click', closeTerminalContextMenu);
      window.removeEventListener('keydown', closeTerminalContextMenu);
    };
  }, []);

  // 粘贴文本原样写入 PTY，不包 bracketed paste，使多行内容像逐行输入一样依次执行。
  const writeRawPastedTextToTerminal = (text: string, targetSessionId: string) => {
    // 剪贴板读取可能是异步的；期间若已切换会话或开始重放，旧粘贴必须丢弃，不能落到新标签。
    if (
      !text
      || sessionRef.current?.id !== targetSessionId
      || terminalActiveReplayRef.current
      || terminalReplayInputBlockedRef.current
    ) {
      return;
    }
    clearTerminalSelectionSnapshot();
    markLocalTerminalInputForCursorFollow();
    terminalLocalInputEditingRef.current =
      isTerminalShellInputBufferActive() && !text.includes('\r') && !text.includes('\n');
    onTerminalDataRef.current(text);
  };

  // 剪贴板没有文本时粘贴文件或图片：文件粘贴原路径，截图等位图由后端存成临时 PNG 后粘贴其路径。
  // 返回是否实际写入，便于调用方区分“无附件”与“已粘贴”。
  const pasteClipboardAttachmentToTerminal = async (targetSessionId: string) => {
    // WebView 对纯图片剪贴板的一次 Ctrl+V 可能派发多次 paste；在 await 前同步去重，短时间内只粘贴一次。
    const now = performance.now();
    if (now - lastClipboardAttachmentPasteAtRef.current < clipboardAttachmentPasteDedupMs) {
      return false;
    }
    lastClipboardAttachmentPasteAtRef.current = now;
    const attachment = await readClipboardAttachment();
    const terminal = terminalRef.current;
    // 后端读取与 PNG 编码是异步的；期间切换会话、开始重放或会话不可输入时丢弃，避免落到错误标签。
    if (
      !attachment
      || !terminal
      || sessionRef.current?.id !== targetSessionId
      || terminalActiveReplayRef.current
      || terminalReplayInputBlockedRef.current
      || !canAcceptTerminalInput(sessionRef.current)
    ) {
      return false;
    }
    const text = formatClipboardAttachmentPaths(attachment);
    if (!text) {
      return false;
    }
    clearTerminalSelectionSnapshot();
    markLocalTerminalInputForCursorFollow();
    updateTerminalManagedCursorForInput('edit');
    terminalLocalInputEditingRef.current = isTerminalShellInputBufferActive();
    // 走 xterm paste：程序开启 bracketed paste 时自动包裹，Claude/Codex 等 Agent 据此把图片路径识别为图片附件。
    terminal.paste(text);
    return true;
  };

  // 右键粘贴复用终端输入通道，并按调用场景决定是否在粘贴后把键盘焦点交回 xterm。
  const pasteClipboardToTerminal = async (restoreFocusAfterPaste = false) => {
    const targetSessionId = sessionRef.current?.id;
    if (
      terminalActiveReplayRef.current
      || terminalReplayInputBlockedRef.current
      || !targetSessionId
      || !canAcceptTerminalInput(sessionRef.current)
    ) {
      if (restoreFocusAfterPaste) {
        restoreTerminalFocusAfterContextMenuAction();
      }
      return;
    }

    try {
      // 右键粘贴直接走终端输入通道，保持和键盘粘贴完全一致的后端写入路径。
      const text = await readClipboardText().catch(() => '');
      if (text) {
        writeRawPastedTextToTerminal(text, targetSessionId);
      } else {
        // 剪贴板只有文件或图片时，改为粘贴其本地路径。
        await pasteClipboardAttachmentToTerminal(targetSessionId);
      }
    } finally {
      if (restoreFocusAfterPaste) {
        restoreTerminalFocusAfterContextMenuAction();
      }
    }
  };

  // 键盘粘贴（Shift+Insert）与 WebView 原生 Ctrl+V 粘贴保持同一套分流：剪贴板无文本时粘贴文件/截图路径；
  // 普通 Shell 主缓冲区原样写入（与原生粘贴捕获一致），AI Agent 与全屏程序走 xterm paste 以保留 bracketed paste。
  const pasteClipboardFromKeyboardShortcut = async () => {
    const targetSessionId = sessionRef.current?.id;
    const canPasteToTarget = () => Boolean(targetSessionId)
      && sessionRef.current?.id === targetSessionId
      && !terminalActiveReplayRef.current
      && !terminalReplayInputBlockedRef.current
      && canAcceptTerminalInput(sessionRef.current);
    if (!targetSessionId || !canPasteToTarget()) {
      return;
    }
    const text = await readClipboardText().catch(() => '');
    const terminal = terminalRef.current;
    // 剪贴板读取是异步的；期间切换会话或开始重放时丢弃，避免粘贴落到错误标签。
    if (!terminal || !canPasteToTarget()) {
      return;
    }
    if (!text) {
      await pasteClipboardAttachmentToTerminal(targetSessionId);
      return;
    }
    updateTerminalManagedCursorForInput('edit');
    if (terminal.buffer.active.type === 'normal' && !isTerminalAiAgentSession(sessionRef.current)) {
      writeRawPastedTextToTerminal(text, targetSessionId);
      return;
    }
    clearTerminalSelectionSnapshot();
    markLocalTerminalInputForCursorFollow();
    terminalLocalInputEditingRef.current = terminal.buffer.active.type === 'normal';
    terminal.paste(text);
  };

  const handleTerminalContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }

    const selectedText = terminal.getSelection() || resolveTerminalSelectionSnapshot()?.text || '';
    setTerminalContextMenu({
      x: event.clientX,
      y: event.clientY,
      selectedText,
    });
  };

  const handleTerminalWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!terminalHasHorizontalOverflow || !containerRef.current) {
      return;
    }

    // 触控板横向滑动直接移动横向视口；普通鼠标保留 Shift + 滚轮作为横向滚动补充。
    const horizontalDelta = Math.abs(event.deltaX) > Math.abs(event.deltaY)
      ? event.deltaX
      : event.shiftKey
        ? event.deltaY
        : 0;
    if (!horizontalDelta) {
      return;
    }

    containerRef.current.scrollLeft += horizontalDelta;
    event.preventDefault();
    event.stopPropagation();
  };

  // AI TUI 滚轮按终端模式分流，只拦截会被 xterm 翻译成方向键的那一种情况。
  const handleAiAgentTerminalWheel = (event: WheelEvent) => {
    const terminal = terminalRef.current;
    if (!isAiAgentTerminalSessionRef.current || !terminal) {
      return true;
    }

    if (event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
      return true;
    }

    // 程序开启了含滚轮的鼠标上报（Claude Code 备用屏模式）：滚轮必须转发给程序，由它自己翻对话记录；
    // x10 模式只上报按键不含滚轮，仍按未开启处理。
    const mouseTrackingMode = terminal.modes.mouseTrackingMode;
    if (mouseTrackingMode !== 'none' && mouseTrackingMode !== 'x10') {
      return true;
    }

    // 主缓冲区（Codex 等内联渲染模式）的历史就在 xterm scrollback 里，交给 xterm 正常滚动；
    // 光标叠层已按 viewportY 计算，滚离底部时会自动隐藏，不会出现双光标。
    if (terminal.buffer.active.type === 'normal') {
      return true;
    }

    // 程序显式开启 alternate scroll（?1007h）说明它就是用方向键翻页，放行 xterm 的滚轮转方向键。
    if (terminalAlternateScrollRequestedRef.current) {
      return true;
    }

    // 其余备用屏场景下，xterm 会把滚轮翻译成上下方向键，在 AI 输入框里等同翻历史命令，必须拦截。
    syncLocalCursorVisibility();
    event.preventDefault();
    event.stopPropagation();
    return false;
  };

  const syncTerminalSizeToRemote = () => {
    const terminal = terminalRef.current;
    // 隐藏标签必须沿用切走前的 xterm/PTY 几何继续解析后台输出，不能因容器仍参与布局就重复改远端尺寸。
    if (!terminal || !sessionVisibleRef.current || terminalActiveReplayRef.current) {
      return;
    }

    const nextLayoutSize = resolveTerminalLayoutSize();
    if (!nextLayoutSize) {
      return;
    }

    applyTerminalLayoutSize(nextLayoutSize);

    const currentSession = sessionRef.current;
    const nextSize = { cols: nextLayoutSize.remoteCols, rows: nextLayoutSize.rows };
    const previousSize = remoteTerminalSizeRef.current;
    remoteTerminalSizeRef.current = nextSize;
    // 远端 PTY 列宽与 xterm 渲染列宽保持一致（横向模式下同步扩列），确保 readline/zle 翻历史命令时
    // 按正确宽度重绘；代价是横向扩列时 top/docker 等程序也会看到被撑宽的终端尺寸。
    if (currentSession && (!previousSize || previousSize.cols !== nextSize.cols || previousSize.rows !== nextSize.rows)) {
      if (currentSession.kind === 'local') {
        recordLocalTerminalResize(currentSession.id);
      }
      void backend.resizeTerminal(currentSession.id, nextLayoutSize.remoteCols, nextLayoutSize.rows);
    }
    scheduleTerminalCursorFollow();
    scheduleTerminalSelectionOverlaySync();
    scheduleTerminalContrastCursorSync();
    scheduleTerminalVerticalScrollbarSync();
  };

  // 终端尺寸同步统一合并到动画帧，避免连续输出、拖拽窗口和输入回显造成密集 resize。
  const scheduleTerminalSizeSync = () => {
    if (resizeFrameRef.current !== null) {
      return;
    }

    resizeFrameRef.current = window.requestAnimationFrame(() => {
      resizeFrameRef.current = null;
      syncTerminalSizeToRemote();
    });
  };
  // 每次渲染都刷新桥接函数，使行号控制器始终使用当前设置与会话状态计算终端尺寸。
  scheduleTerminalSizeSyncRef.current = scheduleTerminalSizeSync;

  useEffect(() => {
    if (!containerRef.current || !terminalHostRef.current || terminalRef.current) {
      return;
    }

    // 终端实例只初始化一次；主题、字体和背景图后续通过 options 更新，避免设置视觉项时清空当前会话画面。
    const terminal = new Terminal({
      allowTransparency: true,
      // Unicode 11 宽度表属于 xterm 的 proposed API，必须显式开启才能注册字符宽度提供者。
      allowProposedApi: true,
      // 交互 SSH PTY 必须保留远端原始 CR/LF 与 ANSI 行编辑序列；convertEol 会破坏长行历史重绘。
      convertEol: false,
      // 从未显示过的恢复标签也会先在后台收取输出；初始几何必须与后端创建 PTY 的统一尺寸完全一致。
      cols: initialTerminalReplaySize.cols,
      cursorBlink: !useManagedCursorForSessionRef.current && !useBarCursorForSessionRef.current,
      disableStdin: !sessionVisibleRef.current || !canAcceptTerminalInput(sessionRef.current),
      fontFamily: terminalFontFamily,
      fontSize: settings.shellFontSize,
      letterSpacing: 0,
      // 行高来自设置；xterm 对小于 1 的行高会直接抛错，异常配置由 normalizer 兜底后再兜一层。
      lineHeight: settings.shellLineHeight ?? 1.18,
      minimumContrastRatio: terminalMinimumContrastRatioRef.current,
      rows: initialTerminalReplaySize.rows,
      scrollback: terminalScrollbackRows,
      theme: terminalTheme,
      // Windows 本地终端初始化即启用 ConPTY 兼容模式，确保首次输出与后续增高都与 OpenConsole 对齐。
      windowsPty: isWindowsConptySession(sessionRef.current) ? windowsConptyTerminalOptions : {},
    });

    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    // xterm 内置只有 Unicode 6 宽度表，会把 emoji（🤖 📁 ⚡ 等）判定为 1 列，而 Windows 终端与
    // Claude Code 等 TUI 按新版 Unicode 的 2 列宽度排版；两侧列宽不一致会让状态行右侧内容被截断，
    // 且 CR 原地重绘时残留旧字符（如 tokens 数字与字母粘连）。
    // 改用 Unicode 15 + 字形簇宽度表：Claude Code（string-width）、Codex（unicode-width）与新版 ConPTY
    // 都按字形簇计宽，`⚠️`（VS16）记 2 列、`👨‍💻`（ZWJ 组合）记 2 列；Unicode 11 表会分别算成 1 列和 4 列，
    // 导致光标列错位并残留上一帧字符。ASCII 走快速路径，实测吞吐仍在每秒数千万字符量级。
    terminal.loadAddon(new UnicodeGraphemesAddon());
    terminal.unicode.activeVersion = '15-graphemes';
    terminal.open(terminalHostRef.current);
    // 首帧输出前就隐藏 Codex 原生光标，加载画面不能先漏出一次 xterm 默认闪烁光标。
    terminal.element?.classList.toggle('is-managed-tui-cursor-active', useManagedCursorForSessionRef.current);
    terminal.element?.classList.toggle('is-host-bar-cursor-active', useBarCursorForSessionRef.current);
    // deferred 解析期需要开放 xterm 的自动协议回复，但键盘、IME、粘贴、鼠标和焦点上报都必须在捕获阶段阻断。
    const replayBlockedInputEventNames = [
      'keydown',
      'beforeinput',
      'input',
      'paste',
      'compositionstart',
      'compositionupdate',
      'compositionend',
      'pointerdown',
      'pointermove',
      'pointerup',
      'mousedown',
      'mousemove',
      'mouseup',
      'click',
      'dblclick',
      'contextmenu',
      'wheel',
      'touchstart',
      'touchmove',
      'touchend',
      'focus',
      'focusin',
      'blur',
      'focusout',
    ] as const;
    const blockUserInputDuringReplay = (event: Event) => {
      if (!terminalReplayInputBlockedRef.current) {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type === 'focus' || event.type === 'focusin') {
        // focus 事件发生时元素已取得焦点；立即 blur，且同一捕获层会吞掉对应失焦上报。
        terminal.blur();
      }
    };
    replayBlockedInputEventNames.forEach((eventName) => {
      terminal.element?.addEventListener(eventName, blockUserInputDuringReplay, true);
    });
    // 实时输出状态机已经按原会话回包；xterm parser 这里只消费查询，缓存重放不得再次触发任何响应。
    const xtVersionDisposable = terminal.parser.registerCsiHandler({ prefix: '>', final: 'q' }, () => true);
    // 识别远端私有模式 25（DECTCEM）；普通会话继续交给 xterm，Codex 托管模式则在解析阶段阻止原生光标被重新显示。
    const paramsIncludeMode = (params: (number | number[])[], mode: number) =>
      params.some((value) => (Array.isArray(value) ? value.includes(mode) : value === mode));
    const paramsIncludeCursorMode = (params: (number | number[])[]) => paramsIncludeMode(params, 25);
    // 只有纯 ?25h 才能安全整条消费；组合 DECSET 还可能携带 alternate buffer 等模式，必须继续交给 xterm 完整处理。
    const paramsOnlyIncludeCursorMode = (params: (number | number[])[]) =>
      params.length > 0 && params.every((value) => (
        Array.isArray(value)
          ? value.length > 0 && value.every((nestedValue) => nestedValue === 25)
          : value === 25
      ));
    const cursorHideObserverDisposable = terminal.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
      if (paramsIncludeCursorMode(params)) {
        terminalRemoteCursorHiddenRef.current = true;
        scheduleTerminalContrastCursorSync();
      }
      // xterm 不识别 ?1007（alternate scroll），只在这里记录程序意图，序列本身照常交给 xterm。
      if (paramsIncludeMode(params, 1007)) {
        terminalAlternateScrollRequestedRef.current = false;
      }
      return false;
    });
    const cursorShowObserverDisposable = terminal.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
      if (paramsIncludeCursorMode(params)) {
        terminalRemoteCursorHiddenRef.current = false;
        scheduleTerminalContrastCursorSync();
      }
      if (paramsIncludeMode(params, 1007)) {
        terminalAlternateScrollRequestedRef.current = true;
      }
      // Codex 会在加载和等待回复的重绘帧反复发送 ?25h；在 xterm 绘制前消费它，彻底消除提示文字首字符上的块光标闪烁。
      return useManagedCursorForSessionRef.current && paramsOnlyIncludeCursorMode(params);
    });
    // parser 注册完成后立即从协议层隐藏首帧原生光标；后续 Codex 的单独 ?25h 会由上面的 handler 持续拦截。
    if (useManagedCursorForSessionRef.current) {
      terminal.write(terminalCursorHideSequence);
    }
    // OSC 12 是 TUI 设置原生光标色的标准通道；只观测其最终颜色并继续交给 xterm 处理，绝不吞掉程序自身协议。
    const cursorColorObserverDisposable = terminal.parser.registerOscHandler(12, (data) => {
      const normalizedColor = data.trim();
      if (normalizedColor !== '?') {
        terminalCursorColorRef.current = normalizedColor.toLowerCase() === 'default'
          ? parseTerminalRgbColor(terminalThemeRef.current.cursor)
          : parseTerminalOscRgbColor(normalizedColor);
        scheduleTerminalContrastCursorSync();
      }
      return false;
    });
    // OSC 112 恢复主题默认光标色；同步清除上一个 TUI 留下的颜色，避免后续 Shell 沿用错误判断。
    const cursorColorResetObserverDisposable = terminal.parser.registerOscHandler(112, () => {
      terminalCursorColorRef.current = parseTerminalRgbColor(terminalThemeRef.current.cursor);
      scheduleTerminalContrastCursorSync();
      return false;
    });
    // Codex 可通过 DECSCUSR 在任意帧恢复闪烁光标；托管会话吞掉该序列并只保留对应的稳态形状。
    const cursorStyleObserverDisposable = terminal.parser.registerCsiHandler({ intermediates: ' ', final: 'q' }, (params) => {
      if (!useManagedCursorForSessionRef.current) {
        return false;
      }
      const firstParam = params[0];
      const cursorStyleParam = Array.isArray(firstParam) ? firstParam[0] : firstParam;
      const steadyCursorStyle = cursorStyleParam === 1 || cursorStyleParam === 2
        ? 'block'
        : cursorStyleParam === 3 || cursorStyleParam === 4
          ? 'underline'
          : cursorStyleParam === 5 || cursorStyleParam === 6
            ? 'bar'
            : undefined;
      terminal.options.cursorBlink = false;
      if (steadyCursorStyle) {
        terminal.options.cursorStyle = steadyCursorStyle;
      }
      scheduleTerminalContrastCursorSync();
      return true;
    });
    // 终端专用 Ctrl+Shift+C/V 复用右键菜单的系统剪贴板通道；普通 Ctrl+C/V 仍保留给 Shell/TUI，
    // 其中 Windows 本地 Claude 的 Ctrl+V 继续交由 WebView 原生 paste，以维持 bracketed-paste/换行规范化。
    terminal.attachCustomKeyEventHandler((event) => {
      if (terminalActiveReplayRef.current || terminalReplayInputBlockedRef.current) {
        return false;
      }
      const terminalClipboardShortcutCode =
        event.type === 'keydown'
        && event.ctrlKey
        && event.shiftKey
        && !event.altKey
        && !event.metaKey
        && (event.code === 'KeyC' || event.code === 'KeyV')
          ? event.code
          : null;
      if (terminalClipboardShortcutCode) {
        // 必须消费按键，避免 Ctrl+Shift+C 退化成 SIGINT、Ctrl+Shift+V 被编码成控制字符送入 PTY。
        event.preventDefault();
        event.stopPropagation();
        if (terminalClipboardShortcutCode === 'KeyC') {
          const selectedText = terminal.getSelection() || resolveTerminalSelectionSnapshot()?.text || '';
          if (selectedText) {
            void writeClipboardText(selectedText).catch(() => undefined);
          }
        } else {
          void pasteClipboardToTerminal();
        }
        return false;
      }
      // Shift+Insert 是 Windows 终端通用的粘贴键（Windows Terminal、conhost 均支持）；xterm 对它不产生任何输入，
      // 交给 WebView 默认行为时并不稳定，这里显式接管，效果与 Ctrl+V 粘贴一致。
      const isShiftInsertPaste =
        (event.key === 'Insert' || event.code === 'Insert')
        && event.shiftKey
        && !event.ctrlKey
        && !event.altKey
        && !event.metaKey
        && !event.isComposing;
      if (isShiftInsertPaste) {
        // keydown/keyup 全部消费，避免 WebView 默认粘贴再叠加一次。
        event.preventDefault();
        event.stopPropagation();
        if (event.type === 'keydown') {
          void pasteClipboardFromKeyboardShortcut();
        }
        return false;
      }
      // xterm 对 Shift+Enter / Ctrl+Enter 都只发 CR，AI Agent 会直接提交。改为发送 Alt+Enter（ESC CR）：
      // 实测 Claude Code 与 Codex 都把它当作输入框内换行；普通 Shell 不受影响，仍按原样发送回车。
      const isAgentNewlineShortcut =
        event.key === 'Enter'
        && (event.shiftKey !== event.ctrlKey)
        && !event.altKey
        && !event.metaKey
        && !event.isComposing
        && isTerminalAiAgentSession(sessionRef.current);
      if (isAgentNewlineShortcut) {
        event.preventDefault();
        event.stopPropagation();
        if (event.type === 'keydown' && canAcceptTerminalInput(sessionRef.current)) {
          updateTerminalManagedCursorForInput('edit');
          markLocalTerminalInputForCursorFollow();
          terminal.input('\x1b\r');
        }
        // keydown/keypress/keyup 全部消费，避免 xterm 再补发一次 CR。
        return false;
      }
      // EcoPaste 等剪贴板工具用 SendInput 模拟 Ctrl+V 时可能不带扫描码，event.code 为空，需要用 keyCode 兜底识别。
      const isVKey = event.code === 'KeyV' || (!event.code && event.keyCode === 86);
      const useNativeClipboardPaste =
        event.type === 'keydown' &&
        isVKey &&
        event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey &&
        !event.metaKey &&
        isWindowsTerminalHost() &&
        canAcceptTerminalInput(sessionRef.current) &&
        shouldUseNativeCtrlVPaste(sessionRef.current);
      if (event.type === 'keydown' && !['Control', 'Shift', 'Alt', 'Meta'].includes(event.key)) {
        // 直接依据浏览器键盘事件判断提交，兼容 Codex 启用 Kitty/CSI-u 后 Enter 不再编码为 CR/LF 的情况。
        const submitsManagedInput = event.key === 'Enter' && !event.shiftKey && !event.isComposing;
        const cancelsManagedInput = event.key === 'Escape'
          || (event.ctrlKey && ['c', 'd'].includes(event.key.toLowerCase()));
        updateTerminalManagedCursorForInput(
          submitsManagedInput ? 'submit' : cancelsManagedInput ? 'cancel' : 'edit',
        );
        markLocalTerminalInputForCursorFollow();
        const abandonsOrSubmitsInput =
          event.key === 'Enter'
          || (event.ctrlKey && ['c', 'd', 'u'].includes(event.key.toLowerCase()));
        if (abandonsOrSubmitsInput || terminal.buffer.active.type !== 'normal') {
          terminalLocalInputEditingRef.current = false;
        } else {
          // 方向键、PageUp、F1 等只能延续已有编辑，不能让 top/vim 的控制键绕过宽度响应抑制。
          const canGrowInputLine =
            event.isComposing
            || event.key === 'Process'
            || event.key === 'Tab'
            || (event.key.length === 1 && !event.ctrlKey && !event.metaKey);
          if (canGrowInputLine) {
            terminalLocalInputEditingRef.current = true;
          }
        }
      }
      return !useNativeClipboardPaste;
    });
    const promptHighlightOverlay = document.createElementNS(terminalHighlightSvgNamespace, 'svg');
    promptHighlightOverlay.classList.add('terminal-prompt-line-overlay');
    containerRef.current.appendChild(promptHighlightOverlay);
    terminalPromptHighlightOverlayRef.current = promptHighlightOverlay;
    const matchOverlay = document.createElementNS(terminalHighlightSvgNamespace, 'svg');
    matchOverlay.classList.add('terminal-match-rounded-overlay');
    containerRef.current.appendChild(matchOverlay);
    terminalMatchOverlayRef.current = matchOverlay;
    const selectionOverlay = document.createElementNS(terminalHighlightSvgNamespace, 'svg');
    selectionOverlay.classList.add('terminal-selection-rounded-overlay');
    containerRef.current.appendChild(selectionOverlay);
    terminalSelectionOverlayRef.current = selectionOverlay;
    const contrastCursor = document.createElement('div');
    contrastCursor.classList.add('terminal-contrast-cursor');
    contrastCursor.classList.toggle('is-managed-tui-cursor', useManagedCursorForSessionRef.current);
    contrastCursor.classList.toggle('is-bar-cursor', useBarCursorForSessionRef.current);
    containerRef.current.appendChild(contrastCursor);
    terminalContrastCursorRef.current = contrastCursor;
    const managedInputFrame = document.createElement('div');
    managedInputFrame.classList.add('terminal-managed-input-frame');
    containerRef.current.appendChild(managedInputFrame);
    terminalManagedInputFrameRef.current = managedInputFrame;
    const verticalScrollbar = document.createElement('div');
    verticalScrollbar.classList.add('terminal-vertical-scrollbar');
    const verticalScrollbarThumb = document.createElement('div');
    verticalScrollbarThumb.classList.add('terminal-vertical-scrollbar-thumb');
    verticalScrollbar.appendChild(verticalScrollbarThumb);
    containerRef.current.parentElement?.appendChild(verticalScrollbar);
    terminalVerticalScrollbarRef.current = verticalScrollbar;
    terminalVerticalScrollbarThumbRef.current = verticalScrollbarThumb;
    // 行号栏挂到 workspace（surface 的父层），横向滚动时保持固定在左侧；右键弹出显示项开关菜单。
    const gutter = document.createElement('div');
    gutter.classList.add('terminal-gutter');
    const handleGutterContextMenu = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      setTerminalGutterContextMenu({ x: event.clientX, y: event.clientY });
    };
    gutter.addEventListener('contextmenu', handleGutterContextMenu);
    containerRef.current.parentElement?.appendChild(gutter);
    terminalGutterRef.current = gutter;
    terminal.attachCustomWheelEventHandler(handleAiAgentTerminalWheel);
    const disposeTerminalScrollController = attachTerminalScrollController({
      container: containerRef.current,
      terminal,
      isInputBlocked: () => terminalReplayInputBlockedRef.current || !sessionVisibleRef.current,
    });
    const textarea = terminal.element?.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea');
    const handleTerminalFocusVisibilityChange = (event: FocusEvent) => {
      // 重新获得焦点时，空闲 Codex 不会再有输出去结算抑制态，必须主动恢复托管光标。
      if (event.type === 'focusin') {
        releaseTerminalManagedCursorWhenQuiet();
      }
      scheduleTerminalContrastCursorSync();
    };
    terminal.element?.addEventListener('focusin', handleTerminalFocusVisibilityChange);
    terminal.element?.addEventListener('focusout', handleTerminalFocusVisibilityChange);
    // 已聚焦时点击不会再触发 focusin；点击输入区同样视为“想看到光标”，画面稳定即恢复。
    terminal.element?.addEventListener('pointerdown', releaseTerminalManagedCursorWhenQuiet);
    // 捕获阶段只读取坐标、不拦截事件，xterm 的选区与聚焦逻辑照常运行。
    terminal.element?.addEventListener('mousedown', handleTerminalPromptClickMouseDown, true);
    terminal.element?.addEventListener('mouseup', handleTerminalPromptClickMouseUp, true);
    const handleTerminalCompositionStart = () => {
      if (terminalActiveReplayRef.current || terminalReplayInputBlockedRef.current) {
        return;
      }
      terminalImeComposingRef.current = true;
      terminalLocalInputEditingRef.current = terminal.buffer.active.type === 'normal';
      updateTerminalManagedCursorForInput('edit');
      markLocalTerminalInputForCursorFollow();
      // xterm 的监听器先按真实状态栏 cursor 写坐标；同一事件内立即纠偏，Windows 才不会用错误旧位置弹候选窗。
      syncTerminalImeCompositionAnchor();
      scheduleTerminalImeCompositionAnchorSync();
    };
    const handleTerminalCompositionUpdate = () => {
      if (terminalActiveReplayRef.current || terminalReplayInputBlockedRef.current) {
        return;
      }
      terminalImeComposingRef.current = true;
      terminalLocalInputEditingRef.current = terminal.buffer.active.type === 'normal';
      updateTerminalManagedCursorForInput('edit');
      markLocalTerminalInputForCursorFollow();
      syncTerminalImeCompositionAnchor();
      scheduleTerminalImeCompositionAnchorSync();
    };
    const handleTerminalCompositionEnd = () => {
      if (terminalReplayInputBlockedRef.current || !terminalImeComposingRef.current) {
        return;
      }
      terminalImeComposingRef.current = false;
      terminalLocalInputEditingRef.current = terminal.buffer.active.type === 'normal';
      updateTerminalManagedCursorForInput('edit');
      markLocalTerminalInputForCursorFollow();
      // 首词结束后继续把隐藏 textarea 留在输入行，第二次 compositionstart 不再从最右侧错误位置起步。
      syncTerminalImeCompositionAnchor();
      scheduleTerminalImeCompositionAnchorSync();
    };
    const handleTerminalPaste = () => {
      if (terminalActiveReplayRef.current || terminalReplayInputBlockedRef.current) {
        return;
      }
      terminalLocalInputEditingRef.current = terminal.buffer.active.type === 'normal';
      updateTerminalManagedCursorForInput('edit');
      markLocalTerminalInputForCursorFollow();
    };
    textarea?.addEventListener('compositionstart', handleTerminalCompositionStart);
    textarea?.addEventListener('compositionupdate', handleTerminalCompositionUpdate);
    textarea?.addEventListener('compositionend', handleTerminalCompositionEnd);
    textarea?.addEventListener('paste', handleTerminalPaste);
    // Shift+Insert 等原生粘贴默认由 xterm 包 bracketed paste；普通 Shell 下改为和右键粘贴一致的原样写入，
    // 多行命令逐行执行。AI Agent 与全屏程序（vim 等）仍保留 bracketed paste，避免多行被当作多次提交。
    const handleTerminalNativePasteCapture = (event: ClipboardEvent) => {
      const targetSessionId = sessionRef.current?.id;
      // 剪贴板无文本（复制的文件、截图）时 xterm 只会粘贴空内容；所有会话（含 AI Agent）统一接管为粘贴本地路径。
      if (targetSessionId && !event.clipboardData?.getData('text/plain')) {
        event.preventDefault();
        event.stopPropagation();
        if (
          canAcceptTerminalInput(sessionRef.current)
          && !terminalActiveReplayRef.current
          && !terminalReplayInputBlockedRef.current
        ) {
          void pasteClipboardAttachmentToTerminal(targetSessionId);
        }
        return;
      }
      if (
        !targetSessionId
        || terminal.buffer.active.type !== 'normal'
        || isTerminalAiAgentSession(sessionRef.current)
      ) {
        return;
      }
      // 捕获阶段拦截，阻止 xterm 自身的 paste 处理；重放或不可输入时同样吞掉，保持与右键粘贴一致的丢弃语义。
      event.preventDefault();
      event.stopPropagation();
      if (!canAcceptTerminalInput(sessionRef.current)) {
        return;
      }
      updateTerminalManagedCursorForInput('edit');
      writeRawPastedTextToTerminal(event.clipboardData?.getData('text/plain') ?? '', targetSessionId);
    };
    containerRef.current.addEventListener('paste', handleTerminalNativePasteCapture, true);
    // 程序开启鼠标上报（如 Claude Code）时，xterm 会把右键转发给程序；Claude 在 Windows 收到右键会自行读剪贴板再粘贴一次，
    // 无论菜单开关状态如何，都在捕获阶段拦截右键按下/抬起，避免程序自行粘贴。
    const handleTerminalRightButtonCapture = (event: MouseEvent) => {
      if (event.button !== 2 || terminal.modes.mouseTrackingMode === 'none') {
        return;
      }
      event.stopPropagation();
    };
    containerRef.current.addEventListener('mousedown', handleTerminalRightButtonCapture, true);
    containerRef.current.addEventListener('mouseup', handleTerminalRightButtonCapture, true);

    const dataDisposable = terminal.onData((data) => {
      // 缓存重放会重新解析 DA/DSR/DECRQM 等历史查询；期间产生的自动回复和偶发键盘输入都不能写进当前活 PTY。
      if (canAcceptTerminalInput(sessionRef.current) && !terminalActiveReplayRef.current) {
        // bracketed paste 中的换行只扩展输入框；非 bracketed 的 CR/LF 会被 TUI 当作提交，必须结束旧锚点。
        const isBracketedPaste =
          data.startsWith(terminalBracketedPasteStartSequence) &&
          data.endsWith(terminalBracketedPasteEndSequence);
        const submittedInput = !isBracketedPaste && (data.includes('\r') || data.includes('\n'));
        if (data === '\x03' || submittedInput) {
          clearTerminalImePromptAnchor();
        }
        // 用户亲手按键优先：未完成的点击定位立即作废，避免补发的方向键与键盘输入交错。
        cancelPendingPromptClick();
        if (sessionRef.current?.id) {
          // 诊断探针（默认关闭）：按键起点。
          markTerminalInputKey(sessionRef.current.id);
        }
        clearTerminalSelectionSnapshot();
        onTerminalDataRef.current(data);
        scheduleTerminalCursorFollow();
        scheduleTerminalContrastCursorSync();
      }
    });
    const cursorMoveDisposable = terminal.onCursorMove(() => {
      scheduleTerminalCursorFollow();
      scheduleTerminalImeCompositionAnchorSync();
      scheduleTerminalContrastCursorSync();
    });
    const renderDisposable = terminal.onRender(() => {
      scheduleTerminalImeCompositionAnchorSync();
      scheduleTerminalContrastCursorSync();
      // 提示符刷新先排队：同一帧内先算出输入行，行号栏再读取，侧标不会落后一帧。
      scheduleTerminalPromptHighlightRefresh();
      scheduleTerminalGutterSync();
    });
    // 切到备用屏（vim、top、less 等）时立即撤掉输入着色：decoration 按行号查找，
    // 不清理会把普通缓冲区同号行的颜色染到全屏程序上；切回后再按普通缓冲区重新识别。
    const bufferChangeDisposable = terminal.buffer.onBufferChange(() => {
      clearTerminalPromptHighlights();
      scheduleTerminalPromptHighlightRefresh();
      scheduleTerminalGutterSync();
    });
    // 每次硬换行落到新行时登记一条逻辑行 marker（仅定位）；始终登记，与开关无关，保证切换显示项后
    // 历史行仍能定位。软换行不触发，天然显示为续行占位。
    const lineFeedDisposable = terminal.onLineFeed(() => {
      registerTerminalGutterLine(Date.now());
    });
    const scrollDisposable = terminal.onScroll(() => {
      // 竖向翻页只能刷新依赖 viewportY 的覆盖层，禁止按当前页最长行 resize；否则会 reflow 出空行并造成页面跳动。
      scheduleTerminalMatchHighlightRefresh();
      scheduleTerminalPromptHighlightRefresh();
      scheduleTerminalSelectionOverlaySync();
      scheduleTerminalImeCompositionAnchorSync();
      scheduleTerminalContrastCursorSync();
      scheduleTerminalVerticalScrollbarSync();
      scheduleTerminalGutterSync();
    });
    const selectionDisposable = terminal.onSelectionChange(() => {
      if (!terminalSelectionRestoreActiveRef.current) {
        captureTerminalSelectionSnapshot();
      }
      scheduleTerminalMatchHighlightRefresh();
      syncTerminalSelectionOverlay();
    });
    const resizeDisposable = terminal.onResize(() => {
      scheduleTerminalMatchHighlightRefresh();
      scheduleTerminalPromptHighlightRefresh();
      scheduleTerminalSelectionOverlaySync();
      scheduleTerminalImeCompositionAnchorSync();
      scheduleTerminalContrastCursorSync();
      scheduleTerminalVerticalScrollbarSync();
      scheduleTerminalGutterSync();
    });
    const handleTerminalSurfaceScroll = () => {
      scheduleTerminalMatchHighlightRefresh();
      scheduleTerminalPromptHighlightRefresh();
      scheduleTerminalSelectionOverlaySync();
      scheduleTerminalImeCompositionAnchorSync();
      scheduleTerminalContrastCursorSync();
      scheduleTerminalVerticalScrollbarSync();
      scheduleTerminalGutterSync();
    };

    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;
    syncTerminalSizeToRemote();

    // 横向滚动条出现时外层尺寸不变，但实际承载层会变矮；观察承载层才能同步正确行数。
    const observer = new ResizeObserver(scheduleTerminalSizeSync);
    observer.observe(terminalHostRef.current);
    // 窗口最小化期间被拦截的尺寸同步在恢复可见时补跑一次，避免错过最小化期间发生的显示器/工作区变化。
    const handleDocumentVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        scheduleTerminalSizeSync();
      }
    };
    window.addEventListener('resize', scheduleTerminalSizeSync);
    document.addEventListener('visibilitychange', handleDocumentVisibilityChange);
    window.addEventListener('mouseup', stopTerminalSelectionDragSync, true);
    // window 的 mouseup 只能清掉自绘覆盖层的循环，清不掉 xterm 内部挂在 document 上的拖拽监听：两者可能不同步，
    // 因此必须用指针事件自带的按键位掩码独立复核左键是否仍按着，一旦抬起就强制收敛，避免松手后选区继续跟着光标走。
    window.addEventListener('mousemove', verifyTerminalSelectionDragPointerState, true);
    window.addEventListener('pointermove', verifyTerminalSelectionDragPointerState, true);
    window.addEventListener('pointercancel', reconcileTerminalSelectionDragState);
    window.addEventListener('blur', reconcileTerminalSelectionDragState);
    window.addEventListener('mousemove', syncTerminalVerticalScrollbarDrag, true);
    window.addEventListener('mouseup', stopTerminalVerticalScrollbarDrag, true);
    window.addEventListener('blur', stopTerminalVerticalScrollbarDrag);
    containerRef.current.addEventListener('mousedown', startTerminalSelectionDragSync, true);
    containerRef.current.addEventListener('scroll', handleTerminalSurfaceScroll);
    verticalScrollbar.addEventListener('mousedown', startTerminalVerticalScrollbarDrag);
    verticalScrollbar.addEventListener('mouseenter', handleTerminalVerticalScrollbarMouseEnter);
    verticalScrollbar.addEventListener('mouseleave', handleTerminalVerticalScrollbarMouseLeave);
    scheduleTerminalGutterSync();

    return () => {
      // xterm 的 WriteBuffer 可能仍有定时回调；先失效代次和 deferred 状态，旧屏障回调随后只能安全退出。
      terminalReplayGenerationRef.current += 1;
      terminalActiveReplayRef.current = null;
      terminalReplayDeferredOutputRef.current = null;
      setTerminalReplayInputBlocked(false);
      terminalGutterReplayActiveRef.current = false;
      replayBlockedInputEventNames.forEach((eventName) => {
        terminal.element?.removeEventListener(eventName, blockUserInputDuringReplay, true);
      });
      xtVersionDisposable.dispose();
      cursorHideObserverDisposable.dispose();
      cursorShowObserverDisposable.dispose();
      cursorColorObserverDisposable.dispose();
      cursorColorResetObserverDisposable.dispose();
      cursorStyleObserverDisposable.dispose();
      dataDisposable.dispose();
      cursorMoveDisposable.dispose();
      renderDisposable.dispose();
      bufferChangeDisposable.dispose();
      lineFeedDisposable.dispose();
      scrollDisposable.dispose();
      selectionDisposable.dispose();
      resizeDisposable.dispose();
      disposeTerminalScrollController();
      textarea?.removeEventListener('compositionstart', handleTerminalCompositionStart);
      textarea?.removeEventListener('compositionupdate', handleTerminalCompositionUpdate);
      textarea?.removeEventListener('compositionend', handleTerminalCompositionEnd);
      textarea?.removeEventListener('paste', handleTerminalPaste);
      containerRef.current?.removeEventListener('paste', handleTerminalNativePasteCapture, true);
      containerRef.current?.removeEventListener('mousedown', handleTerminalRightButtonCapture, true);
      containerRef.current?.removeEventListener('mouseup', handleTerminalRightButtonCapture, true);
      terminal.element?.removeEventListener('focusin', handleTerminalFocusVisibilityChange);
      terminal.element?.removeEventListener('focusout', handleTerminalFocusVisibilityChange);
      terminal.element?.removeEventListener('pointerdown', releaseTerminalManagedCursorWhenQuiet);
      terminal.element?.removeEventListener('mousedown', handleTerminalPromptClickMouseDown, true);
      terminal.element?.removeEventListener('mouseup', handleTerminalPromptClickMouseUp, true);
      observer.disconnect();
      window.removeEventListener('resize', scheduleTerminalSizeSync);
      document.removeEventListener('visibilitychange', handleDocumentVisibilityChange);
      window.removeEventListener('mouseup', stopTerminalSelectionDragSync, true);
      window.removeEventListener('mousemove', verifyTerminalSelectionDragPointerState, true);
      window.removeEventListener('pointermove', verifyTerminalSelectionDragPointerState, true);
      window.removeEventListener('pointercancel', reconcileTerminalSelectionDragState);
      window.removeEventListener('blur', reconcileTerminalSelectionDragState);
      window.removeEventListener('mousemove', syncTerminalVerticalScrollbarDrag, true);
      window.removeEventListener('mouseup', stopTerminalVerticalScrollbarDrag, true);
      window.removeEventListener('blur', stopTerminalVerticalScrollbarDrag);
      containerRef.current?.removeEventListener('mousedown', startTerminalSelectionDragSync, true);
      containerRef.current?.removeEventListener('scroll', handleTerminalSurfaceScroll);
      verticalScrollbar.removeEventListener('mousedown', startTerminalVerticalScrollbarDrag);
      verticalScrollbar.removeEventListener('mouseenter', handleTerminalVerticalScrollbarMouseEnter);
      verticalScrollbar.removeEventListener('mouseleave', handleTerminalVerticalScrollbarMouseLeave);
      gutter.removeEventListener('contextmenu', handleGutterContextMenu);
      if (resizeFrameRef.current !== null) {
        window.cancelAnimationFrame(resizeFrameRef.current);
        resizeFrameRef.current = null;
      }
      disposeTerminalLayoutController();
      disposeTerminalHighlightController();
      disposeTerminalPromptClickController();
      if (terminalImeCompositionFrameRef.current !== null) {
        window.cancelAnimationFrame(terminalImeCompositionFrameRef.current);
        terminalImeCompositionFrameRef.current = null;
      }
      if (terminalContrastCursorFrameRef.current !== null) {
        window.cancelAnimationFrame(terminalContrastCursorFrameRef.current);
        terminalContrastCursorFrameRef.current = null;
      }
      disposeTerminalVerticalScrollbarController();
      if (terminalGutterFrameRef.current !== null) {
        window.cancelAnimationFrame(terminalGutterFrameRef.current);
        terminalGutterFrameRef.current = null;
      }
      if (terminalCursorRecoveryTimerRef.current !== null) {
        window.clearTimeout(terminalCursorRecoveryTimerRef.current);
        terminalCursorRecoveryTimerRef.current = null;
      }
      if (terminalManagedCursorOutputIdleTimerRef.current !== null) {
        window.clearTimeout(terminalManagedCursorOutputIdleTimerRef.current);
        terminalManagedCursorOutputIdleTimerRef.current = null;
      }
      terminalImeComposingRef.current = false;
      clearTerminalImePromptAnchor();
      clearTerminalSelectionSnapshot();
      resetTerminalGutterMarkers();
      hideTerminalContrastCursor();
      promptHighlightOverlay.remove();
      matchOverlay.remove();
      selectionOverlay.remove();
      contrastCursor.remove();
      managedInputFrame.remove();
      verticalScrollbar.remove();
      gutter.remove();
      terminalPromptHighlightOverlayRef.current = null;
      terminalMatchOverlayRef.current = null;
      terminalSelectionOverlayRef.current = null;
      terminalContrastCursorRef.current = null;
      terminalManagedInputFrameRef.current = null;
      terminalVerticalScrollbarRef.current = null;
      terminalVerticalScrollbarThumbRef.current = null;
      terminalGutterRef.current = null;
      terminal.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
  }, []);

  // 只订阅本实例当前承载的会话；分片的缓存、协议回包和尺寸元数据都已由 Hub 统一处理，
  // 这里只负责把属于自己的输出写进 xterm。会话切换时重新订阅。
  useEffect(() => {
    // 换会话后旧输入框的点击定位失去意义，迟到的方向键不能发给新会话。
    cancelPendingPromptClick();
    const subscribedSessionId = session?.id;
    if (!subscribedSessionId) {
      return undefined;
    }

    const handleTerminalOutput = (chunk: TerminalOutputChunk, replayEntry: TerminalReplayEntry | undefined) => {
      // 订阅期间会话可能已被切走（退订前的最后一帧）；沿用原有的会话一致性校验。
      if (sessionRef.current?.id !== chunk.sessionId) {
        return;
      }

      const activeReplay = terminalActiveReplayRef.current;
      const deferredOutput = terminalReplayDeferredOutputRef.current;
      const shouldDeferDuringReplay = Boolean(
        deferredOutput
        && deferredOutput.sessionId === chunk.sessionId
        && deferredOutput.generation === terminalReplayGenerationRef.current
        && (
          activeReplay?.generation === deferredOutput.generation
          || terminalReplayInputBlockedRef.current
        )
      );
      if (shouldDeferDuringReplay && deferredOutput) {
        // 屏障/重放期间只缓存实时块；快照前的块由 replay 覆盖，快照后的块在 finishReplay 后按原顺序补写。
        if (replayEntry) {
          deferredOutput.entries.push(replayEntry);
        }
        return;
      }
      // 诊断探针（默认关闭）：回显到达前端。
      markTerminalOutputArrived(chunk.sessionId, chunk.content.length);
      const terminal = terminalRef.current;
      if (!terminal) {
        return;
      }
      // 终端输出直接写入 xterm，避免每 80ms 把大字符串塞进 React 状态导致输入、滚动和选区明显卡顿。
      pendingTerminalWritesRef.current += 1;
      terminal.write(chunk.content, () => {
        pendingTerminalWritesRef.current = Math.max(0, pendingTerminalWritesRef.current - 1);
        markTerminalOutputParsed(chunk.sessionId);
        if (sessionRef.current?.kind === 'local') {
          notifyLocalTerminalViewportUpdated(chunk.sessionId);
        }
        // 只有 SSH 横向长行会因新内容扩列；wrap 模式的 Claude 流式帧不能每块都插入无意义的布局测量。
        if (terminalLineWrapModeRef.current === 'horizontal') {
          scheduleTerminalSizeSync();
        }
        updateTerminalManagedCursorForOutput();
        // 点击定位等待 TUI 重绘静默后再读光标位置，每块输出都顺延结算时机。
        notifyTerminalPromptClickOutput();
        syncLocalCursorVisibility();
        scheduleTerminalCursorRecovery();
        scheduleTerminalCursorFollow();
        scheduleTerminalMatchHighlightRefresh();
        scheduleTerminalPromptHighlightRefresh();
        scheduleTerminalSelectionOverlaySync();
        scheduleTerminalImeCompositionAnchorSync();
        scheduleTerminalContrastCursorSync();
        scheduleTerminalVerticalScrollbarSync();
        scheduleTerminalGutterSync();
      });
    };

    return subscribeTerminalOutput(
      subscribedSessionId,
      handleTerminalOutput,
      () => sessionVisibleRef.current,
    );
  }, [session?.id]);

  // 为本地终端注册当前活跃视口读取器，供完成/待确认提醒在输出落定后读取屏幕内容；
  // 并在点击系统通知激活对应标签时主动聚焦 xterm 输入框（即使该标签原本已处于可见状态）。
  useEffect(() => {
    const targetSessionId = session?.id;
    const isLocal = session?.kind === 'local';
    const unregisterReader =
      targetSessionId && isLocal
        ? registerLocalTerminalViewportReader(targetSessionId, () => {
            const terminal = terminalRef.current;
            if (!terminal) {
              return [];
            }
            const buffer = terminal.buffer.active;
            const startRow = buffer.baseY;
            const endRow = Math.min(buffer.length - 1, buffer.baseY + terminal.rows - 1);
            const lines: string[] = [];
            for (let row = startRow; row <= endRow; row += 1) {
              const line = buffer.getLine(row);
              if (line) {
                // PSReadLine 的行内建议画在光标右侧，不能把建议误当成提示符后仍有命令。
                if (row === startRow + buffer.cursorY) {
                  const beforeCursor = line.translateToString(true, 0, buffer.cursorX);
                  if (isLocalTerminalShellPrompt(beforeCursor)) {
                    lines.push(beforeCursor);
                    continue;
                  }
                }
                lines.push(line.translateToString(true));
              }
            }
            return lines;
          })
        : undefined;

    const handleFocusRequest = (event: Event) => {
      const requestedId = (event as CustomEvent<string>).detail;
      if (!targetSessionId || requestedId !== targetSessionId) {
        return;
      }
      pendingFocusSessionIdRef.current = targetSessionId;
      window.requestAnimationFrame(() => {
        focusPendingTerminalInput();
      });
    };

    window.addEventListener('myterminal-focus-session', handleFocusRequest);
    return () => {
      unregisterReader?.();
      window.removeEventListener('myterminal-focus-session', handleFocusRequest);
    };
  }, [session?.id, session?.kind]);

  // 会话列表变化时回收本实例的按会话渲染状态。全局的输出缓存、行号时间线和协议状态机
  // 由分屏容器统一回收：分屏后本组件有多个实例，全局回收只能执行一次。
  useEffect(() => {
    const live = new Set(liveSessionIds);
    // 横向高水位是本实例的渲染状态（同一会话在不同格子里可以有不同宽度），随实例各自回收。
    for (const sessionId of Object.keys(terminalHorizontalContentColsBySessionRef.current)) {
      if (!live.has(sessionId)) {
        delete terminalHorizontalContentColsBySessionRef.current[sessionId];
      }
    }
  }, [liveSessionIds]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }

    terminal.options.disableStdin = Boolean(terminalActiveReplayRef.current)
      || !sessionVisibleRef.current
      || !canAcceptTerminalInput(session);
    applyTerminalSessionBehaviorOptions();
    syncLocalCursorVisibility();
    scheduleTerminalContrastCursorSync();
    window.requestAnimationFrame(focusPendingTerminalInput);
  }, [minimumContrastRatioForSession, session?.id, session?.status, terminalScrollbackRows]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }

    terminal.options.disableStdin = !isVisible
      || Boolean(terminalActiveReplayRef.current)
      || !canAcceptTerminalInput(sessionRef.current);
    const textarea = terminal.element?.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea');
    if (textarea) {
      textarea.tabIndex = isVisible && !terminalReplayInputBlockedRef.current ? 0 : -1;
    }
    if (!isVisible) {
      // 隐藏标签不能保留 WebView 焦点，否则键盘输入会误发到后台 PTY；菜单也不能悬浮到新标签上。
      terminal.blur();
      setSearchRequest(0);
      setTerminalContextMenu(null);
      setTerminalGutterContextMenu(null);
      return;
    }

    // 显示时才按当前格子尺寸同步 xterm 与 PTY，并强制刷新从 display:none 恢复的画布。
    remoteTerminalSizeRef.current = null;
    pendingFocusSessionIdRef.current = sessionRef.current?.id ?? null;
    window.requestAnimationFrame(() => {
      if (!sessionVisibleRef.current || terminalActiveReplayRef.current) {
        return;
      }
      syncTerminalSizeToRemote();
      terminal.refresh(0, Math.max(0, terminal.rows - 1));
      scheduleTerminalMatchHighlightRefresh();
      scheduleTerminalPromptHighlightRefresh();
      scheduleTerminalSelectionOverlaySync();
      scheduleTerminalContrastCursorSync();
      scheduleTerminalVerticalScrollbarSync();
      scheduleTerminalGutterSync();
      focusPendingTerminalInput();
    });
  }, [isVisible]);

  // 行号栏实时时钟只在确实可见时运行：后台标签、本地终端（无行号栏）或关闭时间戳时不创建定时器，
  // 避免每个打开的标签都每秒唤醒一次 CPU；标签切回可见时由上方 isVisible 副作用补刷行号栏。
  const sessionKind = session?.kind;
  useEffect(() => {
    if (!isVisible || !gutterShowTimestamp || !sessionKind || sessionKind === 'local') {
      return;
    }

    const refreshGutterClock = () => {
      // 窗口最小化/切后台时跳过纯 UI 的时钟重绘，恢复可见时由 visibilitychange 统一补一次。
      if (document.visibilityState === 'visible') {
        scheduleTerminalGutterSync();
      }
    };
    const clockTimer = window.setInterval(refreshGutterClock, 1000);
    document.addEventListener('visibilitychange', refreshGutterClock);
    refreshGutterClock();

    return () => {
      window.clearInterval(clockTimer);
      document.removeEventListener('visibilitychange', refreshGutterClock);
    };
  }, [gutterShowTimestamp, isVisible, sessionKind]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }

    // 字体和终端主题变化才重新测量 xterm；背景图适配/透明度只更新底层图片，不能牵动字符画布缩放。
    terminal.options.fontFamily = terminalFontFamily;
    terminal.options.fontSize = settings.shellFontSize;
    // 行高由 xterm 监听后自动重建画布，自绘高亮依赖同一动画帧重排，不残留旧位置。
    terminal.options.lineHeight = settings.shellLineHeight ?? 1.18;
    terminal.options.letterSpacing = 0;
    terminal.options.theme = terminalTheme;
    // 浅色 Codex 的默认色反色块（xterm-bg-257）由 CSS 软化成淡紫底，主题前景色保持真实值。
    terminal.element?.classList.toggle(
      'is-soft-dark-blocks-active',
      settings.themeMode !== 'dark' && useSoftDarkBlocksForSession,
    );
    terminalCursorColorRef.current = parseTerminalRgbColor(terminalTheme.cursor);
    terminal.clearTextureAtlas();

    window.requestAnimationFrame(() => {
      syncTerminalSizeToRemote();
      scheduleTerminalMatchHighlightRefresh();
      scheduleTerminalPromptHighlightRefresh();
      scheduleTerminalSelectionOverlaySync();
      scheduleTerminalContrastCursorSync();
      scheduleTerminalVerticalScrollbarSync();
    });
  }, [settings.shellFontSize, settings.shellLineHeight, terminalFontFamily, terminalTheme]);

  useEffect(() => {
    if (settings.terminalMatchSelection ?? true) {
      scheduleTerminalMatchHighlightRefresh();
      return;
    }

    clearTerminalMatchOverlay();
  }, [settings.terminalMatchSelection]);

  // 命令输入区分的开关、颜色或加粗变化后立即重算：颜色写在 decoration key 里，变化即重建；
  // 关闭时回收 decoration 并通知行号栏去掉侧标。
  useEffect(() => {
    scheduleTerminalPromptHighlightRefresh();
    scheduleTerminalGutterSync();
  }, [
    settings.terminalCommandInputHighlight,
    settings.terminalCommandInputColor,
    settings.terminalCommandInputBold,
  ]);

  // 行号栏显示项、字号、行高或会话类型变化后重算宽度并重绘：本地会话整条左栏隐藏（宽度归零），会改变正文列宽，需重新 fit。
  useEffect(() => {
    scheduleTerminalGutterSync();
    scheduleTerminalSizeSync();
    // 侧标在“行号栏”与“正文左侧竖条”之间切换，必须同时重绘提示符覆盖层；
    // 否则开启行号时旧竖条残留成两条，关闭行号时要等下一次输出或滚动才出现竖条。
    scheduleTerminalPromptHighlightRefresh();
  }, [gutterShowLineNumber, gutterShowTimestamp, settings.shellFontSize, settings.shellLineHeight, session?.kind]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }

    pendingFocusSessionIdRef.current = session?.id ?? null;
    // 会话切换后重放缓存属于历史画面恢复，不能继承上一会话的本地输入跟随状态。
    lastLocalTerminalInputAtRef.current = 0;
    terminalLocalInputEditingRef.current = false;
    // 每个会话独立开始托管光标生命周期，禁止上一 Codex 会话的提交态或 idle 定时器串到新标签。
    if (terminalManagedCursorOutputIdleTimerRef.current !== null) {
      window.clearTimeout(terminalManagedCursorOutputIdleTimerRef.current);
      terminalManagedCursorOutputIdleTimerRef.current = null;
    }
    // Codex 新标签在加载输出稳定前不显示光标；稳定后由输出状态机自动恢复，不要求输入框先出现文字。
    terminalManagedCursorSuppressedRef.current = useManagedCursorForSessionRef.current;
    terminalManagedCursorInputGraceUntilRef.current = 0;
    terminalHorizontalOverflowEvidenceRef.current = null;
    terminalHorizontalPostShrinkCeilingRef.current = null;
    // 恢复目标会话由真实软换行确认的内容高水位，避免上一会话串宽，也避免切回来后历史长行宽度丢失。
    terminalHorizontalContentColsRef.current = session?.id
      ? terminalHorizontalContentColsBySessionRef.current[session.id] ?? 0
      : 0;
    terminalHorizontalFullBufferMeasurePendingRef.current = false;
    hideTerminalContrastCursor();
    hideTerminalManagedInputFrame();
    remoteTerminalSizeRef.current = null;
    // FIFO 屏障后的重放完成逻辑会按新会话 buffer 推送尺寸；屏障前不能拿上一会话画面测量并 resize 新 PTY。
    replayCurrentSessionOutput();
    window.requestAnimationFrame(() => {
      focusPendingTerminalInput();
      scheduleTerminalContrastCursorSync();
      scheduleTerminalVerticalScrollbarSync();
    });
  }, [session?.id]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }

    // SSH 长行展示模式或会话类型改变会影响 xterm 渲染列数；本地终端始终使用 wrap。
    remoteTerminalSizeRef.current = null;
    // 显式切换模式允许重新建立列宽基线；正常竖向滚动期间仍禁止缩列。
    terminalHorizontalContentColsRef.current = 0;
    if (sessionRef.current?.id) {
      delete terminalHorizontalContentColsBySessionRef.current[sessionRef.current.id];
    }
    terminalHorizontalFullBufferMeasurePendingRef.current = false;
    terminalHorizontalOverflowEvidenceRef.current = null;
    terminalHorizontalPostShrinkCeilingRef.current = null;
    // 模式切换触发的是缓存重排，不是用户正在编辑命令，避免切换后按旧光标位置自动横移。
    lastLocalTerminalInputAtRef.current = 0;
    terminalLocalInputEditingRef.current = false;
    window.requestAnimationFrame(() => {
      // 模式切换只按新列宽 resize，交给 xterm 原生 reflow 重排当前缓冲区；绝不能 reset+重放原始缓存，
      // 否则历史翻页时 readline 的原地重绘序列会按新列宽错位，导致翻过的命令全部堆叠残留在屏幕上。
      clearTerminalSelectionSnapshot();
      syncTerminalSizeToRemote();
      scheduleTerminalMatchHighlightRefresh();
      scheduleTerminalPromptHighlightRefresh();
      scheduleTerminalSelectionOverlaySync();
      scheduleTerminalContrastCursorSync();
      scheduleTerminalVerticalScrollbarSync();
    });
  }, [effectiveTerminalLineWrapMode]);

  return (
    <section
      aria-hidden={!isVisible}
      className={`terminal-workspace card ${isVisible ? '' : 'is-session-hidden'}`}
      onContextMenuCapture={event => {
        // 在 xterm 和行号栏处理事件前统一拦截，保留搜索输入框的编辑菜单。
        if (settings.terminalRightClickBehavior !== 'menu' &&
            event.target instanceof Node &&
            (containerRef.current?.contains(event.target) || terminalGutterRef.current?.contains(event.target))) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      style={{ background: hasBackgroundImage ? 'transparent' : terminalBackgroundColor }}
    >
      <div
        className={`terminal-surface ${terminalHasHorizontalOverflow && effectiveTerminalLineWrapMode === 'horizontal' ? 'is-horizontal-scroll' : 'is-wrapped'}`}
        ref={containerRef}
        onContextMenu={handleTerminalContextMenu}
        onMouseLeave={hideTerminalVerticalScrollbar}
        onMouseMove={handleTerminalMouseMove}
        onWheel={handleTerminalWheel}
      >
        <div className="terminal-fit-host" ref={terminalHostRef} />
      </div>

      {searchRequest > 0 && isVisible && terminalRef.current && containerRef.current ? (
        <TerminalSearch
          terminal={terminalRef.current}
          surface={containerRef.current}
          language={settings.uiLanguage}
          resultsRef={searchResultsRef}
          refresh={scheduleTerminalMatchHighlightRefresh}
          focusRequest={searchRequest}
          close={() => {
            setSearchRequest(0);
            restoreTerminalFocusAfterContextMenuAction();
          }}
        />
      ) : null}

      {terminalContextMenu ? (
        <ViewportClampedMenu className="context-menu terminal-context-menu" x={terminalContextMenu.x} y={terminalContextMenu.y}>
          {/* 图标继承菜单文字颜色，随明暗主题和按钮状态同步变化。 */}
          <button
            className="context-menu-item"
            disabled={!terminalContextMenu.selectedText}
            onClick={() => {
              const selectedText = terminalContextMenu.selectedText;
              setTerminalContextMenu(null);
              restoreTerminalFocusAfterContextMenuAction();
              if (selectedText) {
                void writeClipboardText(selectedText).catch(() => undefined);
              }
            }}
            type="button"
          >
            <Copy size={14} aria-hidden="true" />
            {translate(settings.uiLanguage, 'terminalMenuCopy')}
          </button>
          <button
            className="context-menu-item"
            disabled={!canAcceptTerminalInput(session)}
            onClick={() => {
              setTerminalContextMenu(null);
              void pasteClipboardToTerminal(true);
            }}
            type="button"
          >
            <ClipboardPaste size={14} aria-hidden="true" />
            {translate(settings.uiLanguage, 'terminalMenuPaste')}
          </button>
          <button
            className="context-menu-item"
            onClick={() => {
              setTerminalContextMenu(null);
              setSearchRequest(value => value + 1);
            }}
            type="button"
          >
            <Search size={14} aria-hidden="true" />
            {translate(settings.uiLanguage, 'terminalMenuSearch')}
          </button>
          {/* 收藏命令：唤起弹窗编辑，若有选中文本则自动预填 */}
          <button
            className="context-menu-item"
            onClick={() => {
              const selectedText = terminalContextMenu.selectedText;
              setTerminalContextMenu(null);
              restoreTerminalFocusAfterContextMenuAction();
              useAppStore.getState().openFavoriteModal({
                command: selectedText,
              });
            }}
            type="button"
          >
            <Star size={14} aria-hidden="true" />
            {translate(settings.uiLanguage, 'terminalMenuFavorite')}
          </button>
        </ViewportClampedMenu>
      ) : null}

      {terminalGutterContextMenu ? (
        <ViewportClampedMenu className="context-menu terminal-gutter-context-menu" x={terminalGutterContextMenu.x} y={terminalGutterContextMenu.y}>
          <button
            className="context-menu-item terminal-gutter-context-item"
            onClick={() => {
              setTerminalGutterContextMenu(null);
              onUpdateSettings({ terminalGutterShowLineNumber: !gutterShowLineNumber });
              restoreTerminalFocusAfterContextMenuAction();
            }}
            type="button"
          >
            <span className={`terminal-gutter-context-check ${gutterShowLineNumber ? 'is-checked' : ''}`} aria-hidden="true" />
            {translate(settings.uiLanguage, 'terminalGutterShowLineNumber')}
          </button>
          <button
            className="context-menu-item terminal-gutter-context-item"
            onClick={() => {
              setTerminalGutterContextMenu(null);
              onUpdateSettings({ terminalGutterShowTimestamp: !gutterShowTimestamp });
              restoreTerminalFocusAfterContextMenuAction();
            }}
            type="button"
          >
            <span className={`terminal-gutter-context-check ${gutterShowTimestamp ? 'is-checked' : ''}`} aria-hidden="true" />
            {translate(settings.uiLanguage, 'terminalGutterShowTimestamp')}
          </button>
        </ViewportClampedMenu>
      ) : null}

      {!session ? (
        <div className="terminal-empty-state">
          <p>{translate(settings.uiLanguage, 'terminalPlaceholder')}</p>
        </div>
      ) : null}
    </section>
  );
}
