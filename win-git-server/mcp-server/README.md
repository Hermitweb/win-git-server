# gitea-mcp-server

让 AI 助手（Claude Desktop / Cursor / Windsurf / Continue 等）通过自然语言直接操作你的 WinGitServer 代码仓库。

## 能力一览（21 个工具）

| 分组 | 工具 | 说明 |
|---|---|---|
| 仓库 | `list_repositories` / `get_repository` / `create_repository` / `delete_repository` | 增删查 |
| 文件 | `list_directory` / `read_file` / `write_file` | 浏览目录、读写文件（write 直接 commit） |
| 分支 | `list_branches` / `create_branch` / `list_commits` | 分支与历史 |
| PR | `list_pull_requests` / `create_pull_request` / `merge_pull_request` / `review_pull_request` | 完整 PR 工作流 |
| Issue | `list_issues` / `create_issue` / `comment_issue` | Issue 跟踪 |
| 协作 | `list_users` / `add_collaborator` | 成员与权限 |
| 镜像 | `list_mirrors` / `add_push_mirror` | GitHub 双向同步 |

典型用法示例（直接对 AI 说）：
- "看看 admin/my-project 这个仓库 src 目录下有什么"
- "读一下 src/index.ts，帮我把 console.log 都换成 debug 函数，然后提交到 fix/cleanup 分支"
- "开一个 PR 从 feature/login 合到 main，标题写'登录页适配'"
- "把这个仓库 push mirror 到 https://github.com/your/backup.git"

## 构建

```bash
cd mcp-server
npm install
npm run build
# 产物在 build/index.js
```

## 环境变量

| 变量 | 说明 | 默认值 |
|---|---|---|
| `GITEA_URL` | Gitea 地址 | `http://127.0.0.1:3000` |
| `GITEA_TOKEN` | Gitea 个人访问令牌（需要 admin 权限以使用用户管理类工具） | 无 |

> Token 在 Gitea 网页 → 右上角头像 → 设置 → 应用 → 生成令牌，勾选 `repo`、`admin:repo`、`admin:user` 权限。
> WinGitServer 桌面端首次初始化后会自动生成一个 `wingitserver-ui` token，可在 `%APPDATA%\WinGitServer\config.json` 里拿到。

## 配置到各 AI 客户端

### Claude Desktop（macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`，Windows: `%APPDATA%\Claude\claude_desktop_config.json`）

```json
{
  "mcpServers": {
    "gitea": {
      "command": "node",
      "args": ["C:\\path\\to\\win-git-server\\mcp-server\\build\\index.js"],
      "env": {
        "GITEA_URL": "http://127.0.0.1:3000",
        "GITEA_TOKEN": "你的-gitea-token"
      }
    }
  }
}
```

保存后重启 Claude Desktop，输入 `/mcp` 应能看到 `gitea` 服务已连接。

### Cursor（Settings → Features → Model Context Protocol → Add Custom Server）

```json
{
  "mcpServers": {
    "gitea": {
      "command": "node",
      "args": ["C:\\path\\to\\win-git-server\\mcp-server\\build\\index.js"],
      "env": {
        "GITEA_URL": "http://127.0.0.1:3000",
        "GITEA_TOKEN": "你的-gitea-token"
      }
    }
  }
}
```

### Windsurf / Continue

同样格式，把 `command` 指向 `node`，`args` 指向 `build/index.js` 即可。

## 安全提示

1. Token 拥有和你本人一样的权限，**不要提交进 git**。
2. `delete_repository` 工具强制要求参数 `confirm: "YES"`，防止 AI 误删。
3. 多人共用时建议给 AI 单独建一个 `ai-bot` 用户，只授予需要的仓库权限。

## 与 WinGitServer 桌面端的关系

```
┌──────────────────────────────┐
│  WinGitServer.exe (桌面 GUI)  │  ← 人用鼠标点
└──────────────┬───────────────┘
               │
               ▼
        ┌─────────────┐
        │  Gitea:3000 │◄──── MCP Server (本项目) ──── Claude / Cursor
        └─────────────┘         ↑
                          AI 用自然语言调用 21 个工具
```

桌面端负责日常运维（建库、配 NAS、配镜像），MCP 负责让 AI 在开发过程中直接读写代码、开 PR、提 Issue。
