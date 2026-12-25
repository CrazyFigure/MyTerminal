// 用真实 xterm 解析 SSH 控制序列，固定宿主和字格尺寸以便核对滚动范围。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import React from 'react';
import { renderToString } from 'react-dom/server';

const require = createRequire(import.meta.url);
const { Terminal } = require('@xterm/xterm');
const { UnicodeGraphemesAddon } = require('@xterm/addon-unicode-graphemes');
const bundle = await build({
  entryPoints: ['src/terminal/useTerminalLayoutController.ts'],
  bundle: true, write: false, platform: 'node', external: ['react'],
});
const api = {};
new Function('module', 'require', bundle.outputFiles[0].text)(api, require);
globalThis.window = { getComputedStyle: () => ({ width: '974px' }) };

// 120 个 8px 字格加上宿主已包含的 14px 滚动条。
async function verify(run) {
  const term = new Terminal({ cols: 120, rows: 20, allowProposedApi: true });
  term.loadAddon(new UnicodeGraphemesAddon());
  term.unicode.activeVersion = '15-graphemes';
  const style = {};
  // Node 下没有 DOM 渲染器，仅补齐布局读取的尺寸，缓冲区和重排走真实终端。
  const view = {
    element: { style },
    _core: { _renderService: { dimensions: { css: { cell: { width: 8 } } } } },
    get cols() { return term.cols; },
    get rows() { return term.rows; },
    buffer: term.buffer,
    resize: term.resize.bind(term),
  };
  const editing = { current: false };
  let layout;
  function Harness() {
    layout = api.exports.useTerminalLayoutController({
      containerRef: { current: {} },
      terminalHostRef: { current: { clientWidth: 974, clientHeight: 400 } },
      fitAddonRef: { current: { proposeDimensions: () => ({ cols: 120, rows: 20 }) } },
      terminalRef: { current: view },
      sessionRef: { current: { id: 'ssh', kind: 'ssh' } },
      terminalLineWrapModeRef: { current: 'horizontal' },
      terminalLocalInputEditingRef: editing,
      terminalActiveReplayRef: { current: null },
      hasRecentLocalTerminalInputForCursorFollow: () => editing.current,
      hasPendingTerminalWrites: () => false,
      setTerminalHasHorizontalOverflow() {},
      syncTerminalAuxiliaryLayerSizes() {},
    });
    return null;
  }
  renderToString(React.createElement(Harness));
  try {
    await run(async (data, expected) => {
      await new Promise(resolve => term.write(data, resolve));
      const size = layout.resolveTerminalLayoutSize();
      assert.equal(size.renderCols, expected);
      assert.equal(size.remoteCols, expected);
      layout.applyTerminalLayoutSize(size);
      assert.equal(style.width, expected === 120 ? '100%' : (974 + (expected - 120) * 8) + 'px');
    }, editing);
  } finally {
    term.dispose();
  }
}

const line = n => 'x'.repeat(n);
await verify(async write => {
  // scp 风格的满宽进度覆盖，及连续略微增长的独立长行。
  await write('\r' + '50%'.padStart(120) + '\r' + '100%'.padStart(120) + '\r\n', 120);
  await write(line(121) + '\r\n', 121);
  await write(line(124) + '\r\n', 124);
});
await verify(async write => {
  // 光标所在行暂不重排，等待覆盖或换行，避免把瞬时进度写进会话宽度。
  await write(line(125), 120);
  await write('\r\x1b[2K\x1b[A\r\x1b[2KDone\r\n', 120);
  await write(line(125), 120);
  await write('\r\n', 125);
});
await verify(async write => {
  await write(line(119) + '中\r\n', 121);
  await write(line(1008) + '\r\n', 1000);
});
await verify(async write => {
  // 显式空格占据列宽，不能当作宽字符前的空占位丢掉。
  await write(line(119) + ' 中\r\n', 122);
});
await verify(async write => {
  // Compose 风格的上移、清行和对齐输出。相同位置跟随 PTY 增长的帧不能反复扩列。
  await write('[+] Running 1/2\r\n' + 'Container web Started'.padEnd(115) + ' 1.0s\r\n', 120);
  await write('\x1b[A\r\x1b[2K' + line(122) + '\r\n', 122);
  await write('\x1b[A\r\x1b[2K' + line(124) + '\r\n', 122);
});
await verify(async (write, editing) => {
  editing.current = true;
  await write(line(121), 129);
  await write('x', 129);
});
console.log('SSH 横向列宽与滚动范围验证通过');
