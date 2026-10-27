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

/**
 * 解析内置 MCP 的工具清单（名称 + 中文描述）。
 * 从打包好的 bundle 里静态提取 server.tool("name", "desc", ...) 调用，
 * 不启动 MCP 进程（避免依赖客户端环境），文件缺失时该服务返回空列表。
 * @returns {{gitea:Array<{name:string,desc:string}>, toolbox:Array<{name:string,desc:string}>,
 *            giteaExists:boolean, toolboxExists:boolean}}
 */
function listTools() {
  const roots = mcpServersRoot();
  const parse = (file) => {
    if (!fs.existsSync(file)) return { exists: false, tools: [] };
    let src;
    try { src = fs.readFileSync(file, 'utf8'); } catch { return { exists: true, tools: [] }; }
    const re = /server\.tool\(\s*"([a-z_]+)"\s*,\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/g;
    const tools = [];
    let m;
    while ((m = re.exec(src))) {
      const desc = (m[2] != null ? m[2] : m[3] || '').replace(/\\'/g, "'").replace(/\\"/g, '"');
      tools.push({ name: m[1], desc });
    }
    return { exists: true, tools };
  };
  const g = parse(roots.gitea);
  const t = parse(roots.toolbox);
  return {
    giteaExists: g.exists, toolboxExists: t.exists,
    gitea: g.tools, toolbox: t.tools
  };
}

/**
 * 各 AI 客户端的配置状态（AI 页「客户端状态」卡用）：
 * 配置文件是否存在 + WinGitServer 的两个 MCP 是否已写入其中。
 * @returns {Array<{client:string,label:string,configPath:string,configExists:boolean,
 *           registered:boolean,servers:Array<string>}>}
 */
function clientStatus() {
  const labels = { claude: 'Claude Desktop', cursor: 'Cursor', windsurf: 'Windsurf' };
  const st = status();
  const roots = { claude: st.claudeConfigPath, cursor: st.cursorConfigPath, windsurf: st.windsurfConfigPath };
  return Object.keys(roots).map(client => {
    const p = roots[client];
    const exists = fs.existsSync(p);
    let servers = [];
    if (exists) {
      try {
        const j = JSON.parse(fs.readFileSync(p, 'utf8'));
        servers = Object.keys(j.mcpServers || {});
      } catch { /* 配置损坏视为未注册 */ }
    }
    return {
      client,
      label: labels[client] || client,
      configPath: p,
      configExists: exists,
      registered: servers.includes('gitea') && servers.includes('toolbox'),
      servers
    };
  });
}

/**
 * 测一次 Tavily API Key 是否可用：发一条最小搜索请求。
 * 返回 {ok, error?, sample?}（sample 是命中的第一条标题，便于确认真的通了）。
 */
async function testTavily() {
  const key = String(store.get('tavilyKey') || '').trim();
  if (!key) return { ok: false, error: '尚未填写 Tavily API Key' };
  const fetch = require('node-fetch');
  let res;
  try {
    res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: key, query: 'gitea', max_results: 1 }),
      signal: AbortSignal.timeout(15000)
    });
  } catch (e) {
    return { ok: false, error: e.name === 'TimeoutError' ? '请求超时，请检查网络' : `网络错误：${e.message}` };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, error: `Tavily 拒绝该 Key（HTTP ${res.status}），请确认在 https://tavily.com 生成的 Key 没过期` };
  }
  if (!res.ok) return { ok: false, error: `Tavily 返回 HTTP ${res.status}` };
  let data;
  try { data = await res.json(); } catch { return { ok: true, sample: '（响应无 body）' }; }
  const hit = (data.results || [])[0];
  return { ok: true, sample: hit ? (hit.title || hit.url || '命中结果') : '无命中（Key 有效，网络可达）' };
}

module.exports = { buildConfig, installTo, status, clientConfigPath, listTools, clientStatus, testTavily };
