// 备份 / 恢复：PG 数据库 dump + 配置文件，打成单个 tar.gz
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs-extra');
const os = require('os');
const store = require('./store');
const secret = require('./secret-store');
const gitea = require('./gitea');
const archiver = require('archiver');

function backupDir() {
  const dir = path.join(os.homedir(), 'AppData', 'Roaming', 'WinGitServer', 'backups');
  fs.ensureDirSync(dir);
  return dir;
}

// 探测 pg_dump.exe 路径
function findPgDump() {
  if (store.get('pgBinPath')) {
    const p = path.join(store.get('pgBinPath'), 'pg_dump.exe');
    if (fs.existsSync(p)) return p;
  }
  const candidates = [
    'C:/Program Files/PostgreSQL/16/bin/pg_dump.exe',
    'C:/Program Files/PostgreSQL/15/bin/pg_dump.exe',
    'C:/Program Files/PostgreSQL/14/bin/pg_dump.exe'
  ];
  // 打包后：resources/postgresql/bin/
  if (!process.defaultApp) {
    candidates.unshift(path.join(process.resourcesPath, 'postgresql', 'bin', 'pg_dump.exe'));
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

/**
 * 创建备份：
 *  - gitea-db.sql   （pg_dump 输出）
 *  - app.ini        （Gitea 配置）
 *  - wingitserver-config.json（WinGitServer 自己的配置）
 *  - MANIFEST.json  （版本、时间、PG 版本等元信息）
 */
async function createBackup() {
  const pgDump = findPgDump();
  if (!pgDump) throw new Error('找不到 pg_dump.exe，请在系统设置里指定 PostgreSQL bin 目录');

  const file = path.join(backupDir(), `gitea-backup-${timestamp()}.tar.gz`);
  const output = fs.createWriteStream(file);
  const archive = archiver('tar', { gzip: true });
  archive.pipe(output);

  // 1) 数据库 dump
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

  await archive.finalize();
  await new Promise(r => output.on('close', r));
  fs.removeSync(sqlFile);

  const stat = fs.statSync(file);

  // 异地副本：复制一份到 NAS 另一个目录（失败不影响主备份成功）
  let nasCopy = null;
  if (store.get('backupCopyEnabled')) {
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

  // 停止 gitea（恢复期间不能有连接）
  gitea.stop();

  // 先把当前数据库存一份 pre-backup（防止新备份也半坏）
  // 即使失败也要继续走恢复（用户已经主动确认要恢复了），仅返回路径供用户手动查找
  let preRecoveryBackup = null;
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
    // 解压（Windows 10 1803+ 自带 bsdtar）
    await run('tar', ['-xzf', backupFile, '-C', tmpDir]);

    // 重建数据库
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
    const iniInBackup = path.join(tmpDir, 'app.ini');
    if (fs.existsSync(iniInBackup)) {
      fs.copySync(iniInBackup, path.join(gitea.getDataDir(), 'app.ini'), { overwrite: true });
    }

    return {
      ok: true,
      msg: '恢复完成，请重启服务',
      preRecoveryBackup   // 返回快照路径，UI 可提示用户
    };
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
    const p = spawn('tar', ['-tzf', backupFile], { windowsHide: true });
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
      const r = spawnSync('tar', ['-xzf', backupFile, '-C', tmp, 'MANIFEST.json'], { windowsHide: true });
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

module.exports = { createBackup, listBackups, restoreBackup, deleteBackup, backupDir, verifyBackup, cleanupBackups };
