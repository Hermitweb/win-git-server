// tests/regression-v125.test.js — v1.2.5 开箱即用回归测试
//
// 这一组测试每一条都对应一个**实机验证抓到、但单测/审计都看不出来**的真 bug。
// 它们的共同点：全都在 mock 环境里"看起来正常"，一装到真机上就废。
//
// 覆盖的真实事故：
//   1. gitea.js 用未定义的 iniPath → ReferenceError，Gitea 永远起不来
//   2. pg-installer 用普通 fs 调 ensureDirSync → TypeError，PG 初始化整条链路没跑通过
//   3. runExe 收到裸 env 表 → PGPASSWORD 没进子进程 → psql 卡在密码提示 → 应用永久挂起
//   4. INSTALL_LOCK 写在文件顶部（不在 [security] 段）→ Gitea 走安装模式，admin 子命令全废
//   5. API Token 用随机数伪造 → 界面所有接口 401
//   6. SSH_LISTEN_PORT 写死 22、SSH_PORT 广播 222 → SSH 克隆地址永远连不上
//   7. 默认仓库路径 Z:\ → 没有 Z 盘的机器上 Gitea 建不出仓库
//   8. domain 默认 127.0.0.1 → 别的机器克隆出来指向它自己
//
// 用法：node --test tests/regression-v125.test.js
'use strict';

require('./_setup');

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src', 'main');
const read = (f) => fs.readFileSync(path.join(SRC, f), 'utf8');

// ============================================================
// 1. iniPath 未定义
// ============================================================
test('回归：gitea.start 用的 iniPath 必须来自 prepareBackend（不能再是未定义变量）', () => {
  const src = read('gitea.js');
  // start() 里必须从 prep 里取 iniPath
  assert.ok(
    /const\s+iniPath\s*=\s*prep\.iniPath/.test(src),
    'gitea.start 未从 prep.iniPath 取 app.ini 路径 —— 这就是当初 ReferenceError 的根因'
  );
  // 不能再有裸的、未经赋值的 iniPath 出现在 spawn 参数里
  assert.ok(
    /buildStartArgs\(iniPath,\s*dataDir\)/.test(src),
    'spawn 参数应由 buildStartArgs(iniPath, dataDir) 构造，便于单测覆盖'
  );
});

test('回归：buildStartArgs 把 app.ini 路径传给 -c', () => {
  const gitea = require('../src/main/gitea');
  assert.strictEqual(typeof gitea.buildStartArgs, 'function', '缺 buildStartArgs');
  const args = gitea.buildStartArgs('C:/data/app.ini', 'C:/data');
  assert.deepStrictEqual(args, ['web', '-c', 'C:/data/app.ini', '--work-path', 'C:/data']);
  assert.ok(args.includes('C:/data/app.ini'), 'app.ini 路径没进参数');
});

// ============================================================
// 2. 普通 fs 上调 ensureDirSync
// ============================================================
test('回归：用了 ensureDirSync/copySync 的模块必须 require fs-extra', () => {
  // fs-extra 专有 API，普通 fs 没有
  const fsExtraOnly = /fs\.(ensureDirSync|ensureFileSync|copySync|moveSync|removeSync|outputJsonSync|readJsonSync|pathExists)\b/;
  for (const file of fs.readdirSync(SRC).filter(f => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(SRC, file), 'utf8');
    if (!fsExtraOnly.test(src)) continue;
    const requiresPlainFs = /require\('fs'\)/.test(src);
    const requiresFsExtra = /require\('fs-extra'\)/.test(src);
    assert.ok(
      requiresFsExtra || !requiresPlainFs,
      `${file} 用了 fs-extra 专有 API 却只 require('fs') —— 运行时会 TypeError`
    );
  }
});

// ============================================================
// 3. PGPASSWORD 没进子进程 → psql 挂死
// ============================================================
test('回归：psql/createdb 必须拿到嵌套的 { env: {...} }，不能传裸 env 表', () => {
  const src = read('pg-installer.js');
  // runExe 收到的是 spawn 选项对象
  assert.ok(
    /const\s+psqlEnv\s*=\s*\{\s*env:\s*\{/.test(src),
    'psqlEnv 必须是 { env: {...} }；传裸 env 表的话 PGPASSWORD 进不了子进程，psql 会卡在密码提示上'
  );
  assert.ok(
    /const\s+psqlEnv\s*=\s*\{\s*\.\.\.process\.env/.test(src) === false,
    'psqlEnv 不能是裸的 {...process.env, PGPASSWORD}'
  );
  // 每一处 psql/createdb 调用都必须带上 --no-password
  const calls = src.match(/runExe\(get(?:Psql|Createdb)\(\)[\s\S]*?\);/g) || [];
  assert.ok(calls.length >= 3, `预期至少 3 处 psql/createdb 调用，实际 ${calls.length}`);
  for (const c of calls) {
    assert.ok(c.includes('--no-password'), `调用缺少 --no-password：${c.slice(0, 120)}`);
  }
});

test('回归：runExe 必须有超时，任何子进程都不许把界面挂死', () => {
  const src = read('pg-installer.js');
  assert.ok(
    /function\s+runExe\s*\([^)]*timeoutMs/.test(src),
    'runExe 必须带 timeoutMs 参数'
  );
  assert.ok(/setTimeout/.test(src), 'runExe 必须有超时兜底');
  assert.ok(
    /kill\(\)/.test(src),
    'runExe 超时后必须杀掉子进程'
  );
});

// ============================================================
// 4. INSTALL_LOCK 位置
// ============================================================
test('回归：INSTALL_LOCK 必须写在 [security] 段（写文件顶部不生效）', () => {
  const bootstrap = require('../src/main/bootstrap');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wgs-lock-'));
  const ini = path.join(dir, 'app.ini');
  fs.writeFileSync(ini, 'APP_NAME = WinGitServer\nRUN_MODE = prod\n\n[server]\nHTTP_PORT = 3000\n', 'utf8');

  const patched = bootstrap.ensureInstallLock(ini);
  assert.strictEqual(patched, true, '首次应写入 INSTALL_LOCK');

  const txt = fs.readFileSync(ini, 'utf8');
  // 必须落在 [security] 段内
  const secIdx = txt.indexOf('[security]');
  assert.ok(secIdx > 0, 'app.ini 里没有 [security] 段');
  const lockIdx = txt.indexOf('INSTALL_LOCK');
  assert.ok(lockIdx > secIdx, 'INSTALL_LOCK 必须在 [security] 段之后（放在段外 Gitea 不认）');
  assert.ok(/^INSTALL_LOCK\s*=\s*true/m.test(txt), 'INSTALL_LOCK 值应为 true');

  // 幂等
  assert.strictEqual(bootstrap.ensureInstallLock(ini), false, '重复调用应返回 false');
  const count = (fs.readFileSync(ini, 'utf8').match(/INSTALL_LOCK/g) || []).length;
  assert.strictEqual(count, 1, `INSTALL_LOCK 应只出现 1 次，实际 ${count}`);

  // 顶层旧写法要被清掉
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wgs-lock2-'));
  const ini2 = path.join(dir2, 'app.ini');
  fs.writeFileSync(ini2, 'INSTALL_LOCK = true\nAPP_NAME = X\n\n[server]\nHTTP_PORT = 3000\n', 'utf8');
  bootstrap.ensureInstallLock(ini2);
  const txt2 = fs.readFileSync(ini2, 'utf8');
  const topLock = txt2.split(/^\[/m)[0];
  assert.ok(!/INSTALL_LOCK/.test(topLock), '顶层遗留的 INSTALL_LOCK 应被清掉（位置错了不生效）');
  assert.ok(/\[security\][\s\S]*INSTALL_LOCK\s*=\s*true/.test(txt2), '[security] 段应有 INSTALL_LOCK');

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dir2, { recursive: true, force: true });
});

test('回归：INSTALL_LOCK 由 bootstrap 首启写入，writeAppIni 模板不再强制覆盖', () => {
  // v1.2.8 起 INSTALL_LOCK 在「Gitea 配置」页可编辑：writeAppIni 不再强制写 true
  // （否则用户改 false 会在下次启动被悄悄改回，还会和 ensureInstallLock 产生重复键）。
  // 首启锁定的职责整体移到 bootstrap.ensureInstallLock（写入与幂等由上一条测试覆盖）。
  const src = read('gitea.js');
  assert.ok(
    !/INSTALL_LOCK\s*[:=]/.test(src),
    'writeAppIni 不应再写 INSTALL_LOCK（尊重 ini 现值，首启由 bootstrap.ensureInstallLock 写入）'
  );
  const bs = read('bootstrap.js');
  assert.ok(/function ensureInstallLock/.test(bs), '缺 bootstrap.ensureInstallLock（首启 INSTALL_LOCK 写入）');
  assert.ok(
    /ensureInstallLock\(iniPath\)/.test(bs),
    'prepareBackend 必须在启动链路里调用 ensureInstallLock(iniPath)'
  );
});

// ============================================================
// 5. API Token 不能伪造
// ============================================================
test('回归：ensureSecrets 不得伪造 giteaApiToken（随机串会被 Gitea 拒绝 → 全站 401）', () => {
  const bootstrap = require('../src/main/bootstrap');
  const src = read('bootstrap.js');
  const body = src.slice(src.indexOf('function ensureSecrets'), src.indexOf('function ensureDomain'));
  assert.ok(
    !/giteaApiToken/.test(body),
    'ensureSecrets 里不该出现 giteaApiToken —— 真实 Token 必须由 Gitea CLI 生成'
  );
  assert.strictEqual(typeof bootstrap.ensureApiToken, 'function', '缺 ensureApiToken');
  assert.strictEqual(typeof bootstrap.verifyApiToken, 'function', '缺 verifyApiToken');
});

test('回归：真实 Token 用 CLI generate-access-token 生成', () => {
  const src = read('bootstrap.js');
  assert.ok(/generate-access-token/.test(src), '应调用 gitea admin user generate-access-token');
  assert.ok(/--raw/.test(src), '应使用 --raw 直接拿 token 值');
});

// ============================================================
// 6. SSH 端口一致
// ============================================================
test('回归：SSH_LISTEN_PORT 必须等于 SSH_PORT', () => {
  // v1.2.8 起 app.ini 由 forced 对象构造（不再是模板字符串），两个键都取自 store 的 sshPort
  const src = read('gitea.js');
  const listen = src.match(/SSH_LISTEN_PORT:\s*([^,\n]+),?/);
  const advert = src.match(/SSH_PORT:\s*([^,\n]+),?/);
  assert.ok(listen, 'writeAppIni 的 forced 配置里没有 SSH_LISTEN_PORT');
  assert.ok(advert, 'writeAppIni 的 forced 配置里没有 SSH_PORT');
  assert.strictEqual(
    listen[1].trim(), advert[1].trim(),
    `SSH 监听端口(${listen[1]}) 与广播端口(${advert[1]}) 必须一致，否则 SSH 克隆连不上`
  );
  assert.ok(listen[1].includes('sshPort'), 'SSH_LISTEN_PORT 必须取自 store 的 sshPort');
  assert.ok(!/SSH_LISTEN_PORT:\s*22\b/.test(src), 'SSH_LISTEN_PORT 不能写死 22（多半被 OpenSSH 占用）');
});

// ============================================================
// 7/8. 默认值
// ============================================================
test('回归：默认仓库路径必须是本机可写目录，不能是 Z:\\ 盘', () => {
  const src = read('store.js');
  const repoRoot = src.match(/repoRoot:\s*\{[^}]*default:\s*([^,}]+)/);
  assert.ok(repoRoot, '找不到 repoRoot 默认值');
  assert.ok(
    !/Z:\\/.test(repoRoot[1]),
    `repoRoot 默认值不能写死 Z 盘（没有 Z 盘的机器上 Gitea 建不出仓库）：${repoRoot[1]}`
  );
  assert.ok(/DEFAULT_DATA_DIR|APPDATA/.test(src), '默认数据目录应基于 AppData');
});

test('回归：domain 默认为空（首启探测局域网 IP），不能写死 127.0.0.1', () => {
  const src = read('store.js');
  const domain = src.match(/domain:\s*\{[^}]*default:\s*'([^']*)'/);
  assert.ok(domain, '找不到 domain 默认值');
  assert.strictEqual(domain[1], '', 'domain 默认应为空，由 bootstrap 首启探测填入');
});

test('回归：bootstrap 必须把 domain 设成局域网 IP', () => {
  const bootstrap = require('../src/main/bootstrap');
  assert.strictEqual(typeof bootstrap.ensureDomain, 'function', '缺 ensureDomain');
  const src = read('bootstrap.js');
  assert.ok(/getLanIPv4/.test(src), 'ensureDomain 应调用 network.getLanIPv4()');
});

// ============================================================
// 首启自动完成
// ============================================================
test('回归：应用启动即自动跑开箱即用流程（不能只等用户点按钮）', () => {
  const src = read('main.js');
  assert.ok(/autoStartService/.test(src), 'main.js 缺 autoStartService');
  assert.ok(
    /autoStartOnLaunch/.test(src),
    '首启应受 autoStartOnLaunch 开关控制（用户能关掉自动启动）'
  );
});

test('回归：首启成功后置 installed（否则每次启动都重跑一遍初始化）', () => {
  const src = read('bootstrap.js');
  const body = src.slice(src.indexOf('async function finishGiteaSetup'));
  assert.ok(/store\.set\('installed',\s*true\)/.test(body), 'finishGiteaSetup 未置 installed=true');
});

test('回归：main.js 的 toast 必须有定义（托盘菜单原来调了个不存在的函数）', () => {
  const src = read('main.js');
  assert.ok(/function\s+toast\s*\(/.test(src), 'main.js 缺 toast 实现');
});

// ============================================================
// 9. 管理员用户名撞 Gitea 保留字
// ============================================================
test('回归：管理员用户名不能用 Gitea 保留字（admin 在 1.22 是保留的）', () => {
  const bootstrap = require('../src/main/bootstrap');
  assert.strictEqual(typeof bootstrap.pickAdminUser, 'function', '缺 pickAdminUser');

  // 保留字 → 换兜底名
  for (const reserved of ['admin', 'Admin', 'ADMIN', 'root', 'user', 'administrator']) {
    const picked = bootstrap.pickAdminUser(reserved);
    assert.notStrictEqual(picked.toLowerCase(), reserved.toLowerCase(),
      `${reserved} 是 Gitea 保留用户名，不能直接用`);
    assert.ok(/^[A-Za-z][A-Za-z0-9._-]*$/.test(picked), `兜底名不合法：${picked}`);
  }
  // 空 / 非法字符 → 换兜底名
  assert.ok(bootstrap.pickAdminUser('').length > 0);
  assert.ok(bootstrap.pickAdminUser('bad name!').length > 0);
  // 正常名字保持不变
  assert.strictEqual(bootstrap.pickAdminUser('myadmin'), 'myadmin');
  assert.strictEqual(bootstrap.pickAdminUser('zhang.san'), 'zhang.san');
});

test('回归：store 默认管理员用户名不是保留字 admin', () => {
  const src = read('store.js');
  const m = src.match(/adminUser:\s*\{[^}]*default:\s*'([^']*)'/);
  assert.ok(m, '找不到 adminUser 默认值');
  assert.notStrictEqual(m[1].toLowerCase(), 'admin',
    'Gitea 1.22 里 admin 是保留用户名，建号会报 name is reserved');
});

// ============================================================
// 10. CLI 输出里混着告警 → token 被污染
// ============================================================
test('回归：必须从 --raw 输出里挑出纯 token（告警会混在前面）', () => {
  const bootstrap = require('../src/main/bootstrap');
  assert.strictEqual(typeof bootstrap.extractToken, 'function', '缺 extractToken');

  const real = 'a'.repeat(40);
  // Gitea 每次都会打这条 SCRIPT_TYPE 告警
  const noisy = `2026/10/24 19:17:10 ...etting/repository.go:298:loadRepositoryFrom() [W] SCRIPT_TYPE "bash" is not on the current PATH.\n${real}\n`;
  assert.strictEqual(bootstrap.extractToken(noisy), real, '应挑出纯 token，而不是把告警也带上');

  // 纯输出
  assert.strictEqual(bootstrap.extractToken(`${real}\n`), real);
  // 没有 token 时返回空串（不要瞎猜一个）
  assert.strictEqual(bootstrap.extractToken('nothing here'), '');
  assert.strictEqual(bootstrap.extractToken(''), '');
});

test('回归：CLI 报错要挑出真正那行（别把告警当错误）', () => {
  const bootstrap = require('../src/main/bootstrap');
  assert.strictEqual(typeof bootstrap.extractCliError, 'function', '缺 extractCliError');
  const out = `2026/10/24 19:17:10 ...setting/repository.go:298:loadRepositoryFrom() [W] SCRIPT_TYPE "bash" is not on the current PATH.\n`;
  const err = `2026/10/24 19:17:11 ...s/setting/setting.go:104:MustInstalled() [F] Unable to load config file for a installed Gitea instance\n`;
  const msg = bootstrap.extractCliError(out, err);
  assert.ok(/Unable to load config file/.test(msg), `应提取出真实错误，实际：${msg}`);
  assert.ok(!/SCRIPT_TYPE/.test(msg), '不该把告警当错误返回');
});

// ============================================================
// 11. Gitea hooks 需要的 shell
// ============================================================
test('回归：能探测到 shell 就写进 app.ini（否则 git hooks 跑不起来）', () => {
  const gitea = require('../src/main/gitea');
  assert.strictEqual(typeof gitea.detectShell, 'function', '缺 detectShell');
  const shell = gitea.detectShell();
  if (shell) {
    assert.ok(fs.existsSync(shell), `探测到的 shell 不存在：${shell}`);
    assert.ok(!/\\/.test(shell), 'app.ini 里的路径应统一用正斜杠');
  }
});

// ============================================================
// 12. 设置页保存会清空管理员密码
// ============================================================
test('回归：保存设置时密码框留空不得清空已存的管理员密码', () => {
  const src = fs.readFileSync(path.join(SRC, '..', 'renderer', 'renderer.js'), 'utf8');
  const fnStart = src.indexOf('async function saveSettings');
  assert.ok(fnStart > 0, '找不到 saveSettings');
  const body = src.slice(fnStart, src.indexOf('\n}', fnStart));

  // 密码框在 loadConfig 里不会被填充（避免明文暴露），
  // 所以 saveSettings 绝不能无条件写 adminPassword —— 那会把密码清成空串
  assert.ok(
    /if\s*\(\s*adminPwd\s*\)\s*patch\.adminPassword\s*=/.test(body),
    'saveSettings 必须「密码框非空才写 adminPassword」，否则点一次保存就清空管理员密码'
  );
  assert.ok(
    !/adminPassword:\s*adminPwd/.test(body),
    'saveSettings 仍在无条件写 adminPassword（密码框留空 = 清空密码）'
  );
});

// ============================================================
// 13. 首启进度清单
// ============================================================
test('回归：首启进度区分「进行中」与「已完成」，且新一轮要清空', () => {
  const src = fs.readFileSync(path.join(SRC, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.ok(/firstRunCurrent/.test(src), '首启进度应区分当前步骤与已完成清单');
  assert.ok(
    /event\s*===\s*'start'/.test(src),
    "渲染端应处理 'start' 事件（新一轮初始化时清空清单）"
  );

  const mainSrc = read('main.js');
  assert.ok(
    /emitBootstrap\('start'/.test(mainSrc),
    "main.js 启动流程应发出 'start' 事件，否则重复点启动会累积重复步骤"
  );
});
