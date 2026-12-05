// src/main/gitee.js — Gitee 账号登录（PAT / OAuth2）+ 仓库管理 + 带凭据的镜像
//
// 与 github.js 对等的 Gitee 集成。Gitee 没有 GitHub App / 细粒度安装令牌的概念，
// 所以认证只有两态：
//   PAT   —— Gitee「设置 → 私人令牌」生成，粘贴即用
//   OAuth2 —— 授权码换 access_token（gitee-oauth.js 负责换 token，本模块负责验证落盘）
//
// 两种模式最终都落在同一个凭据槽 giteeToken（不像 GitHub App 有短时效安装令牌）。
//
// 所有 Gitee API 请求都在主进程发起（渲染进程 CSP 不允许外联），
// Token 永远不过 preload 暴露给渲染层。
//
// 错误约定：内部函数一律返回结果对象（{ ok, error, kind, status, ... }），
// 不向调用方抛带自定义属性的 Error。

const store = require('./store');
const gitea = require('./gitea');

const API = 'https://gitee.com/api/v5';
const TIMEOUT_MS = 15000;

// 测试注入点：tests/gitee.test.js 用假 fetch 替换，离线跑全流程
let _fetch = require('./proxy-fetch');
function _setFetch(f) { _fetch = f; }

function geHeaders(token) {
  // Gitee API v5 接受 `Authorization: token <access_token>`（PAT 与 OAuth token 通用）
  return {
    'Authorization': `token ${token}`,
    'Accept': 'application/json',
    'User-Agent': 'WinGitServer'
  };
}

/**
 * 统一请求：15s 超时、JSON 解析、网络错误不抛。
 * @param {string} token
 * @param {string} path  以 / 开头，不含 /api/v5 前缀
 * @param {{ method?: string, body?: object }} [opts]
 */
async function geReq(token, path, opts = {}) {
  const { method = 'GET', body } = opts || {};
  let res;
  try {
    res = await _fetch(`${API}${path}`, {
      method,
      headers: geHeaders(token),
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (e) {
    return {
      ok: false, status: 0, data: null,
      kind: 'network',
      error: e.name === 'TimeoutError' ? '请求 Gitee 超时，请检查网络' : `网络错误：${e.message}`
    };
  }
  let data = null;
  try { data = await res.json(); } catch { /* 204 等无 body 响应 */ }
  return { ok: res.ok, status: res.status, data };
}

function friendlyError(status, data) {
  const msg = (data && data.message) || '';
  if (status === 401) return 'Token 无效或已过期，请重新登录';
  if (status === 403) {
    if (/rate limit/i.test(msg)) return 'Gitee API 速率已超限，请稍后再试';
    return `Gitee 拒绝了请求（权限不足）：${msg || status}`;
  }
  if (status === 404) return '仓库不存在（可能已被删除，或 Token 无权访问）';
  if (status === 422) return `Gitee 校验失败：${msg || '参数不合法（常见：同名仓库已存在）'}`;
  return `Gitee 返回 ${status}：${msg}`;
}

/**
 * 把 token 换成账号信息（login / status 共用）。
 */
async function fetchUser(token) {
  const r = await geReq(token, '/user');
  if (r.kind === 'network') return { ok: false, kind: r.kind, error: r.error };
  if (!r.ok) return { ok: false, status: r.status, error: friendlyError(r.status, r.data) };
  const u = r.data;
  return {
    ok: true,
    user: {
      login: u.login,
      name: u.name || u.login,
      avatarUrl: u.avatar_url,
      // 头像转 data URL：渲染层 CSP 的 img-src 不放行外域，主进程拉回来转 base64
      avatarData: await fetchAvatarData(u.avatar_url),
      publicRepos: u.public_repos
    }
  };
}

async function fetchAvatarData(avatarUrl) {
  if (!avatarUrl) return '';
  try {
    const res = await _fetch(avatarUrl, {
      headers: { 'User-Agent': 'WinGitServer' },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!res.ok) return '';
    const buf = Buffer.from(await res.arrayBuffer());
    return `data:${res.headers.get('content-type') || 'image/png'};base64,${buf.toString('base64')}`;
  } catch { return ''; }
}

/** 登录：验证 Token 并保存（PAT 与 OAuth2 access_token 共用，无前缀门禁） */
async function login(rawToken) {
  const token = String(rawToken || '').trim();
  if (!token) return { ok: false, error: '请粘贴 Gitee 私人令牌（或 OAuth 授权得到的 access_token）' };
  const r = await fetchUser(token);
  if (!r.ok) return { ok: false, error: r.error };
  store.set('giteeToken', token);
  store.set('giteeUser', JSON.stringify({ ...r.user, updatedAt: new Date().toISOString() }));
  return { ok: true, user: r.user };
}

/**
 * 当前登录状态。
 * 网络不通时不把用户"登出"——回退到本地缓存的账号信息并标记 unverified。
 */
async function status() {
  const token = store.get('giteeToken');
  if (!token) return { ok: true, loggedIn: false };
  let cached = null;
  try { cached = JSON.parse(store.get('giteeUser') || 'null'); } catch { /* 忽略坏数据 */ }
  const r = await fetchUser(token);
  if (r.ok) return { ok: true, loggedIn: true, user: r.user, fresh: true };
  if (r.kind === 'network') return { ok: true, loggedIn: true, user: cached, unverified: true };
  if (r.status === 401) return { ok: true, loggedIn: false, expired: true, user: cached };
  return { ok: false, error: r.error, user: cached };
}

/** 登出：清空本地凭据 */
function logout() {
  store.set('giteeToken', '');
  store.set('giteeUser', '');
  return { ok: true };
}

/**
 * 解析当前应使用的 Gitee 凭据（镜像管线统一入口）。
 * Gitee 只有 PAT / OAuth 两态，都落在 giteeToken。
 * @returns {Promise<{ ok: boolean, token?: string, error?: string }>}
 */
async function resolveToken() {
  const t = store.get('giteeToken');
  return t ? { ok: true, token: t } : { ok: false, error: '尚未登录 Gitee' };
}

// 压缩成渲染层要用的精简仓库对象
function slimRepo(r) {
  const fullName = r.full_name || (r.path_with_namespace || r.name || '');
  return {
    fullName,
    name: r.name,
    private: !!r.private,
    description: r.description || '',
    language: r.language || '',
    stars: r.stargazers_count || 0,
    pushedAt: r.pushed_at || r.updated_at || '',
    htmlUrl: r.html_url || `https://gitee.com/${fullName}`,
    // Gitee 仓库对象字段名与 GitHub 不同，可能没有 clone_url：
    // 优先用 clone_url，缺了就用 full_name 构造 HTTPS 克隆地址（否则镜像拉取报「缺少仓库地址」）
    cloneUrl: r.clone_url || (fullName ? `https://gitee.com/${fullName}.git` : ''),
    permissions: { push: !!(r.permissions && r.permissions.push), admin: !!(r.permissions && r.permissions.admin) }
  };
}

/**
 * 列出可见仓库（按最近推送排序，分页）。
 * @param {{ page?: number, perPage?: number }} [opts]
 */
async function listRepos(opts = {}) {
  let { page = 1, perPage = 20 } = opts || {};
  page = Math.max(1, parseInt(page, 10) || 1);
  perPage = Math.min(100, Math.max(1, parseInt(perPage, 10) || 20));
  const rt = await resolveToken();
  if (!rt.ok) return { ok: false, error: rt.error };
  const token = rt.token;
  const r = await geReq(token, `/user/repos?sort=pushed&direction=desc&per_page=${perPage}&page=${page}`);
  if (r.kind === 'network') return { ok: false, error: r.error };
  if (!r.ok) return { ok: false, error: friendlyError(r.status, r.data) };
  const total = Number((r.data && r.data[0] && r.data.length) || 0);
  // Gitee /user/repos 直接返回数组；总数需另查，这里用返回条数近似 hasMore
  const hasMore = Array.isArray(r.data) && r.data.length === perPage;
  void total;
  return { ok: true, page, repos: (r.data || []).map(slimRepo), hasMore };
}

/**
 * 在 Gitee 上新建仓库。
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
  const r = await geReq(token, '/user/repos', {
    method: 'POST',
    body: { name, private: !!isPrivate, description: String(description || ''), auto_init: !!autoInit }
  });
  if (r.kind === 'network') return { ok: false, error: r.error };
  if (!r.ok) return { ok: false, error: friendlyError(r.status, r.data) };
  return { ok: true, repo: slimRepo(r.data) };
}

// ============== Issue / PR（供 Issue/PR 页的 Gitee 分类） ==============

/** 规范化 Gitee issue 成 Issue/PR 页统一结构 */
function normIssue(fullName, x) {
  return {
    source: 'gitee',
    repo: { full_name: (x.repository && x.repository.full_name) || fullName },
    number: x.number,
    title: x.title,
    state: x.state,
    pull_request: !!x.pull_request,
    htmlUrl: x.html_url || ''
  };
}

/** 规范化 Gitee pull 成 Issue/PR 页统一结构 */
function normPull(fullName, x) {
  return {
    source: 'gitee',
    repo: { full_name: (x.base && x.base.repo && x.base.repo.full_name) || fullName },
    number: x.number,
    title: x.title,
    state: x.state,
    merged: !!x.merged,
    htmlUrl: x.html_url || ''
  };
}

/**
 * 列出某个 Gitee 仓库的 Issue。
 * @param {{ fullName?: string, state?: string }} [p] state: open / closed / all
 */
async function listIssues(p = {}) {
  const fullName = String(p.fullName || '').trim();
  const state = String(p.state || 'all');
  if (!/^[^/\s]+\/[^/\s]+$/.test(fullName)) return { ok: false, error: '仓库全名格式应为 owner/repo' };
  const rt = await resolveToken();
  if (!rt.ok) return { ok: false, error: rt.error };
  const r = await geReq(rt.token, `/repos/${fullName}/issues?state=${state}&per_page=50`);
  if (r.kind === 'network') return { ok: false, error: r.error };
  if (!r.ok) return { ok: false, error: friendlyError(r.status, r.data) };
  return { ok: true, issues: (r.data || []).map(x => normIssue(fullName, x)) };
}

/** 列出某个 Gitee 仓库的 Pull Request。 */
async function listPulls(p = {}) {
  const fullName = String(p.fullName || '').trim();
  const state = String(p.state || 'all');
  if (!/^[^/\s]+\/[^/\s]+$/.test(fullName)) return { ok: false, error: '仓库全名格式应为 owner/repo' };
  const rt = await resolveToken();
  if (!rt.ok) return { ok: false, error: rt.error };
  const r = await geReq(rt.token, `/repos/${fullName}/pulls?state=${state}&per_page=50`);
  if (r.kind === 'network') return { ok: false, error: r.error };
  if (!r.ok) return { ok: false, error: friendlyError(r.status, r.data) };
  return { ok: true, pulls: (r.data || []).map(x => normPull(fullName, x)) };
}

// ============== 镜像（走内网 Gitea，自动带上 Gitee 凭据） ==============

/**
 * Gitea 本地 API 调用（服务没起时返回 kind:'gitea-down'，不抛）。
 */
// migrate（拉取镜像）会在 Gitea 侧同步做首次克隆（从 Gitee 拉全量对象），轻松超过 15s，
// 必须给更长超时——否则 AbortSignal 提前掐断，用户看到「内网请求失败：… timeout」。
const MIRROR_TIMEOUT_MS = 300000;   // 5 分钟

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
 * 从 Gitee 拉取镜像到内网（私有仓库也支持：migrate 带 auth_token）。
 * @param {{ cloneUrl?: string, name?: string, isPrivate?: boolean, interval?: string }} [p]
 */
async function mirrorPull(p = {}) {
  const { cloneUrl = '', name = '', isPrivate = true, interval = '' } = p || {};
  if (!cloneUrl) return { ok: false, error: '缺少仓库地址' };
  const body = {
    clone_addr: cloneUrl,
    repo_name: name || undefined,
    mirror: true,
    mirror_interval: String(interval || store.get('giteePullMirrorInterval') || '10m'),
    private: !!isPrivate
  };
  const rt = await resolveToken();
  const token = rt.ok ? rt.token : '';
  if (token) body.auth_token = token;   // 私有仓库必须带凭据
  const r = await giteaReq('POST', '/api/v1/repos/migrate', body, { timeoutMs: MIRROR_TIMEOUT_MS });
  if (!r.ok) return giteaFail(r);
  return { ok: true, repo: r.data && r.data.full_name };
}

/**
 * 推送到 Gitee：确保内网有同名私有仓库 → 挂一条推送镜像。
 * Gitee 目标仓库不存在时先建出来（需要 repo 权限）。
 * @param {{ fullName?: string, interval?: string }} [p] Gitee 仓库全名 owner/repo
 */
async function mirrorPush(p = {}) {
  const { fullName: fnRaw = '', interval = '' } = p || {};
  const fullName = String(fnRaw).trim();
  const rt = await resolveToken();
  if (!rt.ok) return { ok: false, error: rt.error };
  const token = rt.token;
  if (!/^[^/\s]+\/[^/\s]+$/.test(fullName)) return { ok: false, error: '仓库全名格式应为 owner/repo' };
  // 失败要快：Gitea 没起就别去打 Gitee
  const preflight = await giteaReq('GET', '/api/v1/version');
  if (preflight.kind === 'gitea-down' || preflight.kind === 'network') return giteaFail(preflight);

  const geOwner = fullName.split('/')[0];
  const localName = fullName.split('/')[1];

  // 1. Gitee 侧确保目标仓库存在（无 auto_init：纯空仓库）
  const gr = await geReq(token, `/repos/${fullName}`);
  if (gr.kind === 'network') return { ok: false, error: gr.error };
  if (gr.status === 404) {
    const cr = await geReq(token, '/user/repos', {
      method: 'POST',
      body: { name: localName, private: true, auto_init: false }
    });
    if (!cr.ok) {
      return { ok: false, error: `Gitee 建仓库失败：${friendlyError(cr.status, cr.data)}` };
    }
  } else if (!gr.ok) {
    return { ok: false, error: friendlyError(gr.status, gr.data) };
  }

  // 2. 内网侧确保同名仓库存在（存在即复用，409/422 都当作已存在）
  const owner = store.get('adminUser');
  const cr2 = await giteaReq('POST', '/api/v1/user/repos', { name: localName, private: true });
  if (!cr2.ok && ![409, 422].includes(cr2.status)) return giteaFail(cr2);

  // 3. 挂推送镜像（Gitee 用 oauth2:<token> 形式嵌在地址里认证）
  const remote = `https://oauth2:${token}@gitee.com/${fullName}.git`;
  const mr = await giteaReq('POST', `/api/v1/repos/${owner}/${localName}/push_mirrors`, {
    interval: String(interval || store.get('giteePushMirrorInterval') || '8h'),
    remote_address: remote,
    sync_on_commit: true,
    push_update: true
  });
  if (!mr.ok) return giteaFail(mr);
  return { ok: true, local: `${owner}/${localName}`, remote: `https://gitee.com/${fullName}` };
}

/**
 * 手动镜像用：给 gitee.com 的推送地址嵌入凭据（oauth2:TOKEN）。
 * 目标不是 gitee.com、或拿不到凭据时原样返回。Token 只在主进程拼接，不进渲染层。
 */
async function authUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!/^https:\/\/gitee\.com\//.test(url)) return url;
  const rt = await resolveToken();
  const token = rt.ok ? rt.token : '';
  if (!token) return url;
  return url.replace(/^https:\/\//, `https://oauth2:${token}@`);
}

module.exports = {
  login, status, logout,
  listRepos, createRepo, listIssues, listPulls,
  mirrorPull, mirrorPush, authUrl,
  resolveToken,
  giteaReq,
  _setFetch
};
