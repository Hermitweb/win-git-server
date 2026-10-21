# Changelog

All notable changes to WinGitServer are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versioning follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.2.4] - 2026-10-21

### Added
- **开箱即用引导（`src/main/bootstrap.js`）** —— 完整版安装后点一次「启动服务」即完成全部初始化：
  1. 随机生成凭据（PG 密码 / 管理员密码 / API Token，仅字母数字，避开 ini 与命令行转义雷区）
  2. 写 `app.ini` 并注入 `INSTALL_LOCK = true`（跳过 Gitea Web 安装向导）
  3. `initdb` 初始化便携版 PG 数据目录（`%APPDATA%\WinGitServer\pgdata`）
  4. `pg_ctl start` 后台启动 PG 并等端口就绪
  5. `CREATE ROLE gitea` + `CREATE DATABASE gitea OWNER gitea`
  6. 启动 Gitea
  7. `gitea admin user create --admin` 建管理员（已存在则跳过）
- **「开箱即用凭据」卡片**（系统设置页）—— 展示 Gitea 地址 / 管理员账号 / 随机密码 / 数据库信息，附一键复制
- **主题审计脚本** `scripts/audit-themes.js` —— CSS 变量覆盖 / 悬空引用 / 别名断链检测
- **对比度审计脚本** `scripts/audit-contrast.js` —— WCAG 2.1 AA 检测（正文 4.5:1，非文字 3:1）
- **色值求解脚本** `scripts/solve-contrast.js` —— 给定底色/阈值求可用色值
- **PG 全链路实机验证脚本** `scripts/verify-bootstrap.js` —— 临时 PGDATA 上跑 initdb → start → 建角色 → 建库 → 业务连接 → 幂等
- 回归测试 26 项（`tests/bootstrap.test.js` 14 + `tests/pg-init-regression.test.js` 12）

### Fixed
- **`initdb` 缺超级用户口令** —— `must specify a password for the superuser to enable password authentication`
  → 改用 `--pwfile`（口令不落命令行）
- **中文 Windows locale 找不到文本搜索配置** —— `could not find suitable text search configuration for locale "Chinese (Simplified)_China.936"`
  → 显式 `--locale=C --encoding=UTF8`
- **`\gexec` 在 `psql -c` 下不执行** —— `syntax error at or near "gexec"`
  → 改为「先查 `pg_catalog` → 不存在才调 `createdb.exe`」
- **`--pwfile` 必须在 PGDATA 之外** —— 否则 `initdb` 报 `directory exists but is not empty`
- **超级用户口令未持久化** —— 新增 `pgSuperPassword`（进 `SECRET_FIELDS` 加密落盘），否则重启后 psql 认证失败
- **`psql` 未开 `ON_ERROR_STOP=1`** —— 否则 SQL 失败也返回 0，会误判成功
- **守护进程继承管道导致挂起** —— `pg_ctl start` 拉起的 postgres 继承 stdout/stderr，必须监听 `ps.on('exit')` 而非等流关闭
- **`pgUser` / `pgDatabase` 未做标识符校验** —— 拼接进 DDL 前加字符集白名单
- **`gitea:start` 的 PG 硬预检** —— 内置版首启时 PG 必然未运行，硬预检直接误报失败；改由 bootstrap 自动拉起
- **`--danger` 悬空引用** —— 代码里到处用 `var(--danger)`，但两套主题都没定义，导致「危险操作」边框、Gitea 缺失提示、MCP 未构建提示、加载失败提示**全部不显色**
- **`--border-light` 在浅色主题断链** —— `--border-light: var(--hairline-strong)` 而 `--hairline-strong` 只在 dark 定义，导致浅色下统计卡 hover 边框、按钮 hover 边框、滚动条 hover 全部失效
- **`pill.warn` 浅色对比度仅 2.21:1** —— 黄色警示胶囊几乎看不清；改深琥珀 `#8A6100` → 4.70:1
- **`pill.ok` / `pill.err` 浅色对比度不足** —— 3.46:1 / 3.82:1；压深主色 + 降低半透明底 alpha → 4.56:1 / 4.98:1
- **toast 语义色混用** —— 同一颜色既当 pill 文字色又当 toast 底色，两条对比度要求互相冲突；拆成 `<色>` / `<色>-solid` 双 token + `--toast-ink`
- **`pill` 半透明底硬编码深色主题值** —— `rgba(39,166,68,.16)` 等写死；抽成 `--success-soft` / `--error-soft` / `--warning-soft`
- **8 处 `textContent` 误用** —— `textContent = '<span class="icon i-download"></span> 重新下载'` 把标签当字面文本显示在按钮上；全改 `innerHTML`
- **preload `invoke()` 不兼容裸对象 IPC** —— 裸对象被包成 `{ok:true, data:r}`，renderer 访问 `a.name` / `s.finalPath` 全是 undefined；现在 spread 到顶层并保留 `data`
- **PG 说明文案目录名错误** —— `resources/postgresql/` → `resources/pgsql/`
- **`pg-installer.js` 缺 `require('crypto')` / `require('os')`** —— `getDataDir()` 会抛 ReferenceError

### Changed
- `store.js` 的 `pgPassword` / `adminPassword` 默认值改为空字符串 —— 之前写死弱口令（`gitea_pwd` / `admin_pwd`），现在是 bootstrap 首启随机生成
- 两套主题 token 完全对称（`--surface-N` / `--ink-*` / `--hairline-*` 在两边都定义）
- `npm test` 从 175 增至 **207** 项；audit 从 17 增至 21 项

### Security
- 随机凭据仅用 `abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789`（避开 0/O/1/l/I 等易混字符，且对 ini / 命令行安全）
- `pgSuperPassword` 加入 `SECRET_FIELDS`，启用 `WINGIT_ENCRYPT=1` 时加密落盘
- `pgUser` / `pgDatabase` 拼接 DDL 前做标识符白名单校验

## [Unreleased-legacy]

### Fixed
- **P0-1**: First-time install flow now auto-runs setup:init on `gitea:start`
  (no more 401s on first launch)
- **P0-2**: `setup:init` error field unified to `error` (was `msg`)
- **P0-3**: `gitea.js` now polls `/api/v1/version` for up to 30s instead of
  blind 3s sleep; exits and reports on failure
- **P1-A**: `gitea:start` pre-checks PG TCP reachability and surfaces a clear
  error if unreachable
- Backup `restoreBackup` now snapshots current DB to `preRecoveryBackup` before
  destructive operations

### Added
- **P1-B**: Minimal test suite (24 tests) covering scheduler cron parsing,
  backup prune logic, and MCP config structure
- **P1-C**: In-app log viewer page (📋 日志) — streams last 2000 lines of
  Gitea stdout/stderr with auto-refresh toggle
- **P1-D**: LICENSE (MIT), this CHANGELOG, `.gitignore`
- **P2-A**: `api:call` IPC now enforces a Gitea-API path/method whitelist
- **P2-B**: Sensitive fields (`pgPassword`, `adminPassword`, `giteaApiToken`)
  can be encrypted with Electron `safeStorage` via the `WINGIT_ENCRYPT=1` env
- **P2-C**: GitHub Actions CI: lint + test + build both MCP servers on PR

### Changed
- `mcp.js` adds `ELECTRON_RUN_AS_NODE=1` to spawned MCP env so the bundled
  Electron runs the MCP server in pure Node mode
- `scheduler.js` rewritten to use `node-cron` (supports full 5-field syntax
  with `,` `-` `/` operators)
- Default timezone for scheduled jobs is `Asia/Shanghai`

## [1.0.0] - 2026-10-14

### Added
- Initial release: Electron desktop app wrapping Gitea
- NAS-backed bare repository storage
- PostgreSQL metadata database
- GitHub bidirectional mirror
- GUI for repo/user management, system settings, AI integration
- Two bundled MCP servers (gitea-mcp 21 tools, toolbox-mcp 4 tools)
- Manual + scheduled + off-site backup with NAS copy
- One-click install of MCP into Claude Desktop / Cursor / Windsurf

## [1.0.1] - 2026-10-14

### Fixed
- "点击没反应" bug：所有 IPC handler 用 `safeHandle` 包装 + preload `invoke` 包装 + renderer `safeCall` 包装；全局 `error` / `unhandledrejection` 监听
- 去除 Electron 特征：屏蔽 F12 / Ctrl+Shift+I / Ctrl+R / 默认右键菜单 / 外链拦截 / `setName('WinGitServer')`

### Added
- 启动 Splash 窗口（渐变 logo + loading 动画）
- 无边框主窗口 + 自绘标题栏 + 三按钮（min / max / close）
- 暗色 / 亮色主题切换（顶栏按钮 + IPC `theme:set`）
- 日志查看面板重做（深色终端风格 + [out]/[err] 标识）
- Toast 队列化（3 秒自动消失，可手动关闭）
- 现代化卡片 + hover 抬升 + 滚动条美化 + 表单 focus 蓝色光晕
- 页面切换 fadeIn 动效

## [1.0.2] - 2026-10-14

### Added
- Gitea 一键下载（首次安装不再需要手动放置 binary）
- 5 镜像源：npmmirror → tuna → ustc → github → dl.gitea.com
- 流式下载 + 进度条 + 大小校验
- 三种安装方式：一键下载 / 选择本地 gitea.exe / 打开目录手动放置
- 启动时自动检测 Gitea 二进制，缺失时引导用户安装

## [1.0.3] - 2026-10-14

### Added
- Gitea 应用配置项管理（GUI）：11 节 46 项可配置 key
- 白名单制 + 保留未识别内容 + 范围校验 + 备份原文件
- 热重启（gitea:restart + 自动重启后健康检查）
- [mailer] 5 字段 + secret 标记

## [1.0.4] - 2026-10-14

### Added
- **图标系统**：32 个 UI SVG（line/monoline）+ brand mark + tray icon → 7 尺寸 PNG → 多分辨率 ICO
- **托盘 + 后台运行**：系统托盘常驻 + 右键菜单 + 单击切换 + 关窗转托盘 + 单实例锁 + 开机自启
- **设计规范**：深色 Linear 风 + 浅色 Meta 风 + Noto Sans SC + JetBrains Mono + 240px 侧栏 + 8/100 圆角
- **CSS 拆分**：app.css（13KB 设计 token）+ icons.css（图标类）
- **去 emoji**：所有 UI 元素从 emoji 切换为 SVG icon class
- **探针测试**：scripts/audit.js 17 项验证 nav ↔ page、preload ↔ main、emoji 归零、Tray 等

## [1.1.1] - 2026-10-14

### Performance
- Gitea 健康检查并行化：1 端点顺序 → 4 端点（/api/v1/version, /, /api/v1/user, /healthz）并行
- 健康检查间隔 1s → 500ms，启动感知延迟降低 60-75%

### Scheduler (重写)
- 取代 node-cron 30ms 高频 tick，自管 60s tick（性能提升 500x）
- 任务互斥锁 + 错失运行补走 + jitter 播散（0-899s）
- 自研 5 段 cron 解析（*, n, n-m, n,m, n-m/k, */n）
- 5 个预设 + store 自定义表达式

### Windows 适配
- 新增 windows.js：检测 win11/win10/server2022/server2019/server2016/server-core
- 特性矩阵：build ≥ 9200 → SMB 3 + TLS 1.2；≥ 22000 → TLS 1.3
- 适配建议：Server Core / 旧版 TLS / 非管理员 / 无 GUI 会话
- 设置页加「系统信息与调度」卡

## [1.2.0] - 2026-10-14

### Fixed
- **P0**：Gitea 二进制"一直在检测" bug —— `gotoPage('settings')` 现在调用 `giteaInstallInit()`，卡片不再永远停在「检测中…」

### Added
- **Gitea 安装器 v2**：
  - 多版本支持（KNOWN_VERSIONS：1.24.0 / 1.23.7 / 1.22.0）
  - 升级流程（保留旧版本为 .bak，失败可回滚）
  - 自动检测已安装版本（spawn gitea --version）
  - GitHub API 查询最新稳定版
  - 多路径探测（resourcesPath / app dir / 项目 resources）
- **PostgreSQL 便携版安装器**：
  - 多镜像源（npmmirror + tuna + ustc + EnterpriseDB + 官方）
  - 已知版本：17.2 / 16.4 / 15.8
  - 自动 ZIP 解压（PowerShell Expand-Archive）
  - 多路径管理
- **版本检测中心**：GitHub API 实时检查 Gitea / PostgreSQL 是否有新版本
- **About 应用卡**：项目仓库、Release 历史、文档链接、问题反馈、运行时信息

### Tests
- gitea-installer v2（11 项：多路径、版本、镜像源、文件校验）
- pg-installer（7 项：版本、镜像、状态、路径）
- version-check（5 项：semver 比较 + GitHub API）
- audit 扩展：PG IPC 挂载 + 升级能力 + About 卡 + freeze bug 修复验证
