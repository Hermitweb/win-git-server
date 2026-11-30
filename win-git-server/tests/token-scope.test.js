// tests/token-scope.test.js — 生成 Gitea 访问 token 的 scope 清单门禁
//
// 背景：Gitea 1.22 的 AccessTokenScope.parse() 只认 all / public-only / read:* / write:*，
// 传旧名（repo / issues / orgs / admin:gitea）会让整次建 token 直接失败
// （invalid access token scope）。源码里那组清单必须与官方一致。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const RAW = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
// 只看可执行语句：注释里为说明历史教训会提到旧名
const SRC = RAW.split('\n')
  .filter(l => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
  .join('\n');

test('token scope 只用 Gitea 1.22 官方清单，默认 all', () => {
  assert.ok(/const ALLOWED_SCOPES = \[/.test(SRC), '应有 ALLOWED_SCOPES 白名单');
  assert.ok(/['"]all['"]/.test(SRC), '应包含 all（与 bootstrap 的 --scopes all 一致）');
  assert.ok(/read:repository/.test(SRC) && /write:repository/.test(SRC));
  assert.ok(/read:issue/.test(SRC) && /write:issue/.test(SRC));
  assert.ok(/read:organization/.test(SRC) && /write:organization/.test(SRC));

  for (const bad of ['admin:gitea', 'admin:repo', "'issues'", "'projects'", "'orgs'"]) {
    assert.ok(!SRC.includes(bad), `不该再出现无效 scope：${bad}`);
  }
  assert.ok(!/scopes_exist/.test(SRC), 'scopes_exist 不是 Gitea 的字段，应删除');
});
