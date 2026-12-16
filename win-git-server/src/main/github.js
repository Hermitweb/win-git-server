// src/main/github.js — GitHub 账号登录（PAT / OAuth App / GitHub App）+ 仓库管理 + 带凭据的镜像
//
// 三态接入（2026-11 起）：
//   PAT        —— 粘贴即用，权限用户自选（原方案，保留）
//   OAuth App  —— 授权码 + 回环回调换长效 token（github-oauth.js 负责换 token，本模块负责验证落盘）
//   GitHub App —— App ID + 私钥 → JWT → 铸 1h 安装令牌（细粒度权限、短时效、独立于用户）
//
// 统一凭据槽：githubToken 存 PAT 或 OAuth 长效 token；GitHub App 模式的安装令牌是短时效的，
// 不落盘——由 resolveToken() 在每次镜像操作前按需铸造并缓存（55 分钟）。
//
// 所有 GitHub API 请求都在主进程发起（渲染进程 CSP 不允许外联），
// Token / 私钥永远不过 preload 暴露给渲染层。
//
// 错误约定：内部函数一律返回结果对象（{ ok, error, kind, status, ... }），
// 不向调用方抛带自定义属性的 Error——网络故障 / 401 / 权限不足靠 kind 和 status 区分。

const crypto = require('crypto');
const store = require('./store');
const gitea = require('./gitea');

const API = 'https://api.github.com';
const TIMEOUT_MS = 15000;

// 测试注入点：tests/github.test.js 用假 fetch 替换，离线跑全流程
let _fetch = require('./proxy-fetch');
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
  // 网络 / SSL 抖动（企业网络、代理、跨境链路）会让单次请求失败——登录、状态刷新、
  // 仓库列表都走这里。重试 3 次再报错；4xx 不重试（凭据 / 权限问题重试无用）。
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let res;
    try {
      res = await _fetch(`${API}${path}`, {
        method,
        headers: ghHeaders(token),
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
    } catch (e) {
      lastErr = e;
      if (attempt < 3) { await new Promise(r => setTimeout(r, attempt * 500)); continue; }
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
  return { ok: false, status: 0, data: null, headers: { get: () => null }, kind: 'network', error: `网络错误：${(lastErr && lastErr.message) || '未知'}` };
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

/** 登录：验证 Token 并保存（PAT 与 OAuth 长效 token 共用；gho_ 开头的 OAuth token 也过这条正则） */
async function login(rawToken) {
  const token = String(rawToken || '').trim();
  if (!token) return { ok: false, error: '请粘贴 GitHub Personal Access Token' };
  if (!/^(ghp|gho|ghu|ghs|github_pat)_/.test(token)) {
    return { ok: false, error: '不像 GitHub Token（应以 ghp_ / gho_ / github_pat_ 等开头），请到 github.com/settings/tokens 生成' };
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
 * GitHub App 模式：安装令牌查不了 /user（属机器身份），直接报已连接 + 本地缓存展示。
 */
async function status() {
  if (store.get('githubAuthMode') === 'app') {
    const configured = !!(store.get('githubAppId') && store.get('githubAppPrivateKey') && store.get('githubAppInstallationId'));
    let cached = null;
    try { cached = JSON.parse(store.get('githubUser') || 'null'); } catch { /* 忽略坏数据 */ }
    return {
      ok: true, loggedIn: configured, appMode: configured,
      user: cached || { login: 'GitHub App 安装', name: 'GitHub App（细粒度权限）', avatarData: '' },
      unverified: true
    };
  }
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

// ============== GitHub App（App ID + 私钥 → JWT → 安装令牌） ==============

// 安装令牌内存缓存（短时效不落盘）：{ token, expiresAt }
let _appTokenCache = null;

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// JWT 签名默认走 Node 内置 crypto（RS256）；测试用 _setJwtSign 注入替身，
// 仓库里因此不需要生成任何真实 RSA 密钥
let _jwtSign = (data, key) => crypto.createSign('RSA-SHA256').update(data).sign(key, 'base64');
function _setJwtSign(f) { _jwtSign = f; }

/**
 * 用 App 私钥（PEM）签出 GitHub App JWT（RS256，有效期 9 分钟）。
 * 私钥兼容用户直接从 .pem 复制出的字面 \n 转义。
 * @returns {string|null} JWT；私钥缺失/格式非法返回 null
 */
function appJwt(appId, rawKey) {
  const key = String(rawKey || '').trim().replace(/\\n/g, '\n');
  if (!key || !key.includes('-----BEGIN')) return null;
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
  try {
    const sig = _jwtSign(`${header}.${payload}`, key);
    return `${header}.${payload}.${b64url(Buffer.from(sig, 'base64'))}`;
  } catch {
    return null;   // 私钥格式不对（截断/缺头尾）由调用方给可读错误
  }
}

/**
 * 列出该 GitHub App 可安装到的账号/组织（用 JWT 调 /app/installations，不落盘）。
 * UI 流程：粘贴 App ID + 私钥 → 验证 → 选 installation → 保存。
 */
async function appListInstallations(p = {}) {
  const appId = String(p.appId || store.get('githubAppId') || '').trim();
  const privateKey = String(p.privateKey != null ? p.privateKey : store.get('githubAppPrivateKey'));
  if (!appId || !privateKey) return { ok: false, error: '请先填写 App ID 和私钥（.pem 全文）' };
  const jwt = appJwt(appId, privateKey);
  if (!jwt) return { ok: false, error: '私钥格式不对：请粘贴 .pem 全文（含 -----BEGIN/-----END 行）' };
  const r = await ghReq(jwt, '/app/installations?per_page=100');
  if (r.kind === 'network') return { ok: false, error: r.error };
  if (!r.ok) {
    if (r.status === 401) return { ok: false, error: 'JWT 被 GitHub 拒绝：私钥与 App ID 不匹配，或私钥已作废' };
    return { ok: false, error: friendlyError(r.status, r.data) };
  }
  const list = (r.data || []).map(x => ({
    id: String(x.id),
    account: (x.account && x.account.login) || `installation ${x.id}`,
    target: x.target_type || '',
    suspended: !!x.suspended,
    permissions: Object.keys(x.permissions || {})
  }));
  return { ok: true, installations: list.filter(x => !x.suspended) };
}

/** 保存 GitHub App 凭据与选定的 installation（AppId/私钥经 SECRET_FIELDS 加密落盘） */
async function appSave(p = {}) {
  const appId = String(p.appId || '').trim();
  const privateKey = String(p.privateKey || '').trim();
  const installationId = String(p.installationId || '').trim();
  if (!appId) return { ok: false, error: '请填写 App ID（App 设置页 → About 里的数字）' };
  if (!privateKey.includes('-----BEGIN')) return { ok: false, error: '请粘贴私钥 .pem 全文（含 -----BEGIN/-----END 行）' };
  if (!installationId) return { ok: false, error: '请先「验证」并选择要使用的安装（账号/组织）' };
  const jwt = appJwt(appId, privateKey);
  if (!jwt) return { ok: false, error: '私钥格式不对，无法签出 JWT' };
  // 保存前实测一次令牌铸造，避免存进一对永远用不了的凭据
  const mint = await mintInstallationToken(appId, privateKey, installationId);
  if (!mint.ok) return { ok: false, error: `安装令牌铸造失败：${mint.error}` };
  store.set('githubAppId', appId);
  store.set('githubAppPrivateKey', privateKey);
  store.set('githubAppInstallationId', installationId);
  return { ok: true, account: mint.account };
}

/** 为指定 installation 铸造 1 小时安装令牌 */
async function mintInstallationToken(appId, privateKey, installationId) {
  const jwt = appJwt(appId, privateKey);
  if (!jwt) return { ok: false, error: '私钥格式不对' };
  const r = await ghReq(jwt, `/app/installations/${installationId}/access_tokens`, { method: 'POST', body: {} });
  if (r.kind === 'network') return { ok: false, error: r.error };
  if (!r.ok) {
    if (r.status === 404) return { ok: false, error: '安装不存在（可能已被卸载），请重新验证并选择' };
    if (r.status === 401) return { ok: false, error: 'JWT 被拒绝：私钥与 App ID 不匹配' };
    return { ok: false, error: friendlyError(r.status, r.data) };
  }
  return {
    ok: true,
    token: r.data.token,
    expiresAt: Date.parse(r.data.expires_at || '') || (Date.now() + 55 * 60 * 1000),
    account: r.data.repository_selection || ''
  };
}

/**
 * 解析当前应使用的 GitHub 凭据（镜像管线统一入口）：
 *   authMode = 'app' → GitHub App 安装令牌（按需铸造，提前 5 分钟续期）
 *   其他（pat / oauth）→ store.githubToken
 * @returns {Promise<{ ok: boolean, token?: string, error?: string }>}
 * 失败不再静默：铸造失败的原因（私钥作废/安装被卸载）原样带回给调用方给可读错误。
 */
async function resolveToken() {
  if (store.get('githubAuthMode') === 'app') {
    const appId = store.get('githubAppId');
    const key = store.get('githubAppPrivateKey');
    const inst = store.get('githubAppInstallationId');
    if (!appId || !key || !inst) {
      return { ok: false, error: 'GitHub App 未配置完整（缺 App ID / 私钥 / 安装位置），到 GitHub 页签补全或切回 PAT 模式' };
    }
    const cacheKey = `${appId}/${inst}`;
    if (_appTokenCache && _appTokenCache.key === cacheKey &&
        _appTokenCache.expiresAt > Date.now() + 5 * 60 * 1000) {
      return { ok: true, token: _appTokenCache.token };
    }
    const mint = await mintInstallationToken(appId, key, inst);
    if (!mint.ok) {
      _appTokenCache = null;   // 失效缓存不能留着——下次重铸
      console.warn('[github] GitHub App 安装令牌铸造失败：', mint.error);
      return { ok: false, error: `GitHub App 令牌铸造失败：${mint.error}` };
    }
    _appTokenCache = { key: cacheKey, token: mint.token, expiresAt: mint.expiresAt };
    return { ok: true, token: mint.token };
  }
  const t = store.get('githubToken');
  return t ? { ok: true, token: t } : { ok: false, error: '尚未登录 GitHub' };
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
 * 列出可见仓库（按最近推送排序，分页）。
 * PAT/OAuth：/user/repos（含协作与组织仓库）；GitHub App：/installation/repositories（细粒度授权的仓库）。
 * @param {{ page?: number, perPage?: number }} [opts]
 */
async function listRepos(opts = {}) {
  let { page = 1, perPage = 30 } = opts || {};
  page = Math.max(1, parseInt(page, 10) || 1);
  perPage = Math.min(100, Math.max(1, parseInt(perPage, 10) || 30));
  const rt = await resolveToken();
  if (!rt.ok) return { ok: false, error: rt.error };
  const token = rt.token;
  let path;
  if (store.get('githubAuthMode') === 'app') {
    path = `/installation/repositories?sort=pushed&direction=desc&per_page=${perPage}&page=${page}`;
  } else {
    path = `/user/repos?sort=pushed&direction=desc&per_page=${perPage}&page=${page}` +
      `&affiliation=owner,collaborator,organization_member`;
  }
  const r = await ghReq(token, path);
  if (r.kind === 'network') return { ok: false, error: r.error };
  if (!r.ok) return { ok: false, error: friendlyError(r.status, r.data) };
  const link = String(r.headers.get('link') || '');
  const hasMore = /rel="next"/.test(link);
  // installation 端点的仓库嵌在 repositories 字段里，其余结构一致
  const raw = store.get('githubAuthMode') === 'app' ? (r.data.repositories || []) : (r.data || []);
  return { ok: true, page, repos: raw.map(slimRepo), hasMore };
}

/**
 * 在 GitHub 上新建仓库。
 * @param {{ name?: string, isPrivate?: boolean, description?: string, autoInit?: boolean }} [p]
 */
async function createRepo(p = {}) {
  const rt = await resolveToken();
  if (!rt.ok) return { ok: false, error: rt.error };
  const token = rt.token;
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

// ============== Issue / PR（供 Issue/PR 页的 GitHub 分类） ==============

/**
 * 规范化 GitHub issue / pull item 成 Issue/PR 页统一结构。
 * GitHub 的 /issues 端点会把 PR 也列出来（带 pull_request 键），调用方按需区分。
 */
function normIssue(fullName, x) {
  return {
    source: 'github',
    repo: { full_name: fullName },
    number: x.number,
    title: x.title,
    state: x.state,
    pull_request: !!x.pull_request,
    htmlUrl: x.html_url || ''
  };
}

function normPull(fullName, x) {
  return {
    source: 'github',
    repo: { full_name: fullName },
    number: x.number,
    title: x.title,
    state: x.state,
    merged: !!x.merged,
    htmlUrl: x.html_url || ''
  };
}

/**
 * 列出某个 GitHub 仓库的 Issue（含 PR，带 pull_request 标记，渲染层区分）。
 * @param {{ fullName?: string, state?: string }} [p] state: open / closed / all
 */
async function listIssues(p = {}) {
  const fullName = String(p.fullName || '').trim();
  const state = String(p.state || 'all');
  if (!/^[^/\s]+\/[^/\s]+$/.test(fullName)) return { ok: false, error: '仓库全名格式应为 owner/repo' };
  const rt = await resolveToken();
  if (!rt.ok) return { ok: false, error: rt.error };
  const r = await ghReq(rt.token, `/repos/${fullName}/issues?state=${state}&per_page=50`);
  if (r.kind === 'network') return { ok: false, error: r.error };
  if (!r.ok) return { ok: false, error: friendlyError(r.status, r.data) };
  return { ok: true, issues: (r.data || []).map(x => normIssue(fullName, x)) };
}

/** 列出某个 GitHub 仓库的 Pull Request。 */
async function listPulls(p = {}) {
  const fullName = String(p.fullName || '').trim();
  const state = String(p.state || 'all');
  if (!/^[^/\s]+\/[^/\s]+$/.test(fullName)) return { ok: false, error: '仓库全名格式应为 owner/repo' };
  const rt = await resolveToken();
  if (!rt.ok) return { ok: false, error: rt.error };
  const r = await ghReq(rt.token, `/repos/${fullName}/pulls?state=${state}&per_page=50`);
  if (r.kind === 'network') return { ok: false, error: r.error };
  if (!r.ok) return { ok: false, error: friendlyError(r.status, r.data) };
  return { ok: true, pulls: (r.data || []).map(x => normPull(fullName, x)) };
}

// ============== 镜像（走内网 Gitea，自动带上 GitHub 凭据） ==============

/**
 * Gitea 本地 API 调用（服务没起时返回 kind:'gitea-down'，不抛）。
 * @returns {Promise<{ ok: boolean, status: number, data: object|null, kind?: 'gitea-down'|'network', error?: string }>}
 */
// 本地 Gitea API 的默认超时沿用 TIMEOUT_MS；但 migrate（拉取镜像）会在 Gitea 侧
// 同步做首次克隆（从 GitHub 拉全量对象），轻松超过 15s，必须给更长的超时——
// 否则 AbortSignal 提前掐断，用户看到「内网请求失败：The operation was aborted due to timeout」。
const MIRROR_TIMEOUT_MS = 300000;   // 5 分钟，覆盖大多数仓库的首克隆

async function giteaReq(method, path, body, opts = {}) {
  if (!gitea.isRunning()) {
    return { ok: false, status: 0, data: null, kind: 'gitea-down', error: '内网 Gitea 未启动，请先在仪表盘启动服务' };
  }
  const timeoutMs = opts.timeoutMs || TIMEOUT_MS;
  let res;
  try {
    res = await _fetch(`http://127.0.0.1:${store.get('giteaPort')}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `token ${store.get('giteaApiToken')}`
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    const detail = e.name === 'TimeoutError'
      ? `内网 Gitea 请求超时（${Math.round(timeoutMs / 1000)}s）`
      : `内网请求失败：${e.message}`;
    return { ok: false, status: 0, data: null, kind: 'network', error: detail };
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
 * @param {{ cloneUrl?: string, name?: string, isPrivate?: boolean, interval?: string }} [p]
 */
async function mirrorPull(p = {}) {
  const { cloneUrl = '', name = '', isPrivate = true, interval = '' } = p || {};
  if (!cloneUrl) return { ok: false, error: '缺少仓库地址' };
  const body = {
    clone_addr: cloneUrl,
    repo_name: name || undefined,
    mirror: true,
    // 默认间隔可在「GitHub 镜像」页配置（githubPullMirrorInterval），调用方也可显式传入
    mirror_interval: String(interval || store.get('githubPullMirrorInterval') || '10m'),
    private: !!isPrivate
  };
  const rt = await resolveToken();
  const token = rt.ok ? rt.token : '';
  if (token) body.auth_token = token;   // 私有仓库必须带凭据，否则 Gitea 迁移时 404
  const r = await giteaReq('POST', '/api/v1/repos/migrate', body, { timeoutMs: MIRROR_TIMEOUT_MS });
  if (!r.ok) return giteaFail(r);
  return { ok: true, repo: r.data && r.data.full_name };
}

/**
 * 推送到 GitHub：确保内网有同名私有仓库 → 挂一条推送镜像。
 * GitHub 目标仓库不存在时 Gitea 推送会失败——先在这里把它建出来（需要 repo 权限）。
 * @param {{ fullName?: string, interval?: string }} [p] GitHub 仓库全名 owner/repo
 */
async function mirrorPush(p = {}) {
  const { fullName: fnRaw = '', interval = '' } = p || {};
  const fullName = String(fnRaw).trim();
  const rt = await resolveToken();
  if (!rt.ok) return { ok: false, error: rt.error };
  const token = rt.token;
  if (!/^[^/\s]+\/[^/\s]+$/.test(fullName)) return { ok: false, error: '仓库全名格式应为 owner/repo' };
  // 失败要快：Gitea 没起就别去打 GitHub（否则建出一堆半成品远程仓库）
  const preflight = await giteaReq('GET', '/api/v1/version');
  if (preflight.kind === 'gitea-down' || preflight.kind === 'network') return giteaFail(preflight);

  const ghOwner = fullName.split('/')[0];
  const localName = fullName.split('/')[1];

  // 1. GitHub 侧确保目标仓库存在（无 auto_init：纯空仓库，等推送填内容）
  const gr = await ghReq(token, `/repos/${fullName}`);
  if (gr.kind === 'network') return { ok: false, error: gr.error };
  if (gr.status === 404) {
    let cr = await ghReq(token, '/user/repos', {
      method: 'POST',
      body: { name: localName, private: true, auto_init: false }
    });
    if (!cr.ok && store.get('githubAuthMode') === 'app') {
      // 安装令牌没有 /user/repos 权限：组织安装可走 /orgs/{org}/repos 兜底
      cr = await ghReq(token, `/orgs/${ghOwner}/repos`, {
        method: 'POST',
        body: { name: localName, private: true, auto_init: false }
      });
    }
    if (!cr.ok) {
      const hint = store.get('githubAuthMode') === 'app'
        ? '。GitHub App 模式下个人账号安装无法自动建仓库：请先在 GitHub 手动创建该仓库，或改用 PAT / OAuth 模式'
        : '';
      return { ok: false, error: `GitHub 建仓库失败：${friendlyError(cr.status, cr.data)}${hint}` };
    }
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
    interval: String(interval || store.get('githubPushMirrorInterval') || '8h'),
    remote_address: remote,
    sync_on_commit: true,
    push_update: true
  });
  if (!mr.ok) return giteaFail(mr);
  return { ok: true, local: `${owner}/${localName}`, remote: `https://github.com/${fullName}` };
}

/**
 * 手动镜像用：给 github.com 的推送地址嵌入凭据（x-access-token:TOKEN）。
 * 目标不是 github.com、或拿不到凭据时原样返回。Token 只在主进程拼接，不进渲染层。
 */
async function authUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!/^https:\/\/github\.com\//.test(url)) return url;
  const rt = await resolveToken();
  const token = rt.ok ? rt.token : '';
  if (!token) return url;
  return url.replace(/^https:\/\//, `https://x-access-token:${token}@`);
}

module.exports = {
  login, status, logout,
  listRepos, createRepo, listIssues, listPulls,
  mirrorPull, mirrorPush, authUrl,
  resolveToken, appListInstallations, appSave, appJwt, mintInstallationToken,
  giteaReq,
  _setFetch, _setJwtSign
};
