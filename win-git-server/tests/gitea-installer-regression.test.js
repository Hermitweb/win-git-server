// tests/gitea-installer-regression.test.js — 下载 / 回滚的回归护栏
//
// 背景：多镜像源回退时复用同一个 .partial 路径，上一次的文件流没关干净会让
// 下一次 createWriteStream 在 Windows 上 EBUSY；回滚只 copy 文件不回写版本号，
// 「检查更新」会拿升级后的版本号去比旧二进制，永远报无更新。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'main', 'gitea-installer.js'), 'utf8');

test('下载失败必须关掉文件流（否则下一镜像源复用同一 partial 会 EBUSY）', () => {
  const dl = SRC.slice(SRC.indexOf('function downloadOne'), SRC.indexOf('// 回滚到备份版本'));
  assert.ok(/file\.destroy\(\)/.test(dl), '出错时应 destroy 文件流');
  assert.ok(/req\.on\(['"]error['"],\s*fail\)/.test(dl), '请求错误应走统一的 fail 收敛');
  assert.ok(/file\.on\(['"]error['"]/.test(dl), '文件流错误也要收敛');
});

test('回滚必须重新探测并落版本号（版本号要与二进制一致）', () => {
  const rb = SRC.slice(SRC.indexOf('async function rollback'), SRC.indexOf('async function useLocalFile'));
  assert.ok(/detectInstalledVersion/.test(rb), '回滚后应探测真实版本');
  assert.ok(/version/.test(rb), '回滚结果应带 version');
});
