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
  // resourcesPath 只在打包后的 Electron 里存在；裸 Node（测试 / 脚本）下是 undefined，
  // 不判就 path.join(undefined, ...) 抛 TypeError，把「找不到工具」变成莫名崩溃
  if (!process.defaultApp && process.resourcesPath) {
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

// 同一秒触发两次（手动备份 vs 恢复前快照、两个入口并发）不能静默覆盖既有备份：
// 文件名撞了就往后加 -1/-2，保留每一份。
function uniqueBackupFile(dir, ts) {
  const base = `gitea-backup-${ts}.tar.gz`;
  let p = path.join(dir, base);
  let n = 1;
  while (fs.existsSync(p)) {
    p = path.join(dir, `gitea-backup-${ts}-${n}.tar.gz`);
    n++;
  }
  return p;
}

// 备份互斥：pg_dump / tar 归档都是整库操作，并发会互相踩（恢复过程中的
// DROP DATABASE 更会让并行 dump 直接失败）。锁下沉到模块级，
// 调度器的 running 标志与本锁互补——前者防重复触发，后者防跨入口并发。
let backupQueue = Promise.resolve();
/**
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function withBackupLock(fn) {
  const run = backupQueue.then(fn, fn);
  backupQueue = run.then(() => {}, () => {});
  return run;
}

// 标识符进 SQL 前统一转义双引号（库名/角色名来自设置页）
function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}
function quoteLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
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
async function _createBackup() {
  const file = uniqueBackupFile(backupDir(), timestamp());
  // 归档流一旦 pipe 就落盘了一个（可能 0 字节的）文件；pg_dump 或打包任何一步失败，
  // 都必须把这个残留删掉，否则会留一个空 tar.gz 被当成「最新备份」，既误导健康页又污染备份列表。
  try {
    return await _createBackupInner(file);
  } catch (e) {
    try { if (fs.existsSync(file)) fs.removeSync(file); } catch { /* 删不掉就算了，不掩盖原错误 */ }
    throw e;
  }
}

async function _createBackupInner(file) {
  const pgDump = findPgDump();
  if (!pgDump) throw new Error('找不到 pg_dump.exe，请在「PostgreSQL」页指定 pg_dump 工具路径');

  // PG 必须在跑才能导出；服务整体停止时自动拉起 PG（每步事件已接入渲染端提示）
  await ensurePgRunning();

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

  // 备份里含 app.ini 口令 / SECRET_KEY / INTERNAL_TOKEN 与数据库内容，
  // 明文离开本机等同泄露全部凭据：开启加密时用口令加密，原文件删除。
  let encrypted = false;
  if (store.get('backupEncrypt')) {
    const pass = String(store.get('backupPassphrase') || '');
    if (!pass) throw new Error('已开启加密备份但未设置备份口令，请在「备份恢复」页设置口令');
    emitStep('正在加密备份…');
    const encFile = file + '.enc';
    await require('./backup-crypto').encryptFile(file, encFile, pass);
    fs.removeSync(file);
    file = encFile;
    encrypted = true;
  }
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

  // sensitive: 备份天然含凭据（app.ini 口令 / SECRET_KEY / 数据库内容）——UI 据此提示「请加密存放」
  return { file, size: stat.size, createdAt: manifest.createdAt, nasCopy, encrypted, sensitive: true };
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
    .filter(f => f.endsWith('.tar.gz') || f.endsWith('.tar.gz.enc'))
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
    .filter(f => f.endsWith('.tar.gz') || f.endsWith('.tar.gz.enc'))
    .map(f => {
      const p = path.join(dir, f);
      const stat = fs.statSync(p);
      return { name: f, path: p, size: stat.size, mtime: stat.mtime };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

/**
 * 把一份备份导入当前 PG（解压 → 重建库 → 导入 → 恢复 app.ini）。
 * 恢复与「失败回滚」共用同一条路径，避免两份实现各修各的。
 *
 * DROP/CREATE 必须走超级用户：业务号 gitea 只有 LOGIN，没有 CREATEDB，
 * 用它执行 CREATE DATABASE 必然 permission denied（恢复从来就没成功过）。
 */
async function importBackup(backupFile, tmpDir) {
  const psql = findPsql();
  if (!psql) throw new Error('找不到 psql.exe');

  emitStep('正在解压备份文件…');
  const ta = tarCmdArgs(['-xzf', backupFile, '-C', tmpDir]);
  await run(ta.cmd, ta.args);

  emitStep('正在重建并导入数据库（数据量越大耗时越久）…');
  const pgHost = store.get('pgHost');
  const pgPort = String(store.get('pgPort'));
  const dbName = store.get('pgDatabase');
  const superPass = store.get('pgSuperPassword') || '';
  if (!superPass) {
    throw new Error('未配置 PG 超级用户口令（pgSuperPassword），无法重建数据库——便携版 PG 需由本应用初始化过');
  }
  const superEnv = { PGPASSWORD: superPass };

  // 先把还连着目标库的会话踢掉，否则 DROP 会报 "is being accessed by other users"
  await run(psql, ['-h', pgHost, '-p', pgPort, '-U', 'postgres', '-d', 'postgres',
    '-c', `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${quoteLiteral(dbName)} AND pid <> pg_backend_pid();`], superEnv);
  await run(psql, ['-h', pgHost, '-p', pgPort, '-U', 'postgres', '-d', 'postgres',
    '-c', `DROP DATABASE IF EXISTS ${quoteIdent(dbName)};`], superEnv);
  await run(psql, ['-h', pgHost, '-p', pgPort, '-U', 'postgres', '-d', 'postgres',
    '-c', `CREATE DATABASE ${quoteIdent(dbName)} OWNER ${quoteIdent(store.get('pgUser') || 'gitea')};`], superEnv);
  await run(psql, ['-h', pgHost, '-p', pgPort, '-U', store.get('pgUser') || 'gitea', '-d', dbName,
    '-f', path.join(tmpDir, 'gitea-db.sql')], { PGPASSWORD: store.get('pgPassword') || '' });

  emitStep('正在恢复配置文件…');
  const iniInBackup = path.join(tmpDir, 'app.ini');
  if (fs.existsSync(iniInBackup)) {
    fs.copySync(iniInBackup, path.join(gitea.getDataDir(), 'app.ini'), { overwrite: true });
    // 恢复的 app.ini 要成为权威，否则随后 gitea.start() → writeAppIni() 会用 store 里的
    // 旧值整片覆盖回去，用户看到「恢复了但域名/端口没变」。
    // 走与配置页保存同一条 extractStoreSync 通道；只取安全的连接/站点键——
    // 存储路径（repoRoot / lfsPath …）不进白名单：旧备份里的 NAS 路径可能已不存在，
    // 同步过来会把仓库指向空目录，不如维持当前 store 值。
    const synced = [];
    try {
      const giteaConfig = require('./gitea-config');
      const iniPath = path.join(gitea.getDataDir(), 'app.ini');
      const sync = giteaConfig.extractStoreSync(giteaConfig.readConfig(iniPath));
      const SAFE_KEYS = ['appName', 'domain', 'giteaPort', 'sshPort', 'startSshServer'];
      for (const k of SAFE_KEYS) {
        if (sync.patch[k] === undefined) continue;
        if (sync.errors.length) break;   // 端口非法等：整批不同步，保留 store 现状
        store.set(k, sync.patch[k]);
        synced.push(k);
      }
    } catch (e) {
      console.error('[restore] 同步恢复后的配置失败（保留 store 现状）：', e.message);
    }
    return { configSynced: synced };
  }
  return { configSynced: [] };
}

/**
 * 恢复备份：
 *  1. 停止 gitea
 *  2. ⚠️ 先把当前数据库 dump 一份（防止恢复后新备份也半坏 = 数据无回滚点）
 *  3. 导入备份（解压 → 重建库 → psql 导入 → 恢复 app.ini）
 *  4. 失败时用第 2 步的快照反向回滚，用户不该面对「库被清空且服务停摆」
 *  5. 不恢复 wingitserver-config.json（避免覆盖当前连接信息）
 */
async function _restoreBackup(backupFile, passphrase) {
  if (!fs.existsSync(backupFile)) throw new Error('备份文件不存在');
  const cryptoBk = require('./backup-crypto');
  if (cryptoBk.isEncrypted(backupFile)) {
    // 加密备份：先解密到临时文件，再走同一条恢复路径（复用全部校验与回滚逻辑）
    if (!passphrase) throw new Error('该备份已加密，请输入备份口令');
    const tmp = path.join(os.tmpdir(), `gitea-restore-dec-${Date.now()}.tar.gz`);
    await cryptoBk.decryptFile(backupFile, tmp, passphrase);
    try { return await _restoreBackup(tmp, ''); }
    finally { try { fs.removeSync(tmp); } catch { /* 忽略 */ } }
  }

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
    const r = await _createBackup();
    preRecoveryBackup = r.file;
    console.log(`[restore] 已保存恢复前快照: ${r.file}`);
  } catch (e) {
    console.warn('[restore] 恢复前快照失败（继续恢复，用户需自担风险）:', e.message);
  }

  const tmpDir = path.join(os.tmpdir(), `gitea-restore-${Date.now()}`);
  fs.ensureDirSync(tmpDir);

  try {
    const { configSynced } = await importBackup(backupFile, tmpDir);
    return {
      ok: true,
      msg: '恢复完成，请重启服务',
      preRecoveryBackup,   // 返回快照路径，UI 可提示用户
      configSynced         // 从备份配置里同步回 store 的键（UI 可如实告知）
    };
  } catch (e) {
    // 恢复中途失败（DROP/CREATE/导入/app.ini 任一环节）不抛异常：
    // 数据库可能处于半重建状态，但恢复前快照在 preRecoveryBackup——
    // 先自动反向回滚，再把结果带回给 UI，用户不需要手工找回回滚点
    console.error('[restore] 恢复失败:', e);
    let rolledBack = null;
    if (preRecoveryBackup) {
      const rbDir = path.join(os.tmpdir(), `gitea-rollback-${Date.now()}`);
      fs.ensureDirSync(rbDir);
      emitStep('恢复失败，正在用恢复前快照回滚…');
      try {
        await importBackup(preRecoveryBackup, rbDir);
        rolledBack = true;
      } catch (e2) {
        rolledBack = false;
        console.error('[restore] 自动回滚也失败:', e2);
      } finally {
        fs.removeSync(rbDir);
      }
    }
    return {
      ok: false,
      error: `恢复失败：${e.message}`,
      preRecoveryBackup,
      rolledBack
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
async function verifyBackup(backupFile, passphrase) {
  if (!fs.existsSync(backupFile)) return { ok: false, error: '备份文件不存在' };
  const cryptoBk = require('./backup-crypto');
  if (cryptoBk.isEncrypted(backupFile)) {
    if (!passphrase) return { ok: false, needsPassphrase: true, encrypted: true, error: '该备份已加密，请输入备份口令' };
    const tmp = path.join(os.tmpdir(), `wgs-verify-dec-${Date.now()}.tar.gz`);
    try {
      await cryptoBk.decryptFile(backupFile, tmp, passphrase);
      const r = await verifyBackup(tmp, '');
      return { ...r, encrypted: true };
    } catch (e) {
      return { ok: false, encrypted: true, error: e.message };
    } finally {
      try { fs.removeSync(tmp); } catch { /* 忽略 */ }
    }
  }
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
  // 数据库本体不能只看「成员存在」：半截 / 空 dump 一样能列出文件名。
  // 流式读开头 64KB（不全量落盘），确认是 pg_dump 的 SQL 输出。
  let sqlOk = false;
  const sqlMember = list.find(m => m.endsWith('gitea-db.sql'));
  if (sqlMember) {
    const head = await new Promise(resolve => {
      const ta = tarCmdArgs(['-xOzf', backupFile, sqlMember]);
      const p = spawn(ta.cmd, ta.args, { windowsHide: true });
      let buf = Buffer.alloc(0);
      p.stdout.on('data', d => {
        if (buf.length < 65536) buf = Buffer.concat([buf, d], Math.min(buf.length + d.length, 65536));
      });
      p.on('error', () => resolve(null));
      p.on('exit', () => resolve(buf.toString('utf8')));
    });
    sqlOk = !!head && head.length > 0 && /PostgreSQL database dump/i.test(head);
  }
  const sqlProblem = sqlMember ? (sqlOk ? null : 'gitea-db.sql 内容为空或不是 pg_dump 输出（备份不完整）') : null;
  return {
    ok: missing.length === 0 && !!manifest && !sqlProblem,
    members: list.length,
    missing,
    manifest,
    error: missing.length
      ? `缺少必要成员：${missing.join(', ')}`
      : (manifest ? (sqlProblem || undefined) : 'MANIFEST.json 无法解析')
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

module.exports = {
  createBackup: () => withBackupLock(_createBackup),
  listBackups,
  restoreBackup: (p, pass) => withBackupLock(() => _restoreBackup(p, pass)),
  deleteBackup,
  backupDir,
  verifyBackup,
  isEncryptedBackup: (p) => require('./backup-crypto').isEncrypted(p),
  cleanupBackups,
  uniqueBackupFile,
  onEvent
};


