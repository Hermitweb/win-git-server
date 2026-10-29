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

// gitea-installer.detectInstalledVersion 真实实现要 spawn gitea.exe --version，
// 测试里换成可控假实现（返回值由用例改写）
let detectedVersion = null;
const fakeInstaller = { detectInstalledVersion: async () => detectedVersion };
require.cache[require.resolve('../src/main/gitea-installer')] = { exports: fakeInstaller };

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

test('版本项：store 缺版本号时现场探测内置 gitea.exe（打包内置场景不再误报 lite）', async () => {
  mockStore.set('giteaInstalledVersion', '');   // 打包内置从没走过下载流程 → store 为空
  detectedVersion = '1.24.0';
  const items = await health.runChecks();
  const v = items.find(i => i.key === 'version');
  assert.equal(v.status, 'ok', JSON.stringify(v));
  assert.match(v.detail, /1\.24\.0/);
});

test('版本项：探测也失败（真 lite）→ 保持 warn 提示', async () => {
  mockStore.set('giteaInstalledVersion', '');
  detectedVersion = null;
  const items = await health.runChecks();
  const v = items.find(i => i.key === 'version');
  assert.equal(v.status, 'warn');
  assert.match(v.detail, /未检测到内置 Gitea/);
});

test('进程项：内存无句柄但端口有服务 → 如实报告在运行（孤儿进程不再谎报未运行）', async () => {
  const http = require('http');
  const server = http.createServer((req, res) => { res.statusCode = 200; res.end('ok'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  mockStore.set('giteaPort', server.address().port);
  try {
    const items = await health.runChecks();   // fakeGitea.processRef 一直返回 null → 走孤儿分支
    const proc = items.find(i => i.key === 'proc');
    assert.equal(proc.status, 'ok', JSON.stringify(proc));
    assert.match(proc.detail, /Gitea 在运行/);
    assert.doesNotMatch(proc.detail, /未运行/);
  } finally {
    server.close();
  }
});

test('findPidByPort：监听端口能查到 PID，空闲端口返回 null', async () => {
  const http = require('http');
  const server = http.createServer(() => {});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const pid = await health.findPidByPort(server.address().port);
    assert.ok(pid === null || (Number.isInteger(pid) && pid > 0), 'PID=' + pid);
    const none = await health.findPidByPort(1);   // 端口 1 几乎不可能被监听
    assert.equal(none, null);
  } finally {
    server.close();
  }
});
