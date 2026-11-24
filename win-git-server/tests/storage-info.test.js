// tests/storage-info.test.js
// 存储体检模块契约：dirSize 边界 / driveOf / pathsInfo
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const storageInfo = require('../src/main/storage-info');

test('dirSize: 空路径与不存在路径不抛错', async () => {
  const a = await storageInfo.dirSize('');
  assert.strictEqual(a.error, '路径为空');
  const b = await storageInfo.dirSize('Z:/__definitely_not_exist_wgs__');
  assert.strictEqual(b.error, '目录不存在');
});

test('dirSize: UNC 网络路径返回占位错误而非卡死', async () => {
  const r = await storageInfo.dirSize('\\\\NAS\\share\\repos');
  assert.strictEqual(r.files, 0);
  assert.ok(r.error.includes('网络路径'));
});

test('dirSize: 单文件直接返回大小', async () => {
  const f = path.join(os.tmpdir(), 'wgs-si-' + Date.now() + '.bin');
  fs.writeFileSync(f, Buffer.alloc(2048));
  try {
    const r = await storageInfo.dirSize(f);
    assert.strictEqual(r.files, 1);
    assert.strictEqual(r.bytes, 2048);
    assert.strictEqual(r.truncated, false);
  } finally { fs.removeSync(f); }
});

test('dirSize: 正常目录递归统计 + maxFiles 截断标记', async () => {
  const d = path.join(os.tmpdir(), 'wgs-si-dir-' + Date.now());
  fs.ensureDirSync(path.join(d, 'sub'));
  fs.writeFileSync(path.join(d, 'a.bin'), Buffer.alloc(100));
  fs.writeFileSync(path.join(d, 'sub', 'b.bin'), Buffer.alloc(200));
  try {
    const all = await storageInfo.dirSize(d);
    assert.strictEqual(all.files, 2);
    assert.strictEqual(all.bytes, 300);
    assert.strictEqual(all.truncated, false);

    const part = await storageInfo.dirSize(d, { maxFiles: 1 });
    assert.strictEqual(part.truncated, true);
    assert.ok(part.files >= 1);
  } finally { fs.removeSync(d); }
});

test('driveOf: 盘符提取与网络路径 null', () => {
  assert.strictEqual(storageInfo.driveOf('C:\\repos'), 'C');
  assert.strictEqual(storageInfo.driveOf('z:/data'), 'Z');
  assert.strictEqual(storageInfo.driveOf('\\\\NAS\\share'), null);
  assert.strictEqual(storageInfo.driveOf(''), null);
});

test('pathsInfo: 四个路径定义齐全且带状态', () => {
  const list = storageInfo.pathsInfo();
  assert.deepStrictEqual(list.map(x => x.key), ['repoRoot', 'lfsPath', 'attachmentPath', 'avatarPath']);
  for (const it of list) {
    assert.ok(['ok', 'missing', 'network', 'notdir'].includes(it.status));
    assert.ok(typeof it.label === 'string' && typeof it.desc === 'string');
  }
});