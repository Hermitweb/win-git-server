// 定时自动备份调度器（基于 node-cron，支持完整 5 段 cron 语法）
const cron = require('node-cron');
const store = require('./store');
const backup = require('./backup');

// 预设 → 标准 cron 表达式（5 段：分 时 日 月 周）
const PRESETS = {
  off:     null,          // 关闭
  daily:   '0 3 * * *',    // 每天凌晨 3:00
  weekly:  '0 3 * * 0',    // 每周日 3:00
  monthly: '0 3 1 * *'     // 每月 1 号 3:00
};

let task = null;

// 单点时刻是否匹配（直接比较 5 段字段，避免 node-cron API 变化）
function matchesCron(expr, date = new Date()) {
  if (!expr) return false;
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [m, h, dom, mon, dow] = parts;
  const cur = [date.getMinutes(), date.getHours(), date.getDate(), date.getMonth() + 1, date.getDay()];
  return checkField(m, cur[0]) && checkField(h, cur[1]) && checkField(dom, cur[2]) &&
         checkField(mon, cur[3]) && checkField(dow, cur[4]);
}

function checkField(field, val) {
  if (field === '*') return true;
  if (Number(field) === val) return true;
  return false;
}

async function runOnce() {
  try {
    console.log('[auto-backup] 开始自动备份...');
    const r = await backup.createBackup();
    store.set('lastAutoBackupAt', new Date().toISOString());
    store.set('lastAutoBackupOk', true);
    console.log('[auto-backup] 备份完成:', r.file);
    // 清理旧备份
    await prune();
  } catch (e) {
    console.error('[auto-backup] 备份失败:', e.message);
    store.set('lastAutoBackupAt', new Date().toISOString());
    store.set('lastAutoBackupOk', false);
  }
}

// 只保留最近 N 份
async function prune() {
  const keep = store.get('autoBackupKeep') || 10;
  const items = backup.listBackups();
  if (items.length <= keep) return;
  const toDelete = items.slice(keep);  // listBackups 已按时间倒序
  for (const it of toDelete) {
    try { backup.deleteBackup(it.path); console.log('[auto-backup] 已清理旧备份:', it.name); }
    catch (e) { console.error('[auto-backup] 清理失败:', e.message); }
  }
}

function stop() {
  if (task) {
    task.stop();
    task = null;
  }
}

function start() {
  stop();
  if (!store.get('autoBackupEnabled')) return;
  const expr = PRESETS[store.get('autoBackupPreset')];
  if (!expr) return;

  // 防御：校验表达式合法
  if (!cron.validate(expr)) {
    console.error('[auto-backup] 无效 cron 表达式:', expr);
    return;
  }

  console.log('[auto-backup] 启动调度，cron =', expr);
  // node-cron 直接接管调度，到点触发 runOnce
  task = cron.schedule(expr, () => {
    runOnce().catch(e => console.error('[auto-backup] runOnce 未捕获异常:', e));
  }, {
    scheduled: true,
    timezone: process.env.TZ || 'Asia/Shanghai'  // 默认按本地时区
  });
}

// 配置变更后调用
function reload() { start(); }

module.exports = { start, stop, reload, runOnce, PRESETS, matchesCron };