// tests/github-webhook.test.js — Webhook 接收器的纯函数与守门逻辑（离线，不真监听端口）
'use strict';
require('./_setup');

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const store = require('../src/main/store');
const network = require('../src/main/network');
const webhook = require('../src/main/github-webhook');

const SECRET = 'whsec_' + crypto.randomBytes(16).toString('hex');

function sign(secret, body) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}

test('webhook: verifySignature 合法签名通过', () => {
  const body = Buffer.from(JSON.stringify({ zen: 'Hello!', hook_id: 1 }));
  assert.equal(webhook.verifySignature(SECRET, body, sign(SECRET, body)), true);
});

test('webhook: verifySignature 拒绝篡改 / 缺头 / 格式错 / 密钥不符', () => {
  const body = Buffer.from('{"a":1}');
  // 篡改
  assert.equal(webhook.verifySignature(SECRET, body, sign('wrong-secret', body)), false);
  // 缺失
  assert.equal(webhook.verifySignature(SECRET, body, ''), false);
  assert.equal(webhook.verifySignature(SECRET, body, null), false);
  // 格式错（没有 sha256= 前缀 / 不是 64hex）
  assert.equal(webhook.verifySignature(SECRET, body, 'sha1=deadbeef'), false);
  assert.equal(webhook.verifySignature(SECRET, body, 'sha256=zz'), false);
  // 空 secret 配置也一律拒绝
  assert.equal(webhook.verifySignature('', body, sign(SECRET, body)), false);
});

test('webhook: start 守门 —— 端口非法 / 未配 Secret 拒绝启动（不真监听）', async () => {
  const savedPort = store.get('githubWebhookPort');
  const savedSecret = store.get('githubWebhookSecret');
  store.set('githubWebhookEnabled', true);

  store.set('githubWebhookPort', 0);
  let r = await webhook.start();
  assert.equal(r.ok, false);
  assert.match(r.error, /端口非法/);

  store.set('githubWebhookPort', 8399);
  store.set('githubWebhookSecret', '');
  r = await webhook.start();
  assert.equal(r.ok, false);
  assert.match(r.error, /Secret/);

  store.set('githubWebhookPort', savedPort);
  store.set('githubWebhookSecret', savedSecret);
  store.set('githubWebhookEnabled', false);
});

test('webhook: reload 尊重 enabled 开关 —— 停用时不监听、启且配齐才可能启动', async () => {
  const saved = {
    enabled: store.get('githubWebhookEnabled'),
    port: store.get('githubWebhookPort'),
    secret: store.get('githubWebhookSecret')
  };
  store.set('githubWebhookEnabled', false);
  store.set('githubWebhookSecret', SECRET);
  const r = await webhook.reload();
  assert.equal(r.ok, true);
  assert.equal(webhook.isRunning(), false, '停用状态不得监听');

  store.set('githubWebhookEnabled', true);
  store.set('githubWebhookPort', 8399);
  // 合法配置下启动：真绑端口（测试端口取 8399，冲突时 start 返回明确错误而非抛）
  const r2 = await webhook.reload();
  if (r2.ok) {
    assert.equal(webhook.isRunning(), true);
    webhook.stop();
  } else {
    assert.match(r2.error, /占用|监听失败/);
  }

  store.set('githubWebhookEnabled', saved.enabled);
  store.set('githubWebhookPort', saved.port || 8399);
  store.set('githubWebhookSecret', saved.secret);
  webhook.stop();
});
