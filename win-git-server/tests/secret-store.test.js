// tests/secret-store.test.js — 验证加/解密、pack/unpack、shouldEncrypt 行为
require('./_setup');  // 注入 node-cron / electron-store stub
const test = require('node:test');
const assert = require('node:assert/strict');

const secret = require('../src/main/secret-store');

test('未启用 WINGIT_ENCRYPT 时明文穿透', () => {
  delete process.env.WINGIT_ENCRYPT;
  // 即使 electron safeStorage 可用，未开启就保持明文
  const v = 'my-secret-password';
  assert.equal(secret.encryptIfNeeded(v), v, '未启用时直接返回原文');
  assert.equal(secret.decryptIfNeeded(v), v);
});

test('明文不会反复加前缀', () => {
  delete process.env.WINGIT_ENCRYPT;
  const v = 'plain';
  const once = secret.encryptIfNeeded(v);
  const twice = secret.encryptIfNeeded(once);
  assert.equal(once, v);
  assert.equal(twice, v, '不应重复加密');
});

test('空值/null/undefined 透明穿透', () => {
  assert.equal(secret.encryptIfNeeded(''), '');
  assert.equal(secret.encryptIfNeeded(null), null);
  assert.equal(secret.encryptIfNeeded(undefined), undefined);
});

test('非字符串原样返回', () => {
  assert.equal(secret.encryptIfNeeded(42), 42);
  assert.deepEqual(secret.encryptIfNeeded({ a: 1 }), { a: 1 });
});

test('PREFIX 前缀的字符串在 decryptIfNeeded 时保持原样（无 safeStorage）', () => {
  // 没启加密 + 没 safeStorage 时，加密值原样返回（不爆）
  delete process.env.WINGIT_ENCRYPT;
  const enc = 'enc:v1:xxxxx';
  assert.equal(secret.decryptIfNeeded(enc), enc);
});

test('packOut：未启用时整体穿透', () => {
  delete process.env.WINGIT_ENCRYPT;
  const obj = { pgPassword: 'pg-pwd', adminPassword: 'admin-pwd', giteaApiToken: 'tok', other: 'x' };
  const out = secret.packOut(obj);
  assert.deepEqual(out, obj);
});

test('packOut：只处理 SECRET_FIELDS 内字段', () => {
  delete process.env.WINGIT_ENCRYPT;
  const obj = { pgPassword: 'pg-pwd', githubToken: 'gh-tok' };
  const out = secret.packOut(obj);
  // 未启用加密时应原样
  assert.equal(out.pgPassword, 'pg-pwd');
  assert.equal(out.githubToken, 'gh-tok');
});

test('unpackIn：未启用加密时整体穿透', () => {
  delete process.env.WINGIT_ENCRYPT;
  const obj = { pgPassword: 'pg-pwd', giteaApiToken: 'tok' };
  const out = secret.unpackIn(obj);
  assert.deepEqual(out, obj);
});

test('SECRET_FIELDS 覆盖全部敏感字段（含 pgSuperPassword / githubToken / GitHub 三态凭据）', () => {
  // pgSuperPassword = 便携版 PG 的 postgres 超级用户口令，
  // bootstrap 首启随机生成后持久化，必须加密落盘，不能明文
  // githubToken = GitHub PAT，等价于账号凭据，同样不能明文
  // githubOauthClientSecret / githubAppPrivateKey / githubAppClientSecret / githubWebhookSecret =
  // OAuth Secret / GitHub App 私钥与 Secret / Webhook 签名密钥，同为账号级凭据
  // giteeToken = Gitee PAT/OAuth access_token；giteeOauthClientSecret = Gitee OAuth Secret，
  // 同为账号级凭据，与 githubToken / githubOauthClientSecret 对等，不能明文
  assert.deepEqual(secret.SECRET_FIELDS.sort(),
    ['adminPassword', 'backupPassphrase', 'giteaApiToken', 'giteeOauthClientSecret', 'giteeToken',
     'githubAppClientSecret', 'githubAppPrivateKey', 'githubOauthClientSecret',
     'githubToken', 'githubWebhookSecret', 'pgPassword', 'pgSuperPassword']);
});

test('isAvailable 在测试环境（无 electron）返回 false', () => {
  // _setup 没注入 electron；secret-store.js 自己 try/catch 后 safeStorage=null
  assert.equal(secret.isAvailable(), false);
});

test('shouldEncrypt 默认（WINGIT_ENCRYPT 未设）返回 false', () => {
  delete process.env.WINGIT_ENCRYPT;
  assert.equal(secret.shouldEncrypt(), false);
});

test('shouldEncrypt 即使 WINGIT_ENCRYPT=1，无 safeStorage 时也 false', () => {
  process.env.WINGIT_ENCRYPT = '1';
  assert.equal(secret.shouldEncrypt(), false);  // isAvailable()=false
  delete process.env.WINGIT_ENCRYPT;
});

test('migrateToEncrypted 未启用时全部跳过', () => {
  delete process.env.WINGIT_ENCRYPT;
  const fakeStore = { get: () => 'plain', set: () => {} };
  const r = secret.migrateToEncrypted(fakeStore);
  assert.equal(r.migrated.length, 0);
  assert.equal(r.skipped.length, secret.SECRET_FIELDS.length);
});

test('PREFIX 标识已暴露', () => {
  assert.equal(secret.PREFIX, 'enc:v1:');
});

// ===== migrateToEncrypted 在 mock safeStorage 可用时的行为 =====
test('migrateToEncrypted 启用后，明文被覆盖为加密（mock safeStorage）', () => {
  // 重新 stub 一个 fake safeStorage 让 shouldEncrypt 返回 true
  const Module = require('module');
  const electronStub = { safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from('enc:' + s, 'utf8'),
    decryptString: (b) => Buffer.from(b.toString('utf8').slice(4), 'utf8')
  }};
  const orig = Module._resolveFilename;
  Module._resolveFilename = function(req, ...rest) {
    if (req === 'electron') return 'electron';
    return orig.call(this, req, ...rest);
  };
  // 重新加载 secret-store 用新 stub
  delete require.cache[require.resolve('../src/main/secret-store')];
  require.cache['electron'] = {
    id: 'electron', filename: 'electron', loaded: true, exports: electronStub
  };
  const secret2 = require('../src/main/secret-store');

  process.env.WINGIT_ENCRYPT = '1';
  assert.equal(secret2.shouldEncrypt(), true);

  const calls = [];
  const fakeStore = {
    get: (k) => ({ pgPassword: 'pg-plain', adminPassword: 'admin-plain', giteaApiToken: 'tok-plain' })[k] || '',
    set: (k, v) => calls.push([k, v])
  };
  const r = secret2.migrateToEncrypted(fakeStore);
  assert.equal(r.migrated.length, 3, '3 个字段应被迁移');
  assert.ok(r.migrated.includes('pgPassword'));
  assert.ok(r.migrated.includes('adminPassword'));
  assert.ok(r.migrated.includes('giteaApiToken'));
  // 写回的值应带 PREFIX
  for (const [k, v] of calls) {
    assert.ok(v.startsWith('enc:v1:'), `${k} 写回值应带 PREFIX，实际: ${v}`);
  }
  // 还原
  delete process.env.WINGIT_ENCRYPT;
  Module._resolveFilename = orig;
  delete require.cache['electron'];
  delete require.cache[require.resolve('../src/main/secret-store')];
});

test('migrateToEncrypted 已加密的字段跳过', () => {
  // 同样 mock safeStorage 可用
  const Module = require('module');
  const electronStub = { safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from('enc:' + s, 'utf8'),
    decryptString: (b) => Buffer.from(b.toString('utf8').slice(4), 'utf8')
  }};
  const orig = Module._resolveFilename;
  Module._resolveFilename = function(req, ...rest) {
    if (req === 'electron') return 'electron';
    return orig.call(this, req, ...rest);
  };
  delete require.cache[require.resolve('../src/main/secret-store')];
  require.cache['electron'] = {
    id: 'electron', filename: 'electron', loaded: true, exports: electronStub
  };
  const secret2 = require('../src/main/secret-store');
  process.env.WINGIT_ENCRYPT = '1';

  const calls = [];
  const fakeStore = {
    get: (k) => ({ pgPassword: 'enc:v1:already-encrypted', adminPassword: '', giteaApiToken: 'tok' })[k],
    set: (k, v) => calls.push([k, v])
  };
  const r = secret2.migrateToEncrypted(fakeStore);
  // pgPassword 已加密 → 跳过；adminPassword 空 → 跳过；giteaApiToken 明文 → 迁移
  assert.equal(r.migrated.length, 1);
  assert.equal(r.migrated[0], 'giteaApiToken');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'giteaApiToken');

  delete process.env.WINGIT_ENCRYPT;
  Module._resolveFilename = orig;
  delete require.cache['electron'];
  delete require.cache[require.resolve('../src/main/secret-store')];
});

test('unpackIn：单个字段解密失败不拖垮整个 store，只把该字段置空', () => {
  // 换机器 / keychain 不可用 / 值被截断时，decryptString 会抛异常。
  // 以前 unpackIn 没有 try/catch，一个坏字段就让 store.get 整体抛错。
  require.cache['electron'] = {
    id: 'electron', filename: 'electron', loaded: true,
    exports: { safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from('enc:v1:' + s, 'utf8'),
      decryptString: () => { throw new Error('decrypt failed'); }
    } }
  };
  delete require.cache[require.resolve('../src/main/secret-store')];
  const secret2 = require('../src/main/secret-store');
  try {
    const out = secret2.unpackIn({ pgPassword: 'enc:v1:broken', giteaApiToken: 'plain-token', other: 'x' });
    assert.equal(out.pgPassword, '', '坏字段应按空值处理');
    assert.equal(out.giteaApiToken, 'plain-token', '其余字段必须不受影响');
    assert.equal(out.other, 'x');
  } finally {
    delete require.cache[require.resolve('../src/main/secret-store')];
    require.cache['electron'] = { id: 'electron', filename: 'electron', loaded: true, exports: {} };
  }
});

