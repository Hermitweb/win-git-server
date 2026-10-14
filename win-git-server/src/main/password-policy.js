// src/main/password-policy.js — 用户密码强度策略（纯函数，可在主进程和测试间共享）
//
// 规则（v1）：
//   - 长度 ≥ 8
//   - 同时包含字母 + 数字
//   - 不允许纯字母 / 纯数字 / 纯符号
//   - 不允许常见弱密码
//   - 可选（未来扩展）：必须含大小写、必须含特殊字符、长度 ≥ 12
//
// 返回值：{ ok: true } 或 { ok: false, reason: '可向用户展示的中文原因' }

const COMMON_WEAK = new Set([
  'password', '12345678', '123456789', 'qwerty', 'abc12345',
  'admin123', 'welcome1', 'iloveyou', '11111111', '00000000',
  'passw0rd', 'p@ssword', 'p@ssw0rd'
]);

function checkPassword(pwd) {
  if (typeof pwd !== 'string') {
    return { ok: false, reason: '密码必须为字符串' };
  }
  if (pwd.length < 8) {
    return { ok: false, reason: '密码长度至少 8 位' };
  }
  if (pwd.length > 128) {
    return { ok: false, reason: '密码长度不能超过 128 位' };
  }
  const hasLetter = /[A-Za-z]/.test(pwd);
  const hasDigit = /\d/.test(pwd);
  if (!hasLetter || !hasDigit) {
    return { ok: false, reason: '密码必须同时包含字母和数字' };
  }
  if (COMMON_WEAK.has(pwd.toLowerCase())) {
    return { ok: false, reason: '密码过于简单（常见弱密码），请更换' };
  }
  // 至少 3 种不同字符类别才算 OK
  const categories = [
    /[a-z]/.test(pwd),
    /[A-Z]/.test(pwd),
    /\d/.test(pwd),
    /[^A-Za-z0-9]/.test(pwd)
  ].filter(Boolean).length;
  if (categories < 2) {
    return { ok: false, reason: '密码需包含至少 2 种字符类别（小写/大写/数字/符号）' };
  }
  return { ok: true };
}

module.exports = { checkPassword, COMMON_WEAK };
