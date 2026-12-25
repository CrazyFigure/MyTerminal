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
  // 编辑中的序号独立于实时计数，后台输出刷新时保留尚未提交的输入。
  const [draft, setDraft] = useState<string | null>(null);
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
    if (!hit) {
      setDraft(null);
      setAvoidTop(false);
    }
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
    // 新关键词从最新命中开始，输出刷新和分屏缩放保留已选序号。
    function rebuild(jump: boolean) {
      const index = indexTerminalSearch(terminal, query);
      const last = Math.max(0, index.count - 1);
      const previous = resultsRef.current;
      const active = previous?.count ? Math.min(previous.active, last) : last;
      show({ ...index, active }, jump);
    }
    function schedule() {
      if (timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        // 分屏缩放或 SSH 自动扩列会改变命中坐标，仅在仍操作搜索框时重新定位。
        rebuild(resized && !!panel.current?.contains(document.activeElement));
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
    setDraft(null);
    show({ ...results, active }, true);
  }

  // 界面从 1 开始计数。空值、越界或过期序号回退到当前项，不改变终端位置。
  function jumpToNumber(value: string) {
    const results = resultsRef.current;
    const number = Number(value);
    setDraft(null);
    if (!results || !/^\d+$/.test(value) || number < 1 || number > results.count) return;
    show({ ...results, active: number - 1 }, true);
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
        <input ref={input} aria-label={t('terminalSearchPlaceholder')} placeholder={t('terminalSearchPlaceholder')}
          spellCheck={false} value={query} onChange={event => setQuery(event.target.value)} />
        {query && (
          <div className="terminal-search-counter">
            {counter.count ? (
              <Tooltip content={t('terminalSearchJump')} shortcut="Enter">
                <input
                  aria-label={t('terminalSearchJump')}
                  inputMode="numeric"
                  value={draft ?? counter.current}
                  style={{ width: `calc(${Math.max(2, String(counter.count).length)}ch + 10px)` }}
                  onFocus={event => event.currentTarget.select()}
                  onChange={event => setDraft(event.target.value)}
                  onBlur={() => setDraft(null)}
                  onKeyDown={event => {
                    if (event.nativeEvent.isComposing || event.key !== 'Enter') return;
                    event.preventDefault();
                    jumpToNumber(event.currentTarget.value);
                    event.currentTarget.select();
                  }}
                />
              </Tooltip>
            ) : '0'}
            <span aria-live="polite">/{counter.count}</span>
          </div>
        )}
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
