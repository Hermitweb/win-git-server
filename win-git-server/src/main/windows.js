// Windows 版本检测与适配
// 目标：Windows 10 / 11 / Server 2016+ / Server 2019 / 2022 / 2025
// 输出：
//   - version: { major, minor, build, revision }
//   - variant: 'win11' | 'win10' | 'server2022' | 'server2019' | 'server2016' | 'server-core' | 'unknown'
//   - features: { hasSmb3, hasTls12, isGuiSession, isElevated }
//   - notes: 适配建议 / 已知限制

const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

// 缓存：避免重复启动进程
let cached = null;

/**
 * 由已知信息拼出结果。
 * @param {{installationType?:string, isElevated?:boolean|null}} opts
 *   isElevated 传 null 表示「没探测过」，此时不下「未以管理员运行」的结论。
 */
function buildInfo(opts = {}) {
  const { installationType = '', isElevated = null } = opts;
  const r = os.release();
  // Windows release 字符串形如 "10.0.22631" / "6.3.9600" / "6.1.7601"
  const parts = r.split('.').map(Number);
  const major = parts[0] || 0;
  const minor = parts[1] || 0;
  const build = parts[2] || 0;
  const revision = parts[3] || 0;

  const isServer = /Server/i.test(installationType);
  const isServerCore = /Server Core|Nano Server/i.test(installationType);

  // 是否在 GUI 会话中
  let isGuiSession = !!process.env.SESSIONNAME && /Console|RDP/i.test(process.env.SESSIONNAME);

  // TLS 1.2/1.3 支持
  let tls12 = build >= 9200;   // Win8 起内置
  let tls13 = build >= 22000;  // Win11 / Server 2022 起可用

  // SMB 3.x 内置支持
  let hasSmb3 = build >= 9200;  // Win8 / Server 2012 起

  // 变体判断
  let variant = 'unknown';
  if (isServer) {
    if (build >= 20348) variant = 'server2022';
    else if (build >= 17763) variant = 'server2019';
    else if (build >= 14393) variant = 'server2016';
    else variant = 'unknown-server';
  } else {
    if (build >= 22000) variant = 'win11';
    else if (build >= 10240) variant = 'win10';
    else variant = 'unknown-client';
  }
  if (isServerCore) variant = 'server-core';

  // 适配建议
  const notes = [];
  if (isServerCore) {
    notes.push('Server Core 无桌面环境：建议使用 --service 模式以后台服务运行');
  }
  if (build < 19041) {
    notes.push('Windows 10 1903 之前的版本：TLS 1.3 不支持，向 GitHub API 调用会自动降级到 TLS 1.2');
  }
  if (isElevated === false) {
    notes.push('未以管理员运行：开机自启可能无法注册，部分 NAS SMB 共享可能无法挂载');
  }
  if (!isGuiSession) {
    notes.push('非交互会话（无桌面）：托盘图标不会显示，但 IPC 与后台任务可继续运行');
  }

  return {
    version: { major, minor, build, revision },
    variant,
    isServer,
    isServerCore,
    isGuiSession,
    isElevated,
    features: { tls12, tls13, hasSmb3 },
    notes,
    arch: process.arch,
    platform: process.platform
  };
}

/**
 * 同步读缓存；没缓存时先落一份「不 spawn 的快结果」并返回（版本/变体/特性都准，
 * 仅 Server 判定与管理员判定缺失）。给只需要标签的调用点用，绝不阻塞事件循环。
 */
function detect() {
  if (!cached) cached = buildInfo({});
  return cached;
}

/**
 * 完整探测（异步）：注册表 InstallationType + net session 都走 execFile，
 * 不阻塞主进程。结果覆盖缓存，之后 detect() 直接命中准确值。
 */
async function detectAsync() {
  // Server vs Client / Server Core：优先注册表；wmic 在 Win11 24H2+ 已移除，只作回退
  let installationType = '';
  try {
    installationType = (await execFileAsync(
      'reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', '/v', 'InstallationType'],
      { timeout: 3000, encoding: 'utf8' }
    )).stdout || '';
  } catch { /* 注册表不可读时走下面的回退 */ }
  if (!installationType) {
    try {
      installationType = (await execFileAsync('wmic', ['os', 'get', 'Caption', '/value'],
        { timeout: 3000, encoding: 'utf8' })).stdout || '';
    } catch {
      installationType = os.version() || '';
    }
  }
  let isElevated = false;
  try {
    await execFileAsync('net', ['session'], { timeout: 2000, encoding: 'utf8' });
    isElevated = true;
  } catch { /* 非管理员 */ }
  cached = buildInfo({ installationType, isElevated });
  return cached;
}

/** 提前把完整探测跑掉（app ready 时调），后续 detect() 即为准确值 */
function warm() { detectAsync().catch(() => {}); }

// NAS 挂载兼容性检查（NAS 路径合法性 + SMB 协议协商提示）
function checkNasCompatibility(nasPath) {
  if (!nasPath) return [];
  const warnings = [];
  const info = detect();
  if (!info.features.hasSmb3) {
    warnings.push('当前 Windows 不支持 SMB 3.0：建议升级到 Win10 / Server 2012 或更新');
  }
  if (nasPath.startsWith('\\\\') && info.version.build < 10240) {
    warnings.push('UNC 路径在旧版 Windows 可能受限：建议用映射驱动器（Z:\\）替代');
  }
  return warnings;
}

// 友好的版本字符串
function describe(info = detect()) {
  const v = info.version;
  const variantLabel = {
    'win11': 'Windows 11',
    'win10': 'Windows 10',
    'server2022': 'Windows Server 2022',
    'server2019': 'Windows Server 2019',
    'server2016': 'Windows Server 2016',
    'server-core': 'Windows Server Core',
    'unknown-client': 'Windows (旧版)',
    'unknown-server': 'Windows Server (旧版)',
    'unknown': 'Windows (未知)'
  }[info.variant] || info.variant;
  return `${variantLabel} (${v.major}.${v.minor}.${v.build}) · ${info.arch} · ${info.isElevated ? '管理员' : '普通用户'}${info.isServerCore ? ' · 无桌面' : ''}`;
}

module.exports = {
  detect,
  detectAsync,
  describe,
  checkNasCompatibility,
  warm
};