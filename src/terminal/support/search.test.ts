import assert from 'node:assert/strict';
import test from 'node:test';
import { Terminal } from '@xterm/xterm';
import { terminalDefaultScrollbackRows } from './core';
import { indexTerminalSearch } from './search';

// 使用真实的 xterm 解析 ANSI、宽字符和折行，避免用字符串数组模拟缓冲区坐标。
async function write(terminal: Terminal, content: string) {
  await new Promise<void>(resolve => terminal.write(content, resolve));
}

test('搜索覆盖所有回滚行及当前屏幕，绘制上限不影响末条定位', async t => {
  const terminal = new Terminal({ rows: 10, cols: 24, scrollback: terminalDefaultScrollbackRows });
  t.after(() => terminal.dispose());
  await write(terminal, Array.from({ length: 5100 }, (_, i) => `line[${i}]`).join('\r\n'));
  const results = indexTerminalSearch(terminal, 'LINE[');
  assert.equal(results.count, 5010);
  assert.equal(indexTerminalSearch(terminal, '[89]').count, 0);
  assert.equal(indexTerminalSearch(terminal, '[90]').count, 1);
  assert.deepEqual(results.at(5009), { row: 5009, col: 0, size: 5 });
  assert.deepEqual(results.visible(5000, 5010, 5000, 2).map(hit => hit.row), [5001, 5002]);
});

test('中文和 ANSI 颜色按单元格定位，匹配可跨软换行，不能跨硬换行', async t => {
  const terminal = new Terminal({ rows: 5, cols: 8 });
  t.after(() => terminal.dispose());
  await write(terminal, '中文12\x1b[31mAb.cd\x1b[0m\r\nef');
  const results = indexTerminalSearch(terminal, 'ab.cd');
  assert.deepEqual(results.at(0), { row: 0, col: 6, size: 5 });
  assert.deepEqual(results.visible(1, 2, -1, 10), [results.at(0)]);
  assert.equal(indexTerminalSearch(terminal, 'cdef').count, 0);
  assert.equal(indexTerminalSearch(terminal, '31m').count, 0);
  assert.equal(indexTerminalSearch(terminal, '').count, 0);
});

test('回滚区首行被裁成续行时仍能搜索，同一行的多处命中可分别跳转', async t => {
  const terminal = new Terminal({ rows: 2, cols: 8, scrollback: 1 });
  t.after(() => terminal.dispose());
  await write(terminal, '12345678foo foo!abcdefghij');
  assert.equal(terminal.buffer.active.getLine(0)?.isWrapped, true);
  const results = indexTerminalSearch(terminal, 'foo');
  assert.equal(results.count, 2);
  assert.deepEqual(results.at(1), { row: 0, col: 4, size: 3 });
});
