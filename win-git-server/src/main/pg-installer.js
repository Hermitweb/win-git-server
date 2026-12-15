// src/main/pg-installer.js — PostgreSQL 便携版下载 / 升级 / 多路径探测
//
// 用途：可选 — 如果不想用系统 PG，可以下载便携版到 resources/postgresql/
// PostgreSQL Windows ZIP 约 180 MB，国内镜像较少，主要用 dl.postgresql.org 或 npmmirror
// 设计类似 gitea-installer，但支持 ZIP 解压流程

// 用 fs-extra：下面要用 ensureDirSync / copySync 等 fs-extra 专有 API
// （曾经写成 require('fs')，结果 initDataAndStart 第一行就 TypeError，
//   PG 自动初始化整条链路从来没跑通过）
const fs = require('fs-extra');
const { spawn } = require('child_process');
const path = require('path');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const storageInfo = require('./storage-info');
const { URL } = require('url');

const DEFAULT_VERSION = '16.4';     // PostgreSQL 16 长期支持版（生产最广）
const KNOWN_VERSIONS = ['17.2', '16.4', '15.8'];  // 从新到旧
const MIN_ZIP_SIZE = 100 * 1024 * 1024;   // PG zip 约 180-200MB
const MIN_PG_DIR_SIZE = 100 * 1024 * 1024;   // 解压后 pgsql/ 约 250-350MB

const MIRRORS = [
  { name: 'npmmirror-postgres', label: '淘宝 npmmirror (国内)',
    url: (v) => `https://registry.npmmirror.com/-/binary/postgresql/v${v}/postgresql-${v}-1-windows-x64-binaries.zip` },
  { name: 'tuna-postgres', label: '清华 TUNA',
    url: (v) => `https://mirrors.tuna.tsinghua.edu.cn/postgresql/v${v}/postgresql-${v}-1-windows-x64-binaries.zip` },
  { name: 'ustc-postgres', label: '中科大 USTC',
    url: (v) => `https://mirrors.ustc.edu.cn/postgresql/v${v}/postgresql-${v}-1-windows-x64-binaries.zip` },
  { name: 'enterprisedb', label: 'EnterpriseDB (官方)',
    url: (v) => `https://get.enterprisedb.com/postgresql/postgresql-${v}-1-windows-x64-binaries.zip` },
  { name: 'postgresql-official', label: 'postgresql.org (官方)',
    url: (v) => `https://get.postgresql.org/postgresql/v${v}/postgresql-${v}-1-windows-x64-binaries.zip` }
];

let listeners = [];
function emit(event, payload) {
  for (const cb of listeners) {
    try { cb({ event, payload }); } catch (e) { console.error('[pg-installer] listener error:', e); }
  }
}
function onEvent(cb) { listeners.push(cb); return () => { listeners = listeners.filter(x => x !== cb); }; }

function getPgDir() {
  // 默认目录名 pgsql（PG 官方 zip 解压后的根目录名）
  // dev 模式 Electron 也设 resourcesPath（指向 node_modules），与 gitea-installer.js 同判据
  if (process.defaultApp || !process.resourcesPath) {
    return path.join(__dirname, '..', '..', 'resources', 'pgsql');
  }
  return path.join(process.resourcesPath, 'pgsql');
}
function getPgExePath() {
  return path.join(getPgDir(), 'bin', 'postgres.exe');
}
function getPartialPath() { return path.join(getPgDir(), 'pg.zip.partial'); }
function getZipPath() { return path.join(getPgDir(), 'pg.zip'); }
function getBackupDir() { return getPgDir() + '.bak'; }

function isInstalled() {
  try {
    const p = getPgExePath();
    if (!fs.existsSync(p)) return false;
    const stat = fs.statSync(p);
    return stat.size > 1024 * 1024;   // 至少 1MB
  } catch { return false; }
}

function getInstalledVersion() {
  const store = require('./store');
  const stored = store.get('pgInstalledVersion');
  if (stored) return stored;
  return isInstalled() ? DEFAULT_VERSION : null;
}

/**
 * 检测已安装文件的真实版本号（postgres --version）。
 * 便携版是整包解压的，版本由「当时下载的镜像」决定，猜 DEFAULT_VERSION
 * 不一定是真话 —— 首次需要时探测一次并写回 store，之后直接读 store。
 */
async function detectInstalledVersion() {
  if (!isInstalled()) return null;
  return new Promise(resolve => {
    let out = '';
    const p = spawn(getPgExePath(), ['--version'], { windowsHide: true, timeout: 5000 });
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    p.on('error', () => resolve(null));
    p.on('exit', () => {
      const m = out.match(/(\d+)\.(\d+)/);
      const version = m ? `${m[1]}.${m[2]}` : null;
      if (version) {
        try {
          const store = require('./store');
          store.set('pgInstalledVersion', version);
        } catch {}
      }
      resolve(version);
    });
  });
}

// pgDir 占用：pgsql/ 几千个文件，同步全量递归会把主进程事件循环卡住数秒
// （PG 页一进就调 getStatus → 界面假死）。改为「60s 缓存 + 异步限量刷新」：
// getStatus 保持同步签名，立即返回上次已知值，过期后台触发一次限量统计。
let pgDirSizeCache = { at: 0, size: 0, refreshing: false };
function refreshPgDirSize() {
  if (pgDirSizeCache.refreshing) return;
  pgDirSizeCache.refreshing = true;
  storageInfo.dirSize(getPgDir(), { maxFiles: 20000, timeoutMs: 8000 })
    .then(r => { pgDirSizeCache = { at: Date.now(), size: r.bytes || 0, refreshing: false }; })
    .catch(() => { pgDirSizeCache.refreshing = false; });
}

function getStatus() {
  let dirSize = 0;
  try {
    if (isInstalled()) {
      if (Date.now() - pgDirSizeCache.at > 60000) refreshPgDirSize();
      dirSize = pgDirSizeCache.size;
    }
  } catch (e) { /* 忽略 */ }
  return {
    installed: isInstalled(),
    pgDir: getPgDir(),
    pgExePath: getPgExePath(),
    installedSize: isInstalled() ? fs.statSync(getPgExePath()).size : 0,
    pgDirSize: dirSize,
    installedVersion: getInstalledVersion(),
    defaultVersion: DEFAULT_VERSION,
    knownVersions: KNOWN_VERSIONS,
    zipSize: fs.existsSync(getZipPath()) ? fs.statSync(getZipPath()).size : 0,
    partialSize: fs.existsSync(getPartialPath()) ? fs.statSync(getPartialPath()).size : 0,
    mirrors: MIRRORS.map(m => ({ name: m.name, label: m.label }))
  };
}

async function download({ version = DEFAULT_VERSION, force = false, onProgress = null, mirrorIndex = 0 } = {}) {
  fs.mkdirSync(getPgDir(), { recursive: true });
  const partialPath = getPartialPath();
  const zipPath = getZipPath();

  if (isInstalled() && !force && mirrorIndex === 0) {
    return { ok: true, path: getPgExePath(), skipped: true };
  }

  if (fs.existsSync(partialPath)) {
    try { fs.unlinkSync(partialPath); } catch {}
  }

  for (let i = mirrorIndex; i < MIRRORS.length; i++) {
    const m = MIRRORS[i];
    const url = m.url(version);
    emit('mirror-trying', { name: m.name, label: m.label, index: i, total: MIRRORS.length, version });
    try {
      const internalProgress = (p) => { if (onProgress) onProgress(p); emit('progress', { ...p, mirror: m.name, version }); };
      const result = await downloadOne(url, m, partialPath, internalProgress);
      if (result.ok) {
        const stat = fs.statSync(partialPath);
        if (stat.size < MIN_ZIP_SIZE) {
          emit('warn', { mirror: m.name, msg: `文件太小 (${(stat.size/1024/1024).toFixed(1)} MB)，疑似错误` });
          try { fs.unlinkSync(partialPath); } catch {}
          continue;
        }
        fs.renameSync(partialPath, zipPath);
        emit('zip-done', { mirror: m.name, path: zipPath, size: stat.size, version });
        // 解压（如果装了 adm-zip 或 unzip）
        const unzipResult = await extractZip(zipPath);
        if (!unzipResult.ok) {
          return { ok: false, error: `下载完成但解压失败：${unzipResult.error}` };
        }
        const store = require('./store');
        store.set('pgInstalledVersion', version);
        emit('done', { mirror: m.name, version, path: getPgExePath() });
        return { ok: true, path: getPgExePath(), mirror: m.name, version };
      }
    } catch (e) {
      emit('mirror-failed', { name: m.name, label: m.label, error: e.message });
    }
  }
  return { ok: false, error: '所有镜像源都失败' };
}

// 用 Node 内置 unzip via PowerShell 调用 Expand-Archive（Windows 平台）
async function extractZip(zipPath) {
  return new Promise((resolve) => {
    const { spawn } = require('child_process');
    const extractRoot = path.join(require('os').tmpdir(), 'wgs-pg-extract-' + Date.now());
    const ps = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive',
      '-Command', `Expand-Archive -Path '${zipPath}' -DestinationPath '${extractRoot}' -Force`
    ], { timeout: 60000 });
    let err = '';
    ps.stderr.on('data', d => { err += d.toString(); });
    ps.on('exit', (code) => {
      if (code !== 0) return resolve({ ok: false, error: err || `exit ${code}` });
      // 找到解压出的 pgsql 目录
      const found = findDir(extractRoot, 'pgsql');
      if (!found) return resolve({ ok: false, error: '解压后找不到 pgsql 目录' });
      // 移动到目标位置（原子替换）：先把旧目录改名留活口，再把新目录搬进去；
      // 中途失败就把旧目录搬回去——直接 rmSync 旧目录再 rename 的话，
      // 那一步失败就等于把用户唯一的 PG 删了（须重下 180MB）
      const pgDir = getPgDir();
      fs.ensureDirSync(path.dirname(pgDir));
      const trash = `${pgDir}.old-${Date.now()}`;
      const hadOld = fs.existsSync(pgDir);
      try {
        if (hadOld) fs.renameSync(pgDir, trash);
        fs.renameSync(found, pgDir);
      } catch (e) {
        if (hadOld && !fs.existsSync(pgDir) && fs.existsSync(trash)) {
          try { fs.renameSync(trash, pgDir); } catch {}
        }
        return resolve({ ok: false, error: e.message });
      }
      if (hadOld) { try { fs.rmSync(trash, { recursive: true, force: true }); } catch {} }
      // 清理临时
      try { fs.rmSync(extractRoot, { recursive: true, force: true }); } catch {}
      try { fs.unlinkSync(zipPath); } catch {}
      resolve({ ok: true });
    });
    ps.on('error', (e) => resolve({ ok: false, error: e.message }));
  });
}

function findDir(start, name) {
  if (!fs.existsSync(start)) return null;
  const items = fs.readdirSync(start);
  for (const it of items) {
    const p = path.join(start, it);
    if (fs.statSync(p).isDirectory()) {
      if (it === name) return p;
      const found = findDir(p, name);
      if (found) return found;
    }
  }
  return null;
}

function downloadOne(url, mirror, destPath, onProgress) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.get(u, {
      timeout: 30000,           // PG zip 更大，超时放宽到 30s
      headers: { 'User-Agent': 'WinGitServer-Installer/1.2' }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(downloadOne(new URL(res.headers.location, url).toString(), mirror, destPath, onProgress));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const total = parseInt(res.headers['content-length'] || '0', 10);
      const file = fs.createWriteStream(destPath);
      let downloaded = 0;
      let lastReport = 0;
      res.on('data', (chunk) => {
        downloaded += chunk.length;
        const now = Date.now();
        if (onProgress && (now - lastReport > 100 || downloaded === total)) {
          lastReport = now;
          onProgress({ downloaded, total, percent: total > 0 ? Math.floor(downloaded * 100 / total) : 0, mirror: mirror.name });
        }
      });
      res.pipe(file);
      file.on('finish', () => file.close(() => resolve({ ok: true })));
      file.on('error', (e) => { try { fs.unlinkSync(destPath); } catch {} reject(e); });
    });
    req.on('timeout', () => { req.destroy(new Error('连接超时（30s）')); });
    req.on('error', reject);
  });
}

async function useLocalZip(srcPath) {
  if (!fs.existsSync(srcPath)) return { ok: false, error: '文件不存在' };
  const stat = fs.statSync(srcPath);
  if (stat.size < MIN_ZIP_SIZE) return { ok: false, error: `文件过小 (${(stat.size/1024/1024).toFixed(1)} MB)` };
  fs.mkdirSync(getPgDir(), { recursive: true });
  fs.copyFileSync(srcPath, getZipPath());
  const r = await extractZip(getZipPath());
  if (!r.ok) return r;
  return { ok: true, path: getPgExePath() };
}

// ============== PG 自启动 + 初始化数据目录 ==============
// 自动 initdb + 启动 + 创建 gitea 用户 + 创建 gitea 数据库
// 让"装完即用"：用户点启动 Gitea 时如果 PG 没起来，调用 ensureRunning() 自动拉起
function getDataDir() {
  const store = require('./store');
  // 显式配置（系统设置 → 数据目录，变更走 dataDir:change 迁移，要求 PG 已停止）
  const custom = String(store.get('pgDataDir') || '').trim();
  if (custom) return custom;
  // 其次用 store.pgBinPath 同级 data；默认放 %APPDATA%\WinGitServer\pgdata
  const binOverride = store.get('pgBinPath');
  if (binOverride) return path.join(path.dirname(binOverride), 'data');
  const appData = process.env.APPDATA || process.env.USERPROFILE || os.tmpdir();
  return path.join(appData, 'WinGitServer', 'pgdata');
}
// 清理残留的 postmaster.pid：PG 被强杀/崩溃后 pid 文件会留下，pg_ctl start
// 看到它会报 "another server might be running" 并拒绝启动。第一行是 pid，
// 若该进程已不存在即为 stale，删除它让 pg_ctl 能正常拉起。端口未开时才调用。
function clearStalePidFile(dataDir) {
  const pidFile = path.join(dataDir, 'postmaster.pid');
  if (!fs.existsSync(pidFile)) return false;
  let pid = 0;
  try {
    const first = fs.readFileSync(pidFile, 'utf8').split(/\r?\n/)[0].trim();
    pid = parseInt(first, 10);
  } catch { /* 读不到就当 stale，交给下方删除 */ }
  let alive = false;
  if (pid > 0) {
    try { process.kill(pid, 0); alive = true; } catch { alive = false; }
  }
  if (alive) return false; // 真在跑：不动，避免误删正在服务的 pid 文件
  try { fs.unlinkSync(pidFile); return true; } catch { return false; }
}

function getBinDir() { return path.join(getPgDir(), 'bin'); }
function getInitDb() { return path.join(getBinDir(), 'initdb.exe'); }
function getPgCtl() { return path.join(getBinDir(), 'pg_ctl.exe'); }
function getPsql() { return path.join(getBinDir(), 'psql.exe'); }
function getCreateUser() { return path.join(getBinDir(), 'createuser.exe'); }
function getCreatedb() { return path.join(getBinDir(), 'createdb.exe'); }

/**
 * 生成随机口令（base64url 字符集）。
 *
 * 手写替换而不是用 Buffer.toString('base64url')：
 *  - 老版本 @types/node 的 BufferEncoding 里没有 'base64url'，静态审计会报错
 *  - base64 的 + / = 在 ini / SQL / 环境变量里都得转义，手动替换更可控
 */
function randomSecret(len = 18) {
  return crypto.randomBytes(len).toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function dataDirExists() {
  const d = getDataDir();
  return fs.existsSync(path.join(d, 'PG_VERSION'));
}

function quoteLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * 让 PG 里的角色 / 数据库与 store 对齐（幂等）。
 * 首次初始化与「PG 已在运行」的快速路径共用：后者也必须同步，
 * 否则设置页改了连接参数，PG 侧毫不知情，Gitea 起来就是连不上。
 */
async function syncRoleAndDb(host, port, dbUser, dbPass, dbName, superPass) {
  const psqlEnv = { env: { ...process.env, PGPASSWORD: superPass } };
  // 标识符不能带引号注入：只允许字母数字下划线
  const identOk = /^[A-Za-z_][A-Za-z0-9_]*$/;
  if (!identOk.test(dbUser) || !identOk.test(dbName)) {
    return { ok: false, error: `pgUser / pgDatabase 只能含字母数字下划线（当前 ${dbUser} / ${dbName}）` };
  }

  const roleSql =
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = ${quoteLiteral(dbUser)}) THEN
         CREATE ROLE "${dbUser}" LOGIN PASSWORD ${quoteLiteral(dbPass)};
       ELSE
         ALTER ROLE "${dbUser}" WITH LOGIN PASSWORD ${quoteLiteral(dbPass)};
       END IF;
     END $$;`;
  const r1 = await runExe(getPsql(),
    ['-h', host, '-p', String(port), '-U', 'postgres', '-d', 'postgres',
      '--no-password', '-v', 'ON_ERROR_STOP=1', '-c', roleSql],
    psqlEnv);
  if (r1.code !== 0) {
    return { ok: false, error: `创建角色 ${dbUser} 失败: ${(r1.err || r1.out).trim()}` };
  }

  // CREATE DATABASE 不能在事务/DO 块里跑，\gexec 又是 psql 元命令（-c 传进去不执行），
  // 所以：先查 pg_catalog，不存在才调 createdb.exe
  const r2 = await runExe(getPsql(),
    ['-h', host, '-p', String(port), '-U', 'postgres', '-d', 'postgres', '--no-password', '-tAc',
      `SELECT 1 FROM pg_database WHERE datname = ${quoteLiteral(dbName)};`],
    psqlEnv);
  if (r2.code !== 0) {
    return { ok: false, error: `查询数据库 ${dbName} 失败: ${(r2.err || r2.out).trim()}` };
  }
  if (r2.out.trim() !== '1') {
    const r3 = await runExe(getCreatedb(),
      ['-h', host, '-p', String(port), '-U', 'postgres', '--no-password', '-O', dbUser, '-E', 'UTF8', dbName],
      psqlEnv);
    if (r3.code !== 0) {
      return { ok: false, error: `创建数据库 ${dbName} 失败: ${(r3.err || r3.out).trim()}` };
    }
  }
  return { ok: true };
}

/**
 * 跑一个 PG 自带的命令行工具。
 *
 * opts 是 **spawn 的选项对象**（例如 { env: {...} }），不是裸的环境变量表。
 * 以前这里把 psqlEnv 这种裸 env 表直接传进来，spawn 展开到顶层，
 * PGPASSWORD 根本没进子进程环境 → psql 卡在密码提示上 → 整个应用永久挂起。
 *
 * 另外：
 *  - 必带超时，任何子进程都不允许把界面挂死
 *  - 传 --no-password 的工具即使没拿到密码也会立刻报错退出，而不是等输入
 */
function runExe(exe, args, opts = {}, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    const ps = spawn(exe, args, { windowsHide: true, ...opts });
    let out = '', err = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { ps.kill(); } catch {}
      finish({ code: -2, out, err: (err + `\n[超时 ${timeoutMs}ms，进程已终止]`).trim() });
    }, timeoutMs);
    ps.stdout.on('data', d => { out += d.toString(); });
    ps.stderr.on('data', d => { err += d.toString(); });
    ps.on('exit', code => finish({ code, out, err }));
    ps.on('error', e => finish({ code: -1, out, err: e.message }));
  });
}

async function isPortOpen(host, port, timeoutMs = 800) {
  const net = require('net');
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (ok) => { if (!done) { done = true; try { socket.destroy(); } catch {} resolve(ok); } };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

/**
 * 完整自启动流程：
 *   1) 若 data 目录不存在 → initdb（设置 postgres 超级用户密码为 store.pgPassword）
 *   2) pg_ctl start（后台）
 *   3) 等端口可连接
 *   4) 若 gitea 用户不存在 → createuser
 *   5) 若 gitea 数据库不存在 → createdb -O gitea
 * 完成后 store.pgInitialized = true，下次启动直接走快路径
 */
async function initDataAndStart() {
  if (!isInstalled()) {
    return { ok: false, error: '便携版 PG 未安装（resources/pgsql/bin/postgres.exe 缺失），请先在 PG 安装面板一键下载' };
  }
  const store = require('./store');
  const host = store.get('pgHost') || '127.0.0.1';
  const port = store.get('pgPort') || 5432;
  const dbUser = store.get('pgUser') || 'gitea';
  const dbPass = store.get('pgPassword') || '';
  const dbName = store.get('pgDatabase') || 'gitea';
  if (!dbPass) {
    return { ok: false, error: 'pgPassword 为空，请先执行 bootstrap 生成凭据' };
  }

  // 超级用户口令：跟 gitea 业务账号不同，避免撞库
  // 首次随机生成后持久化，之后每次启动复用（否则重启后 psql 认证会失败）
  let superPass = store.get('pgSuperPassword');
  if (!superPass) {
    superPass = randomSecret(18);
    store.set('pgSuperPassword', superPass);
  }

  // 快速路径：data 已存在 + 端口已开。
  // 但角色 / 库 / 口令仍要对着 store 同步一次：设置页改过 pgUser / pgDatabase /
  // pgPassword 之后，旧库不会自动跟着改，不同步的话 Gitea 下次启动直接
  // role "xxx" does not exist / password authentication failed。
  if (dataDirExists() && await isPortOpen(host, port, 600)) {
    if (!superPass) {
      return { ok: true, msg: 'PG 已在运行（未配置超级用户口令，跳过角色同步）', port, host };
    }
    const sync = await syncRoleAndDb(host, port, dbUser, dbPass, dbName, superPass);
    if (!sync.ok) return { ok: false, error: sync.error, port, host };
    return { ok: true, msg: 'PG 已在运行', port, host, synced: true };
  }

  // 1) 首次：initdb
  //    实测：--auth=md5 时必须同时给超级用户口令，否则
  //    "must specify a password for the superuser to enable password authentication"
  //    官方做法是 --pwfile（避免口令进命令行 / 进日志）
  if (!dataDirExists()) {
    const dataDir = getDataDir();
    fs.ensureDirSync(dataDir);
    emit('warn', { msg: '正在初始化 PG 数据目录（首次约 10-20s）...' });

    const pwFile = path.join(os.tmpdir(), `wgs-pg-init-${Date.now()}.pw`);
    fs.writeFileSync(pwFile, superPass, { encoding: 'utf8', mode: 0o600 });
    let r;
    try {
      // --locale=C：Windows 中文 locale 下不指定会报
      // "could not find suitable text search configuration for locale"
      // --pwfile 必须指向 PGDATA 之外的路径，否则 initdb 认为目录非空
      r = await runExe(getInitDb(),
        ['-D', dataDir, '-U', 'postgres',
          '--auth-local=trust', '--auth-host=md5',
          '--pwfile', pwFile,
          '--encoding=UTF8', '--locale=C'],
        { env: { ...process.env, PGDATA: dataDir } });
    } finally {
      try { fs.unlinkSync(pwFile); } catch {}
    }
    if (r.code !== 0) {
      // initdb 失败留下的残目录含 PG_VERSION，会被 dataDirExists() 当成「已初始化」，
      // 于是下次跳过 initdb 直接 pg_ctl start，永远起不来。失败即清掉，让用户能重试。
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
      return { ok: false, error: `initdb 失败 (exit ${r.code}): ${(r.err || r.out || '').trim()}` };
    }
  }


  // 2) 启动 PG
  if (!await isPortOpen(host, port, 500)) {
    emit('warn', { msg: '正在启动 PG 服务...' });
    const logFile = path.join(getDataDir(), 'pglog.log');
    // 启动 PG；若 pg_ctl 因残留 stale postmaster.pid 报「another server might be running」
    // 而失败，清理 stale pid 后重试一次（端口未开时才清，避免误删正在服务的 pid 文件）。
    const pgCtlArgs = ['-D', getDataDir(), '-l', logFile, '-o', `"-p ${port}"`, '-w', 'start'];
    const pgCtlOpts = { env: { ...process.env, PGDATA: getDataDir() } };
    let r = await runExe(getPgCtl(), pgCtlArgs, pgCtlOpts);
    if (r.code !== 0 && clearStalePidFile(getDataDir()) && !await isPortOpen(host, port, 500)) {
      r = await runExe(getPgCtl(), pgCtlArgs, pgCtlOpts);
    }
    if (r.code !== 0) {
      let logTail = '';
      try { logTail = fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(-5).join('\n'); } catch {}
      return { ok: false, error: `pg_ctl start 失败 (exit ${r.code}): ${(r.err || r.out || logTail).trim()}` };
    }
    for (let i = 0; i < 40; i++) {
      if (await isPortOpen(host, port, 600)) break;
      await new Promise(r => setTimeout(r, 500));
    }
    if (!await isPortOpen(host, port, 600)) {
      let logTail = '';
      try { logTail = fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(-5).join('\n'); } catch {}
      return { ok: false, error: `PG 启动后端口 ${host}:${port} 未就绪\n${logTail}` };
    }
  }

  // 3) 以超级用户建角色 + 建库
  //    host 连接走 pg_hba 的 md5，所以用 initdb 时设的 superPass 认证
  //    注意：必须包在 { env: ... } 里。直接传裸 env 表的话 PGPASSWORD 进不了子进程，
  //    psql 会卡在密码提示上等输入（--no-password 让它缺口令时立刻报错退出）
  emit('warn', { msg: '创建 gitea 角色和数据库...' });
  const sync = await syncRoleAndDb(host, port, dbUser, dbPass, dbName, superPass);
  if (!sync.ok) return { ok: false, error: sync.error, port, host };

  store.set('pgInitialized', true);
  emit('done', { mirror: 'local', version: DEFAULT_VERSION, path: getPgExePath() });
  return { ok: true, msg: 'PG 已自启并初始化', port, host, user: dbUser, db: dbName };
}

/**
 * 升级到指定版本（跨大版本安全流程，全程自动）：
 *   ① 当前数据自动备份（pg_dump tar.gz，进备份目录）——失败即中止，不改动任何文件
 *   ② 停 PG → ③ 旧数据目录改名保留 pgdata.bak-*（同盘 rename，瞬间完成）
 *   → ④ 下载并替换二进制（force 绕过「已安装即跳过」；extractZip 自带旧目录清理）
 *   → ⑤ initdb 全新数据目录并启动（自动建 gitea 库与业务账号）
 *   完成后用户到「备份恢复」页恢复最新 dump（跨大版本必须恢复，否则是空库）。
 */
async function upgradeTo(version, onProgress = null) {
  if (!KNOWN_VERSIONS.includes(version)) return { ok: false, error: '不支持的版本：' + version };
  const backup = require('./backup');   // 惰性引入：backup.js 反向依赖本模块，避免循环 require
  // ① 升级前强制自动备份（未运行会自动拉起 PG）
  let dump;
  try { dump = await backup.createBackup(); }
  catch (e) { return { ok: false, error: '升级前自动备份失败（已中止，未改动任何文件）：' + (e.message || e) }; }
  // ② 停 PG
  try { await stopPgServer(); } catch {}
  // ③ 旧数据目录改名保留
  const dataDir = getDataDir();
  const dataBak = dataDir + '.bak-' + version;
  let dataMoved = false;
  try {
    if (fs.existsSync(dataDir)) { fs.renameSync(dataDir, dataBak); dataMoved = true; }
  } catch (e) {
    return { ok: false, error: '旧数据目录改名失败（可能被占用，请确认 PG 已停止）：' + (e.message || e) };
  }
  // ④ 下载 + 替换二进制
  const dl = await download({ version, force: true, onProgress });
  if (!dl.ok) {
    if (dataMoved && fs.existsSync(dataBak)) { try { fs.renameSync(dataBak, dataDir); } catch {} } // 回滚
    return { ok: false, error: '新版本下载/解压失败（已回滚）：' + (dl.error || '未知错误') };
  }
  // ⑤ 全新数据目录初始化 + 启动 + 建 gitea 库
  const init = await initDataAndStart();
  if (!init.ok) {
    // 新空库此时可能已 initdb 并在跑：旧数据还留在 dataBak。若不把旧目录搬回来，
    // Gitea 会连到这个空库「正常启动」，用户看到服务正常但数据全没了。
    let rolledBack = false;
    try { await stopPgServer(); } catch {}
    if (dataMoved && fs.existsSync(dataBak)) {
      const newTrash = `${dataDir}.failed-${Date.now()}`;
      try {
        // 新目录先挪开（别直接删：万一下一步失败还能还原），再把旧目录搬回来
        if (fs.existsSync(dataDir)) fs.renameSync(dataDir, newTrash);
        fs.renameSync(dataBak, dataDir);
        rolledBack = true;
        try { fs.rmSync(newTrash, { recursive: true, force: true }); } catch {}
      } catch (e) {
        console.error('[pg-upgrade] 回滚旧数据目录失败：', e.message);
        if (!fs.existsSync(dataDir) && fs.existsSync(newTrash)) {
          try { fs.renameSync(newTrash, dataDir); } catch {}
        }
      }
    }
    return {
      ok: false,
      error: `新版本初始化启动失败${rolledBack ? '（已回滚旧数据目录，但二进制已是新版本——请尽快到「备份恢复」页恢复升级前 dump）' : ''}：${(init.error || '未知错误')}`,
      dumpFile: dump.file,
      dataBak: rolledBack ? null : dataBak,
      rolledBack
    };
  }
  emit('done', { version });
  return {
    ok: true,
    version,
    dumpFile: dump.file,
    dataBak,
    hint: `已升级到 ${version}。旧数据保留在 ${dataBak}；升级前备份：${dump.file} —— 请到「备份恢复」页恢复数据（选最新一份）`
  };
}

function stopPgServer() {
  return new Promise((resolve) => {
    if (!dataDirExists()) return resolve({ ok: true, msg: 'PG data 不存在，跳过' });
    // pg_ctl 在 PG 处于恢复 / 损坏状态时可能一直不退出，没有超时就会把
    // 升级 / 停服流程永久挂住（UI 也没有终态）
    let ps;
    try {
      ps = spawn(getPgCtl(), ['-D', getDataDir(), '-m', 'fast', 'stop'], { windowsHide: true, timeout: 30000 });
    } catch (e) {
      return resolve({ ok: false, error: e.message });
    }
    let settled = false;
    const finish = (r) => { if (settled) return; settled = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => {
      try { ps.kill(); } catch {}
      finish({ ok: false, error: 'pg_ctl stop 超时（30s），已终止' });
    }, 30000);
    ps.on('exit', code => finish({ ok: code === 0, code }));
    ps.on('error', e => finish({ ok: false, error: e.message }));
  });
}

module.exports = {
  DEFAULT_VERSION,
  KNOWN_VERSIONS,
  MIRRORS,
  isInstalled,
  download,
  upgradeTo,
  useLocalZip,
  getStatus,
  getPgDir,
  getDataDir,
  getPgExePath,
  getInstalledVersion,
  initDataAndStart,
  stopPgServer,
  detectInstalledVersion,
  isPortOpen,
  onEvent
};

