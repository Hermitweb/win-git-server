// src/main/network.js — 局域网可达性相关能力
//
// 开箱即用的三个硬前提，缺一个就"装完不能用"：
//   1) 对外域名必须是本机局域网 IP（否则别的机器克隆出来的是 127.0.0.1）
//   2) Windows 防火墙默认拦截入站（否则同网段连不上）
//   3) 端口不能被别的程序占着（否则 Gitea 起不来）

const os = require('os');
const net = require('net');
const { spawn } = require('child_process');

const NETSH = `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\netsh.exe`;

// ============== 局域网 IP 探测 ==============

// 私有网段优先：192.168.x.x / 10.x.x.x / 172.16-31.x.x
function isPrivateIPv4(ip) {
  if (!ip) return false;
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (p[0] === 10) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  return false;
}

/**
 * 探测本机可用于对外服务的局域网 IPv4。
 * 优先私有网段；没有则退到任意非回环 IPv4；再没有就返回 127.0.0.1。
 * @returns {string}
 */
function getLanIPv4() {
  const ifaces = os.networkInterfaces() || {};
  const privates = [];
  const others = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal) continue;
      // 跳过虚拟网卡常见网段（VirtualBox 192.168.56.x / VMware 192.168.x.x 保留段）
      if (/^(192\.168\.56\.|169\.254\.)/.test(a.address)) continue;
      if (isPrivateIPv4(a.address)) privates.push(a.address);
      else others.push(a.address);
    }
  }
  return privates[0] || others[0] || '127.0.0.1';
}

/**
 * 列出本机所有可用的对外 IPv4（用于 UI 下拉选择）
 */
function listIPv4() {
  const out = [];
  const ifaces = os.networkInterfaces() || {};
  for (const addrs of Object.values(ifaces)) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal) continue;
      if (!out.includes(a.address)) out.push(a.address);
    }
  }
  return out;
}

// ============== 端口探测 ==============

/**
 * 端口是否可监听（没人占）。
 * 绑 0.0.0.0 是刻意的：Gitea 未配 server.HTTP_ADDR 时用的就是默认 0.0.0.0，
 * 探测必须与它实际绑定的地址一致（在 Windows 上 0.0.0.0:P 被占时具体 IP:P 也绑不上）。
 */
function isPortFree(port, host = '0.0.0.0') {
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    try { srv.listen(port, host); } catch { resolve(false); }
  });
}

/**
 * 从 startPort 起找一个空闲端口（最多试 50 个）
 */
async function findFreePort(startPort, max = 50) {
  for (let i = 0; i < max; i++) {
    const p = startPort + i;
    if (p > 65535) break;
    if (await isPortFree(p)) return p;
  }
  return null;
}

// ============== 管理员权限 ==============

let elevatedCache = null;

/**
 * 当前进程是否以管理员身份运行（首次调用会拉起一个 PowerShell 判一次并缓存）
 */
async function isElevated() {
  if (elevatedCache !== null) return elevatedCache;
  return new Promise(resolve => {
    let ps;
    try {
      ps = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)"
      ], { windowsHide: true });
    } catch {
      elevatedCache = false;
      return resolve(false);
    }
    let out = '';
    ps.stdout.on('data', d => { out += d.toString(); });
    ps.on('exit', () => { elevatedCache = /true/i.test(out.trim()); resolve(elevatedCache); });
    ps.on('error', () => { elevatedCache = false; resolve(false); });
  });
}

/** 同步版：读缓存（未探测过时返回 false） */
function isElevatedCached() {
  return elevatedCache === true;
}

// ============== 防火墙 ==============

/**
 * 规则名（不含空格，避免 netsh/PowerShell 引号地狱）
 */
function ruleName(port) {
  return `WinGitServer-HTTP-${port}`;
}

/**
 * 端口硬校验：port 会以字符串形式拼进 netsh 参数和提权 PowerShell 脚本，
 * 在进入命令构造前必须保证它是 1-65535 的纯整数。
 * @returns {number|null} 合法时返回规范化后的整数端口，否则 null（调用方按结构化错误返回）
 */
function validPort(port) {
  const n = Number(port);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function runNetsh(args, { elevated = false, timeoutMs = 60000 } = {}) {
  return new Promise(resolve => {
    let ps;
    if (elevated) {
      // 通过 PowerShell Start-Process -Verb RunAs 提权（会弹 UAC）
      const argList = args.map(a => `'${String(a).replace(/'/g, "''")}'`).join(',');
      const script =
        `$p = Start-Process -FilePath '${NETSH}' -ArgumentList @(${argList}) ` +
        `-Verb RunAs -Wait -PassThru; exit $p.ExitCode`;
      ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true });
    } else {
      ps = spawn(NETSH, args, { windowsHide: true });
    }
    let out = '', err = '';
    const timer = setTimeout(() => {
      try { ps.kill(); } catch {}
      resolve({ code: -2, out, err: err + '\n[TIMEOUT]' });
    }, timeoutMs);
    ps.stdout.on('data', d => { out += d.toString(); });
    ps.stderr.on('data', d => { err += d.toString(); });
    ps.on('exit', code => { clearTimeout(timer); resolve({ code, out, err }); });
    ps.on('error', e => { clearTimeout(timer); resolve({ code: -1, out, err: e.message }); });
  });
}

/**
 * 查询规则是否存在
 * @returns {Promise<{exists:boolean, error?:string}>}
 */
async function firewallRuleExists(name) {
  const r = await runNetsh(['advfirewall', 'firewall', 'show', 'rule', `name=${name}`], { timeoutMs: 15000 });
  // 判据用 netsh 退出码：规则存在 → 0，没有匹配 → 1（与其他错误一致非 0）。
  // 不能按输出文本匹配 —— 中文系统输出「规则名称」而非 "Rule Name"，
  // 文本判据会永远判"不存在"，导致 ensureFirewall 每次链路都重复添加同名规则。
  const found = r.code === 0;
  return { exists: found, code: r.code, out: r.out, err: r.err };
}

/**
 * 确保存在一条放行指定 TCP 端口的入站规则（幂等）。
 *
 * 没管理员权限时会触发一次 UAC 提权（用户可取消）。
 *
 * 返回结构固定：{ ok, created, elevated, name, msg, error, cancelled, needAdmin }
 * @returns {Promise<{ok:boolean, created:boolean, elevated:boolean, name:string, msg:string, error:string, cancelled:boolean, needAdmin:boolean}>}
 */
async function ensureFirewallRule(port, { promptForElevation = true } = {}) {
  const p = validPort(port);
  if (p === null) {
    return {
      ok: false, created: false, elevated: false, name: '',
      msg: '端口不合法，未添加防火墙规则',
      error: `非法端口：${port}（必须是 1-65535 的整数）`,
      cancelled: false, needAdmin: false
    };
  }
  port = p;
  const name = ruleName(port);
  const base = { ok: false, created: false, elevated: false, name, msg: '', error: '', cancelled: false, needAdmin: false };

  const exists = await firewallRuleExists(name);
  if (exists.exists) {
    return { ...base, ok: true, elevated: true, msg: '防火墙规则已存在' };
  }

  const args = [
    'advfirewall', 'firewall', 'add', 'rule',
    `name=${name}`,
    'dir=in', 'action=allow', 'protocol=TCP',
    `localport=${port}`, 'profile=any', 'enable=yes'
  ];

  // 先直接跑（非提权）：已提权时这一步就成功了
  const r = await runNetsh(args, { timeoutMs: 20000 });
  if (r.code === 0) {
    return { ...base, ok: true, created: true, msg: '防火墙规则已添加' };
  }

  const blob = `${r.out}\n${r.err}`;
  // 1223 = ERROR_CANCELLED（用户拒了 UAC）；5 = 拒绝访问
  const needElevation = /access is denied|拒绝访问|requested operation requires elevation|requires elevation/i.test(blob)
    || r.code === 1223 || r.code === 5;
  if (!needElevation) {
    return { ...base, error: (r.err || r.out || `netsh exit ${r.code}`).trim(), msg: (r.err || r.out || `netsh exit ${r.code}`).trim() };
  }

  if (!promptForElevation) {
    return {
      ...base, needAdmin: true,
      error: '添加防火墙规则需要管理员权限，请以管理员身份运行本程序后重试',
      msg: '添加防火墙规则需要管理员权限'
    };
  }

  // 提权重试（弹 UAC）
  const r2 = await runNetsh(args, { elevated: true, timeoutMs: 90000 });
  if (r2.code === 0) {
    return { ...base, ok: true, created: true, elevated: true, msg: '防火墙规则已添加（已提权）' };
  }
  const cancelled = r2.code === 1223 || /canceled|已取消/i.test(`${r2.out}\n${r2.err}`);
  const err = cancelled
    ? '用户取消了权限提升，未能添加防火墙规则'
    : (r2.err || r2.out || `netsh exit ${r2.code}`).trim();
  return { ...base, elevated: true, cancelled, error: err, msg: err };
}

/**
 * 删除规则（用于卸载/改端口时清理旧规则）
 */
async function removeFirewallRule(port) {
  const p = validPort(port);
  if (p === null) {
    return { ok: false, name: '', error: `非法端口：${port}（必须是 1-65535 的整数）` };
  }
  port = p;
  const name = ruleName(port);
  const r = await runNetsh(['advfirewall', 'firewall', 'delete', 'rule', `name=${name}`], { timeoutMs: 20000 });
  if (r.code === 0) return { ok: true, name };
  if (/No rules match|没有与/i.test(`${r.out}\n${r.err}`)) return { ok: true, name, msg: '规则不存在' };
  return { ok: false, name, error: (r.err || r.out || `netsh exit ${r.code}`).trim() };
}

module.exports = {
  isPrivateIPv4,
  getLanIPv4,
  listIPv4,
  isPortFree,
  findFreePort,
  isElevated,
  isElevatedCached,
  ruleName,
  validPort,
  firewallRuleExists,
  ensureFirewallRule,
  removeFirewallRule,
  runNetsh
};
