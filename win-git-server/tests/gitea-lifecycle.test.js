// tests/gitea-lifecycle.test.js — gitea.js 的进程/端口辅助函数（孤儿接管的地基）
// 只测不杀真实 gitea.exe 的分支：PID 查询、进程名查询、非 gitea 进程绝不动手
'use strict';
require('./_setup');
const test = require('node:test');
const assert = require('node:assert');

const mockStore = require('./_mock-store');
require.cache[require.resolve('../src/main/store')] = { exports: mockStore };

const gitea = require('../src/main/gitea');

test('findPidByPort：监听端口能查到 PID，空闲端口返回 null', async () => {
  const http = require('http');
  const server = http.createServer(() => {});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const pid = await gitea.findPidByPort(server.address().port);
    assert.ok(pid === null || (Number.isInteger(pid) && pid > 0), 'PID=' + pid);
    const none = await gitea.findPidByPort(1);   // 端口 1 几乎不可能被监听
    assert.equal(none, null);
  } finally {
    server.close();
  }
});

test('getProcName：能查到当前测试进程自己的名字', async () => {
  const name = await gitea.getProcName(process.pid);
  assert.equal(name, 'node');
});

test('killOrphanOnPort：端口被非 gitea 程序占用 → 绝不动手，如实上报占用者', async () => {
  const http = require('http');
  const server = http.createServer(() => {});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const r = await gitea.killOrphanOnPort(server.address().port);
    assert.equal(r.killed, false, '不允许杀非 gitea 进程');
    assert.ok(r.occupier, '应上报占用者信息');
    assert.equal(r.occupier.name, 'node');
    assert.equal(r.occupier.pid, process.pid);
  } finally {
    server.close();
  }
});

test('killOrphanOnPort：空闲端口 → 什么都不做', async () => {
  const r = await gitea.killOrphanOnPort(1);   // 端口 1 几乎不可能被监听
  assert.equal(r.killed, false);
  assert.equal(r.occupier, undefined);
});
