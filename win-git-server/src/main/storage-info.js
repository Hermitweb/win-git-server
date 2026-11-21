// src/main/storage-info.js — 存储路径体检：存在性 / 目录占用 / 磁盘容量
//
// 为什么单独立一个模块：
//   - 目录占用要 walk 文件树（NAS 上可能几十万文件），必须限量 + 超时，不能卡死主进程
//   - 磁盘容量要问 Windows（PowerShell/CIM），一次查全部盘、60s 缓存，不重复拉
//   渲染层只管展示，所有探测都在主进程做完再传过去。

const path = require('path');
const fs = require('fs-extra');
const fsp = require('fs').promises;
const { spawn } = require('child_process');

const store = require('./store');

// ============== 各路径状态 ==============

/** 四个存储路径 + 元信息（渲染层画表格用） */
function pathsInfo() {
  const defs = [
    { key: 'repoRoot', label: '仓库根目录', desc: '所有 Gitea 仓库的裸库（.git）都放在这里' },
    { key: 'lfsPath', label: 'LFS 路径', desc: '大文件（Git LFS）内容存储' },
    { key: 'attachmentPath', label: '附件路径', desc: 'Issue / 评论 / 头像上传附件' },
    { key: 'avatarPath', label: '头像路径', desc: '用户头像文件' }
  ];
  return defs.map(d => {
    const p = String(store.get(d.key) || '').trim();
    let status = 'missing';
    if (p) {
      if (/^\\\\/i.test(p)) status = 'network';      // UNC 网络路径：本地 stat 没意义
      else {
        try {
          const st = fs.statSync(p);
          status = st.isDirectory() ? 'ok' : 'notdir';
        } catch { status = 'missing'; }
      }
    }
    return { ...d, path: p, status };
  });
}

// ============== 目录占用（限量 walk） ==============

/**
 * 统计目录占用。NAS / 大仓库可能几十万文件，所以：
 *   - maxFiles 上限（默认 10 万，超过标记 truncated，数值是「≥ 已统计部分」）
 *   - timeoutMs 总时限（默认 20s，超时同样标 truncated）
 * @returns {Promise<{bytes:number, files:number, truncated:boolean, error?:string}>}
 */
async function dirSize(rootPath, { maxFiles = 100000, timeoutMs = 20000 } = {}) {
  const p0 = String(rootPath || '').trim();
  if (!p0) return { bytes: 0, files: 0, truncated: false, error: '路径为空' };
  if (/^\\\\/i.test(p0)) return { bytes: 0, files: 0, truncated: false, error: '网络路径暂不统计占用' };
  let st;
  try { st = fs.statSync(p0); } catch { return { bytes: 0, files: 0, truncated: false, error: '目录不存在' }; }
  if (st.isFile()) return { bytes: st.size, files: 1, truncated: false };

  let bytes = 0, files = 0, truncated = false;
  const deadline = Date.now() + timeoutMs;
  const stack = [p0];
  while (stack.length) {
    if (Date.now() > deadline || files >= maxFiles) { truncated = true; break; }
    const dir = stack.pop();
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (Date.now() > deadline || files >= maxFiles) { truncated = true; break; }
      const full = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        // 逐个 await stat：同步 stat 会把主进程事件循环卡住数秒～几十秒，
        // 期间所有 IPC 排队 → 界面假死。await 让出循环，UI 保持响应。
        try { bytes += (await fsp.stat(full)).size; } catch { /* 删了/没权限，跳过 */ }
        files++;
      }
    }
  }
  return { bytes, files, truncated };
}

// ============== 磁盘容量（全部固定盘，60s 缓存） ==============

let driveCache = null;
let driveCacheAt = 0;

/**
 * 各固定盘的总容量 / 可用空间。
 * 走 CIM Win32_LogicalDisk（一次拿全所有盘）；查询失败返回缓存或空。
 * 返回的是 CIM 原始字段（DeviceID / Size / FreeSpace），UI 侧两种命名都兼容。
 * @returns {Promise<Array<{DeviceID?:string, drive?:string, Size?:number, total?:number, FreeSpace?:number, free?:number}>>}
 */
function driveStats() {
  if (driveCache && Date.now() - driveCacheAt < 60000) {
    return Promise.resolve(driveCache);
  }
  return new Promise(resolve => {
    let ps;
    try {
      ps = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        '(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | Select-Object DeviceID,Size,FreeSpace | ConvertTo-Json -Compress)'
      ], { windowsHide: true });
    } catch { return resolve(driveCache || []); }
    let out = '';
    const timer = setTimeout(() => {
      try { ps.kill(); } catch {}
      resolve(driveCache || []);
    }, 15000);
    ps.stdout.on('data', d => { out += d; });
    const done = () => {
      clearTimeout(timer);
      let arr = [];
      try {
        const parsed = JSON.parse(out.trim() || 'null');
        if (parsed && !Array.isArray(parsed)) arr = [parsed];      // 单盘时 CIM 返回对象不是数组
        else if (Array.isArray(parsed)) arr = parsed;
      } catch { /* 解析失败用缓存 */ }
      driveCache = arr;
      driveCacheAt = Date.now();
      resolve(arr);
    };
    ps.on('exit', done);
    ps.on('error', () => { clearTimeout(timer); resolve(driveCache || []); });
  });
}

/** 从路径取盘符（C:\... → C；网络路径返回 null） */
function driveOf(p) {
  const m = String(p || '').match(/^([A-Za-z]):/);
  return m ? m[1].toUpperCase() : null;
}

module.exports = { pathsInfo, dirSize, driveStats, driveOf };
