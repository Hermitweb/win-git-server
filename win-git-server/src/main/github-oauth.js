// src/main/github-oauth.js — OAuth App 授权码流程（回环回调）
//
// 流程：起临时本地监听(127.0.0.1:3874) → shell.openExternal 打开 GitHub 授权页 →
// GitHub 302 回 http://127.0.0.1:3874/github/oauth/callback?code=…&state=… →
// 主进程校验 state → POST /login/oauth/access_token 换长效 token（gho_，永不过期）→
// 复用 github.login() 验证落盘 → 通知渲染端。
//
// 端口必须固定：GitHub 的 redirect_uri 要求与 OAuth App 注册值精确匹配。
// 换 token / 验证全部在主进程，Client Secret 与 token 不进渲染层。
// 渲染层 CSP 锁死外联，绝不能指望渲染层窗口接收回调。

const http = require('http');
const crypto = require('crypto');
const store = require('./store');
const network = require('./network');
const github = require('./github');

const CALLBACK_PORT = 3874;
const CALLBACK_PATH = '/github/oauth/callback';
const REDIRECT_URI = `http://127.0.0.1:${CALLBACK_PORT}${CALLBACK_PATH}`;
const SCOPES = 'repo delete_repo';          // 与 PAT 推荐权限一致
const WAIT_TIMEOUT_MS = 5 * 60 * 1000;      // 5 分钟没等到授权就自毁
const TIMEOUT_MS = 15000;

// 测试注入点：假 fetch + 假浏览器打开
let _fetch = require('node-fetch');
let _openBrowser = (url) => {
  try {
    // 延迟 require：测试环境 electron 是空 stub
    require('electron').shell.openExternal(url);
  } catch { /* 测试 / shell 不可用：仅影响打开浏览器这一步 */ }
};
function _setFetch(f) { _fetch = f; }
function _setOpenBrowser(f) { _openBrowser = f; }

// 事件：waiting / success / error / timeout / cancelled —— main.js 桥接到渲染端
let listeners = [];
function onEvent(cb) { listeners.push(cb); return () => { listeners = listeners.filter(x => x !== cb); }; }
function emit(event, payload) { for (const cb of [...listeners]) { try { cb(event, payload || {}); } catch { /* 单个监听者坏不影响其他 */ } } }

let server = null;      // 当前回调监听
let state = null;       // 防 CSRF 随机串
let timer = null;

function isActive() { return !!server; }
function redirectUri() { return REDIRECT_URI; }

/** 起监听 + 打开授权页。已有会话进行中时拒绝重复发起。 */
async function start() {
  if (server) return { ok: false, error: '已有一轮 GitHub 授权在进行中，请先取消或完成它' };
  const clientId = String(store.get('githubOauthClientId') || '').trim();
  const clientSecret = String(store.get('githubOauthClientSecret') || '').trim();
  if (!clientId || !clientSecret) {
    return { ok: false, error: '请先填写 OAuth App 的 Client ID 和 Client Secret（github.com/settings/developers 注册）' };
  }
  if (!network.isPortFree(CALLBACK_PORT, '127.0.0.1')) {
    return { ok: false, error: `回调端口 ${CALLBACK_PORT} 已被占用（redirect_uri 固定使用该端口），请释放后重试` };
  }

  state = crypto.randomBytes(16).toString('hex');
  server = http.createServer((req, res) => { handleCallback(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch { /* 已响应 */ } }); });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(CALLBACK_PORT, '127.0.0.1', resolve);
  });
  server.on('error', () => { /* listen 之后的错误兜底，避免崩主进程 */ });

  timer = setTimeout(() => { teardown(); emit('timeout', { msg: '等待授权超时（5 分钟），请重试' }); }, WAIT_TIMEOUT_MS);

  const authUrl = 'https://github.com/login/oauth/authorize' +
    `?client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
    `&scope=${encodeURIComponent(SCOPES)}` +
    `&state=${state}`;
  try { _openBrowser(authUrl); } catch { /* 打不开也继续等，用户可手动粘贴地址 */ }

  emit('waiting', { redirectUri: REDIRECT_URI, authUrl });
  return { ok: true, redirectUri: REDIRECT_URI };
}

/** 用户主动取消等待 */
function cancel() {
  if (!server) return { ok: false, error: '当前没有进行中的授权' };
  teardown();
  emit('cancelled', { msg: '已取消 GitHub 授权' });
  return { ok: true };
}

async function handleCallback(req, res) {
  const u = new URL(req.url, `http://127.0.0.1:${CALLBACK_PORT}`);
  const done = (status, text) => {
    try {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;background:#0d1117;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><div style="font-size:40px">${status === 200 ? '✅' : '❌'}</div><p>${text}</p><p style="color:#7d8590">完成或失败都可以直接关闭这个页面，回到 WinGitServer 看结果。</p></div>`);
    } catch { /* 客户端断开 */ }
  };

  if (u.pathname !== CALLBACK_PATH) { done(404, '未知路径'); return; }
  if (u.searchParams.get('state') !== state) {
    done(400, 'state 校验失败（可能不是本应用发起的授权）');
    teardown();
    emit('error', { msg: '回调 state 校验失败，已中止授权' });
    return;
  }
  const code = u.searchParams.get('code');
  const err = u.searchParams.get('error_description') || u.searchParams.get('error');
  if (!code) {
    done(400, `GitHub 返回错误：${err || '缺少 code'}`);
    teardown();
    emit('error', { msg: `GitHub 授权被拒绝或失败：${err || '缺少 code'}` });
    return;
  }

  done(200, 'GitHub 授权成功！正在保存凭据…');
  const clientId = String(store.get('githubOauthClientId') || '').trim();
  const clientSecret = String(store.get('githubOauthClientSecret') || '').trim();
  const ex = await exchange(code, clientId, clientSecret);
  teardown();
  if (!ex.ok) {
    emit('error', { msg: `换取 access_token 失败：${ex.error}` });
    return;
  }
  const saved = await github.login(ex.token);
  if (!saved.ok) {
    emit('error', { msg: `token 验证失败：${saved.error}` });
    return;
  }
  emit('success', { user: saved.user });
}

/** code → access_token（web application flow） */
async function exchange(code, clientId, clientSecret) {
  let res;
  try {
    res = await _fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'WinGitServer' },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: REDIRECT_URI }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (e) {
    return { ok: false, error: e.name === 'TimeoutError' ? '请求 GitHub 超时' : `网络错误：${e.message}` };
  }
  let data = null;
  try { data = await res.json(); } catch { return { ok: false, error: `GitHub 返回非 JSON（HTTP ${res.status}）` }; }
  if (data.error) return { ok: false, error: data.error_description || data.error };
  if (!data.access_token) return { ok: false, error: 'GitHub 未返回 access_token' };
  return { ok: true, token: data.access_token };
}

function teardown() {
  if (timer) { clearTimeout(timer); timer = null; }
  if (server) { try { server.close(); } catch { /* 已经挂了 */ } server = null; }
  state = null;
}

module.exports = { start, cancel, isActive, redirectUri, onEvent, exchange, _setFetch, _setOpenBrowser };
