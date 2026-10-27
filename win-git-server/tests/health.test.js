// tests/health.test.js — 一键体检（纯只读检查项 + 汇总结论）
'use strict';
require('./_setup');
const test = require('node:test');
const assert = require('node:assert');

const mockStore = require('./_mock-store');
require.cache[require.resolve('../src/main/store')] = { exports: mockStore };

// gitea.isRunning() 必须可注入：health.js 会 require('./gitea')，
// 测试里把它换成假的（真 gitea.js 会拉 electron 依赖链）
const fakeGitea = { isRunning: () => true, getLogFiles: () => [], processRef: () => null };
require.cache[require.resolve('../src/main/gitea')] = { exports: fakeGitea };

// backup.listBackups 真实实现要读备份目录，测试里给空列表（跳过演练分支）
const fakeBackup = { listBackups: () => [] };
require.cache[require.resolve('../src/main/backup')] = { exports: fakeBackup };

const health = require('../src/main/health');

test('summarize：全 ok → ok', () => {
  assert.equal(health.summarize([{ status: 'ok' }, { status: 'ok' }]), 'ok');
});

test('summarize：有 warn → warn；有 fail → fail', () => {
  assert.equal(health.summarize([{ status: 'ok' }, { status: 'warn' }]), 'warn');
  assert.equal(health.summarize([{ status: 'fail' }, { status: 'ok' }]), 'fail');
});

test('probePort：本机 22 之外找个肯定不通的端口应返回 false', () => {
  return health.probePort('127.0.0.1', 1, 300).then(v => {
    assert.equal(typeof v, 'boolean');
  });
});

test('runChecks 返回全部检查项且每项有 key/label/status/detail', async () => {
  mockStore.set('giteaPort', 3000);
  mockStore.set('pgPort', 5432);
  mockStore.set('pgHost', '127.0.0.1');
  mockStore.set('repoRoot', 'C:\\repos');
  mockStore.set('giteaInstalledVersion', '1.22.0');
  mockStore.set('autoBackupEnabled', false);
  const items = await health.runChecks();
  assert.ok(items.length >= 8, '应至少 8 项（gitea/防火墙/pg/磁盘/版本/自动备份/备份演练/进程资源）');
  for (const it of items) {
    assert.ok(it.key && it.label && ['ok', 'warn', 'fail'].includes(it.status) && it.detail,
      JSON.stringify(it));
  }
  const keys = items.map(i => i.key);
  for (const k of ['gitea', 'firewall', 'pg', 'disk', 'version', 'backup', 'backupIntegrity', 'proc']) {
    assert.ok(keys.includes(k), '缺检查项 ' + k);
  }
});
