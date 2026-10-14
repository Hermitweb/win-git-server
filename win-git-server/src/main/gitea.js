// Gitea 进程管理：启动/停止/健康检查/日志缓冲
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs-extra');
const store = require('./store');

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
 * 由 UI 配置驱动，用户无需手改
 */
function writeAppIni() {
  const dataDir = getDataDir();
  const iniPath = path.join(dataDir, 'app.ini');
  const s = store.store;

  const content = `APP_NAME = WinGitServer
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
  fs.writeFileSync(iniPath, content, 'utf8');
  return iniPath;
}

async function start() {
  if (giteaProcess) return { ok: true, msg: '已在运行' };

  const bin = getGiteaBin();
  if (!fs.existsSync(bin)) {
    return { ok: false, msg: `未找到 gitea.exe: ${bin}，请放入 resources/` };
  }

  const iniPath = writeAppIni();
  const dataDir = getDataDir();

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

  // 真正的健康检查：循环探测 /api/v1/version，最多 30 秒
  const port = store.get('giteaPort');
  const fetch = require('node-fetch');
  const deadline = Date.now() + 30_000;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/version`, { timeout: 1500 });
      if (res.ok) {
        return { ok: true, port };
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (e) {
      lastErr = e;
    }
    await new Promise(r => setTimeout(r, 1000));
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

module.exports = { start, stop, isRunning, writeAppIni, getDataDir, getLogs, clearLogs };
