// tests/_setup.js — 在离线/无依赖环境下注入第三方模块 stub
// 让 tests/ 目录下的测试无需 npm install 即可运行

const Module = require('module');

// node-cron stub：scheduler.js 只需要 schedule/validate
const nodeCronStub = {
  schedule: (expr, cb) => ({
    stop: () => {},
    start: () => {},
    destroy: () => {}
  }),
  validate: () => true
};

// electron-store stub：用一个普通对象替代
class FakeStore {
  constructor() { this.store = {}; }
  get(k) { return this.store[k]; }
  set(k, v) { this.store[k] = v; }
}
// store.js 写法是 `const Store = require('electron-store'); new Store(...)`
// 所以 require 必须直接返回构造函数
const electronStoreStub = FakeStore;

// 拦截 require
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'node-cron') return 'node-cron';
  if (request === 'electron-store') return 'electron-store';
  if (request === 'electron') return 'electron';   // 让 secret-store 的 try/catch 拿到 stub
  return origResolve.call(this, request, ...rest);
};
require.cache['node-cron'] = {
  id: 'node-cron',
  filename: 'node-cron',
  loaded: true,
  exports: nodeCronStub
};
require.cache['electron-store'] = {
  id: 'electron-store',
  filename: 'electron-store',
  loaded: true,
  exports: electronStoreStub
};
// electron 默认空 stub（无 safeStorage，secret-store 走降级路径）
// 各测试可用 require.cache['electron'] = { exports: { safeStorage: ... } } 覆盖
require.cache['electron'] = {
  id: 'electron',
  filename: 'electron',
  loaded: true,
  exports: {}
};
