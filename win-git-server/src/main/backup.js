// 备份 / 恢复：PG 数据库 dump + 配置文件，打成单个 tar.gz
const { spawn, spawnSync } = require('child_process');
const net = require('net');
const path = require('path');
const fs = require('fs-extra');
const os = require('os');
const store = require('./store');
const secret = require('./secret-store');
const gitea = require('./gitea');
const archiver = require('archiver');

// ---------- 恢复进度事件（与 bootstrap.js 同款模式）----------
// 恢复是长操作（停服务 → 快照 → 解压 → 重建库），主进程桥接后渲染端实时显示每一步
const listeners = [];
function onEvent(cb) { listeners.push(cb); return () => { const i = listeners.indexOf(cb); if (i >= 0) listeners.splice(i, 1); }; }
function emitStep(msg) { for (const cb of listeners.slice()) { try { cb(msg); } catch {} } }

/** TCP 探测：PG 端口能否连通（能连通 = 在跑） */
function probePg(host, port, timeoutMs = 2000) {
  return new Promise(resolve => {
    const sock = new net.Socket();
    let done = false;
    const finish = ok => { if (done) return; done = true; sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

/**
 * 备份 / 恢复都依赖 PG 在跑；服务整体停止时直接执行只会得到一句难懂的
 * psql connection refused。这里先探测，没跑就自动拉起（initDataAndStart 幂等），
 * 拉不起来给出明确的人话指引，而不是让用户对着 psql 报错猜。
 */
async function ensurePgRunning() {
  const host = store.get('pgHost') || '127.0.0.1';
  const port = Number(store.get('pgPort')) || 5432;
  if (await probePg(host, port)) return;
  emitStep('PostgreSQL 未启动，正在自动启动…');
  const pgInstaller = require('./pg-installer');
  const r = await pgInstaller.initDataAndStart();
  if (!r || !r.ok) {
    throw new Error(`PostgreSQL 未能自动启动：${(r && r.error) || '未知原因'}——请到「PostgreSQL」页检查（安装 / 启动）后再重试`);
  }
  if (!(await probePg(host, port))) {
    throw new Error('PostgreSQL 启动后端口仍未就绪，请稍候重试，或到「PostgreSQL」页查看状态');
  }
}

function backupDir() {
  // 可配置（备份页「备份目录」）：空 = 沿用旧默认，老用户升级后行为不变
  const dir = String(store.get('backupDir') || '').trim()
    || path.join(os.homedir(), 'AppData', 'Roaming', 'WinGitServer', 'backups');
  fs.ensureDirSync(dir);
  return dir;
}

// 探测 pg_dump.exe 路径：pgDumpPath（PG 页手动指定）→ pgBinPath 同级 → 内置 → Program Files
function findPgDump() {
  const custom = String(store.get('pgDumpPath') || '').trim();
  if (custom && fs.existsSync(custom)) return custom;
  if (store.get('pgBinPath')) {
    const p = path.join(store.get('pgBinPath'), 'pg_dump.exe');
    if (fs.existsSync(p)) return p;
  }
  const candidates = [
    'C:/Program Files/PostgreSQL/16/bin/pg_dump.exe',
    'C:/Program Files/PostgreSQL/15/bin/pg_dump.exe',
    'C:/Program Files/PostgreSQL/14/bin/pg_dump.exe'
  ];
  // 内置便携版：打包后在 resources/pgsql/bin/（extraResources 映射），开发模式走项目内同名目录
  candidates.unshift(path.join(__dirname, '..', '..', 'resources', 'pgsql', 'bin', 'pg_dump.exe'));
  if (!process.defaultApp) {
    candidates.unshift(path.join(process.resourcesPath, 'pgsql', 'bin', 'pg_dump.exe'));
  }
  return candidates.find(p => fs.existsSync(p)) || null;
}

function findPsql() {
  const dump = findPgDump();
  return dump ? path.join(path.dirname(dump), 'psql.exe') : null;
}

function timestamp() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth()+1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

// 执行命令（带 PG 密码环境变量）
function run(cmd, args, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: { ...process.env, PGPASSWORD: store.get('pgPassword'), ...envExtra },
      windowsHide: true
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => stdout += d);
    child.stderr.on('data', d => stderr += d);
    child.on('exit', code => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`命令失败 [${code}]: ${stderr}`));
    });
  });
}

// tar 命令适配（备份校验 / 恢复解压共用）：
//   - System32 bsdtar（Win10 1803+ 自带）：原生支持盘符路径，但不接受 --force-local
//   - Git Bash 的 GNU tar（常因 PATH 顺序被优先命中）：会把 "C:" 当远程主机名，
//     必须 --force-local 才按本地文件处理，且反斜杠路径不可靠
// 策略：参数统一转正视杠；优先 System32 bsdtar；缺失时回退 PATH 的 tar + --force-local。
function tarCmdArgs(args) {
  const fwd = args.map(a => String(a).replace(/\\/g, '/'));
  const sysTar = 'C:\\Windows\\System32\\tar.exe';
  if (fs.existsSync(sysTar)) return { cmd: sysTar, args: fwd };
  return { cmd: 'tar', args: ['--force-local', ...fwd] };
}

/**
 * 创建备份：
 *  - gitea-db.sql   （pg_dump 输出）
 *  - app.ini        （Gitea 配置）
 *  - wingitserver-config.json（WinGitServer 自己的配置）
 *  - MANIFEST.json  （版本、时间、PG 版本等元信息）
 */
async function createBackup() {
  const pgDump = findPgDump();
  if (!pgDump) throw new Error('找不到 pg_dump.exe，请在「PostgreSQL」页指定 pg_dump 工具路径');

  // PG 必须在跑才能导出；服务整体停止时自动拉起 PG（每步事件已接入渲染端提示）
  await ensurePgRunning();

  const file = path.join(backupDir(), `gitea-backup-${timestamp()}.tar.gz`);
  const output = fs.createWriteStream(file);
  const archive = archiver('tar', { gzip: true });
  archive.pipe(output);

  // 1) 数据库 dump（数据量越大耗时越久，让用户知道没有卡死）
  emitStep('正在导出数据库…');
  const sqlFile = path.join(os.tmpdir(), `gitea-db-${Date.now()}.sql`);
  await run(pgDump, [
    '-h', store.get('pgHost'),
    '-p', String(store.get('pgPort')),
    '-U', store.get('pgUser'),
    '-d', store.get('pgDatabase'),
    '-f', sqlFile
  ]);
  archive.file(sqlFile, { name: 'gitea-db.sql' });

  // 2) app.ini
  const iniPath = path.join(gitea.getDataDir(), 'app.ini');
  if (fs.existsSync(iniPath)) archive.file(iniPath, { name: 'app.ini' });

  // 3) WinGitServer 自己的配置（脱敏：SECRET_FIELDS 全部剔除再存，新增敏感字段自动覆盖）
  const cfg = { ...store.store };
  for (const k of secret.SECRET_FIELDS) delete cfg[k];
  archive.append(JSON.stringify(cfg, null, 2), { name: 'wingitserver-config.json' });

  // 4) MANIFEST
  const manifest = {
    version: '1.0',
    createdAt: new Date().toISOString(),
    giteaPort: store.get('giteaPort'),
    pgDatabase: store.get('pgDatabase'),
    note: '仓库裸库文件在 NAS 上，本备份只含数据库与配置，不含代码文件本身。'
  };
  archive.append(JSON.stringify(manifest, null, 2), { name: 'MANIFEST.json' });

  emitStep('正在打包归档…');
  await archive.finalize();
  await new Promise(r => output.on('close', r));
  fs.removeSync(sqlFile);

  const stat = fs.statSync(file);

  // 异地副本：复制一份到 NAS 另一个目录（失败不影响主备份成功）
  let nasCopy = null;
  if (store.get('backupCopyEnabled')) {
    emitStep('正在复制 NAS 异地副本…');
    try {
      nasCopy = copyToNas(file);
    } catch (e) {
      console.error('[backup] NAS 副本失败（不影响主备份）:', e.message);
    }
  }

  return { file, size: stat.size, createdAt: manifest.createdAt, nasCopy };
}

/**
 * 把备份文件复制到 NAS 目录，并按 backupCopyKeep 清理旧副本
 */
function copyToNas(localFile) {
  const nasDir = store.get('backupCopyPath');
  if (!nasDir) throw new Error('未配置 NAS 副本路径');
  fs.ensureDirSync(nasDir);
  const dest = path.join(nasDir, path.basename(localFile));
  fs.copySync(localFile, dest);

  // 清理 NAS 端旧副本
  const keep = store.get('backupCopyKeep') || 12;
  const files = fs.readdirSync(nasDir)
    .filter(f => f.endsWith('.tar.gz'))
    .map(f => ({ p: path.join(nasDir, f), mtime: fs.statSync(path.join(nasDir, f)).mtime }))
    .sort((a, b) => b.mtime - a.mtime);
  files.slice(keep).forEach(f => { try { fs.removeSync(f.p); } catch {} });

  return dest;
}

/**
 * 列出备份
 */
function listBackups() {
  const dir = backupDir();
  return fs.readdirSync(dir)
    .filter(f => f.endsWith('.tar.gz'))
    .map(f => {
      const p = path.join(dir, f);
      const stat = fs.statSync(p);
      return { name: f, path: p, size: stat.size, mtime: stat.mtime };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

/**
 * 恢复备份：
 *  1. 停止 gitea
 *  2. ⚠️ 先把当前数据库 dump 一份（防止恢复后新备份也半坏 = 数据无回滚点）
 *  3. 解压备份到临时目录
 *  4. drop & create 数据库，再 psql 导入
 *  5. 恢复 app.ini
 *  6. 不恢复 wingitserver-config.json（避免覆盖当前连接信息）
 */
async function restoreBackup(backupFile) {
  const psql = findPsql();
  if (!psql) throw new Error('找不到 psql.exe');
  if (!fs.existsSync(backupFile)) throw new Error('备份文件不存在');

  // PG 必须在跑才能重建数据库；服务整体停止时自动拉起（失败则不动 Gitea，原样返回）
  await ensurePgRunning();

  // 停止 gitea（恢复期间不能有连接）
  emitStep('正在停止 Gitea 服务…');
  gitea.stop();

  // 先把当前数据库存一份 pre-backup（防止新备份也半坏）
  // 即使失败也要继续走恢复（用户已经主动确认要恢复了），仅返回路径供用户手动查找
  let preRecoveryBackup = null;
  emitStep('正在保存恢复前快照（当前数据先存一份）…');
  try {
    const r = await createBackup();
    preRecoveryBackup = r.file;
    console.log(`[restore] 已保存恢复前快照: ${r.file}`);
  } catch (e) {
    console.warn('[restore] 恢复前快照失败（继续恢复，用户需自担风险）:', e.message);
  }

  const tmpDir = path.join(os.tmpdir(), `gitea-restore-${Date.now()}`);
  fs.ensureDirSync(tmpDir);

  try {
    // 解压（Windows 10 1803+ 自带 bsdtar；GNU tar 回退见 tarCmdArgs）
    emitStep('正在解压备份文件…');
    const ta = tarCmdArgs(['-xzf', backupFile, '-C', tmpDir]);
    await run(ta.cmd, ta.args);

    // 重建数据库
    emitStep('正在重建并导入数据库（数据量越大耗时越久）…');
    const pgHost = store.get('pgHost');
    const pgPort = String(store.get('pgPort'));
    const pgUser = store.get('pgUser');
    const dbName = store.get('pgDatabase');

    await run(psql, ['-h', pgHost, '-p', pgPort, '-U', pgUser, '-d', 'postgres',
      '-c', `DROP DATABASE IF EXISTS "${dbName}";`]);
    await run(psql, ['-h', pgHost, '-p', pgPort, '-U', pgUser, '-d', 'postgres',
      '-c', `CREATE DATABASE "${dbName}" OWNER "${pgUser}";`]);
    await run(psql, ['-h', pgHost, '-p', pgPort, '-U', pgUser, '-d', dbName,
      '-f', path.join(tmpDir, 'gitea-db.sql')]);

    // 恢复 app.ini
    emitStep('正在恢复配置文件…');
    const iniInBackup = path.join(tmpDir, 'app.ini');
    if (fs.existsSync(iniInBackup)) {
      fs.copySync(iniInBackup, path.join(gitea.getDataDir(), 'app.ini'), { overwrite: true });
    }

    return {
      ok: true,
      msg: '恢复完成，请重启服务',
      preRecoveryBackup   // 返回快照路径，UI 可提示用户
    };
  } catch (e) {
    // 恢复中途失败（DROP/CREATE/导入/app.ini 任一环节）不抛异常：
    // 数据库可能处于半重建状态，但恢复前快照在 preRecoveryBackup——必须带回给 UI 引导回退
    console.error('[restore] 恢复失败:', e);
    return { ok: false, error: `恢复失败：${e.message}`, preRecoveryBackup };
  } finally {
    fs.removeSync(tmpDir);
  }
}

function deleteBackup(filePath) {
  if (fs.existsSync(filePath)) fs.removeSync(filePath);
  return { ok: true };
}

/**
 * 校验备份完整性：
 *  1. gzip 头 + tar 全列表可枚举（`tar -tzf` 成功 = 文件没截断/损坏）
 *  2. 必须包含 MANIFEST.json 且能解析
 *  3. 必须包含 gitea-db.sql（数据库本体，缺了等于没备份）
 * @returns {{ok:boolean, members:string[], missing:string[], manifest?:object, error?:string}}
 */
async function verifyBackup(backupFile) {
  if (!fs.existsSync(backupFile)) return { ok: false, error: '备份文件不存在' };
  const members = await new Promise(resolve => {
    let out = '';
    const ta = tarCmdArgs(['-tzf', backupFile]);
    const p = spawn(ta.cmd, ta.args, { windowsHide: true });
    p.stdout.on('data', d => out += d);
    p.on('exit', code => resolve(code === 0 ? out : null));
    p.on('error', () => resolve(null));
  });
  if (members === null) {
    return { ok: false, error: '压缩文件无法枚举成员（tar -tzf 失败，文件可能已损坏）' };
  }
  const list = members.split('\n').map(s => s.trim()).filter(Boolean);
  const has = n => list.some(m => m.endsWith(n));
  const missing = ['MANIFEST.json', 'gitea-db.sql'].filter(n => !has(n));
  let manifest = null;
  if (has('MANIFEST.json')) {
    // 只把 MANIFEST 抽出来解析（不全量解压）
    const tmp = path.join(os.tmpdir(), `wgs-verify-${Date.now()}`);
    try {
      fs.ensureDirSync(tmp);
      const ta = tarCmdArgs(['-xzf', backupFile, '-C', tmp, 'MANIFEST.json']);
      const r = spawnSync(ta.cmd, ta.args, { windowsHide: true });
      if (r.status === 0) manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'MANIFEST.json'), 'utf8'));
    } catch { /* manifest 解析失败不致命，只标记 */ }
    finally { fs.removeSync(tmp); }
  }
  return {
    ok: missing.length === 0 && !!manifest,
    members: list.length,
    missing,
    manifest,
    error: missing.length ? `缺少必要成员：${missing.join(', ')}` : (manifest ? undefined : 'MANIFEST.json 无法解析')
  };
}

/**
 * 按「保留份数 + 总大小上限」清理旧备份。
 * 始终从最旧的删起，最新的一份永远保留。
 * @param {{maxTotalBytes?:number, keep?:number}} opts
 * @returns {{ok:boolean, removed:string[], freed:number}}
 */
function cleanupBackups(opts = {}) {
  const items = listBackups(); // mtime 倒序：items[0] 最新
  const keep = Number(opts.keep) > 0 ? Number(opts.keep) : 1;
  const maxBytes = Number(opts.maxTotalBytes) > 0 ? Number(opts.maxTotalBytes) : Infinity;
  const removed = [];
  let total = items.reduce((s, i) => s + i.size, 0);
  // i 从末尾（最旧）往前：份数超 keep 或总大小超限就删；i=0（最新）不动
  for (let i = items.length - 1; i >= 1; i--) {
    const overCount = items.length - removed.length > keep;
    const overSize = total > maxBytes;
    if (!overCount && !overSize) break;
    try {
      fs.removeSync(items[i].path);
      removed.push(items[i].name);
      total -= items[i].size;
    } catch { break; }
  }
  return { ok: true, removed, freed: removed.length ? totalFreed(items, removed) : 0 };
}

function totalFreed(items, removedNames) {
  return items.filter(i => removedNames.includes(i.name)).reduce((s, i) => s + i.size, 0);
}

module.exports = { createBackup, listBackups, restoreBackup, deleteBackup, backupDir, verifyBackup, cleanupBackups, onEvent };
