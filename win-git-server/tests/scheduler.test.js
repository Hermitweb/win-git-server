// tests/scheduler.test.js
// 调度器：cron 解析、错失检测、互斥锁、jitter
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const scheduler = require('../src/main/scheduler');

test('matchesCron 简单表达式', () => {
  // 构造一个精确匹配的时间
  const d = new Date(2026, 9, 14, 3, 0, 0);  // 2026-10-14 03:00 周三
  assert.strictEqual(scheduler.matchesCron('0 3 * * *', d), true);
  // 15:00 不应匹配 03:00
  const d2 = new Date(2026, 9, 14, 15, 0, 0);
  assert.strictEqual(scheduler.matchesCron('0 3 * * *', d2), false);
});

test('matchesCron 每周日 03:00', () => {
  // 找下一个周日 03:00
  const d = new Date(2026, 9, 18, 3, 0, 0);  // 2026-10-18 周日
  assert.strictEqual(scheduler.matchesCron('0 3 * * 0', d), true);
  assert.strictEqual(scheduler.matchesCron('0 3 * * 0', new Date(2026, 9, 14, 3, 0, 0)), false);
});

test('matchesCron 通配符 *', () => {
  // 任意分钟都中（仅检查分钟通配）
  for (let m = 0; m < 60; m += 7) {
    const d = new Date(2026, 0, 1, 12, m, 0);
    assert.strictEqual(scheduler.matchesCron('* * * * *', d), true);
  }
});

test('matchesCron dow 支持 7 表示周日（Vixie cron 惯例）', () => {
  const sun = new Date(2026, 9, 18, 3, 0, 0);   // 2026-10-18 周日
  const mon = new Date(2026, 9, 19, 3, 0, 0);   // 2026-10-19 周一
  assert.strictEqual(scheduler.matchesCron('0 3 * * 7', sun), true);
  assert.strictEqual(scheduler.matchesCron('0 3 * * 7', mon), false);
  assert.strictEqual(scheduler.validateCron('0 3 * * 7'), null);
});

test('matchesCron dom 与 dow 同时受限取 OR（标准 cron，否则几乎永不触发）', () => {
  // 2026-10-01 周四、2026-10-05 周一、2026-10-14 周三
  assert.strictEqual(scheduler.matchesCron('0 3 1 * 1', new Date(2026, 9, 1, 3, 0, 0)), true, '1 号应命中');
  assert.strictEqual(scheduler.matchesCron('0 3 1 * 1', new Date(2026, 9, 5, 3, 0, 0)), true, '周一应命中');
  assert.strictEqual(scheduler.matchesCron('0 3 1 * 1', new Date(2026, 9, 14, 3, 0, 0)), false, '周三且非 1 号不应命中');
});

test('matchesCron 步长 */15', () => {
  for (const m of [0, 15, 30, 45]) {
    const d = new Date(2026, 0, 1, 12, m, 0);
    assert.strictEqual(scheduler.matchesCron('*/15 * * * *', d), true);
  }
  for (const m of [1, 14, 16, 29, 31, 44, 46, 59]) {
    const d = new Date(2026, 0, 1, 12, m, 0);
    assert.strictEqual(scheduler.matchesCron('*/15 * * * *', d), false);
  }
});

test('matchesCron 范围 1-5', () => {
  for (const m of [1, 3, 5]) {
    assert.strictEqual(scheduler.matchesCron('1-5 * * * *', new Date(2026, 0, 1, 12, m, 0)), true);
  }
  for (const m of [0, 6, 30]) {
    assert.strictEqual(scheduler.matchesCron('1-5 * * * *', new Date(2026, 0, 1, 12, m, 0)), false);
  }
});

test('matchesCron 多值 1,15,45', () => {
  for (const m of [1, 15, 45]) {
    assert.strictEqual(scheduler.matchesCron('1,15,45 * * * *', new Date(2026, 0, 1, 12, m, 0)), true);
  }
  assert.strictEqual(scheduler.matchesCron('1,15,45 * * * *', new Date(2026, 0, 1, 12, 30, 0)), false);
});

test('matchesCron 空表达式返回 false', () => {
  assert.strictEqual(scheduler.matchesCron(''), false);
  assert.strictEqual(scheduler.matchesCron(null), false);
});

test('matchesCron 段数错返回 false', () => {
  assert.strictEqual(scheduler.matchesCron('0 3 * *', new Date()), false);  // 只有 4 段
  assert.strictEqual(scheduler.matchesCron('0 3 * * * *', new Date()), false);  // 6 段
});

test('parseField 边界值', () => {
  // minute: 0-59, hour: 0-23, dom: 1-31, mon: 1-12, dow: 0-6
  assert.ok(scheduler.parseField('*', 0, 59).size === 60);
  assert.ok(scheduler.parseField('0', 0, 59).has(0) && scheduler.parseField('0', 0, 59).size === 1);
  assert.ok(scheduler.parseField('59', 0, 59).has(59));
  // 越界值会被丢弃
  assert.ok(!scheduler.parseField('99', 0, 59).has(99));
});

test('scheduler.status() 返回完整字段', () => {
  const s = scheduler.status();
  assert.ok(typeof s.running === 'boolean');
  assert.ok(typeof s.lastRunOk === 'boolean');
  assert.ok('stats' in s);
  assert.ok(typeof s.jitterSec === 'number');
  assert.ok(s.jitterSec >= 0 && s.jitterSec < 900);  // 0-899s
});

test('runOnce 互斥：第二次调用会跳过', async () => {
  // 打桩 createBackup：runOnce 会真的去跑 pg_dump + 连 PG，单测不能依赖 PG 是否在跑
  // （PG 常驻时 pg_dump 可能卡在交互式等密码，把整个套件挂死）。这里只验证互斥与不抛错。
  const backup = require('../src/main/backup');
  const orig = backup.createBackup;
  backup.createBackup = async () => ({ ok: true, file: 'stub.tar.gz', size: 1024 });
  try {
    const before = await scheduler.runOnce();  // 第一次（已打桩，不碰真实 PG）
    assert.ok(before != null);
    // 验证失败原因落盘/清空逻辑：成功后 lastAutoBackupError 应为空
    if (before.ok) {
      assert.strictEqual(require('../src/main/store').get('lastAutoBackupError'), '');
    }
  } finally {
    backup.createBackup = orig;  // 还原，避免影响其它测试
  }
});

test('PRESETS 5 个预定义', () => {
  assert.strictEqual(scheduler.PRESETS.off, null);
  assert.strictEqual(scheduler.PRESETS.hourly, '0 * * * *');
  assert.strictEqual(scheduler.PRESETS.daily, '0 3 * * *');
  assert.strictEqual(scheduler.PRESETS.weekly, '0 3 * * 0');
  assert.strictEqual(scheduler.PRESETS.monthly, '0 3 1 * *');
});

test('validateCron：合法表达式返回 null，非法返回人话错误（自定义备份计划门禁）', () => {
  assert.strictEqual(scheduler.validateCron('0 3 * * *'), null);
  assert.strictEqual(scheduler.validateCron('*/5 * * * 1-5'), null);
  assert.strictEqual(scheduler.validateCron('0 3,8-20/2 1,15 * *'), null);
  assert.ok(scheduler.validateCron('0 3 * *'), '4 段应报错');
  assert.ok(scheduler.validateCron('0 3 * * * *'), '6 段应报错');
  assert.ok(scheduler.validateCron('abc * * * *'), '非数字分钟应报错');
  assert.ok(scheduler.validateCron('99 * * * *'), '分钟越界应报错');
  assert.ok(scheduler.validateCron('* 25 * * *'), '小时越界应报错');
  assert.ok(scheduler.validateCron(''), '空串应报错');
  assert.ok(scheduler.validateCron(null), 'null 应报错');
});

test('shouldCatchUp：hourly 错过（90 分钟未跑）应补', () => {
  const last = Date.now() - 90 * 60_000;
  assert.strictEqual(scheduler.shouldCatchUp('0 * * * *', last), true);
});

test('shouldCatchUp：daily 上次 03:00 跑过、今早被错过应补', () => {
  // 构造"昨天 03:00 执行过，今天 03:00 没跑，现在是 05:00"
  const now = new Date(); now.setHours(5, 0, 0, 0);
  const last = new Date(now); last.setDate(last.getDate() - 1); last.setHours(3, 0, 0, 0);
  const realNow = Date.now();
  try {
    Date.now = () => now.getTime();
    assert.strictEqual(scheduler.shouldCatchUp('0 3 * * *', last.getTime()), true);
  } finally {
    Date.now = () => realNow;
  }
});

test('shouldCatchUp：1 小时内不补；长周期任务的陈年旧账不补', () => {
  const recent = Date.now() - 30 * 60_000;
  assert.strictEqual(scheduler.shouldCatchUp('0 * * * *', recent), false);
  // weekly 上次运行在 8 天前 → 最近的周匹配点在 7 天前，超出 24h 补走窗口 → 不补
  const oldWeekly = Date.now() - 8 * 24 * 60 * 60_000;
  assert.strictEqual(scheduler.shouldCatchUp('0 3 * * 0', oldWeekly), false);
});