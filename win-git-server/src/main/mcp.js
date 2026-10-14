// MCP 配置生成器：把内置的 gitea-mcp 和 toolbox-mcp 注册到 Claude/Cursor/Windsurf
const path = require('path');
const fs = require('fs-extra');
const os = require('os');
const store = require('./store');

function nodeBin() {
  // 复用 Electron 内嵌的 Node 运行时（无需再装独立 Node）
  // 关键：通过 ELECTRON_RUN_AS_NODE=1 让它以纯 Node 模式跑 JS，而不是启动 GUI
  return process.execPath;
}

function mcpServersRoot() {
  if (process.defaultApp) {
    // 开发模式：项目根/mcp-server/build 和 toolbox-mcp/build
    return {
      gitea: path.join(__dirname, '..', '..', 'mcp-server', 'build', 'index.js'),
      toolbox: path.join(__dirname, '..', '..', 'toolbox-mcp', 'build', 'index.js')
    };
  }
  // 打包后：resources/mcp/gitea-mcp/index.js
  return {
    gitea: path.join(process.resourcesPath, 'mcp', 'gitea-mcp', 'index.js'),
    toolbox: path.join(process.resourcesPath, 'mcp', 'toolbox-mcp', 'index.js')
  };
}

// 必须传给子进程 env，否则 Electron 会按 GUI 模式启动而不是 Node 解释器
const RUN_AS_NODE = { ELECTRON_RUN_AS_NODE: '1' };

function buildConfig() {
  const roots = mcpServersRoot();
  const env = {
    GITEA_URL: `http://127.0.0.1:${store.get('giteaPort')}`,
    GITEA_TOKEN: store.get('giteaApiToken'),
    TAVILY_API_KEY: store.get('tavilyKey') || ''
  };
  return {
    mcpServers: {
      gitea: {
        command: nodeBin(),
        args: [roots.gitea],
        env: { ...RUN_AS_NODE, GITEA_URL: env.GITEA_URL, GITEA_TOKEN: env.GITEA_TOKEN }
      },
      toolbox: {
        command: nodeBin(),
        args: [roots.toolbox],
        env: { ...RUN_AS_NODE, TAVILY_API_KEY: env.TAVILY_API_KEY }
      }
    }
  };
}

function clientConfigPath(client) {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  switch (client) {
    case 'claude':
      return path.join(appData, 'Claude', 'claude_desktop_config.json');
    case 'cursor':
      return path.join(appData, 'Cursor', 'mcp.json');
    case 'windsurf':
      return path.join(appData, 'Windsurf', 'mcp_config.json');
    default:
      throw new Error('unknown client: ' + client);
  }
}

// 把配置合并写入客户端配置文件（保留已有其他 server）
function installTo(client) {
  const cfgPath = clientConfigPath(client);
  fs.ensureDirSync(path.dirname(cfgPath));

  let existing = {};
  if (fs.existsSync(cfgPath)) {
    try { existing = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); }
    catch { existing = {}; }
  }
  const cfg = buildConfig();
  existing.mcpServers = Object.assign({}, existing.mcpServers || {}, cfg.mcpServers);
  fs.writeFileSync(cfgPath, JSON.stringify(existing, null, 2), 'utf8');
  return { path: cfgPath, config: existing };
}

function status() {
  const roots = mcpServersRoot();
  return {
    giteaMcpExists: fs.existsSync(roots.gitea),
    toolboxMcpExists: fs.existsSync(roots.toolbox),
    giteaMcpPath: roots.gitea,
    toolboxMcpPath: roots.toolbox,
    claudeConfigPath: clientConfigPath('claude'),
    cursorConfigPath: clientConfigPath('cursor'),
    windsurfConfigPath: clientConfigPath('windsurf')
  };
}

module.exports = { buildConfig, installTo, status, clientConfigPath };
