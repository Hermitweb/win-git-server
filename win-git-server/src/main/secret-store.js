// src/main/secret-store.js — 用 Electron safeStorage 包装敏感字段
// 行为：
//   - 当 WINGIT_ENCRYPT=1 时，对以下字段加密后存盘：
//       pgPassword / adminPassword / giteaApiToken
//   - 不启用时退化为明文（向后兼容）
//   - 用统一前缀 `enc:v1:` 标识已加密值，避免混淆
let safeStorage = null;
try {
  safeStorage = require('electron').safeStorage;
} catch {
  // 非 Electron 上下文（测试 / Node 脚本）下无 safeStorage，自动降级为明文
  safeStorage = null;
}

const SECRET_FIELDS = [
  'pgPassword', 'adminPassword', 'giteaApiToken', 'pgSuperPassword', 'githubToken',
  'githubOauthClientSecret', 'githubAppPrivateKey', 'githubAppClientSecret', 'githubWebhookSecret',
  'giteeToken', 'giteeOauthClientSecret', 'backupPassphrase'
];
const PREFIX = 'enc:v1:';

function isAvailable() {
  // safeStorage 在没有 OS keychain 的环境（headless Linux）会返回 false
  if (!safeStorage) return false;
  try { return safeStorage.isEncryptionAvailable(); }
  catch { return false; }
}

function shouldEncrypt() {
  return process.env.WINGIT_ENCRYPT === '1' && isAvailable();
}

function encryptIfNeeded(value) {
  if (value == null || value === '') return value;
  if (typeof value !== 'string') return value;
  if (value.startsWith(PREFIX)) return value;            // 已加密
  if (!shouldEncrypt()) return value;                    // 未启用
  return PREFIX + safeStorage.encryptString(value).toString('base64');
}

function decryptIfNeeded(value) {
  if (value == null || value === '') return value;
  if (typeof value !== 'string') return value;
  if (!value.startsWith(PREFIX)) return value;            // 明文
  if (!isAvailable()) {
    console.warn('[secret-store] 加密值但 safeStorage 不可用，按明文返回（可能解密失败）');
    return value;
  }
  const buf = Buffer.from(value.slice(PREFIX.length), 'base64');
  return safeStorage.decryptString(buf);
}

// 在 store 读写前后调一遍：对 store 整体做加/解密
function packOut(obj) {
  if (!shouldEncrypt()) return obj;
  const out = { ...obj };
  for (const k of SECRET_FIELDS) {
    if (k in out) out[k] = encryptIfNeeded(out[k]);
  }
  return out;
}

function unpackIn(obj) {
  if (!obj) return obj;
  const out = { ...obj };
  for (const k of SECRET_FIELDS) {
    if (!(k in out)) continue;
    // 单个字段解密失败（换机器后 keychain 不可用 / 值被截断）不能拖垮整个 store：
    // store.get 会在任何地方抛异常，配置读取整体失效比丢一个字段严重得多
    try {
      out[k] = decryptIfNeeded(out[k]);
    } catch (e) {
      console.warn(`[secret-store] 字段 ${k} 解密失败，按空值处理：`, e.message);
      out[k] = '';
    }
  }
  return out;
}

/**
 * 把明文敏感字段一次性迁到加密格式。
 * 用于：用户从「未启用 WINGIT_ENCRYPT」升到「启用 WINGIT_ENCRYPT=1」后第一次启动。
 *
 * 行为：扫描 SECRET_FIELDS，若值存在且未带 PREFIX，则加密后写回。
 * 返回：{ migrated: [...已迁移字段名], skipped: [...已是加密/空/无变化字段] }
 *
 * 调用方应传入一个能持久化的 store writer（如 { get, set } 接口）。
 */
function migrateToEncrypted(store) {
  if (!shouldEncrypt()) return { migrated: [], skipped: [...SECRET_FIELDS] };
  const migrated = [];
  const skipped = [];
  for (const k of SECRET_FIELDS) {
    const cur = store.get(k);
    if (cur == null || cur === '') { skipped.push(k); continue; }
    if (typeof cur === 'string' && cur.startsWith(PREFIX)) { skipped.push(k); continue; }
    store.set(k, encryptIfNeeded(cur));
    migrated.push(k);
  }
  return { migrated, skipped };
}

module.exports = { isAvailable, shouldEncrypt, encryptIfNeeded, decryptIfNeeded, packOut, unpackIn, migrateToEncrypted, SECRET_FIELDS, PREFIX };

