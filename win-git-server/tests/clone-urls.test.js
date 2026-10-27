// tests/clone-urls.test.js — 克隆地址生成（HTTP / SSH / 带凭据）
'use strict';
require('./_setup');
const test = require('node:test');
const assert = require('node:assert');

const mockStore = require('./_mock-store');
require.cache[require.resolve('../src/main/store')] = { exports: mockStore };

mockStore.set('domain', '192.168.15.205');
mockStore.set('giteaPort', 3000);
mockStore.set('sshPort', 2222);
mockStore.set('adminUser', 'gitadmin');
mockStore.set('giteaApiToken', 'tok-abc');

const clone = require('../src/main/clone-urls');

test('cloneUrls: HTTP / SSH / 带凭据 三种地址', () => {
  const r = clone.cloneUrls('gitadmin/frontend');
  assert.equal(r.ok, true);
  assert.equal(r.http, 'http://192.168.15.205:3000/gitadmin/frontend.git');
  assert.equal(r.ssh, 'ssh://git@192.168.15.205:2222/gitadmin/frontend.git');
  // 带凭据地址：user:token 内嵌，且 token 原样（URL 编码后仍是 tok-abc）
  assert.ok(r.cred.startsWith('http://gitadmin:'), '凭据地址应含内嵌用户名');
  assert.ok(r.cred.includes('@192.168.15.205:3000/'), '凭据地址应指向局域网 IP');
  assert.equal(r.credAvailable, true);
});

test('cloneUrls: 非法仓库名拒绝', () => {
  assert.equal(clone.cloneUrls('no-slash').ok, false);
  assert.equal(clone.cloneUrls('a/b c').ok, false);
});

test('cloneUrls: 无 token 时 credAvailable=false 且不带凭据段', () => {
  mockStore.set('giteaApiToken', '');
  const r = clone.cloneUrls('gitadmin/frontend');
  assert.equal(r.credAvailable, false);
  assert.equal(r.cred, '');
  assert.equal(r.http, 'http://192.168.15.205:3000/gitadmin/frontend.git');
  mockStore.set('giteaApiToken', 'tok-abc');
});
