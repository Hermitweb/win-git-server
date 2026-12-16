# Changelog

All notable changes to WinGitServer are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versioning follows
[Semantic Versioning](https://semver.org/).

## [1.4.8] - 2026-12-16

### Fixed —— GitHub 登录在弱网 / SSL 抖动下失败

- **现象**：点「官方授权」或粘贴 Token 登录时偶发失败（「网络错误」「请求 GitHub 超时」），
  而同一令牌用其他工具验证是有效的；间隔几分钟再试又好了。
- **根因**：跨境链路 / 企业代理下 TLS 握手偶发失败（实测多次
  `SSL connection could not be established`），而 `ghReq` 与设备码请求都是**单次尝试**，
  一次抖动就整体失败。
- **修复**：
  - `ghReq`（登录、状态、仓库列表等全部 GitHub API 调用）网络失败自动重试 3 次
    （500ms / 1000ms 退避）；4xx 不重试（凭据问题重试无用）。
  - 设备码申请（`/login/device/code`）同样重试 3 次，错误文案标明「已重试 3 次」。
  - 轮询阶段（`/login/oauth/access_token`）原本就会跳过抖动继续轮询，保持不变。
- **新增回归测试**：前两次 SSL 失败、第三次成功 → 登录成功；持续失败 → 恰好重试 3 次后报错。

### 核验
- 全量回归 **367 tests / 366 passed / 1 skipped**；audit 60 + undef 全过。
- 实测：应用内 10 次 `githubStatus` 全部 fresh；设备码申请与取消均正常。
## [1.4.7] - 2026-12-16

### Added —— 备份加密 / 敏感提示 / 轮换清单

- **加密备份（AES-256-GCM）**：`backupEncrypt` 开启后，新备份用口令加密为
  `*.tar.gz.enc`（scrypt 派生密钥 + GCM 认证加密），明文原文件删除；
  恢复 / 校验时输入同一口令，口令错误或文件被篡改会明确失败且不产出半截明文。
  口令存 secret-store（safeStorage 加密落盘），不随备份导出。
- **敏感内容提示**：`create_backup` 返回 `sensitive=true`，UI 提示
  「备份含凭据（app.ini 口令 / SECRET_KEY / 数据库内容），请加密存放或开启加密备份」。
- **密钥轮换清单**：「备份恢复」页新增可一键复制的轮换清单
  （PAT / Gitea Token / PG 口令 / SSH 私钥 / cloudflared / .env / OAuth Secret）。
- **MCP**：`create_backup` 说明补充 sensitive/encrypted；`verify_backup` 新增
  `passphrase` 参数，未传且备份加密时返回 `needsPassphrase=true`。
- **运维脚本**：`docs/ops/acl-tighten.ps1` —— 收紧共享存储 ACL（默认演练，
  `-Apply` 才执行，执行前自动备份当前 ACL）。

### 核验
- 全量回归 **365 tests / 364 passed / 1 skipped**；audit 60 + undef 全过。
- 新增 `tests/backup-crypto.test.js`：加密往返、错误口令、篡改检测、空口令拒绝。
## [1.4.6] - 2026-12-16

### Fixed —— LFS 404 / 服务重启卡死 / 布尔值写反

- **LFS 端点一直 404**：`LFS_START_SERVER` 被写在 `[lfs]` 段，而 Gitea 只从
  `[server]` 读取（与 `INTERNAL_TOKEN` 同类的「放错段就静默失效」坑）。
  - 配置 schema 改为 `server.LFS_START_SERVER`，配置页归到「服务器」组；
  - `writeAppIni` 把旧值从 `[lfs] START_SERVER` 迁移到 `[server]` 并删除残留键；
  - 修正一条把错误位置锁死的旧测试。
- **布尔字符串写反**：`formatValue` 对字符串 `'false'` 按真值处理，会写成 `true`。
  `writeAppIni` 的 `START_SSH_SERVER` 正是用 `cond ? 'true' : 'false'` 传字符串——
  关闭 SSH 后 app.ini 仍写 `true`。现已按 `true/1/yes` 判定。
- **`service_restart` 卡死 300s**：控制 API 同步等待「停 PG + 起 Gitea + 健康检查」
  （最长 120s）才响应，MCP 工具一直挂起。现改为**受理即返回** `202 accepted`，
  重启在后台执行并带 180s 看门狗；调用方用 `service_status` 轮询。并发重启只跑一次。

### 核验
- 全量回归 **361 tests / 360 passed / 1 skipped**；audit 60 + undef + MCP 契约全过。
- 新增用例：`[server] LFS_START_SERVER` 迁移与 `[lfs]` 残留清除、`startSshServer=false` 落盘为 false。
## [1.4.5] - 2026-12-16

### Fixed —— TOML 客户端重复接入产生重复表头（严重）

- **问题**：`mergeTomlServers` 只把 `[mcp_servers.gitea]` / `[mcp_servers.toolbox]`
  当作「本应用写入的段」替换，漏掉了子表 `[mcp_servers.gitea.env]` /
  `[mcp_servers.toolbox.env]`。对 Codex CLI 等 TOML 客户端**重复点「一键接入」**
  会残留旧 env 段并与新段叠加，产生重复表头 —— TOML 非法，客户端整份配置解析失败。
- **修复**：用 `/^(gitea|toolbox)(\.|$)/` 匹配，主表与全部子表一并替换；
  其他 server 段保持不动。
- **回归测试**：`tests/mcp-config.test.js` 新增「连续接入两次不得产生重复表头」
  （已验证该用例在旧实现下必然失败）。

### 核验
- 全量回归 **359 tests / 358 passed / 1 skipped**；audit 60 全过。
## [1.4.4] - 2026-12-16

### Fixed —— 失效配置检测（1.4.3 的补充）

- 1.4.3 的 `stalePathsIn` 正则未考虑配置文件里的**转义写法**：JSON / TOML 中的
  Windows 路径实际是 `E:\\old\\...\\index.js`（双反斜杠），导致 1.4.2 写入的错误路径
  未被识别，「客户端接入状态」仍显示「已接入」而客户端实际无法启动 MCP。
- 修复：分隔符允许一个或多个 `\` / `/`，匹配后把 `\\` 还原为 `\` 再探测存在性。
  现在 1.4.2 接入过的客户端会正确显示「配置已失效（入口文件不存在），请重新接入」。
- 新增用例：`tests/mcp-path.test.js` 覆盖转义路径识别与正确路径不误报。

### 核验
- 全量回归 **358 tests / 357 passed / 1 skipped**；audit 60 + undef 全过。
## [1.4.3] - 2026-12-16

### Fixed —— 内置 MCP 入口路径（严重）

- **打包后的 MCP 入口路径错误**：1.4.1 起 `extraResources` 把 MCP 子项目整体复制为
  `resources/mcp/<name>/build/index.js`（自包含 ESM 包），但 `mcpServersRoot()`
  仍返回平铺的 `resources/mcp/<name>/index.js`。后果：
  1. 「AI 集成」页误报 **未构建（npm run build:mcp）**，工具数显示 `-`；
  2. 一键接入写入客户端的配置指向**不存在的文件**，AI 客户端无法启动 MCP。
  现在按「先新后旧」探测：存在 `build/index.js` 用它，否则回退旧版平铺布局。
- **失效配置检测**：客户端配置里若写死了已不存在的 MCP 入口路径（1.4.2 写入的错误路径、
  或安装目录被移动），「客户端接入状态」会显示红色「配置已失效（入口文件不存在），请重新接入」，
  重新点「一键接入」即覆盖修正。

### 核验
- 全量回归 **357 tests / 356 passed / 1 skipped**；audit 60 + undef 全过。
- 新增 `tests/mcp-path.test.js`：用真实临时目录分别验证新布局 / 旧布局 / 均缺失三种情况。
## [1.4.2] - 2026-12-16

### Added —— AI 与人工双视角完善

**内置 MCP（gitea-mcp）44 → 51 工具 + 2 资源**
- 新增镜像工具：`list_push_mirrors`、`list_pull_mirrors`（含 synced 判定，能看出
  「从未克隆成功」的镜像）、`sync_mirror_now`（立即同步）、`remove_push_mirror`；
  `add_push_mirror` 支持 interval / sync_on_commit / 远端认证。
- 新增 Release 工具：`list_releases`、`create_release`。
- 新增 `search_repositories`。
- **只读安全模式**：`WGS_MCP_READONLY=1` 时拦截全部写/破坏性工具（31 个），
  返回可操作提示——适合「先给 AI 只读」的场景。
- **MCP 资源**：`wgs://repos`、`wgs://status`，AI 免调工具直接读取上下文。
- **调用审计**：每次工具调用追加写 `logs/mcp-audit.jsonl`（password / token 自动脱敏）。

**AI 集成页**
- 新增「AI 安全与可观测」卡片：只读模式开关 + 最近 100 次 MCP 调用记录表。

### Fixed —— MCP 镜像工具（实测修复）
- `list_mirrors` / `add_push_mirror` 调用了不存在的 `/mirrors` 端点（Gitea 返回 404），
  改为 `/push_mirrors`；`list_mirrors` 保留为兼容别名。
- `create_pull_mirror` 调用 `/api/v1/repos/{owner}/migrate`（405），
  改为 `/api/v1/repos/migrate`。
- 克隆在网络层中断时（大仓库超时 / 网络抖动），错误信息现在给出可操作下一步：
  先用 `list_pull_mirrors` 看 `empty`，再 `sync_mirror_now` 重试或等 cron 自动重试。
- `create_pull_mirror` 的 `mirror_interval` 默认值对齐产品默认 10m（原 8h）。

### Changed —— 登录体验
- Gitee：私人令牌（PAT）提为「推荐」主面板（零配置，粘贴即登录）；
  OAuth2 降为「高级」并折叠，展开后才见 Client ID/Secret 与回调地址，并补充端口 3881 占用提示。
- Gitee：PAT 登录改为行内状态行 + 按钮加载态；宽松格式校验（拦截含空格/过短），
  生成令牌时提示勾选 `projects` 权限。
- GitHub：PAT 面板同样新增行内状态行，与 Gitee 对齐。

### 核验
- 全量回归 **354 tests / 353 passed / 1 skipped**；audit 60 + undef + html-assign + contrast 全过。
- MCP 协议实测：51 工具 / 2 资源 / 只读拦截生效 / 审计落盘。
- 应用内更新实测：v1.4.1 安装版通过「检查更新 → 下载 → 安装并重启」静默升级到 v1.4.2。
## [1.4.1] - 2026-12-15

### Fixed —— 应用内更新 / 健康体检 / PG 自启

- **应用内更新改为静默安装**：`updater.install()` 原先调 `quitAndInstall(false, true)`，
  第一个参数 `isSilent=false` 使 electron-updater 不给 NSIS 安装器加 `/S`；而本项目
  `nsis.oneClick=false`（允许改安装目录），非静默安装会弹出交互式向导，用户下载完更新
  还得再走一遍安装流程。改为 `quitAndInstall(true, true)`：静默安装 + 安装完自动拉起，
  `--updated` 模式下 NSIS 沿用注册表里的原安装目录。
- **控制 API 体检假警报**：健康页第 9 项原先只看 `control-addr.get()`（进程内变量），
  体检跑在独立进程/诊断子进程时恒为空，把「控制 API 正常在服务」误报成「未就绪」。
  新增 `control-addr.probe(token)`：先验本进程地址，失败再按 `CONTROL_PORT + fallbacks`
  扫描 `/status`，只认 HTTP 200 且 JSON `ok:true`；仍能如实区分真不可用（超时/401）。
- **PG 残留 postmaster.pid 导致无法自启**：PG 被强杀/崩溃后 `pgdata` 残留
  `postmaster.pid`，`pg_ctl start` 报 `another server might be running` 拒绝启动，
  自动备份因此永久失败（健康页长期「上次备份失败」）。新增 `clearStalePidFile()`：
  读 pid 文件首行 PID 用 `process.kill(pid,0)` 探测存活，已死即删除；活进程保留。
  `pg_ctl start` 失败后清 stale pid 再重试一次。
- **内置 MCP 打包缺依赖**：`extraResources` 原先只复制 `mcp-server/build` 与
  `toolbox-mcp/build`，打包后 `resources/mcp/*/index.js` 找不到 `package.json` 的
  `type: module`（ESM 报 `Cannot use import statement outside a module`），也解析不到
  `@modelcontextprotocol/sdk` / `zod`，内置 MCP 无法启动。改为按整个子目录复制并
  filter `build/**`、`package.json`、`node_modules/**`。

### Changed —— 生命周期清理

- `updater.init()` 的 6h 周期检查与启动检查定时器改为持有句柄，新增 `updater.stop()`，
  在 `will-quit` 时清理（也修复了单测因定时器未清而挂住进程）。

### 核验

- 全量回归 **348 tests / 347 passed / 1 skipped / 0 failed**。
- 端到端体检（独立进程）9 项全绿：`OVERALL=ok`。
- 内置 MCP 经 stdio 实测：建仓 / 写文件 / 建分支 / 开 PR / 评审 / 合并 / Issue 全链路通过。
## [1.4.0] - 2026-12-05

### Added —— Gitea 能力扩展 / 批量操作 / 镜像增强

- **Release 管理**（仓库详情新 tab）：列表 + 新建/编辑/删除 + 附件下载。附件走独立 IPC
  （`api:call` 是纯 JSON 通道带不了二进制），主进程改写为回环地址后交系统浏览器。
- **代码浏览**（仓库详情新 tab「文件」）：目录导航 + 面包屑 + 分支切换 + 目录内过滤 +
  文本文件查看；二进制/超大文件兜底；拒 `..` 防目录穿越。只用 `contents`（`git/trees` 500 不可靠）。
- **软件包（Packages）**：owner 作用域包浏览 + 删除（后按场景隐藏入口，函数保留）。
- **Actions 轻量开关**：`[actions] ENABLEED` 配置项 + 说明卡（act_runner + 容器运行时依赖如实标注）。
- **批量操作**：仓库管理 / GitHub 镜像 / Gitee 镜像三表勾选 + 动作条 + 顺序执行器
  （批量删除/改可见性/归档、批量拉取/推送），批量删除固定确认词防误删。
- **镜像增强**：云端镜像页本地镜像检测 + 本地↔云端一致性比对 + 拉取阶段进度
  （Gitea migrate 同步无进度端点，做阶段式轮询）。
- **出网代理兜底**：`gitProxyUrl` 配置，非空时注入 Gitea 进程 env，让内部 git clone 走代理。
- **Gitee 镜像板块**：与 GitHub 对等（PAT/OAuth2 + 双向镜像）。
- **Issue/PR 页三分类**：本地库 / GitHub / Gitee。
- 仓库表格「本地位置」一键打开所在目录（Gitea 裸库 `repo:openLocal`）。

### Changed

- 隐藏「成员与权限」「软件包」入口（页面与函数保留，个人内网库场景用不上）。
- GitHub 镜像板块禁止删除项目（防误删云端源）。
- 仓库操作列「本地位置」收进「更多」菜单（修操作列溢出/边距）。

### Fixed

- **代码浏览白名单拒绝**：`contents/?ref=` 不被白名单匹配（`[^?]*$` 被 `?ref=` 挡住），
  改为 `contents\/?[^?]*(\?.*)?`；空仓库给友好提示而非「加载失败」。
- **镜像拉取超时**：migrate 请求 15s → 5min（同步克隆易超），不再误报 timeout。
- **Gitee slimRepo**：缺失 `clone_url`/`html_url` 时用 `full_name` 回退构造（修镜像拉取报缺地址）。
- **Gitee OAuth**：浏览器未弹出时不再静默卡死。
- **useLocalFile**：跨卷 `moveSync` 导致的 EPERM（stash 目录改到与目标同卷）。

## [1.3.1] - 2026-12-05

### Fixed —— 升级后首次初始化认证失败（P0，v1.3.0 升级回归）

- **从旧版升级到 v1.3.0 后启动报 `password authentication failed for user "postgres"`**
  （P0，阻塞所有升级用户）。根因：配置迁移守卫写成「规范位置已有非空配置就跳过」，
  而升级时规范位置可能已被 electron-store 用 schema 默认值 / 一次失败的首启写成
  「有 keys 但 `installed=false`」的半成品——守卫据此误判跳过，真实历史配置
  （`installed=true` + 与既有 pgdata 匹配的凭据）没搬过来；app 误判「从未安装」重新
  首次初始化，`ensureSecrets` 生成全套新凭据，撞上旧 pgdata 的口令 → 认证失败。
  改为：只有规范位置有**真实安装证据**（`installed` / `pgInitialized` 为 true）才跳过；
  否则用完整 legacy 配置覆盖。**自愈**：受影响用户升级到本版后，迁移会把仍未被改动、
  完好保留的 legacy 配置恢复回来（迁移跳过时从未改名/删除旧文件）。
- 回归 **398/398 → 399/399**；新增迁移回归用例（半成品 canonical 用真实 legacy 覆盖）。

## [1.3.0] - 2026-12-04

### Added —— 应用内更新 / 非交互会话 / 备份诊断

- **应用内更新走通**：应用内即可检查更新 → 下载 → 重启完成安装（electron-updater +
  GitHub provider）。启动 15 秒后自动检查一次（此前只有 6 小时定时器、启动从不检查），
  之后每 6 小时一次；更新状态（有新版 / 已下载 / 检查中）跨界面刷新恢复按钮态，
  下载完成后重开界面「安装并重启」不再回到禁用。
- **缺更新配置优雅降级**：免安装（`--dir`）构建不带 `app-update.yml`，此前会弹
  「更新失败 ENOENT」；现识别为「此构建不支持应用内更新」的友好提示而非报错。
- **非交互会话（无桌面）适配**：以 Windows 服务 / SSH / 计划任务启动时自动跳过托盘
  与窗口，IPC、调度、自动更新、控制 API、Gitea 后台任务照常运行（`WGS_HEADLESS=1`
  可强制；`SESSIONNAME=Services` 自动识别；GUI 失败不再中断后台启动链路）。

### Fixed —— 备份诊断 + 配置错位（含数据迁移）

- **自动备份失败不再留空包**：备份中途失败（如 pg_dump 出错）此前会残留一个 0 字节
  tar.gz 被当成「最新备份」，既误导健康页又污染备份列表；现失败即清理残留文件。
- **备份失败原因可诊断**：失败原因落盘（此前只 `console.error`，界面「看日志页」是
  死路——日志页是 Gitea 日志、不含备份错误）；健康页区分「未开启 / 从未备份 / 成功 /
  失败」四态，失败直接显示真实原因。
- **修复配置文件散落多目录**：`app.setPath('userData')` 原跑在一堆 `require` 之后，
  配置按 Electron 默认路径散落到 `win-git-server` / `Electron` / `electron-store-nodejs`
  三处，真实数据（含 pg 密码）在非规范位置。现改为惰性初始化 + 把 `setPath` 提前，
  配置统一落到 `Roaming/WinGitServer/`；历史散落配置自动**择优迁移**（含 pg 密码的
  优先）、**幂等不覆盖**、**可回退**（原文件保留 `.bak`），且仅在真实主进程执行。

## [1.2.9] - 2026-12-01

### Added —— 操作流程傻瓜化（一键到底 + 明确反馈）

- **恢复备份一键到底**：恢复过程每一步（停服务 → 快照 → 解压 → 重建库 →
  恢复配置）实时显示在顶部过程提示行；恢复成功后自动走与「启动服务」相同
  的链路重启服务，不再要求手动点「启动服务」。
- **「服务未运行」全局横幅**：服务停止时任何页面顶部出现横幅 + 「一键启动
  服务」，点一下即恢复；运行中自动隐藏，× 只关闭本会话。
- **首启挂死修复 + 组件缺失引导**：lite 变体 / 关闭自动初始化时首启卡片不再
  永远停在「正在自动初始化…」；缺 Gitea 二进制时卡片直接给出「一键下载并
  自动完成初始化」按钮。点「启动服务」遇到组件缺失也会自动跳到安装卡并开始
  下载，下载 / 选择本地 exe 完成后自动接续完整启动链路——一次点击全程到底。
- **字段级内联校验**：仓库 / 用户 / 组织 / GitHub 建仓 / 推送镜像 / Webhook
  端口 / 系统设置端口等表单出错时红框高亮出问题的字段、字段下方显示原因并
  自动聚焦，输入即清错；PAT 登录提前校验 ghp_/gho_/github_pat_ 前缀，
  不用等网络验证才发现格式错了。
- **GitHub 拉取 / 推送防重复点击**：行内按钮进行中变「拉取中… / 推送中…」，
  完成后自动刷新镜像同步状态。
- **Webhook 随机 Secret 一键生成**：不再需要自己发明 secret，生成即填入 +
  复制，粘贴到 GitHub 侧保存即可；GitHub 建仓默认勾选「初始化 README」
  （避免空仓库克隆报错）。
- **首启完成卡「不再显示」**：点过之后持久隐藏（此前每次重启都会回来，与
  卡片自述的「之后不再出现」矛盾）；凭据仍在「系统设置 → 开箱即用凭据」。
- **端口漂移主动告知**：HTTP 端口被占用自动改端口时（原为静默）toast 明确
  提示旧端口 → 新端口，提醒把新克隆地址发给同事。
- **备份过程步骤反馈**：立即备份时「导出数据库 → 打包归档 → NAS 异地副本」
  每一步实时显示（大数据量不再像卡死）；数据目录迁移同样给出阶段提示。
- **数据目录迁移一键化**：服务运行中点迁移不再直接被拒绝——自动执行
  「停止服务 → 迁移 → 完成后自动重启」，失败时明确告知服务处于停止状态
  及恢复方式（原流程是死胡同：要求用户自己先停服）。
- **服务状态轻轮询**：每 10 秒探测一次（托盘隐藏时跳过），崩溃 / 被外部
  停止时状态点与「服务未运行」横幅及时出现，不必等用户切换页面。
- **建仓即给克隆地址**：创建仓库成功后自动复制 HTTP 克隆地址到剪贴板并
  toast 展示，省去再打开详情页找复制按钮。
- **密码 / Token 明文切换**：创建用户密码、GitHub PAT、管理员密码三个
  输入框新增「显示 / 隐藏」按钮，盲输口令可当场核对（输错不再靠猜）。
- **空状态带一键出路**：仪表盘「最近仓库」与仓库页空表在服务未启动时内嵌
  「一键启动」按钮；备份 / GitHub 仓库空表给出下一步指引文案，哪里空了
  就在哪里给答案。
- **自动备份一键开启**：备份页新增「一键开启推荐配置」——每天凌晨 3 点、
  保留最近 10 份，点一下即启用，不必先理解频率 / cron / 保留份数等概念
  （想细调随时再改表单）。
- **备份 / 恢复前自动拉起 PostgreSQL**：服务整体停止时点「开始备份」或
  「恢复」不再收到难懂的 psql connection refused——先探测端口，没跑就
  自动启动 PG（步骤事件同步显示），启动失败给出去「PostgreSQL」页排查
  的人话指引。
- **「立即跑一次」防误导**：上一份备份还在执行时不再显示空泛的
  「执行失败：」，明确提示「已跳过，等当前备份完成即可」；执行期间按钮
  进入忙碌态防连点。
- **失败提示带下一步**：启动失败时过程提示行改述「打开日志页可看 Gitea
  实时输出定位原因」（粘性提示，不会被空闲摘要立刻覆盖）；Gitea 下载
  全部镜像失败时状态行明确给出「选择本地 gitea.exe」这条现成出路。
- **创建用户即发给同事**：创建成功后初始密码自动复制到剪贴板，toast 带
  登录地址（http://IP:端口）——「建号 → 发同事」一步完成。
- **Webhook 设置入口写进卡片**：提示直达 GitHub 仓库 / 组织的
  Settings → Webhooks 路径，Payload URL / Secret / Content type 三项
  逐一对号入座，不用自己去翻 GitHub 文档。

### Added —— 控制面板全量可编辑化 · 第二轮（消除剩余特殊豁免）

上一轮留了几处「特殊豁免」（只读展示 / 硬编码默认值），本轮全部落地：

- **Gitea 工作目录 / PG 数据目录可迁移**：系统设置 → 服务与凭据新增「数据目录」卡
  （`giteaWorkPath` / `pgDataDir`，默认仍为 AppData）。迁移走专用流程：
  对应服务停止后才允许搬，Gitea 侧搬 app.ini / custom / logs / data / .ssh，
  PG 侧整目录搬 pgdata；目标已有同名文件跳过并提示，绝不覆盖。
  应用自己的配置 json / 默认备份目录仍留在 AppData。About 卡与「打开目录」
  按钮全部跟随运行时生效值。
- **Gitea 配置页 store 驱动键开放编辑（双向联动）**：DOMAIN / SSH_DOMAIN /
  HTTP_PORT / SSH_PORT / SSH_LISTEN_PORT / START_SSH_SERVER / APP_NAME /
  repository.ROOT / lfs.PATH / attachment.PATH / picture.AVATAR_UPLOAD_PATH
  去掉 readOnly，保存时经 `extractStoreSync` 反向同步进 store（系统设置 /
  存储设置页自动跟随）；SSH 对外端口与监听端口强制一致，端口范围主进程
  硬校验，校验不过不落盘。store 仍是唯一事实来源（启动时强制重写 app.ini）。
- **镜像默认同步间隔可配置**：`githubPullMirrorInterval`（默认 10m）/
  `githubPushMirrorInterval`（默认 8h），GitHub 镜像页可改并保存；新建
  拉取 / 推送镜像（含 GitHub 一键镜像）生效；仓库详情镜像 tab 也新增
  「添加推送镜像」表单（间隔默认取配置值）。
- **开机自启进设置页**：应用与系统新增下拉（读写系统登录项 `--hidden`），
  与托盘菜单同一份状态。
- **凭据全量可见可复制**：凭据卡新增 API Token 行（显示 / 复制 / 重新生成）；
  PG 状态卡新增 postgres 超级密码行（显示 / 复制），手工 psql 运维不再要翻配置文件。
- **仓库 Topics 可编辑**：编辑仓库面板新增 Topics 输入（PUT 整体替换，
  逗号分隔）；Issue 行新增「编辑标题」（PATCH）。
- **自定义备份 cron 主进程校验**：`scheduler.validateCron`（非法表达式会
  「静默永不触发」，config:set 直接拒收）。

防回归：`STORE_KEY_SYNC` / `extractStoreSync` / `validateCron` / 工作目录
覆盖写均有单测；352/352 全绿，`verify:e2e` 全链路（含幂等）通过。

### Added —— 控制面板全量可编辑化（部署后无需再改源码）

只读配置 → 可编辑、受限操作 → 面板内闭环：

- **备份目录**（原硬编码 AppData）：备份页可改到任意盘 / NAS，保存即生效
  （手动 / 定时备份与清理全部跟随，旧目录文件不动）；新增「打开目录」。
- **站点名称**（app.ini 顶层 APP_NAME，原写死 WinGitServer）：系统设置 →
  应用与系统新增输入框，重启 Gitea 生效。
- **自定义备份计划**：备份频率新增「自定义（cron 表达式）」，5 段表达式
  （`autoBackupCron`，此前该键 scheduler 已在读但 schema 缺失、UI 无入口），
  保存后调度器立即按新计划重载。
- **pg_dump 工具路径**：PostgreSQL 页新增卡（手动指定 / 文件选择 / 恢复自动
  探测），备份与恢复立即使用。
- **API Token 轮换**：凭据卡新增「重新生成 API Token」（CLI 重新生成并立即
  换用，无需重启服务）；泄漏 / 401 自救不再需要重装。
- **HTTPS / 反代支持**：Gitea 配置页新增 `[server] PROTOCOL / ROOT_URL /
  CERT_FILE / KEY_FILE`；ROOT_URL 自定义后不再被启动模板改写（自动模式下仍
  跟随 IP/端口变化）。
- **Gitea 配置页修复「改了又被打回」**：writeAppIni 键分两层——store 驱动键
  每次启动强制同步；其余键 fill-if-absent（新增 `applyIniFill`），配置页编辑
  永久生效。store 驱动键（DOMAIN/端口/SSH/APP_NAME/LFS PATH）标只读并注明
  管理页；INSTALL_LOCK / SECRET_KEY 放开（前者解锁会重进 Gitea 安装向导、
  后者轮换后全员重新登录，均有醒目警告 + 一键生成密钥按钮）。
- **LFS 配置键归位**：`LFS_START_SERVER / MAX_FILE_SIZE / LOCKS_PERSISTENT_
  POLLING` 从无效的 [server] 段迁到 Gitea 实际读取的 [lfs] 段；新增
  [repository] 节（默认分支 / 默认可见性 / 仓库上限 / 禁 HTTP Git 等）。
- **运营操作面板内闭环**（白名单 + UI）：新建 / 合并 PR；Issue 评论编辑 /
  删除；仓库 Webhook 测试 / 启停；组织编辑（描述 / 可见性）；推送镜像编辑
  （间隔 / 地址，凭据掩码不动即保留）；拉取镜像间隔下拉；用户资料编辑
  （邮箱 / 全名）。

防回归：`tests/app-ini-merge.test.js`（模板合并语义）+ gitea-config /
backup-prune 新用例；349/349 全绿，`verify:e2e` 全链路（含幂等）通过。

### Fixed —— 「异步错误：prompt() is and will not be supported」

- **真凶**：渲染端有 3 处在用 `window.prompt`（转移仓库二次确认 / 用户改密 /
  Gitea 版本升级），而 **Electron 的 Chromium 直接不支持 `prompt()`** —— 一调用
  就抛未处理错误，被渲染端错误持久化落进
  `%APPDATA%/WinGitServer/logs/renderer-errors.log`（实机日志里正是
  `at giteaInstallUpgrade (renderer.js:2893)`）。
- **修复**：新增应用内文本输入弹窗 `#textAsk`（`askText({title, desc,
  defaultValue})` → Promise；Esc 取消 resolve null，回车 / 确定提交，输入框
  自动聚焦并全选），三处调用点全部改走 `askText`，语义与原 `prompt` 等价
  （取消 → null，空白 → falsy 判断不变）。
- **防复发**：`scripts/audit.js` 新增门禁 —— 渲染端源码（注释 / 字符串已剔除）
  出现任何裸 `prompt(` 调用即测试失败；弹窗节点与 `askText` 缺失也判失败。
- **验证**：dev 构建 CDP 实测 5 条路径（回车提交 / 输入框内 Esc / 按钮焦点
  Esc / 取消按钮 / 默认值预填）全部按预期 resolve，3 处旧调用点确认清零；
  312/312 全绿。

### 界面细节 —— 筛选/搜索输入框统一为带放大镜 + 一键清空的 `.search-box`

- 仓库管理「按名称筛选」、Issue/PR「按标题/仓库筛选」、GitHub 镜像「按名称
  筛选」三处裸 `<input>` 统一包进 `.search-box`：左侧放大镜图标、聚焦态与
  表单输入一致（主色描边 + 柔光）；**有内容时右侧出现 ✕ 一键清空**
  （纯 CSS `:has(input:not(:placeholder-shown))` 显隐，✕ 带 `pointer-events`
  不挡输入），点 ✕ 立即清空并刷新列表。
- Ctrl+K 全局搜索弹窗同规格：放大镜 + 输入有值时出现 ✕，清空后聚焦回输入
  框并回到「输入开始搜索…」空态（renderer.js 两处接线：input 事件同步
  显隐、click 清空）。
- `scripts/audit.js` 新增门禁：三处筛选框必须是 `.search-box` 结构、全局
  搜索必须接 `.search-clear`、CSS 的 `:has` 显隐规则不得缺失。310/310。

### Fixed —— 切页黑屏第四批反馈：`page-users` 缺闭合标签，10 个页面全部嵌套其中

- **真凶定位**（CDP 实机复现）：`index.html` 里 `#page-users` 的 `</div>` 在
  v1.2.6 新增页面时**漏写了一个**，浏览器容错解析把后续的
  `page-issues / page-permissions / page-mirrorStatus / page-mirror /
  page-storage / page-giteaCfg / page-ai / page-backup / page-logs /
  page-settings` 全嵌套进了 `#page-users` 内部。切到「用户管理」以外的任意
  页时，父级 `#page-users` 是 `display:none` → 10 个子页 `offsetWidth/Height`
  全为 0，**视觉上就是内容区一片黑**（`opacity:1`、DOM 齐全、零报错 ——
  与前三批黑屏症状完全相同，但根因是 HTML 嵌套而非 CSS 动画）。
  只有仪表盘 / 仓库管理 / 用户管理（三者是 `.content` 直接子元素）能出内容。
- **修复**：补上缺失的 `</div>`（13 个 `.page` 全部回到 `.content` 直接子
  级），HTML 注释写明事故与禁令。
- **防复发**：`scripts/audit.js` 新增 2 条门禁 ——
  ① `index.html` 逐行 div 配平（净闭合数 ≥ 0 且无提前闭合行）；
  ② 所有 `.page` 必须落在同一嵌套深度（嵌套进其它 `.page` 即测试失败）。
  用旧版 HEAD 的 HTML 跑新门禁：立即报出 10 个嵌套页；修复后 309/309 全绿。
- **验证**：dev 模式 CDP 走一遍 13 页 —— 全部 `rootVisible:true`、
  `opacity:1`、正文内容正常（截图：Issue/PR 页表格与空态文案完整可见）。

### Fixed —— 系统性评审修复（数据正确性 / 健壮性 / 一致性）

三路并行审计（生命周期与安装器 / 数据备份调度 / 渲染层与 IPC 契约）+ 逐条读码核验，
其中 3 项为 P0：

- **恢复备份必然失败**：`DROP/CREATE DATABASE` 用业务号 `gitea` 执行，而该角色只有
  `LOGIN`、无 `CREATEDB`（PG 语义：非 CREATEDB 不得建库），`CREATE` 必然
  `permission denied` —— 恢复从未成功过，且数据库已被 `DROP` 成半空。改走超级用户
  `postgres` + `pgSuperPassword`，先 `pg_terminate_backend` 踢掉占用连接；失败时用
  恢复前快照自动反向回滚，UI 如实告知回滚结果与「服务已停止，请手动启动」。
- **自动备份开关形同虚设**：`resolveExpr` 只读 `preset` / `cron`，从不读
  `autoBackupEnabled`，而 preset 默认 `weekly` —— 界面显示「未开启」、后台每周照跑，
  用户手动关掉也照跑。开关提为调度第一道闸。
- **改 PG 连接参数后起不来**：`initDataAndStart` 快路径（dataDir 存在 + 端口开放）
  直接 `return`，跳过建角色 / 建库 / 改密；设置页改过 `pgUser` / `pgDatabase` /
  `pgPassword` 就报 `role does not exist` / 认证失败。抽出幂等 `syncRoleAndDb`，
  快路径与首次初始化共用。
- **备份同秒同名静默覆盖 + 无互斥**：手动备份 / 恢复前快照 / 定时任务同秒触发会互相
  覆盖（文件名撞名追加 `-1/-2`）；互斥原先只在 `scheduler.runOnce`，`createBackup`
  本身无锁 —— 锁下沉到模块级队列，恢复内层调用不走锁避免自锁。
- **备份校验不看 SQL 本体**：只列成员名 + MANIFEST，半截 / 空 dump 也判「完整」，
  等恢复时才发现不可用。改为流式校验 `gitea-db.sql` 含 `PostgreSQL database dump` 头。
- **token scope 无效**：Gitea 1.22 的 `AccessTokenScope.parse()` 只认 `all` /
  `public-only` / `read:*` / `write:*`，旧名 `repo` / `issues` / `projects` /
  `orgs` / `admin:gitea` 不在白名单，会让整次建 token 直接失败
  （`invalid access token scope`）。默认改 `all`（与 bootstrap 的 `--scopes all`
  一致），并删掉不是 Gitea 字段的 `scopes_exist`。
- **升级失败留空库**：`upgradeTo` 第 5 步失败时不停新实例、不搬回旧数据目录，
  Gitea 会连到新空库「正常启动」，用户以为数据还在。现在先停新实例再把旧目录搬回来
  （新目录先挪开留活口），并提示尽快恢复升级前 dump。
- **解压非原子**：原先先 `rmSync` 旧 `pgsql` 再 rename，中间失败等于把用户唯一的 PG
  删了（须重下 180MB）。改为旧目录先改名、失败可还原。
- **恢复的配置被覆盖**：`writeAppIni` 会用 store 里的旧域名 / 端口整片覆盖恢复出来的
  app.ini，出现「恢复了但域名/端口没变」。改为按备份同步安全的连接 / 站点键；存储路径
  不进白名单（旧备份里的 NAS 路径可能已不存在，同步过来会把仓库指向空目录）。
- **单个加密字段损坏拖垮全部配置读取**：`unpackIn` 逐字段捕获，坏字段置空并告警，
  不再让 `store.get` 在任意调用点抛错。
- **gitea 启停无互斥**：托盘 / 渲染端 / 首启自动拉起 / 恢复后自启可并发跑两遍
  `prepareBackend` 并 spawn 两个 `gitea.exe` 抢端口。`start` / `stopAll` / `restart`
  共用 promise 队列。
- **子进程无超时**：`runGiteaAdmin`（首启卡片永久停在「正在创建管理员账号…」）、
  `stopPgServer`（升级 / 停服永久卡住）补超时；initdb 失败残留含 `PG_VERSION` 的
  残目录会让 `pg_ctl` 永远起不来，改为失败即清。
- **镜像回退 EBUSY / 版本号不符**：多镜像源复用同一 `.partial`，上一次的文件流没关干净
  会让下一个源 `createWriteStream` 在 Windows 上 EBUSY；`rollback` 只 copy 文件不回写
  版本号，「检查更新」会永远报无更新。
- **克隆地址 domain 未规范化**（误填协议 / 端口会拼出 `http://http://x:3000/...`）；
  `findPgDump` 未判 `process.resourcesPath`，裸 Node 下抛 `TypeError`。
- **cron 语义偏离标准**：`dow` 支持 `7`=周日；`dom` 与 `dow` 同时受限时取 OR
  （原 AND 使 `0 3 1 * 1` 变成「1 号且周一」，几乎永不触发）。
- **渲染层数据正确性**：评论面板重复 ID 串台（B 的评论发成 A 的）；代际守卫漏
  `insertAdjacentHTML`（快速切 tab 串内容）；全局 Issue/PR 新端点探测失败被永久缓存
  （服务起来后仍走旧版 60 次串行聚合）；用户仓库可见性误用 `license`；仓库列表拉取
  失败被当空态；存储体检失败永久 loading；备份按钮无 in-flight 预检且与 `svcBusy`
  混淆；IP 变化提示注释写「每 60s」实际只探一次；创建类操作双击产生重复对象。
- **健康体检校验的是最旧备份**（`listBackups` 为 mtime 倒序却取了末尾）。
- **app.ini 非原子写**（断电 / 磁盘满会截断）改为临时文件 + rename。
- **版本检测硬编码 17.2 且探测函数恒返回 null**，改为取 `pg-installer.KNOWN_VERSIONS`
  队首，与实际可下载列表同源。
- **控制端口 3875 无回退**：被占用时回退 3876–3880，真实地址经新增 `control-addr`
  回写给 MCP 配置（原先 mcp 硬编码 3875，回退后特权工具只报连接失败）；绑定失败
  明确报「未启用」；体检新增「本机控制 API」项。
- **windows 版本探测阻塞主进程**：`execSync`（注册表 + `net session`，最多 5s）改异步
  `execFile` + `warm()` 预热；`detect()` 保留同步契约与缓存身份，不再阻塞首次 IPC。
- **CI lint 盲区**：只查 `src/main`，`renderer.js`（5000+ 行、不被任何测试 import）
  没有语法门禁 —— 扩到 `src` 全量。
- **性能**：旧版 Gitea 的 Issue/PR 聚合改 6 路并发（原 30 仓 × 多态 = 60 次串行 IPC）；
  用户页统计改 8 路并发（原 50×2 串行）；CPU 曲线上限按 `os.cpus().length`
  （原硬编码 8 核）。

### Security / Robustness

- `shared/api.js` 的 `addPushMirror` 收了 token 却不用、还打已废弃的 `/mirrors` 端点
  （死代码 + 调用陷阱），改为 `/push_mirrors` 并透传凭据。
- `store` 端口自愈补 `githubWebhookPort`；`pg-installer` 建角色 / 建库的口令与标识符
  统一转义（口令含 `'` 不再让 SQL 语法出错）。
- 备份文件名的 SQL 标识符 / 字面量统一转义，防设置页传入异常值。
- 两处经核验为误报并已在代码注明：`isPortFree` 绑 `0.0.0.0` 与 Gitea 未配
  `HTTP_ADDR` 时的默认值一致（刻意）；`diag-report` 的「长度」取自 `store.get`
  解密后的明文长度。

### Tests

- 375/375 → **394/394 通过**；新增 `tests/scheduler-enable`、`tests/control-addr`、
  `tests/token-scope`、`tests/gitea-installer-regression`，扩充 `pg-init-regression`
  （PG-13/14/15）与 `windows`；`audit-contrast` 40/40、`audit-themes`、`audit-undef` 全绿。
- 真实 PG 16.4 临时实例复现「恢复必失败」根因，并验证 `terminate_backend` / `DROP` /
  `CREATE` 的修复语义。

### Docs

- 新增 `docs/releases/v1.2.9.md` 发布说明归档。

## [1.2.8] - 2026-11-21

### Changed —— 玻璃拟态 UI 全面重构 + 实机走查修复

- **玻璃拟态设计系统**：浅蓝渐变画布 + 光晕装饰层、半透明玻璃卡片（blur + 高光边 +
  品牌蓝柔影）、胶囊按钮、渐变选中导航、数据看板「图标 + 标题 + 数值」三段式。
  浅色为主档，深色为深空玻璃变体；双主题 token 对称（61 项），WCAG 对比度 40 项全过。
- **实机走查修复**：仓库列表克隆地址自适应截断（修复操作列裁切）；空态文案按服务
  状态分支；启动入口收敛为页头唯一入口；切页复位滚动位置；启动屏恢复原版动画。

### Added —— AI 可达性（MCP 21 → 44 工具）+ PG 升级入口

- **本机控制 API**（127.0.0.1:3875 + Bearer Token，仅回环）：服务启停 / 备份创建与
  校验 / 存储路径只读；恢复 / 删除等破坏性操作刻意不开放给 AI。
- **gitea-mcp 新增 23 工具**：管理员用户 CRUD、仓库设置（改名/描述/可见性/归档）、
  Issue / PR 生命周期（关闭/重开/编辑）、组织与成员（团队自动创建）、pull 镜像、
  8 个本机控制工具。全部 44 工具真实 stdio 会话实测，401 未授权验证通过。
- **PG 升级入口**：版本下拉（17.2 / 16.4 / 15.8）+ 全自动迁移流程
  （自动备份 → 停服 → 换二进制 → 旧数据目录保留 → 新 initdb → 提示恢复）。

### Fixed

- **存储体检界面假死**：dirSize 同步遍历阻塞主进程事件循环改逐项 await；
  pg-installer 全量同步递归改 60s 缓存 + 异步限量刷新。
- **目录 / 文件选择**：7 个路径输入框 + 3 个文件选择按钮统一系统选择对话框
  （folder 图标按钮）。
- 仓库列表克隆地址自适应截断（修复操作列裁切）；OAuth 注册链接修正
  （settings/developers 已 404）；启动入口收敛为页头唯一入口；切页复位滚动。
- **GitHub 登录重构**：官方授权登录为主路径（GitHub App manifest 流程，零配置），
  PAT / 设备码 / 回调 / 手动配置收进折叠区。

## [Unreleased]

## [1.2.6] - 2026-10-28

### Fixed / Changed —— 工程化整合 + 细节打磨

- **修复回归：恢复前校验失效** —— `doRestore` 在渲染端被定义了两次，
  旧版（无校验、直接覆盖数据库）覆盖了带「恢复前自动校验」的新版；
  删除旧版后，损坏备份再次无法覆盖数据库（与 1.2.6 备份增强描述一致）。
- **修复 Windows 版本探测在新系统上的报错噪音** —— `wmic` 在 Win11 24H2+ / 新版
  Server 已移除，原实现每次探测都先吃一条 `'wmic' 不是内部或外部命令` 再回退；
  现改为注册表 `InstallationType` 优先（所有受支持版本都有，且同时判定
  Server / Server Core，原来两次 `reg query` 合并为一次），wmic 仅作回退，
  所有子进程失败静默、不往控制台漏错误输出。
- **CI 迁回仓库根** —— workflow 原先放在 `win-git-server/.github/workflows/`，
  GitHub 只识别仓库根的 `.github/workflows/`，导致 CI 从未实际运行；
  迁移后所有步骤加 `working-directory`，npm 缓存指向子目录的 lock 文件。
  首跑暴露出三个环境差异，已修复并跑绿：
  1. `package-lock.json` 此前被内层 `.gitignore` 忽略（实际已入库但状态不一致），
     现从忽略列表移除，CI 缓存才能命中；
  2. 单测步骤不走 `npm test`（`tests/*.test.js` 通配在 Windows runner 的
     cmd/PowerShell 下不展开，Node 报 "Could not find"），改由 PowerShell
     `Get-ChildItem -Recurse` 列文件显式传参；本地开发 `npm test` 不受影响；
  3. 测试前先 `npm run icons` —— `build/icon.ico` / `resources/icon.png` 是
     本地生成物不入 git，而审计测试会检查它们齐全。
- **仓库整理** —— 根目录《设计风格规范》《项目说明》两份文档归档进 `docs/`；
  移除未使用的 `node-cron` 依赖（scheduler 已自带轻量 cron 解析）。
- **渲染端去重** —— `ghEsc` 与 `escapeHtml` 完全重复，合并为一个实现
  （`escapeHtml` 升级为容忍非字符串输入）；`copyText` / `copyRepoClone`
  收敛到 `copyTextStr` 单一剪贴板实现，提示文案不变。
- **文件大小显示补 GB / TB 档** —— 原来 3 GB 的备份显示为 `3072.00 MB`，
  现在 `fmtSize` 支持 B / KB / MB / GB / TB 五档。
- **防重复提交** —— 「新建仓库」「新建用户」按钮在请求期间禁用并显示
  「创建中…」，避免服务响应慢时连点创建出重复仓库 / 用户。
- **修复「新增页面空白」三连** —— v1.2.6 首个安装包在 Gitea 1.22 上
  Issue / PR / 镜像同步等新增页显示空白或「加载失败」，根因三处叠加：
  1. **CSP 拦掉全部内联事件处理器** —— `index.html` 的
     `script-src 'self'` 没有 `'unsafe-inline'`，100+ 个 `onclick` 属性
     处理器（含动态插入表格行里的按钮）被 Chromium 静默拒绝执行
     （哈希 / nonce 不覆盖事件属性），症状就是点了没反应、页面空白；
     已在 CSP meta 中补 `'unsafe-inline'`（资源加载仍由 `default-src 'self'`
     锁死，不放行任何远端源），HTML 注释里写清原因防回归。
  2. **仓库详情下钻端点白名单漏查询串** —— 主进程 `METHOD_WHITELIST` 里
     `issues` / `pulls` / `collaborators` / `branch_protections` 等正则
     以 `$` 收尾，`?state=…&limit=…` 全被拒 → 详情 4 个 tab 一律「加载失败」；
     统一改为 `(\?.*)?$`。
  3. **新增页依赖的 Gitea 端点 1.22 上不存在**（1.23+ 才有）——
     实测 1.22 上 `GET /api/v1/issues`、`/pulls`、`/admin/repos`、
     `/users/{u}/actions` 全部 404。渲染端加**版本感知回退**：
     先探测一次全局端点，不可用就按仓库聚合（`listAllIssuesByStates` /
     `listAllPullsByState`，单仓库状态取一次、merged 用字段过滤）；
     镜像同步状态页 `admin/repos` 失败时回退 `repos/search`（admin token
     下即全实例仓库）；用户表「最近活动」`actions` 404 时优雅降级显示
     「—」，不再卡整页。回退逻辑已对 live Gitea 1.22 做 Electron
     渲染验证：13 个页面 + 详情 4 tab + 全局搜索全部出数据。
- **修复「异步错误：cur.includes is not a function」**（空白页反馈的
  第二批，忠实探针在已发布构建上完整复现）—— `net:lanIp` 主进程返回
  **裸字符串**，preload 的统一包装会把裸值包成 `{ok, data}`，渲染端
  `checkLanIpChange` 却当字符串调 `cur.includes(...)` → TypeError。
  首次调用因 `lanIpBase` 为空提前返回不崩，**每再进一次仪表盘必崩一次**，
  所以错误提示反复弹。已改为主进程返回 `{ok, ip}`、渲染端两处消费点
  （`checkLanIpChange` / `applyNewLanIp`）读 `r.ip`。同时全量核查了
  IPC 面 65 个通道的返回形态与渲染端消费方式，确认无第二处同类错配；
  新增 3 条审计回归测试防复发（306/306）。
- **渲染端错误持久化**（排障体验）—— 「脚本错误 / 异步错误」toast
  3 秒自动消失，关窗就丢，出了「页面空白」只能靠猜。现在渲染端全局
  `error` / `unhandledrejection` 会同步写到
  `%APPDATA%/WinGitServer/logs/renderer-errors.log`（带时间戳，
  超 256KB 自动截半），日志页新增「渲染端错误（界面诊断）」卡可回看
  （新增 `app:rendererLog` / `app:rendererLog:tail` IPC）。反馈问题时
  截这一卡即可定位。
- **空列表原因化** —— Issue / PR / 镜像同步页空表不再一律显示
  「没有符合条件的…」，按实际情况区分：Gitea 服务未启动 / 还没有仓库
  （先去「仓库管理」新建）/ Gitea 低于 1.23 已按仓库聚合查询后确实为空。
- **修复「切页后内容区一片黑」的真凶：CSS 动画在遮挡窗口被冻结**
  （第三批反馈，搭建真 main + 真 preload + CDP 的复现环境后抓到）——
  `.page.active` 带入场动画 `fadeIn 0.2s`，而 Chromium 对「被判定为
  遮挡 / 后台」的窗口会**暂停 CSS 动画时钟**：托盘 hide→show、远程
  桌面、被其它窗口覆盖都可能触发。动画停在第一帧 `opacity:0` →
  页面已激活、DOM 与数据都正常（innerText 有内容、渲染端零报错），
  **视觉上却是纯黑**；先切过的页动画已完成所以「有内容」，之后再切的
  页全部黑 —— 完全吻合「只有仪表盘 / 仓库管理 / 用户管理有内容」的
  现象。修复：去掉 `.page.active` 与 `.toast` 的入场/退场动画
  （页面切换瞬时显示；toast 消失本就有 JS 3 秒兜底），并在 CSS 里
  注释禁止加回；新增审计测试拦截。复现环境验证：修复前冻结页
  computed `opacity: 0`，修复后 9 个受影响页全部 `opacity: 1`。

### Added —— 仓库 / 协作能力第二批（1.2.6 追加）

按用户逐项提出的需求实现，全部走 Gitea API（白名单同步扩充）：

- **仓库详情下钻**：仓库列表每行加「详情」，展开卡内 4 个 tab ——
  **Issue / PR / 分支 / 提交**；Issue 与开放 PR 可就地关闭 / 重开（PUT state）。
- **组织与权限**（新导航页）：组织列表 + 组织成员管理（read/write/admin 角色，加入 / 移出）；
  仓库级协作者授权（选仓库 → 授权 / 取消授权，三档权限）。
- **备份增强**：备份历史表加「完整性」列 —— 单份**校验**（gzip 可枚举成员 +
  MANIFEST 可解析 + 必须含 gitea-db.sql）、**全部校验**、**按保留份数 + 总大小 GB 清理**
  （永远保留最新一份）；**恢复前自动先校验**，损坏的备份不允许覆盖数据库。
  新增 `backup:verify` / `backup:cleanup` IPC。
- **Issue / PR 面板**（新导航页）：跨仓库全局 Issue 与 PR 列表，
  按状态筛选、按标题 / 仓库搜索，就地关闭 / 重开。
- **镜像同步状态**（新导航页）：列出所有启用镜像的仓库 + 各推送镜像的
  最近同步时间与结果（成功 / 失败，失败原因悬停可见），GitHub 地址里的 token 自动打码。
- Gitea API 白名单扩充：issues / pulls / branches / commits / orgs / members /
  collaborators / admin/repos / push_mirrors 等只读端点 + 授权 / 关闭类写端点。

### Added —— MCP 客户端接入扩展（Claude Code / Codex / Gemini + 自定义）

「客户端接入状态」从 3 家扩到 **6 家**，并支持任意工具的自定义接入：

- **内置注册表 6 家**：Claude Desktop、**Claude Code**（`~/.claude.json`）、
  Cursor、Windsurf、**Codex CLI**（`~/.codex/config.toml`，TOML 格式）、
  **Gemini CLI**（`~/.gemini/settings.json`）。
- **TOML 合并写**：Codex 的 `[mcp_servers]` 段智能合并——只替换 gitea /
  toolbox 两个段，已有的其他 server（如 `[mcp_servers.legacy]`）与
  其他配置段（`[model]`、`[features]`）原样保留。
- **自定义接入（新卡）**：hermes、openclaw 等没有公认配置位置的工具，
  填配置文件绝对路径 + 格式（JSON/TOML）+ Server 键名即可写入；
  主进程做路径合法性校验与合并，避免误伤已有配置。
- 状态检测对 JSON / TOML 各一套判法（按 `serverKey` 判注册，TOML 解析表头）。
- 新增 `tests/mcp-clients.test.js`（7 项：注册表 / TOML 合并保留 / 注册判定 / 自定义写入）。

### Added —— AI 集成完善

AI 页从「三个按钮 + 一段说明」扩展成可核查、可自测的接入面板：

- **MCP 状态卡**：工具数不再写死（旧版硬编码「21 个 / 4 个」，MCP 一改就过期），
  改为**从打包好的 bundle 里真实解析 `server.tool(...)` 清单**；
  可一键展开每个工具的「名称 + 中文说明」清单。
- **客户端接入状态（新卡）**：逐个检测 Claude / Cursor / Windsurf 的配置文件
  —— 未检测到 / 有配置但尚未接入 / 已接入 WinGitServer MCP，配「一键接入」按钮，
  接入后自动刷新状态列。
- **Tavily Key 连通测试（新）**：保存 Key 后可点「测试连通」，
  主进程发一条最小搜索请求验证 Key 是否真的能用（无效 Key / 网络不通给明确提示，
  不再要等 AI 客户端里用到才发现配错了）。
- 新增 `mcp.listTools()` / `mcp.clientStatus()` / `mcp.testTavily()` + 3 个 IPC。

### Added —— 存储设置完善

存储页从「四个输入框 + 保存」扩展成能体检存储的页面：

- **存储状态体检**：各路径（仓库 / LFS / 附件 / 头像）是否存在、
  当前占用（多文件 walk 有上限 10 万文件 / 20 秒限时，超出标注「统计受限」；
  NAS UNC 路径不统计并提示网络路径不可统计）。
- **磁盘容量表**：各固定盘总容量 / 可用空间 / 使用率（颜色分档），
  提示「仓库落盘建议可用 ≥ 30 GB」。
- **一键打开目录**：在资源管理器中定位仓库根目录。
- 保存路径后自动同步重启 Gitea（而非只是「重启才生效」的哑提示）。
- 新增 `storage-info.js` 模块（路径体检 / 目录占用 / 磁盘容量）+ 3 个 IPC。

### Changed —— 三个体验问题 + 日志可管理 + 仓库管理扩展

针对 v1.2.5 发布后的实际使用反馈，一次修完：

**① 启动按钮「只启动了 Gitea」**
- 点「启动服务」成功后现在会同步刷新仪表盘 / 局域网卡 / 凭据卡（以前数据不刷新，看起来像没发生）
- 仪表盘连接卡新增**服务状态行**：Gitea 运行态 + PostgreSQL 端口探活（已连接/不可达），
  一眼看出「服务到底起没起好」（新增 `service:status` IPC）
- 缺 Gitea 二进制时不再干报错：直接跳到「系统设置 → Gitea 安装」卡并滚动定位

**② GitHub 登录「点了没反应」**
- 登录是 1-5 秒的网络往返，以前没有任何视觉反馈。现在点击立刻进「验证中…」加载态
  （按钮禁用、文案变化），失败保留已填 Token 便于修改；空输入直接聚焦输入框

**③ 关于应用「信息不全」**
- 补齐：安装包形态（完整/Gitea 版/Lite，按 resources 实际内容判定）、
  内置组件（Gitea 版本 / PG 是否内置）、数据 / 备份 / 程序三个目录（绝对路径）

**④ 日志不能管理**
- Gitea 日志从「只打 console 不落盘」改为 `[log] MODE = file`，写到
  `AppData/WinGitServer/logs/`（已有 app.ini 一次性自动迁移）
- 日志页新增「日志文件（落盘，可管理）」卡：列出日志文件（大小/更新时间），
  支持**查看**（读尾端 1000 行，不全量加载）、**截断**（保留最近 2000 行防膨胀）、
  **删除**、**在资源管理器打开目录**
- 新增 IPC：`gitea:logs:files` / `read` / `truncate` / `delete` / `openDir`（文件名白名单 + 根目录边界校验）

**⑤ 仓库管理「只能简单创建」**
- 每行新增「打开」：经主进程在浏览器打开该仓库的 Gitea 页面（本机回环，不受 CSP 限制）
- 新增「编辑」：改名 / 描述 / 公私可见性（新增 PUT `/api/v1/repos/{owner}/{repo}` 白名单，
  白名单从「PUT 一律禁」收窄为仅放行更新单个仓库）
- 新建表单加「初始化 README」选项；删除时同步移除关联的镜像（`remove_mirror`）

## [1.2.5] - 2026-10-27

这一版做两件事：**把「开箱即用」做真**——首启链路 6 个真 bug 全部修掉并用实机端到端验证；
**界面全面翻新**——GitHub 账号化仓库管理、仪表盘重做、全部板块细节打磨。

### Added —— GitHub 账号登录 + 仓库管理

「GitHub 镜像」页从两个裸表单重做为完整的账号化仓库管理：

- **PAT 登录**：粘贴 Personal Access Token 即登录（免注册 OAuth App），
  显示头像 / 账号 / 权限 scope；Token 走 `secret-store` 加密存盘（`WINGIT_ENCRYPT=1`），
  永不进渲染层。提供预选 `repo` + `delete_repo` 权限的 Token 生成直连。
- **仓库管理**：列出账号可见仓库（按最近推送排序、分页、按名筛选），
  支持新建（私有/公开/描述/初始化 README）、删除（双重确认 + 权限缺失提示）、浏览器打开。
- **一键镜像**：
  - 「拉取」→ 内网：migrate 自动带 `auth_token`，**私有仓库也能备份**；
  - 「推送」→ GitHub：GitHub 目标不存在自动创建 → 内网自动建同名私有仓库 →
    挂 `push_mirrors`（`sync_on_commit`），提交后自动同步。
- **手动镜像升级**：目标是 github.com 且已登录时自动嵌凭据；
  推送镜像从错误的 `/mirrors` 端点修正为 Gitea 1.22 的 `/push_mirrors`。
- 网络错误 / 401 过期 / 权限不足 / 速率超限全部归一化为中文提示；
  断网时不清登录态（回退缓存账号 + 「未验证」标记）。
- 新增 `i-github` 图标、`tests/github.test.js`（19 项，假 fetch 离线跑）、
  实机走查截图 `docs/ui-audit/github-{dark,light}.png`。

### Changed —— 系统设置板块优化

- **修复言行不一**：「保存并重启服务」此前只保存不重启（还要用户自己再点）；
  现在服务运行中当场重启 Gitea 并回报结果，未运行则提示下次启动生效。
- **局域网 IP**：接入一直闲置的本机 IP 探测——输入框带候选下拉（datalist）
  + 「自动探测」一键填入；补提示「改端口需重新放行防火墙 / 改 IP 克隆地址会变」。
- **PostgreSQL 连接卡**：说明"本机便携版通常无需修改，这是接外部 PG 用的"，
  避免用户误改开箱即用的配置；全部输入框补占位符，端口用数字键盘。
- 卡片标题统一图标（PostgreSQL/端口/管理员），版本检测、自动更新图标改为语义正确的搜索/下载。

### Changed —— 全板块细节优化

- **仓库管理**：新建表单支持描述与公私可见性（此前一律强制私有且无说明）；
  列表增加名称筛选、可见性胶囊、最近更新时间、一键复制克隆地址；删除确认写明后果。
- **用户管理**：表单补占位符与密码策略提示；列表角色改胶囊（管理员/成员）、增加创建时间、刷新按钮。
- **存储设置**：改名「仓库存储路径」并说明本机/NAS 用法；仓库根目录改动时实时跑
  NAS 兼容性检测（SMB 版本等告警就地显示，接通此前闲置的 `nasCompatibility` IPC）。
- **AI 集成**：修复 MCP 状态把 `<span>` 图标当**字面文本**显示的 bug（textContent 误用 → innerHTML）。
- **日志**：修复空日志区的报错；无日志时显示引导文案而非黑块；刷新按钮换成正确图标。
- **备份 / Gitea 配置**：卡片标题统一补图标；备份历史加刷新按钮。
- 全部页面走真实 Electron 重新截图存档（docs/ui-audit/ 新增 7 个页面）。

### Changed —— 仪表盘重做

- **连接与克隆**成为一等公民：HTTP / SSH 地址块 + 一键复制（此前埋在两段说明文字里）；
  「开发者连接方式」「局域网访问」两张卡合并为一张，防火墙状态与放行按钮就地呈现。
- **最近仓库**列表：最近更新的 5 个仓库，每行一键「复制克隆」——开发者打开应用最高频的操作。
- **指标卡换血**：仓库总数 / 用户数 / 最近推送（仓库 · 日期，悬停看完整信息）/ 最近备份
  （状态 + 计划周期，失败标红）替换了没信息量的「HTTP 端口 / 存储路径」。
- 启动服务、首启初始化完成、回到仪表盘时自动刷新数据；服务未启动时安静占位不报错刷屏。

### Fixed —— 6 个让首启彻底走不通的真 bug

这批 bug 的共同特点：**单测全绿、打包正常、装上去一点反应没有**。
全靠 `scripts/verify-e2e.js` 真正把进程拉起来才暴露出来。

1. **`gitea.js` 用了未定义的 `iniPath`** —— `spawn(bin, ['web', '-c', iniPath, ...])`
   里 `iniPath` 从来没声明过（它是同文件另一个函数里的局部变量），
   每次启动都抛 `ReferenceError`，**Gitea 从来没能启动过一次**。
   → 改为用 `prep.iniPath`，并抽出 `buildStartArgs()` 便于单测。
2. **`pg-installer.js` 用普通 `fs` 调 `ensureDirSync`** —— `fs.ensureDirSync is not a function`，
   `initDataAndStart()` 第一行就 TypeError，**PG 自动初始化整条链路从来没跑通过**。
   → 改 `require('fs-extra')`。
3. **`PGPASSWORD` 没进子进程 → 应用永久挂起** —— `runExe()` 把选项展开在 spawn 顶层，
   而调用处传的是裸 env 表，`PGPASSWORD` 根本没进子进程环境，
   `psql` 于是卡在密码提示上等输入，**界面永远停在「创建 gitea 角色和数据库」**。
   → 改成 `{ env: {...} }`；psql/createdb 全部加 `--no-password`；
   `runExe` 加超时兜底，任何子进程都不许把界面挂死。
4. **`INSTALL_LOCK` 写在了文件顶部** —— Gitea 只认 **`[security]` 段**里的
   `INSTALL_LOCK`。放错位置的后果：Gitea 以"未安装"模式启动（弹 Web 安装向导，
   可能用向导配置覆盖我们写好的数据库设置），且所有 `gitea admin` 子命令直接 fatal：
   `Unable to load config file for a installed Gitea instance`。
   → 改写到 `[security]` 段，并清理历史遗留的顶层写法。
5. **API Token 是随机伪造的** —— `ensureSecrets()` 给 `giteaApiToken` 填了个随机串，
   Gitea 根本不认，界面上的仓库/用户列表**全部 401**。
   → 改用 `gitea admin user generate-access-token --raw` 生成真实 Token，
   并加 `extractToken()` 从混杂着告警的输出里挑出纯 token。
6. **`admin` 是 Gitea 1.22 的保留用户名** —— 建管理员直接失败：
   `Command error: CreateUser: name is reserved [name: admin]`。
   → 默认管理员名改 `gitadmin`，并加保留字/非法字符兜底 + 自动改名重试。

另外修掉的：

- **首启明明成功却报「启动失败」** —— bootstrap 已用 CLI 建好管理员，
  `runSetupInit()` 又走 HTTP API 建一次，必然 422 → 抛异常 → 误报失败。
  两条路径合并为一条（`startService()`），首启不再重复建号。
- **`installed` 从没被置位** —— 下次启动不会自动拉起，首启每次都重跑一遍。
  → `finishGiteaSetup()` 成功后置位。
- **SSH 克隆地址永远连不上** —— `app.ini` 里 `SSH_LISTEN_PORT` 写死 22，
  `SSH_PORT` 却广播 222，两边对不上（22 还常被 OpenSSH 占着）。
  → 两者统一为 `sshPort`，默认 2222。
- **`probePgPort()` 里 `done` 用错作用域** —— `setInterval` 回调引用了
  `tryOnce()` 内部的 `done`，一调用就是 `ReferenceError`（该函数是死代码，已删除）。
- **`main.js` 的 `toast()` 没定义** —— 托盘菜单点「启动/重启 Gitea」直接报错。
- **Gitea 首次启动 30s 超时** —— 首次要跑数据库迁移，慢盘上必然超时并被杀掉。
  → 放宽到 120s，并在等待期间给出提示。

### Fixed

- **全应用图标集体隐身（CSP 把 data: 图片拦了）** —— `index.html` 的 CSP 是
  `default-src 'self'`，没写 `img-src`，于是 `default-src` 兜底把
  `icons.css` 里全部 `data:image/svg+xml;base64` 图标拒了。
  **整个应用的图标一个都显示不出来**（主题切换按钮是空的、按钮只剩文字），
  而且不报任何 JS 错误，只能靠肉眼发现。
  → CSP 补 `img-src 'self' data: blob:`（顺带放行 Google Fonts 的 style/font，
  之前 WebFont 也是静默失效的）。
- **图标永远画成纯黑** —— 图标 SVG 用 `stroke='currentColor'`，但 SVG 作为
  `background-image` 是独立文档，**currentColor 不会继承宿主元素的 color**，
  结果深色主题下图标隐形、蓝色主按钮上是黑图标配白字。
  → `icons.css` 全面改成 `mask-image` + `background-color: currentColor`，
  颜色跟着文字走（成功态绿、危险态红自动生效）；`scripts/build-icons.js`
  同步改，重新生成不会退回旧写法。
- **首启进度重复显示同一条消息** —— hint 和 log 都写同一句话。
  → 拆成「标题旁 = 当前步骤」「下方清单 = 已完成步骤（带 ✓ 累积）」。
- **重复点「启动服务」会累积重复步骤** —— 进度清单没有轮次概念。
  → 主进程新增 `bootstrap:start` 事件，渲染端收到就清空清单。
- **KPI「仓库存储路径」只显示最后一段** —— 值是 `repositories`（等于没信息）。
  → 改成 `C:\…\repositories` 形式，完整路径放 title。
- **保存设置会把管理员密码清空** —— 设置表单的密码框为了避免明文暴露，
  加载时**本来就不填**，但保存时却无条件把空值写回配置：
  点一次「保存并重启服务」，管理员密码就被清成空串，凭据卡变成「(未设置)」。
  → 密码框非空才写；并加 placeholder「留空 = 不修改」。
- **stdout 管道关闭时弹「JavaScript error occurred in the main process」** ——
  EPIPE 是流上的**异步** error 事件，`try/catch` 拦不住，
  开发时 `npm start | Select-Object -First N` 这类写法会直接把管道关掉 →
  主进程未捕获异常 → 弹错误框打断用户。
  → `main.js` 与 `scripts/ui-shot.js` 都给 stdout/stderr 挂 `error` 监听，
  `EPIPE` 直接忽略（管道被关是正常情况）。
- **闪屏的文字一直是隐形的** —— 主题 token 定义在 `:root[data-theme="dark"|"light"]` 下，
  而 `splash.html` **没有 `data-theme` 属性** → 所有 `var(--canvas)`/`var(--ink)` 未定义
  → 文字继承成初始黑色，在深色背景上完全看不见（像素采样证实：文字区域没有任何亮像素）。
  → 补上 `data-theme="dark"`，窗口底色也对齐 `--canvas`；
  新增门禁「所有 HTML 入口都必须带 data-theme」。
- **闪屏版本号永远显示 v1.0.4** —— HTML 里写死了，主进程没注入。
  → 主进程启动时注入真实版本号。
- **测试门禁有竞态会误报** —— `gitea-installer.test.js` 会把真实的
  `resources/gitea.exe` 临时换成 60MB 假文件，而 `resources-guard.test.js`
  与它**并行执行**，撞上就误判「资源被写坏」。
  → `npm test` 改用 `--test-concurrency=1` 串行执行（护栏验的就是真实资源，
  和会动真实资源的用例不能并行）。连跑 3 轮稳定通过，耗时反而更短（~14s）。

### Added

- **`src/main/network.js`** —— 局域网能力
  - `getLanIPv4()` / `listIPv4()`：探测本机对外 IP（私有网段优先）
  - `isPortFree()` / `findFreePort()`：端口占用探测与自动换端口
  - `ensureFirewallRule()`：Windows 防火墙入站放行（非管理员时自动弹 UAC 提权）
- **首启全自动** —— 应用启动即跑完整链路，用户不用点任何按钮；
  仪表盘上有实时进度卡片，完成后自动打开浏览器到 Gitea
- **局域网访问卡片**（仪表盘）—— 显示对外地址、防火墙状态，支持一键放行端口
- **静态审计 `scripts/audit-undef.js`** —— 用 TypeScript 编译器 API 抓
  「引用了不存在的名字 / 不存在的属性」，已接入 `npm test` 门禁
  （就是它抓出了上面第 1 条）
- **实机全链路验证 `scripts/verify-e2e.js`** —— 临时目录里跑
  凭据 → 域名 → PG → app.ini → 真起 Gitea → 建管理员 → 生成真实 Token →
  HTTP 验证 → 幂等重跑，`npm run verify:e2e`
- **界面截图脚本 `scripts/ui-shot.js`** —— 在真实 Electron 里截深浅两套主题的
  各页面（`npm run shots`），走查界面问题用；配 `scripts/ui-shot-preload.js` 桩
- **探测 Git for Windows 的 bash** —— 写进 `app.ini` 的 `SCRIPT_TYPE`，
  Gitea 的 git hooks 才能正常执行（同时消掉每次启动的 SCRIPT_TYPE 告警）
- **audit 新增 4 项门禁** —— CSP 必须放行 `data:` 图片、icons.css 必须是
  mask+currentColor、图标生成器与产物一致、渲染端 `$('id')` 引用的元素必须存在

### Changed

- **全套标识图标换成新品牌图**（3D 便签 + 蓝色 Git 分支）
  - **应用图标 / exe / 安装包**：`build/icon.png`(256) + `build/icon.ico`(16/24/32/48/64/128/256)
    + `resources/icon.png`，取自设计稿（裁到便签卡片，让卡片撑满画面）
  - **闪屏**：`build/splash-{128,256,512}.png`
  - **托盘图标**：**没有直接缩设计稿** —— 3D 渲染图在 16px 下细节点线和柔边会糊成一团，
    所以另做了一版**小尺寸平版标记**（`</>` 代码括号，品牌蓝 `#2f7ce8`），
    与设计稿同一视觉语言；深/浅任务栏各一版
  - **标题栏 logo / 闪屏 logo**：与托盘同形，保证三处看起来是一套
  - 新增 `scripts/brand-from-raster.js`：从设计稿位图自动派生应用图标/闪屏
    （含标记自动定位：按饱和度梯度找字形核心，再按饱和度生成 alpha 保留 3D 柔边）
  - `scripts/build-icons.js` 统一为一条流水线：托盘(SVG) → 品牌大图(位图) → UI sprite/icons.css
  - 删除已废弃的 `build/icons/brand.svg`、`build/icons/splash.svg`
- **默认仓库路径从 `Z:\git-data\...` 改为本机 `%APPDATA%\WinGitServer\data\...`**
  —— 绝大多数机器没有 Z 盘，旧默认值让 Gitea 建不出仓库；
  需要 NAS 时在「系统设置」里改回 `Z:\...` 即可
- **默认对外域名从 `127.0.0.1` 改为自动探测的局域网 IP**
  —— 别的机器拿到的克隆地址不能指向它自己
- **默认管理员用户名 `admin` → `gitadmin`**（Gitea 1.22 保留字）

### 测试

- `npm test` —— **255/255 通过**（213 → 255：新增回归 30 + 网络模块 8 + 静态审计 1 + audit 门禁 8）
- `npm run verify:e2e` —— 实机全链路通过（真实 gitea.exe + postgres.exe）
- `npm run shots` —— 真实 Electron 里截深浅两套主题各页面（`docs/ui-audit/`）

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








