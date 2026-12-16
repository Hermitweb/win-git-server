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
const APP_MANIFEST_PATH = '/github/app/manifest';
const APP_CREATE_PATH = '/github/app/create';
const SCOPES = 'repo delete_repo';          // 与 PAT 推荐权限一致
const WAIT_TIMEOUT_MS = 5 * 60 * 1000;      // 5 分钟没等到授权就自毁
const MANIFEST_TIMEOUT_MS = 30 * 60 * 1000; // 创建 App 的表单用户可能看很久
const TIMEOUT_MS = 15000;
const CONVERSION_TIMEOUT_MS = 45000;   // 凭据转换：慢网络下 15s 不够——超时后 GitHub 侧
                                       // 可能已消耗一次性 code，重试只会 404，必须让响应落地

// 项目内置 OAuth App 的 Client ID（Device Flow 只需要 client_id，不需要 Secret，
// client_id 是公开标识符）。留空 = 用户填一次（存 githubOauthClientId，同样免 Secret）。
const BAKED_CLIENT_ID = 'Ov23liNxk1UqAjuq78EZ';

// 测试注入点：假 fetch + 假浏览器打开
let _fetch = require('./proxy-fetch');
let _openBrowser = (url) => {
  try {
    // 延迟 require：测试环境 electron 是空 stub
    require('electron').shell.openExternal(url);
  } catch { /* 测试 / shell 不可用：仅影响打开浏览器这一步 */ }
};
function _setFetch(f) { _fetch = f; }
function _setOpenBrowser(f) { _openBrowser = f; }
function _setBakedClientId(v) { BAKED_CLIENT_ID_OVERRIDE = v; }   // 测试注入点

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
  // 3874 端口与 manifest 创建流程共用：先自动取消对方，避免「回调监听被占用」报错
  if (server) cancelAppManifest();
  if (server) return { ok: false, error: '回调监听被占用（redirect_uri 固定使用该端口），请释放后重试' };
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

  await listenWithRetry(server, CALLBACK_PORT, '127.0.0.1');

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
  // text 可能含 GitHub 回传的 error_description（外部文案），入 HTML 前必须转义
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

/** 监听 3874，EADDRINUSE 时重试：teardown 的 close() 是异步的，端口释放有延迟
 *  （互斥自动让位后立刻 listen 会撞上旧 socket 未释放 → EADDRINUSE 竞态）。 */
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

// ============== 设备码流（Device Flow）：零 Secret、零回调地址的第三方登录 ==============
//
// POST /login/device/code (只要 client_id) → { user_code, verification_uri, device_code }
// 用户在浏览器打开 verification_uri 输码授权 → 本地按 interval 轮询
// POST /login/oauth/access_token (grant_type=device_code) → access_token

let device = null;   // { deviceCode, clientId, intervalMs, expiresAt, timer }

function deviceActive() { return !!device; }

let BAKED_CLIENT_ID_OVERRIDE = null;   // 测试注入点：临时改烘焙 ID（null = 用默认）
function deviceClientId() {
  return (BAKED_CLIENT_ID_OVERRIDE ?? BAKED_CLIENT_ID) || String(store.get('githubOauthClientId') || '').trim();
}

/** 发起设备码授权：拿 user_code + 打开 verification_uri，随后自动轮询 */
async function startDeviceFlow() {
  if (device) return { ok: false, error: '已有一轮设备码授权在进行中，请先取消' };
  const clientId = deviceClientId();
  if (!clientId) {
    return { ok: false, needClientId: true, error: '缺少 Client ID：注册 OAuth App 时勾选「Enable Device Flow」即可，全程不需要 Secret，也不需要回调地址' };
  }
  let res = null;
  let lastErr = null;
  // 跨境链路 SSL 抖动常见：设备码请求重试 3 次，避免「点授权没反应 / 网络错误」
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      res = await _fetch('https://github.com/login/device/code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'WinGitServer' },
        body: JSON.stringify({ client_id: clientId, scope: SCOPES }),
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
      break;
    } catch (e) {
      lastErr = e;
      if (attempt < 3) { await new Promise(r => setTimeout(r, attempt * 500)); continue; }
      return { ok: false, error: e.name === 'TimeoutError' ? '请求 GitHub 超时（已重试 3 次）' : `网络错误（已重试 3 次）：${e.message}` };
    }
  }
  let data = null;
  try { data = await res.json(); } catch { return { ok: false, error: `GitHub 返回非 JSON（HTTP ${res.status}）` }; }
  if (data.error) return { ok: false, error: data.error_description || data.error };
  if (!data.device_code || !data.user_code) return { ok: false, error: 'GitHub 未返回 device_code（请确认 OAuth App 已勾选 Enable Device Flow）' };

  device = {
    deviceCode: data.device_code,
    clientId,
    intervalMs: (Number(data.interval) || 5) * 1000,
    expiresAt: Date.now() + (Number(data.expires_in) || 900) * 1000,
    timer: null
  };
  scheduleDeviceTick();
  try { _openBrowser(data.verification_uri || 'https://github.com/login/device'); } catch { /* 用户可手动打开 */ }
  emit('device:waiting', { userCode: data.user_code, verificationUri: data.verification_uri || 'https://github.com/login/device' });
  return { ok: true, userCode: data.user_code, verificationUri: data.verification_uri || 'https://github.com/login/device' };
}

function scheduleDeviceTick() {
  if (!device) return;
  device.timer = setTimeout(deviceTick, device.intervalMs);
}

async function deviceTick() {
  if (!device) return;
  if (Date.now() > device.expiresAt) {
    teardownDevice();
    emit('device:timeout', { msg: '设备码已过期（15 分钟），请重新发起授权' });
    return;
  }
  let data = null;
  try {
    const res = await _fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'WinGitServer' },
      body: JSON.stringify({
        client_id: device.clientId,
        device_code: device.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    data = await res.json();
  } catch { scheduleDeviceTick(); return; }   // 网络抖动：继续按节奏轮询直到过期

  if (data && data.access_token) {
    const saved = await github.login(data.access_token);
    teardownDevice();
    if (saved.ok) emit('device:success', { user: saved.user });
    else emit('device:error', { msg: `token 验证失败：${saved.error}` });
    return;
  }
  const err = data && data.error;
  if (err === 'authorization_pending') { scheduleDeviceTick(); return; }   // 用户还没输码，正常
  if (err === 'slow_down') { device.intervalMs += 5000; scheduleDeviceTick(); return; }
  const msg = (data && (data.error_description || data.error)) || '未知错误';
  teardownDevice();
  emit('device:error', { msg: `设备码授权失败：${msg}` });
}

function cancelDeviceFlow() {
  if (!device) return { ok: false, error: '当前没有进行中的设备码授权' };
  teardownDevice();
  emit('device:cancelled', { msg: '已取消设备码授权' });
  return { ok: true };
}

function teardownDevice() {
  if (device && device.timer) clearTimeout(device.timer);
  device = null;
}

// ============== GitHub App Manifest 流：浏览器里一键创建，凭据自动回传 ==============
//
// 打开本地自动提交页 → POST manifest 到 github.com/settings/apps/new（表单已预填）
// → 用户点一下「Create GitHub App」→ GitHub 302 回 redirect_url?code=…
// → POST /app-manifests/{code}/conversion（无需任何密钥）→ 响应自带 client_id/secret/pem
// → 自动落盘 + 自动检测安装。全程用户只需要在浏览器里点一次创建。

let manifestTimer = null;
let manifestInstallPoll = null;

/** 发起一键创建：起回环监听 + 打开自动提交页 */
async function startAppManifest() {
  // 3874 端口与回调授权流程共用：先自动取消对方（回调授权 5 分钟超时/被弃置时尤其常见）
  if (server) cancel();
  if (server) return { ok: false, error: '回调监听被占用（OAuth 授权进行中？），请先取消' };
  if (manifestTimer) return { ok: false, error: '已有一轮创建流程进行中' };

  server = http.createServer((req, res) => { handleManifestCallback(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch { /* 已响应 */ } }); });
  await listenWithRetry(server, CALLBACK_PORT, '127.0.0.1');
  manifestTimer = setTimeout(() => { teardown(); resetManifest(); emit('manifest:error', { msg: '等待创建超时（30 分钟），请重试' }); }, MANIFEST_TIMEOUT_MS);

  // 打开本地自动提交页（external 浏览器打不开 POST 表单，所以由本地页代为提交）
  const createUrl = `http://127.0.0.1:${CALLBACK_PORT}${APP_CREATE_PATH}`;
  try { _openBrowser(createUrl); } catch { /* 用户可手动打开 */ }
  emit('manifest:waiting', { createUrl });
  return { ok: true, createUrl };
}

function manifestFormPage(manifest) {
  const json = JSON.stringify(manifest).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!doctype html><meta charset="utf-8"><title>正在跳转到 GitHub 创建 WinGitServer App…</title>
<body style="font-family:system-ui;background:#0d1117;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0">
<div style="text-align:center"><p>正在带你到 GitHub 创建 WinGitServer 专用 App（表单已填好，只需确认）…</p>
<form method="POST" action="https://github.com/settings/apps/new"><input type="hidden" name="manifest" value="${json}"><noscript><button type="submit">点这里继续</button></noscript></form>
<p style="color:#7d8590">没有自动跳转？点下面的按钮。</p><button onclick="document.forms[0].submit()">继续 → GitHub</button></div>
<script>document.forms[0].submit()</script>`;
}

async function handleManifestCallback(req, res) {
  const u = new URL(req.url, `http://127.0.0.1:${CALLBACK_PORT}`);
  if (u.pathname === APP_CREATE_PATH) {
    const os = require('os');
    const hostTag = String(os.hostname() || 'pc').replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || 'pc';
    const manifest = {
      name: `WinGitServer-${hostTag}-${crypto.randomBytes(2).toString('hex')}`,
      url: 'https://github.com/Hermitweb/win-git-server',
      // manifest 键名有严格白名单：
      //   - webhook 必须给 hook_attributes.url（不给报「Hook url cannot be blank」），
      //     本应用不用 webhook，但地址必填 → 指向项目主页并 active: false 停用
      //   - hook_active 顶层键会被拒收（「is not a permitted key」）
      //   - default_events 的事件名必须与 default_permissions 匹配（pull_request
      //     事件对应 pull_requests 权限），本应用不用 webhook → 不声明任何事件
      hook_attributes: {
        url: 'https://github.com/Hermitweb/win-git-server',
        active: false
      },
      redirect_url: `http://127.0.0.1:${CALLBACK_PORT}${APP_MANIFEST_PATH}`,
      public: true,
      default_permissions: { metadata: 'read', contents: 'write', administration: 'write' }
    };
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(manifestFormPage(manifest));
    return;
  }
  if (u.pathname !== APP_MANIFEST_PATH) { res.writeHead(404); res.end(); return; }
  const code = u.searchParams.get('code');
  try {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;background:#0d1117;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><div style="font-size:40px">✅</div><p>GitHub App 创建成功，凭据正在自动保存…可关闭此页，回到 WinGitServer。</p></div>');
  } catch { /* 客户端断开 */ }

  if (!code) { resetManifest(); emit('manifest:error', { msg: 'GitHub 未回传 code' }); return; }
  const conv = await convertManifest(code);
  if (!conv.ok) {
    console.error('[manifest] 凭据转换失败：' + (conv.error || '未知'));
    resetManifest();
    emit('manifest:error', { msg: `凭据转换失败：${conv.error}` });
    return;
  }

  store.set('githubAppId', String(conv.app.id));
  store.set('githubAppPrivateKey', conv.app.pem);
  store.set('githubAppClientId', conv.app.client_id || '');
  store.set('githubAppClientSecret', conv.app.client_secret || '');

  // 创建 ≠ 安装：自动探测安装，没有就引导用户去装并轮询
  const inst = await github.appListInstallations({ appId: conv.app.id, privateKey: conv.app.pem });
  if (inst.ok && inst.installations.length > 0) {
    store.set('githubAppInstallationId', inst.installations[0].id);
    resetManifest();
    emit('manifest:complete', { account: inst.installations[0].account, autoInstalled: true });
    return;
  }
  const installUrl = `https://github.com/apps/${conv.app.slug}/installations/new`;
  emit('manifest:needInstall', { installUrl, slug: conv.app.slug });
  pollInstallationsThenComplete(conv.app.id, conv.app.pem, installUrl);
}

/** manifest code → App 凭据（含自动生成的私钥） */
async function convertManifest(code) {
  // 网络对 github.com 间歇性重置：转换请求带重试（最多 3 次，间隔 2s），确保凭据回传必达
  let res;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      res = await _fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversion`, {
        method: 'POST',
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'WinGitServer' },
        signal: AbortSignal.timeout(CONVERSION_TIMEOUT_MS)
      });
      break;   // 请求发出且收到响应（无论业务成败）→ 不再重试
    } catch (e) {
      lastErr = e;
      if (attempt < 3) await new Promise(r => setTimeout(r, 2000));
    }
  }
  if (!res) {
    return { ok: false, error: lastErr && lastErr.name === 'TimeoutError' ? '请求 GitHub 超时（已重试 3 次）' : `网络错误：${lastErr ? lastErr.message : '未知'}` };
  }
  let data = null;
  try { data = await res.json(); } catch { return { ok: false, error: `GitHub 返回非 JSON（HTTP ${res.status}）` }; }
  if (!res.ok) return { ok: false, error: (data && data.message) || `HTTP ${res.status}` };
  if (!data.id || !data.pem) return { ok: false, error: 'GitHub 回传数据不完整（缺 id/pem）' };
  return { ok: true, app: data };
}

/** 创建后轮询安装状态（用户去浏览器点 Install），最多 10 分钟 */
function pollInstallationsThenComplete(appId, pem, installUrl) {
  if (manifestInstallPoll) clearInterval(manifestInstallPoll);
  const deadline = Date.now() + 10 * 60 * 1000;
  manifestInstallPoll = setInterval(async () => {
    if (Date.now() > deadline) {
      clearInterval(manifestInstallPoll);
      manifestInstallPoll = null;
      emit('manifest:error', { msg: '等待安装超时：凭据已保存，装好后在 GitHub App 页签里手动验证即可' });
      return;
    }
    const inst = await github.appListInstallations({ appId, privateKey: pem });
    if (inst.ok && inst.installations.length > 0) {
      store.set('githubAppInstallationId', inst.installations[0].id);
      clearInterval(manifestInstallPoll);
      manifestInstallPoll = null;
      emit('manifest:complete', { account: inst.installations[0].account, autoInstalled: true, installUrl });
    }
  }, 4000);
}

function cancelAppManifest() {
  if (!manifestTimer && !manifestInstallPoll && !server) return { ok: false, error: '当前没有进行中的创建流程' };
  resetManifest();
  teardown();
  emit('manifest:cancelled', { msg: '已取消 GitHub App 创建流程' });
  return { ok: true };
}

function resetManifest() {
  if (manifestTimer) { clearTimeout(manifestTimer); manifestTimer = null; }
  if (manifestInstallPoll) { clearInterval(manifestInstallPoll); manifestInstallPoll = null; }
}

module.exports = {
  start, cancel, isActive, redirectUri, onEvent, exchange, _setFetch, _setOpenBrowser, _setBakedClientId,
  startDeviceFlow, cancelDeviceFlow, deviceActive, deviceClientId, deviceTick,
  startAppManifest, cancelAppManifest, convertManifest, BAKED_CLIENT_ID
};
