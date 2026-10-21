// scripts/prebuild.js — 构建时钩子
//
// 在 npm run build 之前尝试把 Gitea + PostgreSQL 二进制拉到 resources/
// 网络不通时优雅跳过（运行时下载器兜底），不阻塞构建

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { spawn } = require('child_process');
const { URL } = require('url');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const RESOURCES = path.join(ROOT, 'resources');
const GITEA_TARGET = path.join(RESOURCES, 'gitea.exe');
const PG_DIR = path.join(RESOURCES, 'pgsql');    // PG 解压后根目录
const PG_EXE = path.join(PG_DIR, 'bin', 'postgres.exe');

const MIN_GITEA_SIZE = 50 * 1024 * 1024;
const MIN_PG_SIZE = 100 * 1024 * 1024;            // 单个 postgres.exe > 1MB，整个 pgsql/ > 100MB
const TIMEOUT_MS = 6000;
const PER_URL_BUDGET = 8000;

const GITEA_URLS = [
  'https://github.com/go-gitea/gitea/releases/download/v1.24.0/gitea-1.24.0-windows-4.0-amd64.exe',
  'https://github.com/go-gitea/gitea/releases/download/v1.23.0/gitea-1.23.0-windows-4.0-amd64.exe',
  'https://github.com/go-gitea/gitea/releases/download/v1.22.0/gitea-1.22.0-windows-4.0-amd64.exe',
  'https://dl.gitea.com/gitea/1.24.0/gitea-1.24.0-windows-4.0-amd64.exe',
  'https://registry.npmmirror.com/-/binary/gitea/1.24.0/gitea-1.24.0-windows-4.0-amd64.exe'
];

const PG_URLS = [
  'https://get.enterprisedb.com/postgresql/postgresql-16.4-1-windows-x64-binaries.zip',
  'https://get.postgresql.org/postgresql/v16.4/postgresql-16.4-1-windows-x64-binaries.zip'
];

function tryUrl(url, target, minSize) {
  return new Promise(resolve => {
    let resolved = false;
    const settle = (r) => { if (!resolved) { resolved = true; resolve(r); } };
    const mod = url.startsWith('https') ? https : http;
    let u;
    try { u = new URL(url); } catch (e) { return settle({ ok: false, error: 'bad URL' }); }
    const timer = setTimeout(() => settle({ ok: false, error: 'budget exceeded' }), PER_URL_BUDGET);
    const req = mod.get(u, {
      timeout: TIMEOUT_MS,
      headers: { 'User-Agent': 'WinGitServer-Bundler/1.2' }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        clearTimeout(timer);
        res.resume();
        return settle(tryUrl(res.headers.location, target, minSize));
      }
      if (res.statusCode !== 200) {
        res.resume();
        clearTimeout(timer);
        return settle({ ok: false, error: `HTTP ${res.statusCode}` });
      }
      const total = parseInt(res.headers['content-length'] || '0', 10);
      if (total < minSize) {
        res.resume();
        clearTimeout(timer);
        return settle({ ok: false, error: `too small (${(total/1024/1024).toFixed(1)}MB)` });
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const file = fs.createWriteStream(target);
      let downloaded = 0;
      res.on('data', chunk => {
        downloaded += chunk.length;
        process.stdout.write(`\r  ${(downloaded/1024/1024).toFixed(1)}MB / ${(total/1024/1024).toFixed(1)}MB`);
      });
      res.pipe(file);
      file.on('finish', () => file.close(() => { clearTimeout(timer); settle({ ok: true, size: downloaded }); }));
      file.on('error', (e) => { try { fs.unlinkSync(target); } catch {} clearTimeout(timer); settle({ ok: false, error: e.message }); });
    });
    req.on('timeout', () => { req.destroy(); clearTimeout(timer); settle({ ok: false, error: 'timeout' }); });
    req.on('error', (e) => { clearTimeout(timer); settle({ ok: false, error: e.message }); });
  });
}

function isGiteaInstalled() {
  return fs.existsSync(GITEA_TARGET) && fs.statSync(GITEA_TARGET).size > MIN_GITEA_SIZE;
}

function isPgInstalled() {
  if (!fs.existsSync(PG_EXE)) return false;
  try {
    const stat = fs.statSync(PG_EXE);
    return stat.size > 1024 * 1024;
  } catch { return false; }
}

// 解压 PG zip 到 pgsql/（用 PowerShell Expand-Archive，Windows 平台）
async function extractPg(zipPath) {
  return new Promise(resolve => {
    const extractRoot = path.join(os.tmpdir(), 'wgs-pg-prebuild-' + Date.now());
    const ps = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive',
      '-Command', `Expand-Archive -Path '${zipPath}' -DestinationPath '${extractRoot}' -Force`
    ], { timeout: 180000 });
    let err = '';
    ps.stderr.on('data', d => { err += d.toString(); });
    ps.on('exit', (code) => {
      if (code !== 0) return resolve({ ok: false, error: err || `exit ${code}` });
      // 找 pgsql 子目录
      function findDir(p, name) {
        if (!fs.existsSync(p)) return null;
        const items = fs.readdirSync(p, { withFileTypes: true });
        for (const it of items) {
          const full = path.join(p, it.name);
          if (it.isDirectory()) {
            if (it.name === name) return full;
            const found = findDir(full, name);
            if (found) return found;
          }
        }
        return null;
      }
      const found = findDir(extractRoot, 'pgsql');
      if (!found) return resolve({ ok: false, error: '解压后找不到 pgsql 目录' });
      try {
        try { fs.rmSync(PG_DIR, { recursive: true, force: true }); } catch {}
        fs.renameSync(found, PG_DIR);
        try { fs.rmSync(extractRoot, { recursive: true, force: true }); } catch {}
        try { fs.unlinkSync(zipPath); } catch {}
        resolve({ ok: true });
      } catch (e) {
        resolve({ ok: false, error: e.message });
      }
    });
    ps.on('error', e => resolve({ ok: false, error: e.message }));
  });
}

async function tryGitea() {
  if (isGiteaInstalled()) {
    const mb = (fs.statSync(GITEA_TARGET).size / 1024 / 1024).toFixed(1);
    console.log(`  ✔ Gitea 已存在 (${mb}MB)`);
    return true;
  }
  console.log('  ▸ 下载 Gitea...');
  for (const url of GITEA_URLS) {
    process.stdout.write(`    ${new URL(url).hostname} ... `);
    const r = await tryUrl(url, GITEA_TARGET, MIN_GITEA_SIZE);
    if (r.ok) {
      console.log(` ✔ ${(r.size/1024/1024).toFixed(1)}MB`);
      return true;
    }
    console.log(` ✗ ${r.error}`);
  }
  return false;
}

async function tryPg() {
  if (isPgInstalled()) {
    const mb = (fs.statSync(PG_EXE).size / 1024 / 1024).toFixed(1);
    console.log(`  ✔ PostgreSQL 已存在 (postgres.exe ${mb}MB)`);
    return true;
  }
  console.log('  ▸ 下载 PostgreSQL...');
  fs.mkdirSync(RESOURCES, { recursive: true });
  const zipPath = path.join(os.tmpdir(), 'wgs-pg-prebuild-' + Date.now() + '.zip');
  for (const url of PG_URLS) {
    process.stdout.write(`    ${new URL(url).hostname} ... `);
    const r = await tryUrl(url, zipPath, MIN_PG_SIZE);
    if (r.ok) {
      console.log(` ✔ ${(r.size/1024/1024).toFixed(1)}MB（解压中...）`);
      const x = await extractPg(zipPath);
      if (x.ok) {
        const mb = (fs.statSync(PG_EXE).size / 1024 / 1024).toFixed(1);
        console.log(`  ✔ PostgreSQL 解压完成 (postgres.exe ${mb}MB)`);
        return true;
      }
      console.log(`  ✗ 解压失败：${x.error}`);
      return false;
    }
    console.log(` ✗ ${r.error}`);
  }
  return false;
}

async function main() {
  if (process.env.SKIP_PREBUILD === '1') {
    console.log('▸ prebuild: SKIP_PREBUILD=1，跳过');
    return;
  }
  if (process.env.WINGIT_BUNDLE_DISABLE === '1') {
    console.log('▸ prebuild: WINGIT_BUNDLE_DISABLE=1，跳过二进制打包');
    return;
  }

  const wantGitea = process.env.WINGIT_BUNDLE_GITEA !== '0';
  const wantPg    = process.env.WINGIT_BUNDLE_PG    !== '0';

  console.log('▸ prebuild: 尝试下载并解压 Gitea + PostgreSQL 以便打进安装包');
  console.log(`  （gitea=${wantGitea ? 'yes' : 'no'}, pg=${wantPg ? 'yes' : 'no'}；网络不通时会自动跳过）`);

  // 全局预算：Gitea ~40s + PG ~80s（PG 文件更大）
  const start = Date.now();
  const GITEA_BUDGET = 40000;
  const PG_BUDGET    = 90000;

  if (wantGitea) {
    const left = GITEA_BUDGET - (Date.now() - start);
    if (left <= 0) console.log('  ✗ 全局预算耗尽，跳过 Gitea');
    else {
      const ok = await tryGitea();
      if (!ok) console.log('  ⚠ Gitea 未拉到（运行时下载器兜底）');
    }
  }

  if (wantPg) {
    const left = PG_BUDGET - (Date.now() - start);
    if (left <= 0) console.log('  ✗ 全局预算耗尽，跳过 PostgreSQL');
    else {
      const ok = await tryPg();
      if (!ok) console.log('  ⚠ PostgreSQL 未拉到（运行时下载器兜底）');
    }
  }

  if (!isGiteaInstalled() && !isPgInstalled()) {
    console.log('\n⚠ 全部未拉到。NSIS 安装包将不含 Gitea/PG 二进制，');
    console.log('  用户首次启动应用时由内置下载器从镜像源拉取。');
  } else if (isGiteaInstalled() && isPgInstalled()) {
    console.log('\n✔ Gitea + PostgreSQL 都已就绪，将被打进 NSIS');
  } else if (isGiteaInstalled()) {
    console.log('\n⚠ Gitea 已就绪；PostgreSQL 缺失（运行时下载）');
  } else {
    console.log('\n⚠ PostgreSQL 已就绪；Gitea 缺失（运行时下载）');
  }
}

const HARD_TIMEOUT = setTimeout(() => {
  console.error('\n✗ prebuild hard timeout，强制退出');
  process.exit(0);
}, 180000);

main().catch(e => {
  console.error('prebuild error:', e.message);
}).finally(() => clearTimeout(HARD_TIMEOUT));