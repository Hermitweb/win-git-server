// src/main/gitee-oauth.js — Gitee OAuth2 授权码流程（回环回调）
//
// 流程：起临时本地监听(127.0.0.1:3881) → shell.openExternal 打开 Gitee 授权页 →
// 用户授权后 Gitee 302 回 http://127.0.0.1:3881/gitee/oauth/callback?code=…&state=… →
// 主进程校验 state → POST https://gitee.com/oauth/token 换 access_token →
// 复用 gitee.login() 验证落盘 → 通知渲染端。
//
// 与 GitHub 的差异：
//   - Gitee 没有 Device Flow（无 client_id-only 免 Secret 模式），必须配 Client ID + Secret。
//   - Gitee 没有 GitHub App / 安装令牌 / manifest 一键创建，只有标准授权码流程。
//
// 端口必须固定：Gitee 的 redirect_uri 要求与 OAuth 应用注册值精确匹配。
// 换 token / 验证全部在主进程，Client Secret 与 token 不进渲染层。

const http = require('http');
const crypto = require('crypto');
const store = require('./store');
const network = require('./network');
const gitee = require('./gitee');

const CALLBACK_PORT = 3881;   // 避开 GitHub 回调 3874 与控制 API 3875-3880
const CALLBACK_PATH = '/gitee/oauth/callback';
const REDIRECT_URI = `http://127.0.0.1:${CALLBACK_PORT}${CALLBACK_PATH}`;
const AUTHORIZE_URL = 'https://gitee.com/oauth/authorize';
const TOKEN_URL = 'https://gitee.com/oauth/token';
const SCOPE = 'user_info projects';          // user_info 拿账号，projects 拿仓库读写
const WAIT_TIMEOUT_MS = 5 * 60 * 1000;       // 5 分钟没等到授权就自毁
const TIMEOUT_MS = 15000;

// 测试注入点：假 fetch + 假浏览器打开
let _fetch = require('./proxy-fetch');
// shell.openExternal 返回 Promise：失败（无默认浏览器 / 被策略拦截）会 reject，
// 用 try/catch 只能捕同步异常、捕不到异步 rejection → 浏览器没弹出却无任何提示。
// 改成 async + await，把成功/失败如实回传给调用方。
let _openBrowser = async (url) => {
  try {
    await require('electron').shell.openExternal(url);
    return true;
  } catch (e) {
    console.warn('[gitee-oauth] 打开浏览器失败：', e.message || e);
    return false;
  }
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
  if (server) return { ok: false, error: '回调监听被占用（redirect_uri 固定使用该端口），请释放后重试' };
  const clientId = String(store.get('giteeOauthClientId') || '').trim();
  const clientSecret = String(store.get('giteeOauthClientSecret') || '').trim();
  if (!clientId || !clientSecret) {
    return { ok: false, error: '请先填写 OAuth 应用的 Client ID 和 Client Secret（gitee.com/oauth/applications 注册）' };
  }
  if (!network.isPortFree(CALLBACK_PORT, '127.0.0.1')) {
    return { ok: false, error: `回调端口 ${CALLBACK_PORT} 已被占用（redirect_uri 固定使用该端口），请释放后重试` };
  }

  state = crypto.randomBytes(16).toString('hex');
  server = http.createServer((req, res) => { handleCallback(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch { /* 已响应 */ } }); });

  await listenWithRetry(server, CALLBACK_PORT, '127.0.0.1');

  timer = setTimeout(() => { teardown(); emit('timeout', { msg: '等待授权超时（5 分钟），请重试' }); }, WAIT_TIMEOUT_MS);

  const authUrl = AUTHORIZE_URL +
    `?client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
    `&response_type=code` +
    `&scope=${encodeURIComponent(SCOPE)}` +
    `&state=${state}`;
  // 浏览器打不开（无默认浏览器 / 远程无 GUI）不再静默吞掉：把错误带回渲染层，
  // 让用户能手动复制 authUrl 到任意浏览器完成授权，而不是卡在「等待」上无解。
  let browserOpened = true;
  let browserError = '';
  try {
    browserOpened = await _openBrowser(authUrl);
    if (!browserOpened) browserError = '系统未能打开默认浏览器';
  } catch (e) { browserOpened = false; browserError = e.message || String(e); }

  emit('waiting', { redirectUri: REDIRECT_URI, authUrl, browserOpened, browserError });
  return { ok: true, redirectUri: REDIRECT_URI, authUrl, browserOpened, browserError };
}

/** 用户主动取消等待 */
function cancel() {
  if (!server) return { ok: false, error: '当前没有进行中的授权' };
  teardown();
  emit('cancelled', { msg: '已取消 Gitee 授权' });
  return { ok: true };
}

async function handleCallback(req, res) {
  const u = new URL(req.url, `http://127.0.0.1:${CALLBACK_PORT}`);
  // text 可能含 Gitee 回传的 error_description（外部文案），入 HTML 前必须转义
  const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const done = (status, text) => {
    try {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;background:#0d1117;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><div style="font-size:40px">${status === 200 ? '✅' : '❌'}</div><p>${esc(text)}</p><p style="color:#7d8590">完成或失败都可以直接关闭这个页面，回到 WinGitServer 看结果。</p></div>`);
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
    done(400, `Gitee 返回错误：${err || '缺少 code'}`);
    teardown();
    emit('error', { msg: `Gitee 授权被拒绝或失败：${err || '缺少 code'}` });
    return;
  }

  done(200, 'Gitee 授权成功！正在保存凭据…');
  const clientId = String(store.get('giteeOauthClientId') || '').trim();
  const clientSecret = String(store.get('giteeOauthClientSecret') || '').trim();
  const ex = await exchange(code, clientId, clientSecret);
  teardown();
  if (!ex.ok) {
    emit('error', { msg: `换取 access_token 失败：${ex.error}` });
    return;
  }
  const saved = await gitee.login(ex.token);
  if (!saved.ok) {
    emit('error', { msg: `token 验证失败：${saved.error}` });
    return;
  }
  emit('success', { user: saved.user });
}

/** code → access_token（Gitee OAuth2 授权码流程） */
async function exchange(code, clientId, clientSecret) {
  let res;
  try {
    res = await _fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'WinGitServer' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: REDIRECT_URI
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (e) {
    return { ok: false, error: e.name === 'TimeoutError' ? '请求 Gitee 超时' : `网络错误：${e.message}` };
  }
  let data = null;
  try { data = await res.json(); } catch { return { ok: false, error: `Gitee 返回非 JSON（HTTP ${res.status}）` }; }
  if (data.error) return { ok: false, error: data.error_description || data.error };
  if (!data.access_token) return { ok: false, error: 'Gitee 未返回 access_token' };
  return { ok: true, token: data.access_token };
}

function teardown() {
  if (timer) { clearTimeout(timer); timer = null; }
  if (server) { try { server.close(); } catch { /* 已经挂了 */ } server = null; }
  state = null;
}

/** 监听 3881，EADDRINUSE 时重试：close() 异步释放端口有延迟（竞态兜底） */
async function listenWithRetry(srv, port, host, attempts = 4) {
  for (let i = 0; i < attempts; i++) {
    try {
      await new Promise((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(port, host, resolve);
      });
      srv.on('error', () => { /* listen 之后的错误兜底，避免崩主进程 */ });
      return true;
    } catch (e) {
      srv.removeAllListeners('error');
      if (i === attempts - 1) throw e;
      await new Promise(r => setTimeout(r, 400));
    }
  }
  return false;
}

module.exports = {
  start, cancel, isActive, redirectUri, onEvent, exchange,
  _setFetch, _setOpenBrowser
};
