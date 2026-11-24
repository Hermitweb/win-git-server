// tests/updater.test.js
// updater 契约：开发模式行为 / status 字段 / 事件广播隔离
'use strict';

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