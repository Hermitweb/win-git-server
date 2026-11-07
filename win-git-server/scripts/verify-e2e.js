// scripts/verify-e2e.js — 开箱即用全链路实机验证
//
// 验证的是**真实产品代码路径**，不是复制一遍逻辑：
//   store（默认语义复刻 electron-store）
//     → bootstrap.prepareBackend()   凭据 / 域名 / 端口 / 数据目录 / app.ini / PG 初始化
//     → gitea.start()                真的把 gitea.exe 拉起来
//     → bootstrap.finishGiteaSetup() CLI 建管理员 + CLI 生成真实 Token
//     → HTTP 验证                   Token 能调通 /api/v1/user、/api/v1/repos/search
//
// 全部落在临时目录里（%TEMP%\wgs-e2e-*），不碰用户真实数据。
// 用法：node scripts/verify-e2e.js
//
// 关键教训：单测和 mock 永远测不出「iniPath 未定义」这类作用域错误，
// 只有真的把进程拉起来才能暴露 —— 所以这个脚本是硬门禁，不是可选检查。

const path = require('path');
const fs = require('fs');
const os = require('os');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const STAMP = Date.now();
const TMP = path.join(os.tmpdir(), `wgs-e2e-${STAMP}`);

// ---------- 先把 APPDATA 指到临时目录，再加载任何业务模块 ----------
// gitea.getDataDir() / pgInstaller.getDataDir() 都读 process.env.APPDATA
process.env.APPDATA = TMP;
process.env.WGS_GITEA_BIN = path.join(ROOT, 'resources', 'gitea.exe');

// ---------- electron-store 替身（语义对齐 electron-store：带 schema 默认值） ----------
class FakeStore {
  constructor(opts = {}) {
    this.schema = opts.schema || {};
    this.data = {};
  }
  get(k) {
    if (Object.prototype.hasOwnProperty.call(this.data, k)) return this.data[k];
    const s = this.schema[k];
    return s && Object.prototype.hasOwnProperty.call(s, 'default') ? s.default : undefined;
  }
  set(k, v) { this.data[k] = v; }
  get store() {
    const out = {};
    for (const [k, s] of Object.entries(this.schema)) {
      out[k] = (s && Object.prototype.hasOwnProperty.call(s, 'default')) ? s.default : undefined;
    }
    Object.assign(out, this.data);
    return out;
  }
}
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'electron-store') return 'electron-store';
  if (request === 'electron') return 'electron';
  return origResolve.call(this, request, ...rest);
};
require.cache['electron-store'] = {
  id: 'electron-store', filename: 'electron-store', loaded: true, exports: FakeStore
};
require.cache['electron'] = {
  id: 'electron', filename: 'electron', loaded: true, exports: {}
};

// 静态相对 require：与绝对路径版本解析结果完全一致（都走 Module._resolveFilename，
// 上面的 electron / electron-store 替换照常生效），且不构成动态 require 加载面
const store = require('../src/main/store');
const bootstrap = require('../src/main/bootstrap');
const gitea = require('../src/main/gitea');
const pgInstaller = require('../src/main/pg-installer');

// ---------- 输出helper ----------
const ok = m => console.log('  \x1b[32m✔\x1b[0m ' + m);
const bad = m => { console.log('  \x1b[31m✗\x1b[0m ' + m); process.exitCode = 1; };
const step = m => console.log('\n\x1b[36m▸ ' + m + '\x1b[0m');
const info = m => console.log('    \x1b[90m' + m + '\x1b[0m');

bootstrap.onEvent(({ event, payload }) => {
  if (event === 'progress' || event === 'warn') info(`[${event}] ${payload.msg}`);
});

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function httpJson(url, token) {
  const fetch = require('node-fetch');
  const res = await fetch(url, {
    headers: token ? { Authorization: `token ${token}` } : {},
    timeout: 10000
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, ok: res.ok, data, text };
}

(async () => {
  console.log(`临时目录: ${TMP}`);
  console.log(`Gitea    : ${process.env.WGS_GITEA_BIN}`);
  console.log(`PG       : ${pgInstaller.getPgExePath()}`);

  if (!fs.existsSync(process.env.WGS_GITEA_BIN)) {
    bad('找不到 gitea.exe，无法验证');
    cleanup(); return;
  }
  if (!pgInstaller.isInstalled()) {
    bad('找不到便携版 PostgreSQL，无法验证');
    cleanup(); return;
  }

  // ================= 1. 凭据 =================
  step('1/7 生成随机凭据');
  const sec = bootstrap.ensureSecrets();
  const pgPass = store.get('pgPassword');
  const admPass = store.get('adminPassword');
  if (!pgPass || !admPass) bad('凭据为空');
  else ok(`PG 口令 / 管理员口令已生成（管理员口令 ${admPass.length} 位）`);
  if (store.get('giteaApiToken')) {
    bad('首启就写入了 giteaApiToken —— 那是随机假串，Gitea 不认，必然 401');
  } else {
    ok('未提前伪造 API Token（改由 CLI 生成真实 Token）');
  }

  // ================= 2. 对外域名 =================
  step('2/7 探测局域网地址');
  const dom = bootstrap.ensureDomain();
  info(`domain = ${dom.domain}（原：${dom.from}）`);
  if (dom.domain && dom.domain !== '127.0.0.1') ok(`对外域名已设为局域网 IP：${dom.domain}`);
  else bad('对外域名仍是回环地址，别的机器克隆会指向它自己');

  // ================= 3. PG 初始化 =================
  step('3/7 初始化并启动 PostgreSQL（首次约 10-30s）');
  const pg = await pgInstaller.initDataAndStart();
  if (!pg.ok) { bad(`PG 初始化失败：${pg.error}`); cleanup(); return; }
  ok(`PG 已就绪：${pg.msg || ''} ${pg.host}:${pg.port}/${pg.db}`);

  // ================= 4. app.ini =================
  step('4/7 生成 app.ini');
  const prep = await bootstrap.prepareBackend();
  if (!prep.ok) { bad(`prepareBackend 失败：${prep.error}`); cleanup(); return; }
  const iniPath = prep.iniPath;
  if (!iniPath || !fs.existsSync(iniPath)) { bad('app.ini 未生成'); cleanup(); return; }
  const ini = fs.readFileSync(iniPath, 'utf8');
  ok(`app.ini 已生成：${iniPath}`);
  if (/^INSTALL_LOCK\s*=\s*true/m.test(ini)) ok('INSTALL_LOCK 已注入（跳过 Web 安装向导）');
  else bad('缺 INSTALL_LOCK');
  const listen = (ini.match(/SSH_LISTEN_PORT\s*=\s*(\d+)/) || [])[1];
  const advert = (ini.match(/^SSH_PORT\s*=\s*(\d+)/m) || [])[1];
  if (listen && advert && listen === advert) ok(`SSH 监听端口与广播端口一致（${listen}）`);
  else bad(`SSH 端口不一致：监听 ${listen} / 广播 ${advert}`);

  // ================= 5. 真正把 Gitea 拉起来 =================
  step('5/7 启动 Gitea（真实进程 + 首次数据库迁移，1-2 分钟）');
  const started = await gitea.start();
  if (!started.ok) {
    bad(`Gitea 启动失败：${started.msg || started.error}`);
    info('--- Gitea 日志尾部 ---');
    const logs = gitea.getLogs();
    info((logs.stderr || '').split('\n').slice(-15).join('\n'));
    info((logs.stdout || '').split('\n').slice(-10).join('\n'));
    cleanup(); return;
  }
  ok(`Gitea 已就绪，端口 ${started.port}`);

  // ================= 6. 管理员 + 真实 Token =================
  step('6/7 校验管理员与 API Token');
  const finish = await bootstrap.finishGiteaSetup();
  if (!finish.ok) { bad(`管理员初始化失败：${finish.error}`); cleanup(); return; }
  ok(`管理员已就绪：${finish.user}${finish.existed ? '（已存在，复用）' : '（本次创建）'}`);

  const token = store.get('giteaApiToken');
  if (!token) { bad('API Token 为空'); cleanup(); return; }
  ok(`API Token 已生成（${token.length} 位，来源：${finish.token?.reused ? '复用' : 'CLI 新建'}）`);

  const me = await httpJson(`http://127.0.0.1:${store.get('giteaPort')}/api/v1/user`, token);
  if (me.ok && me.data && me.data.login) ok(`Token 调用 /api/v1/user 成功 → ${me.data.login}`);
  else bad(`Token 调用失败：HTTP ${me.status} ${String(me.text).slice(0, 200)}`);

  const repos = await httpJson(`http://127.0.0.1:${store.get('giteaPort')}/api/v1/repos/search?limit=5`, token);
  if (repos.ok) ok('Token 调用 /api/v1/repos/search 成功（仓库列表可用）');
  else bad(`仓库列表调用失败：HTTP ${repos.status}`);

  const noToken = await httpJson(`http://127.0.0.1:${store.get('giteaPort')}/api/v1/user`, null);
  if (!noToken.ok) ok(`无 Token 调用被拒绝（HTTP ${noToken.status}，鉴权生效）`);
  else bad('无 Token 竟然调通了，鉴权可能失效');

  // ================= 7. 幂等性 =================
  step('7/7 幂等性（重跑一遍不报错、不重复建号）');
  const again = await bootstrap.finishGiteaSetup();
  if (again.ok) ok(`重跑完成（管理员 ${again.existed ? '复用' : '重建'}，Token ${again.token?.reused ? '复用' : '重建'}）`);
  else bad(`重跑失败：${again.error}`);

  if (store.get('installed')) ok('installed 已置位（下次启动会自动拉起）');
  else bad('installed 未置位，下次启动不会自动拉起');

  cleanup();
  console.log(process.exitCode
    ? '\n\x1b[31m验证失败\x1b[0m'
    : '\n\x1b[32m全链路验证通过（凭据 → 域名 → PG → app.ini → Gitea 进程 → 管理员 → 真实 Token → 幂等）\x1b[0m');
})().catch(e => {
  bad('异常：' + (e && e.stack || e));
  cleanup();
});

function cleanup() {
  try { gitea.stop(); } catch {}
  try {
    const { spawn } = require('child_process');
    spawn(path.join(pgInstaller.getPgDir(), 'bin', 'pg_ctl.exe'),
      ['-D', pgInstaller.getDataDir(), '-m', 'immediate', 'stop'],
      { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
  } catch {}
  setTimeout(() => {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  }, 2500);
}
