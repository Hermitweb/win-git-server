// tests/windows.test.js
// Windows 版本检测 + NAS 兼容性
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const winver = require('../src/main/windows');

test('detect() 返回 version 对象', () => {
  const d = winver.detect();
  assert.ok(typeof d === 'object');
  assert.ok('major' in d.version);
  assert.ok('minor' in d.version);
  assert.ok('build' in d.version);
  assert.ok('variant' in d);
  assert.ok('isServer' in d);
  assert.ok('isServerCore' in d);
  assert.ok('features' in d);
  assert.ok(Array.isArray(d.notes));
});

test('features 包含 tls12 / tls13 / hasSmb3', () => {
  const d = winver.detect();
  assert.ok(typeof d.features.tls12 === 'boolean');
  assert.ok(typeof d.features.tls13 === 'boolean');
  assert.ok(typeof d.features.hasSmb3 === 'boolean');
});

test('variant 是已知值', () => {
  const d = winver.detect();
  const known = ['win11', 'win10', 'server2022', 'server2019', 'server2016',
                 'server-core', 'unknown-client', 'unknown-server', 'unknown'];
  assert.ok(known.includes(d.variant), `unknown variant: ${d.variant}`);
});

test('describe() 返回字符串', () => {
  const s = winver.describe();
  assert.strictEqual(typeof s, 'string');
  assert.ok(s.length > 5);
});

test('checkNasCompatibility 空路径无警告', () => {
  const r = winver.checkNasCompatibility('');
  assert.deepStrictEqual(r, []);
});

test('checkNasCompatibility UNC 路径返回字符串数组', () => {
  const r = winver.checkNasCompatibility('\\\\nas\\share\\repo');
  assert.ok(Array.isArray(r));
});

test('detect 缓存：第二次调用同一对象', () => {
  const a = winver.detect();
  const b = winver.detect();
  // 注意：模块导出函数每次调用都从模块顶层变量读，所以 a===b 是同一引用
  assert.strictEqual(a, b);
});

test('detectAsync：异步完整探测并覆盖缓存，detect 同步读同一缓存', async () => {
  const b = await winver.detectAsync();
  assert.strictEqual(winver.detect(), b, '探测完成后 detect() 应命中同一缓存对象');
  assert.ok(b.version && typeof b.version.build === 'number');
  assert.ok(Array.isArray(b.notes));
});

test('warm 已导出（完整探测可提前异步跑掉，不阻塞首次 IPC）', () => {
  assert.strictEqual(typeof winver.warm, 'function');
});

test('describe() 包含版本号', () => {
  const d = winver.detect();
  const s = winver.describe();
  assert.ok(s.includes(String(d.version.build)), 'describe 应包含 build');
});

test('build >= 9200 时 hasSmb3 为 true', () => {
  const d = winver.detect();
  if (d.version.build >= 9200) assert.strictEqual(d.features.hasSmb3, true);
});

test('build >= 22000 时 tls13 为 true（Win11 / Server 2022）', () => {
  const d = winver.detect();
  if (d.version.build >= 22000) assert.strictEqual(d.features.tls13, true);
});