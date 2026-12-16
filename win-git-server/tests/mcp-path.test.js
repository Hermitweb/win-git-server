// tests/mcp-path.test.js — 打包后 MCP 入口路径必须命中真实布局
// 背景：1.4.1 起 extraResources 把 MCP 子项目整体复制为 mcp/<name>/build/index.js
// （自包含 ESM 包），但 mcpServersRoot 曾返回平铺的 mcp/<name>/index.js，
// 导致「AI 集成」页误报「未构建」，且写入客户端的配置指向不存在的文件。
'use strict';
require('./_setup');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const mockStore = require('./_mock-store');
mockStore.set('giteaPort', 3000);
mockStore.set('giteaApiToken', 'tok');
require.cache[require.resolve('../src/main/store')] = { exports: mockStore };

// 用真实临时目录模拟安装包布局（不依赖 fs 桩）
const RES = fs.mkdtempSync(path.join(os.tmpdir(), 'wgs-mcp-layout-'));
process.defaultApp = false;
process.resourcesPath = RES;

const mcp = require('../src/main/mcp');

const touch = (rel) => {
  const p = path.join(RES, 'mcp', rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '// stub');
  return p;
};
const rm = (rel) => {
  const p = path.join(RES, 'mcp', rel);
  try { fs.unlinkSync(p); } catch { /* 不存在 */ }
};

test.after(() => {
  try { fs.rmSync(RES, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

test('新布局：存在 build/index.js 时配置指向它（1.4.1+ 自包含包）', () => {
  touch('gitea-mcp/build/index.js');
  touch('toolbox-mcp/build/index.js');
  const cfg = mcp.buildConfig();
  assert.ok(/[\\/]mcp[\\/]gitea-mcp[\\/]build[\\/]index\.js$/.test(cfg.mcpServers.gitea.args[0]), cfg.mcpServers.gitea.args[0]);
  assert.ok(/[\\/]mcp[\\/]toolbox-mcp[\\/]build[\\/]index\.js$/.test(cfg.mcpServers.toolbox.args[0]), cfg.mcpServers.toolbox.args[0]);
  const st = mcp.status();
  assert.equal(st.giteaMcpExists, true, '状态页应显示就绪');
  assert.equal(st.toolboxMcpExists, true);
});

test('旧布局兼容：只有平铺 index.js 时回退到它（1.4.0 及更早）', () => {
  rm('gitea-mcp/build/index.js');
  rm('toolbox-mcp/build/index.js');
  touch('gitea-mcp/index.js');
  touch('toolbox-mcp/index.js');
  const cfg = mcp.buildConfig();
  assert.ok(/[\\/]mcp[\\/]gitea-mcp[\\/]index\.js$/.test(cfg.mcpServers.gitea.args[0]), cfg.mcpServers.gitea.args[0]);
  assert.equal(mcp.status().giteaMcpExists, true);
});

test('两者都不存在时如实报告未构建', () => {
  rm('gitea-mcp/index.js');
  rm('toolbox-mcp/index.js');
  const st = mcp.status();
  assert.equal(st.giteaMcpExists, false);
  assert.equal(st.toolboxMcpExists, false);
});

test('失效配置检测：能识别 JSON/TOML 转义后的旧路径，且不误报正确路径', () => {
  // 1.4.2 写入客户端的路径缺 build（文件里是双反斜杠转义）
  const bad = 'args = ["E:\\\\old\\\\resources\\\\mcp\\\\gitea-mcp\\\\index.js"]';
  const found = mcp._stalePathsIn(bad);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.ok(/gitea-mcp\\index\.js$/.test(found[0]), found[0]);

  // 正确路径（含 build）且文件真实存在 → 不应误报
  touch('gitea-mcp/build/index.js');
  const good = `args = ["${path.join(RES, 'mcp', 'gitea-mcp', 'build', 'index.js').replace(/\\/g, '\\\\')}"]`;
  assert.deepEqual(mcp._stalePathsIn(good), []);
});
