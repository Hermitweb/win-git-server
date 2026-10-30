// tests/pg-installer.test.js
// PostgreSQL 安装器
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs-extra');
const path = require('path');
const os = require('os');

const pg = require('../src/main/pg-installer');

test('pg-installer DEFAULT_VERSION 在 KNOWN_VERSIONS 里', () => {
  assert.ok(pg.KNOWN_VERSIONS.includes(pg.DEFAULT_VERSION));
});

test('pg-installer KNOWN_VERSIONS 至少 3 个', () => {
  assert.ok(pg.KNOWN_VERSIONS.length >= 3);
});

test('pg-installer getStatus 返回字段', () => {
  const s = pg.getStatus();
  assert.ok('installed' in s);
  assert.ok('pgDir' in s);
  assert.ok('installedVersion' in s);
  assert.ok('defaultVersion' in s);
  assert.ok('knownVersions' in s);
  assert.ok('mirrors' in s);
  assert.ok(Array.isArray(s.mirrors));
  assert.ok(s.mirrors.length >= 3);
});

test('pg-installer installed 状态与磁盘实际一致', () => {
  // 环境相关：开发机可能已把便携版 PG 解压到 resources/pgsql/
  // 因此不断言固定值，而是断言 installed 与磁盘探测结果自洽
  const s = pg.getStatus();
  const diskHasExe = require('fs').existsSync(
    require('path').join(s.pgDir, 'bin', 'postgres.exe')
  );
  if (diskHasExe) {
    assert.strictEqual(s.installed, true, 'resources/pgsql/bin/postgres.exe 存在时 installed 应为 true');
    assert.ok(s.installedSize > 1024 * 1024, `installedSize 应 > 1MB，实际 ${s.installedSize}`);
    assert.ok(s.installedVersion, 'installed 应带版本号');
  } else {
    assert.strictEqual(s.installed, false, 'postgres.exe 不存在时 installed 应为 false');
    assert.strictEqual(s.installedSize, 0);
  }
});

test('pg-installer getDataDir / initDataAndStart 已导出', () => {
  assert.strictEqual(typeof pg.initDataAndStart, 'function', '缺 initDataAndStart');
  assert.strictEqual(typeof pg.stopPgServer, 'function', '缺 stopPgServer');
});

test('pg-installer 镜像源包含 npmmirror / tuna / ustc', () => {
  const s = pg.getStatus();
  const names = s.mirrors.map(m => m.name);
  for (const k of ['npmmirror-postgres', 'tuna-postgres', 'ustc-postgres']) {
    assert.ok(names.includes(k), `缺少镜像 ${k}`);
  }
});

test('pg-installer getPgDir 不抛错', () => {
  const dir = pg.getPgDir();
  assert.ok(typeof dir === 'string');
  assert.ok(dir.length > 5);
});

test('pg-installer detectInstalledVersion 已导出且可运行', async () => {
  assert.strictEqual(typeof pg.detectInstalledVersion, 'function', '缺 detectInstalledVersion');
  // 装了便携版 → 探测出 "x.y" 字符串；没装 → null（两种都是合法结果，只断言不炸 + 格式）
  const v = await pg.detectInstalledVersion();
  assert.ok(v === null || /^\d+\.\d+$/.test(v), `版本探测结果异常: ${v}`);
});