// tests/mcp-tools.test.js — 内置 gitea-mcp 的 AI 侧契约
// 校验已构建产物里的关键行为，防止回归：
//   1) 推送镜像端点必须用 /push_mirrors（旧代码用不存在的 /mirrors 会 404）
//   2) 只读安全模式开关存在
//   3) MCP 资源已注册
//   4) 调用审计写 jsonl
//   5) 工具数量下限（AI 可用的能力面）
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const BUILD = path.join(__dirname, '..', 'mcp-server', 'build', 'index.js');
const BUILD_API = path.join(__dirname, '..', 'mcp-server', 'build', 'gitea.js');
const hasBuild = fs.existsSync(BUILD);
const src = hasBuild ? fs.readFileSync(BUILD, 'utf8') : '';
const apiSrc = fs.existsSync(BUILD_API) ? fs.readFileSync(BUILD_API, 'utf8') : '';

test('gitea-mcp 构建产物存在（未构建时跳过，CI 先跑 build:mcp）', (t) => {
  if (!hasBuild) { t.skip('mcp-server/build/index.js 不存在'); return; }
  assert.ok(src.length > 1000, '构建产物内容过短');
});

test('推送镜像端点用 /push_mirrors，且不再残留不存在的 /mirrors', (t) => {
  if (!hasBuild) { t.skip('未构建'); return; }
  assert.ok(/\/push_mirrors/.test(apiSrc), '缺少 push_mirrors 端点');
  // 旧 bug：推送镜像端点写成 mirrors 不存在（Gitea 返回 404）
  assert.ok(!/repos\/\$\{owner\}\/\$\{repo\}\/mirrors/.test(apiSrc), '仍残留错误的 mirrors 端点');
});

test('只读安全模式：WGS_MCP_READONLY + 破坏性工具拦截', (t) => {
  if (!hasBuild) { t.skip('未构建'); return; }
  assert.ok(src.includes('WGS_MCP_READONLY'), '缺少只读模式开关');
  assert.ok(src.includes('[READONLY]'), '缺少只读拒绝文案');
  assert.ok(src.includes('DESTRUCTIVE'), '缺少破坏性工具集合');
});

test('MCP 资源已注册（wgs://repos、wgs://status）', (t) => {
  if (!hasBuild) { t.skip('未构建'); return; }
  assert.ok(src.includes('wgs://repos'), '缺少 wgs://repos 资源');
  assert.ok(src.includes('wgs://status'), '缺少 wgs://status 资源');
});

test('调用审计：写 mcp-audit.jsonl', (t) => {
  if (!hasBuild) { t.skip('未构建'); return; }
  assert.ok(src.includes('mcp-audit.jsonl'), '缺少审计日志文件名');
  assert.ok(src.includes('redactArgs'), '缺少参数脱敏');
});

test('工具数量下限：至少 50 个（AI 能力面）', (t) => {
  if (!hasBuild) { t.skip('未构建'); return; }
  const n = (src.match(/server\.tool\(/g) || []).length;
  assert.ok(n >= 50, `工具数 ${n} < 50`);
});

