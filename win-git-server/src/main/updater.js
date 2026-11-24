// src/main/updater.js — electron-updater 包装
// 行为：
//   - 启动时检查更新（每 6h 一次）
//   - 用户点击「检查更新」手动触发
//   - 事件通过 onUpdate(callback) 广播给上层
//
// 安全注意：开发模式（process.defaultApp）下不检查更新，避免开发时频繁下载
const { app, BrowserWindow } = require('electron');
const path = require('path');

let autoUpdater = null;
let listeners = [];

function emit(event, payload) {
  for (const cb of listeners) {
    try { cb({ event, payload }); } catch (e) { console.error('[updater] listener error:', e); }
  }
}

function isEnabled() {
  // 仅在打包后启用
  return !process.defaultApp;
}

function init() {
  if (!isEnabled()) {
    console.log('[updater] 开发模式，跳过 autoUpdater 初始化');
    return;
  }
  try {
    // electron-updater 是 ESM/CJS 混合，按官方推荐动态 require
    autoUpdater = require('electron-updater').autoUpdater;
    autoUpdater.autoDownload = false;       // 不自动下载，等用户点确认
    autoUpdater.autoInstallOnAppQuit = true; // 退出时自动装

    autoUpdater.on('checking-for-update',  () => emit('checking'));
    autoUpdater.on('update-available',    (info) => emit('available', info));
    autoUpdater.on('update-not-available',(info) => emit('not-available', info));
    autoUpdater.on('download-progress',    (p) => emit('progress', p));
    autoUpdater.on('update-downloaded',    (info) => emit('downloaded', info));
    autoUpdater.on('error',                (e) => emit('error', { message: e.message }));

    // 每 6h 检查一次
    setInterval(() => {
      autoUpdater.checkForUpdates().catch(e => emit('error', { message: e.message }));
    }, 6 * 60 * 60 * 1000);
  } catch (e) {
    console.error('[updater] 初始化失败:', e.message);
  }
}

async function checkNow() {
  if (!isEnabled() || !autoUpdater) {
    return { ok: false, error: '开发模式或未初始化' };
  }
  try {
    const result = await autoUpdater.checkForUpdates();
    return { ok: true, updateInfo: result?.updateInfo };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function download() {
  if (!isEnabled() || !autoUpdater) {
    return { ok: false, error: '开发模式或未初始化' };
  }
  try {
    await autoUpdater.downloadUpdate();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function install() {
  if (!isEnabled() || !autoUpdater) {
    return { ok: false, error: '开发模式或未初始化' };
  }
  // 退出并安装：isForceRunAfter 是 electron-updater 5.x 的 API
  setImmediate(() => autoUpdater.quitAndInstall(false, true));
  return { ok: true };
}

function status() {
  // app 在非 Electron 上下文（如离线单测 require 本模块）可能为 undefined：
  // 状态查询必须永远可用，不能因为拿版本号而抛错
  let appVersion = 'unknown';
  try { if (app && typeof app.getVersion === 'function') appVersion = app.getVersion(); } catch { /* 忽略 */ }
  return {
    enabled: isEnabled(),
    initialized: !!autoUpdater,
    appVersion
  };
}

function onUpdate(cb) {
  listeners.push(cb);
  return () => { listeners = listeners.filter(x => x !== cb); };
}

module.exports = { init, checkNow, download, install, status, onUpdate };
