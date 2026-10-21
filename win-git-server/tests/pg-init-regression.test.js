// tests/pg-init-regression.test.js — initDataAndStart 回归护栏
//
// 背景：这三个 bug 都是实机跑 initdb 时才暴露的（scripts/verify-bootstrap.js
// 在真实 PG 16.4 上验证全链路时抓到），单测/audit 之前完全看不出来。
// 这里把踩过的坑固化成断言，避免以后改回去。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'main', 'pg-installer.js'), 'utf8');
const BOOT = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'main', 'bootstrap.js'), 'utf8');

test('PG-1: initdb 必须带 --pwfile（--auth-host=md5 时不给超级用户口令会直接失败）', () => {
  // 真实报错：initdb: error: must specify a password for the superuser
  //                to enable password authentication
  assert.ok(/--pwfile/.test(SRC), 'initdb 必须用 --pwfile 传超级用户口令');
  assert.ok(/--auth-host=md5/.test(SRC), '应显式指定 --auth-host=md5');
  assert.ok(!/--auth=md5['"]/.test(SRC),
    '不要用 --auth=md5（旧写法），改用 --auth-local/--auth-host 分别指定');
});

test('PG-2: initdb 必须显式 --locale=C（中文 Windows 会找不到 text search 配置）', () => {
  // 真实报错：initdb: error: could not find suitable text search configuration
  //                for locale "Chinese (Simplified)_China.936"
  assert.ok(/--locale=C/.test(SRC),
    'initdb 必须显式 --locale=C，否则中文 Windows 上必然失败');
});

test('PG-3: 不用 \\gexec 建库（-c 传进去只是普通字符串，psql 不执行元命令）', () => {
  // 真实报错：ERROR: syntax error at or near "gexec"
  const initFn = SRC.slice(SRC.indexOf('async function initDataAndStart'),
    SRC.indexOf('function stopPgServer'));
  // 只看可执行语句：剔除注释行再找 \gexec
  const code = initFn.split('\n')
    .filter(l => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
    .join('\n');
  assert.ok(!/\\gexec/.test(code),
    'initDataAndStart 不能用 \\gexec（-c 模式不执行元命令）');
  // 必须是「先查 pg_catalog → 不存在才 createdb」
  assert.ok(/SELECT 1 FROM pg_database/.test(code), '应先查 pg_database 判断库是否存在');
  assert.ok(/getCreatedb\(\)/.test(code), '应调用 createdb.exe 建库');
});

test('PG-4: pwfile 必须落在 PGDATA 之外', () => {
  // 真实报错：initdb: error: directory "..." exists but is not empty
  const m = SRC.match(/const pwFile = path\.join\(([^)]+)\)/);
  assert.ok(m, '找不到 pwFile 定义');
  assert.ok(/os\.tmpdir\(\)|tmpdir/.test(m[1]),
    `pwfile 必须在 PGDATA 之外（当前: ${m[1].trim()}），否则 initdb 认为 PGDATA 非空`);
});

test('PG-5: 超级用户口令必须持久化（否则重启后 psql 认证失败）', () => {
  assert.ok(/pgSuperPassword/.test(SRC), '应读写 pgSuperPassword');
  assert.ok(/store\.set\(['"]pgSuperPassword['"]/.test(SRC),
    '首次生成后必须 store.set 持久化');
  const storeSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'main', 'store.js'), 'utf8');
  assert.ok(/pgSuperPassword:\s*\{/.test(storeSrc), 'store schema 缺 pgSuperPassword 字段');

  const secretSrc = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'main', 'secret-store.js'), 'utf8');
  assert.ok(/SECRET_FIELDS\s*=\s*\[[^\]]*pgSuperPassword/.test(secretSrc),
    'pgSuperPassword 必须进 SECRET_FIELDS（否则明文落盘）');
});

test('PG-6: 标识符需防注入（pgUser / pgDatabase 拼进 DDL）', () => {
  const initFn = SRC.slice(SRC.indexOf('async function initDataAndStart'),
    SRC.indexOf('function stopPgServer'));
  assert.ok(/identOk\s*=|test\(dbUser\)|test\(dbName\)/.test(initFn),
    'pgUser / pgDatabase 拼进 CREATE ROLE/DATABASE 前必须校验字符集');
});

test('PG-7: psql 必须开 ON_ERROR_STOP（否则 SQL 失败也返回 0，误判成功）', () => {
  const initFn = SRC.slice(SRC.indexOf('async function initDataAndStart'),
    SRC.indexOf('function stopPgServer'));
  assert.ok(/ON_ERROR_STOP=1/.test(initFn),
    'psql 调用应带 -v ON_ERROR_STOP=1，避免错误被吞');
});

test('PG-8: runExe 必须用 exit 事件而非流关闭（守护进程会继承管道）', () => {
  // 踩坑：pg_ctl start 后台拉起的 postgres.exe 继承 stdout/stderr 管道，
  // 若等 close / 用 spawnSync 会永久挂起。必须监听 'exit'。
  assert.ok(/ps\.on\(['"]exit['"]/.test(SRC),
    "runExe 应监听 ps.on('exit')，不能等流关闭");
});

test('PG-9: pg-installer 顶部必须 require crypto（superPass 用了 randomBytes）', () => {
  assert.ok(/^const crypto = require\('crypto'\);/m.test(SRC),
    '缺 require("crypto")，randomBytes 会抛 ReferenceError');
});

test('PG-10: bootstrap 在 PG 未就绪时必须提前返回，不继续往下跑', () => {
  const prep = BOOT.slice(BOOT.indexOf('async function prepareBackend'),
    BOOT.indexOf('async function finishGiteaSetup'));
  assert.ok(/if\s*\(\s*!pg\.ok\s*\)/.test(prep),
    'prepareBackend 必须在 PG 失败时返回，不能继续');
});

test('PG-11: prepareBackend 不负责建 Gitea 管理员（那时 Gitea 还没起）', () => {
  const prep = BOOT.slice(BOOT.indexOf('async function prepareBackend'),
    BOOT.indexOf('async function finishGiteaSetup'));
  assert.ok(!/ensureGiteaAdmin\s*\(/.test(prep),
    '建管理员必须在 finishGiteaSetup（Gitea 就绪后）里做');
});

test('PG-12: 实机验证脚本存在且用异步 spawn', () => {
  const v = path.join(__dirname, '..', 'scripts', 'verify-bootstrap.js');
  assert.ok(fs.existsSync(v), '缺 scripts/verify-bootstrap.js');
  const src = fs.readFileSync(v, 'utf8');
  const code = src.split('\n')
    .filter(l => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
    .join('\n');
  assert.ok(/ps\.on\(['"]exit['"]/.test(code),
    '验证脚本也必须用 exit 事件（等流关闭会挂起）');
  assert.ok(!/spawnSync/.test(code), '验证脚本不能用 spawnSync（会永久挂起）');
});