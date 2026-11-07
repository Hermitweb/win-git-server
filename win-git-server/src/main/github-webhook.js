// src/main/github-webhook.js — GitHub Webhook 常驻接收器
//
// GitHub 主动向本机 POST 事件（push / pull_request / release / ping），
// 与认证方式（PAT/OAuth/GitHub App）互补。安全：HMAC-SHA256 验签
// （X-Hub-Signature-256，密钥 = githubWebhookSecret，timingSafeEqual 恒时比较）。
//
// 事件去向：
//   1. 环形缓冲（最近 50 条）→ 渲染端「最近事件」流（github:event IPC 推送）
//   2. push 事件 + githubWebhookAutoSync 开启 → 自动触发 Gitea mirror-sync
//      （对应拉取镜像的仓库；仓库不存在时 Gitea 404，静默跳过）
//
// 网络说明：监听 0.0.0.0，本机局域网可直接收到（需放行该端口的入站规则）；
// GitHub 云端推送要求本机有公网可达地址（端口映射 / 内网穿透由用户侧提供）。
// 生命周期：main.js 在 app whenReady 时按 githubWebhookEnabled 启动，
// before-quit 停止；config:set 带 githubWebhook* 字段时 reload()。

const http = require('http');
const crypto = require('crypto');
const store = require('./store');
const gitea = require('./gitea');
const network = require('./network');
const github = require('./github');   // 复用 giteaReq（同一条 _fetch 测试注入点）

const WEBHOOK_PATH = '/github/webhook';
const MAX_EVENTS = 50;
const MAX_BODY = 1024 * 1024;         // 1MB，防御恶意超大 payload

let listeners = [];
function onEvent(cb) { listeners.push(cb); return () => { listeners = listeners.filter(x => x !== cb); }; }
function emit(event, payload) { for (const cb of [...listeners]) { try { cb(event, payload || {}); } catch { /* 隔离坏监听者 */ } } }

let server = null;
const events = [];   // { at, event, repo, summary, ok, synced? }

/** HMAC-SHA256 恒时验签。sigHeader 形如 "sha256=<64hex>"。 */
function verifySignature(secret, rawBody, sigHeader) {
  if (!secret || !rawBody || !sigHeader) return false;
  const m = String(sigHeader).match(/^sha256=([0-9a-fA-F]{64})$/i);
  if (!m || !m[1]) return false;
  const mac = crypto.createHmac('sha256', String(secret)).update(rawBody).digest('hex');
  const a = Buffer.from(mac, 'hex');
  const b = Buffer.from(m[1], 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function record(entry) {
  events.push(entry);
  if (events.length > 50) events.shift();
  emit('delivery', entry);
  return entry;
}

function summaryFor(type, p) {
  const repo = (p.repository && p.repository.full_name) || '';
  if (type === 'ping') return { repo, summary: 'ping —— Webhook 已连通' };
  if (type === 'push') {
    const n = Array.isArray(p.commits) ? p.commits.length : 0;
    const ref = String(p.ref || '').replace('refs/heads/', '');
    return { repo, summary: `push：${ref} 分支 ${n} 个提交` };
  }
  if (type === 'pull_request') {
    const pr = p.pull_request || {};
    return { repo, summary: `PR #${pr.number || '?'} ${p.action || ''}：${pr.title || ''}` };
  }
  if (type === 'release') {
    const rel = p.release || {};
    return { repo, summary: `Release ${p.action || ''}：${rel.name || rel.tag_name || ''}` };
  }
  return { repo, summary: `事件 ${type}${p.action ? '（' + p.action + '）' : ''}` };
}

/** 读请求体（限 1MB） */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('payload too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// 在途同步去重：push 风暴（连续多次提交推送）时不重入，同一仓库一次只有一个 mirror-sync
const syncing = new Set();

/** push 自动触发 Gitea 拉取镜像同步（fire-and-forget，结果回写事件条目） */
async function autoMirrorSync(localName) {
  if (syncing.has(localName)) return 'already-syncing';
  syncing.add(localName);
  try {
    const owner = store.get('adminUser');
    const r = await github.giteaReq('POST', `/api/v1/repos/${owner}/${localName}/mirror-sync`);
    if (r.ok) return 'synced';
    if (r.status === 404) return 'not-mirrored';
    return 'failed';
  } finally {
    syncing.delete(localName);
  }
}

async function handler(req, res) {
  const u = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && u.pathname === WEBHOOK_PATH) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('WinGitServer GitHub Webhook receiver: POST ' + WEBHOOK_PATH);
    return;
  }
  if (req.method !== 'POST' || u.pathname !== WEBHOOK_PATH) {
    res.writeHead(404); res.end(); return;
  }

  const type = String(req.headers['x-github-event'] || 'unknown');
  const sig = req.headers['x-hub-signature-256'];
  const secret = String(store.get('githubWebhookSecret') || '');

  let raw;
  try { raw = await readBody(req); }
  catch (e) { res.writeHead(413); res.end(e.message); return; }

  if (!secret) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('webhook secret not configured');
    return;
  }
  if (!verifySignature(secret, raw, sig)) {
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('invalid signature');
    record({ at: new Date().toISOString(), event: type, repo: '', summary: '验签失败，已拒绝（可能不是 GitHub 发的）', ok: false });
    return;
  }

  let p = {};
  try { p = JSON.parse(raw.toString('utf8')) || {}; } catch { p = {}; }

  const { repo, summary } = summaryFor(type, p);
  const entry = record({ at: new Date().toISOString(), event: type, repo, summary, ok: true });

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));

  // 200 已回（GitHub 只关心快速响应），自动同步后台做，结果回写事件条目
  if (type === 'push' && repo && store.get('githubWebhookAutoSync') !== false && gitea.isRunning()) {
    const localName = (p.repository && p.repository.name) || repo.split('/')[1];
    autoMirrorSync(localName).then(st => {
      if (st === 'synced') entry.synced = true;
      else if (st === 'not-mirrored') entry.note = '内网无同名拉取镜像，跳过同步';
      else if (st === 'already-syncing') entry.note = '该仓库同步已在进行，跳过重复触发';
      else entry.note = '自动同步失败，看 Gitea 日志';
    }).catch(() => { entry.note = '自动同步异常'; });
  }
}

function isRunning() { return !!server; }

/** 启动监听（已在跑则幂等返回）。端口经 validPort 硬校验。 */
function start() {
  if (server) return { ok: true, port: store.get('githubWebhookPort'), already: true };
  const port = network.validPort(store.get('githubWebhookPort'));
  if (port === null) return { ok: false, error: 'Webhook 端口非法（必须是 1-65535 的整数）' };
  if (!String(store.get('githubWebhookSecret') || '')) {
    return { ok: false, error: '请先设置 Webhook Secret（GitHub 侧配 Webhook 时填同一个值）' };
  }
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => { handler(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch { /* 已响应 */ } }); });
    srv.on('error', e => {
      server = null;
      // 不取 e.code（audit-undef 的 TS 检查不认 Error 子类属性），按消息判别
      const msg = /EADDRINUSE/.test(String(e && e.message)) ? `端口 ${port} 已被占用` : `监听失败：${(e && e.message) || e}`;
      emit('error', { msg });
      resolve({ ok: false, error: msg });
    });
    srv.listen(port, '0.0.0.0', () => {
      server = srv;
      emit('started', { port });
      resolve({ ok: true, port });
    });
  });
}

function stop() {
  if (!server) return { ok: true, stopped: false };
  try { server.close(); } catch { /* 已挂 */ }
  server = null;
  return { ok: true, stopped: true };
}

/** 按当前配置收敛（启用→启动，停用→停止；端口/Secret 变更→重启）。统一 async。 */
async function reload() {
  stop();
  if (store.get('githubWebhookEnabled')) return start();
  return { ok: true, stopped: true };
}

function status() {
  const port = store.get('githubWebhookPort');
  const domain = store.get('domain') || network.getLanIPv4();
  return {
    running: !!server,
    port,
    url: `http://${domain}:${port}${WEBHOOK_PATH}`,
    secretSet: !!String(store.get('githubWebhookSecret') || ''),
    autoSync: store.get('githubWebhookAutoSync') !== false,
    enabled: !!store.get('githubWebhookEnabled'),
    events: events.slice().reverse()
  };
}

function recentEvents() { return { ok: true, events: events.slice().reverse() }; }

module.exports = { start, stop, reload, status, recentEvents, isRunning, verifySignature, onEvent, WEBHOOK_PATH };
