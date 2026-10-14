// preload.js — 渲染端桥接（v1.0.1：去 Electron 特征 + 健壮错误处理）
const { contextBridge, ipcRenderer } = require('electron');

// 统一包装 invoke：所有错误都返回 {ok:false, error} 形态，绝不抛
async function invoke(channel, ...args) {
  try {
    const r = await ipcRenderer.invoke(channel, ...args);
    if (r && typeof r === 'object' && 'ok' in r) return r;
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
  getLogs:  () => invoke('gitea:logs'),
  clearLogs:() => invoke('gitea:logs:clear'),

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

  // ===== MCP 集成 =====
  mcpStatus:  () => invoke('mcp:status'),
  mcpConfig:  () => invoke('mcp:config'),
  mcpInstall: (client) => invoke('mcp:install', client),

  // ===== 备份 / 恢复 =====
  backupCreate:  () => invoke('backup:create'),
  backupList:    () => invoke('backup:list'),
  backupRestore: (p) => invoke('backup:restore', p),
  backupDelete:  (p) => invoke('backup:delete', p),
  schedulerRunNow: () => invoke('scheduler:runNow'),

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
