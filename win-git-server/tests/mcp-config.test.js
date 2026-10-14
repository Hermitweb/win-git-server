// tests/mcp-config.test.js — 验证 mcp.buildConfig 的结构与关键约束
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const mockStore = require('./_mock-store');
mockStore.set('giteaPort', 3000);
mockStore.set('giteaApiToken', 'fake-token-abc123');
mockStore.set('tavilyKey', 'tavily-xyz');
// 模拟非开发模式（已打包）
process.defaultApp = false;
// 让 mcpServersRoot 走 process.resourcesPath
process.resourcesPath = '/fake/resources';

require.cache[require.resolve('../src/main/store')] = {
  exports: mockStore
};

const mcp = require('../src/main/mcp');

test('buildConfig 返回 mcpServers 容器', () => {
  const cfg = mcp.buildConfig();
  assert.ok(cfg.mcpServers, '应包含 mcpServers 键');
});

test('两个 server：gitea + toolbox', () => {
  const cfg = mcp.buildConfig();
  assert.ok(cfg.mcpServers.gitea, '应包含 gitea');
  assert.ok(cfg.mcpServers.toolbox, '应包含 toolbox');
});

test('每个 server 必含 command/args/env', () => {
  const cfg = mcp.buildConfig();
  for (const k of ['gitea', 'toolbox']) {
    const s = cfg.mcpServers[k];
    assert.ok(typeof s.command === 'string' && s.command.length > 0, `${k} 缺 command`);
    assert.ok(Array.isArray(s.args) && s.args.length === 1, `${k} args 应为 1 个`);
    assert.ok(typeof s.env === 'object' && s.env !== null, `${k} 缺 env`);
  }
});

test('🔒 ELECTRON_RUN_AS_NODE=1 必须在两个 server 的 env 里', () => {
  const cfg = mcp.buildConfig();
  for (const k of ['gitea', 'toolbox']) {
    assert.equal(cfg.mcpServers[k].env.ELECTRON_RUN_AS_NODE, '1', `${k} 缺 ELECTRON_RUN_AS_NODE=1`);
  }
});

test('gitea server 注入 GITEA_URL/TOKEN', () => {
  const cfg = mcp.buildConfig();
  assert.equal(cfg.mcpServers.gitea.env.GITEA_URL, 'http://127.0.0.1:3000');
  assert.equal(cfg.mcpServers.gitea.env.GITEA_TOKEN, 'fake-token-abc123');
});

test('toolbox server 注入 TAVILY_API_KEY', () => {
  const cfg = mcp.buildConfig();
  assert.equal(cfg.mcpServers.toolbox.env.TAVILY_API_KEY, 'tavily-xyz');
});

test('打包模式下 MCP 路径指向 resources/mcp/...', () => {
  const cfg = mcp.buildConfig();
  assert.ok(cfg.mcpServers.gitea.args[0].includes('mcp') && cfg.mcpServers.gitea.args[0].endsWith('index.js'),
    `gitea args[0] 应指向 index.js, 实际: ${cfg.mcpServers.gitea.args[0]}`);
  assert.ok(cfg.mcpServers.toolbox.args[0].endsWith('index.js'));
});

test('installTo 拒绝未知 client', () => {
  assert.throws(() => mcp.installTo('unknown-client'), /unknown client/);
});
