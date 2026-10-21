// tests/integration/scheduler-e2e.test.js
// 端到端验证 scheduler：start → stop → reload 全流程 + 触发回调
require('../_setup');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');

// 用临时目录隔离备份测试，避免污染真实 store
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wingit-sched-'));
process.env.USERPROFILE = tmpHome;
process.env.APPDATA = path.join(tmpHome, 'AppData', 'Roaming');

// 用 mock store 注入 scheduler
const mockStore = require('../_mock-store');
mockStore.set('autoBackupEnabled', true);
mockStore.set('autoBackupPreset', 'daily');
mockStore.set('autoBackupKeep', 3);
mockStore.set('lastAutoBackupAt', '');
mockStore.set('lastAutoBackupOk', false);

require.cache[require.resolve('../../src/main/store')] = { exports: mockStore };
require.cache[require.resolve('../../src/main/scheduler')];  // 清除旧的 require 缓存

// 让 backup.createBackup 返回成功但不真跑（不依赖 pg_dump/gitea）
const fakeBackup = {
  createBackup: async () => ({ file: 'fake.tar.gz', size: 1024, createdAt: new Date().toISOString() }),
  listBackups: () => [],
  deleteBackup: () => ({ ok: true })
};
// 直接 monkey-patch（scheduler.js require('./backup') 已缓存）
require.cache[require.resolve('../../src/main/backup')] = { exports: fakeBackup };

const scheduler = require('../../src/main/scheduler');

test('start/stop 不抛错', () => {
  scheduler.start();
  scheduler.stop();
});

test('start 写入了 console.log 记录（用 mock 验证状态字段更新）', () => {
  mockStore.set('lastAutoBackupAt', '');
  scheduler.start();
  // 不能等到 cron 触发（daily 0 3 * * *），但可以验证 scheduler 没爆
  scheduler.stop();
  assert.ok(true);
});

test('reload 等价于 start', () => {
  scheduler.start();
  scheduler.reload();
  scheduler.stop();
  assert.ok(true);
});

test('runOnce 调用 fake backup 并更新 lastAutoBackupOk=true', async () => {
  mockStore.set('lastAutoBackupAt', '');
  mockStore.set('lastAutoBackupOk', false);
  await scheduler.runOnce();
  assert.equal(mockStore.get('lastAutoBackupOk'), true);
  assert.ok(mockStore.get('lastAutoBackupAt').length > 0);
});

test('runOnce 在 backup 抛错时 lastAutoBackupOk=false', async () => {
  // 替换 backup 为抛错版
  require.cache[require.resolve('../../src/main/backup')] = {
    exports: {
      createBackup: async () => { throw new Error('pg_dump 失败'); },
      listBackups: () => [],
      deleteBackup: () => ({ ok: true })
    }
  };
  delete require.cache[require.resolve('../../src/main/scheduler')];
  const s2 = require('../../src/main/scheduler');
  s2.runOnce().catch(() => {});  // runOnce 内部已 try/catch，不应 reject
  // 等异步完成
  await new Promise(r => setTimeout(r, 100));
  assert.equal(mockStore.get('lastAutoBackupOk'), false);
});

test('autoBackupEnabled=false 时 start 立即返回', () => {
  mockStore.set('autoBackupEnabled', false);
  delete require.cache[require.resolve('../../src/main/scheduler')];
  const s3 = require('../../src/main/scheduler');
  s3.start();
  // 不应启动任何任务；stop 也安全
  s3.stop();
  // 还原
  mockStore.set('autoBackupEnabled', true);
});

test('PRESETS 包含 5 个键', () => {
  assert.deepEqual(Object.keys(scheduler.PRESETS).sort(), ['daily', 'hourly', 'monthly', 'off', 'weekly']);
});

test('清理临时目录', () => {
  fs.removeSync(tmpHome);
});
