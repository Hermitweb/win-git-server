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
// 更新器真实状态：供 status() 暴露给渲染层，界面刷新/重开后可据此恢复按钮态
let lastState = { available: null, downloaded: null, checking: false };
// 周期检查定时器句柄：will-quit 时清理，避免退出后仍持有事件循环（也让单测能干净结束）
let periodicTimer = null;
let initialCheckTimer = null;
// 独立标记：此构建是否支持应用内更新（缺 app-update.yml 时为 true）。
// 不放进 lastState——后者在 available/not-available/install 时会被整体重赋值。
let unsupportedBuild = false;

function emit(event, payload) {
  for (const cb of listeners) {
    try { cb({ event, payload }); } catch (e) { console.error('[updater] listener error:', e); }
  }
}

// 缺 app-update.yml（--dir 免安装版 / portable / 手工删了配置）时 electron-updater 会抛
// ENOENT。这不是「更新失败」，而是「此构建不支持应用内更新」——降级成提示而非吓人的报错。
function classifyError(e) {
  const msg = String((e && e.message) || e || '');
  if (/app-update\.yml/i.test(msg) && /ENOENT|no such file/i.test(msg)) {
    return { unsupported: true, message: '此构建未包含更新配置（app-update.yml），应用内更新不可用。请使用安装版。' };
  }
  return { unsupported: false, message: msg };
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

    autoUpdater.on('checking-for-update',  () => { lastState.checking = true;  emit('checking'); });
    autoUpdater.on('update-available',    (info) => { lastState = { available: info, downloaded: null, checking: false }; emit('available', info); });
    autoUpdater.on('update-not-available',(info) => { lastState = { available: null, downloaded: null, checking: false }; emit('not-available', info); });
    autoUpdater.on('download-progress',    (p) => emit('progress', p));
    autoUpdater.on('update-downloaded',    (info) => { lastState.downloaded = info; lastState.available = info; emit('downloaded', info); });
    autoUpdater.on('error',                (e) => {
      lastState.checking = false;
      const c = classifyError(e);
      if (c.unsupported) unsupportedBuild = true;
      emit('error', { message: c.message, unsupported: c.unsupported });
    });

    // 每 6h 检查一次
    const periodic = () => autoUpdater.checkForUpdates().catch(e => {
      const c = classifyError(e);
      if (c.unsupported) unsupportedBuild = true;
      emit('error', { message: c.message, unsupported: c.unsupported });
    });
    periodicTimer = setInterval(periodic, 6 * 60 * 60 * 1000);
    // 启动即检查一次（错开启动高峰，避免与首屏加载争 IO/网络）
    initialCheckTimer = setTimeout(periodic, 15 * 1000);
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
    lastState.downloaded = null; // 重新下载：清掉上一次的「已下载」态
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
  // 静默安装要装回「当前所在目录」：electron-builder 24.x 的 NSIS 不写卸载注册表
  // InstallLocation，electron-updater 也不会自动传 /D，--updated 模式会回退到默认目录
  // ——自定义安装目录的用户会因此出现新旧两份并存。显式传当前 exe 目录兜底。
  try {
    const { app } = require('electron');
    autoUpdater.installDirectory = path.dirname(app.getPath('exe'));
  } catch { /* 老版本 electron-updater 无该字段：退回默认行为 */ }
  // 退出并静默安装，安装完自动拉起应用。
  // 第一个参数 isSilent 必须为 true：否则 electron-updater 不会给 NSIS 安装器加 /S，
  // 而本项目 nsis.oneClick=false（可改安装目录），非静默就会弹出交互式安装向导——
  // 这正是「应用内更新后又要点一遍安装流程」的根源。
  setImmediate(() => autoUpdater.quitAndInstall(true, true));
  lastState = { available: null, downloaded: null, checking: false };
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
    appVersion,
    // 真实更新态：界面刷新/重开后据此恢复按钮（available→可下载，downloaded→可安装）
    available: lastState.available ? { version: lastState.available.version } : null,
    downloaded: lastState.downloaded ? { version: lastState.downloaded.version } : null,
    checking: lastState.checking,
    // 此构建缺 app-update.yml 时为 true，界面据此显示「不支持」而非反复报错
    unsupported: unsupportedBuild
  };
}

function onUpdate(cb) {
  listeners.push(cb);
  return () => { listeners = listeners.filter(x => x !== cb); };
}

/** 清理周期检查定时器（will-quit / 单测收尾用；重复调用安全） */
function stop() {
  if (periodicTimer) { clearInterval(periodicTimer); periodicTimer = null; }
  if (initialCheckTimer) { clearTimeout(initialCheckTimer); initialCheckTimer = null; }
}

module.exports = { init, checkNow, download, install, status, onUpdate, stop };





