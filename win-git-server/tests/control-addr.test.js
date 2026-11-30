// tests/control-addr.test.js — 本机控制 API 地址回写（端口回退后 mcp 侧要拿到真实地址）
'use strict';
require('./_setup');
const test = require('node:test');
const assert = require('node:assert/strict');

const controlAddr = require('../src/main/control-addr');

test('control-addr：初始为空，set 后 get 一致，空串归一化为空', () => {
  controlAddr.set('http://127.0.0.1:3875');
  assert.equal(controlAddr.get(), 'http://127.0.0.1:3875');

  // 端口被占用回退后 main 会写入新地址
  controlAddr.set('http://127.0.0.1:3879');
  assert.equal(controlAddr.get(), 'http://127.0.0.1:3879');

  // 绑定失败必须写成空串：mcp 侧据此返回「未启用」，而不是拿着连不上的地址反复试
  controlAddr.set('');
  assert.equal(controlAddr.get(), '');
  controlAddr.set(null);
  assert.equal(controlAddr.get(), '');
});
