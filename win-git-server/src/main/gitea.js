// Gitea 进程管理：启动/停止/热重启/健康检查/日志缓冲
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs-extra');
const store = require('./store');
const giteaConfig = require('./gitea-config');

let giteaProcess = null;

// 启停互斥：start / stopAll / restart 共用一条 promise 队列。
// 没有它时，托盘「启动」、渲染端「启动服务」、首启自动拉起（600ms）与恢复后自启
// 可能并发跑两遍 prepareBackend（并发 initdb 必失败）并 spawn 两个 gitea.exe 抢端口。
let opQueue = Promise.resolve();
/**
 * 串行化启停操作，返回值类型随被包装的操作（否则 TS 会把结果推断成 void，
 * 让调用点的 r.ok / r.msg 被静态审计判为不存在）。
 * @template T
 * @param {() => Promise<T>} op
 * @returns {Promise<T>}
 */
function serialize(op) {
  const run = opQueue.then(op, op);
  opQueue = run.then(() => {}, () => {});
  return run;
}

// 进程输出环形缓冲（最近 2000 行，给 GUI 日志面板用）
const LOG_LIMIT = 2000;
const stdoutBuf = [];
const stderrBuf = [];
function pushRing(buf, line) {
  buf.push(line);
  if (buf.length > LOG_LIMIT) buf.shift();
}

function getGiteaBin() {
  // 便于测试注入假二进制
  if (process.env.WGS_GITEA_BIN) return process.env.WGS_GITEA_BIN;
  // 开发模式：项目根/resources/gitea.exe；打包后：process.resourcesPath/gitea.exe
  if (process.defaultApp) {
    return path.join(__dirname, '..', '..', 'resources', 'gitea.exe');
  }
  return path.join(process.resourcesPath, 'gitea.exe');
}

function getDataDir() {
  // 可配置（系统设置 → 数据目录，含 app.ini / logs / custom / data）；
  // 变更必须走 dataDir:change 迁移（Gitea 停止后搬目录），空 = 默认 WinGitServer 家目录
  const custom = String(store.get('giteaWorkPath') || '').trim();
  const dir = custom || path.join(
    process.env.APPDATA || process.env.USERPROFILE,
    'WinGitServer'
  );
  try { fs.ensureDirSync(dir); } catch (e) { /* NAS 掉线等：返回路径让上层报可读的错误 */ }
  return dir;
}

/**
 * 生成 / 合并 app.ini 到数据目录。
 * 键分两层（配置页编辑与启动模板不再互相覆盖）：
 *   - forced：store 驱动的键（域名/端口/DB/存储路径/APP_NAME），每次启动从 store 重写——
 *     系统设置 / 存储设置页是这些值的唯一事实来源；
 *   - fill：默认值键，仅当 ini 中不存在时写入（applyIniFill）——
 *     用户在「Gitea 配置」页改过的值（注册开关、日志级别、LFS 上限等）永久生效。
 * PROTOCOL / ROOT_URL 特例：读现值——自定义过（反代地址 / https）就保留，
 *   仍是自动拼接模式（http(s)://host:port/）就跟随域名+端口重算（IP 变化自动更新）。
 * INSTALL_LOCK 不在这里写：首启由 bootstrap.ensureInstallLock 写入 [security]，
 *   之后尊重 ini 现值（配置页可以受控切换）。
 */
function writeAppIni() {
  const dataDir = getDataDir();
  const iniPath = path.join(dataDir, 'app.ini');
  const s = store.store;
  // domain 首启由 bootstrap 探测填入；兜底 127.0.0.1（仅本机可访问）
  const domain = String(s.domain || '').trim() || '127.0.0.1';
  // 找到 shell 就写死路径，Gitea 跑 git hooks 时不再报 SCRIPT_TYPE 告警（Gitea 从顶层键读 SCRIPT_TYPE）
  const shell = detectShell();

  const iniExists = fs.existsSync(iniPath);
  const existing = iniExists ? fs.readFileSync(iniPath, 'utf8') : '';
  const prevServer = iniExists ? (giteaConfig.parseIni(existing).server || {}) : {};

  // PROTOCOL / ROOT_URL：https 或自定义 ROOT_URL 都来自 ini 现值（配置页可改）
  const proto = String(prevServer.PROTOCOL || '').trim().toLowerCase() === 'https' ? 'https' : 'http';
  const autoRoot = `${proto}://${domain}:${s.giteaPort}/`;
  const prevRoot = String(prevServer.ROOT_URL || '').trim();
  const rootUrl = (prevRoot && !/^https?:\/\/[^/]+:\d+\/$/.test(prevRoot)) ? prevRoot : autoRoot;

  // 每次启动强制同步（store 是唯一事实来源）
  const forced = {
    app: {
      APP_NAME: String(s.appName || '').trim() || 'WinGitServer',
      RUN_MODE: 'prod'
    },
    server: {
      PROTOCOL: proto,
      DOMAIN: domain,
      ROOT_URL: rootUrl,
      HTTP_PORT: s.giteaPort,
      SSH_DOMAIN: domain,
      SSH_PORT: s.sshPort,
      SSH_LISTEN_PORT: s.sshPort,
      START_SSH_SERVER: s.startSshServer ? 'true' : 'false'
    },
    database: {
      DB_TYPE: 'postgres',
      HOST: `${s.pgHost}:${s.pgPort}`,
      NAME: s.pgDatabase,
      USER: s.pgUser,
      PASSWD: s.pgPassword,
      SSL_MODE: 'disable'
    },
    repository: { ROOT: String(s.repoRoot || '').replace(/\\/g, '/') },
    lfs: { PATH: String(s.lfsPath || '').replace(/\\/g, '/') },
    attachment: { PATH: String(s.attachmentPath || '').replace(/\\/g, '/') },
    picture: { AVATAR_UPLOAD_PATH: String(s.avatarPath || '').replace(/\\/g, '/') },
    log: { ROOT_PATH: path.join(dataDir, 'logs').replace(/\\/g, '/') }
  };

  // 历史坑：LFS_START_SERVER 曾被写进 [lfs]，但 Gitea 只从 [server] 读取，
  // 结果 LFS 端点一直 404。这里把旧值迁到 [server]，并从 [lfs] 删掉残留键。
  const parsedExisting = giteaConfig.parseIni(existing);
  const legacyLfsStart = parsedExisting.lfs && parsedExisting.lfs.START_SERVER;
  const lfsStart = legacyLfsStart !== undefined ? String(legacyLfsStart) : 'true';

  // 仅当键不存在时写默认值（用户配置过的键一律不动）
  const fill = {
    app: shell ? { SCRIPT_TYPE: shell } : {},
    repository: { DEFAULT_BRANCH: 'main' },
    server: { LFS_START_SERVER: lfsStart },
    attachment: { ENABLED: 'true' },
    picture: { DISABLE_GRAVATAR: 'true' },
    service: { DISABLE_REGISTRATION: 'true', ENABLE_CACHE_AVATAR: 'true' },
    'cron.mirror_sync': { SCHEDULE: '@every 10m', ENABLED: 'true' },
    // 写文件而不是只打 console：进程常驻后台，日志必须落盘才能随时查看
    log: { MODE: 'file', LEVEL: 'Info' }
  };

  const merged = giteaConfig.applyIni(existing, forced);
  const filled = giteaConfig.applyIniFill(merged, fill);
  // 清掉 [lfs] 段里的 START_SERVER（Gitea 不读它，留着只会误导排查）
  const final = giteaConfig.removeIniKeys(filled, 'lfs', ['START_SERVER']);
  // 先写同目录临时文件再 rename：直接覆盖写遇上断电 / 磁盘满会把 app.ini 截断，
  // Gitea 起来就是配置损坏。rename 在同盘是原子的。
  const tmp = iniPath + '.tmp';
  fs.writeFileSync(tmp, final, 'utf8');
  try { fs.renameSync(tmp, iniPath); }
  catch (e) { try { fs.removeSync(tmp); } catch {} throw e; }
  return iniPath;
}

/**
 * 找一个可用的 shell（bash / sh）。
 *
 * Gitea 用 SCRIPT_TYPE 跑 git hooks。Windows 上默认找 "bash"，
 * 但 Git for Windows 装的 bash 不在 PATH 里（只在 Git\bin 下），
 * 于是 Gitea 每次都打一条 SCRIPT_TYPE 告警，hook 也可能跑不起来。
 * 找到就写进 app.ini，用绝对路径，告警和 hook 都一起解决。
 */
function detectShell() {
  const candidates = [];
  const gitRoots = [
    process.env.GIT_INSTALL_ROOT,
    'C:\\Program Files\\Git',
    'C:\\Program Files (x86)\\Git',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git')
  ].filter(Boolean);
  for (const root of gitRoots) {
    candidates.push(path.join(root, 'bin', 'bash.exe'));
    candidates.push(path.join(root, 'usr', 'bin', 'bash.exe'));
    candidates.push(path.join(root, 'bin', 'sh.exe'));
  }
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c.replace(/\\/g, '/'); } catch {}
  }
  return '';
}

/**
 * 构造 gitea web 的启动参数。
 * 抽出来是为了能单测 —— 以前这里直接内联一个未定义的 iniPath，
 * 213 个单测全绿也照样发不出去。
 */
function buildStartArgs(iniPath, dataDir) {
  return ['web', '-c', iniPath, '--work-path', dataDir];
}

// ============== 端口 / 进程探测（孤儿接管用） ==============

/**
 * 跑一条 PowerShell 只读命令（最多 attemptMax 次，每次 timeoutMs）。
 * 冷启动 + 高负载下第一次经常超时，重试一次基本都能过；全失败返回 null。
 */
function runPowerShellLine(command, { timeoutMs = 8000, attemptMax = 2 } = {}) {
  return new Promise(resolve => {
    let attempt = 0;
    const tryOnce = () => {
      attempt += 1;
      let out = '';
      let settled = false;
      let ps = null;
      try {
        ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true });
      } catch {
        if (attempt < attemptMax) return setTimeout(tryOnce, 500);
        return resolve(null);
      }
      const fin = (v) => {
        if (settled) return;
        settled = true;
        try { ps.kill(); } catch {}
        if (v != null) return resolve(v);
        if (attempt < attemptMax) setTimeout(tryOnce, 500);
        else resolve(null);
      };
      const timer = setTimeout(() => fin(null), timeoutMs);
      ps.stdout.on('data', d => { out += d; });
      ps.on('error', () => { clearTimeout(timer); fin(null); });
      ps.on('exit', () => {
        clearTimeout(timer);
        fin(out);   // 有输出才算成功（哪怕是空字符串）；null 触发重试
      });
    };
    tryOnce();
  });
}

/** 查监听指定端口的进程 PID（Get-NetTCPConnection；查不到返回 null） */
function findPidByPort(port) {
  return runPowerShellLine(
    `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | ` +
    'Select-Object -First 1).OwningProcess'
  ).then(out => {
    if (out == null) return null;
    const n = parseInt(String(out).trim(), 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  });
}

/** 查 PID 对应的进程名（Get-Process；查不到返回 null） */
function getProcName(pid) {
  return runPowerShellLine(`(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).ProcessName`)
    .then(out => {
      if (out == null) return null;
      const name = String(out).trim().split(/\r?\n/).filter(Boolean).pop() || '';
      return name || null;
    });
}

/** 探测 Gitea healthz 是否就绪（用于区分「句柄在但假活」） */
async function probeHealthz(timeoutMs = 1500) {
  const fetch = require('node-fetch');
  // 端口硬校验：giteaPort 用户可设置，拼 URL 前必须保证是纯整数，
  // 防止畸形值把请求指到别的主机（如 3000@host 形态）
  const port = Number(store.get('giteaPort'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/healthz`,
      { signal: AbortSignal.timeout(timeoutMs) });
    return res.status === 200;
  } catch { return false; }
}

/** 等端口释放（杀掉进程后 listen 状态不会立即消失） */
async function waitPortFree(port, timeoutMs = 6000) {
  const net = require('net');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const free = await new Promise(resolve => {
      const s = net.connect({ host: '127.0.0.1', port });
      let done = false;
      const fin = (v) => { if (!done) { done = true; s.destroy(); resolve(v); } };
      s.setTimeout(500, () => fin(true));
      s.on('connect', () => fin(false));
      s.on('error', () => fin(true));
    });
    if (free) return true;
    await new Promise(r => setTimeout(r, 300));
  }
  return false;
}

/**
 * 接管配置端口上的遗留 Gitea：上次会话被强杀/崩溃后，gitea.exe 会变成
 * 孤儿继续占着端口 —— 不清掉它，新 spawn 的进程绑不上端口，而端口探测
 * 又会被孤儿「骗」成启动成功。只杀 gitea.exe 自己的进程；
 * 端口被其他程序占用时绝不动手（交给 ensureGiteaPortFree 换端口）。
 * @returns {Promise<{killed:boolean, occupier?:{pid:number,name:string}}>}
 */
async function killOrphanOnPort(port) {
  if (!port) return { killed: false };
  const pid = await findPidByPort(port);
  if (!pid) return { killed: false };
  const name = await getProcName(pid);
  if (!name || !/^gitea(\.exe)?$/i.test(name)) {
    return { killed: false, occupier: name ? { pid, name } : { pid, name: '未知进程' } };
  }
  await new Promise(resolve => {
    const p = spawn('taskkill', ['/F', '/PID', String(pid)], { windowsHide: true });
    p.on('exit', () => resolve());
    p.on('error', () => resolve());
  });
  await waitPortFree(port);
  return { killed: true };
}

/**
 * 构造 Gitea 子进程的 env。
 * 出网代理兜底：store 里配了 gitProxyUrl 时注入 HTTPS_PROXY/HTTP_PROXY，
 * 让 Gitea 内部起的 git clone（镜像拉取/迁移）走代理——它不经过 Electron、
 * 也不读系统代理，直连 GitHub 不通的环境里这是唯一出路。
 * 本地回环必须进 NO_PROXY，否则 Gitea 访问自己（webhook、本地 API）会绕远甚至失败。
 */
function buildGiteaEnv(dataDir) {
  /** @type {Record<string, string|undefined>} */
  const env = { ...process.env, GITEA_WORK_DIR: dataDir };
  const proxy = String(store.get('gitProxyUrl') || '').trim();
  if (proxy) {
    env.HTTPS_PROXY = proxy;
    env.HTTP_PROXY = proxy;
    env.NO_PROXY = 'localhost,127.0.0.1,::1';
    console.log(`[gitea] 已注入出网代理（git clone 走 ${proxy}）`);
  }
  return env;
}

/**
 * 启动服务（全链路）：
 *   1. 句柄活着且 API 健康 → 仍跑一遍 prepareBackend 确保 PG 在跑
 *      （Gitea 活着 ≠ 后端活着；PG 挂了光点启动要能自愈），返回「已在运行」
 *   2. 句柄活着但 API 无响应 → 假活，杀掉重来
 *   3. 无句柄但端口被 gitea.exe 占着 → 上次会话的孤儿，接管（杀掉重启）
 *   4. 端口被其他程序占用 → 不动它，交给 ensureGiteaPortFree 换端口
 * 之后 prepareBackend（凭据/app.ini/PG）→ spawn → 探活。
 *
 * PG 的拉起/初始化统一由 bootstrap.prepareBackend() 负责
 * （旧实现在本文件里另有一套 ensurePgUp()，从来没被调用过，
 *   而且里面的 done 变量用错了作用域，一旦调用就是 ReferenceError —— 已删除）。
 */
async function startInner() {
  const bin = getGiteaBin();
  if (!fs.existsSync(bin)) {
    return { ok: false, msg: `未找到 gitea.exe: ${bin}，请放入 resources/` };
  }

  const dataDir = getDataDir();
  const bootstrap = require('./bootstrap');

  // 句柄还在：先验真，假活的杀掉走重启；真活的也要确保 PG
  if (giteaProcess && giteaProcess.pid != null && giteaProcess.exitCode == null && !giteaProcess.killed) {
    if (await probeHealthz()) {
      const prep = await bootstrap.prepareBackend();
      return { ok: true, msg: '已在运行', alreadyRunning: true, pgOk: prep.ok, steps: prep.steps };
    }
    console.log('[gitea] 句柄存在但 API 无响应（假活），重启进程');
    stop();
    await new Promise(r => setTimeout(r, 800));
  }

  // 无句柄但端口被上次会话遗留的 gitea.exe 占着 → 接管
  const orphan = await killOrphanOnPort(store.get('giteaPort'));
  if (orphan.killed) console.log('[gitea] 已接管遗留的 Gitea 进程（先停再启）');

  // 首次运行引导：随机凭据 + INSTALL_LOCK + PG 自启 + 建库
  const prep = await bootstrap.prepareBackend();
  if (!prep.ok) {
    return { ok: false, msg: prep.error || '初始化后端失败', steps: prep.steps };
  }
  // app.ini 的真实路径由 bootstrap 写好后回传（以前这里用了未定义的 iniPath，
  // 导致每次启动都抛 ReferenceError，Gitea 根本起不来）
  const iniPath = prep.iniPath || path.join(dataDir, 'app.ini');

  // 确保 NAS 目录存在
  [store.get('repoRoot'), store.get('lfsPath'), store.get('attachmentPath')]
    .forEach(p => { try { fs.ensureDirSync(p); } catch (e) {} });

  giteaProcess = spawn(bin, buildStartArgs(iniPath, dataDir), {
    cwd: dataDir,
    windowsHide: true,
    env: buildGiteaEnv(dataDir)
  });

  // 同时输出到 console 与环形缓冲
  giteaProcess.stdout.on('data', d => {
    const s = d.toString();
    process.stdout.write(`[gitea] ${s}`);
    s.split(/\r?\n/).filter(Boolean).forEach(line => pushRing(stdoutBuf, line));
  });
  giteaProcess.stderr.on('data', d => {
    const s = d.toString();
    process.stderr.write(`[gitea] ${s}`);
    s.split(/\r?\n/).filter(Boolean).forEach(line => pushRing(stderrBuf, line));
  });
  giteaProcess.on('exit', code => {
    console.log('[gitea] exited', code);
    giteaProcess = null;
  });

  // 真正的健康检查：并行探测多个端点，最快响应的优先
  // 首次启动要跑数据库迁移 + 建表，慢盘上 30s 远远不够，
  // 超时会把已经跑了一半的进程杀掉，用户永远停在"启动失败"。
  const port = store.get('giteaPort');
  const fetch = require('node-fetch');
  const timeoutMs = Number(process.env.WGS_GITEA_START_TIMEOUT) || 120_000;
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  let announced = false;
  while (Date.now() < deadline) {
    // 子进程死了就立刻失败：孤儿已在启动前清场，此时端口若有响应也不是我们的
    if (!giteaProcess || giteaProcess.exitCode != null) {
      return { ok: false, msg: 'Gitea 进程启动后立即退出（看日志页排查，常见原因：端口被占用或 app.ini 配置错误）' };
    }
    // 并行探测 4 个端点，任何一个 2xx 都视为就绪
    const probes = await Promise.allSettled([
      fetch(`http://127.0.0.1:${port}/api/v1/version`, { timeout: 1500 }),
      fetch(`http://127.0.0.1:${port}/`, { timeout: 1500 }),
      fetch(`http://127.0.0.1:${port}/api/v1/user`, { timeout: 1500 }),
      fetch(`http://127.0.0.1:${port}/healthz`, { timeout: 1500 })
    ]);
    for (const r of probes) {
      if (r.status === 'fulfilled' && r.value.ok) {
        // Gitea 已就绪 → 确保管理员账号存在（开箱即用）
        try {
          const admin = await bootstrap.finishGiteaSetup();
          if (!admin.ok) {
            console.warn('[gitea] 创建管理员失败：', admin.error);
          }
        } catch (e) {
          console.warn('[gitea] finishGiteaSetup 异常：', e.message);
        }
        return {
          ok: true,
          port,
          credentials: bootstrap.credentialsSummary(),
          steps: prep.steps
        };
      }
      if (r.status === 'rejected') lastErr = r.reason;
      else if (!r.value.ok) lastErr = new Error(`HTTP ${r.value.status}`);
    }
    if (!announced && Date.now() > deadline - timeoutMs + 15000) {
      announced = true;
      console.log('[gitea] 仍在启动中（首次启动需初始化数据库，可能需要 1-2 分钟）…');
    }
    await new Promise(r => setTimeout(r, 500));  // 间隔 1s → 500ms
  }
  // 启动超时：杀掉进程，返回错误
  stop();
  return { ok: false, msg: `Gitea 启动超时（${Math.round(timeoutMs / 1000)}s），最后一次错误: ${lastErr && lastErr.message}` };
}

function stop() {
  if (giteaProcess) {
    try { giteaProcess.kill(); } catch {}
    giteaProcess = null;
  }
}

/**
 * 全停：杀掉受管子进程 + 配置端口上的遗留 gitea.exe（孤儿）。
 * 「停止服务」按钮用它 —— 不然句柄为空时点停止，孤儿还在端口上服务，
 * 界面却显示已停止。PG 的停止由调用方（main.js）用 stopPgServer 负责。
 */
async function stopAll() {
  stop();
  let orphan = { killed: false };
  try { orphan = await killOrphanOnPort(store.get('giteaPort')); } catch {}
  return { ok: true, orphanKilled: orphan.killed };
}

/** 当前 Gitea 子进程（供资源监控 / 外部观测，未运行返回 null） */
function processRef() {
  return giteaProcess;
}

/**
 * 热重启 Gitea：先停，再起
 * 用于用户改了配置项之后立即生效
 * 注意：调用方应确保新的 app.ini 已经写好
 */
async function restart() {
  const wasRunning = !!giteaProcess;
  stop();
  // 给进程一点时间退出
  if (wasRunning) {
    await new Promise(r => setTimeout(r, 500));
  }
  return startInner();
}

// 对外统一走队列：并发调用不再各跑各的（托盘 / 渲染端 / 首启自动拉起 / 恢复后自启）
function start() { return serialize(startInner); }
function stopAll() { return serialize(stopAll); }
function restart() { return serialize(restart); }

function isRunning() {
  return !!giteaProcess;
}

function getLogs() {
  return { stdout: stdoutBuf.slice(), stderr: stderrBuf.slice() };
}

function clearLogs() {
  stdoutBuf.length = 0;
  stderrBuf.length = 0;
}

/**
 * Gitea 实际写盘的日志文件（[log] MODE=file 生成在 dataDir/logs/ 下）。
 * 内存环形缓冲只留进程存活期的输出；历史/崩溃现场要看这些文件。
 * 返回按修改时间倒序的列表：[{ name, path, size, mtime }]。
 */
function getLogFiles() {
  const dir = path.join(getDataDir(), 'logs');
  const out = [];
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!/\.log$/i.test(f)) continue;
      const full = path.join(dir, f);
      const st = fs.statSync(full);
      out.push({ name: f, path: full, size: st.size, mtime: st.mtime });
    }
  } catch { /* 目录不存在 = 服务从未以 file 模式跑过 */ }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

/**
 * 读某个日志文件的最后 N 行（只读尾端，避免把几百 MB 全塞进内存）。
 * 文件名白名单校验：只允许 logs/ 目录下、纯 basename 的 .log 文件。
 */
function getFileLog(name, limit = 1000) {
  const dir = path.join(getDataDir(), 'logs');
  // 只接受合法 basename（不含分隔符/..），防路径穿越
  const safe = String(name || '').replace(/[\\/]+/g, '').replace(/^\.+/g, '');
  if (!/^[A-Za-z0-9._ -]+\.log$/i.test(safe)) {
    return { ok: false, error: '非法的日志文件名' };
  }
  const root = path.resolve(dir);
  const target = path.resolve(dir, safe);
  if (target !== root && !target.startsWith(root + path.sep)) {
    return { ok: false, error: '非法的日志文件名' };
  }
  if (!fs.existsSync(target)) return { ok: false, error: '日志文件不存在' };
  const buf = fs.readFileSync(target);
  const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-limit);
  return { ok: true, name: safe, lines };
}

/**
 * 截断某个日志文件（保留最后 N 行，防止单个文件无限膨胀）。
 * 文件名安全校验与 getFileLog 一致。
 */
function truncateFileLog(name, keepLines = 2000) {
  const dir = path.join(getDataDir(), 'logs');
  const safe = String(name || '').replace(/[\\/]+/g, '').replace(/^\.+/g, '');
  if (!/^[A-Za-z0-9._ -]+\.log$/i.test(safe)) {
    return { ok: false, error: '非法的日志文件名' };
  }
  const root = path.resolve(dir);
  const target = path.resolve(dir, safe);
  if (target !== root && !target.startsWith(root + path.sep)) {
    return { ok: false, error: '非法的日志文件名' };
  }
  if (!fs.existsSync(target)) return { ok: false, error: '日志文件不存在' };
  const lines = fs.readFileSync(target, 'utf8').split(/\r?\n/).filter(Boolean).slice(-keepLines);
  fs.writeFileSync(target, lines.join('\n') + '\n', 'utf8');
  return { ok: true, name: safe, kept: lines.length };
}

module.exports = { start, stop, stopAll, restart, isRunning, processRef, killOrphanOnPort, findPidByPort, getProcName, probeHealthz, writeAppIni, getDataDir, getLogs, clearLogs, getLogFiles, getFileLog, truncateFileLog, buildStartArgs, detectShell };

