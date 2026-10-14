const { app, BrowserWindow, ipcMain, safeStorage, Menu, shell, dialog, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs-extra');
const store = require('./store');
const secret = require('./secret-store');
const password = require('./password-policy');
const gitea = require('./gitea');
const mcp = require('./mcp');
const backup = require('./backup');
const scheduler = require('./scheduler');
const updater = require('./updater');
const api = require('../shared/api');

// ============== 应用身份（去 Electron 特征） ==============
app.setName('WinGitServer');
app.setAppUserModelId('com.yourteam.wingitserver');  // Windows 任务栏分组 ID
app.setPath('userData', path.join(process.env.APPDATA || process.env.USERPROFILE, 'WinGitServer'));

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

let win = null;
let splashWin = null;

// ============== Gitea API 白名单 ==============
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

// ============== 首次安装：初始化管理员 + 生成 API Token ==============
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
    sock.once('error', e => finish(false, `${e.code || 'ERR'}: ${e.message}`));
    sock.connect(port, host);
  });
}

// ============== 启动 Splash 窗口 ==============
function showSplash() {
  if (splashWin && !splashWin.isDestroyed()) return splashWin;
  splashWin = new BrowserWindow({
    width: 480, height: 300, frame: false, transparent: false, resizable: false,
    alwaysOnTop: true, skipTaskbar: true, show: false,
    backgroundColor: '#0e1116',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  splashWin.loadFile(path.join(__dirname, '..', 'renderer', 'splash.html'));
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
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 1024, minHeight: 720,
    title: 'WinGitServer',
    show: false,                        // 先隐藏，等 ready-to-show
    backgroundColor: '#0e1116',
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
    if (!url.startsWith('file://')) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  // 屏蔽默认右键菜单（renderer 自绘）
  win.webContents.on('context-menu', (event) => event.preventDefault());

  // 加载页面
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  win.once('ready-to-show', () => {
    hideSplash();
    win.show();
  });

  win.on('closed', () => { win = null; });
}

function getAppIcon() {
  // 优先用 build/icon.ico，开发模式下没有就用默认
  const candidates = [
    path.join(__dirname, '..', '..', 'build', 'icon.ico'),
    path.join(__dirname, '..', '..', 'resources', 'icon.ico')
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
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
  // 1) 先 PG 预检
  if (store.get('pgHost')) {
    const ping = await pingPg();
    if (!ping.ok) {
      return { ok: false, error: `PostgreSQL 不可达 (${store.get('pgHost')}:${store.get('pgPort')})：${ping.msg}\n请检查 PG 服务、防火墙、账号密码` };
    }
  }
  // 2) 未安装则自动跑 init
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

safeHandle('gitea:logs',     () => ({ ok: true, ...gitea.getLogs() }));
ipcMain.handle('gitea:logs:clear', () => { gitea.clearLogs(); return { ok: true }; });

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

// 备份
safeHandle('backup:create', () => backup.createBackup());
ipcMain.handle('backup:list', () => ({ ok: true, items: backup.listBackups(), dir: backup.backupDir() }));
safeHandle('backup:restore', (_e, filePath) => backup.restoreBackup(filePath));
safeHandle('backup:delete', (_e, filePath) => backup.deleteBackup(filePath));

// 定时
safeHandle('scheduler:runNow', () => scheduler.runOnce());

// 密码策略
ipcMain.handle('password:validate', (_e, pwd) => password.checkPassword(pwd));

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

  showSplash();          // 先显示 splash
  createWindow();        // 创建主窗口（内部 ready-to-show 时关 splash）

  updater.init();
  if (store.get('installed')) {
    gitea.start().catch(e => console.error('auto-start failed:', e));
  }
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
