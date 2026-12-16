// tests/backup-crypto.test.js — 备份加密（AES-256-GCM）往返与防篡改
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const bk = require('../src/main/backup-crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wgs-bkcrypt-'));
const plain = path.join(tmp, 'a.tar.gz');
const enc = path.join(tmp, 'a.tar.gz.enc');
const dec = path.join(tmp, 'a.out');
const body = Buffer.concat([Buffer.from('hello-backup-'), crypto.randomBytes(64 * 1024)]);
fs.writeFileSync(plain, body);

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ } });

test('加密 → 解密往返一致，且能识别加密文件', async () => {
  await bk.encryptFile(plain, enc, 'correct horse battery');
  assert.equal(bk.isEncrypted(enc), true);
  assert.equal(bk.isEncrypted(plain), false);
  // 明文不应出现在密文中
  const cipher = fs.readFileSync(enc);
  assert.equal(cipher.includes(Buffer.from('hello-backup-')), false, '密文里不应出现明文片段');
  await bk.decryptFile(enc, dec, 'correct horse battery');
  assert.deepEqual(fs.readFileSync(dec), body);
});

test('口令错误必须解密失败，且不留下半截输出', async () => {
  await assert.rejects(() => bk.decryptFile(enc, dec, 'wrong-pass'), /解密失败/);
  assert.equal(fs.existsSync(dec), false, '失败时应删除半截明文');
});

test('篡改密文必须被 GCM 认证拒绝', async () => {
  const tampered = path.join(tmp, 'tampered.enc');
  const buf = fs.readFileSync(enc);
  buf[buf.length - 20] ^= 0xff;   // 翻一位
  fs.writeFileSync(tampered, buf);
  await assert.rejects(() => bk.decryptFile(tampered, dec, 'correct horse battery'), /解密失败/);
});

test('空口令拒绝加密', async () => {
  await assert.rejects(() => bk.encryptFile(plain, enc, '   '), /口令/);
});
