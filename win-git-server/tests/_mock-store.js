// tests/_mock-store.js — 极简内存版 store，用于离线测试
const data = {};
// 与 src/main/store.js 的 schema 键保持一致（新增字段时两处同步；导入靠它过滤）
const schema = {
  giteaPort: {}, sshPort: {}, domain: {}, startSshServer: {},
  pgHost: {}, pgPort: {}, pgUser: {}, pgPassword: {}, pgDatabase: {},
  pgBinPath: {}, pgInitialized: {}, pgSuperPassword: {}, bootstrapAt: {},
  repoRoot: {}, lfsPath: {}, attachmentPath: {}, avatarPath: {},
  appName: {}, backupDir: {}, autoBackupCron: {}, pgDumpPath: {},
  giteaWorkPath: {}, pgDataDir: {},
  githubPullMirrorInterval: {}, githubPushMirrorInterval: {},
  githubToken: {}, githubUser: {}, adminUser: {}, adminPassword: {},
  githubOauthClientId: {}, githubOauthClientSecret: {}, githubAuthMode: {},
  githubAppId: {}, githubAppClientId: {}, githubAppClientSecret: {},
  githubAppInstallationId: {}, githubAppPrivateKey: {},
  githubWebhookSecret: {}, githubWebhookPort: {}, githubWebhookEnabled: {}, githubWebhookAutoSync: {},
  adminPasswordHash: {}, tavilyKey: {}, mcpCustomClients: {},
  autoBackupEnabled: {}, autoBackupPreset: {}, autoBackupKeep: {},
  lastAutoBackupAt: {}, lastAutoBackupOk: {},
  backupCopyEnabled: {}, backupCopyPath: {}, backupCopyKeep: {},
  giteaApiToken: {}, installed: {}, installedAt: {},
  giteaInstalledVersion: {}, pgInstalledVersion: {},
  firewallRule: {}, firewallOk: {}, firewallError: {},
  autoStartOnLaunch: {}, autoOpenBrowser: {}, openedBrowserOnce: {},
  firstRunDoneDismissed: {}
};
module.exports = {
  get: (k) => data[k],
  set: (k, v) => { data[k] = v; },
  store: data,
  schema
};
