// src/main/version-check.js — 版本检测：检查 Gitea / PostgreSQL 最新稳定版
//
// 通过 GitHub API（gitea）和 PostgreSQL 官方镜像（PG）查询最新版本
// 失败时回退到已知 KNOWN_VERSIONS 列表

const https = require('https');

const TIMEOUT_MS = 8000;
const UA = 'WinGitServer-VersionCheck/1.2';

function fetchJson(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      timeout: TIMEOUT_MS,
      headers: { 'User-Agent': UA, 'Accept': 'application/vnd.github+json', ...(options.headers || {}) }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(fetchJson(res.headers.location, options));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('超时')); });
    req.on('error', reject);
  });
}

// Gitea 最新稳定版
async function fetchGiteaLatest() {
  try {
    const j = await fetchJson('https://api.github.com/repos/go-gitea/gitea/releases/latest');
    const tag = (j.tag_name || '').replace(/^v/, '');
    return tag;
  } catch (e) {
    return null;
  }
}

// PostgreSQL 没有官方 JSON API，"最新版"直接取 pg-installer 的 KNOWN_VERSIONS 队首，
// 与实际可供下载的列表同源（写死一个数会在 PG 发新版后永远误报「无更新」）
function fetchPostgresLatest() {
  try {
    const pgInstaller = require('./pg-installer');
    return pgInstaller.KNOWN_VERSIONS[0] || null;
  } catch {
    return null;
  }
}

// 对比版本号 (semver)
function compareVersions(a, b) {
  const aParts = String(a).split('.').map(Number);
  const bParts = String(b).split('.').map(Number);
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const av = aParts[i] || 0;
    const bv = bParts[i] || 0;
    if (av > bv) return 1;
    if (av < bv) return -1;
  }
  return 0;
}

/**
 * 整体检查：返回 Gitea 与 PostgreSQL 的最新版本
 * @param {{ giteaCurrent?: string|null, pgCurrent?: string|null }} [opts]
 */
async function checkAll(opts) {
  const { giteaCurrent = null, pgCurrent = null } = opts || {};
  const result = {
    gitea: { current: giteaCurrent || null, latest: null, hasUpdate: false },
    postgres: { current: pgCurrent || null, latest: null, hasUpdate: false },
    checkedAt: new Date().toISOString()
  };
  // Gitea
  const giteaLatest = await fetchGiteaLatest();
  if (giteaLatest) {
    result.gitea.latest = giteaLatest;
    if (giteaCurrent) {
      result.gitea.hasUpdate = compareVersions(giteaLatest, giteaCurrent) > 0;
    }
  }
  // PG 没有官方 JSON API：用 pg-installer 的 KNOWN_VERSIONS 队首作为「最新可下载版」
  const pgLatest = fetchPostgresLatest();
  result.postgres.latest = pgLatest;
  if (pgCurrent && pgLatest) {
    result.postgres.hasUpdate = compareVersions(pgLatest, pgCurrent) > 0;
  }
  return result;
}

module.exports = {
  fetchGiteaLatest,
  fetchPostgresLatest,
  compareVersions,
  checkAll
};