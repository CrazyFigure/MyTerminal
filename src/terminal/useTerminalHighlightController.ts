import { useRef, type RefObject } from 'react';
import type { IDecoration, IDisposable, IMarker, Terminal } from '@xterm/xterm';

import type { TerminalSession } from '../types';
import type { TerminalSearchResults } from './support/search';
import {
  buildTerminalHighlightPath,
  cloneTerminalSelectionPosition,
  collectTerminalMatchRanges,
  collectTerminalPromptInputCellRuns,
  createTerminalHighlightPathElement,
  formatTerminalHighlightSvgNumber,
  normalizeTerminalMatchSelection,
  normalizeTerminalSelectionSnapshotText,
  readTerminalSelectionTextFromBuffer,
  resolveTerminalMatchHighlightColors,
  resolveTerminalMatchRange,
  resolveTerminalSelectionLength,
  scanTerminalPromptLines,
  terminalHighlightCornerRadiusPx,
  terminalHighlightSvgNamespace,
  terminalMatchHighlightGapPx,
  terminalMatchHighlightMaxRanges,
  terminalMatchHighlightMaxVerticalGapPx,
  terminalMatchHighlightOverscanRows,
  terminalMatchHighlightVerticalGapRatio,
  terminalPromptInputMarkWidthPx,
  terminalPromptInputMaxDecorations,
  terminalPromptSegmentHorizontalInsetPx,
  terminalPromptSegmentUnderlineHeightPx,
  terminalSelectionHighlightBackground,
  terminalSelectionHighlightBorder,
  terminalSelectionPositionHasRange,
  translateTerminalBufferLineWithWrap,
  type TerminalHighlightStrip,
  type TerminalMatchDecorationRange,
  type TerminalMatchRange,
  type TerminalPromptHighlightColors,
  type TerminalPromptInputColors,
  type TerminalSelectionPosition,
  type TerminalSelectionSnapshot,
} from './support';

// 搜索底色同时用于 SVG 和 xterm 的对比度计算，避免深色主题把命中文字再次提亮。
const searchColors = { foreground: '#111827', background: '#ffe698', border: '#edc44b' };
const activeSearchColors = { ...searchColors, background: '#ffad45', border: '#db6600' };

type TerminalHighlightControllerOptions = {
  containerRef: RefObject<HTMLDivElement | null>;
  isAiAgentTerminalSessionRef: RefObject<boolean>;
  isDarkThemeRef: RefObject<boolean>;
  // 行号栏可见时侧标交给行号栏绘制；否则由提示符覆盖层在正文左侧内边距里画竖条。
  isTerminalGutterVisible: () => boolean;
  // 输入行集合变化后通知行号栏重绘侧标。
  onTerminalPromptInputRowsChange: () => void;
  resolveTerminalPromptInputColors: () => TerminalPromptInputColors;
  sessionRef: RefObject<TerminalSession | undefined>;
  // 设置开关：关闭时命令文字恢复原色、不画侧标，提示符分段下划线照常保留。
  terminalCommandInputHighlightRef: RefObject<boolean>;
  // 命令文字是否描粗（仅在总开关开启时生效）。
  terminalCommandInputBoldRef: RefObject<boolean>;
  terminalMatchSelectionRef: RefObject<boolean>;
  terminalPromptHighlightColorsRef: RefObject<TerminalPromptHighlightColors>;
  terminalRef: RefObject<Terminal | null>;
  terminalVerticalScrollbarRef: RefObject<HTMLDivElement | null>;
};

// 输入着色 decoration：marker 跟随缓冲区滚动与裁剪，列范围与颜色在创建时固定。
type TerminalPromptInputDecorationEntry = {
  marker: IMarker;
  decoration: IDecoration;
  column: number;
  width: number;
  color: string;
};

// 命令文字描粗规则按标记色动态生成（标记色随设置颜色和深浅底色变化，无法写死在样式表里）。
// 所有终端实例共用同一份设置，因此全局只维护一条规则；传 null 表示关闭描粗。
const syncTerminalPromptInputEmphasisStyle = (markerColor: string | null) => {
  // 用真正的粗体字形：字体包的 JetBrains Mono / Maple Mono 各字重等宽，列对齐不受影响；
  // 不用 -webkit-text-stroke，它会让 Chromium 把 ClearType 换成灰度抗锯齿，字反而显得更细更淡。
  // xterm DOM 渲染器注入了同等优先级且更晚生效的 `span:not(.xterm-bold) { font-weight: normal }`，必须 !important。
  const rule = markerColor
    ? `.terminal-surface .xterm-rows span[style*="color:${markerColor};"] { font-weight: bold !important; }`
    : '';
  let style = document.getElementById('terminal-prompt-input-emphasis-style');
  if (!style) {
    if (!rule) {
      return;
    }
    style = document.createElement('style');
    style.id = 'terminal-prompt-input-emphasis-style';
    document.head.appendChild(style);
  }
  if (style.textContent !== rule) {
    style.textContent = rule;
  }
};

// 高亮控制器把选区、同词匹配和提示符三种覆盖层视为一个渲染域，共享测量、快照和销毁策略。
export function useTerminalHighlightController({
  containerRef,
  isAiAgentTerminalSessionRef,
  isDarkThemeRef,
  isTerminalGutterVisible,
  onTerminalPromptInputRowsChange,
  resolveTerminalPromptInputColors,
  sessionRef,
  terminalCommandInputHighlightRef,
  terminalCommandInputBoldRef,
  terminalMatchSelectionRef,
  terminalPromptHighlightColorsRef,
  terminalRef,
  terminalVerticalScrollbarRef,
}: TerminalHighlightControllerOptions) {
  const terminalPromptHighlightOverlayRef = useRef<SVGSVGElement | null>(null);
  const terminalPromptHighlightFrameRef = useRef<number | null>(null);
  // 当前可视区内属于命令输入的 buffer 行（不含空提示符），行号栏据此绘制侧标。
  const terminalPromptInputRowsRef = useRef<Set<number>>(new Set());
  const terminalPromptInputDecorationsRef = useRef<Map<string, TerminalPromptInputDecorationEntry>>(new Map());
  const terminalPromptInputColsRef = useRef(0);
  const terminalMatchOverlayRef = useRef<SVGSVGElement | null>(null);
  // 每个工作区独立持有搜索结果，搜索期间复用同词高亮层，不改写用户选区。
  const searchResultsRef = useRef<TerminalSearchResults | null>(null);
  const terminalMatchDecorationDisposablesRef = useRef<IDisposable[]>([]);
  const terminalMatchHighlightFrameRef = useRef<number | null>(null);
  const terminalSelectionOverlayRef = useRef<SVGSVGElement | null>(null);
  const terminalSelectionOverlayFrameRef = useRef<number | null>(null);
  const terminalSelectionSnapshotRef = useRef<TerminalSelectionSnapshot | null>(null);
  const terminalSelectionRestoreActiveRef = useRef(false);
  const terminalSelectionDragActiveRef = useRef(false);
  const terminalSelectionDragFrameRef = useRef<number | null>(null);
  // 左键是否仍按在编辑区内。必须与 terminalSelectionDragActiveRef 分开维护：后者由 window 的 mouseup 清除，
  // 而 xterm 内部的拖拽监听只有它自己收到 mouseup 才会解绑；两个信号可能不同步，任何一方都不能代表另一方。
  const terminalPrimaryButtonDownRef = useRef(false);

  // 覆盖层宽高必须来自 xterm 实际内容盒，不能让旧 SVG 自身参与 scrollWidth 并形成宽度正反馈。
  const resolveTerminalAuxiliaryLayerSize = (container: HTMLDivElement) => {
    const terminalElement = terminalRef.current?.element;
    if (!terminalElement) {
      return {
        width: Math.ceil(container.clientWidth),
        height: Math.ceil(container.clientHeight),
      };
    }

    const containerRect = container.getBoundingClientRect();
    const terminalRect = terminalElement.getBoundingClientRect();
    return {
      width: Math.ceil(Math.max(container.clientWidth, terminalRect.right - containerRect.left + container.scrollLeft)),
      height: Math.ceil(Math.max(container.clientHeight, terminalRect.bottom - containerRect.top + container.scrollTop)),
    };
  };

  const syncTerminalHighlightOverlaySize = (overlay: SVGSVGElement, container: HTMLDivElement) => {
    const { width, height } = resolveTerminalAuxiliaryLayerSize(container);
    overlay.setAttribute('width', `${width}`);
    overlay.setAttribute('height', `${height}`);
    overlay.style.width = `${width}px`;
    overlay.style.height = `${height}px`;
  };

  // 横向列宽变化后立即同步三个 SVG 辅助层，避免下一帧刷新前仍由旧宽度撑出空白滚动范围。
  const syncTerminalAuxiliaryLayerSizes = () => {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    const overlays = [
      terminalPromptHighlightOverlayRef.current,
      terminalMatchOverlayRef.current,
      terminalSelectionOverlayRef.current,
    ];
    for (const overlay of overlays) {
      if (overlay) {
        syncTerminalHighlightOverlaySize(overlay, container);
      }
    }
  };

  const clearTerminalMatchDecorations = () => {
    const terminal = terminalRef.current;
    const hadDecorations = terminalMatchDecorationDisposablesRef.current.length > 0;
    for (const disposable of terminalMatchDecorationDisposablesRef.current) {
      disposable.dispose();
    }
    terminalMatchDecorationDisposablesRef.current = [];
    if (hadDecorations && terminal && terminal.rows > 0) {
      terminal.refresh(0, terminal.rows - 1);
    }
  };

  const clearTerminalMatchOverlay = () => {
    clearTerminalMatchDecorations();
    const overlay = terminalMatchOverlayRef.current;
    // 空覆盖层无需重复清理和测量，避免滚动时无选区也强制触发布局。
    if (!overlay?.hasChildNodes()) {
      return;
    }

    overlay.replaceChildren();
    const container = containerRef.current;
    if (container) {
      syncTerminalHighlightOverlaySize(overlay, container);
    }
  };

  const terminalMatchRangeToDecorationRanges = (range: TerminalMatchRange) => {
    const terminal = terminalRef.current;
    if (!terminal) {
      return [];
    }

    const ranges: TerminalMatchDecorationRange[] = [];
    let row = range.row;
    let column = range.col;
    let remainingSize = range.size;
    while (remainingSize > 0) {
      const width = Math.min(Math.max(terminal.cols - column, 0), remainingSize);
      if (width > 0) {
        ranges.push({ row, column, width });
      }
      remainingSize -= width;
      row += 1;
      column = 0;
      if (width <= 0) {
        break;
      }
    }
    return ranges;
  };

  // 匹配文字前景由 xterm decoration 接管，创建和清理后都强制重绘可视区，避免旧颜色残留。
  const syncTerminalMatchDecorations = (
    ranges: TerminalMatchRange[],
    foregroundColor?: string,
    activeSearchRange?: TerminalMatchRange,
  ) => {
    const terminal = terminalRef.current;
    const hadDecorations = terminalMatchDecorationDisposablesRef.current.length > 0;
    for (const disposable of terminalMatchDecorationDisposablesRef.current) {
      disposable.dispose();
    }
    terminalMatchDecorationDisposablesRef.current = [];

    if (!terminal || !foregroundColor) {
      if (hadDecorations && terminal && terminal.rows > 0) {
        terminal.refresh(0, terminal.rows - 1);
      }
      return;
    }

    const buffer = terminal.buffer.active;
    const disposables: IDisposable[] = [];
    for (const range of ranges) {
      for (const decorationRange of terminalMatchRangeToDecorationRanges(range)) {
        const markerOffset = decorationRange.row - buffer.baseY - buffer.cursorY;
        const marker = terminal.registerMarker(markerOffset);
        if (!marker) {
          continue;
        }
        const decoration = terminal.registerDecoration({
          marker,
          x: decorationRange.column,
          width: decorationRange.width,
          foregroundColor,
          backgroundColor: searchResultsRef.current
            ? (range === activeSearchRange ? activeSearchColors : searchColors).background
            : undefined,
          layer: 'top',
        });
        if (!decoration) {
          marker.dispose();
          continue;
        }
        disposables.push(marker, decoration);
      }
    }
    terminalMatchDecorationDisposablesRef.current = disposables;
    if ((hadDecorations || disposables.length > 0) && terminal.rows > 0) {
      terminal.refresh(0, terminal.rows - 1);
    }
  };

  const clearTerminalSelectionOverlay = () => {
    const overlay = terminalSelectionOverlayRef.current;
    if (!overlay?.hasChildNodes()) {
      return;
    }
    overlay.replaceChildren();
    const container = containerRef.current;
    if (container) {
      syncTerminalHighlightOverlaySize(overlay, container);
    }
  };

  // 选区快照只记录用户已经确认过的 xterm 选区；主动清空时同步回收选区层和匹配层。
  const clearTerminalSelectionSnapshot = (clearVisuals = true) => {
    terminalSelectionSnapshotRef.current = null;
    if (!clearVisuals) {
      return;
    }
    clearTerminalSelectionOverlay();
    clearTerminalMatchOverlay();
  };

  const captureTerminalSelectionSnapshot = () => {
    const terminal = terminalRef.current;
    const selectionPosition = terminal?.getSelectionPosition();
    if (!terminal || !selectionPosition || !terminal.hasSelection() || !terminalSelectionPositionHasRange(selectionPosition)) {
      return undefined;
    }

    const selectionText = terminal.getSelection();
    if (!selectionText.length) {
      return undefined;
    }

    const snapshot: TerminalSelectionSnapshot = {
      text: selectionText,
      position: cloneTerminalSelectionPosition(selectionPosition),
      cols: terminal.cols,
      sessionId: sessionRef.current?.id,
    };
    terminalSelectionSnapshotRef.current = snapshot;
    return snapshot;
  };

  const isTerminalSelectionSnapshotUsable = (snapshot: TerminalSelectionSnapshot) => {
    const terminal = terminalRef.current;
    if (
      !terminal
      || snapshot.sessionId !== sessionRef.current?.id
      || snapshot.cols !== terminal.cols
      || !terminalSelectionPositionHasRange(snapshot.position)
    ) {
      return false;
    }

    const bufferedText = readTerminalSelectionTextFromBuffer(terminal, snapshot.position);
    return Boolean(bufferedText.length)
      && normalizeTerminalSelectionSnapshotText(bufferedText) === normalizeTerminalSelectionSnapshotText(snapshot.text);
  };

  // 内部滚动或重排可能让 xterm 短暂丢失原生选区；只有缓冲区文本仍一致时才恢复快照。
  const resolveTerminalSelectionSnapshot = () => {
    const liveSnapshot = captureTerminalSelectionSnapshot();
    if (liveSnapshot) {
      return liveSnapshot;
    }

    const snapshot = terminalSelectionSnapshotRef.current;
    if (!snapshot) {
      return undefined;
    }
    if (!isTerminalSelectionSnapshotUsable(snapshot)) {
      terminalSelectionSnapshotRef.current = null;
      return undefined;
    }
    return snapshot;
  };

  // 统一的选区落点入口。xterm 只在收到 mouseup 或重新落一次选区时才摘除 document 上的 drag 监听
  // （见 SelectionService.setSelection 会调用 _removeMouseDownListeners），所以它同时承担两件事：
  // 恢复快照选区，以及丢弃丢失 mouseup 后残留在 document 上的拖拽监听。
  const applyTerminalSelectionPosition = (
    terminal: Terminal,
    position: TerminalSelectionPosition,
  ) => {
    const selectionLength = resolveTerminalSelectionLength(position, terminal.cols);
    if (selectionLength <= 0) {
      return false;
    }

    terminalSelectionRestoreActiveRef.current = true;
    try {
      terminal.select(position.start.x, position.start.y, selectionLength);
    } finally {
      terminalSelectionRestoreActiveRef.current = false;
    }
    return true;
  };

  const restoreTerminalSelectionFromSnapshot = (snapshot: TerminalSelectionSnapshot) => {
    const terminal = terminalRef.current;
    if (!terminal || terminal.hasSelection()) {
      return;
    }

    applyTerminalSelectionPosition(terminal, snapshot.position);
  };

  const resolveTerminalHighlightMetrics = () => {
    const terminal = terminalRef.current;
    const container = containerRef.current;
    if (!terminal || !container) {
      return undefined;
    }
    const screen = terminal.element?.querySelector<HTMLElement>('.xterm-screen');
    if (!screen || terminal.cols <= 0 || terminal.rows <= 0) {
      return undefined;
    }

    const containerRect = container.getBoundingClientRect();
    const screenRect = screen.getBoundingClientRect();
    const buffer = terminal.buffer.active;
    const cellWidth = screenRect.width / terminal.cols;
    const cellHeight = screenRect.height / terminal.rows;
    const firstVisibleRow = buffer.viewportY;
    const lastVisibleRow = firstVisibleRow + terminal.rows - 1;
    return {
      terminal,
      container,
      cellWidth,
      cellHeight,
      firstVisibleRow,
      lastVisibleRow,
      leftBase: screenRect.left - containerRect.left + container.scrollLeft,
      topBase: screenRect.top - containerRect.top + container.scrollTop,
      // 最后一项约束半径不超过行高的 40%，防止小字号叠小行高时圆角路径自交。
      cornerRadius: Math.min(
        terminalHighlightCornerRadiusPx,
        Math.max(2.5, cellHeight * 0.28),
        cellHeight / 2.5,
      ),
    };
  };

  const terminalRowsToHighlightStrips = (
    startRow: number,
    endRow: number,
    getColumns: (row: number) => { startColumn: number; endColumn: number },
  ) => {
    const metrics = resolveTerminalHighlightMetrics();
    if (!metrics) {
      return undefined;
    }

    const strips: TerminalHighlightStrip[] = [];
    const firstRow = Math.max(startRow, metrics.firstVisibleRow);
    const lastRow = Math.min(endRow, metrics.lastVisibleRow);
    for (let row = firstRow; row <= lastRow; row += 1) {
      const { startColumn, endColumn } = getColumns(row);
      const safeStartColumn = Math.min(Math.max(startColumn, 0), metrics.terminal.cols);
      const safeEndColumn = Math.min(Math.max(endColumn, 0), metrics.terminal.cols);
      if (safeEndColumn <= safeStartColumn) {
        continue;
      }
      const top = metrics.topBase + (row - metrics.firstVisibleRow) * metrics.cellHeight;
      strips.push({
        left: metrics.leftBase + safeStartColumn * metrics.cellWidth,
        top,
        right: metrics.leftBase + safeEndColumn * metrics.cellWidth,
        bottom: top + metrics.cellHeight,
      });
    }

    return { metrics, strips };
  };

  const syncTerminalSelectionOverlay = () => {
    const terminal = terminalRef.current;
    const container = containerRef.current;
    const overlay = terminalSelectionOverlayRef.current;
    if (!terminal || !container || !overlay) {
      clearTerminalSelectionOverlay();
      return;
    }

    const selectionSnapshot = resolveTerminalSelectionSnapshot();
    // 先检查是否存在选区；普通滚动不需要读取屏幕几何或重建空 SVG。
    if (!selectionSnapshot && !terminal.hasSelection()) {
      clearTerminalSelectionOverlay();
      return;
    }
    const metrics = resolveTerminalHighlightMetrics();
    if (selectionSnapshot && !terminal.hasSelection()) {
      restoreTerminalSelectionFromSnapshot(selectionSnapshot);
    }

    let resolved: { metrics: NonNullable<ReturnType<typeof resolveTerminalHighlightMetrics>>; strips: TerminalHighlightStrip[] } | undefined;
    if (selectionSnapshot) {
      resolved = terminalRowsToHighlightStrips(selectionSnapshot.position.start.y, selectionSnapshot.position.end.y, (row) => ({
        startColumn: row === selectionSnapshot.position.start.y ? selectionSnapshot.position.start.x : 0,
        endColumn: row === selectionSnapshot.position.end.y ? selectionSnapshot.position.end.x : terminal.cols,
      }));
    } else if (metrics) {
      const containerRect = container.getBoundingClientRect();
      const strips = Array.from(terminal.element?.querySelectorAll<HTMLElement>('.xterm-selection div') ?? [])
        .map((selectionBlock) => {
          const rect = selectionBlock.getBoundingClientRect();
          return {
            left: rect.left - containerRect.left + container.scrollLeft,
            top: rect.top - containerRect.top + container.scrollTop,
            right: rect.right - containerRect.left + container.scrollLeft,
            bottom: rect.bottom - containerRect.top + container.scrollTop,
          };
        })
        .filter((strip) => strip.right > strip.left && strip.bottom > strip.top);
      resolved = { metrics, strips };
    }
    if (!resolved) {
      clearTerminalSelectionOverlay();
      return;
    }

    const pathValue = buildTerminalHighlightPath(resolved.strips, resolved.metrics.cornerRadius);
    const path = pathValue
      ? createTerminalHighlightPathElement(
        'terminal-selection-rounded-shape',
        terminalSelectionHighlightBackground,
        terminalSelectionHighlightBorder,
        pathValue,
      )
      : undefined;
    syncTerminalHighlightOverlaySize(overlay, container);
    overlay.replaceChildren(...(path ? [path] : []));
  };

  const scheduleTerminalSelectionOverlaySync = () => {
    if (terminalSelectionOverlayFrameRef.current !== null) {
      return;
    }

    terminalSelectionOverlayFrameRef.current = window.requestAnimationFrame(() => {
      terminalSelectionOverlayFrameRef.current = null;
      syncTerminalSelectionOverlay();
    });
  };

  const stopTerminalSelectionDragSync = () => {
    terminalSelectionDragActiveRef.current = false;
    if (terminalSelectionDragFrameRef.current !== null) {
      window.cancelAnimationFrame(terminalSelectionDragFrameRef.current);
      terminalSelectionDragFrameRef.current = null;
    }
    syncTerminalSelectionOverlay();
  };

  // 摘除 xterm 内部残留的拖拽监听，同时保住用户已经选中的内容。
  // xterm 的 SelectionService 把 mousemove / mouseup 挂在 document 上（SelectionService._addMouseDownListeners），
  // 且只有自己收到 mouseup 或重新落一次选区（setSelection 内部会走 _removeMouseDownListeners）才会解绑。
  // 因此监听一旦残留，光标回到编辑区后每次 mousemove 都会继续拉伸选区；这里借 select() 这条唯一公开路径强制解绑。
  const releaseTerminalNativeDragListeners = () => {
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }

    const position = terminal.getSelectionPosition();
    if (!position || !terminal.hasSelection() || !terminalSelectionPositionHasRange(position)) {
      // 没有需要保留的选区时，清空是幂等的，只是借同一条路径摘掉残留监听（如只按下未拖动的情况）。
      terminal.clearSelection();
      return;
    }

    applyTerminalSelectionPosition(terminal, position);
    // 强制落选区期间 onSelectionChange 处于恢复抑制窗口内，这里补记一次快照，保证后续复制与同词匹配仍有回退依据。
    captureTerminalSelectionSnapshot();
  };

  // 拖拽状态的唯一权威收敛入口：先落下「左键不再按着」这个事实，再清理残留。
  // 关键点是应该在按键位掩码复核里无条件调用，不能只在 terminalSelectionDragActiveRef 仍为 true 时才进入——
  // 该标记会被 window 捕获阶段的 mouseup 提前清掉，而 xterm 的残留监听此时往往还在。
  const reconcileTerminalSelectionDragState = () => {
    const shouldReleaseNativeListeners = terminalPrimaryButtonDownRef.current;
    terminalPrimaryButtonDownRef.current = false;
    stopTerminalSelectionDragSync();
    if (shouldReleaseNativeListeners) {
      releaseTerminalNativeDragListeners();
    }
  };

  // 指针事件自带按键位掩码，用它复核左键是否仍然按着，可以兜住任何一种丢失 mouseup 的情形。
  const verifyTerminalSelectionDragPointerState = (event: MouseEvent) => {
    if (!terminalPrimaryButtonDownRef.current) {
      return;
    }
    if ((event.buttons & 1) === 0) {
      reconcileTerminalSelectionDragState();
    }
  };

  const scheduleTerminalSelectionDragSync = () => {
    if (!terminalSelectionDragActiveRef.current || terminalSelectionDragFrameRef.current !== null) {
      return;
    }

    terminalSelectionDragFrameRef.current = window.requestAnimationFrame(() => {
      terminalSelectionDragFrameRef.current = null;
      syncTerminalSelectionOverlay();
      scheduleTerminalSelectionDragSync();
    });
  };

  // xterm 的选区事件在拖拽中不保证逐帧触发，因此鼠标按住时主动同步圆角覆盖层。
  const startTerminalSelectionDragSync = (event: MouseEvent) => {
    if (event.button !== 0 || terminalVerticalScrollbarRef.current?.contains(event.target as Node)) {
      return;
    }
    clearTerminalSelectionSnapshot();
    terminalPrimaryButtonDownRef.current = true;
    terminalSelectionDragActiveRef.current = true;
    scheduleTerminalSelectionDragSync();
  };

  const terminalMatchRangeToHighlightStrips = (
    range: TerminalMatchRange,
    metrics: NonNullable<ReturnType<typeof resolveTerminalHighlightMetrics>>,
  ) => {
    const strips: TerminalHighlightStrip[] = [];
    let row = range.row;
    let column = range.col;
    let remainingSize = range.size;
    while (remainingSize > 0) {
      const width = Math.min(Math.max(metrics.terminal.cols - column, 0), remainingSize);
      if (width > 0 && row >= metrics.firstVisibleRow && row <= metrics.lastVisibleRow) {
        const top = metrics.topBase + (row - metrics.firstVisibleRow) * metrics.cellHeight;
        const horizontalGap = Math.min(terminalMatchHighlightGapPx, (width * metrics.cellWidth) / 3);
        // 垂直内缩按行高等比缩放：小行高时由下限兜住可见间隙，大行高时封顶避免色块贴满整行。
        const verticalGap = Math.min(
          terminalMatchHighlightMaxVerticalGapPx,
          Math.max(
            terminalMatchHighlightGapPx,
            metrics.cellHeight * terminalMatchHighlightVerticalGapRatio,
          ),
        );
        const isFirstRangeRow = row === range.row;
        const isLastRangeRow = remainingSize <= width;
        strips.push({
          left: metrics.leftBase + column * metrics.cellWidth + horizontalGap,
          top: top + (isFirstRangeRow ? verticalGap : 0),
          right: metrics.leftBase + (column + width) * metrics.cellWidth - horizontalGap,
          bottom: top + metrics.cellHeight - (isLastRangeRow ? verticalGap : 0),
        });
      }
      remainingSize -= width;
      row += 1;
      column = 0;
      if (width <= 0) {
        break;
      }
    }
    return { metrics, strips };
  };

  // 输入行集合只在内容真正变化时通知行号栏，避免每帧渲染都触发一次行号栏重建。
  const updateTerminalPromptInputRows = (rows: Set<number>) => {
    const previous = terminalPromptInputRowsRef.current;
    if (previous.size === rows.size && [...rows].every((row) => previous.has(row))) {
      return;
    }
    terminalPromptInputRowsRef.current = rows;
    onTerminalPromptInputRowsChange();
  };

  const disposeTerminalPromptInputDecorations = () => {
    for (const entry of terminalPromptInputDecorationsRef.current.values()) {
      entry.decoration.dispose();
      entry.marker.dispose();
    }
    terminalPromptInputDecorationsRef.current = new Map();
  };

  // 增量同步输入着色 decoration：xterm 每次注册/移除 decoration 都会整屏重绘，
  // 所以只增删真正变化的段；未变化时不触碰 xterm，onRender → 刷新 → onRender 不会形成循环。
  const syncTerminalPromptInputDecorations = (
    terminal: Terminal,
    runs: TerminalMatchDecorationRange[],
    color: string,
    firstVisibleRow: number,
    lastVisibleRow: number,
  ) => {
    // 列数变化（resize / reflow）后旧 decoration 的列坐标全部失效，直接重建。
    if (terminalPromptInputColsRef.current !== terminal.cols) {
      disposeTerminalPromptInputDecorations();
      terminalPromptInputColsRef.current = terminal.cols;
    }

    const desired = new Map<string, TerminalMatchDecorationRange>();
    for (const run of runs) {
      if (desired.size >= terminalPromptInputMaxDecorations) {
        break;
      }
      desired.set(`${run.row}:${run.column}:${run.width}:${color}`, run);
    }

    const retentionStart = firstVisibleRow - terminal.rows;
    const retentionEnd = lastVisibleRow + terminal.rows;
    const next = new Map<string, TerminalPromptInputDecorationEntry>();
    for (const entry of terminalPromptInputDecorationsRef.current.values()) {
      const line = entry.marker.line;
      const key = `${line}:${entry.column}:${entry.width}:${entry.color}`;
      if (entry.marker.isDisposed || line < 0 || next.has(key)) {
        entry.decoration.dispose();
        entry.marker.dispose();
        continue;
      }
      if (desired.has(key)) {
        desired.delete(key);
        next.set(key, entry);
        continue;
      }
      // 刚滚出可视区的段暂时保留，来回滚动时不必反复重建；重新进入可视区时会再次校验。
      const isVisibleRow = line >= firstVisibleRow && line <= lastVisibleRow;
      if (!isVisibleRow && line >= retentionStart && line <= retentionEnd && entry.color === color) {
        next.set(key, entry);
        continue;
      }
      entry.decoration.dispose();
      entry.marker.dispose();
    }

    const buffer = terminal.buffer.active;
    const cursorRow = buffer.baseY + buffer.cursorY;
    for (const [key, run] of desired) {
      if (next.size >= terminalPromptInputMaxDecorations) {
        break;
      }
      const marker = terminal.registerMarker(run.row - cursorRow);
      if (!marker) {
        continue;
      }
      // bottom 层：同词匹配等 top 层 decoration 的前景色优先生效。
      const decoration = terminal.registerDecoration({
        marker,
        x: run.column,
        width: run.width,
        foregroundColor: color,
        layer: 'bottom',
      });
      if (!decoration) {
        marker.dispose();
        continue;
      }
      next.set(key, { marker, decoration, column: run.column, width: run.width, color });
    }
    terminalPromptInputDecorationsRef.current = next;
  };

  // 提示符覆盖层与输入着色同生共灭：备用屏、AI TUI、会话重放前都必须一并清掉，
  // 否则按行号挂在普通缓冲区上的 decoration 会把颜色染到 vim/top 等全屏程序的同号行上。
  const clearTerminalPromptHighlights = () => {
    disposeTerminalPromptInputDecorations();
    updateTerminalPromptInputRows(new Set());
    const overlay = terminalPromptHighlightOverlayRef.current;
    if (!overlay?.hasChildNodes()) {
      return;
    }
    overlay.replaceChildren();
    const container = containerRef.current;
    if (container) {
      syncTerminalHighlightOverlaySize(overlay, container);
    }
  };

  // 提示符识别基于 xterm 解析后的普通缓冲区，同一流程覆盖 SSH、本地 Shell 与缓存重放。
  const refreshTerminalPromptHighlights = () => {
    const terminal = terminalRef.current;
    const container = containerRef.current;
    const overlay = terminalPromptHighlightOverlayRef.current;
    if (
      !terminal
      || !container
      || !overlay
      || terminal.buffer.active.type !== 'normal'
      || isAiAgentTerminalSessionRef.current
    ) {
      clearTerminalPromptHighlights();
      return;
    }

    // AI TUI 和备用屏不绘制 Shell 提示符，只有实际需要高亮时才测量布局。
    const metrics = resolveTerminalHighlightMetrics();
    if (!metrics) {
      clearTerminalPromptHighlights();
      return;
    }

    const { matches, inputs } = scanTerminalPromptLines(
      terminal,
      metrics.firstVisibleRow,
      metrics.lastVisibleRow + 1,
    );
    const colors = terminalPromptHighlightColorsRef.current;
    const elements: SVGElement[] = [];
    for (const match of matches) {
      const logicalLine = translateTerminalBufferLineWithWrap(terminal, match.row);
      for (const segment of match.segments) {
        const range = resolveTerminalMatchRange(
          terminal,
          match.row,
          logicalLine.offsets,
          segment.start,
          segment.end - segment.start,
        );
        if (!range) {
          continue;
        }
        const segmentHighlight = terminalMatchRangeToHighlightStrips(range, metrics);
        for (const strip of segmentHighlight.strips) {
          const width = Math.max(0, strip.right - strip.left - terminalPromptSegmentHorizontalInsetPx * 2);
          if (width <= 0) {
            continue;
          }
          const underline = document.createElementNS(terminalHighlightSvgNamespace, 'rect');
          underline.setAttribute('class', 'terminal-prompt-segment-underline');
          underline.setAttribute('x', formatTerminalHighlightSvgNumber(strip.left + terminalPromptSegmentHorizontalInsetPx));
          underline.setAttribute('y', formatTerminalHighlightSvgNumber(strip.bottom - terminalPromptSegmentUnderlineHeightPx));
          underline.setAttribute('width', formatTerminalHighlightSvgNumber(width));
          underline.setAttribute('height', `${terminalPromptSegmentUnderlineHeightPx}`);
          underline.setAttribute('rx', '1');
          underline.setAttribute('fill', colors.segments[segment.kind]);
          elements.push(underline);
        }
      }
    }

    // 输入区：命令文字着色（可选描粗）+ 侧标。空提示符只预先覆盖行尾空白，保证首个键入字符立即着色，但不画侧标。
    const inputColors = resolveTerminalPromptInputColors();
    const inputRuns: TerminalMatchDecorationRange[] = [];
    const inputRows = new Set<number>();
    // 开关关闭时输入集合为空：下方同步会回收已有 decoration 并清空行号栏侧标。
    const activeInputs = terminalCommandInputHighlightRef.current ? inputs : [];
    for (const input of activeInputs) {
      inputRuns.push(...collectTerminalPromptInputCellRuns(
        terminal,
        input,
        metrics.firstVisibleRow,
        metrics.lastVisibleRow + 1,
      ));
      if (!input.hasCommand) {
        continue;
      }
      for (let row = input.row; row < input.endRowExclusive; row += 1) {
        if (row >= metrics.firstVisibleRow && row <= metrics.lastVisibleRow) {
          inputRows.add(row);
        }
      }
    }
    if (terminalCommandInputHighlightRef.current) {
      syncTerminalPromptInputEmphasisStyle(terminalCommandInputBoldRef.current ? inputColors.foreground : null);
      syncTerminalPromptInputDecorations(
        terminal,
        inputRuns,
        inputColors.foreground,
        metrics.firstVisibleRow,
        metrics.lastVisibleRow,
      );
    } else if (terminalPromptInputDecorationsRef.current.size > 0) {
      // 关闭开关时连同可视区外暂留的段一起回收，避免滚回去时残留旧颜色。
      disposeTerminalPromptInputDecorations();
    }
    updateTerminalPromptInputRows(inputRows);

    if (!isTerminalGutterVisible() && inputRows.size > 0) {
      // 本地终端没有行号栏：在正文左侧 4px 内边距里画竖条（留 1px 与文字隔开），连续输入行合并成一段。
      const markX = Math.max(0, metrics.leftBase - terminalPromptInputMarkWidthPx - 1);
      const sortedRows = [...inputRows].sort((first, second) => first - second);
      let groupStart = sortedRows[0];
      let previousRow = sortedRows[0];
      const pushMark = (startRow: number, endRow: number) => {
        const mark = document.createElementNS(terminalHighlightSvgNamespace, 'rect');
        mark.setAttribute('class', 'terminal-prompt-input-mark');
        mark.setAttribute('x', formatTerminalHighlightSvgNumber(markX));
        mark.setAttribute('y', formatTerminalHighlightSvgNumber(
          metrics.topBase + (startRow - metrics.firstVisibleRow) * metrics.cellHeight,
        ));
        mark.setAttribute('width', `${terminalPromptInputMarkWidthPx}`);
        mark.setAttribute('height', formatTerminalHighlightSvgNumber(
          Math.max(1, (endRow - startRow + 1) * metrics.cellHeight),
        ));
        mark.setAttribute('rx', '1');
        mark.setAttribute('fill', inputColors.mark);
        elements.push(mark);
      };
      for (const row of sortedRows.slice(1)) {
        if (row !== previousRow + 1) {
          pushMark(groupStart, previousRow);
          groupStart = row;
        }
        previousRow = row;
      }
      pushMark(groupStart, previousRow);
    }

    syncTerminalHighlightOverlaySize(overlay, container);
    overlay.replaceChildren(...elements);
  };

  const scheduleTerminalPromptHighlightRefresh = () => {
    if (terminalPromptHighlightFrameRef.current !== null) {
      return;
    }
    terminalPromptHighlightFrameRef.current = window.requestAnimationFrame(() => {
      terminalPromptHighlightFrameRef.current = null;
      refreshTerminalPromptHighlights();
    });
  };

  const refreshTerminalMatchHighlights = () => {
    const terminal = terminalRef.current;
    const container = containerRef.current;
    const overlay = terminalMatchOverlayRef.current;
    const selectionSnapshot = resolveTerminalSelectionSnapshot();
    const search = searchResultsRef.current;
    if (!terminal || !container || !overlay || (!search && (!terminalMatchSelectionRef.current || !selectionSnapshot))) {
      clearTerminalMatchOverlay();
      return;
    }

    const metrics = resolveTerminalHighlightMetrics();
    if (!metrics) {
      clearTerminalMatchOverlay();
      return;
    }

    if (!search && selectionSnapshot && !terminal.hasSelection()) {
      restoreTerminalSelectionFromSnapshot(selectionSnapshot);
    }

    const term = normalizeTerminalMatchSelection(selectionSnapshot?.text ?? '');
    if (!search && !term) {
      clearTerminalMatchOverlay();
      return;
    }

    const buffer = terminal.buffer.active;
    // 搜索高频单字时，优先给屏内命中分配绘制额度，避免屏外预绘占满上限。
    const overscan = search ? 0 : terminalMatchHighlightOverscanRows;
    const firstHighlightedRow = Math.max(0, buffer.viewportY - overscan);
    const lastHighlightedRowExclusive = Math.min(
      buffer.length,
      buffer.viewportY + terminal.rows + overscan,
    );
    const ranges = search
      ? search.visible(firstHighlightedRow, lastHighlightedRowExclusive, search.active, terminalMatchHighlightMaxRanges)
      : collectTerminalMatchRanges(terminal, term, firstHighlightedRow, lastHighlightedRowExclusive, terminalMatchHighlightMaxRanges);
    const active = search?.at(search.active);
    if (active && active.row < lastHighlightedRowExclusive &&
        active.row + Math.ceil((active.col + active.size) / terminal.cols) > firstHighlightedRow) {
      ranges.push(active);
    }

    const paths: SVGPathElement[] = [];
    const matchHighlightColors = search ? searchColors : resolveTerminalMatchHighlightColors(isDarkThemeRef.current);
    syncTerminalMatchDecorations(ranges, matchHighlightColors.foreground, active);
    for (const range of ranges) {
      const colors = range === active ? activeSearchColors : matchHighlightColors;
      const resolved = terminalMatchRangeToHighlightStrips(range, metrics);
      if (!resolved.strips.length) {
        continue;
      }
      const pathValue = buildTerminalHighlightPath(resolved.strips, resolved.metrics.cornerRadius);
      if (pathValue) {
        paths.push(createTerminalHighlightPathElement(
          range === active ? 'terminal-search-active' : 'terminal-match-rounded-shape',
          colors.background,
          colors.border,
          pathValue,
        ));
      }
    }

    syncTerminalHighlightOverlaySize(overlay, container);
    overlay.replaceChildren(...paths);
  };

  const scheduleTerminalMatchHighlightRefresh = () => {
    if (terminalMatchHighlightFrameRef.current !== null) {
      return;
    }

    terminalMatchHighlightFrameRef.current = window.requestAnimationFrame(() => {
      terminalMatchHighlightFrameRef.current = null;
      refreshTerminalMatchHighlights();
    });
  };

  // 卸载时统一终止所有帧和 decoration；DOM 元素本身仍由工作区创建并移除。
  const disposeTerminalHighlightController = () => {
    const frameRefs = [
      terminalMatchHighlightFrameRef,
      terminalPromptHighlightFrameRef,
      terminalSelectionOverlayFrameRef,
      terminalSelectionDragFrameRef,
    ];
    for (const frameRef of frameRefs) {
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    }
    terminalSelectionDragActiveRef.current = false;
    terminalPrimaryButtonDownRef.current = false;
    clearTerminalMatchDecorations();
    disposeTerminalPromptInputDecorations();
  };

  return {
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
    terminalPromptInputRowsRef,
    terminalSelectionOverlayRef,
    terminalSelectionRestoreActiveRef,
    verifyTerminalSelectionDragPointerState,
  };
}
