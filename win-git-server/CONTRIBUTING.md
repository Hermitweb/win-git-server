# Contributing to WinGitServer

感谢你愿意为这个项目贡献代码 / 文档 / 测试！以下是参与方式。

## 开发环境

- Node.js 18+（推荐 20 LTS）
- npm 9+
- Windows 10 / 11 / Server 2019+
- PowerShell 5.1+（Windows）
- Git 2.30+

## 仓库结构

```
win-git-server/
├── src/
│   ├── main/           # Electron 主进程（IPC + 后台服务）
│   ├── renderer/       # 渲染进程（UI + 业务逻辑）
│   ├── shared/         # 主/渲共享工具
├── mcp-server/         # gitea-mcp（21 工具）
├── toolbox-mcp/        # toolbox-mcp（4 工具）
├── tests/              # Node 内置 test runner 单元测试
│   └── integration/    # 集成测试
├── scripts/            # 构建 + 审计脚本
├── build/
│   ├── icons/          # SVG master 图标
│   └── icon.ico         # 多分辨率 ICO
├── resources/          # 用户放置 Gitea / PG 的目录
└── package.json
```

## 开发命令

```bash
# 安装依赖
npm install
cd mcp-server && npm install && npm run build && cd ..
cd toolbox-mcp && npm install && npm run build && cd ..

# 开发模式（devtools 开启）
npm run dev

# 构建 MCP + 测试
npm run build:mcp
npm test              # 跑 174 项测试 + 17 audit

# 构建安装包
npm run build         # 输出 dist/WinGitServer Setup x.y.z.exe

# 构建 unpacked（调试快）
npm run build:dir
```

## 代码风格

- JavaScript（CommonJS）+ TypeScript（仅 MCP 子项目）
- 缩进 2 空格
- 字符串优先单引号
- 异步函数加 `async` 标记
- 抛错用 `Error` 对象 + 描述性 `message`
- 重要逻辑写注释（中文 OK）
- 每个新模块必须有对应 `tests/*.test.js`

## 提交流程

1. Fork → 克隆你的 fork
2. 创建特性分支：`git checkout -b feat/your-feature`
3. 写代码 + 测试：`npm test`
4. 写 commit：`<type>(<scope>): <subject>`
   - `feat(gitea): add mirror sync cron job`
   - `fix(installer): resolve freeze on settings page`
   - `docs(readme): clarify NAS setup`
   - `test(scheduler): add jitter race coverage`
   - `refactor(config): split into smaller modules`
5. 推送：`git push origin feat/your-feature`
6. 开 Pull Request：
   - 标题 ≤ 72 字符
   - 描述变更场景 + 测试覆盖 + 截图（如 UI 改动）
   - 关联 issue（如有）：`Fixes #123`

## 测试要求

- 新增 / 修改任何 `src/main/*.js` 逻辑，必须补 `tests/*.test.js` 单测
- 新增 IPC 通道，必须在 `scripts/audit.js` 加一条断言
- UI 改动（如 `renderer.js` 函数）必须跑全量 `npm test`，确保 audit 仍过
- 测试覆盖率目标 ≥ 80%

## 安全规范

- 绝不在日志 / 错误信息里打印密码 / token / 私钥
- 新增 IPC 必须走 `safeHandle`（自动 try/catch）而非裸 `ipcMain.handle`
- 新增渲染端调 Gitea API 的入口，必须在 `METHOD_WHITELIST` 加白名单
- 写文件路径必须用 `path.join` 拼接，禁止字符串拼接

## 报告安全问题

参见 [SECURITY.md](./SECURITY.md)。

## 行为准则

- 友好、包容、不歧视
- 接受建设性批评
- 关注用户需求 + 长期维护成本
- 拒绝：直接 PR 大改架构而不事先讨论

## 提 Issue 前

- 检查 [CHANGELOG.md](./CHANGELOG.md) 是否已修复
- 检查 [GitHub Issues](https://github.com/Hermitweb/win-git-server/issues) 是否已存在
- 准备好复现步骤 + 环境信息（Windows 版本 / Node 版本 / 日志）

## 行为规则

本项目采用 [Contributor Covenant](https://www.contributor-covenant.org/) v2.1 行为准则。

---

_本文档遵循 [GitHub Contributing Guide](https://docs.github.com/en/communities/setting-up-your-project-for-healthy-contributions/setting-guidelines-for-project-contributors) 推荐结构。_