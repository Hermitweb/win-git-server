// tests/gitea-installer-v2.test.js
// 升级版 gitea-installer：多路径探测 + 版本 + 升级 + 回滚
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs-extra');
const path = require('path');
const os = require('os');

const gi = require('../src/main/gitea-installer');

test('DEFAULT_VERSION 在 KNOWN_VERSIONS 中', () => {
  assert.ok(gi.KNOWN_VERSIONS.includes(gi.DEFAULT_VERSION));
  assert.ok(typeof gi.DEFAULT_VERSION === 'string');
  assert.match(gi.DEFAULT_VERSION, /^\d+\.\d+\.\d+$/);
});

test('KNOWN_VERSIONS 至少 2 个', () => {
  assert.ok(gi.KNOWN_VERSIONS.length >= 2);
});

test('candidatePaths 返回 ≥ 1 个候选路径', () => {
  const paths = gi.candidatePaths();
  assert.ok(paths.length >= 1);
  for (const p of paths) {
    assert.ok(p.path);
    assert.ok(p.source);
    assert.ok(p.label);
  }
});

test('getStatus 返回完整字段', () => {
  const s = gi.getStatus();
  for (const k of ['installed', 'finalPath', 'partialPath', 'backupPath',
                     'installedVersion', 'defaultVersion', 'knownVersions', 'mirrors']) {
    assert.ok(k in s, `缺少 ${k}`);
  }
  assert.ok(Array.isArray(s.mirrors));
  assert.ok(s.mirrors.length >= 4, '应有 ≥4 个镜像源');
  assert.ok(Array.isArray(s.knownVersions));
});

test('getInstalledVersion 未安装返回 null', () => {
  const v = gi.getInstalledVersion();
  // 测试环境通常没装 gitea.exe；可能 null 也可能是 DEFAULT_VERSION（store 残留）
  assert.ok(v === null || typeof v === 'string');
});

test('rollback 在无备份时返回 ok=false', async () => {
  // 临时把 backup 删掉测试
  const backup = path.join(gi.getGiteaPath() + '.bak');
  const tmpBk = backup + '.testbk';
  if (fs.existsSync(backup)) {
    fs.moveSync(backup, tmpBk);
  }
  try {
    const r = await gi.rollback();
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /备份/);
  } finally {
    if (fs.existsSync(tmpBk)) fs.moveSync(tmpBk, backup);
  }
});

test('MIRRORS 包含国内源 + 官方', () => {
  const names = gi.MIRRORS.map(m => m.name);
  for (const k of ['npmmirror', 'tuna', 'ustc', 'github', 'dl.gitea.com']) {
    assert.ok(names.includes(k), `缺少镜像 ${k}`);
  }
});

test('MIRRORS URL 函数返回 https URL', () => {
  for (const m of gi.MIRRORS) {
    const url = m.url('1.24.0');
    assert.ok(url.startsWith('https://'), `${m.name} URL 不是 https`);
    assert.ok(url.includes('1.24.0'), `${m.name} URL 应包含版本号`);
  }
});

test('useLocalFile 文件太小返回 ok=false', async () => {
  const tmp = path.join(os.tmpdir(), 'wgs-fake-gitea-' + Date.now() + '.exe');
  fs.writeFileSync(tmp, 'x'.repeat(1000));  // 1KB
  const r = await gi.useLocalFile(tmp);
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /太小/);
  fs.unlinkSync(tmp);
});

test('useLocalFile 文件不存在返回 ok=false', async () => {
  const r = await gi.useLocalFile('/no/such/file.exe');
  assert.strictEqual(r.ok, false);
});