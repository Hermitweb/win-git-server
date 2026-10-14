# toolbox-mcp-server

通用工具箱 MCP，配合 gitea-mcp 使用，让 AI 具备联网搜索、读网页、读本地文件的能力。

## 4 个工具

| 工具 | 作用 |
|---|---|
| `web_search` | 联网搜索（Tavily API），返回答案摘要 + 相关链接 |
| `fetch_url` | 抓指定 URL 的正文（自动去广告/导航，提取主体文章） |
| `read_local_file` | 读本地文本文件（代码、Markdown、配置、日志） |
| `list_local_dir` | 列本地目录一层 |

## 典型工作流（AI 自动串联）

```
用户："帮我给 admin/my-project 写个 README"
AI 调用：
  1. list_local_dir(".")              → 看项目根目录结构
  2. read_local_file("package.json")  → 读项目元信息
  3. web_search("xxx 项目是什么")      → 查背景资料
  4. fetch_url("https://docs.xxx")    → 读官方文档
  5. write_file("README.md", ...)     → 写回 Gitea 仓库
```

## Tavily API Key 申请（免费）

1. 打开 https://tavily.com
2. GitHub 登录，Free 额度 1000 次/月
3. 在 Dashboard 复制 API Key
4. 填到 WinGitServer 桌面端「AI 集成」页面里

## 环境变量

| 变量 | 说明 |
|---|---|
| `TAVILY_API_KEY` | Tavily 密钥 |

## 与 gitea-mcp 的关系

两个 MCP 一起装，AI 同时拥有「操作仓库」+「联网查资料」的能力。WinGitServer 桌面端「AI 集成」页面一键把两个都写到客户端配置里。
