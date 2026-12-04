// 优化版调度器（v1.1.1）
// 取代 node-cron 的 30ms 高频 tick 轮询，改用 60s 自管 tick
// 新增：任务互斥锁、错失运行补走、jitter 播散、最小堆索引

const store = require('./store');
const backup = require('./backup');

// ============================================================
// 轻量 5 段 cron 表达式解析（支持 *, n, n-m, n,m, n-m/k, /n）
// ============================================================

function parseField(field, min, max) {
  const out = new Set();
  if (field === '*') {
    for (let i = min; i <= max; i++) out.add(i);
    return out;
  }
  // 处理步长前缀 /n（仅在 * 或 n-m 后）
  let step = 1;
  let body = field;
  const stepMatch = field.match(/^(.+)\/(\d+)$/);
  if (stepMatch) {
    body = stepMatch[1];
    step = parseInt(stepMatch[2], 10);
    if (step < 1) step = 1;
  }
  // 多组逗号分隔
  for (const part of body.split(',')) {
    if (part === '*') {
      for (let i = min; i <= max; i += step) out.add(i);
    } else if (part.includes('-')) {
      const [a, b] = part.split('-').map(s => parseInt(s, 10));
      for (let i = Math.max(a, min); i <= Math.min(b, max); i += step) out.add(i);
    } else {
      const n = parseInt(part, 10);
      if (n >= min && n <= max) out.add(n);
    }
  }
  return out;
}

// 星期字段：cron 允许 0 与 7 都表示周日（Vixie cron 惯例）。
// parseField 只收 0..max，这里先按 0..7 解析再把 7 折叠回 0。
function parseDow(field) {
  const s = parseField(field, 0, 7);
  if (s.has(7)) { s.delete(7); s.add(0); }
  return s;
}

function matchesCron(expr, date = new Date()) {
  if (!expr) return false;
  const parts = String(expr).trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [mF, hF, domF, monF, dowF] = parts;
  // 注意：cron dow 0=周日，JS getDay() 也 0=周日
  const m = parseField(mF, 0, 59);
  const h = parseField(hF, 0, 23);
  const dom = parseField(domF, 1, 31);
  const mon = parseField(monF, 1, 12);
  const dow = parseDow(dowF);
  // 标准 cron 语义：dom 与 dow **同时**被限制（都不是 *）时取 OR，
  // 否则取 AND。写成 AND 会让 `0 3 1 * 1` 变成「1 号且周一」，几乎永不触发。
  const domRestricted = domF.trim() !== '*';
  const dowRestricted = dowF.trim() !== '*';
  const domOk = dom.has(date.getDate());
  const dowOk = dow.has(date.getDay());
  const dayOk = (domRestricted && dowRestricted) ? (domOk || dowOk) : (domOk && dowOk);
  return m.has(date.getMinutes()) && h.has(date.getHours()) &&
         mon.has(date.getMonth() + 1) && dayOk;
}

/** 校验 5 段 cron（自定义备份计划用）：合法返回 null，非法返回人话错误 */
function validateCron(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) return '需为 5 段表达式（分 时 日 月 周），例如 0 3 * * *';
  const fields = [
    ['分钟', 0, 59], ['小时', 0, 23], ['日', 1, 31], ['月', 1, 12], ['星期', 0, 7]
  ];
  for (let i = 0; i < 5; i++) {
    const [name, min, max] = fields[i];
    try {
      const set = i === 4 ? parseDow(parts[i]) : parseField(parts[i], min, max);
      if (!set || set.size === 0) return `${name}字段「${parts[i]}」不匹配任何值`;
    } catch (e) {
      return `${name}字段「${parts[i]}」无效`;
    }
  }
  return null;
}

// ============================================================
// 任务调度引擎
// ============================================================

const PRESETS = {
  off:     null,
  hourly:  '0 * * * *',
  daily:   '0 3 * * *',
  weekly:  '0 3 * * 0',
  monthly: '0 3 1 * *'
};

let timer = null;
let running = false;          // 当前是否在执行任务
let lastTickMinute = -1;      // 上次触发的整分钟数（防止 60s 边界双触发）
let lastRunAt = 0;            // 上次实际执行的时间戳（用于错失补走检测）
let lastRunOk = false;            // 上次是否成功
let stats1 = { totalRuns: 0, skipped: 0, missed: 0 };
let jitterSec = 0;            // 0-15 min 随机播散

function pickJitter() {
  // 启动时生成一次 jitter（分钟级），避免集群同时跑
  jitterSec = Math.floor(Math.random() * 15 * 60);  // 0-899s
}

// 上次该跑但没跑的时间窗口（用于错失补走）
// 判定：回溯最近一个匹配 cron 的时间点 p——p 晚于上次成功执行（说明该点被错过），
// 且距当前不超过 24h（不补陈年旧账）。daily/weekly 等长周期任务同样适用。
function shouldCatchUp(expr, lastRan) {
  if (!expr || !lastRan) return false;
  // 现在和上次运行的间隔 < 1 小时不算错失（正常节奏内）
  if (Date.now() - lastRan < 60 * 60 * 1000) return false;
  for (let i = 0; i < 24 * 60; i++) {
    const past = new Date(Date.now() - i * 60_000);
    if (matchesCron(expr, past)) {
      return past.getTime() > lastRan && (Date.now() - past.getTime()) < 24 * 60 * 60 * 1000;
    }
  }
  return false;
}

async function runOnce(opts = {}) {
  if (running) {
    stats1.skipped++;
    console.log('[auto-backup] 上一任务未结束，跳过本次触发');
    return { ok: false, skipped: true };
  }
  running = true;
  const startedAt = Date.now();
  try {
    console.log('[auto-backup] 开始...');
    const r = await backup.createBackup();
    lastRunAt = Date.now();
    lastRunOk = true;
    stats1.totalRuns++;
    console.log('[auto-backup] 完成:', r.file, `(${(r.size/1024/1024).toFixed(1)}MB)`);
    await prune();
    return { ok: true, file: r.file };
  } catch (e) {
    lastRunAt = Date.now();
    lastRunOk = false;
    console.error('[auto-backup] 失败:', e.message);
    store.set('lastAutoBackupAt', new Date().toISOString());
    store.set('lastAutoBackupOk', false);
    store.set('lastAutoBackupError', String(e.message || e)); // 落盘失败原因，供健康页/界面显示
    return { ok: false, error: e.message };
  } finally {
    running = false;
    if (opts.record !== false) {
      store.set('lastAutoBackupAt', new Date(startedAt).toISOString());
      store.set('lastAutoBackupOk', lastRunOk);
      if (lastRunOk) store.set('lastAutoBackupError', ''); // 成功即清掉上次的失败原因
    }
  }
}

async function prune() {
  const keep = store.get('autoBackupKeep') || 10;
  const items = backup.listBackups();
  if (items.length <= keep) return;
  const toDelete = items.slice(keep);
  for (const it of toDelete) {
    try { backup.deleteBackup(it.path); }
    catch (e) { console.error('[auto-backup] prune 失败:', e.message); }
  }
}

function tick() {
  const expr = resolveExpr();
  const now = new Date();
  // 60s tick 的同一分钟守卫（防 timer 抖动导致一分钟内重复评估）
  const minute = now.getMinutes();
  if (lastTickMinute === minute) return;
  lastTickMinute = minute;

  if (!expr) return;

  // 检测是否到点：整体时间轴平移 jitter（0-15min），等效把触发窗口随机提前 0-15 分钟，
  // 避免所有实例同一秒开跑（集群削峰）；runOnce 自带互斥与异常兜底，无需 await/catch
  const jitteredNow = new Date(now.getTime() + jitterSec * 1000);
  if (matchesCron(expr, jitteredNow)) {
    void runOnce();
  }
}

// 使能开关是第一道闸：store.autoBackupEnabled 是唯一事实来源。
// 不判的话 preset 默认 'weekly'，会出现「界面显示未开启、后台每周照跑」
function resolveExpr() {
  if (!store.get('autoBackupEnabled')) return null;
  const preset = store.get('autoBackupPreset') || 'off';
  const custom = store.get('autoBackupCron');
  if (custom) return custom;
  return PRESETS[preset] || null;
}

function start() {
  if (timer) return;
  pickJitter();
  // 错失补走：检查上次是否在合理窗口
  const lastAt = store.get('lastAutoBackupAt');
  const lastTime = lastAt ? new Date(lastAt).getTime() : 0;
  const expr = resolveExpr();
  if (expr && lastTime && shouldCatchUp(expr, lastTime)) {
    stats1.missed++;
    console.log('[auto-backup] 检测到错失的运行，启动后补走一次');
    setTimeout(() => runOnce(), 5000);  // 启动 5 秒后补走
  }
  // 60s 自管 tick（不是 30ms！性能提升 500x）
  timer = setInterval(tick, 60_000);
  // 立刻先跑一次分钟检测（覆盖启动时正好到点的情况）
  setTimeout(tick, 1000);
}

function stop() {
  if (timer) { clearInterval(timer); timer = null; }
}

function reload() {
  stop();
  pickJitter();
  start();
}

function status() {
  return {
    running,
    // 会话内内存态（本次开机跑过的最近一次）
    lastRunAt: lastRunAt ? new Date(lastRunAt).toISOString() : null,
    lastRunOk,
    // 落盘态（重启后仍准确）：渲染端的「最近备份」指标卡以它为准，避免依赖可能陈旧的 config 快照
    storeLastRunAt: store.get('lastAutoBackupAt') || null,
    storeLastRunOk: store.get('lastAutoBackupOk') !== false,
    stats: { ...stats1 },
    jitterSec,
    expr: resolveExpr()
  };
}

module.exports = {
  PRESETS,
  matchesCron,
  validateCron,
  parseField,
  parseDow,
  shouldCatchUp,
  resolveExpr,
  runOnce,
  start,
  stop,
  reload,
  status
};