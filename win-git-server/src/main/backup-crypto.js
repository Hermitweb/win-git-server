// src/main/backup-crypto.js — 备份文件加密（AES-256-GCM + scrypt 派生密钥）
//
// 备份里天然含凭据：app.ini 的数据库口令 / SECRET_KEY / INTERNAL_TOKEN、
// 以及数据库里的用户密码哈希。明文 tar.gz 一旦离开本机就等同泄露全部凭据。
// 本模块提供「口令加密的备份文件」，格式自描述：
//   MAGIC(9) | salt(16) | iv(12) | ciphertext | tag(16)
// 头部（MAGIC/salt/iv）明文，便于识别；正文 AES-256-GCM 认证加密，
// 口令错误或文件被篡改时解密失败（不会产出半截明文）。
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const { pipeline } = require('stream/promises');

const MAGIC = Buffer.from('WGSBKENC1', 'utf8');   // 9 字节
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;
const HEADER_LEN = MAGIC.length + SALT_LEN + IV_LEN;

/** scrypt 派生 32 字节密钥（N=16384 默认，兼顾安全与耗时） */
function deriveKey(passphrase, salt) {
  return crypto.scryptSync(String(passphrase), salt, KEY_LEN);
}

/** 文件是否为本模块加密的备份（只读 9 字节魔数，不读全文件） */
function isEncrypted(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(MAGIC.length);
    const n = fs.readSync(fd, buf, 0, MAGIC.length, 0);
    return n === MAGIC.length && buf.equals(MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* 忽略 */ } }
  }
}

/**
 * 加密 src → dest。
 * @param {string} src 明文文件
 * @param {string} dest 输出（.enc）
 * @param {string} passphrase 口令（不能为空）
 */
async function encryptFile(src, dest, passphrase) {
  if (!passphrase || !String(passphrase).trim()) throw new Error('未设置备份口令，无法加密');
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = deriveKey(passphrase, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  fs.writeFileSync(dest, Buffer.concat([MAGIC, salt, iv]));
  await pipeline(
    fs.createReadStream(src),
    cipher,
    fs.createWriteStream(dest, { flags: 'a' })
  );
  fs.appendFileSync(dest, cipher.getAuthTag());
  return dest;
}

/**
 * 解密 src → dest（口令错误 / 文件被篡改会抛错）。
 */
async function decryptFile(src, dest, passphrase) {
  const header = Buffer.alloc(HEADER_LEN);
  let fd;
  try {
    fd = fs.openSync(src, 'r');
    if (fs.readSync(fd, header, 0, HEADER_LEN, 0) !== HEADER_LEN) {
      throw new Error('加密备份文件不完整（头部缺失）');
    }
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* 忽略 */ } }
  }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('不是本应用加密的备份文件');
  }
  const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_LEN);
  const iv = header.subarray(MAGIC.length + SALT_LEN, HEADER_LEN);
  const stat = fs.statSync(src);
  const tagPos = stat.size - TAG_LEN;
  if (tagPos < HEADER_LEN) throw new Error('加密备份文件不完整（正文缺失）');
  const tag = Buffer.alloc(TAG_LEN);
  let fd2;
  try {
    fd2 = fs.openSync(src, 'r');
    fs.readSync(fd2, tag, 0, TAG_LEN, tagPos);
  } finally {
    if (fd2 !== undefined) { try { fs.closeSync(fd2); } catch { /* 忽略 */ } }
  }
  const key = deriveKey(passphrase, salt);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    await pipeline(
      fs.createReadStream(src, { start: HEADER_LEN, end: tagPos - 1 }),
      decipher,
      fs.createWriteStream(dest)
    );
  } catch (e) {
    try { fs.unlinkSync(dest); } catch { /* 忽略 */ }
    throw new Error('解密失败：口令错误或备份文件已损坏');
  }
  return dest;
}

module.exports = { isEncrypted, encryptFile, decryptFile, MAGIC };
