// tests/integration/mcp-install.test.js
// 端到端验证 mcp.installTo：把配置合并写入真实临时目录，验证文件被正确创建
require('../_setup');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');

// 用临时目录替代 APPDATA，避免污染真实 Claude/Cursor 配置
const fakeAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'wingit-mcp-'));
process.env.APPDATA = fakeAppData;
process.env.USERPROFILE = fakeAppData;

// 用 mock store 注入 gitea 端口/token
const mockStore = require('../_mock-store');
mockStore.set('giteaPort', 3456);
mockStore.set('giteaApiToken', 'e2e-test-token');
mockStore.set('tavilyKey', 'e2e-tavily');
require.cache[require.resolve('../../src/main/store')] = { exports: mockStore };

// 模拟打包后环境，让 mcpServersRoot 走 resourcesPath
process.defaultApp = false;
process.resourcesPath = path.join(fakeAppData, 'fake-resources');
fs.ensureDirSync(path.join(process.resourcesPath, 'mcp', 'gitea-mcp'));
fs.writeFileSync(path.join(process.resourcesPath, 'mcp', 'gitea-mcp', 'index.js'), '// fake');
fs.ensureDirSync(path.join(process.resourcesPath, 'mcp', 'toolbox-mcp'));
fs.writeFileSync(path.join(process.resourcesPath, 'mcp', 'toolbox-mcp', 'index.js'), '// fake');

const mcp = require('../../src/main/mcp');

test('installTo("claude") 写入 Claude 配置文件', () => {
  const r = mcp.installTo('claude');
  assert.ok(r.path.endsWith('claude_desktop_config.json'));
  assert.ok(fs.existsSync(r.path));
  const cfg = JSON.parse(fs.readFileSync(r.path, 'utf8'));
  assert.ok(cfg.mcpServers.gitea, '应包含 gitea');
  assert.ok(cfg.mcpServers.toolbox, '应包含 toolbox');
});

test('Claude 配置含 ELECTRON_RUN_AS_NODE=1', () => {
  mcp.installTo('claude');
  const cfg = JSON.parse(fs.readFileSync(
    path.join(fakeAppData, 'Claude', 'claude_desktop_config.json'), 'utf8'
  ));
  assert.equal(cfg.mcpServers.gitea.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(cfg.mcpServers.toolbox.env.ELECTRON_RUN_AS_NODE, '1');
});

test('installTo("cursor") 写入 Cursor 配置文件', () => {
  const r = mcp.installTo('cursor');
  assert.ok(r.path.endsWith('Cursor') || r.path.includes('Cursor'));
  const cfg = JSON.parse(fs.readFileSync(r.path, 'utf8'));
  assert.ok(cfg.mcpServers.gitea);
});

test('installTo("windsurf") 写入 Windsurf 配置文件', () => {
  const r = mcp.installTo('windsurf');
  assert.ok(r.path.includes('Windsurf'));
  const cfg = JSON.parse(fs.readFileSync(r.path, 'utf8'));
  assert.ok(cfg.mcpServers.toolbox);
});

test('installTo 保留已有其他 server（合并）', () => {
  const claudePath = path.join(fakeAppData, 'Claude', 'claude_desktop_config.json');
  fs.ensureDirSync(path.dirname(claudePath));
  // 写入已有配置
  fs.writeFileSync(claudePath, JSON.stringify({
    mcpServers: { other: { command: 'x', args: ['y'], env: {} } }
  }));
  mcp.installTo('claude');
  const cfg = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
  assert.ok(cfg.mcpServers.other, '已有 server 应保留');
  assert.ok(cfg.mcpServers.gitea, '新 server 应追加');
  assert.ok(cfg.mcpServers.toolbox);
});

test('installTo 未知 client 抛错', () => {
  assert.throws(() => mcp.installTo('unknown'), /unknown client/);
});

test('GITEA_URL 与 store 中的端口一致', () => {
  mcp.installTo('claude');
  const cfg = JSON.parse(fs.readFileSync(
    path.join(fakeAppData, 'Claude', 'claude_desktop_config.json'), 'utf8'
  ));
  assert.equal(cfg.mcpServers.gitea.env.GITEA_URL, 'http://127.0.0.1:3456');
  assert.equal(cfg.mcpServers.gitea.env.GITEA_TOKEN, 'e2e-test-token');
});

test('清理临时目录', () => {
  fs.removeSync(fakeAppData);
});
