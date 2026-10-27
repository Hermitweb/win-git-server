// tests/bootstrap.test.js — 首次运行引导（开箱即用）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const bootstrap = require('../src/main/bootstrap');

test('bootstrap: randomToken 长度与字符集安全', () => {
  for (const len of [16, 20, 24, 40]) {
    const t = bootstrap.randomToken(len);
    assert.strictEqual(t.length, len, `长度应为 ${len}，实际 ${t.length}`);
    // 只允许易读的字母数字（避开 0/O/1/l/I 等易混字符）
    assert.ok(/^[a-zA-Z0-9]+$/.test(t), `含非法字符：${t}`);
    assert.ok(!/[0O1lI]/.test(t), `含易混字符（ini/命令行安全考虑）：${t}`);
  }
});

test('bootstrap: randomToken 两次调用不同（真随机）', () => {
  const a = bootstrap.randomToken(24);
  const b = bootstrap.randomToken(24);
  assert.notStrictEqual(a, b, '两次生成不应相同');
});

test('bootstrap: randomToken(0) 返回空串不抛错', () => {
  assert.strictEqual(bootstrap.randomToken(0), '');
});

test('bootstrap: 导出必要函数', () => {
  for (const fn of ['randomToken', 'ensureSecrets', 'ensureInstallLock',
    'ensureGiteaAdmin', 'prepareBackend', 'finishGiteaSetup', 'credentialsSummary']) {
    assert.strictEqual(typeof bootstrap[fn], 'function', `缺导出 ${fn}`);
  }
});

test('bootstrap: ensureInstallLock 幂等且写在 [security] 段里', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wgs-bs-'));
  const ini = path.join(dir, 'app.ini');
  fs.writeFileSync(ini, 'APP_NAME = WinGitServer\nRUN_MODE = prod\n\n[server]\nHTTP_PORT = 3000\n', 'utf8');

  const patched1 = bootstrap.ensureInstallLock(ini);
  assert.strictEqual(patched1, true, '首次应写入 INSTALL_LOCK');

  const txt1 = fs.readFileSync(ini, 'utf8');
  assert.ok(/^INSTALL_LOCK\s*=\s*true/m.test(txt1), '缺少 INSTALL_LOCK = true');
  // 必须落在 [security] 段里 —— 放段外 Gitea 根本不认（会当成"未安装"，
  // 于是走 Web 安装向导，且所有 gitea admin 子命令直接 fatal）
  const secIdx = txt1.indexOf('[security]');
  const lockIdx = txt1.indexOf('INSTALL_LOCK');
  assert.ok(secIdx > 0, 'app.ini 里没有 [security] 段');
  assert.ok(lockIdx > secIdx, `INSTALL_LOCK 必须在 [security] 段之后（lock=${lockIdx}, security=${secIdx}）`);

  const patched2 = bootstrap.ensureInstallLock(ini);
  assert.strictEqual(patched2, false, '重复调用应返回 false（幂等）');

  const count = (fs.readFileSync(ini, 'utf8').match(/INSTALL_LOCK/g) || []).length;
  assert.strictEqual(count, 1, `INSTALL_LOCK 应只出现 1 次，实际 ${count} 次`);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('bootstrap: ensureInstallLock 对不存在的文件返回 false 不抛错', () => {
  const missing = path.join(os.tmpdir(), 'wgs-bs-notexist-' + Date.now(), 'app.ini');
  assert.strictEqual(bootstrap.ensureInstallLock(missing), false);
});

test('bootstrap: INSTALL_LOCK 不破坏已有内容', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wgs-bs-'));
  const ini = path.join(dir, 'app.ini');
  const original = '[database]\nPASSWD = secret123\nNAME = gitea\n';
  fs.writeFileSync(ini, original, 'utf8');

  bootstrap.ensureInstallLock(ini);
  const after = fs.readFileSync(ini, 'utf8');

  assert.ok(after.includes('PASSWD = secret123'), '原有 PASSWD 被破坏');
  assert.ok(after.includes('NAME = gitea'), '原有 NAME 被破坏');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('bootstrap: PG 密码不写死为可猜测常量', () => {
  // store.js 的 schema 里 pgPassword / adminPassword 必须是空默认，
  // 否则 ensureSecrets() 看到非空就不随机化，"随机生成"就是假的
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'main', 'store.js'), 'utf8');

  const pgLine = src.match(/pgPassword:\s*\{[^}]*default:\s*'([^']*)'/);
  assert.ok(pgLine, 'store.js 找不到 pgPassword schema 定义');
  assert.strictEqual(pgLine[1], '', 'pgPassword 默认值必须为空，否则不会随机生成');

  const admLine = src.match(/adminPassword:\s*\{[^}]*default:\s*'([^']*)'/);
  assert.ok(admLine, 'store.js 找不到 adminPassword schema 定义');
  assert.strictEqual(admLine[1], '', 'adminPassword 默认值必须为空，否则不会随机生成');
});

test('bootstrap: store schema 含 bootstrapAt / pgInitialized 字段', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'main', 'store.js'), 'utf8');
  assert.ok(/bootstrapAt:\s*\{/.test(src), '缺 bootstrapAt schema');
  assert.ok(/pgInitialized:\s*\{/.test(src), '缺 pgInitialized schema');
});

test('bootstrap: main.js 已注册 bootstrap IPC 且移除 PG 硬预检', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');

  assert.ok(src.includes("bootstrap:credentials"), '缺 bootstrap:credentials IPC');
  assert.ok(src.includes("bootstrap:prepare"), '缺 bootstrap:prepare IPC');
  assert.ok(src.includes("bootstrap:finish"), '缺 bootstrap:finish IPC');

  // gitea:start 里不应再有"PG 不可达"硬失败（内置 full 版首次启动 PG 必然未运行）
  const startIdx = src.indexOf("safeHandle('gitea:start'");
  assert.ok(startIdx > 0, '找不到 gitea:start handler');
  const seg = src.slice(startIdx, startIdx + 2000);
  assert.ok(!/PostgreSQL 不可达/.test(seg),
    'gitea:start 仍有 PG 不可达硬预检，会导致内置版首启失败');
});

test('bootstrap: gitea.js 启动链路接入 prepareBackend + finishGiteaSetup', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'main', 'gitea.js'), 'utf8');
  assert.ok(src.includes('bootstrap.prepareBackend()'), 'gitea.start 未接入 prepareBackend');
  assert.ok(src.includes('bootstrap.finishGiteaSetup()'), '未接入 finishGiteaSetup（建管理员）');
});

test('bootstrap: preload 暴露三个 API', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'main', 'preload.js'), 'utf8');
  assert.ok(src.includes('bootstrapCredentials:'), 'preload 缺 bootstrapCredentials');
  assert.ok(src.includes('bootstrapPrepare:'), 'preload 缺 bootstrapPrepare');
  assert.ok(src.includes('bootstrapFinish:'), 'preload 缺 bootstrapFinish');
});

test('bootstrap: UI 有凭据卡且元素 id 齐全', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
  for (const id of ['bootstrapCard', 'bsUrl', 'bsAdminUser', 'bsAdminPwd', 'bsDb', 'bootstrapHint']) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺 #${id}`);
  }
  const js = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'renderer.js'), 'utf8');
  for (const fn of ['loadBootstrapCard', 'copyBootstrapPwd', 'hideBootstrapCard', 'regenBootstrapPwd']) {
    assert.ok(js.includes(fn), `renderer.js 缺 ${fn}`);
  }
});

test('bootstrap: prepareBackend 不需要 Gitea 已在运行（只做 PG 侧）', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'main', 'bootstrap.js'), 'utf8');
  const fnStart = src.indexOf('async function prepareBackend');
  const fnEnd = src.indexOf('async function finishGiteaSetup');
  const body = src.slice(fnStart, fnEnd);
  assert.ok(/initDataAndStart/.test(body), 'prepareBackend 应调 pgInstaller.initDataAndStart');
  assert.ok(!/ensureGiteaAdmin/.test(body),
    'prepareBackend 不应调 ensureGiteaAdmin（那时 Gitea 还没起）');
});

test('bootstrap: adminChangePassword 走 admin user change-password CLI', async () => {
  // 注入 bin + runner，不真 spawn gitea.exe
  const fakeBin = path.join(os.tmpdir(), 'fake-gitea.exe');
  fs.writeFileSync(fakeBin, 'x');
  let gotArgs = null;
  bootstrap._setGiteaBin(fakeBin);
  bootstrap._setAdminRunner((args, _dataDir, _iniPath) => {
    gotArgs = args;
    return { code: 0, out: '密码修改成功', err: '' };
  });
  try {
    const r = await bootstrap.adminChangePassword('zhangsan', 'K7xQm2Rb9');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(gotArgs, ['user', 'change-password', 'zhangsan', 'K7xQm2Rb9']);
  } finally {
    bootstrap._setGiteaBin(null);
    bootstrap._setAdminRunner(null);
  }
});

test('bootstrap: adminChangePassword CLI 失败时返回错误', async () => {
  const fakeBin = path.join(os.tmpdir(), 'fake-gitea.exe');
  fs.writeFileSync(fakeBin, 'x');
  bootstrap._setGiteaBin(fakeBin);
  bootstrap._setAdminRunner(() => ({ code: 1, out: '', err: '[F] user not found: nobody' }));
  try {
    const r = await bootstrap.adminChangePassword('nobody', 'K7xQm2Rb9');
    assert.equal(r.ok, false);
    assert.ok(r.error, '应带错误信息');
  } finally {
    bootstrap._setGiteaBin(null);
    bootstrap._setAdminRunner(null);
  }
});