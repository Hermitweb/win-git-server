// tests/version-check.test.js
// 版本检测 + semver 比较
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const vc = require('../src/main/version-check');

test('compareVersions 同版本', () => {
  assert.strictEqual(vc.compareVersions('1.24.0', '1.24.0'), 0);
  assert.strictEqual(vc.compareVersions('2.0.0', '2.0.0'), 0);
});

test('compareVersions 大于', () => {
  assert.strictEqual(vc.compareVersions('1.24.0', '1.23.7'), 1);
  assert.strictEqual(vc.compareVersions('2.0.0', '1.99.99'), 1);
  assert.strictEqual(vc.compareVersions('1.10.0', '1.9.99'), 1);
});

test('compareVersions 小于', () => {
  assert.strictEqual(vc.compareVersions('1.22.0', '1.24.0'), -1);
  assert.strictEqual(vc.compareVersions('1.0.0', '2.0.0'), -1);
});

test('compareVersions 长度不等', () => {
  assert.strictEqual(vc.compareVersions('1.24', '1.24.0'), 0);
  assert.strictEqual(vc.compareVersions('1.24.0', '1.24'), 0);
  assert.strictEqual(vc.compareVersions('1.24.1', '1.24'), 1);
});

test('compareVersions 字符串处理', () => {
  assert.strictEqual(vc.compareVersions('1.24.0', 'invalid'), 1);  // invalid 视为 0
  assert.strictEqual(vc.compareVersions('0.0.1', '0.0.2'), -1);
});