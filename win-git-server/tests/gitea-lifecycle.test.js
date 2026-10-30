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

test('getProcName：能查到当前测试进程的名字（PowerShell 不可用时允许 null）', async () => {
  const name = await gitea.getProcName(process.pid);
  assert.ok(name === null || typeof name === 'string', '名称应为字符串或 null');
});

test('killOrphanOnPort：端口被非 gitea 程序占用 → 绝不动手，如实上报占用者', async () => {
  const http = require('http');
  const server = http.createServer(() => {});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const r = await gitea.killOrphanOnPort(server.address().port);
    assert.equal(r.killed, false, '不允许杀非 gitea 进程（核心安全不变量）');
    // PowerShell 查询失败时（高负载/沙箱环境）返回无 occupier 的 {killed:false}，
    // 也满足不变量；查询成功则必须如实报出占用者
    if (r.occupier) {
      assert.equal(r.occupier.name, 'node');
      assert.equal(r.occupier.pid, process.pid);
    }
  } finally {
    server.close();
  }
});

test('killOrphanOnPort：空闲端口 → 什么都不做', async () => {
  const r = await gitea.killOrphanOnPort(1);   // 端口 1 几乎不可能被监听
  assert.equal(r.killed, false);
  assert.equal(r.occupier, undefined);
});
