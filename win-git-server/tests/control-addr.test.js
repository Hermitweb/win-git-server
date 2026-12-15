// tests/control-addr.test.js — 本机控制 API 地址回写（端口回退后 mcp 侧要拿到真实地址）
'use strict';
require('./_setup');
const test = require('node:test');
const assert = require('node:assert/strict');

const controlAddr = require('../src/main/control-addr');

test('control-addr：初始为空，set 后 get 一致，空串归一化为空', () => {
  controlAddr.set('http://127.0.0.1:3875');
  assert.equal(controlAddr.get(), 'http://127.0.0.1:3875');

  // 端口被占用回退后 main 会写入新地址
  controlAddr.set('http://127.0.0.1:3879');
  assert.equal(controlAddr.get(), 'http://127.0.0.1:3879');

  // 绑定失败必须写成空串：mcp 侧据此返回「未启用」，而不是拿着连不上的地址反复试
  controlAddr.set('');
  assert.equal(controlAddr.get(), '');
  controlAddr.set(null);
  assert.equal(controlAddr.get(), '');
});

test('control-addr.probe：进程内地址已失效时回退扫描固定端口，找到在服务的控制 API', async (t) => {
  const http = require('node:http');
  const token = 'test-token';
  // 监听一个 fallback 端口，模拟「应用重启后端口回退」的场景
  const port = controlAddr.CONTROL_PORT_FALLBACKS[0];
  const server = http.createServer((req, res) => {
    if (req.url === '/status' && req.headers.authorization === `Bearer ${token}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, gitea: true }));
      return;
    }
    res.writeHead(401); res.end();
  });
  const listenErr = await new Promise((resolve) => {
    server.once('error', (e) => resolve(e));
    server.listen(port, '127.0.0.1', () => resolve(null));
  });
  if (listenErr) { t.skip(`${port} 被占用，跳过`); return; }

  // 关键场景：进程内地址指向已关闭的端口（体检跑在别的进程时 get() 为空，
  // 这里用死端口更严格地验证「先验本进程地址 → 失败回退扫描」）
  controlAddr.set('http://127.0.0.1:1');
  const r = await controlAddr.probe(token, { timeoutMs: 600 });
  server.close();
  assert.equal(r.ok, true);
  assert.equal(r.url, `http://127.0.0.1:${port}`);
});

test('control-addr.probe：get() 为空（跨进程体检）也能扫到在服务的控制 API', async (t) => {
  const http = require('node:http');
  const token = 'test-token';
  const port = controlAddr.CONTROL_PORT;
  const server = http.createServer((req, res) => {
    if (req.url === '/status' && req.headers.authorization === `Bearer ${token}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(401); res.end();
  });
  const listenErr = await new Promise((resolve) => {
    server.once('error', (e) => resolve(e));
    server.listen(port, '127.0.0.1', () => resolve(null));
  });
  if (listenErr) { t.skip(`${port} 被占用，跳过`); return; }

  controlAddr.set('');           // 模拟独立进程：内存变量为空
  const r = await controlAddr.probe(token, { timeoutMs: 600 });
  server.close();
  assert.equal(r.ok, true);
  assert.equal(r.url, `http://127.0.0.1:${port}`);
});

test('control-addr.probe：token 不对 / 无服务 → ok:false，不误判', async () => {
  const http = require('node:http');
  const server = http.createServer((req, res) => { res.writeHead(401); res.end(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  controlAddr.set(`http://127.0.0.1:${port}`);
  const r = await controlAddr.probe('wrong-token', { timeoutMs: 500 });
  server.close();
  assert.equal(r.ok, false);
});

test('control-addr.probe：候选端口范围与 main 绑定范围一致', () => {
  assert.equal(controlAddr.CONTROL_PORT, 3875);
  assert.deepEqual(controlAddr.CONTROL_PORT_FALLBACKS, [3876, 3877, 3878, 3879, 3880]);
});

