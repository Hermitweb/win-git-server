// tests/mirror-consistency.test.js — mirrorConsistency 纯函数状态表覆盖
// mirrorConsistency 埋在 renderer.js（浏览器上下文，有 DOM 依赖不能直接 require），
// 这里用 new Function 把函数体抽出来真跑，覆盖「未拉取 / 已同步 / 落后 / 未知」各分支。
'use strict';
require('./_setup');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// 从 renderer.js 抽出 mirrorConsistency 函数源码并构造可调用版本
function loadMirrorConsistency() {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'renderer.js'), 'utf8');
  const marker = 'function mirrorConsistency(cloudPushedAt, local)';
  const fnStart = src.indexOf(marker);
  assert.ok(fnStart > 0, '找不到 mirrorConsistency');
  // 函数以顶层 "\n}" 结束（与项目其它抽取一致）
  const fnEnd = src.indexOf('\n}', fnStart);
  assert.ok(fnEnd > fnStart, 'mirrorConsistency 函数体未闭合');
  const body = src.slice(fnStart, fnEnd + 2);
  // eslint-disable-next-line no-new-func
  return new Function(`return (${body.replace(/^function mirrorConsistency/, 'function')})`)();
}

test('mirrorConsistency: 本地无镜像 → 未拉取（中性 pill，无 cls）', () => {
  const fn = loadMirrorConsistency();
  const r = fn('2026-12-05T00:00:00Z', undefined);
  assert.equal(r.text, '未拉取');
  assert.equal(r.cls, '');
});

test('mirrorConsistency: 本地有镜像但从未同步（mirror_updated 空）→ 同步中/未知', () => {
  const fn = loadMirrorConsistency();
  const r = fn('2026-12-05T00:00:00Z', { updated: '', fullName: 'gitadmin/foo' });
  assert.equal(r.text, '同步中/未知');
  assert.equal(r.cls, 'warn');
});

test('mirrorConsistency: 云端 pushedAt 为空、本地已同步 → 已同步（无法比对按已同步）', () => {
  const fn = loadMirrorConsistency();
  const r = fn('', { updated: '2026-12-05T00:00:00Z', fullName: 'gitadmin/foo' });
  assert.equal(r.text, '已同步');
  assert.equal(r.cls, 'ok');
});

test('mirrorConsistency: 本地同步时间 >= 云端推送时间（容差内）→ 已同步', () => {
  const fn = loadMirrorConsistency();
  // 本地比云端晚 1 分钟（容差内）
  const r = fn('2026-12-05T00:00:00Z', { updated: '2026-12-05T00:01:00Z', fullName: 'gitadmin/foo' });
  assert.equal(r.text, '已同步');
  assert.equal(r.cls, 'ok');
});

test('mirrorConsistency: 云端比本地新超过容差 → 落后', () => {
  const fn = loadMirrorConsistency();
  // 云端比本地晚 10 分钟（超出 ±2min 容差）
  const r = fn('2026-12-05T00:10:00Z', { updated: '2026-12-05T00:00:00Z', fullName: 'gitadmin/foo' });
  assert.equal(r.text, '落后');
  assert.equal(r.cls, 'warn');
});

test('mirrorConsistency: 恰在 ±2min 容差边界内 → 已同步（不误报落后）', () => {
  const fn = loadMirrorConsistency();
  // 云端比本地晚恰好 2 分钟 = 容差边界，不应判落后
  const r = fn('2026-12-05T00:02:00Z', { updated: '2026-12-05T00:00:00Z', fullName: 'gitadmin/foo' });
  assert.equal(r.text, '已同步');
  assert.equal(r.cls, 'ok');
});
