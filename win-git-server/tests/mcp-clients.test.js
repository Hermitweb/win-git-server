// tests/mcp-clients.test.js — MCP 客户端接入（TOML 合并 / 注册表 / 自定义写入）
'use strict';
require('./_setup');

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 让 CLIENTS 的路径落在临时目录（HOME 被 _setup 之外的代码读，这里直接 monkeypatch）
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wgs-mcp-test-'));
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.APPDATA = path.join(tmp, 'AppData', 'Roaming');

// 重新 require（模块内 os.homedir / APPDATA 是启动时取的，清缓存保证拿新值）
delete require.cache[require.resolve('../src/main/mcp')];
const mcp = require('../src/main/mcp');

test('注册表含 8 个客户端，格式各不相同', () => {
  const keys = mcp.listClients().map(c => c.key);
  for (const k of ['claude', 'claude-code', 'cursor', 'windsurf', 'codex', 'gemini', 'hermes', 'openclaw']) {
    assert.ok(keys.includes(k), `注册表应有 ${k}`);
  }
  const codex = mcp.listClients().find(c => c.key === 'codex');
  assert.equal(codex.format, 'toml');
  assert.equal(codex.serverKey, 'mcp_servers');
  assert.ok(/config\.toml$/.test(codex.path));
  const hermes = mcp.listClients().find(c => c.key === 'hermes');
  assert.equal(hermes.format, 'yaml');
  assert.ok(/config\.yaml$/.test(hermes.path));
  const openclaw = mcp.listClients().find(c => c.key === 'openclaw');
  assert.equal(openclaw.format, 'json5');
  assert.ok(/openclaw\.json$/.test(openclaw.path));
});

test('未知客户端 installTo 报错而不是静默', () => {
  assert.throws(() => mcp.installTo('foo-tool'), /unknown client/);
});

test('installToCustom 校验路径与键名', () => {
  // 相对路径拒绝
  assert.equal(mcp.installToCustom({ filePath: 'relative.json' }).ok, false);
  // 空路径拒绝
  assert.equal(mcp.installToCustom({ filePath: '' }).ok, false);
  // JSON 目标目录不存在会自动创建
  const target = path.join(tmp, 'hermes', 'mcp.json');
  const r = mcp.installToCustom({ filePath: target, format: 'json' });
  assert.equal(r.ok, true, 'JSON 写入应成功: ' + r.error);
  const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.ok(parsed.mcpServers.gitea, '应写入 gitea server');
  assert.ok(parsed.mcpServers.toolbox, '应写入 toolbox server');
  assert.equal(parsed.mcpServers.gitea.env.ELECTRON_RUN_AS_NODE, '1', '必须带 RUN_AS_NODE 否则 Electron 按 GUI 启动');
});

test('TOML 合并：追加到空文件', () => {
  const target = path.join(tmp, 'openclaw', 'config.toml');
  const r = mcp.installToCustom({ filePath: target, format: 'toml' });
  assert.equal(r.ok, true, 'TOML 写入应成功: ' + r.error);
  const text = fs.readFileSync(target, 'utf8');
  assert.ok(text.includes('[mcp_servers.gitea]'), '应含 [mcp_servers.gitea]');
  assert.ok(text.includes('[mcp_servers.toolbox]'), '应含 [mcp_servers.toolbox]');
  assert.ok(text.includes('ELECTRON_RUN_AS_NODE'), 'env 段应写入');
});

test('TOML 合并：保留已有其他 [mcp_servers.*] 之外的段落', () => {
  const target = path.join(tmp, 'codex-other.toml');
  fs.writeFileSync(target, [
    'model = "o3"',
    '',
    '[mcp_servers.legacy]',
    'command = "node"',
    'args = ["other.js"]',
    '',
    '[features]',
    'x = true'
  ].join('\n'), 'utf8');
  mcp.installToCustom({ filePath: target, format: 'toml' });
  const text = fs.readFileSync(target, 'utf8');
  assert.ok(text.includes('[mcp_servers.legacy]'), '原有 [mcp_servers.legacy] 段落应保留');
  assert.ok(text.includes('[mcp_servers.gitea]'), '新 gitea 段应追加进 mcp_servers 组');
  assert.ok(text.includes('[features]'), '其他段落 [features] 应保留');
  assert.ok(text.includes('model = "o3"'), '文件顶部的键值应保留');
});

test('clientStatus 对 TOML 配置能识别已注册的 server', () => {
  // 造一个已写入 gitea/toolbox 的 Codex 配置
  const codex = mcp.listClients().find(c => c.key === 'codex');
  const codexPath = codex.path;
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });
  fs.writeFileSync(codexPath, [
    'model = "o3"',
    '',
    '[mcp_servers.gitea]',
    'command = "node"',
    'args = ["gitea.js"]',
    '',
    '[mcp_servers.toolbox]',
    'command = "node"',
    'args = ["toolbox.js"]'
  ].join('\n'), 'utf8');
  const st = mcp.clientStatus().find(c => c.client === 'codex');
  assert.equal(st.configExists, true);
  assert.equal(st.registered, true, '两个 MCP 段都在时应判 registered');
  assert.ok(st.servers.includes('gitea') && st.servers.includes('toolbox'), 'servers 应解析出两个名字');
});

test('clientStatus 对 JSON 客户端按 serverKey 判注册', () => {
  const cursor = mcp.listClients().find(c => c.key === 'cursor');
  fs.mkdirSync(path.dirname(cursor.path), { recursive: true });
  fs.writeFileSync(cursor.path, JSON.stringify({ mcpServers: { other: {} } }), 'utf8');
  const st = mcp.clientStatus().find(c => c.client === 'cursor');
  assert.equal(st.configExists, true);
  assert.equal(st.registered, false, '只有 other server 时不应判 registered');
  assert.deepEqual(st.servers, ['other']);
});

test('hermes（YAML）一键接入：写入 mcp_servers 段并保留其他键', () => {
  const def = mcp.listClients().find(c => c.key === 'hermes');
  fs.mkdirSync(path.dirname(def.path), { recursive: true });
  fs.writeFileSync(def.path, [
    '_config_version: 52',
    'database:',
    '  journal_mode: "wal"',
    'model:',
    '  default: "anthropic/claude-opus-4.6"',
    '',
    'mcp_servers:',
    '  legacy:',
    '    command: uvx',
    '    args: ["other-mcp"]'
  ].join('\n'), 'utf8');
  const r = mcp.installTo('hermes');
  assert.ok(r.path.endsWith('config.yaml'), r.path);
  // 重新解析文件：新 server 在、旧段落都在
  const yaml = require('js-yaml');
  const parsed = yaml.load(fs.readFileSync(def.path, 'utf8'));
  assert.ok(parsed.mcp_servers.gitea, '应写入 gitea');
  assert.ok(parsed.mcp_servers.toolbox, '应写入 toolbox');
  assert.ok(parsed.mcp_servers.legacy, '原有 legacy server 应保留');
  assert.equal(parsed.database.journal_mode, 'wal', '无关段落应保留');
  const st = mcp.clientStatus().find(c => c.client === 'hermes');
  assert.equal(st.registered, true, '写入后应判 registered');
  assert.ok(st.servers.includes('gitea') && st.servers.includes('legacy'), 'servers 应包含新旧两个');
});

test('openclaw（JSON5）一键接入：写入 mcp.servers 并保留注释与尾逗号容忍', () => {
  const def = mcp.listClients().find(c => c.key === 'openclaw');
  fs.mkdirSync(path.dirname(def.path), { recursive: true });
  fs.writeFileSync(def.path, [
    '{',
    '  // 网关配置',
    '  gateway: { port: 8080 },',
    '  mcp: {',
    '    servers: {',
    '      brave: { url: "https://brave.example", enabled: true, }, // 尾部逗号合法',
    '    },',
    '  },',
    '}',
  ].join('\n'), 'utf8');
  const r = mcp.installTo('openclaw');
  assert.ok(r.path.endsWith('openclaw.json'), r.path);
  const parsed = r.config;
  assert.ok(parsed.mcp.servers.gitea, '应写入 gitea');
  assert.ok(parsed.mcp.servers.toolbox, '应写入 toolbox');
  assert.ok(parsed.mcp.servers.brave, '原有 brave server 应保留');
  assert.equal(parsed.gateway.port, 8080, '无关键应保留');
  const st = mcp.clientStatus().find(c => c.client === 'openclaw');
  assert.equal(st.registered, true, '写入后应判 registered');
  assert.ok(st.servers.includes('gitea') && st.servers.includes('brave'));
});

test('openclaw 配置解析失败时判未注册而不是抛错', () => {
  const def = mcp.listClients().find(c => c.key === 'openclaw');
  fs.mkdirSync(path.dirname(def.path), { recursive: true });
  fs.writeFileSync(def.path, '{ this is not json ]', 'utf8');
  const st = mcp.clientStatus().find(c => c.client === 'openclaw');
  assert.equal(st.configExists, true);
  assert.equal(st.registered, false, '损坏配置应视为未注册');
});

test('通用自定义客户端：保存 → 一键接入 → 列表带状态 → 移除', () => {
  // 保存一个指向 YAML 文件的定义（格式留空 = 按扩展名自动识别）
  const target = path.join(tmp, 'mytool', 'config.yaml');
  const s = mcp.saveCustomClient({ name: 'mytool', label: 'My Tool', filePath: target });
  assert.equal(s.ok, true, s.error);

  // installTo("custom:mytool") 应写入 YAML
  const r = mcp.installTo('custom:mytool');
  assert.ok(r.path === target, '应写入指定文件: ' + JSON.stringify(r));
  const yaml = require('js-yaml');
  const parsed = yaml.load(fs.readFileSync(target, 'utf8'));
  assert.ok(parsed.mcp_servers.gitea && parsed.mcp_servers.toolbox, 'YAML 应含两个 server');

  // clientStatus 里出现 custom:mytool 行且判已接入
  const st = mcp.clientStatus().find(c => c.client === 'custom:mytool');
  assert.ok(st, 'custom 行应在 clientStatus 中');
  assert.equal(st.custom, true);
  assert.equal(st.registered, true, '写入后应判已接入');

  // 移除：只删记录，不删配置文件
  const rm = mcp.removeCustomClient('mytool');
  assert.equal(rm.ok, true);
  assert.ok(fs.existsSync(target), '移除记录后配置文件应仍在');
  assert.ok(!mcp.clientStatus().some(c => c.client === 'custom:mytool'), '移除后 clientStatus 不应再有该行');
});

test('saveCustomClient 校验名字与路径', () => {
  assert.equal(mcp.saveCustomClient({ name: 'bad name!', filePath: '/x/mcp.json' }).ok, false, '名字含空格应拒绝');
  assert.equal(mcp.saveCustomClient({ name: 'ok-tool', filePath: 'relative.json' }).ok, false, '相对路径应拒绝');
  assert.equal(mcp.saveCustomClient({ name: 'ok-tool', filePath: '/x/mcp.json', format: 'weird' }).ok, false, '未知格式应拒绝');
  const ghost = mcp.installTo('custom:ghost');
  assert.equal(ghost.ok, false, '未保存的名字应返回 ok:false');
  assert.match(ghost.error, /没有这个自定义客户端/);
});
