// tests/diag-report.test.js — 故障报告脱敏（密码 / token 绝不打进 zip）
'use strict';
require('./_setup');
const test = require('node:test');
const assert = require('node:assert');

const mockStore = require('./_mock-store');
require.cache[require.resolve('../src/main/store')] = { exports: mockStore };
const fakeGitea = { isRunning: () => false, getLogFiles: () => [] };
require.cache[require.resolve('../src/main/gitea')] = { exports: fakeGitea };
require.cache[require.resolve('../src/main/backup')] = { exports: { listBackups: () => [] } };

mockStore.set('pgPassword', 'super-secret-pg');
mockStore.set('adminPassword', 'K7xQm2Rb9');
mockStore.set('giteaApiToken', 'tok-zz');
mockStore.set('githubToken', 'ghp-zz');
mockStore.set('giteaPort', 3000);
mockStore.set('repoRoot', 'C:\\repos');

const diag = require('../src/main/diag-report');

test('sanitizedConfig：敏感字段打码，普通字段原样保留', () => {
  const c = diag.sanitizedConfig();
  for (const leak of ['super-secret-pg', 'K7xQm2Rb9', 'tok-zz', 'ghp-zz']) {
    assert.ok(!JSON.stringify(c).includes(leak), `敏感值泄漏进报告：${leak}`);
  }
  assert.ok(c.pgPassword.includes('***'), 'pgPassword 应打码');
  assert.ok(c.githubToken.includes('***'), 'githubToken 应打码');
  assert.equal(c.giteaPort, 3000, '非敏感字段应保留');
  assert.equal(c.repoRoot, 'C:\\repos');
});

test('recentLogs：无日志时返回空串而不是抛错', () => {
  assert.equal(diag.recentLogs(), '');
});
