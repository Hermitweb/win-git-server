// tests/store-config-migration.test.js — store.js 历史配置迁移逻辑单测
// 覆盖：择优（含 pgPassword/installed 优先）、不覆盖已有规范配置、幂等、可回退（.bak）。
// 纯 fs + 临时目录，不触碰真实 userData。
'use strict';
require('./_setup');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { migrateConfigFiles } = require('../src/main/store');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wgs-mig-'));
}

// 造一份 legacy 配置文件
function writeCfg(dir, name, obj) {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name);
  fs.writeFileSync(f, JSON.stringify(obj, null, 2));
  return f;
}

const NAME = 'wingitserver-config.json';

test('迁移：择优选择含 pgPassword + installed 的真实数据，陈旧/测试数据不覆盖', () => {
  const root = tmp();
  const canonical = path.join(root, 'WinGitServer', NAME);
  // win-git-server：真实数据（pgPassword + installed）
  const real = writeCfg(path.join(root, 'win-git-server'), NAME, {
    giteaPort: 3000, pgPassword: 'secret-pg', installed: true, adminUser: 'gitadmin'
  });
  // Electron：陈旧（无 pgPassword、installed=false）
  const stale = writeCfg(path.join(root, 'Electron'), NAME, {
    giteaPort: 3000, installed: false, adminUser: 'gitadmin'
  });
  // electron-store-nodejs：测试残留（无 pgPassword、adminUser=admin）
  const testResidue = writeCfg(path.join(root, 'electron-store-nodejs', 'Config'), NAME, {
    giteaPort: 3000, installed: false, adminUser: 'admin'
  });

  const res = migrateConfigFiles({
    canonicalFile: canonical,
    legacyFiles: [
      { file: real, priority: 0 },
      { file: stale, priority: 1 },
      { file: testResidue, priority: 2 }
    ]
  });

  assert.equal(res.migrated, true);
  assert.equal(res.source, real);
  const merged = JSON.parse(fs.readFileSync(canonical, 'utf8'));
  assert.equal(merged.pgPassword, 'secret-pg', 'pgPassword 必须来自真实数据');
  assert.equal(merged.installed, true);
  assert.equal(merged.adminUser, 'gitadmin', '不得被测试残留的 admin 覆盖');

  // 可回退：三个 legacy 原文件都已改名归档为 .bak
  assert.equal(res.backedUp.length, 3);
  for (const bak of res.backedUp) {
    assert.match(bak, /\.migrated-.*\.bak$/, '归档名形如 .migrated-<ts>.bak');
    assert.ok(fs.existsSync(bak), '归档文件存在（可回退）');
  }
  assert.equal(fs.existsSync(real), false, '原 legacy 文件已改名（不再被重复扫描）');
});

test('迁移：规范位置已真实安装（installed=true）→ 绝不覆盖（幂等）', () => {
  const root = tmp();
  const canonical = path.join(root, 'WinGitServer', NAME);
  writeCfg(path.dirname(canonical), NAME, { pgPassword: 'already-here', installed: true });
  const real = writeCfg(path.join(root, 'win-git-server'), NAME, { pgPassword: 'old', installed: true });

  const res = migrateConfigFiles({ canonicalFile: canonical, legacyFiles: [{ file: real, priority: 0 }] });
  assert.equal(res.migrated, false);
  assert.equal(res.reason, 'canonical-installed', '已真实安装的 canonical 不被覆盖');
  const kept = JSON.parse(fs.readFileSync(canonical, 'utf8'));
  assert.equal(kept.pgPassword, 'already-here', '已有规范配置未被覆盖');
  assert.equal(fs.existsSync(real), true, 'legacy 原文件未被改动');
});

test('迁移：canonical 有 keys 但未安装（半成品）→ 用真实 legacy 覆盖（修升级凭据不匹配）', () => {
  const root = tmp();
  const canonical = path.join(root, 'WinGitServer', NAME);
  // 半成品 canonical：有 keys 但 installed 缺失/false（electron-store 默认值或一次失败首启留下）
  writeCfg(path.dirname(canonical), NAME, { pgPassword: 'regenerated', installed: false });
  const real = writeCfg(path.join(root, 'win-git-server'), NAME, { pgPassword: 'old', installed: true });

  const res = migrateConfigFiles({ canonicalFile: canonical, legacyFiles: [{ file: real, priority: 0 }] });
  assert.equal(res.migrated, true, '未安装的半成品 canonical 应被真实 legacy 覆盖');
  const kept = JSON.parse(fs.readFileSync(canonical, 'utf8'));
  assert.equal(kept.installed, true, 'installed 从 legacy 恢复为 true');
  assert.equal(kept.pgPassword, 'old', '凭据恢复为与既有 pgdata 匹配的 legacy 值');
});

test('迁移：无 legacy 候选 → no-legacy，不建文件', () => {
  const root = tmp();
  const canonical = path.join(root, 'WinGitServer', NAME);
  const res = migrateConfigFiles({ canonicalFile: canonical, legacyFiles: [{ file: path.join(root, 'win-git-server', NAME), priority: 0 }] });
  assert.equal(res.migrated, false);
  assert.equal(res.reason, 'no-legacy');
  assert.equal(fs.existsSync(canonical), false);
});

test('迁移：规范位置存在但为空/损坏 → 仍会用真实数据恢复', () => {
  const root = tmp();
  const canonical = path.join(root, 'WinGitServer', NAME);
  fs.mkdirSync(path.dirname(canonical), { recursive: true });
  fs.writeFileSync(canonical, '{}');  // 空配置（可能上次写入被截断）
  const real = writeCfg(path.join(root, 'win-git-server'), NAME, { pgPassword: 'recover', installed: true });

  const res = migrateConfigFiles({ canonicalFile: canonical, legacyFiles: [{ file: real, priority: 0 }] });
  assert.equal(res.migrated, true);
  const fixed = JSON.parse(fs.readFileSync(canonical, 'utf8'));
  assert.equal(fixed.pgPassword, 'recover');
});
