// tests/scheduler-enable.test.js
// 使能开关门禁：autoBackupEnabled=false 时调度器必须完全静默。
// 背景：preset 默认是 'weekly'，不判开关会导致「界面显示未开启、后台每周照跑」。
'use strict';
require('./_setup');

const test = require('node:test');
const assert = require('node:assert/strict');

const mockStore = require('./_mock-store');
require.cache[require.resolve('../src/main/store')] = { exports: mockStore };

const scheduler = require('../src/main/scheduler');

test('resolveExpr：开关关闭时一律 null（不论 preset / cron 是什么）', () => {
  mockStore.set('autoBackupEnabled', false);
  mockStore.set('autoBackupPreset', 'weekly');
  mockStore.set('autoBackupCron', '');
  assert.equal(scheduler.resolveExpr(), null);

  mockStore.set('autoBackupCron', '0 3 * * *');
  assert.equal(scheduler.resolveExpr(), null, '开关关闭时自定义 cron 也不该生效');
});

test('resolveExpr：开启后按 custom → preset 顺序解析', () => {
  mockStore.set('autoBackupEnabled', true);

  mockStore.set('autoBackupCron', '*/5 * * * *');
  mockStore.set('autoBackupPreset', 'daily');
  assert.equal(scheduler.resolveExpr(), '*/5 * * * *', '自定义 cron 优先');

  mockStore.set('autoBackupCron', '');
  assert.equal(scheduler.resolveExpr(), '0 3 * * *', '其次按 preset');

  mockStore.set('autoBackupPreset', 'off');
  assert.equal(scheduler.resolveExpr(), null, 'off = 不调度');
});

test('resolveExpr：默认（未设置过的）配置 = 关闭，不产生任何表达式', () => {
  // mockStore 的默认值：autoBackupEnabled=false / autoBackupPreset='weekly'
  assert.equal(scheduler.resolveExpr(), null, '出厂默认不该自动备份');
});
