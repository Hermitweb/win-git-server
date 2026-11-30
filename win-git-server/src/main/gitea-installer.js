// src/main/gitea-installer.js — Gitea 二进制下载 / 升级 / 多路径探测
//
// 能力：
//   - 多镜像源并行尝试（取最快可达的）
//   - 流式下载 + 进度事件（onProgress）
//   - 失败时自动 fallback 到下一个源
//   - 校验大小（Gitea windows exe 约 95-110MB）
//   - 多路径探测：resources/、app dir、用户指定
//   - 版本检查：可查询 installedVersion 和 latestVersion
//   - 自动升级：保留旧二进制为 .bak，失败回滚

const fs = require('fs');
const path = require('path');
const https = require('https');
const { URL } = require('url');

const DEFAULT_VERSION = '1.22.0';   // 当前 bundle 里的稳定版本（v1.2.2 内置）
const MIN_SIZE = 50 * 1024 * 1024;
const KNOWN_VERSIONS = ['1.24.0', '1.23.7', '1.22.0'];  // 已知可用版本（按从新到旧）

const MIRRORS = [
  { name: 'npmmirror', label: '淘宝 npmmirror (国内推荐)',
    url: (v) => `https://registry.npmmirror.com/-/binary/gitea/${v}/gitea-${v}-windows-4.0-amd64.exe` },
  { name: 'tuna', label: '清华 TUNA',
    url: (v) => `https://mirrors.tuna.tsinghua.edu.cn/gitea/${v}/gitea-${v}-windows-4.0-amd64.exe` },
  { name: 'ustc', label: '中科大 USTC',
    url: (v) => `https://mirrors.ustc.edu.cn/gitea/${v}/gitea-${v}-windows-4.0-amd64.exe` },
  { name: 'github', label: 'GitHub Releases (官方)',
    url: (v) => `https://github.com/go-gitea/gitea/releases/download/v${v}/gitea-${v}-windows-4.0-amd64.exe` },
  { name: 'dl.gitea.com', label: 'dl.gitea.com (官方 CDN)',
    url: (v) => `https://dl.gitea.com/gitea/${v}/gitea-${v}-windows-4.0-amd64.exe` }
];

let listeners = [];
function emit(event, payload) {
  for (const cb of listeners) {
    try { cb({ event, payload }); } catch (e) { console.error('[gitea-installer] listener error:', e); }
  }
}
function onEvent(cb) { listeners.push(cb); return () => { listeners = listeners.filter(x => x !== cb); }; }

// ============== 路径探测（多个候选位置） ==============
function candidatePaths() {
  const out = [];
  // 1. process.resourcesPath（打包后标准）
  if (process.resourcesPath) {
    out.push({
      path: path.join(process.resourcesPath, 'gitea.exe'),
      source: 'resourcesPath',
      label: '打包资源目录'
    });
  }
  // 2. 项目根 resources/gitea.exe（开发模式）
  out.push({
    path: path.join(__dirname, '..', '..', 'resources', 'gitea.exe'),
    source: 'devResources',
    label: '项目 resources 目录'
  });
  // 3. 应用 userData 同级
  if (process.resourcesPath) {
    out.push({
      path: path.join(process.resourcesPath, 'gitea.exe'),
      source: 'appSibling',
      label: '应用同级目录'
    });
  }
  // 去重
  const seen = new Set();
  return out.filter(p => { if (seen.has(p.path)) return false; seen.add(p.path); return true; });
}

// 默认安装路径：dev（electron . / node 测试）固定项目 resources，打包版固定 resourcesPath
function getGiteaPath() {
  // 与 mcp.js / gitea.js 同判据：dev 模式 Electron 也会设 resourcesPath
  // （指向 node_modules/electron/dist/resources，那里永远不会预置 gitea.exe），不能只看它
  if (process.defaultApp || !process.resourcesPath) {
    return path.join(__dirname, '..', '..', 'resources', 'gitea.exe');
  }
  return path.join(process.resourcesPath, 'gitea.exe');
}

function getResourceDir() { return path.dirname(getGiteaPath()); }
function getPartialPath() { return getGiteaPath() + '.partial'; }
function getBackupPath() { return getGiteaPath() + '.bak'; }

function isInstalled() {
  try {
    const p = getGiteaPath();
    if (!fs.existsSync(p)) return false;
    const stat = fs.statSync(p);
    return stat.size > MIN_SIZE;
  } catch { return false; }
}

function getInstalledVersion() {
  if (!isInstalled()) return null;
  // 从 store 读取或从文件名解析
  const store = require('./store');
  const stored = store.get('giteaInstalledVersion');
  if (stored) return stored;
  return DEFAULT_VERSION;
}

// 检测已安装文件的实际版本号（通过 spawn gitea --version）
async function detectInstalledVersion() {
  if (!isInstalled()) return null;
  const { spawn } = require('child_process');
  return new Promise(resolve => {
    let stdout = '';
    const p = spawn(getGiteaPath(), ['--version'], { timeout: 5000 });
    p.stdout.on('data', d => { stdout += d.toString(); });
    p.on('exit', () => {
      const m = stdout.match(/(\d+\.\d+\.\d+)/);
      const version = m ? m[1] : null;
      if (version) {
        const store = require('./store');
        store.set('giteaInstalledVersion', version);
      }
      resolve(version);
    });
    p.on('error', () => resolve(null));
  });
}

// 从 GitHub API 查询最新稳定版（带超时与 fallback）
async function fetchLatestVersion() {
  return new Promise((resolve) => {
    const req = https.get('https://api.github.com/repos/go-gitea/gitea/releases/latest', {
      timeout: 8000,
      headers: { 'User-Agent': 'WinGitServer/1.2', 'Accept': 'application/vnd.github+json' }
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolve(defaultVersion());
      }
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          const tag = (j.tag_name || '').replace(/^v/, '');
          resolve(tag || defaultVersion());
        } catch { resolve(defaultVersion()); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(defaultVersion()); });
    req.on('error', () => resolve(defaultVersion()));
  });
}

function defaultVersion() { return DEFAULT_VERSION; }

function getStatus() {
  const final = getGiteaPath();
  const partial = getPartialPath();
  const backup = getBackupPath();
  return {
    installed: isInstalled(),
    finalPath: final,
    finalSize: fs.existsSync(final) ? fs.statSync(final).size : 0,
    partialPath: partial,
    partialSize: fs.existsSync(partial) ? fs.statSync(partial).size : 0,
    backupPath: backup,
    backupSize: fs.existsSync(backup) ? fs.statSync(backup).size : 0,
    installedVersion: getInstalledVersion(),
    defaultVersion: DEFAULT_VERSION,
    knownVersions: KNOWN_VERSIONS,
    mirrors: MIRRORS.map(m => ({ name: m.name, label: m.label }))
  };
}

async function download({ version = DEFAULT_VERSION, onProgress = null, mirrorIndex = 0 } = {}) {
  fs.mkdirSync(getResourceDir(), { recursive: true });
  const finalPath = getGiteaPath();
  const partialPath = getPartialPath();

  // 已存在则跳过（除非显式升级）
  if (isInstalled() && mirrorIndex === 0) {
    return { ok: true, path: finalPath, size: fs.statSync(finalPath).size, skipped: true };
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
        if (stat.size < MIN_SIZE) {
          emit('warn', { mirror: m.name, msg: `文件太小 (${(stat.size/1024/1024).toFixed(1)} MB)，疑似错误` });
          try { fs.unlinkSync(partialPath); } catch {}
          continue;
        }
        // 备份旧版本（如果存在）
        if (fs.existsSync(finalPath)) {
          try { fs.copyFileSync(finalPath, getBackupPath()); } catch {}
        }
        fs.renameSync(partialPath, finalPath);
        // 记录安装版本
        const store = require('./store');
        store.set('giteaInstalledVersion', version);
        emit('done', { mirror: m.name, path: finalPath, size: stat.size, version });
        return { ok: true, path: finalPath, size: stat.size, mirror: m.name, version };
      }
    } catch (e) {
      emit('mirror-failed', { name: m.name, label: m.label, error: e.message });
    }
  }
  return { ok: false, error: '所有镜像源都失败，请检查网络或手动下载' };
}

// 升级：先下载到 .partial，最后原子 rename（替换）
async function upgrade(targetVersion) {
  if (!isInstalled()) {
    return { ok: false, error: '未安装 Gitea，无法升级。请先点一键下载。' };
  }
  emit('upgrade-start', { from: getInstalledVersion(), to: targetVersion });
  const r = await download({ version: targetVersion });
  if (r.ok) {
    emit('upgrade-done', { from: getInstalledVersion(), to: targetVersion, size: r.size });
  }
  return r;
}

function downloadOne(url, mirror, destPath, onProgress) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    // 出错 / 超时时必须把文件流也关掉：否则句柄未释放，下一个镜像源
    // createWriteStream 同一 partial 路径在 Windows 上会 EBUSY，
    // 同时 unlinkSync 也会失败留下半截文件
    let file = null;
    const fail = (e) => {
      if (file) { try { file.destroy(); } catch {} }
      reject(e);
    };
    const req = https.get(u, {
      timeout: 15000,
      headers: { 'User-Agent': 'WinGitServer-Installer/1.2' }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(downloadOne(new URL(res.headers.location, url).toString(), mirror, destPath, onProgress));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return fail(new Error(`HTTP ${res.statusCode}`));
      }
      const total = parseInt(res.headers['content-length'] || '0', 10);
      file = fs.createWriteStream(destPath);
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
      file.on('error', (e) => { try { fs.unlinkSync(destPath); } catch {} fail(e); });
    });
    req.on('timeout', () => { req.destroy(new Error('连接超时（15s）')); });
    req.on('error', fail);
  });
}

// 回滚到备份版本
async function rollback() {
  const backup = getBackupPath();
  if (!fs.existsSync(backup)) {
    return { ok: false, error: '没有可用的备份' };
  }
  fs.copyFileSync(backup, getGiteaPath());
  // 只 copy 文件不回写版本号的话，「检查更新」会拿升级后的版本号去比当前二进制，
  // 永远报「无更新」，用户再也找不到回滚入口。探测一次真实版本并落 store。
  let version = null;
  try { version = await detectInstalledVersion(); } catch { /* 探测失败保留 store 原值 */ }
  return { ok: true, restored: getGiteaPath(), version: version || getInstalledVersion() };
}

async function useLocalFile(srcPath) {
  if (!fs.existsSync(srcPath)) {
    return { ok: false, error: '文件不存在：' + srcPath };
  }
  const stat = fs.statSync(srcPath);
  if (stat.size < MIN_SIZE) {
    return { ok: false, error: `文件太小 (${(stat.size/1024/1024).toFixed(1)} MB)，疑似不是 Gitea 二进制` };
  }
  fs.mkdirSync(getResourceDir(), { recursive: true });
  // 备份原文件
  if (fs.existsSync(getGiteaPath())) {
    try { fs.copyFileSync(getGiteaPath(), getBackupPath()); } catch {}
  }
  fs.copyFileSync(srcPath, getGiteaPath());
  return { ok: true, path: getGiteaPath(), size: stat.size };
}

module.exports = {
  DEFAULT_VERSION,
  KNOWN_VERSIONS,
  MIRRORS,
  isInstalled,
  download,
  upgrade,
  rollback,
  useLocalFile,
  getStatus,
  getGiteaPath,
  getInstalledVersion,
  detectInstalledVersion,
  fetchLatestVersion,
  candidatePaths,
  onEvent
};