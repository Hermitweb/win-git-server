// tests/backup-prune.test.js — 验证 listBackups 排序 + 清理保留逻辑
require('./_setup');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wingit-test-'));
const fakeHome = path.join(tmpRoot, 'home');
fs.ensureDirSync(path.join(fakeHome, 'AppData', 'Roaming', 'WinGitServer', 'backups'));
process.env.USERPROFILE = fakeHome;
process.env.APPDATA = path.join(fakeHome, 'AppData', 'Roaming');

const backup = require('../src/main/backup');
const backupDir = backup.backupDir();

// 在临时 backup 目录里塞 N 个伪备份
// 命名规则：i 越大，mtime 越早；listBackups 应返回 mtime 倒序
function seedFiles(n) {
  // 先清空（防 test 间污染）
  fs.emptyDirSync(backupDir);
  for (let i = 0; i < n; i++) {
    const name = `gitea-backup-fake${String(i).padStart(3, '0')}.tar.gz`;
    const p = path.join(backupDir, name);
    fs.writeFileSync(p, `fake-${i}`);
    // i=0 最旧，i=n-1 最新
    const t = new Date(2026, 9, 1 + i, 3, 0, 0).getTime() / 1000;
    fs.utimesSync(p, t, t);
  }
}

test('listBackups 按 mtime 倒序返回', () => {
  seedFiles(5);
  const items = backup.listBackups();
  assert.equal(items.length, 5);
  for (let i = 0; i < items.length - 1; i++) {
    assert.ok(items[i].mtime >= items[i + 1].mtime, `第 ${i} 项 mtime 应 >= 第 ${i+1} 项`);
  }
  // 第一项应该是最新的（i=4 写入）
  assert.equal(items[0].name, 'gitea-backup-fake004.tar.gz');
  // 最后一项应该是最旧的（i=0 写入）
  assert.equal(items[items.length - 1].name, 'gitea-backup-fake000.tar.gz');
});

test('slice(keep) 切掉要删除的旧备份', () => {
  seedFiles(15);
  const items = backup.listBackups();
  assert.equal(items.length, 15);
  const keep = 10;
  const toDelete = items.slice(keep);
  assert.equal(toDelete.length, 5);
  // 删除的应该是 mtime 较小的 5 个（最旧）
  for (const it of toDelete) {
    assert.ok(it.mtime < items[0].mtime, `被删除项 mtime 应小于最新项`);
  }
});

test('deleteBackup 真的删了文件', () => {
  seedFiles(3);
  const items = backup.listBackups();
  const target = items[0];
  assert.ok(fs.existsSync(target.path));
  backup.deleteBackup(target.path);
  assert.ok(!fs.existsSync(target.path), '应被删除');
  assert.equal(backup.listBackups().length, 2);
});

test('listBackups 只识别 .tar.gz', () => {
  seedFiles(3);
  // 加一个非 .tar.gz 干扰文件
  fs.writeFileSync(path.join(backupDir, 'README.md'), 'noise');
  const items = backup.listBackups();
  assert.ok(items.every(i => i.name.endsWith('.tar.gz')), '不应包含非 .tar.gz');
});

test('backupDir 可配置：store.backupDir 优先，空 = 旧默认（备份页改目录立即生效）', () => {
  const store = require('../src/main/store');
  const custom = path.join(tmpRoot, 'custom-backups');
  fs.ensureDirSync(custom);
  try {
    store.set('backupDir', custom);
    assert.equal(backup.backupDir(), custom, '应使用自定义备份目录');
    // listBackups 也跟随：在自定义目录里塞一个备份
    const p = path.join(custom, 'gitea-backup-x.tar.gz');
    fs.writeFileSync(p, 'x');
    const items = backup.listBackups();
    assert.ok(items.some(i => i.name === 'gitea-backup-x.tar.gz'), 'listBackups 应读自定义目录');
  } finally {
    store.set('backupDir', '');  // 还原，避免污染其他用例
  }
  assert.equal(backup.backupDir(), path.join(fakeHome, 'AppData', 'Roaming', 'WinGitServer', 'backups'),
    '清空配置后应回到默认目录');
});

test('清理临时目录', () => {
  fs.removeSync(tmpRoot);
});

// —— 同秒同名覆盖防护 ——————————————————————————————————————
// 手动备份 / 恢复前快照 / 定时任务都可能在同一秒触发，
// 文件名撞了会静默覆盖既有备份（备份少一份且无人察觉）。
test('uniqueBackupFile：同名时往后加 -1/-2，绝不覆盖既有文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wgs-uniq-'));
  const ts = '20261130-120000';
  fs.writeFileSync(path.join(dir, `gitea-backup-${ts}.tar.gz`), 'a');
  fs.writeFileSync(path.join(dir, `gitea-backup-${ts}-1.tar.gz`), 'b');

  const got = backup.uniqueBackupFile(dir, ts);
  assert.equal(path.basename(got), `gitea-backup-${ts}-2.tar.gz`);
  assert.equal(fs.existsSync(got), false, '返回的必须是还不存在的路径');

  fs.writeFileSync(got, 'c');
  const next = backup.uniqueBackupFile(dir, ts);
  assert.equal(path.basename(next), `gitea-backup-${ts}-3.tar.gz`);
});

test('uniqueBackupFile：无同名时就用标准名', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wgs-uniq-'));
  const got = backup.uniqueBackupFile(dir, '20261130-090000');
  assert.equal(path.basename(got), 'gitea-backup-20261130-090000.tar.gz');
});

// —— 备份校验要看 SQL 本体 ——————————————————————————————————
// 只列成员名会让「半截 / 空 dump」通过校验，等恢复时才发现不可用，回滚点已污染。
async function makeFakeBackup(dir, files) {
  const archiver = require('archiver');
  const p = path.join(dir, 'b.tar.gz');
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(p);
    const a = archiver('tar', { gzip: true });
    a.pipe(out);
    for (const f of files) a.append(f.data, { name: f.name });
    a.on('error', reject);
    a.finalize();
    out.on('close', resolve);
  });
  return p;
}

test('verifyBackup：SQL 是真正的 pg_dump 输出 → 完整', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wgs-verify-'));
  const p = await makeFakeBackup(dir, [
    { name: 'MANIFEST.json', data: '{"version":"1.0"}' },
    { name: 'gitea-db.sql', data: '--\n-- PostgreSQL database dump\n--\n\nCREATE TABLE t();\n' }
  ]);
  const r = await backup.verifyBackup(p);
  assert.equal(r.ok, true, '应判为完整：' + (r.error || ''));
});

test('verifyBackup：SQL 为空 / 不是 dump → 判为不完整', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wgs-verify-'));
  const p = await makeFakeBackup(dir, [
    { name: 'MANIFEST.json', data: '{"version":"1.0"}' },
    { name: 'gitea-db.sql', data: '' }
  ]);
  const r = await backup.verifyBackup(p);
  assert.equal(r.ok, false, '空 SQL 必须判为不完整');
  assert.ok(/gitea-db\.sql/.test(r.error || ''), '错误信息应指出 SQL 的问题：' + r.error);

  const p2 = await makeFakeBackup(dir, [
    { name: 'MANIFEST.json', data: '{"version":"1.0"}' },
    { name: 'gitea-db.sql', data: 'hello world' }
  ]);
  assert.equal((await backup.verifyBackup(p2)).ok, false, '非 dump 内容必须判为不完整');
});
