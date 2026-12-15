// 一键体检：把「连不上 / 起不来 / 快满了」拆成逐项可核查的检查
// 每项返回 {key, label, status(ok|warn|fail), detail}，不做任何写操作
const net = require('net');
const os = require('os');
const path = require('path');
const store = require('./store');
const network = require('./network');
const gitea = require('./gitea');
const giteaInstaller = require('./gitea-installer');
const backup = require('./backup');
const storageInfo = require('./storage-info');

/** 探测端口是否被监听（1s 超时，只读不写） */
function probePort(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    let done = false;
    const fin = (v) => { if (!done) { done = true; s.destroy(); resolve(v); } };
    s.setTimeout(timeoutMs, () => fin(false));
    s.on('connect', () => fin(true));
    s.on('error', () => fin(false));
  });
}

// 端口→PID 查询实现在 gitea.js（孤儿接管也用它），这里复用同一份
const findPidByPort = gitea.findPidByPort;

/** 带超时的 Gitea API 探测，返回 {ok, ms, error} */
async function pingGitea(timeoutMs = 2500) {
  const fetch = require('node-fetch');
  const t0 = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${store.get('giteaPort')}/api/healthz`,
      { signal: AbortSignal.timeout(timeoutMs) });
    const ms = Date.now() - t0;
    return res.status === 200 ? { ok: true, ms } : { ok: false, ms, error: 'HTTP ' + res.status };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: e.name === 'TimeoutError' ? '超时' : e.message };
  }
}

/**
 * 跑全部检查（并发，单项失败不影响其它项）
 * @returns {Promise<Array<{key:string, label:string, status:string, detail:string}>>}
 */
async function runChecks() {
  const giteaPort = store.get('giteaPort');
  const pgPort = store.get('pgPort');

  // 1) Gitea API
  const giteaPing = await pingGitea();
  const giteaStatus = giteaPing.ok
    ? { key: 'gitea', label: 'Gitea 服务', status: 'ok', detail: `响应正常（${giteaPing.ms}ms）` }
    : { key: 'gitea', label: 'Gitea 服务', status: gitea.isRunning() ? 'warn' : 'fail',
        detail: gitea.isRunning() ? `进程在跑但 API 异常（${giteaPing.error || '未知'}），看日志页` : '未运行' };

  // 2) 防火墙规则
  let fw = { exists: false, error: '' };
  try { fw = await network.firewallRuleExists(network.ruleName(giteaPort)); } catch { /* 查不到视为未放行 */ }
  const fwStatus = fw.exists ? 'ok' : 'warn';
  const fwDetail = fw.exists ? '入站已放行' : (fw.error ? `检测失败：${fw.error}` : '未放行（局域网访问会失败）');

  // 3) PostgreSQL 端口
  const pgUp = await probePort(store.get('pgHost') || '127.0.0.1', pgPort);
  const pgStatus = {
    key: 'pg', label: 'PostgreSQL',
    status: pgUp ? 'ok' : 'fail',
    detail: pgUp ? `${store.get('pgHost')}:${pgPort} 在监听` : `端口无响应（${store.get('pgHost')}:${pgPort}）`
  };

  // 4) 仓库目录所在磁盘余量
  const root = String(store.get('repoRoot') || '');
  let disk = { key: 'disk', label: '仓库磁盘', status: 'ok', detail: '未检测到仓库路径' };
  try {
    if (root && /^[A-Za-z]:/.test(root)) {
      const drives = await storageInfo.driveStats();
      // CIM Win32_LogicalDisk 字段：DeviceID（形如 "C:"）、Size、FreeSpace
      const letter = root[0].toUpperCase() + ':';
      const d = (drives || []).find(x => String(x.DeviceID || '').toUpperCase() === letter);
      if (d && d.Size > 0) {
        const pct = Math.round((d.FreeSpace / d.Size) * 100);
        disk = {
          key: 'disk', label: `磁盘 ${letter}`,
          status: pct < 10 ? 'warn' : 'ok',
          detail: `剩余 ${(d.FreeSpace / 1024 / 1024 / 1024).toFixed(1)} GB（${pct}%）` + (pct < 10 ? '，低于 10% 建议清理' : '')
        };
      } else if (drives.length) {
        disk = { key: 'disk', label: '仓库磁盘', status: 'ok', detail: '容量信息不可用（PowerShell 未返回该盘）' };
      }
    }
  } catch { /* 磁盘检查失败不影响其它项 */ }

  // 5) Gitea 版本
  // 打包内置 / 手动放置的 gitea.exe 从不走下载流程，store 里没人写版本号 ——
  // 只认 store 会永远误报「lite 版未下载」。store 缺失时现场探测一次
  // （detectInstalledVersion 成功后会写回 store，之后不再 spawn）
  let ver = store.get('giteaInstalledVersion') || '';
  if (!ver) {
    try { ver = (await giteaInstaller.detectInstalledVersion()) || ''; } catch { /* 探测失败按未检出处理 */ }
  }
  const verStatus = {
    key: 'version', label: 'Gitea 版本',
    status: ver ? 'ok' : 'warn',
    detail: ver ? '已安装 ' + ver : '未检测到内置 Gitea（lite 版或未下载）'
  };

  // 6) 备份最近一次是否成功
  //    必须区分三态：未开启 / 已开启但从未跑过 / 跑过且成功或失败。
  //    旧逻辑用 lastAutoBackupOk（默认 false）当唯一依据，会在「第一次备份还没跑」时
  //    就报「上次备份失败」，把「从没跑过」误报成「失败」。
  const abEnabled = store.get('autoBackupEnabled');
  const abRan = !!store.get('lastAutoBackupAt');          // 是否执行过至少一次
  const abOk = !!store.get('lastAutoBackupOk');
  const abErr = String(store.get('lastAutoBackupError') || '');
  let abStatus = 'ok', abDetail = '未开启（备份恢复页可设置）';
  if (abEnabled) {
    if (!abRan)              { abStatus = 'idle'; abDetail = '已开启，尚未执行过自动备份'; }
    else if (abOk)           { abStatus = 'ok';   abDetail = '上次备份成功'; }
    else {
      abStatus = 'warn';
      // 失败原因已落盘（scheduler.runOnce），直接给用户看，不再误导「看日志页」
      // ——日志页是 Gitea 日志，不含备份错误。
      abDetail = '上次备份失败' + (abErr ? '：' + abErr : '（原因未记录）');
    }
  }
  const autoBackupItem = {
    key: 'backup', label: '自动备份',
    status: abStatus,
    detail: abDetail
  };

  // 7) 最新备份可用性演练：校验最近一份备份能否解开（恢复前先知道它没坏）
  let backupD = { key: 'backupIntegrity', label: '备份可用性', status: 'ok', detail: '无备份文件，跳过演练' };
  try {
    const items = backup.listBackups() || [];
    const files = items.map(x => x.path || x.name || x);
    if (files.length) {
      // listBackups() 是 mtime 倒序，[0] 才是最新那份；取末尾会把最旧的当最新校验
      const v = await backup.verifyBackup(files[0]);
      if (v.ok) {
        backupD = { key: 'backupIntegrity', label: '备份可用性', status: 'ok',
          detail: `最新备份 ${files[0]} 校验通过` };
      } else {
        backupD = { key: 'backupIntegrity', label: '备份可用性', status: 'warn',
          detail: `最新备份校验异常（${v.error || '未知'}），恢复前请重新备份` };
      }
    }
  } catch { /* 备份目录不可读不影响其它项 */ }

  // 9) 本机控制 API（内置 MCP 的特权工具：状态 / 启停 / 备份都走它）
  //    不能只看 control-addr.get()：那是进程内变量，体检跑在别的进程（诊断导出 / 子进程）
  //    里时永远为空，会把「正常在服务」误报成「未就绪」。改为真实探测 /status。
  let ctrlItem = {
    key: 'controlApi', label: '本机控制 API',
    status: 'warn', detail: '未就绪——内置 MCP 的本机特权工具不可用，见日志页'
  };
  try {
    const cp = await require('./control-addr').probe(store.get('giteaApiToken') || '');
    if (cp.ok) {
      ctrlItem = { key: 'controlApi', label: '本机控制 API', status: 'ok', detail: `已就绪（${cp.url}）` };
    } else {
      ctrlItem = { key: 'controlApi', label: '本机控制 API', status: 'warn',
        detail: `未就绪（${cp.error || '未找到监听的控制 API'}）——内置 MCP 的本机特权工具不可用，见日志页` };
    }
  } catch (e) { /* 探测异常不抛，保留默认 warn 文案 */ }

  // 10) Gitea 进程资源（团队大仓多时 PG/Gitea 吃内存是常见故障，看得见才好查）
  // 内存句柄只在「本次应用亲手拉起」时存在；应用被强杀 / 崩溃后 Gitea 会变成
  // 孤儿继续服务（HTTP 探测照常通过），此时不能再谎报「未运行」
  let proc = { key: 'proc', label: '进程资源', status: 'ok', detail: 'Gitea 未运行' };
  try {
    const p = gitea.processRef ? gitea.processRef() : null;
    if (p && p.pid != null && !p.killed && p.exitCode == null) {
      const mem = p.memoryUsage ? p.memoryUsage() : null;
      if (mem && mem.rss) {
        const mb = Math.round(mem.rss / 1024 / 1024);
        proc = {
          key: 'proc', label: 'Gitea 内存',
          status: mb > 1024 ? 'warn' : 'ok',
          detail: `RSS ${mb} MB` + (mb > 1024 ? '，偏高建议观察日志' : '')
        };
      }
    } else if (giteaPing.ok) {
      // 端口在响应但句柄不在：上次会话遗留 / 外部启动的 Gitea 还在服务
      const pid = await findPidByPort(giteaPort);
      proc = {
        key: 'proc', label: '进程资源', status: 'ok',
        detail: (pid ? `Gitea 在运行（PID ${pid}）` : 'Gitea 在运行')
          + ' · 非本次启动，内存/CPU 不采样；在应用内重启服务可接管'
      };
    }
  } catch { /* 资源读取失败不影响其它项 */ }

  return [giteaStatus,
    { key: 'firewall', label: '防火墙', status: fwStatus, detail: fwDetail },
    pgStatus, disk, verStatus, autoBackupItem, backupD, proc, ctrlItem];
}

/** 整体结论：全 ok = 正常；有 warn = 有隐患；有 fail = 有问题 */
function summarize(items) {
  if (items.some(i => i.status === 'fail')) return 'fail';
  if (items.some(i => i.status === 'warn')) return 'warn';
  return 'ok';
}

// ============== Gitea 进程资源采样（CPU% / 内存，供曲线图轮询） ==============
let lastProcSample = null; // { cpuMs, at }

/**
 * 采样 Gitea 子进程资源：CPU%（相对单核）与内存 RSS（MB）。
 * CPU 用 TotalProcessorTime 两次采样的差值除以真实间隔；
 * 未运行 / 进程已退出返回 { running:false }。采样本身只读。
 * @returns {Promise<{running:boolean, pid?:number, cpu?:number, memMB?:number}>}
 */
function giteaProcStats() {
  const p = gitea.processRef ? gitea.processRef() : null;
  if (!p || p.pid == null || p.exitCode != null || p.killed) {
    lastProcSample = null;
    return Promise.resolve({ running: false });
  }
  const pid = p.pid;
  return new Promise(resolve => {
    let ps;
    try {
      ps = require('child_process').spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; ` +
        'if ($p) { [Math]::Round($p.TotalProcessorTime.TotalMilliseconds), $p.WorkingSet64 -join "," }'
      ], { windowsHide: true });
    } catch { return resolve({ running: false }); }
    let out = '';
    const timer = setTimeout(() => { try { ps.kill(); } catch {} resolve({ running: true, pid }); }, 4000);
    ps.stdout.on('data', d => { out += d; });
    ps.on('error', () => { clearTimeout(timer); resolve({ running: true, pid }); });
    ps.on('exit', () => {
      clearTimeout(timer);
      const line = (out || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
      const [cpuMsStr, wsStr] = line.split(',');
      const cpuMs = Number(cpuMsStr);
      const ws = Number(wsStr);
      if (!Number.isFinite(cpuMs)) return resolve({ running: false }); // 进程没了
      let cpu;
      const now = Date.now();
      if (lastProcSample && lastProcSample.pid === pid && now > lastProcSample.at) {
        const dtSec = (now - lastProcSample.at) / 1000;
        // 上限按真实核数算：写死 8 会在 4 核机上截断、16 核机上低估
        const cores = (os.cpus() || []).length || 8;
        cpu = Math.max(0, Math.min(100 * cores, ((cpuMs - lastProcSample.cpuMs) / 1000 / dtSec) * 100));
      }
      lastProcSample = { pid, cpuMs, at: now };
      resolve({
        running: true, pid,
        cpu: cpu == null ? undefined : Math.round(cpu * 10) / 10,
        memMB: Number.isFinite(ws) ? Math.round(ws / 1024 / 1024) : undefined
      });
    });
  });
}

module.exports = { runChecks, summarize, pingGitea, probePort, findPidByPort, giteaProcStats };

