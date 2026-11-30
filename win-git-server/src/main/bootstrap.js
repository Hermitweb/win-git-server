// src/main/bootstrap.js — 首次运行引导（开箱即用）
//
// 目标：安装完 full 版（Gitea + PG 都内置）后，用户什么都不用点，直接就能用：
//   1. 随机生成并持久化凭据（PG 密码 / 管理员密码）
//   2. 探测局域网 IP 作为对外域名（否则别的机器克隆出来是 127.0.0.1）
//   3. 初始化便携版 PG 数据目录（initdb）并启动、建角色、建库
//   4. 写 app.ini（含 INSTALL_LOCK，跳过 Gitea Web 安装向导）
//   5. Gitea 起来后创建管理员账号
//   6. 生成**真实**的 Gitea API Token（CLI generate-access-token，不是随机假串）
//   7. 置 installed = true，下次启动自动拉起
//
// 幂等：每一步都先探测现状，已完成就跳过，重复调用安全。

const crypto = require('crypto');
const fs = require('fs-extra');
const path = require('path');
const { spawn } = require('child_process');
const store = require('./store');
const pgInstaller = require('./pg-installer');
const gitea = require('./gitea');
const network = require('./network');

// ---------- 进度事件 ----------

let listeners = [];
function emit(event, payload) {
  for (const cb of listeners) {
    try { cb({ event, payload }); } catch (e) { console.error('[bootstrap] listener error:', e); }
  }
}
function onEvent(cb) { listeners.push(cb); return () => { listeners = listeners.filter(x => x !== cb); }; }

// ---------- 凭据 ----------

// 只用字母数字，避免 ini / 连接串 / 命令行转义地狱
const ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomToken(len = 24) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

function sha256(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

/**
 * 首次运行：把空凭据填上随机值并持久化。
 * 已存在的值不动（用户可能已改过）。
 *
 * 注意：giteaApiToken **不在这里生成** —— 那是 Gitea 侧的真实凭据，
 * 随机造一个只会得到永远 401 的假 Token。真实 Token 由 ensureApiToken() 生成。
 *
 * @returns {{created:boolean, credentials:object}}
 */
function ensureSecrets() {
  const created = {};
  const need = [
    ['pgPassword', () => randomToken(20)],
    ['adminPassword', () => randomToken(16)]
  ];
  for (const [key, gen] of need) {
    const cur = store.get(key);
    if (!cur || String(cur).trim() === '') {
      const v = gen();
      store.set(key, v);
      created[key] = v;
    }
  }
  store.set('bootstrapAt', new Date().toISOString());
  return { created: Object.keys(created).length > 0, credentials: created };
}

// ---------- 对外域名（局域网 IP） ----------

/**
 * 首次运行把 domain 设成探测到的局域网 IP。
 * 127.0.0.1 只能本机访问，别的机器拿到的克隆地址会指向它自己 —— 必须换掉。
 */
function ensureDomain() {
  const cur = String(store.get('domain') || '').trim();
  if (cur && cur !== '127.0.0.1' && cur !== 'localhost') {
    return { changed: false, domain: cur };
  }
  const ip = network.getLanIPv4();
  store.set('domain', ip);
  return { changed: true, domain: ip, from: cur || '(空)' };
}

// ---------- 端口占用 ----------

/**
 * Gitea 端口被别的程序占了 → 自动往后找一个空闲端口。
 * 仅在 Gitea 没在跑的时候做，否则会把自己的端口也判成"占用"。
 */
async function ensureGiteaPortFree() {
  const cur = Number(store.get('giteaPort')) || 3000;
  if (gitea.isRunning()) return { changed: false, port: cur };
  if (await network.isPortFree(cur)) return { changed: false, port: cur };
  const free = await network.findFreePort(cur + 1);
  if (!free) return { changed: false, port: cur, error: `端口 ${cur} 被占用，且未找到可用端口` };
  store.set('giteaPort', free);
  return { changed: true, port: free, from: cur };
}

// ---------- Gitea 安装锁 ----------

/**
 * 确保 app.ini 里有 INSTALL_LOCK，让 Gitea 跳过 Web 安装向导。
 *
 * 关键：INSTALL_LOCK 必须写在 **[security]** 段里（放在文件顶部不生效！）。
 * 放错位置的后果：Gitea 会以"未安装"模式启动（弹出 Web 安装向导，
 * 可能用向导的配置覆盖掉我们写好的数据库设置），
 * 并且所有 `gitea admin ...` 子命令都会报
 * "Unable to load config file for a installed Gitea instance" 直接退出。
 *
 * 幂等：[security] 里已有 INSTALL_LOCK（无论 true/false）→ 尊重现值不重复写。
 * false 是用户在「Gitea 配置」页显式解锁（会重新进安装向导，风险自担），
 * 首启 here 只负责首次写入 true。
 */
function ensureInstallLock(iniPath) {
  if (!fs.existsSync(iniPath)) return false;
  const txt = fs.readFileSync(iniPath, 'utf8');

  // 已经有 [security] 段的 INSTALL_LOCK → 什么都不用做（尊重现值）
  if (/^\[security\][^\[]*?^\s*INSTALL_LOCK\s*=/m.test(txt)) return false;

  // 清掉历史遗留的顶层 INSTALL_LOCK（位置错了，写了也白写）
  let out = txt.replace(/^[ \t]*INSTALL_LOCK[ \t]*=.*\r?\n?/m, '');

  // 找 [security] 段，插进去；没有就新建一段
  const secMatch = out.match(/^\[security\][ \t]*\r?$/m);
  if (secMatch) {
    const idx = secMatch.index + secMatch[0].length;
    out = out.slice(0, idx) + '\nINSTALL_LOCK = true' + out.slice(idx);
  } else {
    // 顶层 key 必须排在任何 [section] 之前，所以 [security] 段要插在第一个 section 之前
    const firstSection = out.search(/^\[[^\]]+\]/m);
    const block = '\n[security]\nINSTALL_LOCK = true\n';
    if (firstSection === -1) {
      out = out.trimEnd() + '\n' + block;
    } else {
      out = out.slice(0, firstSection) + block + out.slice(firstSection);
    }
  }

  fs.writeFileSync(iniPath, out, 'utf8');
  return true;
}

// ---------- Gitea CLI 调用 ----------

// 测试注入点：覆盖 gitea.exe 位置（默认走 resources / 开发目录）
let _binOverride = null;
function _setGiteaBin(p) { _binOverride = p; }

// 测试注入点：覆盖 admin 子命令执行器（测试里不想真 spawn gitea.exe）
let _runnerOverride = null;
function _setAdminRunner(fn) { _runnerOverride = fn; }

function getGiteaBin() {
  if (_binOverride) return _binOverride;
  // dev 模式 Electron 也设 resourcesPath（指向 node_modules），须与 gitea.js 同判据
  if (process.defaultApp || !process.resourcesPath) {
    return path.join(__dirname, '..', '..', 'resources', 'gitea.exe');
  }
  return path.join(process.resourcesPath, 'gitea.exe');
}

function runGiteaAdmin(args, dataDir, iniPath) {
  if (_runnerOverride) return Promise.resolve(_runnerOverride(args, dataDir, iniPath));
  return new Promise((resolve) => {
    const bin = getGiteaBin();
    if (!fs.existsSync(bin)) return resolve({ code: -1, err: 'gitea.exe 不存在' });
    const ps = spawn(bin, ['admin', ...args, '-c', iniPath], {
      cwd: dataDir,
      windowsHide: true,
      env: { ...process.env, GITEA_WORK_DIR: dataDir }
    });
    let out = '', err = '';
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    // 没有超时就没有终态：CLI 一旦卡在锁 / 半损坏配置上，
    // finishGiteaSetup 永远不返回，首启卡片一直停在「正在创建管理员账号…」
    const timer = setTimeout(() => {
      try { ps.kill(); } catch {}
      finish({ code: -2, err: `gitea admin 超时（60s），已终止` });
    }, 60_000);
    ps.stdout.on('data', d => { out += d.toString(); });
    ps.stderr.on('data', d => { err += d.toString(); });
    ps.on('exit', code => finish({ code, out, err }));
    ps.on('error', e => finish({ code: -1, err: e.message }));
  });
}

/**
 * 从 Gitea CLI 输出里挑出真正的错误。
 *
 * Gitea 每次执行都会打一条 SCRIPT_TYPE 警告，真正有用的是 [F] 开头那行
 * 或者结尾的 "Command error:" —— 直接把整段丢给用户只会让人看不懂。
 */
function extractCliError(out, err) {
  const text = `${err || ''}\n${out || ''}`;
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (!lines.length) return '';
  const fatal = lines.filter(l => /\[F\]/.test(l));
  if (fatal.length) {
    return fatal[fatal.length - 1].replace(/^.*\[F\]\s*/, '').trim();
  }
  const cmdErr = lines.filter(l => /^Command error:/i.test(l));
  if (cmdErr.length) return cmdErr[cmdErr.length - 1];
  const useful = lines.filter(l => !/SCRIPT_TYPE|loadRepositoryFrom/.test(l));
  return (useful[useful.length - 1] || lines[lines.length - 1]).trim();
}

// ---------- Gitea 管理员 ----------

// Gitea 1.22 起保留了一批用户名，撞上会直接报 "name is reserved"
// （最典型的就是 admin —— 而 admin 恰好是很多版本的老默认值）
const RESERVED_USERNAMES = new Set([
  'admin', 'administrator', 'root', 'user', 'all', 'guest', 'help', 'api', 'assets',
  'avatar', 'captcha', 'commits', 'debug', 'error', 'explore', 'ghost', 'install',
  'issues', 'login', 'metrics', 'milestones', 'new', 'notifications', 'org', 'pulls',
  'repo', 'search', 'ssh_info', 'system', 'template', 'version', 'v2'
]);

const FALLBACK_ADMIN_USER = 'gitadmin';

/**
 * 管理员用户名合法性检查：保留字或空 → 用安全的兜底名。
 */
function pickAdminUser(preferred) {
  const p = String(preferred || '').trim();
  if (!p) return FALLBACK_ADMIN_USER;
  if (RESERVED_USERNAMES.has(p.toLowerCase())) return FALLBACK_ADMIN_USER;
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,38}$/.test(p)) return FALLBACK_ADMIN_USER;
  return p;
}

/**
 * 创建 Gitea 管理员。已存在则跳过。
 * 密码走命令行参数（Gitea CLI 没有 stdin 口令选项，1.22 实测如此）。
 */
async function ensureGiteaAdmin() {
  const dataDir = gitea.getDataDir();
  const iniPath = path.join(dataDir, 'app.ini');
  if (!fs.existsSync(iniPath)) return { ok: false, error: 'app.ini 不存在，先写配置' };

  const user = pickAdminUser(store.get('adminUser'));
  const pass = store.get('adminPassword') || '';
  if (!pass) return { ok: false, error: 'adminPassword 未设置' };
  const email = `${user}@wingitserver.local`;
  // 用户名被换过（保留字兜底）→ 同步回配置，界面上显示的才是真名
  if (store.get('adminUser') !== user) store.set('adminUser', user);

  // 先查是否已存在
  const list = await runGiteaAdmin(['user', 'list', '--admin'], dataDir, iniPath);
  const existed = list.code === 0 && list.out.includes(user);

  if (!existed) {
    emit('progress', { msg: '正在创建管理员账号…' });
    const r = await runGiteaAdmin([
      'user', 'create',
      '--username', user,
      '--password', pass,
      '--email', email,
      '--admin',
      '--must-change-password=false'
    ], dataDir, iniPath);
    if (r.code === 0) {
      store.set('adminPasswordHash', sha256(pass));
      return { ok: true, existed: false, user };
    }
    // 已存在竞态 → 再查一次
    const again = await runGiteaAdmin(['user', 'list', '--admin'], dataDir, iniPath);
    if (again.code === 0 && again.out.includes(user)) {
      store.set('adminPasswordHash', sha256(pass));
      return { ok: true, existed: true, user };
    }
    const msg = extractCliError(r.out, r.err) || `exit ${r.code}`;
    // 用户名撞保留字：换兜底名再来一次
    if (/name is reserved/i.test(msg)) {
      const alt = FALLBACK_ADMIN_USER === user ? `${user}_admin` : FALLBACK_ADMIN_USER;
      store.set('adminUser', alt);
      const r2 = await runGiteaAdmin([
        'user', 'create',
        '--username', alt,
        '--password', pass,
        '--email', `${alt}@wingitserver.local`,
        '--admin',
        '--must-change-password=false'
      ], dataDir, iniPath);
      if (r2.code === 0) {
        store.set('adminPasswordHash', sha256(pass));
        return { ok: true, existed: false, user: alt, renamed: true };
      }
      return { ok: false, error: extractCliError(r2.out, r2.err) || msg };
    }
    return { ok: false, error: msg };
  }

  // 已存在：本地口令被改过/重置过 → 同步到 Gitea
  const syncedHash = store.get('adminPasswordHash') || '';
  if (syncedHash && syncedHash !== sha256(pass)) {
    emit('progress', { msg: '正在同步新的管理员口令…' });
    const r = await runGiteaAdmin([
      'user', 'change-password',
      '--username', user,
      '--password', pass,
      '--must-change-password=false'
    ], dataDir, iniPath);
    if (r.code !== 0) {
      return { ok: false, error: extractCliError(r.out, r.err) || `同步口令失败 exit ${r.code}`, user };
    }
  }
  store.set('adminPasswordHash', sha256(pass));
  return { ok: true, existed: true, user };
}

/**
 * 从 `generate-access-token --raw` 的输出里提取 token。
 *
 * --raw 模式本该只输出 token 本身，但 Gitea 每次都会往 stdout 打一条
 * SCRIPT_TYPE 告警，混在 token 前面 —— 直接用整段输出会得到一个
 * "2026/10/24 ... [W] SCRIPT_TYPE ..." 开头的假 token，界面上全线 401。
 */
function extractToken(out) {
  const lines = String(out || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  // 从后往前找：Gitea 的 token 是 40 位十六进制
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^[A-Fa-f0-9]{40}$/.test(lines[i])) return lines[i];
  }
  // 兜底：取最后一行看起来够长的纯字母数字串
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^[A-Za-z0-9]{40,}$/.test(lines[i])) return lines[i];
  }
  return '';
}

// ---------- Gitea API Token ----------

const TOKEN_NAME = 'wingitserver-ui';

/**
 * 生成**真实**的 Gitea API Token。
 *
 * 用 CLI `gitea admin user generate-access-token --raw` —— 离线可用，不依赖
 * Web 服务起没起来，也不会因为 basic auth 失败而拿不到 Token。
 *
 * 之前这里存的是随机字符串，Gitea 根本不认识 → 界面上所有接口 401。
 */
async function ensureApiToken(force = false) {
  const dataDir = gitea.getDataDir();
  const iniPath = path.join(dataDir, 'app.ini');
  if (!fs.existsSync(iniPath)) return { ok: false, error: 'app.ini 不存在' };

  const user = pickAdminUser(store.get('adminUser'));

  // 已有 Token 且能用 → 复用（force=true 时跳过：凭据卡「重新生成」走这里轮换）
  if (!force) {
    const cur = String(store.get('giteaApiToken') || '').trim();
    if (cur) {
      const ok = await verifyApiToken(cur);
      if (ok) return { ok: true, token: cur, reused: true };
    }
  }

  // 生成新的（名字冲突时加后缀）
  const names = [TOKEN_NAME, `${TOKEN_NAME}-${Date.now().toString(36)}`];
  let lastErr = '';
  for (const name of names) {
    const r = await runGiteaAdmin([
      'user', 'generate-access-token',
      '--username', user,
      '--token-name', name,
      '--scopes', 'all',
      '--raw'
    ], dataDir, iniPath);
    if (r.code === 0) {
      const token = extractToken(r.out);
      if (token && token.length >= 20) {
        store.set('giteaApiToken', token);
        return { ok: true, token, created: true, name };
      }
      lastErr = `生成的 Token 异常: ${(r.out || '').trim().slice(0, 200)}`;
    } else {
      lastErr = extractCliError(r.out, r.err) || `exit ${r.code}`;
    }
  }
  return { ok: false, error: lastErr || '生成 API Token 失败' };
}

/**
 * 用 Token 打一次 /api/v1/user 验证是否可用
 */
async function verifyApiToken(token) {
  try {
    const fetch = require('node-fetch');
    const port = store.get('giteaPort');
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/user`, {
      headers: { Authorization: `token ${token}` },
      timeout: 5000
    });
    return res.ok;
  } catch {
    return false;
  }
}

// ---------- 防火墙 ----------

/**
 * 放行 Gitea 端口的入站规则。Windows 防火墙默认拦入站，
 * 不加规则的话同网段的机器根本连不上 —— 这是"装完连不上"的头号原因。
 */
async function ensureFirewall() {
  const port = Number(store.get('giteaPort')) || 3000;
  const rule = network.ruleName(port);
  // 返回结构固定，调用方直接读 error，不用做联合类型判断
  const base = { ok: false, created: false, elevated: false, name: rule, msg: '', error: '', cancelled: false, needAdmin: false };

  const exists = await network.firewallRuleExists(rule);
  if (exists.exists) {
    store.set('firewallRule', rule);
    store.set('firewallOk', true);
    return { ...base, ok: true, elevated: true, msg: '防火墙放行规则已存在' };
  }
  const r = await network.ensureFirewallRule(port, { promptForElevation: true });
  if (r.ok) {
    store.set('firewallRule', rule);
    store.set('firewallOk', true);
    store.set('firewallError', '');
    return { ...base, ok: true, created: !!r.created, elevated: !!r.elevated, msg: r.msg || '防火墙规则已添加' };
  }
  store.set('firewallOk', false);
  store.set('firewallError', r.error || '未知错误');
  return {
    ...base,
    created: !!r.created,
    elevated: !!r.elevated,
    cancelled: !!r.cancelled,
    needAdmin: !!r.needAdmin,
    error: r.error || '未知错误',
    msg: r.error || '未知错误'
  };
}

// ---------- 编排 ----------

/**
 * 完整的首次运行引导。只做 PG 侧（不需要 Gitea 已运行）。
 * @returns {{ok:boolean, steps:Array, credentials?:object, iniPath?:string|null, error?:string}}
 */
async function prepareBackend() {
  const steps = [];

  // 1) 随机凭据
  const sec = ensureSecrets();
  steps.push({ step: 'secrets', ok: true, created: sec.created });
  emit('progress', { msg: '已生成随机凭据' });

  // 2) 对外域名：局域网 IP
  const dom = ensureDomain();
  steps.push({ step: 'domain', ok: true, domain: dom.domain, changed: dom.changed });
  if (dom.changed) emit('progress', { msg: `对外地址已设为 ${dom.domain}` });

  // 3) Gitea 端口占用检查
  const port = await ensureGiteaPortFree();
  steps.push({ step: 'port', ok: !port.error, port: port.port, changed: port.changed, error: port.error });
  if (port.changed) emit('progress', { msg: `Gitea 端口已调整为 ${port.port}` });

  // 4) 数据目录（仓库 / LFS / 附件 / 头像）
  const dirs = [
    ['repoRoot', store.get('repoRoot')],
    ['lfsPath', store.get('lfsPath')],
    ['attachmentPath', store.get('attachmentPath')],
    ['avatarPath', store.get('avatarPath')]
  ];
  const badDirs = [];
  for (const [name, p] of dirs) {
    if (!p) { badDirs.push(`${name} 未配置`); continue; }
    try { fs.ensureDirSync(p); }
    catch (e) { badDirs.push(`${name} 无法创建（${e.code || e.message}）：${p}`); }
  }
  steps.push({ step: 'datadirs', ok: badDirs.length === 0, error: badDirs.join('；') || undefined });
  if (badDirs.length) {
    return { ok: false, steps, iniPath: null, error: `数据目录不可用：${badDirs.join('；')}` };
  }

  // 5) Gitea.exe 是否存在
  const bin = getGiteaBin();
  const hasGitea = fs.existsSync(bin);
  steps.push({ step: 'gitea-binary', ok: hasGitea, path: bin });

  // 6) 写 app.ini
  let iniPath = null;
  try {
    iniPath = gitea.writeAppIni();
    steps.push({ step: 'app-ini', ok: true, path: iniPath });
  } catch (e) {
    steps.push({ step: 'app-ini', ok: false, error: e.message });
    return { ok: false, steps, iniPath: null, error: `写 app.ini 失败：${e.message}` };
  }

  // 7) INSTALL_LOCK
  try {
    const locked = ensureInstallLock(iniPath);
    steps.push({ step: 'install-lock', ok: true, patched: locked });
  } catch (e) {
    steps.push({ step: 'install-lock', ok: false, error: e.message });
  }

  // 8) PG：initdb + start + 建角色建库
  emit('progress', { msg: '正在初始化 PostgreSQL…' });
  const pg = await pgInstaller.initDataAndStart();
  steps.push({ step: 'postgres', ok: !!pg.ok, error: pg.error, msg: pg.msg });
  if (!pg.ok) {
    return {
      ok: false, steps, iniPath,
      error: pg.error || 'PostgreSQL 启动失败'
    };
  }

  return { ok: true, steps, credentials: sec.created, iniPath };
}

/**
 * Gitea 起来之后调用：创建管理员 → 生成真实 API Token → 置 installed。
 */
async function finishGiteaSetup() {
  const admin = await ensureGiteaAdmin();
  if (!admin.ok) return admin;

  emit('progress', { msg: '正在生成 API Token…' });
  const token = await ensureApiToken();
  if (!token.ok) {
    // Token 失败不该让整个引导失败：管理员已建好，界面仍可用
    console.warn('[bootstrap] API Token 生成失败：', token.error);
  }

  store.set('installed', true);
  store.set('installedAt', new Date().toISOString());
  return { ok: true, ...admin, token: token.ok ? token.token : null, tokenError: token.error };
}

/**
 * 给 UI 用的凭据摘要（不回传 PG 密码）
 */
function credentialsSummary() {
  const domain = store.get('domain') || '127.0.0.1';
  const port = store.get('giteaPort');
  return {
    adminUser: store.get('adminUser'),
    adminPassword: store.get('adminPassword'),
    // 面板的 API Token 也在凭据卡展示（显示/复制/重生成一条龙），泄漏自救不再需要碰配置文件
    giteaToken: store.get('giteaApiToken'),
    pgHost: store.get('pgHost'),
    pgPort: store.get('pgPort'),
    pgUser: store.get('pgUser'),
    pgDatabase: store.get('pgDatabase'),
    domain,
    giteaPort: port,
    giteaUrl: `http://${domain}:${port}/`,
    localUrl: `http://127.0.0.1:${port}/`,
    lanUrl: `http://${domain}:${port}/`,
    firewallOk: store.get('firewallOk'),
    bootstrapAt: store.get('bootstrapAt')
  };
}

/**
 * 管理员帮用户改密码：走 Gitea 自带 CLI `admin user change-password`。
 * （OpenAPI 的 AdminUserEdit 不含 password，API 改不了别人的密码；
 *  CLI 与 bootstrap 建号是同一套路径，不依赖 HTTP 服务在跑。）
 * @returns {Promise<{ok:boolean, error?:string}>}
 */
async function adminChangePassword(username, password) {
  const bin = getGiteaBin();
  if (!fs.existsSync(bin)) return { ok: false, error: 'gitea.exe 不存在，无法改密' };
  const dataDir = gitea.getDataDir();
  const iniPath = path.join(dataDir, 'app.ini');
  const r = await runGiteaAdmin(
    ['user', 'change-password', String(username), String(password)], dataDir, iniPath);
  if (r.code === 0) return { ok: true };
  return { ok: false, error: extractCliError(r.out, r.err) || `命令失败（退出码 ${r.code}）` };
}

module.exports = {
  randomToken,
  sha256,
  onEvent,
  ensureSecrets,
  ensureDomain,
  ensureGiteaPortFree,
  ensureInstallLock,
  pickAdminUser,
  ensureGiteaAdmin,
  ensureApiToken,
  extractToken,
  extractCliError,
  verifyApiToken,
  ensureFirewall,
  getGiteaBin,
  _setGiteaBin,
  _setAdminRunner,
  adminChangePassword,
  prepareBackend,
  finishGiteaSetup,
  credentialsSummary
};
