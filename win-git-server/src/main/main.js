const { app, BrowserWindow, ipcMain, safeStorage, Menu, shell, dialog, nativeTheme, Tray } = require('electron');
const path = require('path');

// ============== 应用身份 + userData（必须在依赖它的模块之前） ==============
// app.setName 决定打包版默认 userData；setPath 显式钉到 Roaming/WinGitServer。
// 这个 setPath 必须早于 require('./store') —— store（及 electron-store）会在
// 实例化时读取 userData 决定配置文件位置。历史版本把它放在一堆 require 之后，
// 导致配置散落到 win-git-server / Electron / electron-store-nodejs 三处。
app.setName('WinGitServer');
app.setAppUserModelId('com.yourteam.wingitserver');  // Windows 任务栏分组 ID
app.setPath('userData', path.join(process.env.APPDATA || process.env.USERPROFILE, 'WinGitServer'));

const http = require('http');
const fs = require('fs-extra');
const store = require('./store');
const secret = require('./secret-store');
const password = require('./password-policy');
const gitea = require('./gitea');
const giteaInstaller = require('./gitea-installer');
const pgInstaller = require('./pg-installer');
const bootstrap = require('./bootstrap');
const versionCheck = require('./version-check');
const mcp = require('./mcp');
const backup = require('./backup');
const scheduler = require('./scheduler');
const updater = require('./updater');
const github = require('./github');
const githubOauth = require('./github-oauth');
const githubWebhook = require('./github-webhook');
const gitee = require('./gitee');
const giteeOauth = require('./gitee-oauth');
const storageInfo = require('./storage-info');
const api = require('../shared/api');

// 显式提前初始化 store：触发历史配置迁移（如有）并建好规范配置文件，
// 确保后续所有模块拿到的都是 Roaming/WinGitServer/wingitserver-config.json。
store.init();

// ============== 单实例锁（防止双开） ==============
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  // 第二个实例：直接退出，让第一个实例获得焦点
  app.quit();
  process.exit(0);
}

// ============== 全局错误处理 ==============
process.on('uncaughtException', (e) => {
  console.error('[uncaughtException]', e);
  if (win && !win.isDestroyed()) {
    dialog.showErrorBox('未捕获异常', String(e.stack || e.message || e));
  }
});
process.on('unhandledRejection', (e) => {
  console.error('[unhandledRejection]', e);
});

// stdout/stderr 可能被关掉的管道持有（开发时 `npm start | xxx` 管道提前结束
// 就会 EPIPE）。EPIPE 是流上的异步 error 事件，不挂监听会变成未捕获异常
// → 弹错误框打断用户。属于"管道被关"的正常情况，直接忽略。
for (const s of [process.stdout, process.stderr]) {
  if (!s) continue;
  s.on('error', (e) => {
    if (e && e.code === 'EPIPE') return;
    console.error('[stream error]', e);
  });
}

let win = null;
let splashWin = null;
let tray = null;
let isQuitting = false;  // 区分"关窗到托盘"和"真正退出"

// ============== Gitea API 白名单 ==============
// 防止渲染端被注入后调任意 Gitea API。方法 + 路径双约束。
const METHOD_WHITELIST = {
  PUT: [
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/topics$/    // 整体替换仓库 topics（编辑仓库面板）
  ],
  GET: [
    /^\/api\/v1\/repos\/search/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+$/,             // get repo
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/mirrors$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/push_mirrors$/,
    // 仓库详情下钻（Issue / PR / 分支 / 提交）
    // 注意：带查询串（state / limit / page）是常态，必须用 (\?.*)? 放行
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/issues(\?.*)?$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/issues\/\d+(\?.*)?$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments(\?.*)?$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/pulls(\?.*)?$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/pulls\/\d+(\?.*)?$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/branches/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/hooks(\?.*)?$/,   // 仓库 Webhook 列表
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/commits/,
    // 协作面板（全局 Issue / PR，带 state / limit 查询串）
    /^\/api\/v1\/issues(\?.*)?$/,
    /^\/api\/v1\/pulls(\?.*)?$/,
    // 组织与权限
    /^\/api\/v1\/orgs(\?.*)?$/,
    /^\/api\/v1\/orgs\/[^/]+$/,                    // 组织详情（编辑面板预填）
    /^\/api\/v1\/orgs\/[^/]+\/members(\?.*)?$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/collaborators(\?.*)?$/,
    // 分支保护规则（branches tab 显示保护状态用，带 limit 查询串）
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/branch_protections(\?.*)?$/,
    // 镜像同步状态（admin 视角看所有镜像仓库的同步结果）
    /^\/api\/v1\/admin\/repos/,
    /^\/api\/v1\/admin\/users$/,
    /^\/api\/v1\/users\/[^/]+\/tokens$/,            // 列出 token
    /^\/api\/v1\/users\/[^/]+\/repos(\?.*)?$/,   // 用户仓库（按用户看仓库数）
    /^\/api\/v1\/users\/[^/]+\/actions(\?.*)?$/,   // 用户最近活动（最近提交时间）
    /^\/api\/v1\/version$/,
    /^\/api\/v1\/user$/,
    /^\/api\/v1\/user\/repos$/,
    // Release 管理（列表 / 单个 / 按标签 / 资产列表）
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/releases(\?.*)?$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/releases\/tags\/[^/]+$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/releases\/\d+(\?.*)?$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/releases\/\d+\/assets(\?.*)?$/,
    // 代码浏览（contents 的 path 可含 /，用 [^?]* 而非 [^/]+；?ref= 指定分支）
    // 根目录是 contents/?ref=main（path 段为空），故 [^?]* 匹配空串后必须再放行 ?query
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/contents\/?[^?]*(\?.*)?$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/raw\/?[^?]*(\?.*)?$/,
    // 软件包（owner 作用域：列出某 owner 的包，带 type/limit 查询串）
    /^\/api\/v1\/packages\/[^/]+(\?.*)?$/,
    /^\/api\/v1\/packages\/[^/]+\/[^/]+\/[^/]+\/[^/]+\/files(\?.*)?$/
  ],
  POST: [
    /^\/api\/v1\/orgs$/,                            // 创建组织（面板内闭环）
    /^\/api\/v1\/admin\/users$/,                    // 创建用户
    /^\/api\/v1\/user\/repos$/,                     // 创建仓库
    /^\/api\/v1\/users\/[^/]+\/tokens$/,            // 创建 token（每个用户的 token）
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/issues$/,      // 新建 Issue
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/, // 发 Issue 评论
    /^\/api\/v1\/repos\/migrate$/,                  // 拉取镜像
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/push_mirrors$/, // 推送镜像（Gitea 1.22 端点）
    // 权限授权
    /^\/api\/v1\/orgs\/[^/]+\/members$/,            // 组织加成员（role: read/write/admin）
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/collaborators\/[^/]+$/, // 仓库加协作者（permission）
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/transfer$/,   // 仓库转移（new_owner）
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/branch_protections$/, // 新建分支保护规则
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/mirror-sync$/,        // 拉取镜像手动同步
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/push_mirrors-sync$/,  // 推送镜像手动同步（全部）
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/branches$/,           // 新建分支
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/hooks$/,              // 新增仓库 Webhook
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/pulls$/,              // 新建 PR
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/merge$/,  // 合并 PR
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/hooks\/\d+\/test$/,   // 测试仓库 Webhook
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/releases$/            // 新建 Release（body 带 tag_name）
  ],
  PATCH: [
    /^\/api\/v1\/repos\/[^/]+\/[^/]+$/,             // 更新仓库（改名/描述/可见性/归档/默认分支/镜像间隔）—— Gitea 1.22 用 PATCH，PUT 是 405
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/issues\/\d+$/, // 关闭/重开 Issue
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/,  // 关闭 PR
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/releases\/\d+$/, // 编辑 Release（name/body/draft/prerelease）
    /^\/api\/v1\/admin\/users\/[^/]+$/,              // 改角色/锁定/邮箱/全名（AdminEditUser）
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/branch_protections\/[^/]+$/, // 改分支保护规则
    /^\/api\/v1\/orgs\/[^/]+$/,                      // 编辑组织（描述/可见性）
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/push_mirrors\/[^/]+$/,      // 编辑推送镜像（间隔/地址）
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/hooks\/\d+$/,               // 编辑仓库 Webhook（URL/事件/启停）
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/issues\/comments\/\d+$/     // 编辑 Issue 评论
  ],
  DELETE: [
    /^\/api\/v1\/repos\/[^/]+\/[^/]+$/,             // 删除仓库（body 可带 auto_mirror/remove_mirror）
    /^\/api\/v1\/admin\/users\/[^/]+$/,             // 删除用户
    /^\/api\/v1\/orgs\/[^/]+$/,                     // 删除组织
    /^\/api\/v1\/orgs\/[^/]+\/members\/[^/]+$/,     // 移出组织
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/collaborators\/[^/]+$/, // 取消协作者
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/branch_protections\/[^/]+$/, // 删除分支保护规则
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/branches\/[^/]+$/,           // 删除分支
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/push_mirrors\/[^/]+$/,       // 删除推送镜像
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/hooks\/\d+$/,                // 删除仓库 Webhook
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/issues\/comments\/\d+$/,     // 删除 Issue 评论
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/releases\/\d+$/,             // 删除 Release（按 release ID）
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/releases\/assets\/\d+$/,    // 删除 Release 单个附件
    /^\/api\/v1\/packages\/[^/]+\/[^/]+\/[^/]+\/[^/]+$/           // 删除软件包版本（owner/type/name/version）
  ]
};
function isAllowed(method, p) {
  const list = METHOD_WHITELIST[method.toUpperCase()];
  if (!list) return false;                            // 未列出的方法（如 OPTIONS/HEAD）一律禁
  return list.some(re => re.test(p));
}

// ============== 首次安装：初始化管理员 + 生成 API Token ==============
//
// 注意：以前这里走 HTTP API 建管理员，而 bootstrap 已经用 CLI 建过同一个管理员，
// API 再建一次必然返回 422 → 抛异常 → 明明初始化成功了却报"启动失败"。
// 现在统一走 bootstrap（幂等，CLI 建号 + CLI 生成真实 Token）。
async function runSetupInit() {
  try {
    // 强密码策略校验
    const pwCheck = password.checkPassword(store.get('adminPassword'));
    if (!pwCheck.ok) {
      return { ok: false, error: `管理员密码不符合策略：${pwCheck.reason}` };
    }
    const r = await gitea.start();   // 内部：prepareBackend → 起 Gitea → finishGiteaSetup
    if (!r.ok) {
      return { ok: false, error: r.msg || r.error || 'Gitea 启动失败', steps: r.steps };
    }
    api.configure(`http://127.0.0.1:${store.get('giteaPort')}`, store.get('giteaApiToken'));
    return { ok: true, port: store.get('giteaPort'), firstTime: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ============== 统一的启动服务流程 ==============
// 手动点「启动服务」和首启自动引导走同一条路径，避免两套逻辑各修各的
// ============== 本机控制 API（仅回环 + Bearer Token，给内置 MCP 的本机特权工具用） ==============
// 只暴露：状态 / 服务启停 / 备份创建与校验 / 存储路径只读。
// 恢复 / 删除 / 配置写入等破坏性操作刻意不开放——那些必须留人在面板里做。
// 端口常量与体检探测（health.js → control-addr.probe）共用同一份，避免绑定顺序与探测顺序漂移
const controlAddr = require('./control-addr');
const CONTROL_PORT = controlAddr.CONTROL_PORT;
const CONTROL_PORT_FALLBACKS = controlAddr.CONTROL_PORT_FALLBACKS;

/**
 * 绑定本机控制 API。端口被占用时往后回退几个，并把真实地址回写给 mcp 配置生成器
 * （mcp.js 不再硬编码 3875，否则回退后 MCP 特权工具还去连旧端口，只会拿到连接失败）。
 */
function startControlApi() {
  const server = http.createServer((req, res) => {
    handleControl(req, res).catch(() => { try { res.writeHead(500); res.end('{"ok":false,"error":"internal"}'); } catch { /* 已响应 */ } });
  });
  const attempt = (i) => {
    const port = i === 0 ? CONTROL_PORT : CONTROL_PORT_FALLBACKS[i - 1];
    server.once('error', (e) => {
      if (((/** @type {any} */ (e)).code === 'EADDRINUSE') && i < CONTROL_PORT_FALLBACKS.length) {
        console.warn(`[control-api] ${port} 被占用，尝试 ${CONTROL_PORT_FALLBACKS[i]}`);
        attempt(i + 1);
      } else {
        // 绑定不上就让 mcp 侧明确报「未启用」，而不是拿着连不上的地址反复失败
        controlAddr.set('');
        console.error(`[control-api] 启动失败（${port}）：${e.message}——内置 MCP 的本机控制工具将不可用`);
      }
    });
    server.listen(port, '127.0.0.1', () => {
      controlAddr.set(`http://127.0.0.1:${port}`);
      console.log(`[control-api] listening on http://127.0.0.1:${port}`);
    });
  };
  attempt(0);
}

// 后台重启状态：防止并发触发，同时让 /service/restart 立即返回
let restarting = false;

async function handleControl(req, res) {
  const token = store.get('giteaApiToken') || '';
  const auth = String(req.headers.authorization || '');
  if (!token || auth !== `Bearer ${token}`) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end('{"ok":false,"error":"unauthorized"}');
    return;
  }
  const url = new URL(req.url, `http://127.0.0.1:${CONTROL_PORT}`);
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const body = await new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); } });
  });
  switch (`${req.method} ${url.pathname}`) {
    case 'GET /status': {
      const pgRunning = await pgInstaller.isPortOpen(store.get('pgHost') || '127.0.0.1', store.get('pgPort') || 5432, 500);
      json(200, { ok: true, gitea: gitea.isRunning(), pgRunning, port: store.get('giteaPort') || 3000 });
      return;
    }
    case 'POST /service/start':
      json(200, await startService({ auto: false }));
      return;
    case 'POST /service/stop': {
      const g = await gitea.stopAll();
      const pg = await pgInstaller.stopPgServer();
      json(200, { ok: true, gitea: g, pg });
      return;
    }
    case 'POST /service/restart': {
      // 重启是长操作：停 PG（≤30s）+ 起 Gitea（健康检查最长 120s）+ 引导，最坏能到数分钟。
      // 同步等会让控制 API / MCP 工具一直挂起（实测 300s 无响应），这里改为受理即返回，
      // 调用方轮询 GET /status 获取结果；并发重启只跑一次。
      if (restarting) {
        json(202, { ok: true, accepted: true, alreadyRunning: true, message: '重启已在进行中' });
        return;
      }
      restarting = true;
      json(202, { ok: true, accepted: true, message: '重启已开始，请用 /status 轮询结果' });
      const watchdog = setTimeout(() => {
        console.error('[control-api] 重启超过 180s 仍在后台执行（不阻塞接口，可用 /status 观察）');
      }, 180_000);
      (async () => {
        try {
          await gitea.stopAll();
          await pgInstaller.stopPgServer();
          const r = await startService({ auto: false });
          console.log('[control-api] 重启完成:', r && r.ok ? 'ok' : 'failed');
        } catch (e) {
          console.error('[control-api] 重启失败:', (e && e.message) || e);
        } finally {
          clearTimeout(watchdog);
          restarting = false;
        }
      })();
      return;
    }
    case 'GET /backups':
      json(200, { ok: true, items: backup.listBackups(), dir: backup.backupDir() });
      return;
    case 'POST /backups/create':
      json(200, await backup.createBackup());
      return;
    case 'POST /backups/verify': {
      // 路径守卫与 IPC 同标准（见 isInsideBackupDir）
      if (!isInsideBackupDir(body.file)) {
        return json(400, { ok: false, error: 'file 必须是备份目录内的文件名' });
      }
      json(200, await backup.verifyBackup(path.resolve(String(body.file)), String(body.passphrase || '')));
      return;
    }
    case 'GET /storage/paths':
      json(200, { ok: true, paths: storageInfo.pathsInfo() });
      return;
    default:
      json(404, { ok: false, error: 'not found' });
  }
}
async function startService({ auto = false } = {}) {
  // 新一轮初始化：通知渲染端清空上一次的步骤清单
  emitBootstrap('start', { msg: '开始初始化' });

  // 0) Gitea 二进制是否存在，不存在则返回需先安装
  if (!giteaInstaller.isInstalled()) {
    const st = giteaInstaller.getStatus();
    return {
      ok: false,
      needInstall: true,
      error: `Gitea 二进制缺失：${st.finalPath}\n请使用「系统设置 → Gitea 安装」一键下载，或手动放置 gitea.exe`,
      status: st
    };
  }

  const firstTime = !store.get('installed');
  const portBefore = Number(store.get('giteaPort')) || 3000;
  const r = await gitea.start();
  if (!r.ok) {
    // 非首启路径也要给渲染层一个终态，否则首启卡片会永远停在最后一个进度事件
    if (!firstTime) emitBootstrap('error', { msg: r.msg || r.error || '启动失败' });
    return { ok: false, error: r.msg || r.error || '启动失败', steps: r.steps, firstTime };
  }

  // 端口占用自动改端口（bootstrap.ensureGiteaPortFree）不能静默发生：
  // 克隆地址、防火墙规则都跟着端口走，用户必须知道端口变了
  const portAfter = Number(store.get('giteaPort')) || 3000;
  if (portAfter !== portBefore) {
    toast(`HTTP 端口 ${portBefore} 被其他程序占用，已自动改用 ${portAfter}（配置已保存）——请把新的克隆地址发给同事`, false);
  }

  // 用真实 Token 配置 API（bootstrap 已生成）
  api.configure(`http://127.0.0.1:${store.get('giteaPort')}`, store.get('giteaApiToken'));

  if (firstTime) {
    await afterFirstStart({ auto });
  } else {
    // 已安装的常规启动：silent 完成态（隐藏首启卡片但不弹向导/不 toast）
    emitBootstrap('done', { msg: 'Gitea 已启动', credentials: bootstrap.credentialsSummary(), silent: true });
  }
  return {
    ok: true,
    port: store.get('giteaPort'),
    firstTime,
    credentials: bootstrap.credentialsSummary()
  };
}

/**
 * 首启收尾：放行防火墙 + 打开浏览器（让用户立刻能登录用）
 */
async function afterFirstStart({ auto = false } = {}) {
  // 防火墙：Windows 默认拦入站，不开规则同网段连不上
  try {
    emitBootstrap('progress', { msg: '正在配置 Windows 防火墙放行规则…' });
    const fw = await bootstrap.ensureFirewall();
    if (fw.ok) {
      emitBootstrap('progress', { msg: '防火墙已放行 Gitea 端口，局域网可访问' });
    } else {
      emitBootstrap('warn', { msg: `防火墙规则未添加：${fw.error || '未知原因'}。局域网访问可能受限。` });
    }
  } catch (e) {
    console.error('[main] 防火墙配置失败:', e);
  }

  // 打开浏览器：让用户直接进 Gitea 登录（开机自启 --hidden 时不打扰）
  const silent = process.argv.includes('--hidden');
  if (!silent && store.get('autoOpenBrowser') !== false && !store.get('openedBrowserOnce')) {
    store.set('openedBrowserOnce', true);
    const url = `http://127.0.0.1:${store.get('giteaPort')}/`;
    try {
      shell.openExternal(url);
      emitBootstrap('progress', { msg: `已在浏览器打开 ${url}` });
    } catch (e) {
      console.error('[main] 打开浏览器失败:', e);
    }
  }
}

// ============== 启动前 PG 预检 ==============
async function pingPg() {
  const net = require('net');
  const host = store.get('pgHost');
  const port = Number(store.get('pgPort'));
  return new Promise(resolve => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok, msg) => { if (done) return; done = true; sock.destroy(); resolve({ ok, msg }); };
    sock.setTimeout(3000);
    sock.once('connect', () => finish(true, 'ok'));
    sock.once('timeout', () => finish(false, `TCP 连接超时 (${host}:${port})`));
    sock.once('error', (e) => {
      const code = (/** @type {any} */ (e)).code || 'ERR';
      finish(false, `${code}: ${e.message}`);
    });
    sock.connect(port, host);
  });
}

// ============== 提示（主进程） ==============
// 托盘操作没有渲染端上下文时用原生弹窗；窗口可见时走前端 toast，不打断操作
function toast(message, ok = true) {
  const text = String(message ?? '');
  console.log(`[toast]${ok ? ' OK ' : ' ERR'} ${text}`);
  if (win && !win.isDestroyed() && win.isVisible()) {
    try { win.webContents.send('app:toast', { message: text, ok }); } catch {}
    return;
  }
  try {
    dialog.showMessageBox({
      type: ok ? 'info' : 'error',
      message: text,
      buttons: ['好'],
      noLink: true
    });
  } catch (e) {
    console.error('[toast] 弹窗失败:', e);
  }
}

// ============== 启动 Splash 窗口 ==============
/**
 * 非交互会话（无桌面）探测：
 * 服务 / SSH / 计划任务启动时没有可用的交互桌面，托盘与窗口无法渲染。
 * 此时跳过 GUI、只跑后台（IPC / 调度 / 更新 / 控制 API / Gitea）。
 *
 * 判定：
 *  - WGS_HEADLESS=1          显式强制 headless（部署进服务时最可靠）
 *  - SESSIONNAME=Services    Windows 服务固定在 Session 0，无交互桌面
 * 其余（Console / RDP-Tcp#N 等）视为有桌面；SSH 登录通常是 Console，不误判。
 */
function isHeadlessSession() {
  try {
    if (process.env.WGS_HEADLESS === '1') return true;
    return /^Services$/i.test(String(process.env.SESSIONNAME || ''));
  } catch {
    return false;
  }
}

function showSplash() {
  // 非交互会话（服务 / SSH / 计划任务，无桌面）：不建窗口，避免 new BrowserWindow 抛错
  // 中断 whenReady、连带跳过 updater/scheduler/autoStartService。后台任务照常跑。
  if (isHeadlessSession()) return null;
  if (splashWin && !splashWin.isDestroyed()) return splashWin;
  splashWin = new BrowserWindow({
    width: 480, height: 300, frame: false, transparent: false, resizable: false,
    alwaysOnTop: true, skipTaskbar: true, show: false,
    backgroundColor: '#010102',   // = 深色主题的 --canvas，要和 splash.html 对齐
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  splashWin.loadFile(path.join(__dirname, '..', 'renderer', 'splash.html'));
  // splash 窗口是 sandbox 且没有 preload，版本号只能由主进程注入
  // （以前这里写死 v1.0.4，从没更新过；注意 main.js 在 src/main/ 下，必须 ../.. 才到项目根）
  splashWin.webContents.on('dom-ready', () => {
    try {
      const pkg = require('../../package.json');
      const label = `v${pkg.version} · 正在启动…`;
      splashWin.webContents.executeJavaScript(
        `document.getElementById('splashVer').textContent = ${JSON.stringify(label)};`
      );
    } catch (e) { /* 版本号取不到就算了，不影响启动 */ }
  });
  splashWin.once('ready-to-show', () => splashWin.show());
  return splashWin;
}

function hideSplash() {
  if (splashWin && !splashWin.isDestroyed()) {
    setTimeout(() => {
      try { splashWin.close(); } catch {}
      splashWin = null;
    }, 400);  // 让 splash 平滑淡出
  }
}

// ============== 创建主窗口（无边框 + 自绘标题栏） ==============
function createWindow() {
  // 非交互会话：不建主窗口，任何调用点（activate / second-instance / toggleWindow）自动 no-op
  if (isHeadlessSession()) return null;
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 1024, minHeight: 720,
    title: 'WinGitServer',
    show: false,                        // 先隐藏，等 ready-to-show
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0A1122' : '#E9F1FC',
    autoHideMenuBar: true,
    frame: false,                       // ★ 无边框（用自绘标题栏）
    titleBarStyle: 'hidden',
    icon: getAppIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,                   // preload 需要 CommonJS
      webSecurity: true,
      spellcheck: false
    }
  });

  // 屏蔽所有 Electron 默认菜单
  Menu.setApplicationMenu(null);

  // 屏蔽 renderer 默认快捷键（DevTools / Reload / Print）
  win.webContents.on('before-input-event', (event, input) => {
    // F12 / Ctrl+Shift+I / Ctrl+R / Ctrl+P 全屏蔽
    if (input.key === 'F12' ||
        (input.control && input.shift && (input.key === 'I' || input.key === 'i' || input.key === 'J' || input.key === 'j')) ||
        (input.control && (input.key === 'R' || input.key === 'r' || input.key === 'P' || input.key === 'p'))) {
      if (process.argv.includes('--dev')) return;  // dev 模式放开
      event.preventDefault();
    }
  });

  // 屏蔽新窗口打开（防止被注入后 window.open）
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      shell.openExternal(url);  // 外链用系统浏览器
    }
    return { action: 'deny' };
  });

  // 屏蔽外链导航
  win.webContents.on('will-navigate', (event, url) => {
    // 与 setWindowOpenHandler 同标准：只允许 http(s) 外链进系统浏览器；
    // 其他协议（file/smb/ms-xxx…）一律拦下，防任意协议被触发
    if (!url.startsWith('file://')) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });

  // 屏蔽默认右键菜单（renderer 自绘）
  win.webContents.on('context-menu', (event) => event.preventDefault());

  // 加载页面
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  win.once('ready-to-show', () => {
    hideSplash();
    if (process.argv.includes('--hidden')) {
      // 开机自启模式：直接进托盘
      return;
    }
    win.show();
  });

  // 关闭按钮 → 进托盘（不退出进程）
  win.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      win.hide();
      return false;
    }
  });

  win.on('closed', () => { win = null; });
}

// ============== 单实例回调（第二个实例启动时让第一个显示） ==============
app.on('second-instance', () => {
  showWindow();
});

function getAppIcon() {
  // 打包后 icons 在 resources/build/，开发模式在 build/
  const candidates = [
    path.join(process.resourcesPath || '', 'build', 'icon.ico'),
    path.join(__dirname, '..', '..', 'build', 'icon.ico'),
    path.join(__dirname, '..', '..', 'build', 'icon.png'),
    path.join(__dirname, '..', '..', 'resources', 'icon.png')
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return undefined;
}

function getTrayIconPath() {
  const candidates = [
    path.join(process.resourcesPath || '', 'build', 'tray-16.png'),
    path.join(__dirname, '..', '..', 'build', 'tray-16.png'),
    path.join(__dirname, '..', '..', 'build', 'icon.png')
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return undefined;
}

// ============== 系统托盘 ==============
function createTray() {
  if (tray) return tray;
  const iconPath = getTrayIconPath();
  if (!iconPath) return null;
  try {
    tray = new Tray(iconPath);
    tray.setToolTip('WinGitServer — 内网 Git 仓库管理');
    rebuildTrayMenu();
    // 单击托盘图标：显示/隐藏主窗口
    tray.on('click', () => toggleWindow());
    // 双击托盘：确保显示
    tray.on('double-click', () => showWindow());
    return tray;
  } catch (e) {
    console.error('[tray] 创建失败：', e);
    return null;
  }
}

function rebuildTrayMenu() {
  if (!tray) return;
  const running = gitea.isRunning();
  const menu = Menu.buildFromTemplate([
    { label: '打开主界面', click: () => showWindow() },
    { type: 'separator' },
    {
      label: running ? '✓ 服务运行中' : '○ 服务已停止',
      enabled: false
    },
    {
      label: running ? '重启 Gitea' : '启动服务',
      click: async () => {
        if (running) {
          const r = await gitea.restart();
          toast(r.ok ? 'Gitea 已重启' : ('重启失败：' + (r.error || r.msg)), r.ok);
          rebuildTrayMenu();
        } else {
          // 与右上角「启动服务」同一条全链路：PG + Gitea + 遗留进程接管
          const r = await gitea.start();
          toast(r.ok ? '服务已启动' : ('启动失败：' + (r.error || r.msg)), r.ok);
          rebuildTrayMenu();
        }
      }
    },
    { type: 'separator' },
    {
      label: '设置开机自启',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => {
        app.setLoginItemSettings({ openAtLogin: item.checked, args: ['--hidden'] });
      }
    },
    { type: 'separator' },
    { label: '彻底退出', click: () => { isQuitting = true; app.quit(); } }
  ]);
  tray.setContextMenu(menu);
}

function showWindow() {
  if (!win || win.isDestroyed()) {
    createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function hideWindow() {
  if (win && !win.isDestroyed()) win.hide();
}

function toggleWindow() {
  if (!win || win.isDestroyed()) return createWindow();
  if (win.isVisible() && !win.isMinimized()) hideWindow();
  else showWindow();
}

// ============== IPC 处理 ==============
// 全部包 try/catch，错误返回 `{ok:false, error}`，避免渲染端拿到 undefined
function safeHandle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      return await fn(event, ...args);
    } catch (e) {
      console.error(`[ipc:${channel}]`, e);
      return { ok: false, error: e.message || String(e) };
    }
  });
}

safeHandle('gitea:start', async () => {
  // 统一走 startService：手动点击与首启自动引导共用一条路径
  return startService({ auto: false });
});
safeHandle('gitea:stop', async () => {
  // 全停：Gitea（含上次会话遗留的孤儿进程）+ PostgreSQL，和「启动服务」对称
  const g = await gitea.stopAll();
  const pg = await pgInstaller.stopPgServer();
  return { ok: true, gitea: g, pg };
});
ipcMain.handle('gitea:status', () => ({ running: gitea.isRunning() }));

// 仪表盘「服务状态」行：Gitea 运行态 + PG 端口探活
ipcMain.handle('service:status', async () => {
  const giteaRunning = gitea.isRunning();
  const host = store.get('pgHost') || '127.0.0.1';
  const port = Number(store.get('pgPort')) || 5432;
  const net = require('net');
  const pg = await new Promise(resolve => {
    const s = new net.Socket();
    let done = false;
    const finish = (ok, msg) => { if (done) return; done = true; s.destroy(); resolve({ ok, msg }); };
    s.setTimeout(1000);
    s.once('connect', () => finish(true, `已连接 ${host}:${port}`));
    s.once('timeout', () => finish(false, `${host}:${port} 连接超时`));
    s.once('error', (e) => finish(false, ((/** @type {any} */ (e)).code || e.message)));
    s.connect(port, host);
  });
  return { ok: true, gitea: { running: giteaRunning, port: store.get('giteaPort') }, pg };
});

safeHandle('gitea:logs',     () => ({ ok: true, ...gitea.getLogs() }));
ipcMain.handle('gitea:logs:clear', () => { gitea.clearLogs(); return { ok: true }; });

// Gitea 落盘日志（logs/ 目录）：列表 + 读尾端 + 截断/删除 + 打开位置。界面「日志」页两个来源都管
ipcMain.handle('gitea:logs:files', () => ({ ok: true, files: gitea.getLogFiles() }));
ipcMain.handle('gitea:logs:read', (_e, name) => gitea.getFileLog(name || ''));
ipcMain.handle('gitea:logs:truncate', (_e, name) => gitea.truncateFileLog(name || ''));
ipcMain.handle('gitea:logs:delete', (_e, name) => {
  const dir = path.join(gitea.getDataDir(), 'logs');
  const safe = String(name || '').replace(/[\\/]+/g, '').replace(/^\.+/g, '');
  if (!/^[A-Za-z0-9._ -]+\.log$/i.test(safe)) return { ok: false, error: '非法的日志文件名' };
  const root = path.resolve(dir);
  const target = path.resolve(dir, safe);
  if (target !== root && !target.startsWith(root + path.sep)) return { ok: false, error: '非法的日志文件名' };
  try { fs.unlinkSync(target); return { ok: true, name: safe }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('gitea:logs:openDir', async () => {
  const dir = path.join(gitea.getDataDir(), 'logs');
  try { fs.ensureDirSync(dir); } catch {}
  await shell.openPath(dir);
  return { ok: true, dir };
});

// 渲染端错误持久化：页面空白 / 点击没反应这类「关窗就丢」的问题，落到磁盘后日志页可直接回看
const rendererErrLog = () => path.join(app.getPath('userData'), 'logs', 'renderer-errors.log');
ipcMain.on('app:rendererLog', (_e, entry) => {
  try {
    const p = rendererErrLog();
    fs.ensureDirSync(path.dirname(p));
    const level = (entry && entry.level) || 'error';
    const msg = String((entry && entry.message) || entry || '').slice(0, 2000);
    fs.appendFileSync(p, `[${new Date().toISOString()}] [${level}] ${msg}\n`);
    // 单文件上限 256KB，超了只保留后半（诊断日志不该无限膨胀）
    try {
      const st = fs.statSync(p);
      if (st.size > 256 * 1024) fs.writeFileSync(p, fs.readFileSync(p).slice(-128 * 1024));
    } catch {}
  } catch {} // 日志写入失败绝不影响主流程
});
safeHandle('app:rendererLog:tail', () => {
  const p = rendererErrLog();
  try {
    const lines = fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean);
    return { ok: true, lines: lines.slice(-80), file: p };
  } catch { return { ok: true, lines: [], file: p }; }
});

// Gitea 二进制安装
ipcMain.handle('gitea:install:status',   () => giteaInstaller.getStatus());
ipcMain.handle('gitea:install:openDir',  () => {
  // 在文件管理器里打开 resources/ 目录
  const dir = path.dirname(giteaInstaller.getGiteaPath());
  fs.ensureDirSync(dir);
  shell.openPath(dir);
  return { ok: true, dir };
});
safeHandle('gitea:install:download', (_e, opts) => giteaInstaller.download(opts || {}));
safeHandle('gitea:install:upgrade',   (_e, toVersion) => giteaInstaller.upgrade(toVersion));
safeHandle('gitea:install:rollback',  () => giteaInstaller.rollback());
safeHandle('gitea:install:detectVer',  () => giteaInstaller.detectInstalledVersion());
safeHandle('gitea:install:useLocal', (_e, srcPath) => giteaInstaller.useLocalFile(srcPath));
ipcMain.handle('gitea:install:pickFile', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择 gitea.exe',
    filters: [{ name: 'Gitea', extensions: ['exe'] }, { name: '所有文件', extensions: ['*'] }],
    properties: ['openFile']
  });
  if (r.canceled || !r.filePaths?.length) return { ok: false, canceled: true };
  return giteaInstaller.useLocalFile(r.filePaths[0]);
});

// 事件广播到渲染端
giteaInstaller.onEvent(({ event, payload }) => {
  if (win && !win.isDestroyed()) {
    win.webContents.send('gitea:install:event', { event, payload });
  }
});

// 备份/恢复进度广播：恢复是长操作，渲染端在 svcHint 实时显示每一步
// （独立通道，不走 bootstrap:event——progress 事件会把首启卡片重新显示出来）
backup.onEvent((msg) => {
  if (win && !win.isDestroyed()) {
    win.webContents.send('backup:event', { msg });
  }
});

// ============== PostgreSQL 便携版安装 ==============
ipcMain.handle('pg:install:status',  () => pgInstaller.getStatus());
ipcMain.handle('pg:install:openDir', () => {
  const dir = pgInstaller.getPgDir();
  fs.ensureDirSync(dir);
  shell.openPath(dir);
  return { ok: true, dir };
});
safeHandle('pg:install:download', (_e, opts) => pgInstaller.download(opts || {}));
safeHandle('pg:install:useLocal', (_e, srcPath) => pgInstaller.useLocalZip(srcPath));
safeHandle('pg:install:initAndStart', () => pgInstaller.initDataAndStart());
safeHandle('pg:upgrade', (_e, version) => pgInstaller.upgradeTo(version));
safeHandle('pg:stop', () => pgInstaller.stopPgServer());
ipcMain.handle('pg:install:pickFile', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择 postgresql-*-windows-x64-binaries.zip',
    filters: [{ name: 'ZIP', extensions: ['zip'] }, { name: '所有文件', extensions: ['*'] }],
    properties: ['openFile']
  });
  if (r.canceled || !r.filePaths?.length) return { ok: false, canceled: true };
  return pgInstaller.useLocalZip(r.filePaths[0]);
});

// 选择 pg_dump.exe（备份/恢复工具路径，PG 页「选择」按钮用）
ipcMain.handle('pg:pickDump', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择 pg_dump.exe',
    filters: [{ name: 'pg_dump', extensions: ['exe'] }, { name: '所有文件', extensions: ['*'] }],
    properties: ['openFile']
  });
  if (r.canceled || !r.filePaths?.length) return { ok: false, canceled: true };
  return { ok: true, path: r.filePaths[0] };
});

// 通用目录选择（数据目录 / 存储路径 / 备份目录等路径输入框的「选择…」按钮用）
ipcMain.handle('dialog:pickDir', async (_e, title) => {
  const r = await dialog.showOpenDialog(win, {
    title: typeof title === 'string' && title ? title : '选择目录',
    properties: ['openDirectory', 'createDirectory']
  });
  if (r.canceled || !r.filePaths?.length) return { ok: false, canceled: true };
  return { ok: true, path: r.filePaths[0] };
});

// ============== 数据目录（Gitea 工作目录 / PG 数据目录）==============
// 默认都落 AppData；可改到其他盘 / NAS。变更必须走迁移流程：
//   Gitea 工作目录 → 要求 Gitea 已停止，搬 app.ini / custom / logs / data / .ssh
//   PG 数据目录   → 要求 PG 已停止，整个 pgdata 目录搬过去
// （wingitserver-config.json / 默认备份目录仍留在 AppData，它们是 Electron 自己的家）

function defaultGiteaHome() {
  return path.join(process.env.APPDATA || process.env.USERPROFILE || 'C:\\', 'WinGitServer');
}
function isInsideDir(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

ipcMain.handle('paths:effective', () => ({
  ok: true,
  giteaWorkPath: gitea.getDataDir(),
  pgDataDir: pgInstaller.getDataDir(),
  defaultGiteaWorkPath: defaultGiteaHome(),
  defaultPgDataDir: path.join(defaultGiteaHome(), 'pgdata'),
  giteaRunning: gitea.isRunning()
}));

/** 目录迁移的公共校验：绝对路径、不等于源、互不嵌套 */
function validateDirMove(target, source, label) {
  if (!path.isAbsolute(target)) return `${label}必须是绝对路径`;
  if (path.resolve(target) === path.resolve(source)) return `${label}与当前目录相同`;
  if (isInsideDir(source, target)) return `${label}不能在当前目录内部`;
  if (isInsideDir(target, source)) return `${label}不能包含当前目录`;
  return null;
}

/** 把 src 的子项搬到 dest（存在才搬；目标已存在同名则报错，绝不覆盖数据） */
function moveInto(srcDir, destDir, names, results) {
  fs.ensureDirSync(destDir);
  for (const name of names) {
    const src = path.join(srcDir, name);
    const dest = path.join(destDir, name);
    if (!fs.existsSync(src)) continue;
    if (fs.existsSync(dest)) {
      results.errors.push(`目标已存在同名 ${name}，为防覆盖已跳过（请手动处理）`);
      continue;
    }
    try {
      fs.moveSync(src, dest);
      results.moved.push(name);
    } catch (e) {
      results.errors.push(`搬移 ${name} 失败：${e.message}`);
    }
  }
}

safeHandle('dataDir:change', async (_e, p = {}) => {
  const results = { moved: [], skipped: [], errors: [] };
  const gw = String(p.giteaWorkPath || '').trim();
  const pd = String(p.pgDataDir || '').trim();

  // 1) Gitea 工作目录
  if (gw) {
    const oldDir = gitea.getDataDir();   // store 变更前的当前值
    const err = validateDirMove(gw, oldDir, 'Gitea 工作目录');
    if (err) return { ok: false, error: err };
    if (gitea.isRunning()) return { ok: false, error: '请先停止 Gitea 服务再迁移工作目录' };
    moveInto(oldDir, gw, ['app.ini', 'app.ini.bak', 'custom', 'data', 'logs', '.ssh'], results);
    store.set('giteaWorkPath', gw);
    results.skipped.push('wingitserver-config.json / backups 留在 AppData（应用自己的家）');
  }

  // 2) PG 数据目录
  if (pd) {
    const oldDir = pgInstaller.getDataDir();
    const err = validateDirMove(pd, oldDir, 'PG 数据目录');
    if (err) return { ok: false, error: err };
    const st = await pgInstaller.isPortOpen(store.get('pgHost') || '127.0.0.1', Number(store.get('pgPort')) || 5432, 600);
    if (st) return { ok: false, error: '请先停止 PostgreSQL 再迁移数据目录' };
    if (fs.existsSync(oldDir)) {
      // 整目录搬移（pgdata 顶层就是数据，不做子项挑选）
      try {
        fs.moveSync(oldDir, pd);
        results.moved.push('pgdata');
      } catch (e) {
        results.errors.push(`搬移 pgdata 失败：${e.message}`);
      }
    } else {
      results.skipped.push('旧 PG 数据目录不存在（尚未初始化），直接采用新目录');
    }
    store.set('pgDataDir', pd);
  }

  if (!gw && !pd) return { ok: false, error: '没有要变更的目录' };
  results.ok = results.errors.length === 0;
  return results;
});

// ============== 开机自启（托盘有开关，设置页也给一份）==============
ipcMain.handle('app:loginItem:get', () => ({ ok: true, openAtLogin: app.getLoginItemSettings().openAtLogin }));
safeHandle('app:loginItem:set', (_e, open) => {
  app.setLoginItemSettings({ openAtLogin: !!open, args: ['--hidden'] });
  return { ok: true, openAtLogin: app.getLoginItemSettings().openAtLogin };
});

// ============== PG 超级用户口令展示（psql 手工运维用）==============
ipcMain.handle('pg:credentials', () => ({
  ok: true,
  pgUser: store.get('pgUser'),
  pgSuperPassword: store.get('pgSuperPassword') || ''
}));
pgInstaller.onEvent(({ event, payload }) => {
  if (win && !win.isDestroyed()) {
    win.webContents.send('pg:install:event', { event, payload });
  }
  // PG 初始化步骤也报给首启进度条（initdb / 启动 / 建角色建库）
  if (event === 'warn' && payload && payload.msg) {
    emitBootstrap('progress', { msg: payload.msg });
  }
});

// ============== 版本检测 ==============
safeHandle('version:checkAll', (_e, opts) => versionCheck.checkAll(opts || {}));

// ============== 首次运行引导（开箱即用） ==============
ipcMain.handle('bootstrap:credentials', () => bootstrap.credentialsSummary());
safeHandle('bootstrap:prepare', () => bootstrap.prepareBackend());
safeHandle('bootstrap:finish', () => bootstrap.finishGiteaSetup());
// 管理员帮用户改密码（OpenAPI 无此能力，走 Gitea CLI）
safeHandle('user:changePassword', (_e, p) => bootstrap.adminChangePassword(p?.username, p?.password));

// 引导进度广播到渲染端（首启自动初始化时显示每一步）
function emitBootstrap(event, payload) {
  if (win && !win.isDestroyed()) {
    win.webContents.send('bootstrap:event', { event, payload });
  }
}
bootstrap.onEvent(({ event, payload }) => emitBootstrap(event, payload));

// GitHub 接入事件广播（OAuth 授权进度 / Webhook 收包与启停）
function emitGithubEvent(event, payload) {
  if (win && !win.isDestroyed()) {
    win.webContents.send('github:event', { event, payload });
  }
}
githubOauth.onEvent((event, payload) => emitGithubEvent(event, payload));
githubWebhook.onEvent((event, payload) => emitGithubEvent(event, payload));

// Gitee 接入事件广播（OAuth 授权进度）
function emitGiteeEvent(event, payload) {
  if (win && !win.isDestroyed()) {
    win.webContents.send('gitee:event', { event, payload });
  }
}
giteeOauth.onEvent((event, payload) => emitGiteeEvent(event, payload));

// ============== 网络 / 防火墙 ==============
const network = require('./network');

ipcMain.handle('network:info', async () => {
  const port = Number(store.get('giteaPort')) || 3000;
  const rule = network.ruleName(port);
  const exists = await network.firewallRuleExists(rule);
  const domain = store.get('domain') || network.getLanIPv4();
  return {
    ok: true,
    lanIp: network.getLanIPv4(),
    ipv4List: network.listIPv4(),
    domain,
    giteaPort: port,
    lanUrl: `http://${domain}:${port}/`,
    localUrl: `http://127.0.0.1:${port}/`,
    firewall: {
      rule,
      exists: exists.exists,
      ok: store.get('firewallOk'),
      error: store.get('firewallError') || ''
    }
  };
});

// 手动补加防火墙规则（用户取消过 UAC 时可重试）
safeHandle('firewall:ensure', async () => {
  const r = await bootstrap.ensureFirewall();
  return r;
});

safeHandle('firewall:remove', async () => {
  const port = Number(store.get('giteaPort')) || 3000;
  return network.removeFirewallRule(port);
});

// 打开浏览器到 Gitea
safeHandle('app:openGitea', async () => {
  const url = `http://127.0.0.1:${store.get('giteaPort')}/`;
  await shell.openExternal(url);
  return { ok: true, url };
});

// 打开某个仓库的 Web 页（本机回环，不依赖局域网可达）
safeHandle('app:openRepo', async (_e, fullName) => {
  const repo = String(fullName || '').trim().replace(/^\/+/, '');
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) return { ok: false, error: '仓库全名应为 owner/repo' };
  const url = `http://127.0.0.1:${store.get('giteaPort')}/${repo}`;
  await shell.openExternal(url);
  return { ok: true, url };
});

// 下载 Release 附件。api:call 是纯 JSON 通道（res.text + JSON.parse）带不了二进制，
// 所以这里在主进程内部取资产的 browser_download_url，改写为回环地址后交给系统浏览器下载。
safeHandle('release:openAsset', async (_e, { fullName, assetId }) => {
  const repo = String(fullName || '').trim().replace(/^\/+/, '');
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) return { ok: false, error: '仓库全名应为 owner/repo' };
  const id = Number(assetId);
  if (!Number.isInteger(id) || id <= 0) return { ok: false, error: 'assetId 非法' };
  const fetch = require('node-fetch');
  const base = `http://127.0.0.1:${store.get('giteaPort')}`;
  try {
    const res = await fetch(`${base}/api/v1/repos/${repo}/releases/assets/${id}`,
      { headers: { Authorization: `token ${store.get('giteaApiToken')}` } });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const asset = await res.json();
    // Gitea 返回的 browser_download_url 可能带对外域名（ROOT_URL），统一改写为回环，避免解析到不可达主机
    const raw = String(asset.browser_download_url || '');
    if (!raw) return { ok: false, error: '资产缺少下载地址' };
    const url = `${base}/${raw.replace(/^https?:\/\/[^/]+/, '')}`;
    await shell.openExternal(url);
    return { ok: true, url };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// ============== 一键体检 / 故障报告 / 配置迁移 ==============
const health = require('./health');
const diagReport = require('./diag-report');
safeHandle('health:check', async () => {
  const checks = await health.runChecks();
  return { ok: true, checks, overall: health.summarize(checks) };
});
// Gitea 进程资源采样（仪表盘曲线图每 5s 轮一次；CPU% 要两次采样才能算，首次返回 undefined）
safeHandle('monitor:proc', () => health.giteaProcStats());
safeHandle('diag:report', async () => {
  const r = await diagReport.buildReport();
  return r;
});
// 配置导入/导出：导出走 secret-store 加密视图（WINGIT_ENCRYPT=1 时敏感值已加密），
// 导入是整包覆盖前取并集——避免把已有键清空掉
safeHandle('config:export', () => {
  const data = store.store;
  return { ok: true, data };
});
safeHandle('config:import', (_e, patch) => {
  if (!patch || typeof patch !== 'object') return { ok: false, error: '导入内容不是对象' };
  // 只接受 schema 里已定义的键，拒绝任意路径的 key
  const keys = Object.keys(store.schema || {});
  const touched = [];
  for (const [k, v] of Object.entries(patch)) {
    if (!keys.includes(k)) continue;
    store.set(k, v);
    touched.push(k);
  }
  if (gitea.isRunning()) gitea.writeAppIni();
  return { ok: true, touched };
});
// 局域网 IP 变化探测（渲染端周期性拉，变了就提示）
ipcMain.handle('net:lanIp', () => ({ ok: true, ip: network.getLanIPv4() }));

// 克隆地址生成（HTTP / SSH / 带凭据 HTTPS；token 只在主进程拼接，不暴露到渲染端）
const cloneUrls = require('./clone-urls');
safeHandle('clone:urls', (_e, fullName) => cloneUrls.cloneUrls(fullName));

// 新建 Issue / 发评论（走白名单的 POST，统一在主进程拼，避免渲染端手拼 URL）
safeHandle('issue:create', async (_e, p) => {
  const repo = String(p?.fullName || '').trim().replace(/^\/+/, '');
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) return { ok: false, error: '仓库全名应为 owner/repo' };
  const title = String(p?.title || '').trim();
  if (!title) return { ok: false, error: '标题不能为空' };
  const fetch = require('node-fetch');
  try {
    const res = await fetch(`http://127.0.0.1:${store.get('giteaPort')}/api/v1/repos/${repo}/issues`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `token ${store.get('giteaApiToken')}`
      },
      body: JSON.stringify({ title, body: String(p?.body || '') })
    });
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    if (!res.ok) return { ok: false, error: (data && data.message) || `HTTP ${res.status}` };
    return { ok: true, number: data.number, url: data.html_url };
  } catch (e) { return { ok: false, error: e.message || String(e) }; }
});
safeHandle('issue:comment', async (_e, p) => {
  const repo = String(p?.fullName || '').trim().replace(/^\/+/, '');
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) return { ok: false, error: '仓库全名应为 owner/repo' };
  const number = Number(p?.issueNumber);
  if (!Number.isInteger(number) || number <= 0) return { ok: false, error: 'Issue 编号不合法' };
  const body = String(p?.body || '').trim();
  if (!body) return { ok: false, error: '评论内容不能为空' };
  const fetch = require('node-fetch');
  try {
    const res = await fetch(`http://127.0.0.1:${store.get('giteaPort')}/api/v1/repos/${repo}/issues/${number}/comments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `token ${store.get('giteaApiToken')}`
      },
      body: JSON.stringify({ body })
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message || String(e) }; }
});

// 给指定用户生成 personal access token（返回明文 token，渲染端一次性展示后复制到剪贴板）
// 走 api:call 白名单里的 POST /api/v1/users/x/tokens 也行，但这里统一走主进程，
// 避免渲染端把 token 列表请求串起来。
safeHandle('user:createToken', async (_e, p) => {
  const login = String(p?.username || '').trim();
  if (!/^[A-Za-z0-9_-]+$/.test(login)) return { ok: false, error: '用户名不合法' };
  const scopes = Array.isArray(p?.scopes) ? p.scopes : [];
  // Gitea 1.22 的 scope 只有 all / public-only / read:* / write:* 这一套（见
  // models/auth/access_token_scope.go）。旧名 repo / issues / orgs / admin:gitea
  // 已不在 parse() 白名单里，传进去会让整次建 token 直接失败（invalid access token scope）。
  // 默认给 all——与 bootstrap 用 CLI 建号时传的 --scopes all 保持一致。
  const ALLOWED_SCOPES = [
    'all', 'public-only',
    'read:activitypub', 'write:activitypub',
    'read:admin', 'write:admin',
    'read:misc', 'write:misc',
    'read:notification', 'write:notification',
    'read:organization', 'write:organization',
    'read:package', 'write:package',
    'read:issue', 'write:issue',
    'read:repository', 'write:repository',
    'read:user', 'write:user'
  ];
  const picked = (scopes.length ? scopes : ['all']).filter(s => ALLOWED_SCOPES.includes(s));
  const body = { scopes: picked.length ? picked : ['all'] };
  const fetch = require('node-fetch');
  try {
    const res = await fetch(`http://127.0.0.1:${store.get('giteaPort')}/api/v1/users/${login}/tokens`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `token ${store.get('giteaApiToken')}`
      },
      body: JSON.stringify({ name: p?.name || 'win-git-server', ...body })
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    if (!res.ok) {
      const msg = (data && data.message) || `HTTP ${res.status}`;
      return { ok: false, error: msg };
    }
    return { ok: true, token: data.sha1, login };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
});

// ============== About 信息 ==============
ipcMain.handle('app:about', async () => {
  const path = require('path');
  const pkg = require('../../package.json');
  const winver = require('./windows');
  const net = require('net');
  // 安装包形态：resources/ 里带了哪些运行时组件
  // dev 模式 resourcesPath 指向 node_modules/electron/dist，须走项目 resources 才能探到内置组件
  const resDir = (process.defaultApp || !process.resourcesPath)
    ? path.join(__dirname, '..', '..', 'resources')
    : process.resourcesPath;
  const hasGiteaBin = fs.existsSync(path.join(resDir, 'gitea.exe'));
  const hasPgBin = fs.existsSync(path.join(resDir, 'pgsql', 'bin', 'postgres.exe'));
  const variant = hasGiteaBin && hasPgBin ? 'full' : (hasGiteaBin ? 'gitea' : 'lite');

  // 运行态：Gitea 子进程 + PG 端口探活（与 service:status 同一口径，1s 超时）
  const giteaRunning = gitea.isRunning();
  const pgHost = store.get('pgHost') || '127.0.0.1';
  const pgPort = Number(store.get('pgPort')) || 5432;
  const pgListening = await new Promise((resolve) => {
    const s = new net.Socket();
    let done = false;
    const fin = (v) => { if (done) return; done = true; s.destroy(); resolve(v); };
    s.setTimeout(1000, () => fin(false));
    s.once('connect', () => fin(true));
    s.once('error', () => fin(false));
    s.connect(pgPort, pgHost);
  });

  const win = await winver.detectAsync();
  const osInfo = win.version
    ? `Windows ${win.version.major} · Build ${win.version.build} · ${win.arch}`
    : `${process.platform} · ${process.arch}`;

  // 版本号：内置二进制不走下载流程时 store 是空的，现场探测一次真实版本
  // （探测成功后各自写回 store，之后不再 spawn；探测失败退回已知默认值）
  let giteaVer = giteaInstaller.getInstalledVersion() || (hasGiteaBin ? giteaInstaller.DEFAULT_VERSION : null);
  if (!giteaVer && hasGiteaBin) {
    try { giteaVer = (await giteaInstaller.detectInstalledVersion()) || null; } catch { /* 按未检出处理 */ }
  }
  let pgVer = pgInstaller.getInstalledVersion();
  if (!pgVer && hasPgBin) {
    try { pgVer = (await pgInstaller.detectInstalledVersion()) || null; } catch { /* 按未检出处理 */ }
  }

  return {
    name: 'WinGitServer',
    productName: 'WinGitServer',
    version: pkg.version,
    description: pkg.description,
    license: pkg.license,
    author: pkg.author,
    repository: 'https://github.com/Hermitweb/win-git-server',
    releases: 'https://github.com/Hermitweb/win-git-server/releases',
    docs: 'https://github.com/Hermitweb/win-git-server#readme',
    issues: 'https://github.com/Hermitweb/win-git-server/issues',
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    nodeVersion: process.versions.node,
    platform: `${process.platform} ${process.arch}`,
    locale: app.getLocale(),
    uptime: Math.floor(process.uptime()),
    // 组件 / 目录信息
    giteaVersion: giteaVer,
    giteaInstalled: hasGiteaBin || giteaInstaller.isInstalled(),
    giteaRunning,
    pgVersion: pgVer,
    pgInstalled: hasPgBin || pgInstaller.isInstalled(),
    pgListening,
    variant,
    osVersion: osInfo,
    installedAt: store.get('installedAt') || store.get('bootstrapAt') || '',
    // 数据目录 / 备份目录都可能被用户迁走，显示运行时生效值而不是写死的 AppData
    dataDir: gitea.getDataDir(),
    backupDir: backup.backupDir(),
    programDir: process.execPath ? path.dirname(process.execPath) : resDir
  };
});

// ============== Gitea 配置项管理 ==============
const giteaConfig = require('./gitea-config');
const winver = require('./windows');

function getGiteaIniPath() {
  return path.join(gitea.getDataDir(), 'app.ini');
}

ipcMain.handle('gitea:config:schema', () => ({
  ok: true,
  schema: giteaConfig.SCHEMA
}));

safeHandle('gitea:config:read', () => {
  const iniPath = getGiteaIniPath();
  return { ok: true, path: iniPath, values: giteaConfig.readConfig(iniPath) };
});

safeHandle('gitea:config:write', async (_e, { values, restart: doRestart }) => {
  // 双向联动：store 驱动键（域名/端口/存储路径/站点名）在配置页也可编辑，
  // 保存时反向同步进 store（系统设置 / 存储设置页下次加载自动跟随）。
  // 校验必须先于任何写盘 —— 端口/SSH 一致性不过就不落盘。
  const sync = giteaConfig.extractStoreSync(values);
  if (sync.errors.length) {
    return { ok: false, error: sync.errors.join('；'), validationErrors: sync.errors };
  }

  const iniPath = getGiteaIniPath();
  const result = giteaConfig.writeConfig(iniPath, values);
  const syncedKeys = Object.keys(sync.patch);
  for (const [k, v] of Object.entries(sync.patch)) store.set(k, v);

  // store 是唯一事实来源：同步后重写 app.ini 的强制键，保证 ini 与 store 一致
  let restartOk = null;
  if (doRestart && gitea.isRunning()) {
    restartOk = await gitea.restart();
  } else {
    try { gitea.writeAppIni(); } catch (e) { /* Gitea 未装时写盘失败不影响保存结果 */ }
  }
  return { ok: true, ...result, synced: syncedKeys, restart: restartOk };
});

safeHandle('gitea:restart', () => gitea.restart());

// 重新生成 Gitea API Token（凭据卡「重新生成」按钮）：走 CLI generate-access-token，
// 新 token 落 store 后面板所有 API 调用立即换用（无需重启 Gitea）
safeHandle('gitea:regenToken', async () => {
  const r = await bootstrap.ensureApiToken(true);
  if (r.ok) {
    api.configure(`http://127.0.0.1:${store.get('giteaPort')}`, store.get('giteaApiToken'));
    return { ok: true, login: r.user || store.get('adminUser') };
  }
  return { ok: false, error: r.error || '生成失败' };
});

// ============== 系统信息（Windows 版本 / 性能 / 调度） ==============
ipcMain.handle('system:winInfo',  async () => winver.describe(await winver.detectAsync()));
ipcMain.handle('system:winDetail', async () => winver.detectAsync());
ipcMain.handle('system:schedulerStatus', () => scheduler.status());

safeHandle('system:nasCompatibility', (_e, nasPath) => {
  return { warnings: winver.checkNasCompatibility(nasPath) };
});

// 存储体检（存储设置页用）
safeHandle('storage:paths', () => ({ ok: true, paths: storageInfo.pathsInfo() }));
safeHandle('storage:dirSize', (_e, p) => storageInfo.dirSize(p || ''));
safeHandle('storage:drives', async () => {
  const drives = await storageInfo.driveStats();
  // 把四个路径的盘符附带上，渲染层直接匹配
  const paths = storageInfo.pathsInfo().map(pth => ({
    key: pth.key, drive: storageInfo.driveOf(pth.path)
  }));
  return { ok: true, drives, paths };
});
safeHandle('storage:openDir', async (_e, key) => {
  // 只允许开这些已知路径，不接受任意路径；数据目录键取运行时生效值（可能已迁到 NAS）
  const allowed = ['repoRoot', 'lfsPath', 'attachmentPath', 'avatarPath', 'giteaWorkPath', 'pgDataDir', 'programDir'];
  if (!allowed.includes(key)) return { ok: false, error: '未知路径' };
  let p;
  if (key === 'giteaWorkPath') p = gitea.getDataDir();
  else if (key === 'pgDataDir') p = pgInstaller.getDataDir();
  else if (key === 'programDir') p = process.execPath ? path.dirname(process.execPath) : '';
  else p = String(store.get(key) || '').trim();
  if (!p || /^\\\\/i.test(p)) {
    // UNC 网络路径 / 空：直接打开资源管理器定位
    await shell.openExternal(p || 'explorer:');
    return { ok: true };
  }
  await shell.showItemInFolder(p);
  return { ok: true };
});

// 打开仓库在本机的实际目录（Gitea 裸库 {repoRoot}/{owner}/{repo}.git）
safeHandle('repo:openLocal', async (_e, fullName) => {
  const fn = String(fullName || '').trim();
  if (!/^[^/\s]+\/[^/\s]+$/.test(fn)) return { ok: false, error: '仓库全名格式应为 owner/repo' };
  const [owner, repo] = fn.split('/');
  const repoRoot = String(store.get('repoRoot') || '').trim();
  if (!repoRoot) return { ok: false, error: '未配置仓库根目录' };
  const p = path.join(repoRoot, owner, repo + '.git');
  if (!fs.existsSync(p)) return { ok: false, error: `本地未找到该仓库目录：${p}` };
  await shell.showItemInFolder(p);
  return { ok: true, path: p };
});

// ============== 窗口控制（无边框模式用 IPC 操作窗口） ==============
safeHandle('win:minimize', () => { if (win) win.minimize(); return { ok: true }; });
safeHandle('win:toggleMaximize', () => {
  if (!win) return { ok: false };
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
  return { ok: true, maximized: win.isMaximized() };
});
safeHandle('win:close', () => { if (win) win.close(); return { ok: true }; });
ipcMain.handle('win:isMaximized', () => win ? win.isMaximized() : false);

ipcMain.handle('win:onMaximize', (event) => {
  const wc = event.sender;
  const send = () => wc.send('win:maximizeChanged', win ? win.isMaximized() : false);
  if (win) {
    win.on('maximize', send);
    win.on('unmaximize', send);
  }
});

// 主题
safeHandle('theme:set', (_e, mode) => {
  if (mode === 'dark') nativeTheme.themeSource = 'dark';
  else if (mode === 'light') nativeTheme.themeSource = 'light';
  else nativeTheme.themeSource = 'system';
  return { ok: true, theme: nativeTheme.themeSource };
});
safeHandle('theme:get', () => ({ theme: nativeTheme.themeSource, shouldUseDark: nativeTheme.shouldUseDarkColors }));

// 配置读写
ipcMain.handle('config:get', () => {
  try { return store.store; }
  catch (e) { return { ok: false, error: e.message }; }
});
safeHandle('config:set', (_e, patch) => {
  // 端口类字段写入前硬校验：这些值会进 app.ini、防火墙命令和各处拼 URL。
  // 渲染层有预检但可被绕过，这里是不依赖渲染端的最后一道。
  const PORT_LABELS = { giteaPort: 'HTTP 端口', sshPort: 'SSH 端口', pgPort: 'PostgreSQL 端口', githubWebhookPort: 'Webhook 端口' };
  if (patch && typeof patch === 'object') {
    for (const [k, label] of Object.entries(PORT_LABELS)) {
      if (!(k in patch)) continue;
      const p = network.validPort(patch[k]);
      if (p === null) return { ok: false, error: `${label}必须是 1-65535 的整数` };
      patch[k] = p;
    }
    // 自定义备份 cron 主进程侧校验：非法表达式会静默「永不触发」，必须挡下
    if ('autoBackupCron' in patch && String(patch.autoBackupCron || '').trim()) {
      const cronErr = scheduler.validateCron(patch.autoBackupCron);
      if (cronErr) return { ok: false, error: `自定义备份 cron 无效：${cronErr}` };
    }
  }
  Object.entries(patch).forEach(([k, v]) => store.set(k, v));
  if (gitea.isRunning()) gitea.writeAppIni();
  if (Object.keys(patch).some(k => k.startsWith('autoBackup'))) scheduler.reload();
  return { ok: true };
});

// 独立 init 入口
safeHandle('setup:init', () => runSetupInit());

// 透传 Gitea API 调用（带白名单）
safeHandle('api:call', async (_e, { method, path, body }) => {
  if (!isAllowed(method, path)) {
    return { ok: false, error: `API 不在白名单中: ${method} ${path}` };
  }
  const fetch = require('node-fetch');
  const res = await fetch(`http://127.0.0.1:${store.get('giteaPort')}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `token ${store.get('giteaApiToken')}`
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  try { return { ok: res.ok, data: JSON.parse(text) }; }
  catch { return { ok: res.ok, data: text }; }
});

// MCP
ipcMain.handle('mcp:status', () => mcp.status());
ipcMain.handle('mcp:config', () => mcp.buildConfig());
safeHandle('mcp:install', (_e, client) => mcp.installTo(client));
// 工具清单 + 客户端配置状态 + Tavily 连通测试（AI 集成页用）
ipcMain.handle('mcp:tools', () => mcp.listTools());
ipcMain.handle('mcp:clientStatus', () => ({ ok: true, clients: mcp.clientStatus() }));
ipcMain.handle('mcp:testTavily', () => mcp.testTavily());
// 客户端注册表 + 自定义客户端接入（hermes / openclaw 等）
ipcMain.handle('mcp:clients', () => ({ ok: true, clients: mcp.listClients() }));
safeHandle('mcp:installCustom', (_e, opts) => mcp.installToCustom(opts || {}));
ipcMain.handle('mcp:customList', () => ({ ok: true, clients: mcp.listCustomClients() }));
safeHandle('mcp:customSave', (_e, opts) => mcp.saveCustomClient(opts || {}));
safeHandle('mcp:customRemove', (_e, name) => mcp.removeCustomClient(name));

// MCP 调用审计（给 AI 用：可追溯每次工具调用）。读取 jsonl 尾部 N 条。
ipcMain.handle('mcp:audit:tail', async (_e, limit) => {
  const n = Math.max(1, Math.min(Number(limit) || 100, 500));
  const p = path.join(gitea.getDataDir(), 'logs', 'mcp-audit.jsonl');
  try {
    if (!fs.existsSync(p)) return { ok: true, items: [], path: p };
    const lines = (await fs.readFile(p, 'utf8')).trim().split(/\\r?\\n/).filter(Boolean).slice(-n);
    const items = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    return { ok: true, items, path: p };
  } catch (e) { return { ok: false, error: e.message }; }
});
// MCP 只读模式开关：写入后，新启动的 MCP 客户端会以只读模式运行
safeHandle('mcp:setReadOnly', (_e, on) => { store.set('mcpReadOnly', !!on); return { ok: true, readonly: !!on }; });

// 备份
safeHandle('backup:create', () => backup.createBackup());
ipcMain.handle('backup:list', () => ({ ok: true, items: backup.listBackups(), dir: backup.backupDir() }));
// 路径类 IPC 统一守卫：只允许操作备份目录内的文件（与控制台 API /backups/verify 同标准，
// 防渲染端被注入或误传时删/改任意路径；resolve 归一化 + 目录分隔符前缀）
function isInsideBackupDir(p) {
  const dir = backup.backupDir();
  const abs = path.resolve(String(p || ''));
  return abs === dir || abs.startsWith(dir + path.sep);
}
safeHandle('backup:restore', (_e, filePath, passphrase) => {
  if (!isInsideBackupDir(filePath)) return { ok: false, error: 'file 必须是备份目录内的文件名' };
  return backup.restoreBackup(filePath, String(passphrase || ''));
});
safeHandle('backup:delete', (_e, filePath) => {
  if (!isInsideBackupDir(filePath)) return { ok: false, error: 'file 必须是备份目录内的文件名' };
  return backup.deleteBackup(filePath);
});
safeHandle('backup:verify',  (_e, filePath, passphrase) => {
  if (!isInsideBackupDir(filePath)) return { ok: false, error: 'file 必须是备份目录内的文件名' };
  return backup.verifyBackup(filePath, String(passphrase || ''));
});
safeHandle('backup:cleanup',  (_e, opts) => backup.cleanupBackups(opts || {}));
safeHandle('backup:openDir', async () => {
  const dir = backup.backupDir();
  try { fs.ensureDirSync(dir); } catch {}
  await shell.openPath(dir);
  return { ok: true, dir };
});

// 定时
safeHandle('scheduler:runNow', () => scheduler.runOnce());

// 密码策略
ipcMain.handle('password:validate', (_e, pwd) => password.checkPassword(pwd));

// GitHub 账号（PAT 登录）+ 仓库管理
safeHandle('github:login',         (_e, token)    => github.login(token));
safeHandle('github:status',        ()             => github.status());
safeHandle('github:logout',        ()             => github.logout());
safeHandle('github:repos',         (_e, opts)     => github.listRepos(opts || {}));
safeHandle('github:repos:create',  (_e, p)        => github.createRepo(p || {}));
safeHandle('github:issues',        (_e, p)        => github.listIssues(p || {}));
safeHandle('github:pulls',         (_e, p)        => github.listPulls(p || {}));
safeHandle('github:mirror:pull',   (_e, p)        => github.mirrorPull(p || {}));
safeHandle('github:mirror:push',   (_e, p)        => github.mirrorPush(p || {}));
safeHandle('github:authUrl',       async (_e, url) => ({ ok: true, url: await github.authUrl(url) }));
safeHandle('github:open', async (_e, url) => {
  // 只放行 github.com 的页面链接（含查询参数，如预选 scope 的建 Token 页），防任意 URL 外开
  if (!/^https:\/\/github\.com\/[A-Za-z0-9._\-/?=&%]+$/.test(String(url || ''))) {
    return { ok: false, error: '仅允许打开 github.com 链接' };
  }
  await shell.openExternal(url);
  return { ok: true };
});

// GitHub 三态接入：OAuth App 授权 / GitHub App 凭据 / Webhook 接收器
safeHandle('github:oauth:start',  ()        => githubOauth.start());
safeHandle('github:oauth:cancel', ()        => githubOauth.cancel());
safeHandle('github:device:start',  ()       => githubOauth.startDeviceFlow());
safeHandle('github:device:cancel', ()       => githubOauth.cancelDeviceFlow());
safeHandle('github:app:manifest:start',  ()  => githubOauth.startAppManifest());
safeHandle('github:app:manifest:cancel', ()  => githubOauth.cancelAppManifest());
safeHandle('github:app:listInstallations', (_e, p) => github.appListInstallations(p || {}));
safeHandle('github:app:save',     (_e, p)   => github.appSave(p || {}));
safeHandle('github:webhook:save', (_e, p)   => saveWebhookConfig(p || {}));
safeHandle('github:webhook:status', ()      => ({ ok: true, ...githubWebhook.status() }));

// ============== Gitee 接入（与 GitHub 对等：PAT / OAuth2 + 双向镜像） ==============
safeHandle('gitee:login',          (_e, token)    => gitee.login(token));
safeHandle('gitee:status',         ()             => gitee.status());
safeHandle('gitee:logout',         ()             => gitee.logout());
safeHandle('gitee:repos',          (_e, opts)     => gitee.listRepos(opts || {}));
safeHandle('gitee:repos:create',   (_e, p)        => gitee.createRepo(p || {}));
safeHandle('gitee:issues',         (_e, p)        => gitee.listIssues(p || {}));
safeHandle('gitee:pulls',          (_e, p)        => gitee.listPulls(p || {}));
safeHandle('gitee:mirror:pull',    (_e, p)        => gitee.mirrorPull(p || {}));
safeHandle('gitee:mirror:push',    (_e, p)        => gitee.mirrorPush(p || {}));
safeHandle('gitee:authUrl',        async (_e, url) => ({ ok: true, url: await gitee.authUrl(url) }));
safeHandle('gitee:open', async (_e, url) => {
  // 只放行 gitee.com 的页面链接，防任意 URL 外开
  if (!/^https:\/\/gitee\.com\/[A-Za-z0-9._\-/?=&%]+$/.test(String(url || ''))) {
    return { ok: false, error: '仅允许打开 gitee.com 链接' };
  }
  await shell.openExternal(url);
  return { ok: true };
});
safeHandle('gitee:oauth:start',    ()        => giteeOauth.start());
safeHandle('gitee:oauth:cancel',   ()        => giteeOauth.cancel());

/** Webhook 配置保存：走 store 直写（Secret 留空 = 不修改）+ 监听器收敛。
 *  监听启动失败（如端口被占）时 ok:false + error，但配置本身已保存。 */
async function saveWebhookConfig(p) {
  const patch = {};
  if ('enabled' in p) patch.githubWebhookEnabled = !!p.enabled;
  if ('port' in p) patch.githubWebhookPort = p.port;   // config:set 的 PORT_LABELS 硬校验兜底
  if ('autoSync' in p) patch.githubWebhookAutoSync = !!p.autoSync;
  const secretVal = String(p.secret || '');
  if (secretVal) patch.githubWebhookSecret = secretVal;
  for (const [k, v] of Object.entries(patch)) store.set(k, v);
  const r = await githubWebhook.reload();
  const st = githubWebhook.status();
  return r.ok === false ? { ok: false, ...st, error: r.error } : { ok: true, ...st };
}

// 自动更新
safeHandle('updater:check',    () => updater.checkNow());
ipcMain.handle('updater:status',   () => updater.status());
safeHandle('updater:download', () => updater.download());
safeHandle('updater:install',  () => updater.install());

updater.onUpdate(({ event, payload }) => {
  if (win && !win.isDestroyed()) {
    win.webContents.send('updater:event', { event, payload });
  }
});

// ============== App 生命周期 ==============
app.whenReady().then(() => {
  if (secret.shouldEncrypt()) {
    const r = secret.migrateToEncrypted(store);
    if (r.migrated.length > 0) {
      console.log(`[secret-store] 已加密迁移 ${r.migrated.length} 个敏感字段: ${r.migrated.join(', ')}`);
    }
  }

  // GUI（托盘 / splash / 主窗口）：非交互会话下跳过；即便误判，也兜 try/catch，
  // 确保 GUI 失败不会中断后面的 updater / scheduler / autoStartService。
  if (isHeadlessSession()) {
    console.log('[main] 非交互会话（无桌面）：跳过托盘与窗口，仅运行后台任务（IPC / 调度 / 更新 / 控制 API）');
  }
  try { createTray(); } catch (e) { console.error('[main] 托盘创建失败（忽略，继续后台）:', e.message); }
  startControlApi();      // 本机控制 API（回环 + Token，供内置 MCP 特权工具）
  try { showSplash(); createWindow(); } catch (e) { console.error('[main] 窗口创建失败（忽略，继续后台）:', e.message); }

  // 系统版本探测含注册表 + net session 子进程，异步跑掉并缓存，
  // 不在首次 IPC（仪表盘加载）时阻塞主进程
  winver.warm();

  updater.init();
  scheduler.start();

  // Webhook 接收器随应用生命周期（启用才起；config:set 带 githubWebhook* 字段时 reload）
  githubWebhook.reload().catch(e => console.error('[github-webhook] 启动失败:', e));

  // 自动拉起服务
  //   已装过 → 直接起 Gitea
  //   首次运行 → 自动跑完整开箱即用流程（用户什么都不用点）
  setTimeout(() => { autoStartService(); }, 600);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

/**
 * 启动即用：不需要用户点任何按钮。
 *  - 首次运行：凭据 → PG → 建库 → Gitea → 管理员 → Token → 防火墙 → 开浏览器
 *  - 已安装：直接拉起 Gitea
 */
async function autoStartService() {
  try {
    // 二进制都没有的变体（lite）：后台不刷错误；但首启卡片可能已经显示，
    // 必须给终态 + 可点击的出路，否则卡片永远停在「正在自动初始化…」
    if (!giteaInstaller.isInstalled()) {
      if (!store.get('installed')) {
        emitBootstrap('error', {
          msg: 'Gitea 组件未安装',
          needInstall: true
        });
      }
      return;
    }

    if (store.get('installed')) {
      const r = await gitea.start();
      if (r.ok) {
        api.configure(`http://127.0.0.1:${store.get('giteaPort')}`, store.get('giteaApiToken'));
        // gitea.start() 内部会发 progress 事件，这里必须给终态，否则首启卡片永远挂着
        emitBootstrap('done', { msg: 'Gitea 已启动', credentials: bootstrap.credentialsSummary(), silent: true });
      } else {
        console.error('[main] 自动拉起 Gitea 失败：', r.msg || r.error);
        emitBootstrap('error', { msg: r.msg || r.error || '自动拉起 Gitea 失败' });
      }
      rebuildTrayMenu();
      return;
    }
    // 首次运行：跑完整开箱即用流程
    if (store.get('autoStartOnLaunch') === false) {
      // 用户关掉了自动初始化：同样要给终态收掉卡片（渲染端会出现「服务未运行」横幅，一键启动即可）
      emitBootstrap('done', { msg: '自动初始化已关闭，可点「启动服务」手动开始', silent: true });
      return;
    }

    emitBootstrap('progress', { msg: '首次运行：正在自动完成初始化…' });
    const r = await startService({ auto: true });
    if (r.ok) {
      emitBootstrap('done', { msg: '开箱即用完成，Gitea 已就绪', credentials: r.credentials });
      toast('开箱即用初始化完成，Gitea 已启动', true);
    } else {
      emitBootstrap('error', { msg: r.error || '初始化失败' });
    }
    rebuildTrayMenu();
  } catch (e) {
    console.error('[main] autoStartService 失败:', e);
    emitBootstrap('error', { msg: e.message });
  }
}

app.on('before-quit', () => {
  isQuitting = true;
  // 两个本地监听器随应用退出（托盘常驻时它们保持存活，只有真正退出才关）
  try { githubWebhook.stop(); } catch { /* 未启动 */ }
  try { githubOauth.cancel(); } catch { /* 未在进行 */ }
});

app.on('window-all-closed', () => {
  // macOS 不退出；Windows 上保留托盘运行
  if (process.platform !== 'darwin' && !tray) {
    scheduler.stop();
    gitea.stop();
    app.quit();
  }
  // 有托盘时不退出，让 Gitea 继续在后台跑
});

app.on('will-quit', () => {
  updater.stop();       // 清自动更新周期检查定时器（quitAndInstall 触发的安装不受影响）
  scheduler.stop();
  gitea.stop();
  if (tray) { try { tray.destroy(); } catch {} }
});

// ============== 托盘 IPC ==============
ipcMain.handle('tray:hide', () => { hideWindow(); return { ok: true }; });
ipcMain.handle('tray:show', () => { showWindow(); return { ok: true }; });
ipcMain.handle('tray:rebuild', () => { rebuildTrayMenu(); return { ok: true }; });
ipcMain.handle('tray:isVisible', () => ({ visible: win && !win.isDestroyed() && win.isVisible() }));
ipcMain.handle('tray:quit', () => { isQuitting = true; app.quit(); return { ok: true }; });

