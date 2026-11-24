// tests/ipc-contract.test.js
// IPC 契约门禁：preload 转发的每个 channel 必须在 main 注册（safeHandle/ipcMain.handle），
// 防止「渲染端调用即 invoke 失败」的运行时断裂回流。
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src', 'main');
const read = f => fs.readFileSync(path.join(SRC, f), 'utf8');

function collectChannels() {
  // main.js + mcp.js 内全部注册点（safeHandle 包装 + 裸 handle 两种形态）
  const src = read('main.js') + read('mcp.js');
  const reg = new Set();
  for (const m of src.matchAll(/ipcMain[.]handle[(]\s*['"]([^'"]+)['"]/g)) reg.add(m[1]);
  for (const m of src.matchAll(/safeHandle[(]\s*['"]([^'"]+)['"]/g)) reg.add(m[1]);
  return reg;
}

test('preload 转发的 channel 全部已在主进程注册', () => {
  const registered = collectChannels();
  const pre = read('preload.js');
  const missing = [];
  for (const m of pre.matchAll(/invoke[(]\s*['"]([^'"]+)['"]/g)) {
    if (!registered.has(m[1])) missing.push(m[1]);
  }
  assert.deepStrictEqual(missing, [], '这些 channel 渲染端会调到但主进程没注册: ' + missing.join(', '));
});

test('事件监听类 channel（on*)允许只注册不转发', () => {
  // win:onMaximize 这类是 webContents.send 单向事件，不需要 invoke——只要存在注册即可
  const registered = collectChannels();
  assert.ok(registered.size >= 100, '注册基数异常偏小: ' + registered.size);
});

test('内部 require 闭环：src/main 互相引用的相对路径都存在', () => {
  const bad = [];
  for (const f of fs.readdirSync(SRC).filter(x => x.endsWith('.js'))) {
    const src = read(f);
    for (const m of src.matchAll(/require[(]\s*'\.\/([^']+)'/g)) {
      const t = m[1];
      if (!fs.existsSync(path.join(SRC, t)) && !fs.existsSync(path.join(SRC, t + '.js'))) {
        bad.push(f + ' -> ./' + t);
      }
    }
  }
  assert.deepStrictEqual(bad, []);
});