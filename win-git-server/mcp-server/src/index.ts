// Gitea MCP Server — 让 AI 助手操作 WinGitServer
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { api } from "./gitea.js";

const server = new McpServer({
  name: "gitea-mcp",
  version: "1.0.0"
});

const OK = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }]
});
const ERR = (e: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }]
});

// ============ 仓库 ============
server.tool(
  "list_repositories",
  "列出 Gitea 上所有仓库，返回名称、描述、私有状态、默认分支。",
  {},
  async () => {
    try { return OK(await api.listRepos()); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "get_repository",
  "获取某个仓库的详细信息（大小、默认分支、URL 等）。",
  {
    owner: z.string().describe("仓库所有者用户名"),
    repo: z.string().describe("仓库名")
  },
  async ({ owner, repo }) => {
    try { return OK(await api.getRepo(owner, repo)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "create_repository",
  "在 Gitea 上创建一个新的私有仓库。",
  {
    name: z.string().describe("仓库名，建议英文小写加横线"),
    private: z.boolean().default(true).describe("是否私有"),
    description: z.string().optional().describe("仓库描述")
  },
  async ({ name, private: priv, description }) => {
    try { return OK(await api.createRepo({ name, private: priv, description })); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "delete_repository",
  "删除指定仓库（危险操作，需明确确认）。",
  {
    owner: z.string(),
    repo: z.string(),
    confirm: z.literal("YES").describe("必须传字符串 YES 确认删除")
  },
  async ({ owner, repo }) => {
    try { await api.deleteRepo(owner, repo); return OK({ deleted: `${owner}/${repo}` }); }
    catch (e) { return ERR(e); }
  }
);

// ============ 文件 / 目录 ============
server.tool(
  "list_directory",
  "列出仓库某个目录下的文件和子目录，返回名称、类型、大小。",
  {
    owner: z.string(),
    repo: z.string(),
    path: z.string().default("").describe("目录路径，根目录留空"),
    ref: z.string().default("main").describe("分支名")
  },
  async ({ owner, repo, path, ref }) => {
    try { return OK(await api.listTree(owner, repo, path, ref)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "read_file",
  "读取仓库中某个文本文件的完整内容。",
  {
    owner: z.string(),
    repo: z.string(),
    path: z.string().describe("文件路径，如 src/index.ts"),
    ref: z.string().default("main")
  },
  async ({ owner, repo, path, ref }) => {
    try {
      const content = await api.getFile(owner, repo, path, ref);
      return OK({ path, ref, content });
    } catch (e) { return ERR(e); }
  }
);

server.tool(
  "write_file",
  "在仓库中创建或更新一个文件，并直接提交到指定分支（一次提交一个文件）。",
  {
    owner: z.string(),
    repo: z.string(),
    path: z.string().describe("目标文件路径"),
    content: z.string().describe("文件完整内容（UTF-8）"),
    message: z.string().describe("commit message"),
    branch: z.string().default("main")
  },
  async ({ owner, repo, path, content, message, branch }) => {
    try {
      // 先查是否已存在，存在则带 sha 更新
      let sha: string | undefined;
      try {
        const existing: any = await api.listTree(owner, repo, path, branch);
        if (Array.isArray(existing)) throw new Error("path is a directory");
        sha = existing.sha;
      } catch {}
      const result = await api.createOrUpdateFile(owner, repo, path, content, message, branch, sha);
      return OK(result);
    } catch (e) { return ERR(e); }
  }
);

// ============ 分支 / 提交 ============
server.tool(
  "list_branches",
  "列出仓库的所有分支。",
  { owner: z.string(), repo: z.string() },
  async ({ owner, repo }) => {
    try { return OK(await api.listBranches(owner, repo)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "create_branch",
  "从某个已有分支创建新分支（常用于开 PR）。",
  {
    owner: z.string(),
    repo: z.string(),
    new_name: z.string().describe("新分支名，如 feature/login"),
    base: z.string().default("main").describe("源分支")
  },
  async ({ owner, repo, new_name, base }) => {
    try { return OK(await api.createBranch(owner, repo, new_name, base)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "list_commits",
  "查看某个分支最近的提交历史。",
  {
    owner: z.string(),
    repo: z.string(),
    sha: z.string().default("main"),
    limit: z.number().default(15)
  },
  async ({ owner, repo, sha, limit }) => {
    try { return OK(await api.listCommits(owner, repo, sha, limit)); }
    catch (e) { return ERR(e); }
  }
);

// ============ Pull Request ============
server.tool(
  "list_pull_requests",
  "列出仓库的 PR（open / closed / all）。",
  {
    owner: z.string(),
    repo: z.string(),
    state: z.enum(["open", "closed", "all"]).default("open")
  },
  async ({ owner, repo, state }) => {
    try { return OK(await api.listPRs(owner, repo, state)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "create_pull_request",
  "从 head 分支向 base 分支创建一个 Pull Request。",
  {
    owner: z.string(),
    repo: z.string(),
    title: z.string(),
    head: z.string().describe("源分支，如 feature/login"),
    base: z.string().default("main").describe("目标分支"),
    body: z.string().default("")
  },
  async ({ owner, repo, title, head, base, body }) => {
    try { return OK(await api.createPR(owner, repo, title, head, base, body)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "merge_pull_request",
  "合并指定编号的 PR。",
  {
    owner: z.string(),
    repo: z.string(),
    number: z.number().describe("PR 编号"),
    strategy: z.enum(["merge", "rebase", "squash"]).default("merge")
  },
  async ({ owner, repo, number, strategy }) => {
    try { await api.mergePR(owner, repo, number, strategy); return OK({ merged: number }); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "review_pull_request",
  "在指定 PR 下添加一条评审评论。",
  {
    owner: z.string(),
    repo: z.string(),
    number: z.number(),
    comment: z.string()
  },
  async ({ owner, repo, number, comment }) => {
    try { return OK(await api.reviewPR(owner, repo, number, comment)); }
    catch (e) { return ERR(e); }
  }
);

// ============ Issue ============
server.tool(
  "list_issues",
  "列出仓库的 Issue。",
  {
    owner: z.string(),
    repo: z.string(),
    state: z.enum(["open", "closed", "all"]).default("open")
  },
  async ({ owner, repo, state }) => {
    try { return OK(await api.listIssues(owner, repo, state)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "create_issue",
  "创建一个 Issue。",
  {
    owner: z.string(),
    repo: z.string(),
    title: z.string(),
    body: z.string().default("")
  },
  async ({ owner, repo, title, body }) => {
    try { return OK(await api.createIssue(owner, repo, title, body)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "comment_issue",
  "在指定 Issue 下添加评论。",
  {
    owner: z.string(),
    repo: z.string(),
    number: z.number(),
    body: z.string()
  },
  async ({ owner, repo, number, body }) => {
    try { return OK(await api.commentIssue(owner, repo, number, body)); }
    catch (e) { return ERR(e); }
  }
);

// ============ 用户 / 协作 ============
server.tool(
  "list_users",
  "列出 Gitea 上所有用户（需管理员 token）。",
  {},
  async () => {
    try { return OK(await api.listUsers()); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "add_collaborator",
  "给仓库添加协作者并设置权限（read/write/admin）。",
  {
    owner: z.string(),
    repo: z.string(),
    username: z.string(),
    permission: z.enum(["read", "write", "admin"]).default("write")
  },
  async ({ owner, repo, username, permission }) => {
    try { await api.addCollaborator(owner, repo, username, permission); return OK({ added: username, permission }); }
    catch (e) { return ERR(e); }
  }
);

// ============ GitHub 镜像 ============
server.tool(
  "list_mirrors",
  "查看仓库的镜像配置（pull/push 到 GitHub）。",
  { owner: z.string(), repo: z.string() },
  async ({ owner, repo }) => {
    try { return OK(await api.listMirrors(owner, repo)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "add_push_mirror",
  "给仓库添加一个 push 镜像目标（通常指向 GitHub）。",
  {
    owner: z.string(),
    repo: z.string(),
    github_url: z.string().describe("GitHub 仓库克隆地址，如 https://github.com/you/repo.git")
  },
  async ({ owner, repo, github_url }) => {
    try { return OK(await api.addPushMirror(owner, repo, github_url)); }
    catch (e) { return ERR(e); }
  }
);

// ============ 启动 ============
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("[gitea-mcp] started, connecting to", process.env.GITEA_URL || "http://127.0.0.1:3000");
