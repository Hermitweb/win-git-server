// scripts/verify-bootstrap.js — 一次性实机验证脚本（临时 PGDATA，不碰真实配置）
// 验证 initdb → pg_ctl start → 建角色 → 建库 → 业务账号连库 → 幂等性
//
// 注意：必须用异步 spawn + 'exit' 事件，不能用 spawnSync。
// postgres.exe 作为后台守护进程会继承父进程的 stdout/stderr 管道句柄，
// spawnSync 会等所有流关闭才返回 → 永久挂起。
// （pg-installer.js 的 runExe() 用 ps.on('exit')，不受此影响）
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PG_BIN = path.join(__dirname, '..', 'resources', 'pgsql', 'bin');
const STAMP = Date.now();
const DATA = path.join(os.tmpdir(), 'wgs-verify-' + STAMP);
const PWFILE = path.join(os.tmpdir(), 'wgs-verify-' + STAMP + '.pw');
const PORT = 55432;
const HOST = '127.0.0.1';
const DB_USER = 'gitea';
const DB_PASS = crypto.randomBytes(18).toString('base64url');
const SUPER_PASS = crypto.randomBytes(18).toString('base64url');
const DB_NAME = 'gitea';

function run(exe, args, env, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const ps = spawn(path.join(PG_BIN, exe), args, {
      env: { ...process.env, ...(env || {}) },
      windowsHide: true
    });
    let out = '', err = '';
    const timer = setTimeout(() => {
      try { ps.kill(); } catch {}
      resolve({ code: -2, out, err: err + `\n[TIMEOUT ${timeoutMs}ms — 进程未退出]` });
    }, timeoutMs);
    ps.stdout.on('data', d => { out += d.toString(); });
    ps.stderr.on('data', d => { err += d.toString(); });
    ps.on('exit', code => { clearTimeout(timer); resolve({ code, out, err }); });
    ps.on('error', e => { clearTimeout(timer); resolve({ code: -1, out, err: e.message }); });
  });
}

const ok = m => console.log('  \x1b[32m✔\x1b[0m ' + m);
const bad = m => { console.log('  \x1b[31m✗\x1b[0m ' + m); process.exitCode = 1; };
const step = m => console.log('\n\x1b[36m▸ ' + m + '\x1b[0m');

function logTail() {
  try {
    return fs.readFileSync(path.join(DATA, 'pglog.log'), 'utf8').trim().split('\n').slice(-6).join('\n');
  } catch { return '(无 pglog)'; }
}

(async () => {
  console.log(`临时 PGDATA: ${DATA}`);
  console.log(`端口: ${PORT}`);

  step('1/6 initdb（--pwfile + --locale=C）');
  // Windows 中文 locale 下 initdb 会报 "could not find suitable text search configuration"，
  // 必须显式 --locale=C
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });
  // pwfile 必须放在 PGDATA 之外，否则 initdb 报 "directory exists but is not empty"
  fs.writeFileSync(PWFILE, SUPER_PASS, { encoding: 'utf8', mode: 0o600 });
  let r = await run('initdb.exe', ['-D', DATA, '-U', 'postgres',
    '--auth-local=trust', '--auth-host=md5', '--pwfile', PWFILE,
    '--encoding=UTF8', '--locale=C'], { PGDATA: DATA });
  try { fs.unlinkSync(PWFILE); } catch {}
  if (r.code !== 0) { bad(`initdb 失败:\n${r.err || r.out}`); cleanup(); return; }
  ok('initdb 成功');

  step('2/6 pg_ctl start -w');
  r = await run('pg_ctl.exe', ['-D', DATA, '-l', path.join(DATA, 'pglog.log'),
    '-o', `"-p ${PORT}"`, '-w', 'start'], { PGDATA: DATA }, 90000);
  if (r.code !== 0) {
    bad(`pg_ctl start 失败:\n${r.err || r.out}\n--- pglog ---\n${logTail()}`);
    cleanup(); return;
  }
  ok('pg_ctl start 成功（异步 exit 事件，未挂起）');

  step('3/6 psql 建角色');
  const roleSql = `DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = '${DB_USER}') THEN
    CREATE ROLE ${DB_USER} LOGIN PASSWORD '${DB_PASS}';
  ELSE
    ALTER ROLE ${DB_USER} WITH LOGIN PASSWORD '${DB_PASS}';
  END IF;
END $$;`;
  const psqlEnv = { PGPASSWORD: SUPER_PASS };
  r = await run('psql.exe', ['-h', HOST, '-p', String(PORT), '-U', 'postgres',
    '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', roleSql], psqlEnv);
  if (r.code !== 0) { bad(`建角色失败:\n${r.err || r.out}`); cleanup(); return; }
  ok(`角色 ${DB_USER} 创建成功（超级用户口令认证通过）`);

  step('4/6 建库（先查后建）');
  // 注意：\gexec 是 psql 元命令，用 -c 传进去不会被执行（报 syntax error）。
  // 所以改成：psql 查 pg_catalog → 不存在才调 createdb.exe
  r = await run('psql.exe', ['-h', HOST, '-p', String(PORT), '-U', 'postgres',
    '-d', 'postgres', '-tAc',
    `SELECT 1 FROM pg_database WHERE datname = '${DB_NAME}';`], psqlEnv);
  if (r.code !== 0) { bad(`查库失败:\n${r.err || r.out}`); cleanup(); return; }
  if (r.out.trim() === '1') {
    ok(`数据库 ${DB_NAME} 已存在（跳过创建）`);
  } else {
    r = await run('createdb.exe', ['-h', HOST, '-p', String(PORT),
      '-U', 'postgres', '-O', DB_USER, '-E', 'UTF8', DB_NAME], psqlEnv);
    if (r.code !== 0) { bad(`建库失败:\n${r.err || r.out}`); cleanup(); return; }
    ok(`数据库 ${DB_NAME} 创建成功（owner=${DB_USER}）`);
  }

  step('5/6 业务账号连接（Gitea 实际使用路径）');
  r = await run('psql.exe', ['-h', HOST, '-p', String(PORT), '-U', DB_USER,
    '-d', DB_NAME, '-tAc', 'SELECT current_user || \'@\' || current_database();'],
    { PGPASSWORD: DB_PASS });
  if (r.code !== 0) { bad(`业务账号连接失败:\n${r.err || r.out}`); cleanup(); return; }
  ok(`连接成功: ${r.out.trim()}`);

  step('6/6 幂等性（重复执行不报错）');
  r = await run('psql.exe', ['-h', HOST, '-p', String(PORT), '-U', 'postgres',
    '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', roleSql], psqlEnv);
  if (r.code !== 0) { bad(`重复建角色失败:\n${r.err || r.out}`); cleanup(); return; }
  r = await run('psql.exe', ['-h', HOST, '-p', String(PORT), '-U', 'postgres',
    '-d', 'postgres', '-tAc',
    `SELECT 1 FROM pg_database WHERE datname = '${DB_NAME}';`], psqlEnv);
  if (r.code !== 0 || r.out.trim() !== '1') {
    bad(`重复查库失败:\n${r.err || r.out}`); cleanup(); return;
  }
  ok('重复执行无报错');

  cleanup();
  console.log(process.exitCode
    ? '\n\x1b[31m验证失败\x1b[0m'
    : '\n\x1b[32m全链路验证通过（initdb → start → 建角色 → 建库 → 业务连接 → 幂等）\x1b[0m');
})();

function cleanup() {
  try { spawn(path.join(PG_BIN, 'pg_ctl.exe'),
    ['-D', DATA, '-m', 'immediate', 'stop'],
    { windowsHide: true, detached: true, stdio: 'ignore' }).unref(); } catch {}
  setTimeout(() => {
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(PWFILE, { force: true }); } catch {}
  }, 1500);
}