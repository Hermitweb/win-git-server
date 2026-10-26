// tests/network.test.js — 局域网 IP 探测 / 端口探测 / 防火墙规则
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const net = require('net');

const network = require('../src/main/network');

test('network: isPrivateIPv4 识别私有网段', () => {
  for (const ip of ['192.168.1.10', '10.0.0.5', '172.16.0.1', '172.31.255.255']) {
    assert.strictEqual(network.isPrivateIPv4(ip), true, `${ip} 应算私有网段`);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '172.15.0.1', '127.0.0.1']) {
    assert.strictEqual(network.isPrivateIPv4(ip), false, `${ip} 不应算私有网段`);
  }
  assert.strictEqual(network.isPrivateIPv4(''), false);
  assert.strictEqual(network.isPrivateIPv4(null), false);
  assert.strictEqual(network.isPrivateIPv4('999.1.1.1'), false);
});

test('network: getLanIPv4 返回合法 IPv4', () => {
  const ip = network.getLanIPv4();
  assert.ok(typeof ip === 'string' && ip.length > 0, 'getLanIPv4 应返回字符串');
  assert.ok(
    /^(\d{1,3}\.){3}\d{1,3}$/.test(ip),
    `getLanIPv4 应返回 IPv4 地址，实际 ${ip}`
  );
  const parts = ip.split('.').map(Number);
  assert.ok(parts.every(n => n >= 0 && n <= 255), `非法 IPv4：${ip}`);
});

test('network: listIPv4 不含回环地址', () => {
  const list = network.listIPv4();
  assert.ok(Array.isArray(list));
  assert.ok(!list.includes('127.0.0.1'), '不应包含回环地址');
});

test('network: ruleName 不含空格（netsh/PowerShell 引号雷区）', () => {
  const n = network.ruleName(3000);
  assert.ok(!/\s/.test(n), `规则名不能有空格：${n}`);
  assert.ok(n.includes('3000'), '规则名应含端口');
});

test('network: isPortFree 对已占用端口返回 false', async () => {
  const srv = net.createServer();
  const port = 34567;
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', resolve);
  });
  try {
    assert.strictEqual(await network.isPortFree(port, '127.0.0.1'), false, '被占用的端口应报不空闲');
  } finally {
    await new Promise(r => srv.close(r));
  }
});

test('network: isPortFree 对空闲端口返回 true', async () => {
  assert.strictEqual(await network.isPortFree(34568, '127.0.0.1'), true);
});

test('network: findFreePort 能跳到下一个可用端口', async () => {
  // 模拟 Gitea 的监听方式（0.0.0.0），端口探测必须和真实绑定方式一致，
  // 否则会误判"端口空闲"，然后 Gitea 起不来
  const srv = net.createServer();
  const port = 34570;
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port, '0.0.0.0', resolve);
  });
  try {
    const found = await network.findFreePort(port);
    assert.ok(found > port, `应找到比 ${port} 大的端口，实际 ${found}`);
    assert.strictEqual(await network.isPortFree(found, '0.0.0.0'), true);
  } finally {
    await new Promise(r => srv.close(r));
  }
});

test('network: ensureFirewallRule 返回结构固定（调用方直接读 error）', async () => {
  // 用一个一定不存在的规则名，只验证返回结构，不真的改防火墙
  const r = await network.ensureFirewallRule(3000, { promptForElevation: false });
  for (const k of ['ok', 'created', 'elevated', 'name', 'msg', 'error', 'cancelled', 'needAdmin']) {
    assert.ok(k in r, `返回结构缺 ${k}`);
  }
  assert.strictEqual(typeof r.ok, 'boolean');
  assert.strictEqual(typeof r.error, 'string');
});
