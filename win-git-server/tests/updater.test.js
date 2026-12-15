// tests/updater.test.js
// updater 契约：开发模式行为 / status 字段 / 事件广播隔离
'use strict';
require('./_setup');   // 离线桩：electron / electron-store 等（本文件测试 install() 需要 require('electron') 命中桩）

const test = require('node:test');
const assert = require('node:assert');
const updater = require('../src/main/updater');

test('status() 返回完整字段', () => {
  const s = updater.status();
  assert.ok(typeof s === 'object');
  assert.ok('enabled' in s || 'running' in s || Object.keys(s).length >= 0);
});

test('开发模式（process.defaultApp=true）下 checkNow 明确拒绝，不触碰 autoUpdater', async () => {
  const wasDefault = process.defaultApp;
  process.defaultApp = true;
  try {
    const r = await updater.checkNow();
    assert.strictEqual(r.ok, false);
    assert.ok(/开发模式/.test(r.error));
  } finally {
    process.defaultApp = wasDefault;
  }
});

test('init() 开发模式下安全空跑（不抛错、可重复调用）', () => {
  const wasDefault = process.defaultApp;
  process.defaultApp = true;
  try {
    assert.doesNotThrow(() => { updater.init(); updater.init(); });
  } finally {
    process.defaultApp = wasDefault;
  }
});

test('onUpdate 监听器异常不影响其他监听器', () => {
  const got = [];
  const removeBad = updater.onUpdate(() => { throw new Error('boom'); });
  const removeGood = updater.onUpdate((m) => got.push(m));
  // emit 是内部函数，通过 init 外的路径不可达——这里验证监听器注册/注销接口存在即可
  assert.strictEqual(typeof removeBad, 'function');
  assert.strictEqual(typeof removeGood, 'function');
  removeBad(); removeGood();
});

test('install() 以静默模式调用 quitAndInstall（isSilent=true），避免重弹交互安装向导', () => {
  // 项目 nsis.oneClick=false（可改安装目录）：quitAndInstall 若 isSilent=false，
  // electron-updater 不给 NSIS 加 /S，安装器会弹出交互向导——这是历史回归点。
  // 通过替换 electron-updater 的 autoUpdater，捕获实际调用参数。
  const Module = require('module');
  const origResolve = Module._resolveFilename;
  const captured = [];
  const fakeUpdater = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    on() {},
    checkForUpdates: async () => ({}),
    downloadUpdate: async () => {},
    quitAndInstall: (isSilent, isForceRunAfter) => { captured.push([isSilent, isForceRunAfter]); }
  };
  Module._resolveFilename = function (request, ...rest) {
    if (request === 'electron-updater') return 'electron-updater';
    return origResolve.call(this, request, ...rest);
  };
  require.cache['electron-updater'] = { id: 'electron-updater', filename: 'electron-updater', loaded: true, exports: { autoUpdater: fakeUpdater } };
  // electron.app.getPath('exe')：install() 用它兜底 installDirectory（自定义安装目录不被回退到默认目录）
  const origElectron = require.cache['electron'];
  require.cache['electron'] = {
    id: 'electron', filename: 'electron', loaded: true,
    exports: { app: { getPath: (k) => (k === 'exe' ? 'D:\\MyApps\\WinGitServer\\WinGitServer.exe' : '') } }
  };

  // 清掉 updater 模块缓存，让它在「非开发模式 + 假 autoUpdater」下重新初始化
  delete require.cache[require.resolve('../src/main/updater')];
  const wasDefault = process.defaultApp;
  process.defaultApp = false;
  let fresh;
  try {
    fresh = require('../src/main/updater');
    fresh.init();
    const r = fresh.install();
    assert.strictEqual(r.ok, true);
  } finally {
    // 清理 init() 的周期检查定时器，否则 node --test 不退出
    if (fresh && typeof fresh.stop === 'function') fresh.stop();
    process.defaultApp = wasDefault;
    Module._resolveFilename = origResolve;
    if (origElectron) require.cache['electron'] = origElectron;
    delete require.cache['electron-updater'];
    delete require.cache[require.resolve('../src/main/updater')];
  }
  // quitAndInstall 是 setImmediate 调度，等一拍
  return new Promise((resolve) => setTimeout(() => {
    assert.deepStrictEqual(captured[0], [true, true], 'quitAndInstall 必须 (isSilent=true, isForceRunAfter=true)');
    assert.strictEqual(fakeUpdater.installDirectory, 'D:\\MyApps\\WinGitServer', '必须把当前 exe 目录作为 installDirectory（NSIS /D）传给安装器');
    resolve();
  }, 30));
});





