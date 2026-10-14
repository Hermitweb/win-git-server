const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // 服务
  start:      ()      => ipcRenderer.invoke('gitea:start'),
  stop:       ()      => ipcRenderer.invoke('gitea:stop'),
  status:     ()      => ipcRenderer.invoke('gitea:status'),
  getLogs:    ()      => ipcRenderer.invoke('gitea:logs'),
  clearLogs:  ()      => ipcRenderer.invoke('gitea:logs:clear'),
  // 配置
  getConfig:  ()      => ipcRenderer.invoke('config:get'),
  setConfig:  (patch) => ipcRenderer.invoke('config:set', patch),
  // 初始化
  init:       ()      => ipcRenderer.invoke('setup:init'),
  // Gitea API 透传
  call:       (method, path, body) => ipcRenderer.invoke('api:call', { method, path, body }),
  // MCP 集成
  mcpStatus:  ()      => ipcRenderer.invoke('mcp:status'),
  mcpConfig:  ()      => ipcRenderer.invoke('mcp:config'),
  mcpInstall: (client) => ipcRenderer.invoke('mcp:install', client),
  // 备份 / 恢复
  backupCreate: ()    => ipcRenderer.invoke('backup:create'),
  backupList:   ()    => ipcRenderer.invoke('backup:list'),
  backupRestore: (p)  => ipcRenderer.invoke('backup:restore', p),
  backupDelete:  (p)  => ipcRenderer.invoke('backup:delete', p),
  schedulerRunNow: () => ipcRenderer.invoke('scheduler:runNow'),
  // 密码策略
  validatePassword: (pwd) => ipcRenderer.invoke('password:validate', pwd),
  // 自动更新
  updaterCheck:    ()     => ipcRenderer.invoke('updater:check'),
  updaterStatus:   ()     => ipcRenderer.invoke('updater:status'),
  updaterDownload: ()     => ipcRenderer.invoke('updater:download'),
  updaterInstall:  ()     => ipcRenderer.invoke('updater:install'),
  onUpdaterEvent:  (cb)   => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('updater:event', handler);
    return () => ipcRenderer.removeListener('updater:event', handler);
  }
});
