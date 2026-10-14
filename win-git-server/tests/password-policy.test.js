// tests/password-policy.test.js — 验证密码策略
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkPassword } = require('../src/main/password-policy');

test('非字符串被拒', () => {
  assert.equal(checkPassword(null).ok, false);
  assert.equal(checkPassword(undefined).ok, false);
  assert.equal(checkPassword(123).ok, false);
});

test('长度 < 8 被拒', () => {
  assert.equal(checkPassword('Aa1').ok, false);
  assert.equal(checkPassword('').ok, false);
  assert.equal(checkPassword('aB1').ok, false);
});

test('长度 > 128 被拒', () => {
  const long = 'Aa1' + 'x'.repeat(200);
  assert.equal(checkPassword(long).ok, false);
});

test('纯字母被拒（无数字）', () => {
  assert.equal(checkPassword('abcdefghijkl').ok, false);
  assert.equal(checkPassword('AbCdEfGh').ok, false);
});

test('纯数字被拒（无字母）', () => {
  assert.equal(checkPassword('12345678').ok, false);
  assert.equal(checkPassword('00000000').ok, false);
});

test('只含字母+数字但字符类别 < 2 应被拒', () => {
  // 全小写字母+数字 = 2 类，OK
  // 但 'abc12345' 是 COMMON_WEAK 会被拒
  // 我们测 'abcd1234'（非弱、含小写+数字 = 2 类）应通过
  assert.equal(checkPassword('abcd1234').ok, true);
});

test('常见弱密码被拒', () => {
  for (const w of ['password', 'Password', 'PASSWORD', 'admin123', 'qwerty', 'p@ssw0rd']) {
    assert.equal(checkPassword(w).ok, false, `应拒绝: ${w}`);
  }
});

test('强密码通过', () => {
  const strong = [
    'MyP@ssw0rd',
    'Hello-World-2026',
    'WinGitServer-2026',
    'rMq7$kp9Wn',
    'Aa1!aaaa'
  ];
  for (const s of strong) {
    assert.equal(checkPassword(s).ok, true, `应通过: ${s}`);
  }
});

test('空字符串被拒', () => {
  const r = checkPassword('');
  assert.equal(r.ok, false);
  assert.ok(r.reason.length > 0, '应给出原因');
});

test('错误结果都带 reason 字段', () => {
  for (const bad of ['', 'a', 'aaaaaa', '11111111', 'password']) {
    const r = checkPassword(bad);
    assert.equal(r.ok, false);
    assert.equal(typeof r.reason, 'string');
    assert.ok(r.reason.length > 0);
  }
});
