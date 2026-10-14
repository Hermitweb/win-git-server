// tests/scheduler.test.js — 验证 cron 预设与 matchesCron 行为
require('./_setup');
const test = require('node:test');
const assert = require('node:assert/strict');

// 用 mock 替换 store
require.cache[require.resolve('../src/main/store')] = {
  exports: require('./_mock-store')
};
const { PRESETS, matchesCron } = require('../src/main/scheduler');

test('PRESETS 包含 4 种预设', () => {
  assert.deepEqual(Object.keys(PRESETS).sort(), ['daily', 'monthly', 'off', 'weekly']);
  assert.equal(PRESETS.off, null);
});

test('daily 预设 = 0 3 * * *', () => {
  assert.equal(PRESETS.daily, '0 3 * * *');
});

test('weekly 预设 = 0 3 * * 0', () => {
  assert.equal(PRESETS.weekly, '0 3 * * 0');
});

test('monthly 预设 = 0 3 1 * *', () => {
  assert.equal(PRESETS.monthly, '0 3 1 * *');
});

test('matchesCron: 3:00 命中 daily', () => {
  const d = new Date(2026, 9, 14, 3, 0, 0);  // 2026-10-14 03:00:00
  assert.equal(matchesCron(PRESETS.daily, d), true);
});

test('matchesCron: 4:00 不命中 daily', () => {
  const d = new Date(2026, 9, 14, 4, 0, 0);
  assert.equal(matchesCron(PRESETS.daily, d), false);
});

test('matchesCron: 3:00 周日命中 weekly', () => {
  // 2026-10-18 是周日
  const d = new Date(2026, 9, 18, 3, 0, 0);
  assert.equal(matchesCron(PRESETS.weekly, d), true);
});

test('matchesCron: 3:00 周一不命中 weekly', () => {
  // 2026-10-19 是周一
  const d = new Date(2026, 9, 19, 3, 0, 0);
  assert.equal(matchesCron(PRESETS.weekly, d), false);
});

test('matchesCron: 1 号 3:00 命中 monthly', () => {
  const d = new Date(2026, 9, 1, 3, 0, 0);
  assert.equal(matchesCron(PRESETS.monthly, d), true);
});

test('matchesCron: 2 号 3:00 不命中 monthly', () => {
  const d = new Date(2026, 9, 2, 3, 0, 0);
  assert.equal(matchesCron(PRESETS.monthly, d), false);
});

test('matchesCron: 分=0 时=3 都不对就不命中', () => {
  // 3:15 不命中 daily（分不匹配）
  const d = new Date(2026, 9, 14, 3, 15, 0);
  assert.equal(matchesCron(PRESETS.daily, d), false);
});
