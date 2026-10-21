// Windows 版本检测与适配
// 目标：Windows 10 / 11 / Server 2016+ / Server 2019 / 2022 / 2025
// 输出：
//   - version: { major, minor, build, revision }
//   - variant: 'win11' | 'win10' | 'server2022' | 'server2019' | 'server2016' | 'server-core' | 'unknown'
//   - features: { hasSmb3, hasTls12, isGuiSession, isElevated }
//   - notes: 适配建议 / 已知限制

const os = require('os');
const { execSync } = require('child_process');

// 缓存：避免重复启动进程
let cached = null;

function detect() {
  if (cached) return cached;
  const r = os.release();
  // Windows release 字符串形如 "10.0.22631" / "6.3.9600" / "6.1.7601"
  const parts = r.split('.').map(Number);
  const major = parts[0] || 0;
  const minor = parts[1] || 0;
  const build = parts[2] || 0;
  const revision = parts[3] || 0;

  // 探测 Server vs Client：通过 wmic（兼容到 Win11 / Server 2025）
  let isServer = false;
  try {
    const out = execSync('wmic os get Caption /value', { encoding: 'utf8', timeout: 3000 });
    isServer = /Microsoft Windows Server/i.test(out);
  } catch (e) {
    // wmic 在新版 Windows 已移除，回退到注册表或环境
    try {
      const instId = execSync('reg query "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion" /v InstallationType', { encoding: 'utf8', timeout: 3000 });
      isServer = /Server/i.test(instId);
    } catch (e2) {
      isServer = /Server/i.test(os.version());
    }
  }

  // 探测 Server Core / 桌面环境
  let isServerCore = false;
  try {
    const inst = execSync('reg query "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion" /v InstallationType', { encoding: 'utf8', timeout: 3000 });
    isServerCore = /Server Core/i.test(inst) || /Nano Server/i.test(inst);
  } catch (e) { /* 忽略 */ }

  // 是否在 GUI 会话中
  let isGuiSession = !!process.env.SESSIONNAME && /Console|RDP/i.test(process.env.SESSIONNAME);

  // 是否管理员
  let isElevated = false;
  try {
    execSync('net session', { encoding: 'utf8', timeout: 2000, stdio: 'pipe' });
    isElevated = true;
  } catch (e) { /* 非管理员 */ }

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
  if (!isElevated) {
    notes.push('未以管理员运行：开机自启可能无法注册，部分 NAS SMB 共享可能无法挂载');
  }
  if (!isGuiSession) {
    notes.push('非交互会话（无桌面）：托盘图标不会显示，但 IPC 与后台任务可继续运行');
  }

  cached = {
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
  return cached;
}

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
  describe,
  checkNasCompatibility
};