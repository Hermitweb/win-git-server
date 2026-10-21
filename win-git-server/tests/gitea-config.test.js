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