// 本地配置存储：PG 连接、NAS 路径、GitHub Token、Gitea 端口
// 敏感字段（pgPassword / adminPassword / giteaApiToken）在
// WINGIT_ENCRYPT=1 时通过 Electron safeStorage 加密存盘
const Store = require('electron-store');
const secret = require('./secret-store');

const schema = {
  // 基础
  giteaPort:      { type: 'number', default: 3000 },
  sshPort:        { type: 'number', default: 222 },
  domain:         { type: 'string', default: '127.0.0.1' },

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

  // 仓库存储（NAS 路径）
  repoRoot:       { type: 'string', default: 'Z:\\git-data\\repositories' },
  lfsPath:        { type: 'string', default: 'Z:\\git-data\\lfs' },
  attachmentPath: { type: 'string', default: 'Z:\\git-data\\attachments' },
  avatarPath:     { type: 'string', default: 'Z:\\git-data\\avatars' },

  // GitHub 镜像
  githubToken:    { type: 'string', default: '' },
  githubUser:     { type: 'string', default: '' },

  // 管理员
  adminUser:      { type: 'string', default: 'admin' },
  // 同上：留空 → 首启随机生成
  adminPassword:  { type: 'string', default: '' },

  // Tavily API Key
  tavilyKey:      { type: 'string', default: '' },

  // 自动备份
  autoBackupEnabled: { type: 'boolean', default: false },
  autoBackupPreset:  { type: 'string', default: 'weekly' },
  autoBackupKeep:    { type: 'number', default: 10 },
  lastAutoBackupAt:  { type: 'string', default: '' },
  lastAutoBackupOk:  { type: 'boolean', default: false },

  // 备份异地副本
  backupCopyEnabled: { type: 'boolean', default: false },
  backupCopyPath:   { type: 'string', default: 'Z:\\backup\\gitea' },
  backupCopyKeep:   { type: 'number', default: 12 },

  // 运行状态
  giteaApiToken:  { type: 'string', default: '' },
  installed:      { type: 'boolean', default: false }
};

const raw = new Store({ schema, name: 'wingitserver-config' });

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
  }
};
