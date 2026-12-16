// preload.js — 渲染端桥接（v1.0.1：去 Electron 特征 + 健壮错误处理）
const { contextBridge, ipcRenderer } = require('electron');

// 统一包装 invoke：所有错误都返回 {ok:false, error} 形态，绝不抛
// v1.2.3：兼容裸对象（spread 到顶层 + data 字段保留原对象；非对象保留原始 data 包装）
async function invoke(channel, ...args) {
  try {
    const r = await ipcRenderer.invoke(channel, ...args);
    if (r && typeof r === 'object' && !Array.isArray(r) && 'ok' in r) return r;
    if (r && typeof r === 'object' && !Array.isArray(r)) {
      // 裸对象：spread 到顶层（renderer 可直接 a.name 访问），data 字段保留原对象
      try { return { ok: true, ...r, data: r }; } catch { return { ok: true, data: r }; }
    }
    return { ok: true, data: r };
  } catch (e) {
    console.error(`[preload invoke ${channel}]`, e);
    return { ok: false, error: e.message || String(e) };
  }
}

const api = {
  // ===== 服务 =====
  start:    () => invoke('gitea:start'),
  stop:     () => invoke('gitea:stop'),
  status:   () => invoke('gitea:status'),
  serviceStatus: () => invoke('service:status'),
  getLogs:  () => invoke('gitea:logs'),
  clearLogs:() => invoke('gitea:logs:clear'),
  // Gitea 落盘日志（logs/ 目录）
  getLogFiles:  () => invoke('gitea:logs:files'),
  readLogTail:  (name) => invoke('gitea:logs:read', name),
  truncateFileLog: (name) => invoke('gitea:logs:truncate', name),
  deleteLogFile:   (name) => invoke('gitea:logs:delete', name),
  openLogDir:      () => invoke('gitea:logs:openDir'),

  // ===== 首次运行引导（开箱即用） =====
  bootstrapCredentials: () => invoke('bootstrap:credentials'),
  bootstrapPrepare:    () => invoke('bootstrap:prepare'),
  bootstrapFinish:     () => invoke('bootstrap:finish'),
  userChangePassword:  (p) => invoke('user:changePassword', p),
  onBootstrapEvent:    (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('bootstrap:event', handler);
    return () => ipcRenderer.removeListener('bootstrap:event', handler);
  },

  // ===== 网络 / 防火墙 =====
  networkInfo:    () => invoke('network:info'),
  ensureFirewall: () => invoke('firewall:ensure'),
  removeFirewall: () => invoke('firewall:remove'),
  openGitea:      () => invoke('app:openGitea'),
  openRepo:      (fullName) => invoke('app:openRepo', fullName),
  openReleaseAsset: (fullName, assetId) => invoke('release:openAsset', { fullName, assetId }),
  cloneUrls:     (fullName) => invoke('clone:urls', fullName),
  createToken:   (p) => invoke('user:createToken', p),
  createIssue:   (p) => invoke('issue:create', p),
  commentIssue:  (p) => invoke('issue:comment', p),
  lanIp:         () => invoke('net:lanIp'),
  healthCheck:   () => invoke('health:check'),
  monitorProc:   () => invoke('monitor:proc'),
  diagReport:    () => invoke('diag:report'),
  configExport:  () => invoke('config:export'),
  configImport:  (data) => invoke('config:import', data),

  // ===== 渲染端错误持久化（诊断页面空白 / 点击没反应） =====
  rendererLog:     (level, message) => { try { ipcRenderer.send('app:rendererLog', { level, message }); } catch {} },
  rendererLogTail: () => invoke('app:rendererLog:tail'),

  // ===== 主进程提示 =====
  onToast: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('app:toast', handler);
    return () => ipcRenderer.removeListener('app:toast', handler);
  },

  // ===== Gitea 二进制安装 =====
  giteaInstallStatus:    () => invoke('gitea:install:status'),
  giteaInstallOpenDir:   () => invoke('gitea:install:openDir'),
  giteaInstallDownload:  () => invoke('gitea:install:download'),
  giteaInstallUseLocal:  (p) => invoke('gitea:install:useLocal', p),
  giteaInstallPick:      () => invoke('gitea:install:pickFile'),
  onGiteaInstallEvent:   (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('gitea:install:event', handler);
    return () => ipcRenderer.removeListener('gitea:install:event', handler);
  },

  // ===== Gitea 配置项管理 =====
  giteaConfigSchema:  () => invoke('gitea:config:schema'),
  giteaConfigRead:    () => invoke('gitea:config:read'),
  giteaConfigWrite:   (values, restart) => invoke('gitea:config:write', { values, restart }),
  giteaRestart:       () => invoke('gitea:restart'),
  regenToken:         () => invoke('gitea:regenToken'),

  // ===== Gitea 二进制安装增强 =====
  giteaInstallUpgrade:    (v) => invoke('gitea:install:upgrade', v),
  giteaInstallRollback:   () => invoke('gitea:install:rollback'),
  giteaInstallDetectVer:  () => invoke('gitea:install:detectVer'),

  // ===== PostgreSQL 安装 =====
  pgInstallStatus:    () => invoke('pg:install:status'),
  pgInstallOpenDir:   () => invoke('pg:install:openDir'),
  pgInstallDownload:  (opts) => invoke('pg:install:download', opts),
  pgInstallPick:      () => invoke('pg:install:pickFile'),
  pgInstallInitStart: () => invoke('pg:install:initAndStart'),
  pgUpgrade:          (version) => invoke('pg:upgrade', version),
  pgStop:             () => invoke('pg:stop'),
  pgInstallUseLocal:  (p) => invoke('pg:install:useLocal', p),
  pgPickDump:         () => invoke('pg:pickDump'),
  pickDir:            (title) => invoke('dialog:pickDir', title),
  pgCredentials:      () => invoke('pg:credentials'),

  // ===== 数据目录（Gitea 工作目录 / PG 数据目录） =====
  pathsEffective:   () => invoke('paths:effective'),
  dataDirChange:    (p) => invoke('dataDir:change', p),

  // ===== 开机自启 =====
  loginItemGet: (p) => invoke('app:loginItem:get'),
  loginItemSet: (open) => invoke('app:loginItem:set', open),
  onPgInstallEvent:   (cb) => {
    const h = (_e, payload) => cb(payload);
    ipcRenderer.on('pg:install:event', h);
    return () => ipcRenderer.removeListener('pg:install:event', h);
  },

  // ===== 版本检测 =====
  versionCheckAll:    (opts) => invoke('version:checkAll', opts),

  // ===== About 信息 =====
  about: () => invoke('app:about'),

  // ===== 窗口控制（无边框模式） =====
  winMinimize:    () => invoke('win:minimize'),
  winToggleMax:   () => invoke('win:toggleMaximize'),
  winClose:       () => invoke('win:close'),
  winIsMaximized: () => ipcRenderer.invoke('win:isMaximized'),
  onMaximizeChanged: (cb) => {
    const h = () => cb();
    ipcRenderer.on('win:maximizeChanged', h);
    return () => ipcRenderer.removeListener('win:maximizeChanged', h);
  },

  // ===== 主题 =====
  themeGet:  () => invoke('theme:get'),
  themeSet:  (mode) => invoke('theme:set', mode),

  // ===== 配置 =====
  getConfig: () => invoke('config:get'),
  setConfig: (patch) => invoke('config:set', patch),

  // ===== 初始化 =====
  init:      () => invoke('setup:init'),

  // ===== Gitea API 透传 =====
  call: (method, path, body) => invoke('api:call', { method, path, body }),

  // ===== GitHub 账号（PAT 登录）+ 仓库管理 =====
  githubLogin:      (token)    => invoke('github:login', token),
  githubStatus:     ()         => invoke('github:status'),
  githubLogout:     ()         => invoke('github:logout'),
  githubRepos:      (opts)     => invoke('github:repos', opts),
  githubCreateRepo: (p)        => invoke('github:repos:create', p),
  githubIssues:     (p)        => invoke('github:issues', p),
  githubPulls:      (p)        => invoke('github:pulls', p),
  githubMirrorPull: (p)        => invoke('github:mirror:pull', p),
  githubMirrorPush: (p)        => invoke('github:mirror:push', p),
  githubAuthUrl:    (url)      => invoke('github:authUrl', url),
  githubOpen:       (url)      => invoke('github:open', url),

  // ===== GitHub 三态接入（OAuth App / GitHub App / Webhook） =====
  githubOauthStart:  ()        => invoke('github:oauth:start'),
  githubOauthCancel: ()        => invoke('github:oauth:cancel'),
  githubDeviceStart:  ()       => invoke('github:device:start'),
  githubDeviceCancel: ()       => invoke('github:device:cancel'),
  githubAppManifestStart:  ()  => invoke('github:app:manifest:start'),
  githubAppManifestCancel: ()  => invoke('github:app:manifest:cancel'),
  githubAppListInstallations: (p) => invoke('github:app:listInstallations', p),
  githubAppSave:     (p)       => invoke('github:app:save', p),
  githubWebhookSave: (p)       => invoke('github:webhook:save', p),
  githubWebhookStatus: ()      => invoke('github:webhook:status'),
  onGithubEvent: (cb) => {
    const handler = (_e, d) => cb(d);
    ipcRenderer.on('github:event', handler);
    return () => ipcRenderer.removeListener('github:event', handler);
  },

  // ===== Gitee 账号（PAT / OAuth2）+ 仓库管理 + 双向镜像 =====
  giteeLogin:      (token)    => invoke('gitee:login', token),
  giteeStatus:     ()         => invoke('gitee:status'),
  giteeLogout:     ()         => invoke('gitee:logout'),
  giteeRepos:      (opts)     => invoke('gitee:repos', opts),
  giteeCreateRepo: (p)        => invoke('gitee:repos:create', p),
  giteeIssues:     (p)        => invoke('gitee:issues', p),
  giteePulls:      (p)        => invoke('gitee:pulls', p),
  giteeMirrorPull: (p)        => invoke('gitee:mirror:pull', p),
  giteeMirrorPush: (p)        => invoke('gitee:mirror:push', p),
  giteeAuthUrl:    (url)      => invoke('gitee:authUrl', url),
  giteeOpen:       (url)      => invoke('gitee:open', url),
  giteeOauthStart:  ()        => invoke('gitee:oauth:start'),
  giteeOauthCancel: ()        => invoke('gitee:oauth:cancel'),
  repoOpenLocal:    (fullName) => invoke('repo:openLocal', fullName),
  onGiteeEvent: (cb) => {
    const handler = (_e, d) => cb(d);
    ipcRenderer.on('gitee:event', handler);
    return () => ipcRenderer.removeListener('gitee:event', handler);
  },

  // ===== MCP 集成 =====
  mcpStatus:  () => invoke('mcp:status'),
  mcpConfig:  () => invoke('mcp:config'),
  mcpInstall: (client) => invoke('mcp:install', client),
  mcpTools:     () => invoke('mcp:tools'),
  mcpClientStatus: () => invoke('mcp:clientStatus'),
  mcpAuditTail:  (limit) => invoke('mcp:audit:tail', limit),
  mcpSetReadOnly: (on) => invoke('mcp:setReadOnly', !!on),
  mcpTestTavily: () => invoke('mcp:testTavily'),
  mcpClients: () => invoke('mcp:clients'),
  mcpInstallCustom: (opts) => invoke('mcp:installCustom', opts),
  mcpCustomList: () => invoke('mcp:customList'),
  mcpCustomSave: (opts) => invoke('mcp:customSave', opts),
  mcpCustomRemove: (name) => invoke('mcp:customRemove', name),

  // ===== 备份 / 恢复 =====
  backupCreate:  () => invoke('backup:create'),
  backupList:    () => invoke('backup:list'),
  backupRestore: (p, pass) => invoke('backup:restore', p, pass),
  backupDelete:  (p) => invoke('backup:delete', p),
  backupVerify:  (p, pass) => invoke('backup:verify', p, pass),
  backupCleanup: (p) => invoke('backup:cleanup', p),
  backupOpenDir: () => invoke('backup:openDir'),
  schedulerRunNow: () => invoke('scheduler:runNow'),
  onBackupEvent: (cb) => {
    const h = (_e, payload) => cb(payload);
    ipcRenderer.on('backup:event', h);
    return () => ipcRenderer.removeListener('backup:event', h);
  },

  // ===== 密码策略 =====
  validatePassword: (pwd) => invoke('password:validate', pwd),

  // ===== 自动更新 =====
  updaterCheck:    () => invoke('updater:check'),
  updaterStatus:   () => invoke('updater:status'),
  updaterDownload: () => invoke('updater:download'),
  updaterInstall:  () => invoke('updater:install'),
  onUpdaterEvent:  (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('updater:event', handler);
    return () => ipcRenderer.removeListener('updater:event', handler);
  },

  // ===== 托盘 =====
  trayHide:        () => invoke('tray:hide'),
  trayShow:        () => invoke('tray:show'),
  trayIsVisible:   () => invoke('tray:isVisible'),
  trayRebuildMenu: () => invoke('tray:rebuild'),
  trayQuit:        () => invoke('tray:quit'),

  // ===== 系统信息 =====
  winInfo:           () => invoke('system:winInfo'),
  winDetail:         () => invoke('system:winDetail'),
  schedulerStatus:   () => invoke('system:schedulerStatus'),
  nasCompatibility:  (path) => invoke('system:nasCompatibility', path),

  // ===== 存储体检 =====
  storagePaths:   () => invoke('storage:paths'),
  storageDirSize: (p) => invoke('storage:dirSize', p),
  storageDrives:  () => invoke('storage:drives'),
  storageOpenDir: (key) => invoke('storage:openDir', key),

  // ===== 元数据 =====
  platform: process.platform,
  versions: {
    node: process.versions.node,
    chrome: process.versions.chrome,
    electron: process.versions.electron
  }
};

contextBridge.exposeInMainWorld('api', api);
contextBridge.exposeInMainWorld('platform', { os: process.platform });

