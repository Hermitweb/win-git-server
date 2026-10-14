<div align="center">

# ⚡ WinGitServer

**Windows 桌面端内网 Git 仓库一站式管理控制台**

[![GitHub release](https://img.shields.io/github/v/release/Hermitweb/win-git-server?include_prereleases&style=flat-square)](https://github.com/Hermitweb/win-git-server/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-0078d4?style=flat-square)](https://github.com/Hermitweb/win-git-server)
[![MCP SDK](https://img.shields.io/badge/MCP%20SDK-1.32.1-blue?style=flat-square)](https://modelcontextprotocol.io)
[![Node](https://img.shields.io/badge/node-%E2%89%A520-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)

**双击 exe 即可在 Windows 上跑起一套完整的内网 Git 服务：原生 GUI、Gitea 引擎、PostgreSQL 元数据、NAS 存储、GitHub 镜像、内置双 MCP。**

</div>

---

## ✨ 这是什么

WinGitServer 是一个 **Electron 桌面应用**，把 [Gitea](https://gitea.io/) 包装成 Windows 平台的一键安装服务。它解决了三个痛点：

| 痛点 | 传统 Web 方案 | WinGitServer |
|---|---|---|
| 启动复杂 | 要懂 Docker / Linux 命令 | 双击 exe，后台自动拉起 |
| 管理员 UI 笨重 | 浏览器里 Gitea 全套菜单 | 重制的精简控制台（8 个页面） |
| 接入 AI 难 | 手动配置 MCP 文件路径 | 一键安装到 Claude / Cursor / Windsurf |

> 开发者日常写代码仍用 VS Code / TortoiseGit 连 `ssh://git@IP:222/...`。
> 桌面应用是给**管理员**用的控制台，不是给开发者日常 commit 用的客户端。

## 🏗️ 架构

```
┌─────────────────────────────────────────────────────┐
│           WinGitServer.exe  (Electron 桌面壳)         │
│  ┌───────────────────────────────────────────────┐  │
│  │   8 个原生窗口页面（不依赖任何前端框架）       │  │
│  │   仪表盘 / 仓库 / 用户 / 镜像 / 存储 /        │  │
│  │   AI 集成 / 备份 / 日志 / 设置                │  │
│  └────────────────┬──────────────────────────────┘  │
│                   │ HTTP @ 127.0.0.1:3000           │
│  ┌────────────────▼──────────────────────────────┐  │
│  │   gitea.exe  （内嵌、后台静默运行）             │  │
│  │   自动生成 app.ini / 自动建库 / 自动迁移镜像   │  │
│  └────────────────┬──────────────────────────────┘  │
│  ┌────────────────▼──────────────────────────────┐  │
│  │   PostgreSQL  （Windows 服务 / 可选便携版）    │  │
│  └───────────────────────────────────────────────┘  │
│                                                       │
│  仓库裸文件 ──→  Z:\  （映射的 NAS SMB 盘）           │
│  LFS / 头像 / 附件 → 同一个 NAS 目录                  │
│  自动备份产物 ──→  本地 + 异地 NAS 副本               │
│                                                       │
│  ┌───────────────────────────────────────────────┐  │
│  │   内置 MCP Server × 2                          │  │
│  │   gitea-mcp  (21 工具) ──┐                    │  │
│  │   toolbox-mcp (4 工具)   ├─→ Claude/Cursor/  │  │
│  │   ELECTRON_RUN_AS_NODE=1 │  Windsurf 一键装  │  │
│  └──────────────────────────┘                    │  │
└─────────────────────────────────────────────────────┘
```

## 📦 快速开始

### 普通用户（仅 Windows）

1. 打开 [Releases 页面](https://github.com/Hermitweb/win-git-server/releases) 下载 `WinGitServer.Setup.1.0.0.exe`
2. 双击安装，按向导走完
3. 首次启动进入「系统设置」填 PostgreSQL 连接 + NAS 路径
4. 点「启动服务」→ 主进程自动跑首启 init（建 admin + 生成 token）→ 拉起 Gitea
5. 在「仓库管理」建库 / 在「AI 集成」装 MCP / 在「备份恢复」配定时任务

### 开发者（自己改代码）

```bash
git clone https://github.com/Hermitweb/win-git-server.git
cd win-git-server
npm install
# 装 PostgreSQL 或解压便携版到 resources/postgresql/
# 下载 gitea.exe 重命名后放到 resources/
npm run dev      # 开发模式（带 DevTools）
npm run build    # 打 NSIS 安装包到 dist/
npm test         # 跑 84 个单元 + 集成测试
```

**环境要求**：
- Node.js 20+
- PostgreSQL 14+（或便携版）
- NAS 已映射 Windows 网络驱动器（推荐 `Z:\`）

## 🎯 功能矩阵

### 8 个 GUI 页面

| 页面 | 作用 | 关键能力 |
|---|---|---|
| 📊 仪表盘 | 仓库/用户/路径/端口速览 | 一键跳转 |
| 📦 仓库管理 | CRUD | 列表、创建、删除、克隆地址 |
| 👥 用户管理 | CRUD | 列表、创建、删除、管理员标记 |
| 🔄 GitHub 镜像 | 双向同步 | pull 镜像、push 镜像 |
| 💾 存储设置 | NAS 路径 | repo/lfs/attachment/avatar 四类 |
| 🤖 AI 集成 | Tavily + MCP | 一键装到 Claude/Cursor/Windsurf |
| 💾 备份恢复 | 手动+定时+异地 | pre-backup snapshot 防回滚失败 |
| 📋 日志 | Gitea 实时输出 | 最近 2000 行 + 自动刷新 |
| ⚙️ 系统设置 | PG/端口/管理员 | 强密码策略 + 自动更新 |

### 内置双 MCP Server（**21 + 4 = 25 工具**）

- **gitea-mcp**（21 工具）：仓库、文件、分支、PR、Issue、协作者、镜像
- **toolbox-mcp**（4 工具）：Tavily 联网搜索、抓网页、读本地文件、列目录

### 备份体系

- **手动备份**：pg_dump + app.ini + 配置 → tar.gz
- **定时备份**：daily / weekly / monthly 三个预设（node-cron）
- **异地副本**：备份后自动复制一份到 NAS 另一目录
- **保留策略**：本地 + NAS 端各自保留 N 份
- **pre-backup snapshot**：恢复旧备份前先 dump 当前库到 `restore-previous-{ts}.tar.gz`，避免新备份也半坏

### 安全特性

- **API 白名单**：`api:call` IPC 只能调白名单里的 Gitea API（GET/POST/DELETE 限定路径）
- **contextIsolation = true / nodeIntegration = false**
- **敏感字段加密**：`WINGIT_ENCRYPT=1` 时用 Electron `safeStorage`（Windows DPAPI）加密 `pgPassword` / `adminPassword` / `giteaApiToken`
- **明文 → 加密自动迁移**：启用环境变量后首次启动自动升级旧配置
- **强密码策略**：≥ 8 位 + 字母 + 数字 + 避开常见弱密码
- **健康检查循环**：30 秒内反复 GET `/api/v1/version`，替代固定 sleep

## 🚀 演示流程

```
1. 安装 ──→ 双击 WinGitServer.Setup.1.0.0.exe
2. 配置 ──→ 填 PG:5432、NAS=Z:\git-data、admin=admin/P@ssw0rd2026
3. 启动 ──→ 主进程:
              ├─ TCP ping PG          [预检]
              ├─ 检测 installed=false  [首次]
              ├─ 调 setup:init         [建 admin + token]
              ├─ spawn gitea.exe       [循环健康检查]
              └─ 写 app.ini           [持久化]
4. 接入 AI ──→ 点「AI 集成」→ 一键装到 Claude Desktop
5. 写代码 ──→ 开发者用 VS Code + git 客户端连 ssh://git@IP:222
6. 备份 ──→ 每天 3:00 自动 tar.gz → 本地 10 份 + NAS 12 份
```

## 🧪 测试 & CI

```bash
npm test
# 84 个测试，0 失败
# ├─ tests/*.test.js          单元测试（50）
# └─ tests/integration/*.test.js  集成测试（34）
```

GitHub Actions (`.github/workflows/ci.yml`) 在每次 push/PR 触发：
1. 装 root 依赖
2. 语法检查主进程 JS
3. 跑 `npm test`
4. 编译两个 MCP Server
5. 上传 MCP build 产物

## 🗂️ 目录结构

```
win-git-server/
├── package.json              # 主项目依赖 + electron-builder
├── LICENSE                   # MIT
├── CHANGELOG.md              # 变更日志
├── README.md                 # 本文件
├── .github/workflows/ci.yml  # CI
├── .gitignore
├── src/
│   ├── main/                 # Electron 主进程（10 个 JS）
│   │   ├── main.js           # 入口 + IPC 路由
│   │   ├── preload.js        # 渲染桥
│   │   ├── gitea.js          # Gitea 进程管理 + 日志缓冲
│   │   ├── store.js          # electron-store 包装
│   │   ├── secret-store.js   # safeStorage 加/解密
│   │   ├── password-policy.js# 密码策略纯函数
│   │   ├── mcp.js            # MCP 配置生成
│   │   ├── backup.js         # 备份/恢复
│   │   ├── scheduler.js      # node-cron 定时
│   │   └── updater.js        # electron-updater
│   ├── renderer/
│   │   └── index.html        # 8 个页面（原生 JS）
│   └── shared/
│       └── api.js            # Gitea OpenAPI 封装
├── mcp-server/               # gitea-mcp (TypeScript, 21 工具)
├── toolbox-mcp/              # toolbox-mcp (TypeScript, 4 工具)
├── resources/                # 放 gitea.exe + postgresql/
└── build/                    # 放 icon.ico
```

## 🛠️ 二次开发

| 模块 | 现状 | 可加功能 |
|---|---|---|
| 仪表盘 | 数字卡片 | 仓库近 7 天提交统计图 |
| 仓库管理 | CRUD | 分支保护 / Webhook / 迁移历史 |
| 用户管理 | CRUD | 组织/团队 / 权限矩阵 / LDAP |
| GitHub 镜像 | 添加 pull/push | 镜像状态监控 / 失败重试 |
| AI 集成 | 一键安装 | 用量统计 / MCP 日志 |
| 日志 | 2000 行缓冲 | 持久化 / 按级别过滤 |
| 系统设置 | 强密码 + updater | 国际化 / 多窗口 |

## 🐛 排错清单

| 症状 | 检查 |
|---|---|
| 启动卡死 | `📋 日志` 页看 Gitea 实时输出；`Z:\git-data` 路径是否存在 |
| API 401 | 卸载 / 重装：清 `%APPDATA%\WinGitServer\wingitserver-config.json` |
| MCP 装不上 | Claude Desktop 是否登录同 GitHub 账号；`%APPDATA%\Claude\claude_desktop_config.json` 权限 |
| 备份失败 | `系统设置 → PG bin 目录` 是否填了 `pg_dump.exe` 所在路径 |

## 📜 许可证

[MIT](LICENSE) — 自由使用、修改、商用。

## 🙏 致谢

- [Gitea](https://gitea.io/) — 轻量自托管 Git 服务
- [Electron](https://www.electronjs.org/) — 桌面壳
- [Model Context Protocol](https://modelcontextprotocol.io) — AI 工具调用协议
- [Tavily](https://tavily.com) — 联网搜索 API
- 所有贡献者（欢迎 PR！）

## 🗺️ Roadmap

- [ ] 国际化（i18n）支持中/英
- [ ] 多窗口支持（每仓库一个 tab）
- [ ] 镜像状态实时面板
- [ ] 内置 PostgreSQL 一键安装向导
- [ ] Gitea 主题切换
- [ ] 自动升级通道（GitHub Releases → electron-updater）
- [ ] e2e 集成测试（需要 Gitea 二进制）

---

<div align="center">

**[⭐ Star](https://github.com/Hermitweb/win-git-server)** · **[📥 Download](https://github.com/Hermitweb/win-git-server/releases)** · **[🐛 Report Bug](https://github.com/Hermitweb/win-git-server/issues)**

Made with ❤️ for Windows teams

</div>
