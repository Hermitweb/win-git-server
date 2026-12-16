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
  // 开发模式（electron . 启动，defaultApp=true）或测试环境（无 resourcesPath）
  // 都走项目根；只有真正打包（resourcesPath 存在且非 defaultApp）才走 resources/
  if (process.defaultApp || !process.resourcesPath) {
    return {
      gitea: path.join(__dirname, '..', '..', 'mcp-server', 'build', 'index.js'),
      toolbox: path.join(__dirname, '..', '..', 'toolbox-mcp', 'build', 'index.js')
    };
  }
  // 打包后：1.4.1+ 是自包含 ESM 包（build/index.js + package.json + node_modules）；
  // 更早版本是平铺的 index.js。按「先新后旧」探测，避免配置写向不存在的路径。
  const pick = (name) => {
    const base = path.join(process.resourcesPath, 'mcp', name);
    const withBuild = path.join(base, 'build', 'index.js');
    const flat = path.join(base, 'index.js');
    try { if (fs.existsSync(withBuild)) return withBuild; } catch { /* 忽略 */ }
    try { if (fs.existsSync(flat)) return flat; } catch { /* 忽略 */ }
    return withBuild;   // 都不存在：返回新布局路径，让状态页如实报「未构建」
  };
  return { gitea: pick('gitea-mcp'), toolbox: pick('toolbox-mcp') };
}

// 必须传给子进程 env，否则 Electron 会按 GUI 模式启动而不是 Node 解释器
const RUN_AS_NODE = { ELECTRON_RUN_AS_NODE: '1' };

// 自定义写入的扩展名白名单：mcp:installCustom / 自定义客户端最终都汇到
// writeServersFile，传入的是「渲染进程给的任意绝对路径」。只放行配置类扩展名，
// 防止这条通路被用来覆盖 exe / dll / 脚本等可执行文件
// （MCP 客户端的配置文件实际就是 json / json5 / toml / yaml 这几种）。
const WRITABLE_EXT = new Set(['.json', '.json5', '.toml', '.yaml', '.yml']);

/**
 * 写客户端配置前的原文件保护：已存在则先备份为 <name>.wgs-bak（同 gitea-config 的 .bak 策略）。
 * JSON 解析失败等场景会重置为 {}——没有备份就等于丢用户已有 server，这是最后一道保险。
 */
function writeCfgSafe(p, content) {
  try {
    if (fs.existsSync(p)) fs.copyFileSync(p, p + '.wgs-bak');
  } catch { /* 备份失败不阻塞写入 */ }
  fs.writeFileSync(p, content, 'utf8');
}

function buildConfig() {
  const roots = mcpServersRoot();
  const giteaMod = require('./gitea');
  // 控制 API 端口可能被占用后回退，真实地址由 main 绑定后回写，这里不能写死
  const controlUrl = require('./control-addr').get();
  const env = {
    GITEA_URL: `http://127.0.0.1:${store.get('giteaPort')}`,
    GITEA_TOKEN: store.get('giteaApiToken'),
    TAVILY_API_KEY: store.get('tavilyKey') || '',
    WGS_CONTROL_URL: controlUrl,
    WGS_CONTROL_TOKEN: store.get('giteaApiToken'),
    WGS_DATA_DIR: giteaMod.getDataDir()
  };
  return {
    mcpServers: {
      gitea: {
        command: nodeBin(),
        args: [roots.gitea],
        env: {
          ...RUN_AS_NODE, GITEA_URL: env.GITEA_URL, GITEA_TOKEN: env.GITEA_TOKEN,
          WGS_CONTROL_URL: env.WGS_CONTROL_URL, WGS_CONTROL_TOKEN: env.WGS_CONTROL_TOKEN,
          WGS_DATA_DIR: env.WGS_DATA_DIR,
          // 只读模式：开启后内置 MCP 拒绝一切写操作（AI 安全开关，见「AI 集成」页）
          ...(store.get('mcpReadOnly') ? { WGS_MCP_READONLY: '1' } : {})
        }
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
  const def = CLIENTS[client];
  if (!def) throw new Error('unknown client: ' + client);
  return def.path;
}

// ============== 客户端注册表 ==============
//
// 每个 MCP 客户端的配置文件位置与格式不一样：
//   - 大多数用 JSON（mcpServers 键）：Claude Desktop / Claude Code / Cursor / Windsurf / Gemini CLI
//   - OpenAI Codex CLI 用 TOML（[mcp_servers] 表）：~/.codex/config.toml
//   - Hermes Agent 用 YAML（mcp_servers 顶层键）：~/.hermes/config.yaml
//   - OpenClaw 用 JSON5（mcp.servers 嵌套键）：~/.openclaw/openclaw.json
//
// 其他小众工具（没有公认配置位置的）走「自定义客户端」
// （UI 里填配置文件路径 + 格式），本注册表不做覆盖承诺。
const HOME = os.homedir();
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

const CLIENTS = {
  claude:      { label: 'Claude Desktop', format: 'json', serverKey: 'mcpServers',
                 path: path.join(APPDATA, 'Claude', 'claude_desktop_config.json') },
  'claude-code': { label: 'Claude Code', format: 'json', serverKey: 'mcpServers',
                 path: path.join(HOME, '.claude.json') },
  cursor:      { label: 'Cursor', format: 'json', serverKey: 'mcpServers',
                 path: path.join(APPDATA, 'Cursor', 'mcp.json') },
  windsurf:    { label: 'Windsurf', format: 'json', serverKey: 'mcpServers',
                 path: path.join(APPDATA, 'Windsurf', 'mcp_config.json') },
  codex:       { label: 'Codex CLI', format: 'toml', serverKey: 'mcp_servers',
                 path: path.join(HOME, '.codex', 'config.toml') },
  gemini:      { label: 'Gemini CLI', format: 'json', serverKey: 'mcpServers',
                 path: path.join(HOME, '.gemini', 'settings.json') },
  hermes:      { label: 'Hermes Agent', format: 'yaml', serverKey: 'mcp_servers',
                 path: (process.env.HERMES_HOME ? path.join(process.env.HERMES_HOME, 'config.yaml')
                      : path.join(HOME, '.hermes', 'config.yaml')) },
  openclaw:    { label: 'OpenClaw', format: 'json5', serverKey: 'mcp.servers',
                 path: (process.env.OPENCLAW_CONFIG_PATH
                      ? path.resolve(process.env.OPENCLAW_CONFIG_PATH)
                      : path.join(process.env.OPENCLAW_STATE_DIR || path.join(HOME, '.openclaw'), 'openclaw.json')) }
};

/** YAML 解析（js-yaml 随 app 打包；解析失败时返回 null，按「未注册」处理） */
function parseYaml(text) {
  try {
    const yaml = require('js-yaml');
    const v = yaml.load(String(text));
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}

/**
 * JSON5 容忍解析：OpenClaw 配置允许注释与尾逗号。
 * 逐行剥注释（字符串内的 # 和 // 不动）+ 去块注释 + 去尾逗号；解析失败返回 null。
 */
function parseJson5(text) {
  let s = String(text);
  s = s.split('\n').map(line => {
    let out = '';
    let inStr = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (inStr) {
        out += c;
        if (c === '\\') { out += line[++i] || ''; continue; }
        if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; out += c; continue; }
      if (c === '/' && line[i + 1] === '/') break;                // 行注释
      if (c === '#' && (i === 0 || /[\s{,:[\]]/.test(line[i - 1]))) break; // JSON5 风格 # 注释
      out += c;
    }
    return out;
  }).join('\n');
  s = s.replace(/\/\*[\s\S]*?\*\//g, '')
       .replace(/,(\s*[}\]])/g, '$1')
       // JSON5 允许裸键（url: "..."、mcp: {...}）—— 给非保留字的裸键补引号
       .replace(/([:\{,]\s*)([A-Za-z_$][A-Za-z0-9_$]*)(\s*:)/g,
         (m, a, k, b) => ['true', 'false', 'null'].includes(k) ? m : `${a}"${k}"${b}`);
  try { return JSON.parse(s) || null; } catch { return null; }
}

function openclawServers(j) {
  const m = (j && j.mcp) || {};
  return m.servers && typeof m.servers === 'object' ? m.servers : {};
}

function tomlEscape(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** 渲染 TOML 的 [serverKey.*] 段落（Codex CLI 用 mcp_servers；自定义可换键名） */
function renderTomlServers(serverKey = 'mcp_servers') {
  const cfg = buildConfig().mcpServers;
  const lines = [];
  for (const [name, srv] of Object.entries(cfg)) {
    lines.push(`[${serverKey}.${name}]`,
      `command = "${tomlEscape(srv.command)}"`,
      `args = [${(srv.args || []).map(a => `"${tomlEscape(a)}"`).join(', ')}]`);
    if (srv.env && Object.keys(srv.env).length) {
      lines.push(``, `[${serverKey}.${name}.env]`);
      for (const [k, v] of Object.entries(srv.env)) lines.push(`${k} = "${tomlEscape(v)}"`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * 把新 server 段写进 TOML：
 *  - [serverKey] / [serverKey.*] 连续区域里的 **gitea / toolbox** 段被新值替换
 *  - 区域里的其他 server（如 [mcp_servers.legacy]）原样保留
 *  - 区域外的段落（[model]、[features]…）原样保留
 * 没有该区域就把新段追加到文件尾。
 */
function mergeTomlServers(existing, newSection, serverKey = 'mcp_servers') {
  const lines = String(existing || '').split(/\r?\n/);
  const headerRe = new RegExp(`^\\s*\\[\\s*${serverKey}(?:\\s*\\.\\s*([A-Za-z0-9_.-]+))?\\s*\\]`);
  // 找区域：第一个与最后一个 serverKey 表头之间的连续段
  let start = -1;
  let last = -1;
  for (let i = 0; i < lines.length; i++) {
    if (headerRe.test(lines[i])) { if (start === -1) start = i; last = i; }
  }
  if (start === -1) return lines.join('\n').trimEnd() + '\n\n' + newSection;
  // 区域结束于「下一个非 serverKey 表头」
  let regionEnd = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i]) && !headerRe.test(lines[i])) { regionEnd = i; break; }
  }
  const region = lines.slice(start, regionEnd);
  // 保留区域里「非 gitea / 非 toolbox 的 server 子段」
  const kept = [];
  let dropping = false;
  for (const l of region) {
    const m = l.match(headerRe);
    if (m) {
      const sub = m[1];
      // 注意：子表（gitea.env / toolbox.env）也必须一并替换。
      // 只匹配 sub === 'gitea' 会漏掉 [mcp_servers.gitea.env]，重装时残留旧 env 段，
      // 与新段叠加成重复表头 —— TOML 非法，客户端整份配置解析失败。
      dropping = sub === undefined || /^(gitea|toolbox)(\.|$)/.test(sub);
      if (dropping) continue;          // 裸 [serverKey] 块与 gitea/toolbox（含子表）被新段取代
      kept.push(l);
      continue;
    }
    kept.push(dropping ? undefined : l);
  }
  const keptLines = kept.filter(x => x !== undefined);
  return [
    ...lines.slice(0, start),
    ...keptLines,
    newSection.trimEnd(),
    '',
    ...lines.slice(regionEnd)
  ].join('\n');
}

// 把配置合并写入客户端配置文件（保留已有其他 server）
function installTo(client) {
  // 自定义客户端（UI 里保存的）：client 形如 "custom:<name>"
  if (String(client).startsWith('custom:')) return installCustomByName(String(client).slice(7));
  const def = CLIENTS[client];
  if (!def) throw new Error('unknown client: ' + client);
  const cfgPath = def.path;
  fs.ensureDirSync(path.dirname(cfgPath));

  const cfg = buildConfig();
  if (def.format === 'toml') {
    const key = def.serverKey || 'mcp_servers';
    const existing = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : '';
    const merged = mergeTomlServers(existing, renderTomlServers(key), key);
    writeCfgSafe(cfgPath, merged);
    return { path: cfgPath, config: merged };
  }

  if (def.format === 'yaml') {
    const key = def.serverKey || 'mcp_servers';
    let existing = {};
    if (fs.existsSync(cfgPath)) {
      const text = fs.readFileSync(cfgPath, 'utf8');
      existing = parseYaml(text) || {};
    }
    existing[key] = Object.assign({}, (existing[key] || {}), cfg.mcpServers);
    const yaml = require('js-yaml');
    writeCfgSafe(cfgPath, yaml.dump(existing, { lineWidth: -1, noRefs: true }));
    return { path: cfgPath, config: existing };
  }

  if (def.format === 'json5') {
    const key = def.serverKey || 'mcp.servers';
    let existing = {};
    if (fs.existsSync(cfgPath)) {
      const text = fs.readFileSync(cfgPath, 'utf8');
      existing = parseJson5(text) || {};
    }
    const m = existing.mcp && typeof existing.mcp === 'object' ? existing.mcp : {};
    const servers = m.servers && typeof m.servers === 'object' ? m.servers : {};
    servers.gitea = cfg.mcpServers.gitea;
    servers.toolbox = cfg.mcpServers.toolbox;
    m.servers = servers;
    existing.mcp = m;
    writeCfgSafe(cfgPath, JSON.stringify(existing, null, 2));
    return { path: cfgPath, config: existing };
  }

  // 默认 JSON
  let existing = {};
  if (fs.existsSync(cfgPath)) {
    try { existing = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); }
    catch { existing = {}; }
  }
  existing[def.serverKey] = Object.assign({}, existing[def.serverKey] || {}, cfg.mcpServers);
  writeCfgSafe(cfgPath, JSON.stringify(existing, null, 2));
  return { path: cfgPath, config: existing };
}

/**
 * 通用写入器：把 gitea + toolbox 两个 MCP 合并写进指定配置文件（保留已有其他 server）。
 * 4 种格式：json（标准）/ json5（容忍注释尾逗号）/ toml（段合并）/ yaml（js-yaml）。
 * @returns {{ok:boolean, error?:string, path?:string}}
 */
function writeServersFile(p, fmt, key) {
  const ext = path.extname(p).toLowerCase();
  if (!WRITABLE_EXT.has(ext)) {
    return { ok: false, error: `不支持的配置文件类型「${ext || '无扩展名'}」：只支持 json / json5 / toml / yaml / yml` };
  }
  try {
    fs.ensureDirSync(path.dirname(p));
    if (fmt === 'toml') {
      const existing = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
      const merged = mergeTomlServers(existing, renderTomlServers(key), key);
      writeCfgSafe(p, merged);
      return { ok: true, path: p };
    }
    if (fmt === 'yaml') {
      let existing = {};
      if (fs.existsSync(p)) existing = parseYaml(fs.readFileSync(p, 'utf8')) || {};
      existing[key] = Object.assign({}, (existing[key] || {}), buildConfig().mcpServers);
      writeCfgSafe(p, require('js-yaml').dump(existing, { lineWidth: -1, noRefs: true }));
      return { ok: true, path: p };
    }
    if (fmt === 'json5') {
      let existing = {};
      if (fs.existsSync(p)) existing = parseJson5(fs.readFileSync(p, 'utf8')) || {};
      if (key === 'mcp.servers') {
        const m = existing.mcp && typeof existing.mcp === 'object' ? existing.mcp : {};
        const servers = m.servers && typeof m.servers === 'object' ? m.servers : {};
        Object.assign(servers, buildConfig().mcpServers);
        m.servers = servers;
        existing.mcp = m;
      } else {
        existing[key] = Object.assign({}, existing[key] || {}, buildConfig().mcpServers);
      }
      writeCfgSafe(p, JSON.stringify(existing, null, 2));
      return { ok: true, path: p };
    }
    // 默认 json
    let existing = {};
    if (fs.existsSync(p)) { try { existing = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { existing = {}; } }
    existing[key] = Object.assign({}, existing[key] || {}, buildConfig().mcpServers);
    writeCfgSafe(p, JSON.stringify(existing, null, 2));
    return { ok: true, path: p };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 按扩展名推断该用哪种写入器（用户只填了路径没填格式时） */
function fmtOf(p, declared) {
  const d = String(declared || '').toLowerCase();
  if (['json', 'json5', 'toml', 'yaml'].includes(d)) return d;
  if (/\.toml$/i.test(p)) return 'toml';
  if (/\.ya?ml$/i.test(p)) return 'yaml';
  if (/\.json5$/i.test(p)) return 'json5';
  return 'json';
}

/**
 * 自定义客户端接入（其他没有公认配置位置的小众工具）：
 * 用户给出配置文件绝对路径 + 格式（json / toml）+ server 键名。
 * @param {{filePath?:string, format?:string, serverKey?:string}} [opts]
 * @returns {{ok:boolean, error?:string, path?:string}}
 */
function installToCustom(opts = {}) {
  const { filePath, format, serverKey } = opts;
  const p = String(filePath || '').trim();
  if (!p || !path.isAbsolute(p)) return { ok: false, error: '请填写配置文件的绝对路径' };
  const fmt = fmtOf(p, format);
  const key = String(serverKey || (fmt === 'toml' || fmt === 'yaml' ? 'mcp_servers' : 'mcpServers')).trim() || 'mcpServers';
  return writeServersFile(p, fmt, key);
}

/**
 * 通用自定义客户端（store.mcpCustomClients 持久化）：
 * 名字 → { label, filePath, format, serverKey }。任何走 mcpServers / mcp_servers
 * 键的 MCP 客户端都能这么接，保存后「客户端接入状态」表里会出现对应行。
 * @returns {{ok:boolean, error?:string, name?:string}}
 */
function saveCustomClient(opts = {}) {
  const name = String(opts.name || '').trim();
  const p = String(opts.filePath || '').trim();
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) return { ok: false, error: '工具名只能用字母 / 数字 / _ -（最多 32 位）' };
  if (!p || !path.isAbsolute(p)) return { ok: false, error: '请填写配置文件的绝对路径' };
  if (!WRITABLE_EXT.has(path.extname(p).toLowerCase())) {
    return { ok: false, error: '配置文件只支持 json / json5 / toml / yaml / yml 扩展名' };
  }
  const fmt = String(opts.format || 'auto').toLowerCase();
  if (!['auto', 'json', 'json5', 'toml', 'yaml'].includes(fmt)) return { ok: false, error: '格式只支持 json / json5 / toml / yaml（或自动）' };
  // 显式选 toml/yaml 时键名默认成 mcp_servers；「自动」时留空，写入时再按实际解析出的格式定
  const serverKey = String(opts.serverKey || (fmt === 'toml' || fmt === 'yaml' ? 'mcp_servers' : '')).trim();
  const label = String(opts.label || name).trim() || name;
  const map = store.get('mcpCustomClients') || {};
  map[name] = { label, filePath: p, format: fmt, serverKey };
  store.set('mcpCustomClients', map);
  return { ok: true, name };
}

/** 删掉一个自定义客户端（只删记录，不碰它的配置文件） */
function removeCustomClient(name) {
  const map = store.get('mcpCustomClients') || {};
  if (!map[name]) return { ok: false, error: '没有这个自定义客户端' };
  delete map[name];
  store.set('mcpCustomClients', map);
  return { ok: true };
}

/** 按名字取自定义客户端定义；内置注册表优先 */
function getCustomClient(name) {
  const map = store.get('mcpCustomClients') || {};
  return map[name] || null;
}

/**
 * 自定义客户端一键接入：按保存的定义写配置。
 * @returns {{ok:boolean, error?:string, path?:string}}
 */
function installCustomByName(name) {
  const def = getCustomClient(name);
  if (!def) return { ok: false, error: '没有这个自定义客户端，请先保存' };
  const p = String(def.filePath || '').trim();
  if (!p || !path.isAbsolute(p)) return { ok: false, error: '自定义客户端缺少有效的配置文件路径' };
  const fmt = fmtOf(p, def.format);
  // 定义里 serverKey 留空（UI 没填）时按解析出的格式取默认键名
  const key = String(def.serverKey || (fmt === 'toml' || fmt === 'yaml' ? 'mcp_servers' : 'mcpServers')).trim() || 'mcpServers';
  return writeServersFile(p, fmt, key);
}

/** 自定义客户端列表（含配置是否已接入） */
function listCustomClients() {
  const map = store.get('mcpCustomClients') || {};
  return Object.entries(map).map(([name, def]) => ({
    name,
    ...def,
    configExists: fs.existsSync(def.filePath),
    installed: isRegisteredSafe(def)
  }));
}

/** 自定义定义的注册判定（解析失败 / 缺文件一律 false，不抛错） */
function isRegisteredSafe(def) {
  try {
    if (!fs.existsSync(def.filePath)) return false;
    const text = fs.readFileSync(def.filePath, 'utf8');
    const fmt = String(def.format || 'json').toLowerCase();
    if (fmt === 'toml' || /\.toml$/i.test(def.filePath)) {
      const key = def.serverKey || 'mcp_servers';
      return new RegExp(`\\[${key}\\.gitea\\]`, 'i').test(text)
        && new RegExp(`\\[${key}\\.toolbox\\]`, 'i').test(text);
    }
    if (fmt === 'yaml' || /\.ya?ml$/i.test(def.filePath)) {
      const j = parseYaml(text);
      if (!j) return false;
      const servers = j[def.serverKey || 'mcp_servers'] || {};
      return 'gitea' in servers && 'toolbox' in servers;
    }
    const j = (fmt === 'json5' || /\.json5$/i.test(def.filePath)) ? parseJson5(text) : JSON.parse(text);
    if (def.serverKey === 'mcp.servers') {
      const servers = openclawServers(j);
      return 'gitea' in servers && 'toolbox' in servers;
    }
    const servers = j[def.serverKey] || j.mcpServers || {};
    return 'gitea' in servers && 'toolbox' in servers;
  } catch { return false; }
}

/** 判断配置里是否已接入 WinGitServer 的两个 MCP（各格式各一套判法） */
function isRegistered(fileText, def) {
  if (def.format === 'toml') {
    const key = def.serverKey || 'mcp_servers';
    const re1 = new RegExp(`\\[${key}\\.gitea\\]`, 'i');
    const re2 = new RegExp(`\\[${key}\\.toolbox\\]`, 'i');
    return re1.test(fileText) && re2.test(fileText);
  }
  if (def.format === 'yaml') {
    const j = parseYaml(fileText);
    if (!j) return false;
    const servers = (j[def.serverKey || 'mcp_servers']) || j.mcp_servers || {};
    return 'gitea' in servers && 'toolbox' in servers;
  }
  if (def.format === 'json5') {
    const j = parseJson5(fileText);
    return 'gitea' in openclawServers(j) && 'toolbox' in openclawServers(j);
  }
  try {
    const j = JSON.parse(fileText);
    const servers = j[def.serverKey] || j.mcpServers || {};
    return 'gitea' in servers && 'toolbox' in servers;
  } catch { return false; }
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
 *           registered:boolean,servers:Array<string>,format:string}>}
 */
/**
 * 客户端配置里写死的 MCP 入口路径，若已不存在即为「失效配置」：
 * 1.4.2 曾把打包路径写成 mcp/<name>/index.js（实际是 build/index.js），
 * 已接入过的客户端配置指向空文件，需要重新接入覆盖。
 * @returns {string[]} 失效的入口路径
 */
function stalePathsIn(text) {
  const bad = [];
  // 配置文件（JSON / TOML / YAML）里的 Windows 路径都带转义：写成 \\ 或 /。
  // 分隔符因此允许一个或多个 \ 或 /；匹配后再把 \\ 还原成 \ 去探存在性。
  const re = /([A-Za-z]:[\\/][^"'\s,]*?[\\/]+mcp[\\/]+(?:gitea|toolbox)-mcp[\\/]+[^"'\s,]*?index\.js)/g;
  let m;
  while ((m = re.exec(text))) {
    const p = m[1].replace(/\\\\/g, '\\').replace(/\//g, '\\');
    try { if (!fs.existsSync(p)) bad.push(p); } catch { /* 忽略 */ }
  }
  return bad;
}

function clientStatus() {
  return Object.keys(CLIENTS).map(client => {
    const def = CLIENTS[client];
    const p = def.path;
    const exists = fs.existsSync(p);
    let registered = false;
    let servers = [];
    if (exists) {
      const text = fs.readFileSync(p, 'utf8');
      registered = isRegistered(text, def);
      if (def.format === 'json') {
        try {
          const j = JSON.parse(text);
          servers = Object.keys(j[def.serverKey] || j.mcpServers || {});
        } catch { /* 配置损坏视为未注册 */ }
      } else if (def.format === 'yaml') {
        const j = parseYaml(text);
        servers = j ? Object.keys((j[def.serverKey || 'mcp_servers']) || j.mcp_servers || {}) : [];
      } else if (def.format === 'json5') {
        const j = parseJson5(text);
        servers = Object.keys(openclawServers(j));
      } else {
        const key = def.serverKey || 'mcp_servers';
        servers = (text.match(new RegExp(`^\\[${key}\\.([a-z0-9_-]+)\\]`, 'gim')) || [])
          .map(s => s.replace(/^\[/, '').replace(/\]$/, '').split('.').pop());
      }
    }
    return {
      client,
      label: def.label,
      configPath: p,
      configExists: exists,
      registered,
      servers,
      // 已写入但入口文件不存在：界面提示「需重新接入」
      stalePaths: exists ? stalePathsIn(fs.readFileSync(p, 'utf8')) : [],
      format: def.format
    };
  }).concat(listCustomClients().map(c => ({
    client: 'custom:' + c.name,
    label: c.label,
    configPath: c.filePath,
    configExists: c.configExists,
    registered: c.installed,
    servers: [],
    format: c.format,
    custom: true
  })));
}

/** 客户端注册表（UI 自定义接入时提示支持列表） */
function listClients() {
  return Object.entries(CLIENTS)
    .map(([key, d]) => ({ key, label: d.label, format: d.format, path: d.path, serverKey: d.serverKey }));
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

module.exports = {
  // 测试用：失效配置检测（生产由 clientStatus 内部调用）
  _stalePathsIn: stalePathsIn,
  // 测试用：TOML 合并（生产由 installTo → writeServersFile 调用）
  _mergeTomlServers: mergeTomlServers,
  buildConfig, installTo, installToCustom, status, clientConfigPath, listTools, clientStatus, listClients, testTavily,
  saveCustomClient, removeCustomClient, getCustomClient, installCustomByName, listCustomClients
};






