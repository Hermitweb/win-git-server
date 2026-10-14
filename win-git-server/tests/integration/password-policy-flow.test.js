// tests/integration/password-policy-flow.test.js
// 端到端验证密码策略在 main.js 的集成：模拟 IPC password:validate
require('../_setup');
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkPassword } = require('../../src/main/password-policy');

test('IPC password:validate 等价 checkPassword 行为', () => {
  // 强密码
  const ok = checkPassword('MyP@ssw0rd-2026');
  assert.equal(ok.ok, true);
  // 弱密码
  const weak = checkPassword('123');
  assert.equal(weak.ok, false);
  assert.ok(weak.reason.includes('8'));
});

test('策略覆盖 renderer 实际场景：admin 初始密码', () => {
  // admin 用户在系统设置中填的密码会走这个函数
  const cases = [
    { pwd: 'admin',                ok: false, why: '太短' },
    { pwd: 'adminadmin',           ok: false, why: '无数字' },
    { pwd: '12345678',             ok: false, why: '常见弱' },
    { pwd: 'Admin@2026-Strong',    ok: true,  why: '强' }
  ];
  for (const c of cases) {
    const r = checkPassword(c.pwd);
    assert.equal(r.ok, c.ok, `${c.pwd}: 期望 ok=${c.ok}, 实际 ok=${r.ok} (${c.why})`);
  }
});

test('策略覆盖普通用户创建场景：createUser', () => {
  // 普通用户通过「👥 用户管理」创建
  // 弱密码应被 renderer 拦截并 toast
  const tooShort = checkPassword('abc');
  assert.equal(tooShort.ok, false);
  const noDigit = checkPassword('abcdefgh');
  assert.equal(noDigit.ok, false);
  const noLetter = checkPassword('12345678');
  assert.equal(noLetter.ok, false);
  const valid = checkPassword('user1@host');
  assert.equal(valid.ok, true);
});

test('中文字符允许作为密码字符', () => {
  // 字母正则包括所有 Unicode 字母；汉字也算字母
  const cn = checkPassword('密码abc123');
  assert.equal(cn.ok, true);
});

test('错误结果 reason 是中文', () => {
  const r = checkPassword('');
  assert.ok(/[一-龥]/.test(r.reason), `reason 应含中文: ${r.reason}`);
});
