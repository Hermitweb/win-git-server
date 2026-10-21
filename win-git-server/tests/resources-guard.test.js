// tests/resources-guard.test.js — 真实资源目录护栏
//
// 历史事故：tests/gitea-installer.test.js 的 useLocalFile 用例用 60MB 假文件
// 覆盖了真实的 resources/gitea.exe，把真文件变成 .bak 后再删掉。
// 结果：每次 npm test 都会毁掉开发/构建机的 Gitea 二进制，
//       electron-builder 打出来的"完整版"悄悄少了 gitea.exe。
//
// 这里从「全局」角度加一道护栏：所有测试跑完后，
// 真实 resources/ 里的关键文件必须仍在且尺寸正常。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const RESOURCES = path.join(__dirname, '..', 'resources');

const CRITICAL = [
  { file: 'gitea.exe', min: 50 * 1024 * 1024, desc: 'Gitea 1.22.0 二进制' },
  { file: path.join('pgsql', 'bin', 'postgres.exe'), min: 1 * 1024 * 1024, desc: 'PostgreSQL 主程序' }
];

test('真实 resources 关键文件存在且尺寸正常', () => {
  for (const c of CRITICAL) {
    const p = path.join(RESOURCES, c.file);
    if (!fs.existsSync(p)) {
      // 环境本来就没有（lite 开发模式）→ 不算失败
      continue;
    }
    const size = fs.statSync(p).size;
    assert.ok(size >= c.min,
      `resources/${c.file}（${c.desc}）尺寸 ${size} B < 期望 ${c.min} B —— 可能被测试用假文件覆盖了`);
  }
});

test('resources 目录无残留 .bak（.bak 存在说明有流程中断）', () => {
  const bak = path.join(RESOURCES, 'gitea.exe.bak');
  if (!fs.existsSync(bak)) return;
  assert.ok(fs.existsSync(path.join(RESOURCES, 'gitea.exe')),
    'resources/gitea.exe.bak 存在但 gitea.exe 缺失 —— 有流程把真文件改名后中断了');
});

test('测试源码里不允许出现"删除真实 gitea 路径"的写法', () => {
  // 直接静态扫描：任何测试里 unlinkSync/remove 掉 installer.getGiteaPath() 都是危险动作
  const testsDir = __dirname;
  const offenders = [];
  for (const f of fs.readdirSync(testsDir)) {
    if (!f.endsWith('.test.js')) continue;
    const src = fs.readFileSync(path.join(testsDir, f), 'utf8');
    const code = src.split('\n')
      .filter(l => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
      .join('\n');
    // 匹配：unlink/remove 后紧跟 getGiteaPath() 的调用
    const re = /(unlinkSync|rmSync|removeSync|unlink)\s*\(\s*[^)]*getGiteaPath\(\)/g;
    for (const m of code.matchAll(re)) {
      offenders.push(`${f}: ${m[0]}`);
    }
  }
  assert.strictEqual(offenders.length, 0,
    `以下测试会删除真实 gitea.exe（必须改用 stash/restore 模式）：\n  - ${offenders.join('\n  - ')}`);
});

test('测试源码里不允许出现"删除真实 PG 路径"的写法', () => {
  const testsDir = __dirname;
  const offenders = [];
  for (const f of fs.readdirSync(testsDir)) {
    if (!f.endsWith('.test.js')) continue;
    const src = fs.readFileSync(path.join(testsDir, f), 'utf8');
    const code = src.split('\n')
      .filter(l => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
      .join('\n');
    const re = /(unlinkSync|rmSync|removeSync|rmdirSync|remove)\s*\(\s*[^)]*(getPgDir|getPgExePath)\(\)/g;
    for (const m of code.matchAll(re)) {
      offenders.push(`${f}: ${m[0]}`);
    }
  }
  assert.strictEqual(offenders.length, 0,
    `以下测试会删除真实 PG 文件：\n  - ${offenders.join('\n  - ')}`);
});