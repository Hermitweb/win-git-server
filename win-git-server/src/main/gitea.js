// Gitea 进程管理：启动/停止/热重启/健康检查/日志缓冲
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs-extra');
const store = require('./store');
const giteaConfig = require('./gitea-config');

let giteaProcess = null;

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
  const dir = path.join(
    process.env.APPDATA || process.env.USERPROFILE,
    'WinGitServer'
  );
  fs.ensureDirSync(dir);
  return dir;
}

/**
 * 生成 app.ini 到数据目录
 * 由 store + gitea-config 用户配置驱动，用户无需手改
 * 已存在的 app.ini 中用户手动添加的键会被保留（merge 模式）
 */
function writeAppIni() {
  const dataDir = getDataDir();
  const iniPath = path.join(dataDir, 'app.ini');
  const s = store.store;
  // domain 首启由 bootstrap 探测填入；兜底 127.0.0.1（仅本机可访问）
  const domain = String(s.domain || '').trim() || '127.0.0.1';
  // 找到 shell 就写死路径，Gitea 跑 git hooks 时不再报 SCRIPT_TYPE 告警
  const shell = detectShell();
  const scriptType = shell ? `\nSCRIPT_TYPE = ${shell}` : '';

  // 内部固定配置（来自主 store）
  const baseContent = `APP_NAME = WinGitServer
RUN_MODE = prod${scriptType}

[server]
PROTOCOL = http
DOMAIN = ${domain}
ROOT_URL = http://${domain}:${s.giteaPort}/
HTTP_PORT = ${s.giteaPort}
SSH_DOMAIN = ${domain}
SSH_PORT = ${s.sshPort}
SSH_LISTEN_PORT = ${s.sshPort}
START_SSH_SERVER = ${s.startSshServer ? 'true' : 'false'}

[database]
DB_TYPE = postgres
HOST = ${s.pgHost}:${s.pgPort}
NAME = ${s.pgDatabase}
USER = ${s.pgUser}
PASSWD = ${s.pgPassword}
SSL_MODE = disable

[repository]
ROOT = ${s.repoRoot.replace(/\\/g, '/')}
DEFAULT_BRANCH = main

[lfs]
START_SERVER = true
PATH = ${s.lfsPath.replace(/\\/g, '/')}

[attachment]
ENABLED = true
PATH = ${s.attachmentPath.replace(/\\/g, '/')}

[picture]
AVATAR_UPLOAD_PATH = ${s.avatarPath.replace(/\\/g, '/')}
DISABLE_GRAVATAR = true

[service]
DISABLE_REGISTRATION = true
ENABLE_CACHE_AVATAR = true

[security]
; 必须放在 [security] 段里（放文件顶部不生效），Gitea 才会跳过 Web 安装向导
INSTALL_LOCK = true

[cron.mirror_sync]
SCHEDULE = @every 10m
ENABLED = true

[log]
; 写文件而不是只打 console：进程常驻后台，日志必须落盘才能随时查看
MODE = file
LEVEL = Info
ROOT_PATH = ${path.join(dataDir, 'logs').replace(/\\/g, '/')}
`;
  // 第一次写入：直接模板。已有文件：把 baseContent 合并到现有 ini（现有值优先，保持向后兼容）。
  if (!fs.existsSync(iniPath)) {
    fs.writeFileSync(iniPath, baseContent, 'utf8');
  } else {
    // merge 模式：baseContent 的 section key 合并到现有 ini（顶层 key 如 APP_NAME 不再次合并，避免误伤）
    const existing = fs.readFileSync(iniPath, 'utf8');
    const parsed = giteaConfig.parseIni(baseContent);
    const overrides = {};
    for (const sec of parsed.__sections || []) {
      overrides[sec.name] = parsed[sec.name];
    }
    let merged = giteaConfig.applyIni(existing, overrides);
    // 一次性迁移：老版本写的是 MODE = console（日志不落盘，界面没法管理），
    // 改成 file；其余键一律不动
    merged = merged.replace(/(\[log\]\s*\n(?:[^\n]+\n)*?)MODE\s*=\s*console\s*\n/m,
      (m) => m.replace('MODE = console', 'MODE = file'));
    fs.writeFileSync(iniPath, merged);
  }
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

/**
 * 启动服务。
 *
 * PG 的拉起/初始化现在统一由 bootstrap.prepareBackend() 负责
 * （旧实现在本文件里另有一套 ensurePgUp()，从来没被调用过，
 *   而且里面的 done 变量用错了作用域，一旦调用就是 ReferenceError —— 已删除）。
 */
async function start() {
  if (giteaProcess) return { ok: true, msg: '已在运行' };

  const bin = getGiteaBin();
  if (!fs.existsSync(bin)) {
    return { ok: false, msg: `未找到 gitea.exe: ${bin}，请放入 resources/` };
  }

  const dataDir = getDataDir();

  // 首次运行引导：随机凭据 + INSTALL_LOCK + PG 自启 + 建库
  const bootstrap = require('./bootstrap');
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
    env: { ...process.env, GITEA_WORK_DIR: dataDir }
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
  return start();
}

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

module.exports = { start, stop, restart, isRunning, processRef, writeAppIni, getDataDir, getLogs, clearLogs, getLogFiles, getFileLog, truncateFileLog, buildStartArgs, detectShell };
