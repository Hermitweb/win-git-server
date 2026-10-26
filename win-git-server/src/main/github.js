// src/main/github.js — GitHub 账号登录（PAT）+ 仓库管理 + 带凭据的镜像
//
// 为什么用 PAT 而不是 OAuth：
//   OAuth 需要先去 GitHub 注册一个 OAuth App（client secret），对自托管工具是额外门槛；
//   PAT 粘贴即用，权限由用户在生成 Token 时自行勾选，随时可撤销。
// Token 与 pgPassword 等同级敏感字段，走 secret-store 加密存盘（WINGIT_ENCRYPT=1 时）。
//
// 所有 GitHub API 请求都在主进程发起（渲染进程 CSP 不允许外联），
// Token 永远不过 preload 暴露给渲染层。
//
// 错误约定：内部函数一律返回结果对象（{ ok, error, kind, status, ... }），
// 不向调用方抛带自定义属性的 Error——网络故障 / 401 / 权限不足靠 kind 和 status 区分。

const store = require('./store');
const gitea = require('./gitea');

const API = 'https://api.github.com';
const TIMEOUT_MS = 15000;

// 测试注入点：tests/github.test.js 用假 fetch 替换，离线跑全流程
let _fetch = require('node-fetch');
function _setFetch(f) { _fetch = f; }

function ghHeaders(token) {
  return {
    'Authorization': `Bearer ${token}`,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'WinGitServer'
  };
}

/**
 * 统一请求：15s 超时、JSON 解析、网络错误不抛。
 * @param {string} token
 * @param {string} path
 * @param {{ method?: string, body?: object }} [opts]
 * @returns {Promise<{ ok: boolean, status: number, data: object|null,
 *                     headers: { get: (name: string) => string|null },
 *                     kind?: 'network', error?: string }>}
 */
async function ghReq(token, path, opts = {}) {
  const { method = 'GET', body } = opts || {};
  let res;
  try {
    res = await _fetch(`${API}${path}`, {
      method,
      headers: ghHeaders(token),
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (e) {
    return {
      ok: false, status: 0, data: null, headers: { get: () => null },
      kind: 'network',
      error: e.name === 'TimeoutError' ? '请求 GitHub 超时，请检查网络' : `网络错误：${e.message}`
    };
  }
  let data = null;
  try { data = await res.json(); } catch { /* 204 等无 body 响应 */ }
  return { ok: res.ok, status: res.status, data, headers: res.headers };
}

function friendlyError(status, data) {
  const msg = (data && data.message) || '';
  if (status === 401) return 'Token 无效或已过期，请重新登录';
  if (status === 403) {
    if (/rate limit/i.test(msg)) return 'GitHub API 速率已超限，请稍后再试';
    return `GitHub 拒绝了请求（权限不足）：${msg || status}`;
  }
  if (status === 404) return '仓库不存在（可能已被删除，或 Token 无权访问）';
  if (status === 422) return `GitHub 校验失败：${msg || '参数不合法（常见：同名仓库已存在）'}`;
  return `GitHub 返回 ${status}：${msg}`;
}

async function fetchAvatarData(avatarUrl) {
  try {
    const res = await _fetch(`${avatarUrl}&s=64`, {
      headers: { 'User-Agent': 'WinGitServer' },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!res.ok) return '';
    const buf = Buffer.from(await res.arrayBuffer());
    return `data:${res.headers.get('content-type') || 'image/png'};base64,${buf.toString('base64')}`;
  } catch { return ''; }
}

/**
 * 把 token 换成账号信息（login / status 共用）。
 * @returns {Promise<{ ok: boolean, user?: object, status?: number, kind?: 'network', error?: string }>}
 */
async function fetchUser(token) {
  const r = await ghReq(token, '/user');
  if (r.kind === 'network') return { ok: false, kind: r.kind, error: r.error };
  if (!r.ok) return { ok: false, status: r.status, error: friendlyError(r.status, r.data) };
  const u = r.data;
  // PAT 的权限范围在响应头 x-oauth-scopes（逗号分隔；fine-grained token 此头为空）
  const scopes = String(r.headers.get('x-oauth-scopes') || '')
    .split(',').map(s => s.trim()).filter(Boolean);
  return {
    ok: true,
    user: {
      login: u.login,
      name: u.name || u.login,
      avatarUrl: u.avatar_url,
      // 头像转 data URL：渲染层 CSP 的 img-src 不放行外域，主进程拉回来转 base64
      avatarData: await fetchAvatarData(u.avatar_url),
      publicRepos: u.public_repos,
      scopes
    }
  };
}

/** 登录：验证 Token 并保存 */
async function login(rawToken) {
  const token = String(rawToken || '').trim();
  if (!token) return { ok: false, error: '请粘贴 GitHub Personal Access Token' };
  if (!/^(ghp|gho|ghu|ghs|github_pat)_/.test(token)) {
    return { ok: false, error: '不像 GitHub Token（应以 ghp_ / github_pat_ 等开头），请到 github.com/settings/tokens 生成' };
  }
  const r = await fetchUser(token);
  if (!r.ok) return { ok: false, error: r.error };
  store.set('githubToken', token);
  store.set('githubUser', JSON.stringify({ ...r.user, updatedAt: new Date().toISOString() }));
  return { ok: true, user: r.user };
}

/**
 * 当前登录状态。
 * 网络不通时不把用户"登出"——回退到本地缓存的账号信息并标记 unverified。
 */
async function status() {
  const token = store.get('githubToken');
  if (!token) return { ok: true, loggedIn: false };
  let cached = null;
  try { cached = JSON.parse(store.get('githubUser') || 'null'); } catch { /* 忽略坏数据 */ }
  const r = await fetchUser(token);
  if (r.ok) return { ok: true, loggedIn: true, user: r.user, fresh: true };
  if (r.kind === 'network') return { ok: true, loggedIn: true, user: cached, unverified: true };
  if (r.status === 401) return { ok: true, loggedIn: false, expired: true, user: cached };
  return { ok: false, error: r.error, user: cached };
}

/** 登出：清空本地凭据 */
function logout() {
  store.set('githubToken', '');
  store.set('githubUser', '');
  return { ok: true };
}

// 压缩成渲染层要用的精简仓库对象
function slimRepo(r) {
  return {
    fullName: r.full_name,
    name: r.name,
    private: !!r.private,
    description: r.description || '',
    language: r.language || '',
    stars: r.stargazers_count || 0,
    pushedAt: r.pushed_at || r.updated_at || '',
    htmlUrl: r.html_url,
    cloneUrl: r.clone_url,
    permissions: { push: !!(r.permissions && r.permissions.push), admin: !!(r.permissions && r.permissions.admin) }
  };
}

/**
 * 列出账号可见的仓库（按最近推送排序，分页）。
 * @param {{ page?: number, perPage?: number }} [opts]
 */
async function listRepos(opts = {}) {
  const token = store.get('githubToken');
  if (!token) return { ok: false, error: '尚未登录 GitHub' };
  let { page = 1, perPage = 30 } = opts || {};
  page = Math.max(1, parseInt(page, 10) || 1);
  perPage = Math.min(100, Math.max(1, parseInt(perPage, 10) || 30));
  const r = await ghReq(token,
    `/user/repos?sort=pushed&direction=desc&per_page=${perPage}&page=${page}` +
    `&affiliation=owner,collaborator,organization_member`);
  if (r.kind === 'network') return { ok: false, error: r.error };
  if (!r.ok) return { ok: false, error: friendlyError(r.status, r.data) };
  const link = String(r.headers.get('link') || '');
  const hasMore = /rel="next"/.test(link);
  return { ok: true, page, repos: (r.data || []).map(slimRepo), hasMore };
}

/**
 * 在 GitHub 上新建仓库。
 * @param {{ name?: string, isPrivate?: boolean, description?: string, autoInit?: boolean }} [p]
 */
async function createRepo(p = {}) {
  const token = store.get('githubToken');
  if (!token) return { ok: false, error: '尚未登录 GitHub' };
  const { name: rawName = '', isPrivate = true, description = '', autoInit = false } = p || {};
  const name = String(rawName).trim();
  if (!name) return { ok: false, error: '请填写仓库名' };
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(name)) {
    return { ok: false, error: '仓库名只能包含字母、数字、点、下划线和连字符' };
  }
  const r = await ghReq(token, '/user/repos', {
    method: 'POST',
    body: { name, private: !!isPrivate, description: String(description || ''), auto_init: !!autoInit }
  });
  if (r.kind === 'network') return { ok: false, error: r.error };
  if (!r.ok) return { ok: false, error: friendlyError(r.status, r.data) };
  return { ok: true, repo: slimRepo(r.data) };
}

/**
 * 删除 GitHub 仓库（危险操作，需要 delete_repo 权限；UI 层负责二次确认）。
 * @param {string} fullName owner/repo
 */
async function deleteRepo(fullName) {
  const token = store.get('githubToken');
  if (!token) return { ok: false, error: '尚未登录 GitHub' };
  if (!/^[^/\s]+\/[^/\s]+$/.test(fullName)) return { ok: false, error: '仓库全名格式应为 owner/repo' };
  const r = await ghReq(token, `/repos/${fullName}`, { method: 'DELETE' });
  if (r.kind === 'network') return { ok: false, error: r.error };
  if (!r.ok) {
    // 404 之外的删除失败基本都是权限问题（缺 delete_repo / 非管理员）
    if (r.status === 403) return { ok: false, error: 'Token 权限不足：删除仓库需要 delete_repo 权限（及仓库管理员身份），请重新生成 Token' };
    return { ok: false, error: friendlyError(r.status, r.data) };
  }
  return { ok: true };
}

// ============== 镜像（走内网 Gitea，自动带上 GitHub 凭据） ==============

/**
 * Gitea 本地 API 调用（服务没起时返回 kind:'gitea-down'，不抛）。
 * @returns {Promise<{ ok: boolean, status: number, data: object|null, kind?: 'gitea-down'|'network', error?: string }>}
 */
async function giteaReq(method, path, body) {
  if (!gitea.isRunning()) {
    return { ok: false, status: 0, data: null, kind: 'gitea-down', error: '内网 Gitea 未启动，请先在仪表盘启动服务' };
  }
  let res;
  try {
    res = await _fetch(`http://127.0.0.1:${store.get('giteaPort')}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `token ${store.get('giteaApiToken')}`
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (e) {
    return { ok: false, status: 0, data: null, kind: 'network', error: `内网请求失败：${e.message}` };
  }
  let data = null;
  try { data = await res.json(); } catch { /* 忽略非 JSON */ }
  return { ok: res.ok, status: res.status, data };
}

function giteaFail(r) {
  const msg = (r.data && (r.data.message || JSON.stringify(r.data))) || `HTTP ${r.status}`;
  return { ok: false, error: r.error || `内网 Gitea 请求失败：${msg}` };
}

/**
 * 从 GitHub 拉取镜像到内网（私有仓库也支持：migrate 带 auth_token）。
 * @param {{ cloneUrl?: string, name?: string, isPrivate?: boolean }} [p]
 */
async function mirrorPull(p = {}) {
  const { cloneUrl = '', name = '', isPrivate = true } = p || {};
  if (!cloneUrl) return { ok: false, error: '缺少仓库地址' };
  const body = {
    clone_addr: cloneUrl,
    repo_name: name || undefined,
    mirror: true,
    mirror_interval: '10m',
    private: !!isPrivate
  };
  const token = store.get('githubToken');
  if (token) body.auth_token = token;   // 私有仓库必须带凭据，否则 Gitea 迁移时 404
  const r = await giteaReq('POST', '/api/v1/repos/migrate', body);
  if (!r.ok) return giteaFail(r);
  return { ok: true, repo: r.data && r.data.full_name };
}

/**
 * 推送到 GitHub：确保内网有同名私有仓库 → 挂一条推送镜像。
 * GitHub 目标仓库不存在时 Gitea 推送会失败——先在这里把它建出来（需要 repo 权限）。
 * @param {{ fullName?: string }} [p] GitHub 仓库全名 owner/repo
 */
async function mirrorPush(p = {}) {
  const fullName = String((p && p.fullName) || '').trim();
  const token = store.get('githubToken');
  if (!token) return { ok: false, error: '尚未登录 GitHub' };
  if (!/^[^/\s]+\/[^/\s]+$/.test(fullName)) return { ok: false, error: '仓库全名格式应为 owner/repo' };
  // 失败要快：Gitea 没起就别去打 GitHub（否则建出一堆半成品远程仓库）
  const preflight = await giteaReq('GET', '/api/v1/version');
  if (preflight.kind === 'gitea-down' || preflight.kind === 'network') return giteaFail(preflight);

  const localName = fullName.split('/')[1];

  // 1. GitHub 侧确保目标仓库存在（无 auto_init：纯空仓库，等推送填内容）
  const gr = await ghReq(token, `/repos/${fullName}`);
  if (gr.kind === 'network') return { ok: false, error: gr.error };
  if (gr.status === 404) {
    const cr = await ghReq(token, '/user/repos', {
      method: 'POST',
      body: { name: localName, private: true, auto_init: false }
    });
    if (!cr.ok) return { ok: false, error: `GitHub 建仓库失败：${friendlyError(cr.status, cr.data)}` };
  } else if (!gr.ok) {
    return { ok: false, error: friendlyError(gr.status, gr.data) };
  }

  // 2. 内网侧确保同名仓库存在（存在即复用，409/422 都当作已存在）
  const owner = store.get('adminUser');
  const cr2 = await giteaReq('POST', '/api/v1/user/repos', { name: localName, private: true });
  if (!cr2.ok && ![409, 422].includes(cr2.status)) return giteaFail(cr2);

  // 3. 挂推送镜像（凭据嵌在地址里，Gitea 推送时用它认证 GitHub）
  const remote = `https://x-access-token:${token}@github.com/${fullName}.git`;
  const mr = await giteaReq('POST', `/api/v1/repos/${owner}/${localName}/push_mirrors`, {
    interval: '8h',
    remote_address: remote,
    sync_on_commit: true,
    push_update: true
  });
  if (!mr.ok) return giteaFail(mr);
  return { ok: true, local: `${owner}/${localName}`, remote: `https://github.com/${fullName}` };
}

/**
 * 手动镜像用：给 github.com 的推送地址嵌入凭据（x-access-token:TOKEN）。
 * 目标不是 github.com、或未登录时原样返回。Token 只在主进程拼接，不进渲染层。
 */
function authUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!/^https:\/\/github\.com\//.test(url)) return url;
  const token = store.get('githubToken');
  if (!token) return url;
  return url.replace(/^https:\/\//, `https://x-access-token:${token}@`);
}

module.exports = {
  login, status, logout,
  listRepos, createRepo, deleteRepo,
  mirrorPull, mirrorPush, authUrl,
  _setFetch
};
