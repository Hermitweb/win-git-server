// tests/_mock-store.js — 极简内存版 store，用于离线测试
// 与 src/main/store.js 的 schema 键保持一致（新增字段时两处同步）；
// get 对未设置的键回填 schema 默认值，贴近 electron-store 真实语义。
const os = require('os');
const path = require('path');
const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const DEFAULT_DATA_DIR = path.join(APPDATA, 'WinGitServer', 'data');

const data = {};
// 与 src/main/store.js 的 schema 键保持一致（新增字段时两处同步；导入靠它过滤）
const schema = {
  // 基础
  giteaPort: { type: 'number', default: 3000 },
  sshPort: { type: 'number', default: 2222 },
  domain: { type: 'string', default: '' },
  startSshServer: { type: 'boolean', default: true },
  // PostgreSQL
  pgHost: { type: 'string', default: '127.0.0.1' },
  pgPort: { type: 'number', default: 5432 },
  pgUser: { type: 'string', default: 'gitea' },
  pgPassword: { type: 'string', default: '' },
  pgDatabase: { type: 'string', default: 'gitea' },
  pgBinPath: { type: 'string', default: '' },
  pgInitialized: { type: 'boolean', default: false },
  pgSuperPassword: { type: 'string', default: '' },
  bootstrapAt: { type: 'string', default: '' },
  // 仓库存储
  repoRoot: { type: 'string', default: path.join(DEFAULT_DATA_DIR, 'repositories') },
  lfsPath: { type: 'string', default: path.join(DEFAULT_DATA_DIR, 'lfs') },
  attachmentPath: { type: 'string', default: path.join(DEFAULT_DATA_DIR, 'attachments') },
  avatarPath: { type: 'string', default: path.join(DEFAULT_DATA_DIR, 'avatars') },
  // Gitea 站点
  appName: { type: 'string', default: 'WinGitServer' },
  backupDir: { type: 'string', default: '' },
  autoBackupCron: { type: 'string', default: '' },
  backupEncrypt: { type: 'boolean', default: false },
  backupPassphrase: { type: 'string', default: '' },
  pgDumpPath: { type: 'string', default: '' },
  giteaWorkPath: { type: 'string', default: '' },
  pgDataDir: { type: 'string', default: '' },
  // 镜像
  githubPullMirrorInterval: { type: 'string', default: '10m' },
  githubPushMirrorInterval: { type: 'string', default: '8h' },
  // 出网代理（兜底）：非空时注入 Gitea 进程 env，让内部 git clone 走代理
  gitProxyUrl: { type: 'string', default: '' },
  // GitHub 接入
  githubToken: { type: 'string', default: '' },
  githubUser: { type: 'string', default: '' },
  githubOauthClientId: { type: 'string', default: '' },
  githubOauthClientSecret: { type: 'string', default: '' },
  githubAuthMode: { type: 'string', default: 'pat' },
  githubAppId: { type: 'string', default: '' },
  githubAppClientId: { type: 'string', default: '' },
  githubAppClientSecret: { type: 'string', default: '' },
  githubAppInstallationId: { type: 'string', default: '' },
  githubAppPrivateKey: { type: 'string', default: '' },
  githubWebhookSecret: { type: 'string', default: '' },
  githubWebhookPort: { type: 'number', default: 8399 },
  githubWebhookEnabled: { type: 'boolean', default: false },
  githubWebhookAutoSync: { type: 'boolean', default: true },
  giteePullMirrorInterval: { type: 'string', default: '10m' },
  giteePushMirrorInterval: { type: 'string', default: '8h' },
  giteeToken: { type: 'string', default: '' },
  giteeUser: { type: 'string', default: '' },
  giteeOauthClientId: { type: 'string', default: '' },
  giteeOauthClientSecret: { type: 'string', default: '' },
  // 管理员
  adminUser: { type: 'string', default: 'gitadmin' },
  adminPassword: { type: 'string', default: '' },
  adminPasswordHash: { type: 'string', default: '' },
  // 其他集成
  tavilyKey: { type: 'string', default: '' },
  mcpCustomClients: { type: 'object', default: {} },
  mcpReadOnly: { type: 'boolean', default: false },
  // 自动备份
  autoBackupEnabled: { type: 'boolean', default: false },
  autoBackupPreset: { type: 'string', default: 'weekly' },
  autoBackupKeep: { type: 'number', default: 10 },
  lastAutoBackupAt: { type: 'string', default: '' },
  lastAutoBackupOk: { type: 'boolean', default: false },
  lastAutoBackupError: { type: 'string', default: '' },
  backupCopyEnabled: { type: 'boolean', default: false },
  backupCopyPath: { type: 'string', default: 'Z:\\backup\\gitea' },
  backupCopyKeep: { type: 'number', default: 12 },
  // 运行状态
  giteaApiToken: { type: 'string', default: '' },
  installed: { type: 'boolean', default: false },
  installedAt: { type: 'string', default: '' },
  giteaInstalledVersion: { type: 'string', default: '' },
  pgInstalledVersion: { type: 'string', default: '' },
  firewallRule: { type: 'string', default: '' },
  firewallOk: { type: 'boolean', default: false },
  firewallError: { type: 'string', default: '' },
  // 首启行为
  autoStartOnLaunch: { type: 'boolean', default: true },
  autoOpenBrowser: { type: 'boolean', default: true },
  openedBrowserOnce: { type: 'boolean', default: false },
  firstRunDoneDismissed: { type: 'boolean', default: false }
};

module.exports = {
  // 未设置的键返回 schema 默认值（electron-store 语义）；显式 set 过的值优先
  get: (k) => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : (schema[k] ? schema[k].default : undefined)),
  set: (k, v) => { data[k] = v; },
  store: data,
  schema
};

