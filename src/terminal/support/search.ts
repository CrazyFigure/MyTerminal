import type { Terminal } from '@xterm/xterm';
import type { TerminalMatchRange } from './core';
import { resolveTerminalMatchRange } from './highlights';
import { translateTerminalBufferLineWithWrap } from './selection';

// 每个逻辑行只存一次折行信息，跳转和可见区绘制时才换算单元格，避免高频单字逐个遍历整行。
export function indexTerminalSearch(terminal: Terminal, query: string) {
  const lines: { row: number; offsets: number[]; start: number; hits: number[] }[] = [];
  let count = 0;
  const buffer = terminal.buffer.active;
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  // 回滚裁剪后第 0 行即使是续行，也要把剩余内容纳入搜索。
  for (let row = 0; query && row < buffer.length;) {
    const logical = translateTerminalBufferLineWithWrap(terminal, row);
    const hits: number[] = [];
    for (let match = pattern.exec(logical.text); match; match = pattern.exec(logical.text)) {
      hits.push(match.index);
    }
    if (hits.length) {
      lines.push({ row, offsets: logical.offsets, start: count, hits });
      count += hits.length;
    }
    row = logical.endRowExclusive;
  }

  const resolve = (line: typeof lines[number], index: number) =>
    resolveTerminalMatchRange(terminal, line.row, line.offsets, line.hits[index - line.start], query.length);

  // 可见区仅绘制有限数量的背景，当前命中单独绘制，导航和计数始终覆盖整个缓冲区。
  function visible(first: number, end: number, active: number, limit: number) {
    const ranges: TerminalMatchRange[] = [];
    for (const line of lines) {
      if (line.row >= end || ranges.length >= limit) break;
      if (line.row + line.offsets.length <= first) continue;
      const startOffset = line.offsets[first - line.row] ?? 0;
      const endOffset = line.offsets[end - line.row] ?? Infinity;
      for (let i = 0; i < line.hits.length && ranges.length < limit; i++) {
        if (line.hits[i] + query.length <= startOffset) continue;
        if (line.hits[i] >= endOffset) break;
        const index = line.start + i;
        if (index === active) continue;
        const range = resolve(line, index);
        if (range) ranges.push(range);
      }
    }
    return ranges;
  }

  function at(index: number) {
    const line = lines.find(item => index >= item.start && index < item.start + item.hits.length);
    return line && resolve(line, index);
  }

  return { count, visible, at };
}

export type TerminalSearchResults = ReturnType<typeof indexTerminalSearch> & { active: number };
