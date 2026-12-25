import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { Tooltip } from '../components/Tooltip';
import { translate, type TranslationKey } from '../i18n';
import type { UiLanguage } from '../types';
import { indexTerminalSearch, type TerminalSearchResults } from './support/search';
import './TerminalSearch.css';

type Props = {
  terminal: Terminal;
  surface: HTMLDivElement;
  language: UiLanguage;
  resultsRef: RefObject<TerminalSearchResults | null>;
  refresh: () => void;
  close: () => void;
  focusRequest: number;
};

// 搜索面板挂在当前工作区内，独立于会横向滚动的终端画布。
export function TerminalSearch({ terminal, surface, language, resultsRef, refresh, close, focusRequest }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [counter, setCounter] = useState({ current: 0, count: 0 });
  const [avoidTop, setAvoidTop] = useState(false);
  const t = (key: TranslationKey) => translate(language, key);

  useLayoutEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [focusRequest]);

  // 以缓冲区坐标跳转，横向长行也要把命中列带回当前分屏的可见范围。
  function show(results: TerminalSearchResults, jump: boolean) {
    resultsRef.current = results;
    setCounter({ current: results.count ? results.active + 1 : 0, count: results.count });
    const hit = results.at(results.active);
    if (jump && hit) {
      terminal.scrollToLine(Math.max(0, hit.row - Math.floor(terminal.rows / 2)));
      const screen = terminal.element?.querySelector('.xterm-screen')?.getBoundingClientRect();
      if (screen) {
        const cell = screen.width / terminal.cols;
        const viewport = surface.getBoundingClientRect();
        const left = screen.left + hit.col * cell;
        const right = left + Math.min(hit.size, terminal.cols - hit.col) * cell;
        const previousScroll = surface.scrollLeft;
        if (left < viewport.left || right > viewport.right - 16) {
          surface.scrollLeft += left - viewport.left - viewport.width / 4;
        }
        // 缓冲区开头无法继续向下居中，临时让出被面板遮住的行。
        const top = (hit.row - terminal.buffer.active.viewportY) * screen.height / terminal.rows;
        const bar = panel.current?.getBoundingClientRect();
        const visibleRight = right + previousScroll - surface.scrollLeft;
        setAvoidTop(Boolean(bar && visibleRight > bar.left && top < bar.height + 8 && top < screen.height / 2));
      }
    }
    if (!hit) setAvoidTop(false);
    refresh();
  }

  useLayoutEffect(() => {
    if (!query) {
      setCounter({ current: 0, count: 0 });
      setAvoidTop(false);
      return;
    }
    let timer: number | undefined;
    let resized = false;
    // 输入时定位首条，持续输出只更新结果，避免抢走用户的滚动位置。
    function rebuild(jump: boolean) {
      const index = indexTerminalSearch(terminal, query);
      const active = Math.min(resultsRef.current?.active ?? 0, Math.max(0, index.count - 1));
      show({ ...index, active }, jump);
    }
    function schedule() {
      if (timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        // 分屏缩放或 SSH 自动扩列会改变命中坐标，仅在仍操作搜索框时重新定位。
        rebuild(resized && document.activeElement === input.current);
        resized = false;
      }, 150);
    }
    rebuild(true);
    const write = terminal.onWriteParsed(schedule);
    const resize = terminal.onResize(() => {
      resized = true;
      schedule();
    });
    return () => {
      write.dispose();
      resize.dispose();
      window.clearTimeout(timer);
      resultsRef.current = null;
      refresh();
    };
  }, [query, terminal]);

  function move(direction: number) {
    const results = resultsRef.current;
    if (!results?.count) return;
    const active = (results.active + direction + results.count) % results.count;
    show({ ...results, active }, true);
  }

  return (
    <div className={`terminal-search${avoidTop ? ' is-bottom' : ''}`} ref={panel}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Escape') close();
        if (event.key === 'Enter' && event.target === input.current) {
          event.preventDefault();
          move(event.shiftKey ? -1 : 1);
        }
      }}>
      <div className="terminal-search-bar">
        <Search size={15} aria-hidden />
        <input ref={input} aria-label={t('terminalMenuSearch')} placeholder={t('terminalMenuSearch')}
          spellCheck={false} value={query} onChange={event => setQuery(event.target.value)} />
        <output aria-live="polite">{query && `${counter.current}/${counter.count}`}</output>
        <Tooltip content={t('terminalSearchPrevious')} shortcut="Shift+Enter">
          <button type="button" aria-label={t('terminalSearchPrevious')} disabled={!counter.count}
            onMouseDown={event => event.preventDefault()} onClick={() => move(-1)}><ChevronUp size={16} /></button>
        </Tooltip>
        <Tooltip content={t('terminalSearchNext')} shortcut="Enter">
          <button type="button" aria-label={t('terminalSearchNext')} disabled={!counter.count}
            onMouseDown={event => event.preventDefault()} onClick={() => move(1)}><ChevronDown size={16} /></button>
        </Tooltip>
        <Tooltip content={t('close')} shortcut="Esc">
          <button type="button" aria-label={t('close')} onClick={close}><X size={16} /></button>
        </Tooltip>
      </div>
    </div>
  );
}
