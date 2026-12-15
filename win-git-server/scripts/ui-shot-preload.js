// scripts/ui-shot-preload.js — 界面走查用的 preload 桩（真实 Electron 环境）
//
// 注意：contextBridge 不能传 Proxy（会报 "An object could not be cloned"），
// 所以这里必须是一个普通对象，方法逐个列出来。
const { contextBridge } = require('electron');

const noop = async () => ({});
const empty = async () => ({});
const bsHandlers = [];

const api = {
  // ===== 服务 =====
  start: async () => ({ ok: true, port: 3000 }),
  stop: async () => ({ ok: true }),
  status: async () => ({ running: true }),
  serviceStatus: async () => ({ ok: true, gitea: { running: true, port: 3000 }, pg: { ok: true, msg: '已连接 127.0.0.1:5432' } }),
  healthCheck: async () => ({
    ok: true, overall: 'warn',
    checks: [
      { key: 'gitea', label: 'Gitea 服务', status: 'ok', detail: '响应正常（12ms）' },
      { key: 'firewall', label: '防火墙', status: 'ok', detail: '入站已放行' },
      { key: 'pg', label: 'PostgreSQL', status: 'ok', detail: '127.0.0.1:5432 在监听' },
      { key: 'disk', label: '磁盘 C:', status: 'warn', detail: '剩余 6.6 GB（4%），低于 10% 建议清理' },
      { key: 'version', label: 'Gitea 版本', status: 'ok', detail: '已安装 1.22.0' },
      { key: 'backup', label: '自动备份', status: 'ok', detail: '未开启（备份恢复页可设置）' },
      { key: 'backupIntegrity', label: '备份可用性', status: 'ok', detail: '最新备份 wgs-20261025-030000.tar.gz 校验通过' },
      { key: 'proc', label: 'Gitea 内存', status: 'ok', detail: 'RSS 86 MB' }
    ]
  }),
  diagReport: async () => ({ ok: true, path: 'C:\\Users\\Admin\\Documents\\wingitserver-diag-20261026.zip' }),
  configExport: async () => ({ ok: true, data: { giteaPort: 3000, sshPort: 2222 } }),
  configImport: async () => ({ ok: true, touched: ['giteaPort'] }),
  cloneUrls: async (fullName) => ({
    ok: true,
    http: 'http://192.168.15.205:3000/' + fullName + '.git',
    ssh: 'ssh://git@192.168.15.205:2222/' + fullName + '.git',
    cred: 'http://gitadmin:***@192.168.15.205:3000/' + fullName + '.git',
    credAvailable: true
  }),
  createToken: async () => ({ ok: true, token: 'gitea-access-token-abc123' }),
  createIssue: async () => ({ ok: true, number: 4 }),
  commentIssue: async () => ({ ok: true }),
  lanIp: async () => '192.168.15.205',
  monitorProc: async () => ({ running: true, pid: 4242, cpu: 2.4, memMB: 86 }),
  getLogs: async () => ({ ok: true, stdout: [], stderr: [] }),
  clearLogs: async () => ({ ok: true }),
  getLogFiles: async () => ({
    ok: true,
    files: [
      { name: 'gitea.log', path: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer\\logs\\gitea.log', size: 524288, mtime: new Date().getTime() / 1000 },
      { name: 'gitea.log.2026-10-26', path: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer\\logs\\gitea.log.2026-10-26', size: 209715, mtime: new Date(Date.now() - 86400000).getTime() / 1000 }
    ]
  }),
  readLogTail: async (name) => ({ ok: true, name, lines: [
    `[INFO] Server started on http://127.0.0.1:3000/`,
    `[INFO] Git version [2.45.0]`,
    `[INFO] API token generated for gitadmin`
  ] }),
  truncateFileLog: async () => ({ ok: true, kept: 2000 }),
  deleteLogFile: async () => ({ ok: true }),
  openLogDir: async () => ({ ok: true }),
  clearLogs: async () => ({ ok: true }),

  // ===== 首次运行引导 =====
  bootstrapCredentials: async () => ({
    adminUser: 'gitadmin', adminPassword: 'K7xQm2Rb9Tn4Vz1',
    pgHost: '127.0.0.1', pgPort: 5432, pgUser: 'gitea', pgDatabase: 'gitea',
    domain: '192.168.15.205', giteaPort: 3000,
    giteaUrl: 'http://192.168.15.205:3000/', lanUrl: 'http://192.168.15.205:3000/',
    localUrl: 'http://127.0.0.1:3000/', firewallOk: true, bootstrapAt: new Date().toISOString()
  }),
  bootstrapPrepare: async () => ({ ok: true }),
  bootstrapFinish: async () => ({ ok: true }),
  // 真实走 renderer 的事件处理逻辑：截图脚本用 __emitBootstrap 触发
  onBootstrapEvent: (cb) => { bsHandlers.push(cb); return () => {}; },
  __emitBootstrap: (event, payload) => { bsHandlers.forEach(cb => { try { cb({ event, payload }); } catch {} }); },

  // ===== Gitea 二进制 =====
  giteaInstallStatus: async () => ({
    installed: true, installedVersion: '1.22.0', defaultVersion: '1.22.0',
    finalPath: 'C:\\Program Files\\WinGitServer\\resources\\gitea.exe',
    finalSize: 215466040, partialSize: 0, backupSize: 0
  }),
  giteaInstallOpenDir: async () => ({ ok: true }),
  giteaInstallDownload: async () => ({ ok: true }),
  giteaInstallUseLocal: async () => ({ ok: true }),
  giteaInstallPick: async () => ({ ok: true }),
  giteaInstallUpgrade: async () => ({ ok: true }),
  giteaInstallRollback: async () => ({ ok: true }),
  giteaInstallDetectVer: async () => ({ ok: true }),
  onGiteaInstallEvent: () => () => {},

  // ===== Gitea 配置 =====
  giteaConfigSchema: async () => ({ ok: true, schema: {} }),
  giteaConfigRead: async () => ({ ok: true, path: '', values: {} }),
  giteaConfigWrite: async () => ({ ok: true }),
  giteaRestart: async () => ({ ok: true }),

  // ===== PostgreSQL =====
  pgInstallStatus: async () => ({
    installed: true, installedVersion: '16.4', defaultVersion: '16.4',
    pgDir: 'C:\\Program Files\\WinGitServer\\resources\\pgsql',
    installedSize: 300000000, pgDataDir: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer\\pgdata'
  }),
  pgInstallOpenDir: async () => ({ ok: true }),
  pgInstallDownload: async () => ({ ok: true }),
  pgInstallInitStart: async () => ({ ok: true }),
  pgInstallPick: async () => ({ ok: true }),
  pgInstallUseLocal: async () => ({ ok: true }),
  onPgInstallEvent: () => () => {},

  // ===== 版本检测 / About =====
  versionCheckAll: async () => ({
    ok: true,
    gitea: { current: '1.22.0', latest: '1.22.0', hasUpdate: false },
    postgres: { current: '16.4', latest: '16.4', hasUpdate: false }
  }),
  about: async () => ({
    ok: true, name: 'WinGitServer', version: '1.2.6', license: 'MIT',
    electronVersion: '30.0.0', chromeVersion: '124', nodeVersion: '20.11',
    platform: 'win32 x64', locale: 'zh-CN', uptime: 3600,
    description: 'Windows 原生图形化代码仓库（Gitea + PG + NAS + GitHub 镜像 + 内置 MCP）',
    repository: 'https://github.com/Hermitweb/win-git-server',
    releases: 'https://github.com/Hermitweb/win-git-server/releases',
    docs: 'https://github.com/Hermitweb/win-git-server#readme',
    issues: 'https://github.com/Hermitweb/win-git-server/issues',
    osVersion: 'Windows 10 · Build 26200 · x64',
    giteaVersion: '1.22.0', giteaInstalled: true, giteaRunning: false,
    pgVersion: '16.4', pgInstalled: true, pgListening: true,
    variant: 'full', installedAt: '2026-01-15T08:00:00.000Z',
    dataDir: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer',
    backupDir: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer\\backups',
    programDir: 'C:\\Program Files\\WinGitServer'
  }),

  // ===== 窗口 / 主题 =====
  winMinimize: async () => ({ ok: true }),
  winToggleMax: async () => ({ ok: true, maximized: false }),
  winClose: async () => ({ ok: true }),
  winIsMaximized: async () => false,
  onMaximizeChanged: () => () => {},
  themeGet: async () => ({ theme: 'dark', shouldUseDark: true }),
  themeSet: async (m) => ({ ok: true, theme: m }),
  onToast: () => () => {},

  // ===== 配置 =====
  getConfig: async () => ({
    installed: true, giteaPort: 3000, sshPort: 2222, domain: '192.168.15.205',
    adminUser: 'gitadmin', adminPassword: 'K7xQm2Rb9Tn4Vz1',
    pgHost: '127.0.0.1', pgPort: 5432, pgUser: 'gitea', pgPassword: 'p4ssw0rd', pgDatabase: 'gitea',
    repoRoot: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer\\data\\repositories',
    lfsPath: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer\\data\\lfs',
    attachmentPath: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer\\data\\attachments',
    avatarPath: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer\\data\\avatars',
    autoBackupEnabled: true, autoBackupPreset: 'weekly', autoBackupKeep: 10,
    startSshServer: true, autoStartOnLaunch: true, autoOpenBrowser: true,
    lastAutoBackupAt: new Date(Date.now() - 86400000 * 2).toISOString(), lastAutoBackupOk: true, mcpReadOnly: false
  }),
  setConfig: async () => ({ ok: true }),
  // 走查桩必须覆盖设置页/日志页/GitHub 页启动路径会用到的全部 API ——
  // 缺一个就是截图里的「window.api.xxx is not a function」红条（v1.2.7 实拍踩过）
  loginItemGet: async () => ({ ok: true, openAtLogin: true }),
  loginItemSet: async () => ({ ok: true }),
  pathsEffective: async () => ({
    ok: true,
    giteaWorkPath: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer',
    pgDataDir: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer\\pgdata',
    defaultGiteaWorkPath: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer',
    defaultPgDataDir: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer\\pgdata',
    giteaRunning: true
  }),
  rendererLogTail: async () => ({ ok: true, file: 'renderer-errors.log', lines: [] }),
  githubWebhookStatus: async () => ({
    ok: true, running: true, enabled: true, autoSync: true, port: 8399,
    url: 'http://192.168.15.205:8399/github/webhook', events: []
  }),
  githubWebhookSave: async () => ({ ok: true, running: true, port: 8399 }),
  // 占位值：仅走查桩用（界面以密码框圆点显示，值本身不出现在任何截图里）
  pgCredentials: async () => ({ ok: true, pgSuperPassword: 'STUB-WALKTHROUGH-PLACEHOLDER' }),
  backupVerify: async () => ({ ok: true, members: 42 }),
  backupCleanup: async () => ({ ok: true, removed: [], freed: 0 }),
  regenToken: async () => ({ ok: true }),

  // ===== Gitea API 透传 =====
  call: async (method, p) => {
    if (p.startsWith('/api/v1/repos/search')) {
      return {
        ok: true,
        data: {
          data: [
            { name: 'frontend', full_name: 'gitadmin/frontend', private: true, archived: false, clone_url: 'http://192.168.15.205:3000/gitadmin/frontend.git', updated_at: '2026-10-22T10:00:00Z' },
            { name: 'backend-api', full_name: 'gitadmin/backend-api', private: true, archived: false, clone_url: 'http://192.168.15.205:3000/gitadmin/backend-api.git', updated_at: '2026-10-21T08:30:00Z' },
            { name: 'legacy-tools', full_name: 'gitadmin/legacy-tools', private: true, archived: true, clone_url: 'http://192.168.15.205:3000/gitadmin/legacy-tools.git', updated_at: '2026-08-02T09:00:00Z', description: '旧脚本集（已归档只读）' }
          ]
        }
      };
    }
    // admin/users：真实 API 返回**数组**（非列表包装对象）
    if (p.startsWith('/api/v1/admin/users')) {
      if (method === 'PUT') {
        // 改角色 / 锁定：回显更新后的用户
        return { ok: true, data: { login: p.split('/').pop(), is_admin: true, login_disabled: false } };
      }
      return {
        ok: true,
        data: [
          { id: 1, login: 'gitadmin', email: 'gitadmin@wingitserver.local', is_admin: true, login_disabled: false, created: '2026-10-20T12:00:00Z' },
          { id: 2, login: 'zhangsan', email: 'zhangsan@example.com', is_admin: false, login_disabled: false, created: '2026-10-22T09:00:00Z' }
        ]
      };
    }
    // 用户下钻：仓库 / 最近活动
    if (p.startsWith('/api/v1/users/')) {
      const who = p.split('/')[3];
      if (p.includes('/repos')) {
        return { ok: true, data: who === 'zhangsan' ? [
          { name: 'site', full_name: 'zhangsan/site', private: true, updated_at: '2026-10-25T08:12:00Z' }
        ] : [
          { name: 'frontend', full_name: 'gitadmin/frontend', private: true, updated_at: '2026-10-22T10:00:00Z' },
          { name: 'backend-api', full_name: 'gitadmin/backend-api', private: true, updated_at: '2026-10-21T08:30:00Z' }
        ] };
      }
      if (p.includes('/actions')) {
        return { ok: true, data: [
          { action_type: 1, created_at: '2026-10-25T08:12:00Z' }
        ] };
      }
    }
    // 全局 Issue / PR（协作面板）
    if (p.startsWith('/api/v1/issues')) {
      return { ok: true, data: {
        data: [
          { number: 3, title: '仪表盘连接地址复制失败', state: 'open', user: { login: 'zhangsan' }, repo: { full_name: 'gitadmin/frontend' } },
          { number: 1, title: '首次登录看不到仓库', state: 'closed', user: { login: 'gitadmin' }, repo: { full_name: 'gitadmin/backend-api' } }
        ]
      } };
    }
    if (p.startsWith('/api/v1/pulls')) {
      return { ok: true, data: {
        data: [
          { number: 5, title: 'feat: 支持局域网 IP 自动探测', state: 'open', merged: false, user: { login: 'zhangsan' }, repo: { full_name: 'gitadmin/frontend' } },
          { number: 2, title: 'fix: 修复 PG 初始化挂起', state: 'closed', merged: true, user: { login: 'gitadmin' }, repo: { full_name: 'gitadmin/backend-api' } }
        ]
      } };
    }
    // 组织与权限
    if (p.startsWith('/api/v1/orgs/')) {
      if (p.includes('/members') && !/\/members\/[^/]+$/.test(p)) {
        return { ok: true, data: [
          { login: 'zhangsan', email: 'zhangsan@example.com', role: 'write' }
        ] };
      }
      return { ok: true, data: {} };
    }
    if (p.startsWith('/api/v1/orgs')) {
      return { ok: true, data: [
        { full_name: 'acme', description: 'Acme 团队' }
      ] };
    }
    // 分支保护规则（branches tab 会先拉这个）
    if (p.includes('/branch_protections')) {
      if (method === 'POST' || method === 'PATCH') return { ok: true, data: { rule_name: 'main', enable_push: false } };
      if (method === 'DELETE') return { ok: true };
      return { ok: true, data: [
        { rule_name: 'main', branch_name: 'main', enable_push: false }
      ] };
    }
    // 仓库详情（Issue / PR / 分支 / 提交）与协作者
    const detailRe = p.match(/^\/api\/v1\/repos\/([^/]+)\/([^/]+)\/(issues|pulls|branches|commits|collaborators)(\/.*)?$/);
    if (detailRe) {
      if (detailRe[3] === 'issues') {
        return { ok: true, data: [
          { number: 3, title: '仪表盘连接地址复制失败', state: 'open', pull_request: null, user: { login: 'zhangsan' } }
        ] };
      }
      if (detailRe[3] === 'pulls') {
        return { ok: true, data: [
          { number: 5, title: 'feat: 支持局域网 IP 自动探测', state: 'open', merged: false, user: { login: 'zhangsan' } }
        ] };
      }
      if (detailRe[3] === 'branches') {
        return { ok: true, data: [
          { name: 'main', protected: true, commit: { message: 'chore: release v1.2.5' } },
          { name: 'dev', protected: false, commit: { message: 'feat: 新仓库详情下钻' } }
        ] };
      }
      if (detailRe[3] === 'commits') {
        return { ok: true, data: [
          { sha: 'a1b2c3d', commit: { message: 'chore: release v1.2.5', author: { name: 'gitadmin', date: '2026-10-24T02:00:00Z' } } }
        ] };
      }
      // collaborators
      return { ok: true, data: [
        { login: 'zhangsan', permissions: { read: true, write: true, admin: false } }
      ] };
    }
    // 镜像同步：admin/repos + push_mirrors
    if (p.startsWith('/api/v1/admin/repos')) {
      return { ok: true, data: { data: [
        { owner: { login: 'gitadmin' }, name: 'frontend', mirror: { remote: 'https://github.com/octocat/frontend.git' }, auto_mirror: false }
      ] } };
    }
    if (p.includes('/push_mirrors')) {
      return { ok: true, data: [
        { remote_address: 'https://x-access-token:ghp_xxx@github.com/octocat/frontend.git', last_update_date: '2026-10-27T08:00:00Z', last_error: '' }
      ] };
    }
    return { ok: true, data: {} };
  },

  // ===== GitHub 账号（走查桩：已登录 + 两个仓库） =====
  githubStatus: async () => ({
    ok: true, loggedIn: true,
    user: { login: 'octocat', name: 'The Octocat', avatarData: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', publicRepos: 2, scopes: ['repo', 'delete_repo'] }
  }),
  githubLogout: async () => ({ ok: true }),
  githubRepos: async () => ({
    ok: true, page: 1, hasMore: false,
    repos: [
      { fullName: 'octocat/win-git-server', name: 'win-git-server', private: false, description: 'Windows 桌面端图形化 Git 仓库', language: 'JavaScript', stars: 12, pushedAt: '2026-10-26T12:00:00Z', htmlUrl: 'https://github.com/octocat/win-git-server', cloneUrl: 'https://github.com/octocat/win-git-server.git', permissions: { push: true, admin: true } },
      { fullName: 'octocat/private-notes', name: 'private-notes', private: true, description: '', language: 'Go', stars: 0, pushedAt: '2026-10-20T08:00:00Z', htmlUrl: 'https://github.com/octocat/private-notes', cloneUrl: 'https://github.com/octocat/private-notes.git', permissions: { push: true, admin: false } }
    ]
  }),
  githubCreateRepo: async () => ({ ok: true }),
  githubDeleteRepo: async () => ({ ok: true }),
  githubMirrorPull: async () => ({ ok: true }),
  githubMirrorPush: async () => ({ ok: true }),
  githubAuthUrl: async () => ({ ok: true, url: '' }),
  githubOpen: async () => ({ ok: true }),

  // ===== MCP =====
  mcpStatus: async () => ({ ok: true, giteaMcpExists: true, toolboxMcpExists: true }),
  mcpConfig: async () => ({ ok: true, config: '{ mcpServers: { gitea: {…}, toolbox: {…} } }' }),
  mcpInstall: async (client) => ({ ok: true, path: String(client).startsWith('custom:') ? 'C:\\ProgramData\\open-webui\\mcp.json' : 'C:\\ProgramData\\…' }),
  mcpTools: async () => ({
    giteaExists: true, toolboxExists: true,
    gitea: [
      { name: 'list_repositories', desc: '列出 Gitea 上所有仓库' },
      { name: 'create_repository', desc: '在 Gitea 上创建一个新的私有仓库' },
      { name: 'list_issues', desc: '列出仓库的 Issue' },
      { name: 'add_push_mirror', desc: '给仓库添加一个 push 镜像目标（通常指向 GitHub）' }
    ],
    toolbox: [
      { name: 'web_search', desc: '联网搜索，返回相关链接和摘要' },
      { name: 'fetch_url', desc: '抓取指定 URL 的正文内容' },
      { name: 'read_local_file', desc: '读取本地文本文件内容' }
    ]
  }),
  mcpClientStatus: async () => ({
    ok: true,
    clients: [
      { client: 'claude', label: 'Claude Desktop', configPath: 'C:\\Users\\Admin\\AppData\\Roaming\\Claude\\claude_desktop_config.json', configExists: true, registered: true, servers: ['gitea', 'toolbox'], format: 'json' },
      { client: 'claude-code', label: 'Claude Code', configPath: 'C:\\Users\\Admin\\.claude.json', configExists: false, registered: false, servers: [], format: 'json' },
      { client: 'cursor', label: 'Cursor', configPath: 'C:\\Users\\Admin\\AppData\\Roaming\\Cursor\\mcp.json', configExists: false, registered: false, servers: [], format: 'json' },
      { client: 'windsurf', label: 'Windsurf', configPath: 'C:\\Users\\Admin\\AppData\\Roaming\\Windsurf\\mcp_config.json', configExists: false, registered: false, servers: [], format: 'json' },
      { client: 'codex', label: 'Codex CLI', configPath: 'C:\\Users\\Admin\\.codex\\config.toml', configExists: true, registered: false, servers: [], format: 'toml' },
      { client: 'gemini', label: 'Gemini CLI', configPath: 'C:\\Users\\Admin\\.gemini\\settings.json', configExists: false, registered: false, servers: [], format: 'json' },
      { client: 'hermes', label: 'Hermes Agent', configPath: 'C:\\Users\\Admin\\.hermes\\config.yaml', configExists: true, registered: true, servers: ['gitea', 'toolbox'], format: 'yaml' },
      { client: 'openclaw', label: 'OpenClaw', configPath: 'C:\\Users\\Admin\\.openclaw\\openclaw.json', configExists: true, registered: false, servers: ['brave-search'], format: 'json5' },
      { client: 'custom:open-webui', label: 'Open WebUI', configPath: 'C:\\ProgramData\\open-webui\\mcp.json', configExists: true, registered: true, servers: ['gitea', 'toolbox'], format: 'json', custom: true }
    ]
  }),
  mcpClients: async () => ({ ok: true, clients: [
    { key: 'claude', label: 'Claude Desktop', format: 'json', path: 'C:\\Users\\Admin\\AppData\\Roaming\\Claude\\claude_desktop_config.json', serverKey: 'mcpServers' },
    { key: 'codex', label: 'Codex CLI', format: 'toml', path: 'C:\\Users\\Admin\\.codex\\config.toml', serverKey: 'mcp_servers' },
    { key: 'hermes', label: 'Hermes Agent', format: 'yaml', path: 'C:\\Users\\Admin\\.hermes\\config.yaml', serverKey: 'mcp_servers' },
    { key: 'openclaw', label: 'OpenClaw', format: 'json5', path: 'C:\\Users\\Admin\\.openclaw\\openclaw.json', serverKey: 'mcp.servers' }
  ] }),
  mcpInstallCustom: async () => ({ ok: true, path: 'C:\\Users\\Admin\\.hermes\\mcp.json' }),
  userChangePassword: async () => ({ ok: true }),
  mcpCustomList: async () => ({ ok: true, clients: [
    { name: 'open-webui', label: 'Open WebUI', filePath: 'C:\\ProgramData\\open-webui\\mcp.json', format: 'json', serverKey: 'mcpServers', configExists: true, installed: true }
  ] }),
  mcpCustomSave: async () => ({ ok: true, name: 'open-webui' }),
  mcpCustomRemove: async () => ({ ok: true }),
  mcpTestTavily: async () => ({ ok: true, sample: 'Gitea - Git out of the box' }),

  // ===== 备份 =====
  backupCreate: async () => ({ ok: true }),
  backupList: async () => ({ ok: true, items: [], dir: '' }),
  backupRestore: async () => ({ ok: true }),
  backupDelete: async () => ({ ok: true }),
  schedulerRunNow: async () => ({ ok: true }),

  // ===== 密码策略 =====
  validatePassword: async () => ({ ok: true }),

  // ===== 自动更新 =====
  updaterCheck: async () => ({ ok: true, hasUpdate: false, version: '1.2.5' }),
  updaterStatus: async () => ({ ok: true, version: '1.2.5', checking: false, hasUpdate: false }),
  updaterDownload: async () => ({ ok: true }),
  updaterInstall: async () => ({ ok: true }),
  onUpdaterEvent: () => () => {},
  onBackupEvent: () => () => {},
  onGiteeEvent: () => () => {},
  onGithubEvent: () => () => {},
  mcpAuditTail: async () => ({ ok: true, path: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer\\logs\\mcp-audit.jsonl', items: [
    { at: new Date(Date.now() - 60000).toISOString(), tool: 'list_repositories', ok: true, args: {} },
    { at: new Date(Date.now() - 120000).toISOString(), tool: 'create_repository', ok: false, readonly: true, args: { name: 'demo', private: true }, error: '[READONLY] 只读模式已开启' },
    { at: new Date(Date.now() - 180000).toISOString(), tool: 'list_pull_mirrors', ok: true, args: {} }
  ] }),
  mcpSetReadOnly: async (on) => ({ ok: true, readonly: !!on }),

  // ===== 托盘 =====
  trayHide: async () => ({ ok: true }),
  trayShow: async () => ({ ok: true }),
  trayIsVisible: async () => ({ visible: true }),
  trayRebuildMenu: async () => ({ ok: true }),
  trayQuit: async () => ({ ok: true }),

  // ===== 系统信息 =====
  winInfo: async () => 'Windows 11 Pro 23H2 (x64) · 16.0 GB',
  winDetail: async () => ({
    version: { build: 22631, name: 'Windows 11 Pro' },
    features: { tls12: true, tls13: true, hasSmb3: true }, notes: []
  }),
  schedulerStatus: async () => ({
    enabled: true, expr: '每周一 02:00', jitterSec: 300, stats: { totalRuns: 12, skipped: 1, missed: 0 }
  }),
  nasCompatibility: async () => ({ warnings: [] }),

  // ===== 存储体检（走查桩） =====
  storagePaths: async () => ({
    ok: true,
    paths: [
      { key: 'repoRoot', label: '仓库根目录', desc: '', path: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer\\data\\repositories', status: 'ok' },
      { key: 'lfsPath', label: 'LFS 路径', desc: '', path: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer\\data\\lfs', status: 'ok' },
      { key: 'attachmentPath', label: '附件路径', desc: '', path: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer\\data\\attachments', status: 'ok' },
      { key: 'avatarPath', label: '头像路径', desc: '', path: 'C:\\Users\\Admin\\AppData\\Roaming\\WinGitServer\\data\\avatars', status: 'ok' }
    ]
  }),
  storageDirSize: async (p) => ({ ok: true, bytes: 157286400, files: 4213, truncated: false }),
  storageDrives: async () => ({
    ok: true,
    drives: [
      { DeviceID: 'C:', Size: 499963497984, FreeSpace: 171798691840 },
      { DeviceID: 'E:', Size: 999650457600, FreeSpace: 429496729600 }
    ],
    paths: [
      { key: 'repoRoot', drive: 'C:' },
      { key: 'lfsPath', drive: 'C:' },
      { key: 'attachmentPath', drive: 'C:' },
      { key: 'avatarPath', drive: 'C:' }
    ]
  }),
  storageOpenDir: async () => ({ ok: true }),

  // ===== 网络 / 防火墙 =====
  networkInfo: async () => ({
    ok: true, lanIp: '192.168.15.205', ipv4List: ['192.168.15.205'], domain: '192.168.15.205',
    giteaPort: 3000, lanUrl: 'http://192.168.15.205:3000/', localUrl: 'http://127.0.0.1:3000/',
    firewall: { rule: 'WinGitServer-HTTP-3000', exists: true, ok: true, error: '' }
  }),
  ensureFirewall: async () => ({ ok: true }),
  removeFirewall: async () => ({ ok: true }),
  openGitea: async () => ({ ok: true }),
  openRepo: async (fullName) => ({ ok: true, url: `http://127.0.0.1:3000/${fullName}` }),

  // ===== 初始化 =====
  init: async () => ({ ok: true }),

  // 平台信息
  platform: 'win32',
  versions: { node: '20.11', chrome: '124', electron: '30.0.0' }
};

contextBridge.exposeInMainWorld('api', api);
void noop; void empty;

