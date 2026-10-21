// Gitea 进程管理：启动/停止/热重启/健康检查/日志缓冲
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs-extra');
const net = require('net');
const store = require('./store');
const giteaConfig = require('./gitea-config');
const pgInstaller = require('./pg-installer');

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

  // 内部固定配置（来自主 store）
  const baseContent = `APP_NAME = WinGitServer
RUN_MODE = prod
RUN_USER = git

[server]
PROTOCOL = http
DOMAIN = ${s.domain}
ROOT_URL = http://${s.domain}:${s.giteaPort}/
HTTP_PORT = ${s.giteaPort}
SSH_DOMAIN = ${s.domain}
SSH_PORT = ${s.sshPort}
SSH_LISTEN_PORT = 22
START_SSH_SERVER = true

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

[cron.mirror_sync]
SCHEDULE = @every 10m
ENABLED = true

[log]
MODE = console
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
    const merged = giteaConfig.applyIni(existing, overrides);
    fs.writeFileSync(iniPath, merged, 'utf8');
  }
  return iniPath;
}

/**
 * PG 端口探测：8s 内可连接即认为 PG 已就绪
 */
function probePgPort(host, port, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const tryOnce = () => {
      const s = new net.Socket();
      let done = false;
      const finish = (ok) => { if (!done) { done = true; try { s.destroy(); } catch {} resolve(ok); } };
      s.setTimeout(800);
      s.once('connect', () => finish(true));
      s.once('timeout', () => finish(false));
      s.once('error', () => finish(false));
      s.connect(port, host);
    };
    tryOnce();
    const tick = setInterval(() => {
      if (Date.now() > deadline) { clearInterval(tick); resolve(false); }
      else if (!done) { tryOnce(); }
      else { clearInterval(tick); }
    }, 1000);
  });
}

/**
 * Gitea 启动前的 PG 拉起：PG 不可达则自动 initdb + 启动 + 建库
 * 仅在便携版 PG 已下载（pgInstaller.isInstalled()）时尝试；否则假定用户用了系统 PG
 */
async function ensurePgUp() {
  const host = store.get('pgHost') || '127.0.0.1';
  const port = store.get('pgPort') || 5432;
  // 已起来就直接返回
  if (await probePgPort(host, port, 1500)) return { ok: true, msg: 'PG 已就绪' };
  // 便携版未下载：放弃自启，让用户用系统 PG 或先下载
  if (!pgInstaller.isInstalled()) {
    return { ok: false, error: `PostgreSQL 不可达 (${host}:${port})，且便携版 PG 未下载。请先在「系统设置 → PostgreSQL 安装」一键下载，或自行启动已配置的 PG 服务。` };
  }
  // 自动拉起便携版
  const r = await pgInstaller.initDataAndStart();
  return r;
}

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

  // 确保 NAS 目录存在
  [store.get('repoRoot'), store.get('lfsPath'), store.get('attachmentPath')]
    .forEach(p => { try { fs.ensureDirSync(p); } catch (e) {} });

  giteaProcess = spawn(bin, [
    'web',
    '-c', iniPath,
    '--work-path', dataDir
  ], {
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

  // 真正的健康检查：并行探测多个端点，最快响应的优先；最多 30s
  // 并行度从 1 端点 → 4 端点，理论上启动感知延迟降低 60-75%
  const port = store.get('giteaPort');
  const fetch = require('node-fetch');
  const deadline = Date.now() + 30_000;
  let lastErr = null;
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
    await new Promise(r => setTimeout(r, 500));  // 间隔 1s → 500ms
  }
  // 启动超时：杀掉进程，返回错误
  stop();
  return { ok: false, msg: `Gitea 启动超时（30s），最后一次错误: ${lastErr && lastErr.message}` };
}

function stop() {
  if (giteaProcess) {
    try { giteaProcess.kill(); } catch {}
    giteaProcess = null;
  }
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

module.exports = { start, stop, restart, isRunning, writeAppIni, getDataDir, getLogs, clearLogs };
