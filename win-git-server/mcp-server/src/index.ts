// Gitea MCP Server — 让 AI 助手操作 WinGitServer
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { api } from "./gitea.js";
import fs from "node:fs";
import path from "node:path";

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

// ============ 只读安全模式 + 调用审计（给 AI 用：可控、可追溯） ============
//
// WGS_MCP_READONLY=1 时，所有写 / 破坏性工具直接拒绝，只放行只读查询。
// 适合「把 MCP 接给 AI，但先只让它读」的场景；主界面「AI 集成」页有开关。
const READONLY = /^(1|true|yes|on)$/i.test(String(process.env.WGS_MCP_READONLY || ""));
const DESTRUCTIVE = new Set<string>([
  "create_repository", "delete_repository", "update_repository",
  "write_file", "create_branch", "delete_branch",
  "create_pull_request", "merge_pull_request", "review_pull_request",
  "edit_pull_request", "create_issue", "comment_issue", "edit_issue",
  "create_user", "update_user", "delete_user",
  "add_collaborator", "remove_collaborator",
  "create_organization", "update_organization", "delete_organization",
  "add_org_member", "remove_org_member",
  "create_pull_mirror", "add_push_mirror", "remove_push_mirror", "sync_mirror_now",
  "service_start", "service_stop", "service_restart",
  "create_backup", "create_release"
]);

// 审计日志：追加写 JSONL，供主界面「AI 集成 → MCP 调用审计」展示。
// 路径与 Gitea 日志同目录；写失败绝不影响工具执行。
const AUDIT_DIR = process.env.WGS_DATA_DIR
  ? path.join(process.env.WGS_DATA_DIR, "logs")
  : path.join(process.env.APPDATA || process.env.USERPROFILE || ".", "WinGitServer", "logs");
const AUDIT_FILE = path.join(AUDIT_DIR, "mcp-audit.jsonl");
const SECRET_KEYS = /^(password|token|auth_token|remote_password|github_token|access_token)$/i;

function redactArgs(v: any): any {
  if (!v || typeof v !== "object") return v;
  const out: any = Array.isArray(v) ? [] : {};
  for (const k of Object.keys(v)) {
    out[k] = SECRET_KEYS.test(k) ? "***" : (typeof v[k] === "object" ? redactArgs(v[k]) : v[k]);
  }
  return out;
}

function audit(tool: string, args: unknown, ok: boolean, error?: string) {
  try {
    fs.mkdirSync(AUDIT_DIR, { recursive: true });
    fs.appendFileSync(AUDIT_FILE, JSON.stringify({
      at: new Date().toISOString(),
      tool,
      ok,
      readonly: READONLY || undefined,
      error: error || undefined,
      args: redactArgs(args)
    }) + "\n");
  } catch { /* 审计失败不影响工具执行 */ }
}

// 包一层 server.tool：统一做只读拦截与调用审计，无需改动每个工具注册点
const _origTool = server.tool.bind(server);
(server as any).tool = function (name: string, description: string, paramsSchema: any, cb: any) {
  const guarded = async (...args: any[]) => {
    if (READONLY && DESTRUCTIVE.has(name)) {
      const msg = `[READONLY] 只读模式已开启：${name} 是写操作，已拒绝。如需写入，请在 WinGitServer「AI 集成」页关闭只读模式后重启客户端。`;
      audit(name, args[0], false, msg);
      return { isError: true, content: [{ type: "text" as const, text: msg }] };
    }
    try {
      const res = await cb(...args);
      const isErr = !!(res && res.isError);
      audit(name, args[0], !isErr, isErr ? String(res?.content?.[0]?.text || "").slice(0, 500) : "");
      return res;
    } catch (e) {
      audit(name, args[0], false, e instanceof Error ? e.message : String(e));
      throw e;
    }
  };
  return _origTool(name, description, paramsSchema, guarded);
};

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

// ============ 镜像 ============
server.tool(
  "list_push_mirrors",
  "查看仓库的推送镜像（push mirror）配置：远端地址、间隔、上次同步时间与错误。",
  { owner: z.string(), repo: z.string() },
  async ({ owner, repo }) => {
    try { return OK(await api.listPushMirrors(owner, repo)); }
    catch (e) { return ERR(e); }
  }
);

// 兼容旧名：list_mirrors 是既有工具名，保留别名指向正确端点（旧实现调错了端点，返回 404）
server.tool(
  "list_mirrors",
  "（兼容别名）同 list_push_mirrors：查看仓库的推送镜像配置。",
  { owner: z.string(), repo: z.string() },
  async ({ owner, repo }) => {
    try { return OK(await api.listPushMirrors(owner, repo)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "list_pull_mirrors",
  "列出所有「拉取镜像」（mirror=true）仓库及其同步状态：original_url、mirror_updated（上次同步时间）、empty（是否从未克隆成功）。用于排查拉取镜像为何没同步。",
  {
    page: z.number().default(1),
    limit: z.number().default(50).describe("每页数量，最多 50")
  },
  async ({ page, limit }) => {
    try {
      const r: any = await api.listRepos(page, Math.min(limit, 50));
      const repos: any[] = (r && r.data) || [];
      const mirrors = repos.filter(x => x && x.mirror).map(x => ({
        full_name: x.full_name,
        original_url: x.original_url || "",
        mirror_updated: x.mirror_updated || "",
        empty: !!x.empty,
        size: x.size || 0,
        synced: !!(x.mirror_updated && !String(x.mirror_updated).startsWith("0001"))
      }));
      return OK({ total: mirrors.length, pull_mirrors: mirrors });
    } catch (e) { return ERR(e); }
  }
);

server.tool(
  "sync_mirror_now",
  "立即触发一次拉取镜像同步（不必等 cron）。仓库必须是拉取镜像，否则 Gitea 返回 400「Repository is not a mirror」——先用 list_pull_mirrors 确认。",
  {
    owner: z.string(),
    repo: z.string().describe("本地仓库名（镜像）")
  },
  async ({ owner, repo }) => {
    try {
      await api.mirrorSync(owner, repo);
      return OK({ ok: true, owner, repo, message: "已触发同步，稍后用 get_repository 查看 mirror_updated 确认" });
    } catch (e) { return ERR(e); }
  }
);

server.tool(
  "add_push_mirror",
  "给仓库添加一个推送镜像目标（push mirror）。本地提交后自动推送（sync_on_commit 默认开启）。",
  {
    owner: z.string(),
    repo: z.string(),
    remote_url: z.string().describe("目标仓库克隆地址，如 https://github.com/you/repo.git"),
    interval: z.string().default("8h").describe("兜底同步间隔，如 10m / 1h / 8h / 24d"),
    sync_on_commit: z.boolean().default(true).describe("本地提交后立即推送"),
    remote_username: z.string().optional().describe("远端认证用户名（私库推送用；也可把 token 嵌进 URL）"),
    remote_password: z.string().optional().describe("远端认证密码 / Token")
  },
  async ({ owner, repo, remote_url, interval, sync_on_commit, remote_username, remote_password }) => {
    try {
      return OK(await api.addPushMirror(owner, repo, remote_url, {
        interval, sync_on_commit, remote_username, remote_password
      }));
    } catch (e) { return ERR(e); }
  }
);

server.tool(
  "remove_push_mirror",
  "删除仓库的一个推送镜像配置（只解除同步关系，不删除任何仓库）。",
  {
    owner: z.string(),
    repo: z.string(),
    name: z.string().describe("推送镜像名，取自 list_push_mirrors 返回项的 remote_address 或 name")
  },
  async ({ owner, repo, name }) => {
    try {
      await api.deletePushMirror(owner, repo, name);
      return OK({ ok: true, removed: name });
    } catch (e) { return ERR(e); }
  }
);

// ============ 搜索 ============
server.tool(
  "search_repositories",
  "按关键词搜索仓库（名称 / 描述匹配）。返回 full_name、private、description、default_branch。",
  {
    q: z.string().describe("搜索关键词"),
    page: z.number().default(1),
    limit: z.number().default(30)
  },
  async ({ q, page, limit }) => {
    try { return OK(await api.searchRepos(q, page, limit)); }
    catch (e) { return ERR(e); }
  }
);

// ============ Release ============
server.tool(
  "list_releases",
  "列出仓库的 Release（版本发布）：tag_name、name、draft、prerelease、发布时间。",
  {
    owner: z.string(),
    repo: z.string(),
    page: z.number().default(1),
    limit: z.number().default(30)
  },
  async ({ owner, repo, page, limit }) => {
    try { return OK(await api.listReleases(owner, repo, page, limit)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "create_release",
  "在仓库上创建一个 Release（会同时打 tag）。tag 已存在时 Gitea 会报错。",
  {
    owner: z.string(),
    repo: z.string(),
    tag_name: z.string().describe("版本号 tag，如 v1.2.3"),
    name: z.string().optional().describe("Release 标题，默认同 tag"),
    body: z.string().optional().describe("发布说明（Markdown）"),
    draft: z.boolean().default(false),
    prerelease: z.boolean().default(false),
    target_commitish: z.string().optional().describe("目标分支或提交，默认仓库默认分支")
  },
  async ({ owner, repo, tag_name, name, body, draft, prerelease, target_commitish }) => {
    try {
      return OK(await api.createRelease(owner, repo, { tag_name, name, body, draft, prerelease, target_commitish }));
    } catch (e) { return ERR(e); }
  }
);
// ============ 管理员：用户 ============
server.tool(
  "create_user",
  "创建一个 Gitea 用户（需管理员 Token）。",
  {
    username: z.string().describe("用户名，字母开头，可含数字与横线"),
    email: z.string().describe("邮箱，用于通知"),
    password: z.string().describe("初始密码，至少 8 位且含字母和数字"),
    full_name: z.string().optional().describe("显示名（可留空）"),
    must_change_password: z.boolean().default(false).describe("首次登录是否强制改密")
  },
  async ({ username, email, password, full_name, must_change_password }) => {
    try { return OK(await api.createUser({ username, email, password, full_name, must_change_password })); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "update_user",
  "修改用户资料或重置密码（需管理员 Token；字段都可选，只改提供的字段）。",
  {
    username: z.string().describe("目标用户名"),
    email: z.string().optional(),
    full_name: z.string().optional(),
    password: z.string().optional().describe("新密码（留空 = 不改）")
  },
  async ({ username, email, full_name, password }) => {
    const body: Record<string, string> = {};
    if (email) body.email = email;
    if (full_name) body.full_name = full_name;
    if (password) body.password = password;
    if (!Object.keys(body).length) return ERR(new Error("没有提供任何要修改的字段"));
    try { return OK(await api.patchUser(username, body)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "delete_user",
  "删除一个 Gitea 用户（危险操作，不可恢复；需管理员 Token）。",
  { username: z.string().describe("要删除的用户名") },
  async ({ username }) => {
    try { return OK(await api.deleteUser(username)); }
    catch (e) { return ERR(e); }
  }
);

// ============ 仓库设置 ============
server.tool(
  "update_repository",
  "修改仓库设置：改名 / 描述 / 公开私有 / 归档（只读）。",
  {
    owner: z.string(), repo: z.string(),
    new_name: z.string().optional().describe("新仓库名（留空 = 不改名）"),
    description: z.string().optional(),
    private: z.boolean().optional(),
    archived: z.boolean().optional().describe("归档后禁止推送，随时可取消归档")
  },
  async ({ owner, repo, new_name, description, private: priv, archived }) => {
    const body: Record<string, unknown> = {};
    if (new_name) body.name = new_name;
    if (description !== undefined) body.description = description;
    if (priv !== undefined) body.private = priv;
    if (archived !== undefined) body.archived = archived;
    if (!Object.keys(body).length) return ERR(new Error("没有提供任何要修改的字段"));
    try { return OK(await api.patchRepo(owner, repo, body)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "delete_branch",
  "删除仓库的一个分支（危险操作；默认分支通常不允许删）。",
  { owner: z.string(), repo: z.string(), branch: z.string().describe("要删除的分支名") },
  async ({ owner, repo, branch }) => {
    try { return OK(await api.deleteBranch(owner, repo, branch)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "remove_collaborator",
  "移除仓库的一个协作者。",
  { owner: z.string(), repo: z.string(), username: z.string() },
  async ({ owner, repo, username }) => {
    try { return OK(await api.removeCollaborator(owner, repo, username)); }
    catch (e) { return ERR(e); }
  }
);

// ============ Issue / PR 生命周期 ============
server.tool(
  "edit_issue",
  "编辑 Issue：关闭 / 重开 / 改标题 / 改正文（state 传 closed 或 open）。",
  {
    owner: z.string(), repo: z.string(), index: z.number().describe("Issue 编号"),
    state: z.enum(["open", "closed"]).optional(),
    title: z.string().optional(),
    body: z.string().optional()
  },
  async ({ owner, repo, index, state, title, body }) => {
    const patch: Record<string, unknown> = {};
    if (state) patch.state = state;
    if (title) patch.title = title;
    if (body !== undefined) patch.body = body;
    if (!Object.keys(patch).length) return ERR(new Error("没有提供任何要修改的字段"));
    try { return OK(await api.patchIssue(owner, repo, index, patch)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "edit_pull_request",
  "编辑 PR：关闭 / 重开 / 改标题 / 改正文（state 传 closed 或 open）。",
  {
    owner: z.string(), repo: z.string(), index: z.number().describe("PR 编号"),
    state: z.enum(["open", "closed"]).optional(),
    title: z.string().optional(),
    body: z.string().optional()
  },
  async ({ owner, repo, index, state, title, body }) => {
    const patch: Record<string, unknown> = {};
    if (state) patch.state = state;
    if (title) patch.title = title;
    if (body !== undefined) patch.body = body;
    if (!Object.keys(patch).length) return ERR(new Error("没有提供任何要修改的字段"));
    try { return OK(await api.patchPull(owner, repo, index, patch)); }
    catch (e) { return ERR(e); }
  }
);

// ============ 组织 ============
server.tool(
  "create_organization",
  "创建一个组织。",
  {
    username: z.string().describe("组织名（即 Gitea 的 org username），字母/数字/-_"),
    description: z.string().optional(),
    visibility: z.enum(["public", "limited", "private"]).default("private").describe("可见性：public 全公开 / limited 登录可见 / private 仅成员")
  },
  async ({ username, description, visibility }) => {
    try { return OK(await api.createOrg({ username, description, visibility })); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "list_organizations",
  "列出所有组织。",
  {},
  async () => {
    try { return OK(await api.listOrgs()); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "update_organization",
  "修改组织描述或可见性。",
  {
    org: z.string(),
    description: z.string().optional(),
    visibility: z.enum(["public", "limited", "private"]).optional()
  },
  async ({ org, description, visibility }) => {
    const body: Record<string, string> = {};
    if (description !== undefined) body.description = description;
    if (visibility) body.visibility = visibility;
    if (!Object.keys(body).length) return ERR(new Error("没有提供任何要修改的字段"));
    try { return OK(await api.patchOrg(org, body)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "delete_organization",
  "删除一个组织（危险操作，组织下所有仓库一并删除，不可恢复）。",
  { org: z.string().describe("要删除的组织名") },
  async ({ org }) => {
    try { return OK(await api.deleteOrg(org)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "add_org_member",
  "把用户加入组织并授予角色（read=只读 / write=读写 / admin=管理）。对应权限的团队不存在时会自动创建。",
  {
    org: z.string(), username: z.string(),
    role: z.enum(["read", "write", "admin"]).default("write")
  },
  async ({ org, username, role }) => {
    try { return OK(await api.addOrgMember(org, username, role)); }
    catch (e) { return ERR(e); }
  }
);

server.tool(
  "remove_org_member",
  "把用户从组织的所有权限团队中移除。",
  { org: z.string(), username: z.string() },
  async ({ org, username }) => {
    try { return OK(await api.removeOrgMember(org, username)); }
    catch (e) { return ERR(e); }
  }
);

// ============ Pull 镜像（从任意 Git 地址建镜像仓库） ============
server.tool(
  "create_pull_mirror",
  "从外部 Git 地址（如 GitHub 私有仓库）创建一个自动同步的拉取镜像仓库。大仓库首次克隆可能需要数分钟，期间调用会一直等待，属正常现象；镜像创建后由 Gitea cron 按间隔自动同步。",
  {
    owner: z.string().describe("镜像仓库归属（用户或组织名）"),
    clone_addr: z.string().describe("源仓库克隆地址，如 https://github.com/you/repo.git"),
    repo_name: z.string().describe("镜像仓库名"),
    auth_token: z.string().optional().describe("源仓库访问 Token（私有仓库必填；过期会导致 401 Bad credentials）"),
    auth_username: z.string().optional(),
    auth_password: z.string().optional(),
    private: z.boolean().default(true).describe("镜像仓库是否私有"),
    mirror_interval: z.string().default("10m").describe("同步间隔，如 10m / 1h / 8h")
  },
  async ({ owner, clone_addr, repo_name, auth_token, auth_username, auth_password, private: priv, mirror_interval }) => {
    try {
      return OK(await api.createPullMirror(owner, {
        clone_addr, repo_name, auth_token, auth_username, auth_password,
        private: priv, mirror_interval
      }));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // 克隆超时 / 连接中断：镜像仓库可能已建好但内容为空。给出可操作的下一步，
      // 而不是让 AI 只看到 "fetch failed"。
      if (/fetch failed|ECONNRESET|ETIMEDOUT|socket hang up/i.test(msg)) {
        return ERR(new Error(
          `${msg} —— 迁移请求在网络层中断（常见于大仓库克隆超时或网络抖动）。` +
          `镜像仓库可能已创建但尚未克隆完成：先用 list_pull_mirrors 检查该仓库 empty 字段，` +
          `再视情况用 sync_mirror_now 重试，或稍等 Gitea cron 自动重试。`
        ));
      }
      return ERR(e);
    }
  }
);

// ============ 本机控制（经 WinGitServer 控制台 API，仅回环 + Token 鉴权） ============
const CONTROL_URL = process.env.WGS_CONTROL_URL || "";
const CONTROL_TOKEN = process.env.WGS_CONTROL_TOKEN || "";
async function control(method: string, p: string, body?: unknown) {
  const res = await fetch(`${CONTROL_URL}${p}`, {
    method,
    headers: { Authorization: `Bearer ${CONTROL_TOKEN}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!res.ok) throw new Error(`control [${res.status}] ${p}: ${await res.text()}`);
  return res.json();
}
function controlReady(): boolean { return !!CONTROL_URL; }
const CTRL_OFF = ERR(new Error("本机控制 API 未启用（需要 WinGitServer 主程序在运行并注入 WGS_CONTROL_URL）"));

server.tool(
  "service_status",
  "查看 Gitea / PostgreSQL 服务运行状态。",
  {},
  async () => { try { return controlReady() ? OK(await control("GET", "/status")) : CTRL_OFF; } catch (e) { return ERR(e); } }
);

server.tool(
  "service_start",
  "启动全部服务（Gitea + PostgreSQL）。",
  {},
  async () => { try { return controlReady() ? OK(await control("POST", "/service/start")) : CTRL_OFF; } catch (e) { return ERR(e); } }
);

server.tool(
  "service_stop",
  "停止全部服务（危险操作：会断开所有克隆与 Web 访问）。",
  {},
  async () => { try { return controlReady() ? OK(await control("POST", "/service/stop")) : CTRL_OFF; } catch (e) { return ERR(e); } }
);

server.tool(
  "service_restart",
  "重启全部服务（Gitea + PostgreSQL）。立即受理并返回 accepted —— 重启在后台执行，可能持续数分钟（停 PG ≤30s + Gitea 健康检查最长 120s），请用 service_status 轮询是否恢复，不要重复调用。",
  {},
  async () => { try { return controlReady() ? OK(await control("POST", "/service/restart")) : CTRL_OFF; } catch (e) { return ERR(e); } }
);

server.tool(
  "list_backups",
  "列出备份目录中的全部备份（名称 / 大小 / 时间）。",
  {},
  async () => { try { return controlReady() ? OK(await control("GET", "/backups")) : CTRL_OFF; } catch (e) { return ERR(e); } }
);

server.tool(
  "create_backup",
  "立即创建一次备份（pg_dump 数据库 + Gitea 配置；PG 未运行会自动拉起；数据量大时耗时较长）。备份天然含凭据（app.ini 口令 / SECRET_KEY / 数据库内容）：返回里 sensitive=true；若用户开启了加密备份则 encrypted=true。",
  {},
  async () => { try { return controlReady() ? OK(await control("POST", "/backups/create")) : CTRL_OFF; } catch (e) { return ERR(e); } }
);

server.tool(
  "verify_backup",
  "校验一个备份文件的完整性（tar.gz 是否可解、清单是否齐全）。加密备份需要 passphrase（可用 encrypted_backup_passphrase 参数传入）；未传时返回 needsPassphrase=true。",
  {
    file: z.string().describe("备份文件名（list_backups 返回的 name，不含路径）"),
    passphrase: z.string().optional().describe("加密备份的口令（仅 .tar.gz.enc 需要；不传则返回 needsPassphrase=true）")
  },
  async ({ file, passphrase }) => { try { return controlReady() ? OK(await control("POST", "/backups/verify", { file, passphrase })) : CTRL_OFF; } catch (e) { return ERR(e); } }
);

server.tool(
  "get_storage_paths",
  "读取当前存储路径配置与体检状态（仓库根 / LFS / 附件 / 头像）。",
  {},
  async () => { try { return controlReady() ? OK(await control("GET", "/storage/paths")) : CTRL_OFF; } catch (e) { return ERR(e); } }
);

// ============ MCP 资源（让 AI 免调工具即可读上下文） ============
// 资源是 MCP 的只读上下文通道：客户端可列出并读取，不需要逐个调工具。
server.registerResource(
  "repositories",
  "wgs://repos",
  { title: "仓库清单", description: "WinGitServer 上全部仓库的简要清单（名称 / 私有 / 描述 / 默认分支）", mimeType: "application/json" },
  async (uri: URL) => {
    try {
      const r: any = await api.listRepos(1, 50);
      const repos: any[] = (r && r.data) || [];
      const brief = repos.map(x => ({
        full_name: x.full_name, private: !!x.private, description: x.description || "",
        default_branch: x.default_branch, mirror: !!x.mirror, empty: !!x.empty
      }));
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(brief, null, 2) }] };
    } catch (e) {
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text: "读取仓库清单失败：" + (e instanceof Error ? e.message : String(e)) }] };
    }
  }
);

server.registerResource(
  "service-status",
  "wgs://status",
  { title: "服务状态", description: "Gitea / PostgreSQL 是否在运行、端口；只读模式是否开启", mimeType: "application/json" },
  async (uri: URL) => {
    const info: any = { readonly: READONLY, controlApi: !!process.env.WGS_CONTROL_URL };
    try {
      if (process.env.WGS_CONTROL_URL) {
        const res = await fetch(`${process.env.WGS_CONTROL_URL}/status`, {
          headers: { Authorization: `Bearer ${process.env.WGS_CONTROL_TOKEN || ""}` },
          signal: AbortSignal.timeout(5000)
        });
        info.control = res.ok ? await res.json() : { ok: false, status: res.status };
      } else {
        const res = await fetch(`${(process.env.GITEA_URL || "http://127.0.0.1:3000").replace(/\/$/, "")}/api/healthz`, { signal: AbortSignal.timeout(5000) });
        info.giteaHealth = res.status;
      }
    } catch (e) {
      info.error = e instanceof Error ? e.message : String(e);
    }
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(info, null, 2) }] };
  }
);

// ============ 启动 ============
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("[gitea-mcp] started, connecting to", process.env.GITEA_URL || "http://127.0.0.1:3000", READONLY ? "(READONLY)" : "");









