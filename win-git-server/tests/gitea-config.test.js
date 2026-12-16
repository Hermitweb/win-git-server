// tests/gitea-config.test.js
// 单元测试：Gitea 配置项 schema + INI parser + write + whitelist + 重启合并
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs-extra');
const path = require('path');
const os = require('os');

// 测试用 stub 注入：gitea-config.js 顶层 require fs-extra，
// 但测试要求覆盖 fs 以避免污染真实目录，所以用 fs-extra 自身的 sync API
// 直接测试（不替换模块依赖）。
const giteaConfig = require('../src/main/gitea-config');

// ============================================================
// Schema 测试
// ============================================================

test('SCHEMA 至少包含 11 节', () => {
  assert.ok(Object.keys(giteaConfig.SCHEMA).length >= 11, `节数不足：${Object.keys(giteaConfig.SCHEMA).length}`);
});

test('SCHEMA 每个 key 有 type + label + default', () => {
  for (const [section, keys] of Object.entries(giteaConfig.SCHEMA)) {
    for (const [key, meta] of Object.entries(keys)) {
      assert.ok(meta.type, `${section}.${key} 缺 type`);
      assert.ok(meta.label, `${section}.${key} 缺 label`);
      assert.ok('default' in meta, `${section}.${key} 缺 default`);
    }
  }
});

test('getAllKeys 汇总 11 节 46+ key', () => {
  const all = giteaConfig.getAllKeys();
  const total = Object.values(all).reduce((a, b) => a + b.length, 0);
  assert.ok(total >= 46, `总 key 数不足：${total}`);
  assert.ok(all.server.includes('HTTP_PORT'));
  assert.ok(all.mailer.includes('PASSWD'));
});

test('buildDefaults 给出全部默认值', () => {
  const d = giteaConfig.buildDefaults();
  assert.strictEqual(d.server.HTTP_PORT, 3000);
  assert.strictEqual(d.service.DISABLE_REGISTRATION, true);
  assert.strictEqual(d.log.LEVEL, 'Info');
});

// ============================================================
// 类型转换测试
// ============================================================

test('coerceValue bool 真值', () => {
  assert.strictEqual(giteaConfig.coerceValue('true', 'bool'), true);
  assert.strictEqual(giteaConfig.coerceValue('false', 'bool'), false);
  assert.strictEqual(giteaConfig.coerceValue(1, 'bool'), true);
  assert.strictEqual(giteaConfig.coerceValue(0, 'bool'), false);
  assert.strictEqual(giteaConfig.coerceValue('yes', 'bool'), true);
  assert.strictEqual(giteaConfig.coerceValue('no', 'bool'), false);
});

test('coerceValue int 解析', () => {
  assert.strictEqual(giteaConfig.coerceValue('3000', 'int'), 3000);
  assert.strictEqual(giteaConfig.coerceValue(22, 'int'), 22);
});

test('coerceValue string 原样', () => {
  assert.strictEqual(giteaConfig.coerceValue('localhost', 'string'), 'localhost');
});

test('formatValue bool 序列化', () => {
  assert.strictEqual(giteaConfig.formatValue(true, 'bool'), 'true');
  assert.strictEqual(giteaConfig.formatValue(false, 'bool'), 'false');
  assert.strictEqual(giteaConfig.formatValue(0, 'bool'), 'false'); // 0 → false
});

test('formatValue int 序列化', () => {
  assert.strictEqual(giteaConfig.formatValue(3000, 'int'), '3000');
  assert.strictEqual(giteaConfig.formatValue(0, 'int'), '0');
  assert.strictEqual(giteaConfig.formatValue('', 'int'), '');
});

// ============================================================
// 校验测试
// ============================================================

test('validateValue int 范围', () => {
  assert.strictEqual(giteaConfig.validateValue(3000, 'int', { min: 1024, max: 65535 }), null);
  assert.match(giteaConfig.validateValue(80, 'int', { min: 1024, max: 65535 }), /不能小于/);
  assert.match(giteaConfig.validateValue(99999, 'int', { min: 1024, max: 65535 }), /不能大于/);
});

test('validateValue select 必须在 options', () => {
  const meta = giteaConfig.SCHEMA.log.LEVEL;
  assert.strictEqual(giteaConfig.validateValue('Debug', 'select', meta), null);
  assert.match(giteaConfig.validateValue('NotALevel', 'select', meta), /必须是/);
});

// ============================================================
// INI parse / apply 测试
// ============================================================

test('parseIni 解析简单 ini', () => {
  const content = `APP_NAME = WinGitServer

[server]
DOMAIN = localhost
HTTP_PORT = 3000

[mailer]
ENABLED = false
`;
  const r = giteaConfig.parseIni(content);
  assert.strictEqual(r.APP_NAME, 'WinGitServer');
  assert.strictEqual(r.server.DOMAIN, 'localhost');
  assert.strictEqual(r.server.HTTP_PORT, '3000');
  assert.strictEqual(r.mailer.ENABLED, 'false');
});

test('parseIni 容忍空行和注释', () => {
  const content = `; 注释行
APP_NAME = X

[server]
; 段内注释
DOMAIN = a
`;
  const r = giteaConfig.parseIni(content);
  assert.strictEqual(r.APP_NAME, 'X');
  assert.strictEqual(r.server.DOMAIN, 'a');
});

test('applyIni 修改已知 key，保留未知 key', () => {
  const existing = `APP_NAME = Old

[server]
DOMAIN = localhost
HTTP_PORT = 3000
CUSTOM_KEY = preserve_me
`;
  const updates = { server: { HTTP_PORT: 9000 } };
  const out = giteaConfig.applyIni(existing, updates);
  assert.ok(out.includes('HTTP_PORT = 9000'), '应更新 HTTP_PORT');
  assert.ok(out.includes('CUSTOM_KEY = preserve_me'), '应保留未知 key');
  assert.ok(out.includes('DOMAIN = localhost'), '应保留未在 updates 的 key');
});

test('applyIni 在已有 section 末尾追加新 key', () => {
  const existing = `[server]
DOMAIN = existing
`;
  const updates = { server: { HTTP_PORT: 5000 } };
  const out = giteaConfig.applyIni(existing, updates);
  assert.ok(out.includes('DOMAIN = existing'));
  assert.ok(out.includes('HTTP_PORT = 5000'));
});

test('applyIni 创建全新 section', () => {
  const existing = `[server]
DOMAIN = x
`;
  const updates = { mailer: { ENABLED: 'true', SMTP_ADDR: 'smtp.example.com' } };
  const out = giteaConfig.applyIni(existing, updates);
  assert.ok(out.includes('[mailer]'));
  assert.ok(out.includes('ENABLED = true'));
  assert.ok(out.includes('SMTP_ADDR = smtp.example.com'));
  // 原 [server] 应在 [mailer] 之前
  const serverIdx = out.indexOf('[server]');
  const mailerIdx = out.indexOf('[mailer]');
  assert.ok(serverIdx < mailerIdx);
});

// ============================================================
// 白名单 + 校验 + writeConfig 测试（用临时目录）
// ============================================================

test('writeConfig 创建 ini（首次无备份）', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wgs-cfg-'));
  const iniPath = path.join(tmpDir, 'app.ini');
  const r = giteaConfig.writeConfig(iniPath, {
    server: { HTTP_PORT: 4000, DOMAIN: 'test.local' },
    service: { DISABLE_REGISTRATION: false }
  });
  assert.ok(r.applied >= 3, `applied 应 ≥ 3: ${r.applied}`);
  const written = await fs.readFile(iniPath, 'utf8');
  assert.ok(written.includes('HTTP_PORT = 4000'));
  assert.ok(written.includes('DOMAIN = test.local'));
  assert.ok(written.includes('DISABLE_REGISTRATION = false'));
  // 首次写入不应创建备份（原文件不存在）
  assert.strictEqual(await fs.pathExists(iniPath + '.bak'), false);
  await fs.remove(tmpDir);
});

test('writeConfig 二次写入创建备份', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wgs-cfg-'));
  const iniPath = path.join(tmpDir, 'app.ini');
  await fs.writeFile(iniPath, '[server]\nDOMAIN = old.local\n', 'utf8');
  giteaConfig.writeConfig(iniPath, { server: { HTTP_PORT: 5555 } });
  // 第二次写后应有备份
  assert.ok(await fs.pathExists(iniPath + '.bak'));
  const bak = await fs.readFile(iniPath + '.bak', 'utf8');
  assert.ok(bak.includes('DOMAIN = old.local'));
  await fs.remove(tmpDir);
});

test('writeConfig 拒绝越界值（端口 < 1024）', () => {
  const iniPath = path.join(os.tmpdir(), 'no-such-dir-' + Date.now(), 'app.ini');
  assert.throws(
    () => giteaConfig.writeConfig(iniPath, { server: { HTTP_PORT: 80 } }),
    /配置校验失败/
  );
});

test('writeConfig 拒绝未知 key（白名单过滤）', () => {
  const iniPath = path.join(os.tmpdir(), 'no-such-dir-' + Date.now(), 'app.ini');
  // UNKNOWN_KEY 不是 schema 中的 → 应被过滤掉（不抛错，但 applied=0）
  const r = giteaConfig.writeConfig(iniPath, { server: { UNKNOWN_KEY: 'whatever' } });
  assert.strictEqual(r.applied, 0);
});

test('filterToWhitelist 只保留 schema 中的 key', () => {
  const r = giteaConfig.filterToWhitelist({
    server: { HTTP_PORT: 5000, EVIL_KEY: 'rm -rf /' },
    evil_section: { x: 1 }
  });
  assert.ok('server' in r);
  assert.strictEqual(r.server.HTTP_PORT, 5000);
  assert.ok(!('EVIL_KEY' in r.server));
  assert.ok(!('evil_section' in r));
});

test('writeConfig 第二次写时只更新白名单内 key', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wgs-cfg-'));
  const iniPath = path.join(tmpDir, 'app.ini');
  // 第一次：手写一个 ini，包含自定义 key
  await fs.writeFile(iniPath,
    `[server]
DOMAIN = x.local
CUSTOM = keep_me
`, 'utf8');
  // 第二次：通过 writeConfig 更新
  giteaConfig.writeConfig(iniPath, { server: { HTTP_PORT: 5555 } });
  const out = await fs.readFile(iniPath, 'utf8');
  assert.ok(out.includes('CUSTOM = keep_me'), '应保留 CUSTOM');
  assert.ok(out.includes('HTTP_PORT = 5555'));
  assert.ok(out.includes('DOMAIN = x.local'));
  await fs.remove(tmpDir);
});

test('readConfig 从 ini 读出 schema 内的所有 key 值', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wgs-cfg-'));
  const iniPath = path.join(tmpDir, 'app.ini');
  await fs.writeFile(iniPath,
    `[server]
HTTP_PORT = 8080
DOMAIN = cfg.local

[mailer]
ENABLED = true
SMTP_ADDR = smtp.x.com
`, 'utf8');
  const r = giteaConfig.readConfig(iniPath);
  assert.strictEqual(r.server.HTTP_PORT, 8080);
  assert.strictEqual(r.server.DOMAIN, 'cfg.local');
  assert.strictEqual(r.mailer.ENABLED, true);
  // 未在文件中的 key 应回退到 default
  assert.strictEqual(r.server.DISABLE_SSH, false);
  await fs.remove(tmpDir);
});

test('readConfig 文件不存在时返回 buildDefaults', () => {
  const r = giteaConfig.readConfig('/no/such/file.ini');
  assert.deepStrictEqual(r.server, r.server);
  assert.strictEqual(r.server.HTTP_PORT, 3000);
});

// ============================================================
// v1.2.8：fill-only 合并（applyIniFill）+ 顶层键（app 节）支持
// ============================================================

test('applyIniFill 只补缺失键，不覆盖已有值', () => {
  const existing = `[service]
DISABLE_REGISTRATION = false

[log]
LEVEL = Debug
`;
  const merged = giteaConfig.applyIniFill(existing, {
    service: { DISABLE_REGISTRATION: true, ENABLE_CACHE_AVATAR: true },
    log: { LEVEL: 'Info', MODE: 'file' },
    repository: { DEFAULT_BRANCH: 'main' }
  });
  assert.match(merged, /^DISABLE_REGISTRATION = false$/m, '已有值不能被 fill 覆盖');
  assert.match(merged, /^LEVEL = Debug$/m);
  assert.match(merged, /^ENABLE_CACHE_AVATAR = true$/m, '缺失键应被补上');
  assert.match(merged, /^MODE = file$/m);
  assert.match(merged, /^DEFAULT_BRANCH = main$/m);
  assert.match(merged, /\[repository\]/, '缺失 section 应被追加');
});

test('applyIni 顶层键（app 节）替换 + 缺失插入到首个 [section] 之前', () => {
  const existing = `APP_NAME = Old
RUN_MODE = prod

[server]
HTTP_PORT = 3000
`;
  const merged = giteaConfig.applyIni(existing, { app: { APP_NAME: 'New' } });
  assert.match(merged, /^APP_NAME = New$/m, '已有顶层键应被替换');
  assert.match(merged, /^RUN_MODE = prod$/m, '未列出的顶层键保留');
  const merged2 = giteaConfig.applyIni('[server]\nHTTP_PORT = 3000\n', { app: { APP_NAME: 'X' } });
  const firstSec = merged2.search(/^\[/m);
  const idx = merged2.indexOf('APP_NAME = X');
  assert.ok(idx !== -1 && idx < firstSec, '新增顶层键必须插在第一个 [section] 之前');
});

test('readConfig 把顶层键读进 app 节', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wgs-app-'));
  const iniPath = path.join(tmpDir, 'app.ini');
  fs.writeFileSync(iniPath, 'APP_NAME = SiteName\n\n[server]\nHTTP_PORT = 3000\n', 'utf8');
  const r = giteaConfig.readConfig(iniPath);
  assert.strictEqual(r.app.APP_NAME, 'SiteName');
  // 顶层无 APP_NAME → schema default
  fs.writeFileSync(iniPath, '[server]\nHTTP_PORT = 3000\n', 'utf8');
  assert.strictEqual(giteaConfig.readConfig(iniPath).app.APP_NAME, 'WinGitServer');
  fs.removeSync(tmpDir);
});

test('writeConfig 写入 app 节 → 落到 ini 顶层，readConfig 能读回', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wgs-app2-'));
  const iniPath = path.join(tmpDir, 'app.ini');
  giteaConfig.writeConfig(iniPath, { app: { APP_NAME: 'RoundTrip' } });
  const txt = fs.readFileSync(iniPath, 'utf8');
  assert.match(txt, /^APP_NAME = RoundTrip$/m);
  assert.strictEqual(giteaConfig.readConfig(iniPath).app.APP_NAME, 'RoundTrip');
  fs.removeSync(tmpDir);
});

test('store 驱动键双向联动：可编辑且在 STORE_KEY_SYNC 反向同步映射里', () => {
  // v1.2.8 二轮起这些键不再 readOnly：配置页编辑会反向同步进 store
  for (const k of ['DOMAIN', 'HTTP_PORT', 'SSH_DOMAIN', 'SSH_PORT', 'SSH_LISTEN_PORT', 'START_SSH_SERVER']) {
    assert.ok(!giteaConfig.SCHEMA.server[k].readOnly, `server.${k} 应可编辑`);
    assert.ok(giteaConfig.STORE_KEY_SYNC[`server.${k}`], `server.${k} 应在 STORE_KEY_SYNC 映射里`);
  }
  assert.equal(giteaConfig.STORE_KEY_SYNC['app.APP_NAME'], 'appName');
  assert.equal(giteaConfig.STORE_KEY_SYNC['server.DOMAIN'], 'domain');
  assert.equal(giteaConfig.STORE_KEY_SYNC['server.SSH_DOMAIN'], 'domain');
  assert.equal(giteaConfig.STORE_KEY_SYNC['lfs.PATH'], 'lfsPath');
  assert.equal(giteaConfig.STORE_KEY_SYNC['repository.ROOT'], 'repoRoot');
  // security 两项可编辑（配置页受保护交互）
  assert.ok(!giteaConfig.SCHEMA.security.INSTALL_LOCK.readOnly, 'INSTALL_LOCK 应可编辑');
  assert.ok(!giteaConfig.SCHEMA.security.SECRET_KEY.readOnly, 'SECRET_KEY 应可编辑');
  // LFS 开关必须归 [server]：Gitea 只从 [server] 读 LFS_START_SERVER，
  // 写进 [lfs] 会被忽略、LFS 端点一直 404（1.4.6 修复）
  assert.ok(giteaConfig.SCHEMA.server.LFS_START_SERVER, '[server].LFS_START_SERVER 必须存在');
  assert.ok(!giteaConfig.SCHEMA.lfs.START_SERVER, '[lfs] 下不应再有 START_SERVER（Gitea 不读）');
});

test('extractStoreSync：抽出 store 补丁 + SSH 端口一致性 / 端口范围校验', () => {
  const ok = giteaConfig.extractStoreSync({
    app: { APP_NAME: 'Site' },
    server: { DOMAIN: '10.0.0.1', SSH_DOMAIN: '10.0.0.1', HTTP_PORT: 3100, SSH_PORT: 2323, SSH_LISTEN_PORT: 2323, START_SSH_SERVER: false },
    lfs: { PATH: 'Z:/lfs' },
    repository: { ROOT: 'Z:/repos' },
    service: { DISABLE_REGISTRATION: false }
  });
  assert.deepStrictEqual(ok.patch, {
    appName: 'Site', domain: '10.0.0.1', giteaPort: 3100,
    sshPort: 2323, startSshServer: false, lfsPath: 'Z:/lfs', repoRoot: 'Z:/repos'
  });
  assert.equal(ok.errors.length, 0);

  const mismatch = giteaConfig.extractStoreSync({ server: { SSH_PORT: 2222, SSH_LISTEN_PORT: 2323 } });
  assert.equal(mismatch.errors.length, 1, 'SSH 两端口不一致应报错');

  const badPort = giteaConfig.extractStoreSync({ server: { HTTP_PORT: 0 } });
  assert.equal(badPort.errors.length, 1, '端口 0 应报错');
  assert.equal(Object.keys(badPort.patch).length, 0, '非法端口不应进 patch');
});
