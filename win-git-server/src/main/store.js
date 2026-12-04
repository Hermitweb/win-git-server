// 本地配置存储：PG 连接、NAS 路径、GitHub Token、Gitea 端口
// 敏感字段（pgPassword / adminPassword / giteaApiToken）在
// WINGIT_ENCRYPT=1 时通过 Electron safeStorage 加密存盘
const Store = require('electron-store');
const secret = require('./secret-store');
const path = require('path');

// 默认数据目录：放本机 AppData，任何机器都必然可写、可建目录。
// 之前默认是 Z:\git-data\... —— 绝大多数机器没有 Z 盘，
// Gitea 起不来 / 建不了仓库，"装完即用"直接变成"装完报错"。
const APPDATA = process.env.APPDATA || process.env.USERPROFILE || 'C:\\';
const DEFAULT_DATA_DIR = path.join(APPDATA, 'WinGitServer', 'data');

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
  // 自定义备份 cron（5 段表达式）；非空时优先于 autoBackupPreset（scheduler.resolveExpr）
  autoBackupCron: { type: 'string', default: '' },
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

const raw = new Store({ schema, name: 'wingitserver-config' });

// 端口自愈：历史版本的设置页端口输入框清空提交会存成 0（renderer `+''` === 0；
// NaN 经 JSON 落盘为 null，同样非法）。加载时把端口键洗回默认值，
// 避免存量脏值流进 app.ini / 防火墙命令 / 各处拼 URL。
const PORT_DEFAULTS = { giteaPort: 3000, sshPort: 2222, pgPort: 5432, githubWebhookPort: 8399 };
for (const [k, def] of Object.entries(PORT_DEFAULTS)) {
  const n = Number(raw.get(k));
  if (!Number.isInteger(n) || n < 1 || n > 65535) raw.set(k, def);
}

// 包装：get/set 透明加解密
module.exports = {
  get(k) {
    const v = raw.get(k);
    return secret.unpackIn({ [k]: v })[k];
  },
  set(k, v) {
    raw.set(k, secret.packOut({ [k]: v })[k]);
  },
  // 直接暴露底层 store（用于 store.store 整体读取，IPC config:get 用）
  get store() {
    return secret.unpackIn(raw.store);
  },
  // 暴露 schema：测试/验证脚本要用同样的默认值语义复刻 electron-store
  schema
};
