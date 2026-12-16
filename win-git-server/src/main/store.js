// 本地配置存储：PG 连接、NAS 路径、GitHub Token、Gitea 端口
// 敏感字段（pgPassword / adminPassword / giteaApiToken）在
// WINGIT_ENCRYPT=1 时通过 Electron safeStorage 加密存盘
//
// 初始化时机（重要）：
//   配置文件必须落在 userData（Roaming/WinGitServer/）下。历史版本在
//   main.js `app.setPath('userData', ...)` 之前就 `new Store()`，导致配置按
//   Electron 默认 userData / Node env-paths 兜底散落到 win-git-server、
//   Electron、electron-store-nodejs 三处。现改为惰性初始化：第一次 get/set/store
//   才实例化底层 store，此时 userData 已由 main.js 设好；并在实例化前把历史
//   散落配置择优迁移到规范位置（见 maybeMigrate / migrateConfigFiles）。
const Store = require('electron-store');
const secret = require('./secret-store');
const path = require('path');
const fs = require('fs');

// 默认数据目录：放本机 AppData，任何机器都必然可写、可建目录。
// 之前默认是 Z:\git-data\... —— 绝大多数机器没有 Z 盘，
// Gitea 起不来 / 建不了仓库，"装完即用"直接变成"装完报错"。
const APPDATA = process.env.APPDATA || process.env.USERPROFILE || 'C:\\';
const DEFAULT_DATA_DIR = path.join(APPDATA, 'WinGitServer', 'data');

const CONFIG_NAME = 'wingitserver-config';

/** @type {import('electron-store').Schema<Record<string, any>>} */
const schema = {
  // 基础
  giteaPort:      { type: 'number', default: 3000 },
  sshPort:        { type: 'number', default: 2222 },
  // 空 = 首启由 bootstrap 自动探测局域网 IP 填入
  // （写死 127.0.0.1 的话，别的机器克隆出来会指向它自己）
  domain:         { type: 'string', default: '' },
  // 内置 SSH 服务：监听端口与广播端口统一为 sshPort
  startSshServer: { type: 'boolean', default: true },

  // PostgreSQL
  pgHost:         { type: 'string', default: '127.0.0.1' },
  pgPort:         { type: 'number', default: 5432 },
  pgUser:         { type: 'string', default: 'gitea' },
  // 留空 → bootstrap.ensureSecrets() 首启生成随机密码（开箱即用，不写死弱口令）
  pgPassword:     { type: 'string', default: '' },
  pgDatabase:     { type: 'string', default: 'gitea' },
  pgBinPath:      { type: 'string', default: '' },
  pgInitialized:  { type: 'boolean', default: false },
  // 便携版 PG 的 postgres 超级用户口令（bootstrap 首启随机生成，之后复用）
  pgSuperPassword: { type: 'string', default: '' },
  bootstrapAt:    { type: 'string', default: '' },

  // 仓库存储（默认本机；需要 NAS 时在「系统设置」里改成 Z:\... 即可）
  repoRoot:       { type: 'string', default: path.join(DEFAULT_DATA_DIR, 'repositories') },
  lfsPath:        { type: 'string', default: path.join(DEFAULT_DATA_DIR, 'lfs') },
  attachmentPath: { type: 'string', default: path.join(DEFAULT_DATA_DIR, 'attachments') },
  avatarPath:     { type: 'string', default: path.join(DEFAULT_DATA_DIR, 'avatars') },

  // Gitea 站点名称（app.ini 顶层 APP_NAME，Gitea Web 页标题）；空 = 用默认
  appName:        { type: 'string', default: 'WinGitServer' },
  // 备份目录；空 = 沿用旧默认 ~/AppData/Roaming/WinGitServer/backups
  backupDir:      { type: 'string', default: '' },
  // 备份目录 cron（5 段表达式）；非空时优先于 autoBackupPreset（scheduler.resolveExpr）
  autoBackupCron: { type: 'string', default: '' },
  // 加密备份：开启后新备份用口令做 AES-256-GCM 加密（.tar.gz.enc），
  // 口令存 secret-store（safeStorage 加密落盘）；恢复 / 校验时需输入同一口令
  backupEncrypt:    { type: 'boolean', default: false },
  backupPassphrase: { type: 'string', default: '' },
  // pg_dump.exe 绝对路径覆盖；空 = 按 pgBinPath → 内置 → Program Files 顺序探测
  pgDumpPath:     { type: 'string', default: '' },

  // Gitea 工作目录（app.ini / logs / custom / data 的家）；空 = 默认 AppData\WinGitServer
  // 变更走 dataDir:change 迁移（要求 Gitea 已停止），不支持直接改配置
  giteaWorkPath:  { type: 'string', default: '' },
  // PG 便携版数据目录（initdb 的 -D 目标）；空 = 默认 AppData\WinGitServer\pgdata
  pgDataDir:      { type: 'string', default: '' },

  // 新建镜像的默认同步间隔（GitHub 镜像页可改，创建拉取/推送镜像时生效）
  githubPullMirrorInterval:  { type: 'string', default: '10m' },
  githubPushMirrorInterval:  { type: 'string', default: '8h' },

  // 出网代理（兜底）：非空时注入 Gitea 进程 env（HTTPS_PROXY/HTTP_PROXY），
  // 让 Gitea 内部的 git clone（镜像拉取/迁移）走代理。空 = 不注入（直连）。
  // 改动需重启 Gitea 生效（env 在 spawn 时读取）。
  gitProxyUrl: { type: 'string', default: '' },

  // GitHub 镜像
  githubToken:    { type: 'string', default: '' },
  githubUser:     { type: 'string', default: '' },
  // GitHub 三态接入（OAuth App / GitHub App / Webhook）
  // 敏感项（ClientSecret / AppPrivateKey / WebhookSecret）在 secret-store SECRET_FIELDS 里加密落盘
  githubOauthClientId:     { type: 'string', default: '' },
  githubOauthClientSecret: { type: 'string', default: '' },
  githubAuthMode:          { type: 'string', default: 'pat' },
  githubAppId:             { type: 'string', default: '' },
  githubAppClientId:       { type: 'string', default: '' },
  githubAppClientSecret:   { type: 'string', default: '' },
  githubAppInstallationId: { type: 'string', default: '' },
  githubAppPrivateKey:     { type: 'string', default: '' },
  githubWebhookSecret:     { type: 'string', default: '' },
  githubWebhookPort:       { type: 'number', default: 8399 },
  githubWebhookEnabled:    { type: 'boolean', default: false },
  githubWebhookAutoSync:   { type: 'boolean', default: true },

  // Gitee 镜像（与 GitHub 对等：PAT / OAuth2 + 双向镜像）
  // 敏感项 giteeToken / giteeOauthClientSecret 在 secret-store SECRET_FIELDS 里加密落盘
  giteePullMirrorInterval:  { type: 'string', default: '10m' },
  giteePushMirrorInterval:  { type: 'string', default: '8h' },
  giteeToken:               { type: 'string', default: '' },
  giteeUser:                { type: 'string', default: '' },
  giteeOauthClientId:       { type: 'string', default: '' },
  giteeOauthClientSecret:   { type: 'string', default: '' },

  // 管理员
  // 注意：Gitea 1.22 起 "admin" 是保留用户名，建号会报 name is reserved，
  // 所以默认用 gitadmin（bootstrap 里还有一层保留字兜底）。
  adminUser:      { type: 'string', default: 'gitadmin' },
  // 同上：留空 → 首启随机生成
  adminPassword:  { type: 'string', default: '' },
  // 已同步到 Gitea 的口令指纹：本地口令变了就同步过去（避免改了密码登不上）
  adminPasswordHash: { type: 'string', default: '' },

  // Tavily API Key
  tavilyKey:      { type: 'string', default: '' },

  // 自定义 MCP 客户端（名字 → {label, filePath, format, serverKey}）
  mcpCustomClients: { type: 'object', default: {} },
  // MCP 只读模式：开启后内置 gitea-mcp 的写操作工具一律拒绝（给 AI 用时的安全开关）
  mcpReadOnly: { type: 'boolean', default: false },

  // 自动备份
  autoBackupEnabled: { type: 'boolean', default: false },
  autoBackupPreset:  { type: 'string', default: 'weekly' },
  autoBackupKeep:    { type: 'number', default: 10 },
  lastAutoBackupAt:  { type: 'string', default: '' },
  lastAutoBackupOk:  { type: 'boolean', default: false },
  // 上次自动备份失败原因（成功时清空）。失败原因必须落盘，否则用户在界面「日志页」
  // 看不到——那里是 Gitea 日志，不含备份错误，提示「看日志页」等于死路。
  lastAutoBackupError: { type: 'string', default: '' },

  // 备份异地副本
  backupCopyEnabled: { type: 'boolean', default: false },
  backupCopyPath:   { type: 'string', default: 'Z:\\backup\\gitea' },
  backupCopyKeep:   { type: 'number', default: 12 },

  // 运行状态
  giteaApiToken:  { type: 'string', default: '' },
  installed:      { type: 'boolean', default: false },
  installedAt:    { type: 'string', default: '' },
  // 内置 / 手动放置的二进制不走下载流程，版本号由 detectInstalledVersion 探测后回写
  giteaInstalledVersion: { type: 'string', default: '' },
  pgInstalledVersion:    { type: 'string', default: '' },

  // 防火墙（放行 Gitea 端口的入站规则）
  firewallRule:   { type: 'string', default: '' },
  firewallOk:     { type: 'boolean', default: false },
  firewallError:  { type: 'string', default: '' },

  // 首启行为
  autoStartOnLaunch:  { type: 'boolean', default: true },
  autoOpenBrowser:    { type: 'boolean', default: true },
  openedBrowserOnce:  { type: 'boolean', default: false },
  // 首启完成卡点过「不再显示」：之后启动不再弹出（凭据随时在「系统设置 → 开箱即用凭据」查看）
  firstRunDoneDismissed: { type: 'boolean', default: false }
};

// 规范配置目录：取 userData（main.js 已在 require 任何依赖 store 的模块之前
// setPath 到 Roaming/WinGitServer）。Node / 测试环境无 app，退回 APPDATA 兜底。
function resolveConfigDir() {
  try {
    const { app } = require('electron');
    if (app && typeof app.getPath === 'function') return app.getPath('userData');
  } catch { /* 非 Electron 上下文 */ }
  return path.join(APPDATA, 'WinGitServer');
}

// 历史/散落的配置目录（按可信度排序，priority 小 = 更可能是真实数据）。
// 这些都是 electron-store 在 userData 尚未设好时写出的错误位置。
const LEGACY_CONFIG_DIRS = [
  { dir: path.join(APPDATA, 'win-git-server'),                     priority: 0 }, // 打包版旧 userData（真实数据最可能在此）
  { dir: path.join(APPDATA, 'Electron'),                           priority: 1 }, // 开发版 Electron 默认 userData
  { dir: path.join(APPDATA, 'electron-store-nodejs', 'Config'),    priority: 2 }  // Node env-paths 兜底（多为测试残留）
];

/**
 * 把历史散落配置择优迁移到规范位置。幂等、可回退、绝不覆盖已有真实数据。
 *
 * 策略：
 *   1. 规范位置已有「真实安装证据」（installed / pgInitialized 为 true）→ 直接返回
 *      （已迁移/已在使用），不动任何文件。仅有 keys 但未安装的半成品 canonical 不算，
 *      会被下面的 legacy 最佳候选覆盖（否则升级时真实配置搬不过来，见守卫处注释）。
 *   2. 在 legacy 候选里「择优」：pgPassword 存在 +2、installed=true +1，同分看目录可信度。
 *   3. 先原子写规范位置（tmp + rename），写成功后再把各 legacy 原文件改名归档
 *      （.migrated-<时间戳>.bak），失败不破坏任何文件；回滚只需把 .bak 改回原名。
 *
 * 纯 fs 操作、不依赖 electron-store，便于单测（传入临时路径即可）。
 *
 * @param {{canonicalFile: string, legacyFiles: Array<{file: string, priority: number}>}} p
 * @returns {{migrated: boolean, source: string|null, keys: number, backedUp: string[], reason: string}}
 */
function migrateConfigFiles({ canonicalFile, legacyFiles }) {
  const out = { migrated: false, source: null, keys: 0, backedUp: [], reason: '' };

  // 1) 规范位置已有「真实安装证据」（installed / pgInitialized 为 true）→ 绝不覆盖
  //    （避免用陈旧/测试数据冲掉真实数据）。
  //    注意：不能只看「canonical 非空就跳过」——升级场景下 canonical 可能已被 electron-store
  //    用 schema 默认值 / 一次失败的首启写成「有 keys 但 installed 缺失/false」的半成品，
  //    若据此跳过，真实 legacy 配置（installed=true + 与既有 pgdata 匹配的凭据）就搬不过来，
  //    app 会误判「从未安装」重新 bootstrap，生成新凭据撞上旧 pgdata → password auth failed。
  if (fs.existsSync(canonicalFile)) {
    let existing = null;
    try { existing = JSON.parse(fs.readFileSync(canonicalFile, 'utf8')); } catch { existing = null; }
    const reallyInstalled = !!(existing && typeof existing === 'object' &&
      (existing.installed === true || existing.pgInitialized === true));
    if (reallyInstalled) {
      out.reason = 'canonical-installed';
      return out;
    }
  }

  // 2) 收集可解析的 legacy 候选并择优
  const cands = [];
  for (const { file, priority } of legacyFiles) {
    if (!fs.existsSync(file)) continue;
    let j;
    try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (!j || typeof j !== 'object') continue;
    const score = (j.pgPassword ? 2 : 0) + (j.installed ? 1 : 0);
    cands.push({ file, j, score, priority });
  }
  if (cands.length === 0) { out.reason = 'no-legacy'; return out; }
  cands.sort((a, b) => (b.score - a.score) || (a.priority - b.priority));
  const best = cands[0];

  // 3) 原子写规范位置（此刻目标不存在）
  fs.mkdirSync(path.dirname(canonicalFile), { recursive: true });
  const tmp = canonicalFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(best.j, null, 2));
  try {
    fs.renameSync(tmp, canonicalFile);
  } catch {
    // Windows 上极少数情况 rename 目标被占：退化为 copy + 清理 tmp
    fs.copyFileSync(tmp, canonicalFile);
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }

  // 4) 规范文件已就绪，再归档各 legacy 原文件（改名，可回退；失败不影响已写好的规范文件）
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (const c of cands) {
    const bak = `${c.file}.migrated-${stamp}.bak`;
    try { fs.renameSync(c.file, bak); out.backedUp.push(bak); } catch { /* ignore */ }
  }

  out.migrated = true;
  out.source = best.file;
  out.keys = Object.keys(best.j).length;
  return out;
}

// 仅真实 Electron 主进程执行迁移；Node / 测试环境（process.type 非 'browser'）
// 绝不触碰真实用户文件。
function maybeMigrate() {
  if (process.type !== 'browser') return;
  const canonicalFile = path.join(resolveConfigDir(), `${CONFIG_NAME}.json`);
  try {
    const res = migrateConfigFiles({
      canonicalFile,
      legacyFiles: LEGACY_CONFIG_DIRS.map(({ dir, priority }) => ({
        file: path.join(dir, `${CONFIG_NAME}.json`),
        priority
      }))
    });
    if (res.migrated) {
      console.log(`[store] 已迁移历史配置 → ${canonicalFile}（来源 ${res.source}，${res.keys} 键）`);
    }
  } catch (e) {
    // 迁移失败不阻断启动：规范位置仍会由 electron-store 用默认值建好，
    // 旧文件原样保留，用户可手动恢复。
    console.warn('[store] 历史配置迁移失败（旧文件未改动）：', e && e.message);
  }
}

// 端口自愈：历史版本的设置页端口输入框清空提交会存成 0（renderer `+''` === 0；
// NaN 经 JSON 落盘为 null，同样非法）。加载时把端口键洗回默认值，
// 避免存量脏值流进 app.ini / 防火墙命令 / 各处拼 URL。
const PORT_DEFAULTS = { giteaPort: 3000, sshPort: 2222, pgPort: 5432, githubWebhookPort: 8399 };

let raw = null;
function init() {
  if (raw) return raw;
  maybeMigrate();  // 必须在 new Store 之前：否则 electron-store 会先用默认值建好规范文件
  raw = new Store({ schema, name: CONFIG_NAME, cwd: resolveConfigDir() });
  for (const [k, def] of Object.entries(PORT_DEFAULTS)) {
    const n = Number(raw.get(k));
    if (!Number.isInteger(n) || n < 1 || n > 65535) raw.set(k, def);
  }
  return raw;
}

// 包装：get/set 透明加解密
module.exports = {
  get(k) {
    const r = init();
    const v = r.get(k);
    return secret.unpackIn({ [k]: v })[k];
  },
  set(k, v) {
    const r = init();
    r.set(k, secret.packOut({ [k]: v })[k]);
  },
  // 直接暴露底层 store（用于 store.store 整体读取，IPC config:get 用）
  get store() {
    const r = init();
    return secret.unpackIn(r.store);
  },
  // 暴露 schema：测试/验证脚本要用同样的默认值语义复刻 electron-store
  schema,
  // 显式初始化（main.js 可在启动早期调用，确保迁移在业务逻辑之前完成）
  init,
  // 暴露给单测：给定路径做迁移，不依赖真实 userData
  migrateConfigFiles
};

