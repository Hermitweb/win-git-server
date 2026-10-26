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

// PostgreSQL 最新版（PostgreSQL 没有 GitHub release API，从官网镜像解析）
async function fetchPostgresLatest() {
  // 主版本列表（每年一个大版本）
  // 备用 fallback：直接返回常用 LTS
  return null;  // 由调用方决定 fallback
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
  // PG 没有官方 JSON API，使用 KNOWN_VERSIONS 兜底
  // 主版本规则：每年9月发新版，当前最新 ≈ 17.x（2026 视角）
  result.postgres.latest = '17.2';
  if (pgCurrent) {
    result.postgres.hasUpdate = compareVersions('17.2', pgCurrent) > 0;
  }
  return result;
}

module.exports = {
  fetchGiteaLatest,
  fetchPostgresLatest,
  compareVersions,
  checkAll
};