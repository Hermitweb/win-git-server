// tests/store-schema-sync.test.js — store.js 与 _mock-store.js 的 schema 键必须同步
// 两边漂移的代价：mock 侧漏 key → 测试静默拿 undefined（比报错更隐蔽）
'use strict';
require('./_setup');
const test = require('node:test');
const assert = require('node:assert');

const realSchema = require('../src/main/store').schema;
const mockSchema = require('./_mock-store').schema;

test('mock-store schema 覆盖真实 schema 的全部键', () => {
  const realKeys = Object.keys(realSchema).sort();
  const mockKeys = Object.keys(mockSchema).sort();
  const missing = realKeys.filter(k => !(k in mockSchema));
  assert.equal(missing.length, 0, `mock-store 缺键：${missing.join(', ')}`);
});

test('版本号回写键已在真实 schema 里（detectInstalledVersion 依赖）', () => {
  for (const k of ['giteaInstalledVersion', 'pgInstalledVersion']) {
    assert.ok(k in realSchema, `store.schema 缺 ${k}（非 schema 键 set 会静默丢弃，探测永远写不回）`);
    assert.equal(realSchema[k].type, 'string');
  }
});
