const { app, BrowserWindow, ipcMain, safeStorage } = require('electron');
const path = require('path');
const store = require('./store');
const secret = require('./secret-store');
const password = require('./password-policy');
const gitea = require('./gitea');
const mcp = require('./mcp');
const backup = require('./backup');
const scheduler = require('./scheduler');
const updater = require('./updater');
const api = require('../shared/api');

let win = null;

// ====== Gitea API 白名单 ======
// 防止渲染端被注入后调任意 Gitea API（POST/PUT/DELETE 都受约束）
const METHOD_WHITELIST = {
  GET: [
    /^\/api\/v1\/repos\/search/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+$/,             // get repo
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/mirrors$/,
    /^\/api\/v1\/admin\/users$/,
    /^\/api\/v1\/users\/[^/]+\/tokens$/,            // 列出 token
    /^\/api\/v1\/version$/,
    /^\/api\/v1\/user$/,
    /^\/api\/v1\/user\/repos$/
  ],
  POST: [
    /^\/api\/v1\/admin\/users$/,                    // 创建用户
    /^\/api\/v1\/user\/repos$/,                     // 创建仓库
    /^\/api\/v1\/users\/[^/]+\/tokens$/,            // 创建 token
    /^\/api\/v1\/repos\/migrate$/,                  // 拉取镜像
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/mirrors$/     // push 镜像
  ],
  DELETE: [
    /^\/api\/v1\/repos\/[^/]+\/[^/]+$/,             // 删除仓库
    /^\/api\/v1\/admin\/users\/[^/]+$/              // 删除用户
  ]
};
function isAllowed(method, p) {
  const list = METHOD_WHITELIST[method.toUpperCase()];
  if (!list) return false;                            // PUT/PATCH 一律禁
  return list.some(re => re.test(p));
}

// ====== 首次安装：初始化管理员 + 生成 API Token ======
async function runSetupInit() {
  try {
    // 强密码策略校验
    const pwCheck = password.checkPassword(store.get('adminPassword'));
    if (!pwCheck.ok) {
      return { ok: false, error: `管理员密码不符合策略：${pwCheck.reason}` };
    }

    await gitea.start();
    // Gitea 首次启动会自动建库（PG 需已就绪）
    api.configure(`http://127.0.0.1:${store.get('giteaPort')}`, '');

    // 走 basic auth 创建第一个管理员
    const fetch = require('node-fetch');
    const port = store.get('giteaPort');
    const adminUser = store.get('adminUser');
    const adminPassword = store.get('adminPassword');
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/admin/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: adminUser,
        password: adminPassword,
        email: 'admin@local.local',
        admin: true
      })
    });
    if (!res.ok) throw new Error(await res.text());

    // 生成 API token
    const tokenRes = await fetch(`http://127.0.0.1:${port}/api/v1/users/${adminUser}/tokens`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Basic ' + Buffer.from(`${adminUser}:${adminPassword}`).toString('base64')
      },
      body: JSON.stringify({ name: 'wingitserver-ui' })
    });
    const tokenData = await tokenRes.json();
    store.set('giteaApiToken', tokenData.sha1);
    store.set('installed', true);
    api.configure(`http://127.0.0.1:${port}`, tokenData.sha1);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ====== 启动前 PG 预检（直接用 node-postgres 风格的 TCP ping） ======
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
    sock.once('error', e => finish(false, `${e.code || 'ERR'}: ${e.message}`));
    sock.connect(port, host);
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 1000,
    minHeight: 700,
    title: 'WinGitServer - 内网代码仓库',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  if (process.argv.includes('--dev')) win.webContents.openDevTools();
}

// ===== IPC 处理 =====

// 服务启停（智能启动：未安装则自动走 init）
ipcMain.handle('gitea:start', async () => {
  // 1) 先 PG 预检，PG 不通直接告知用户（避免 Gitea 卡死）
  if (store.get('pgHost')) {
    const ping = await pingPg();
    if (!ping.ok) {
      return { ok: false, error: `PostgreSQL 不可达 (${store.get('pgHost')}:${store.get('pgPort')})：${ping.msg}\n请检查 PG 服务是否启动、防火墙、账号密码` };
    }
  }
  // 2) 未安装则自动跑 init 流程（创建 admin + 生成 token）
  if (!store.get('installed')) {
    const r = await runSetupInit();
    if (!r.ok) return r;
    return { ok: true, port: store.get('giteaPort'), firstTime: true };
  }
  // 3) 已安装，直接拉起
  const r = await gitea.start();
  if (r.ok) {
    api.configure(`http://127.0.0.1:${store.get('giteaPort')}`, store.get('giteaApiToken'));
  }
  return r;
});
ipcMain.handle('gitea:stop', () => { gitea.stop(); return { ok: true }; });
ipcMain.handle('gitea:status', () => ({ running: gitea.isRunning() }));

// 日志查看（最近 2000 行 stdout/stderr）
ipcMain.handle('gitea:logs', () => ({ ok: true, ...gitea.getLogs() }));
ipcMain.handle('gitea:logs:clear', () => { gitea.clearLogs(); return { ok: true }; });

// 配置读写
ipcMain.handle('config:get', () => store.store);
ipcMain.handle('config:set', (_, patch) => {
  Object.entries(patch).forEach(([k, v]) => store.set(k, v));
  // 写回 app.ini
  if (gitea.isRunning()) gitea.writeAppIni();
  // 如果改了自动备份配置，重启调度器
  if (Object.keys(patch).some(k => k.startsWith('autoBackup'))) scheduler.reload();
  return { ok: true };
});

// 独立 init 入口（保留，UI 也能显式调用）
ipcMain.handle('setup:init', () => runSetupInit());

// 透传 Gitea API 调用（带白名单）
ipcMain.handle('api:call', async (_, { method, path, body }) => {
  if (!isAllowed(method, path)) {
    return { ok: false, error: `API 不在白名单中: ${method} ${path}` };
  }
  try {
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
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// ===== MCP 集成 =====
ipcMain.handle('mcp:status', () => mcp.status());
ipcMain.handle('mcp:config', () => mcp.buildConfig());
ipcMain.handle('mcp:install', (_, client) => {
  try { return { ok: true, ...mcp.installTo(client) }; }
  catch (e) { return { ok: false, error: e.message }; }
});

// ===== 备份 / 恢复 =====
ipcMain.handle('backup:create', async () => {
  try { return { ok: true, ...(await backup.createBackup()) }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('backup:list', () => ({ ok: true, items: backup.listBackups(), dir: backup.backupDir() }));
ipcMain.handle('backup:restore', async (_, filePath) => {
  try { return await backup.restoreBackup(filePath); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('backup:delete', (_, filePath) => {
  try { return backup.deleteBackup(filePath); }
  catch (e) { return { ok: false, error: e.message }; }
});

// ===== 定时备份 =====
ipcMain.handle('scheduler:runNow', async () => {
  try { await scheduler.runOnce(); return { ok: true }; }
  catch (e) { return { ok: false, error: e.message }; }
});

// ===== 密码策略 =====
ipcMain.handle('password:validate', (_e, pwd) => password.checkPassword(pwd));

// ===== 自动更新 =====
ipcMain.handle('updater:check',    () => updater.checkNow());
ipcMain.handle('updater:status',   () => updater.status());
ipcMain.handle('updater:download', () => updater.download());
ipcMain.handle('updater:install',  () => updater.install());

// 把 updater 事件转发到渲染端
updater.onUpdate(({ event, payload }) => {
  if (win && !win.isDestroyed()) {
    win.webContents.send('updater:event', { event, payload });
  }
});

// ===== App 生命周期 =====
app.whenReady().then(() => {
  // 启动时若启用了 WINGIT_ENCRYPT，自动把旧明文敏感字段迁移到加密
  if (secret.shouldEncrypt()) {
    const r = secret.migrateToEncrypted(store);
    if (r.migrated.length > 0) {
      console.log(`[secret-store] 已加密迁移 ${r.migrated.length} 个敏感字段: ${r.migrated.join(', ')}`);
    }
  }
  createWindow();
  // 启动自动更新
  updater.init();
  // 启动时自动拉起 Gitea
  if (store.get('installed')) {
    gitea.start().catch(e => console.error('auto-start failed:', e));
  }
  // 启动自动备份调度
  scheduler.start();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  scheduler.stop();
  gitea.stop();
  if (process.platform !== 'darwin') app.quit();
});
