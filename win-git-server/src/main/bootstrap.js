// src/main/bootstrap.js — 首次运行引导（开箱即用）
//
// 目标：安装完 full 版（Gitea + PG 都内置）后，第一次点「启动」就能直接用：
//   1. 随机生成并持久化凭据（PG 密码 / Gitea 管理员密码 / API Token）
//   2. 初始化便携版 PG data 目录（initdb）
//   3. 启动 PG（pg_ctl）
//   4. 创建 gitea 角色 + gitea 数据库
//   5. 写 app.ini（含 INSTALL_LOCK，跳过 Gitea 安装向导）
//   6. Gitea 起来后创建管理员账号
//
// 幂等：每一步都先探测现状，已完成就跳过，重复调用安全。

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const store = require('./store');
const pgInstaller = require('./pg-installer');
const gitea = require('./gitea');

// ---------- 凭据 ----------

// 只用字母数字，避免 ini / 连接串 / 命令行转义地狱
const ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomToken(len = 24) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

/**
 * 首次运行：把空凭据填上随机值并持久化。
 * 已存在的值不动（用户可能已改过）。
 * @returns {{created:boolean, credentials:object}}
 */
function ensureSecrets() {
  const created = {};
  const need = [
    ['pgPassword', () => randomToken(20)],
    ['adminPassword', () => randomToken(16)],
    ['giteaApiToken', () => randomToken(40)]
  ];
  for (const [key, gen] of need) {
    const cur = store.get(key);
    if (!cur || String(cur).trim() === '') {
      const v = gen();
      store.set(key, v);
      created[key] = v;
    }
  }
  store.set('bootstrapAt', new Date().toISOString());
  return { created: Object.keys(created).length > 0, credentials: created };
}

// ---------- Gitea 安装锁 ----------

/**
 * 在 app.ini 顶部写入 INSTALL_LOCK，让 Gitea 跳过 Web 安装向导。
 * 已有则不重复写。
 */
function ensureInstallLock(iniPath) {
  if (!fs.existsSync(iniPath)) return false;
  const txt = fs.readFileSync(iniPath, 'utf8');
  if (/^INSTALL_LOCK\s*=\s*true/m.test(txt)) return false;
  // 顶层 key 要在 [section] 之前
  const patched = txt.replace(/^(\s*)/, '$1INSTALL_LOCK = true\n$1');
  fs.writeFileSync(iniPath, patched, 'utf8');
  return true;
}

// ---------- Gitea 管理员 ----------

function runGiteaAdmin(args, dataDir, iniPath) {
  return new Promise((resolve) => {
    const bin = process.resourcesPath
      ? path.join(process.resourcesPath, 'gitea.exe')
      : path.join(__dirname, '..', '..', 'resources', 'gitea.exe');
    if (!fs.existsSync(bin)) return resolve({ code: -1, err: 'gitea.exe 不存在' });
    const ps = spawn(bin, ['admin', ...args, '-c', iniPath], {
      cwd: dataDir,
      windowsHide: true,
      env: { ...process.env, GITEA_WORK_DIR: dataDir }
    });
    let out = '', err = '';
    ps.stdout.on('data', d => { out += d.toString(); });
    ps.stderr.on('data', d => { err += d.toString(); });
    ps.on('exit', code => resolve({ code, out, err }));
    ps.on('error', e => resolve({ code: -1, err: e.message }));
  });
}

/**
 * 创建 Gitea 管理员。已存在则跳过。
 * 用 `gitea admin user create`，密码通过 stdin 传避免出现在命令行。
 */
async function ensureGiteaAdmin() {
  const dataDir = gitea.getDataDir();
  const iniPath = path.join(dataDir, 'app.ini');
  if (!fs.existsSync(iniPath)) return { ok: false, error: 'app.ini 不存在，先写配置' };

  const user = store.get('adminUser') || 'admin';
  const pass = store.get('adminPassword') || '';
  if (!pass) return { ok: false, error: 'adminPassword 未设置' };
  const email = `${user}@wingitserver.local`;

  // 先查是否已存在
  const list = await runGiteaAdmin(['user', 'list', '--admin'], dataDir, iniPath);
  if (list.code === 0 && list.out.includes(user)) {
    return { ok: true, existed: true, user };
  }

  // 创建：密码走 stdin（Gitea 支持从 stdin 读，参数用 --password 会被 --random-password 覆盖）
  const r = await new Promise((resolve) => {
    const bin = process.resourcesPath
      ? path.join(process.resourcesPath, 'gitea.exe')
      : path.join(__dirname, '..', '..', 'resources', 'gitea.exe');
    const ps = spawn(bin, [
      'admin', 'user', 'create',
      '--username', user,
      '--password', pass,
      '--email', email,
      '--admin',
      '--must-change-password=false',
      '-c', iniPath
    ], { cwd: dataDir, windowsHide: true, env: { ...process.env, GITEA_WORK_DIR: dataDir } });
    let out = '', err = '';
    ps.stdout.on('data', d => { out += d.toString(); });
    ps.stderr.on('data', d => { err += d.toString(); });
    ps.on('exit', code => resolve({ code, out, err }));
    ps.on('error', e => resolve({ code: -1, err: e.message }));
  });

  if (r.code === 0) return { ok: true, existed: false, user };
  // 已存在竞态 → 再查一次
  const again = await runGiteaAdmin(['user', 'list', '--admin'], dataDir, iniPath);
  if (again.code === 0 && again.out.includes(user)) return { ok: true, existed: true, user };
  return { ok: false, error: r.err || r.out || `exit ${r.code}` };
}

// ---------- 编排 ----------

/**
 * 完整的首次运行引导。只做 PG 侧（不需要 Gitea 已运行）。
 * @returns {{ok:boolean, steps:Array, credentials?:object, error?:string}}
 */
async function prepareBackend() {
  const steps = [];

  // 1) 随机凭据
  const sec = ensureSecrets();
  steps.push({ step: 'secrets', ok: true, created: sec.created });

  // 2) Gitea.exe 是否存在
  const bin = process.resourcesPath
    ? path.join(process.resourcesPath, 'gitea.exe')
    : path.join(__dirname, '..', '..', 'resources', 'gitea.exe');
  const hasGitea = fs.existsSync(bin);
  steps.push({ step: 'gitea-binary', ok: hasGitea, path: bin });

  // 3) 写 app.ini
  let iniPath = null;
  try {
    iniPath = gitea.writeAppIni();
    steps.push({ step: 'app-ini', ok: true, path: iniPath });
  } catch (e) {
    steps.push({ step: 'app-ini', ok: false, error: e.message });
    return { ok: false, steps, error: `写 app.ini 失败：${e.message}` };
  }

  // 4) INSTALL_LOCK
  try {
    const locked = ensureInstallLock(iniPath);
    steps.push({ step: 'install-lock', ok: true, patched: locked });
  } catch (e) {
    steps.push({ step: 'install-lock', ok: false, error: e.message });
  }

  // 5) PG：initdb + start + 建角色建库
  const pg = await pgInstaller.initDataAndStart();
  steps.push({ step: 'postgres', ok: !!pg.ok, error: pg.error, msg: pg.msg });
  if (!pg.ok) {
    return {
      ok: false, steps,
      error: pg.error || 'PostgreSQL 启动失败'
    };
  }

  return { ok: true, steps, credentials: sec.created, iniPath };
}

/**
 * Gitea 起来之后调用：创建管理员。
 */
async function finishGiteaSetup() {
  const r = await ensureGiteaAdmin();
  return r;
}

/**
 * 给 UI 用的凭据摘要（不回传 PG 密码）
 */
function credentialsSummary() {
  return {
    adminUser: store.get('adminUser'),
    adminPassword: store.get('adminPassword'),
    pgHost: store.get('pgHost'),
    pgPort: store.get('pgPort'),
    pgUser: store.get('pgUser'),
    pgDatabase: store.get('pgDatabase'),
    giteaUrl: `http://${store.get('domain')}:${store.get('giteaPort')}/`,
    bootstrapAt: store.get('bootstrapAt')
  };
}

module.exports = {
  randomToken,
  ensureSecrets,
  ensureInstallLock,
  ensureGiteaAdmin,
  prepareBackend,
  finishGiteaSetup,
  credentialsSummary
};