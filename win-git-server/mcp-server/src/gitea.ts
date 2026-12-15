// Gitea REST API 客户端
const BASE = (process.env.GITEA_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const TOKEN = process.env.GITEA_TOKEN || "";

// 防御性校验：GITEA_URL 来自环境变量，只允许 http/https。
// 非法值宁可启动即断连，也不把带 Token 的请求发去意外的地方。
try {
  const u = new URL(BASE);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("protocol");
} catch {
  console.error(`[gitea-mcp] GITEA_URL 非法（须为 http/https URL）: ${BASE}`);
  process.exit(1);
}

if (!TOKEN) {
  console.error("[gitea-mcp] 环境变量 GITEA_TOKEN 未设置");
}

export async function giteaFetch(
  method: string,
  path: string,
  body?: unknown,
  raw = false
): Promise<any> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `token ${TOKEN}`,
      "Content-Type": "application/json",
      Accept: raw ? "application/octet-stream" : "application/json"
    },
    body: body ? JSON.stringify(body) : undefined
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Gitea API [${res.status}] ${method} ${path}: ${text}`);
  }
  if (raw) return Buffer.from(await res.arrayBuffer()).toString("utf-8");
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) return res.json();
  return res.text();
}

export const api = {
  // 仓库
  listRepos: (page = 1, limit = 50) =>
    giteaFetch("GET", `/api/v1/repos/search?page=${page}&limit=${limit}`),
  getRepo: (owner: string, repo: string) =>
    giteaFetch("GET", `/api/v1/repos/${owner}/${repo}`),
  createRepo: (body: { name: string; private?: boolean; description?: string }) =>
    giteaFetch("POST", "/api/v1/user/repos", body),
  deleteRepo: (owner: string, repo: string) =>
    giteaFetch("DELETE", `/api/v1/repos/${owner}/${repo}`),

  // 文件 / 目录
  listTree: (owner: string, repo: string, path = "", ref = "main") =>
    giteaFetch(
      "GET",
      `/api/v1/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`
    ),
  getFile: (owner: string, repo: string, path: string, ref = "main") =>
    giteaFetch(
      "GET",
      `/api/v1/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`,
      undefined,
      true
    ),
  createOrUpdateFile: (
    owner: string,
    repo: string,
    path: string,
    content: string,
    commitMessage: string,
    branch = "main",
    sha?: string
  ) =>
    giteaFetch("POST", `/api/v1/repos/${owner}/${repo}/contents/${path}`, {
      content: Buffer.from(content).toString("base64"),
      message: commitMessage,
      branch,
      sha
    }),

  // 分支 / 提交
  listBranches: (owner: string, repo: string) =>
    giteaFetch("GET", `/api/v1/repos/${owner}/${repo}/branches`),
  createBranch: (owner: string, repo: string, newName: string, oldRef: string) =>
    giteaFetch("POST", `/api/v1/repos/${owner}/${repo}/branches`, {
      new_branch_name: newName,
      old_ref_name: oldRef
    }),
  listCommits: (owner: string, repo: string, sha = "main", limit = 20) =>
    giteaFetch(
      "GET",
      `/api/v1/repos/${owner}/${repo}/commits?sha=${encodeURIComponent(sha)}&limit=${limit}`
    ),

  // PR
  listPRs: (owner: string, repo: string, state = "open") =>
    giteaFetch("GET", `/api/v1/repos/${owner}/${repo}/pulls?state=${state}&limit=50`),
  getPR: (owner: string, repo: string, index: number) =>
    giteaFetch("GET", `/api/v1/repos/${owner}/${repo}/pulls/${index}`),
  createPR: (
    owner: string,
    repo: string,
    title: string,
    head: string,
    base: string,
    body = ""
  ) =>
    giteaFetch("POST", `/api/v1/repos/${owner}/${repo}/pulls`, {
      title, head, base, body
    }),
  mergePR: (owner: string, repo: string, index: number, strategy = "merge") =>
    giteaFetch(`POST`, `/api/v1/repos/${owner}/${repo}/pulls/${index}/merge`, {
      Do: strategy
    }),
  reviewPR: (owner: string, repo: string, index: number, content: string) =>
    giteaFetch("POST", `/api/v1/repos/${owner}/${repo}/issues/${index}/comments`, {
      body: content
    }),

  // Issue
  listIssues: (owner: string, repo: string, state = "open") =>
    giteaFetch("GET", `/api/v1/repos/${owner}/${repo}/issues?state=${state}&type=issues`),
  createIssue: (owner: string, repo: string, title: string, body = "", labels: number[] = []) =>
    giteaFetch("POST", `/api/v1/repos/${owner}/${repo}/issues`, {
      title, body, labels
    }),
  commentIssue: (owner: string, repo: string, index: number, body: string) =>
    giteaFetch("POST", `/api/v1/repos/${owner}/${repo}/issues/${index}/comments`, { body }),

  // 用户 / 协作者
  listUsers: () => giteaFetch("GET", "/api/v1/admin/users"),
  addCollaborator: (owner: string, repo: string, username: string, permission = "write") =>
    giteaFetch("PUT", `/api/v1/repos/${owner}/${repo}/collaborators/${username}`, {
      permission
    }),

  // 镜像
  // 注意：Gitea 的推送镜像端点路径为 push_mirrors；旧代码用错了端点（返回 404）。
  listPushMirrors: (owner: string, repo: string) =>
    giteaFetch("GET", `/api/v1/repos/${owner}/${repo}/push_mirrors`),
  addPushMirror: (
    owner: string,
    repo: string,
    address: string,
    opts: { interval?: string; sync_on_commit?: boolean; remote_username?: string; remote_password?: string } = {}
  ) =>
    giteaFetch("POST", `/api/v1/repos/${owner}/${repo}/push_mirrors`, {
      remote_address: address,
      interval: opts.interval || "8h",
      sync_on_commit: opts.sync_on_commit ?? true,
      remote_username: opts.remote_username,
      remote_password: opts.remote_password
    }),
  deletePushMirror: (owner: string, repo: string, name: string) =>
    giteaFetch("DELETE", `/api/v1/repos/${owner}/${repo}/push_mirrors/${encodeURIComponent(name)}`),
  /** 立即触发一次拉取镜像同步（仓库必须是拉取镜像，否则 Gitea 返回 400） */
  mirrorSync: (owner: string, repo: string) =>
    giteaFetch("POST", `/api/v1/repos/${owner}/${repo}/mirror-sync`),

  // ---- 管理员：用户 ----
  createUser: (body: { username: string; email: string; password: string; must_change_password?: boolean; full_name?: string }) =>
    giteaFetch("POST", "/api/v1/admin/users", body),
  patchUser: (username: string, body: { email?: string; full_name?: string; password?: string }) =>
    giteaFetch("PATCH", `/api/v1/admin/users/${username}`, body),
  deleteUser: (username: string) =>
    giteaFetch("DELETE", `/api/v1/admin/users/${username}`),

  // ---- 仓库设置 ----
  patchRepo: (owner: string, repo: string, body: { name?: string; description?: string; private?: boolean; archived?: boolean; website?: string }) =>
    giteaFetch("PATCH", `/api/v1/repos/${owner}/${repo}`, body),
  deleteBranch: (owner: string, repo: string, branch: string) =>
    giteaFetch("DELETE", `/api/v1/repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}`),
  removeCollaborator: (owner: string, repo: string, username: string) =>
    giteaFetch("DELETE", `/api/v1/repos/${owner}/${repo}/collaborators/${username}`),

  // ---- Issue / PR 生命周期 ----
  patchIssue: (owner: string, repo: string, index: number, body: { state?: string; title?: string; body?: string }) =>
    giteaFetch("PATCH", `/api/v1/repos/${owner}/${repo}/issues/${index}`, body),
  patchPull: (owner: string, repo: string, index: number, body: { state?: string; title?: string; body?: string }) =>
    giteaFetch("PATCH", `/api/v1/repos/${owner}/${repo}/pulls/${index}`, body),

  // ---- 组织 ----
  listOrgs: () => giteaFetch("GET", "/api/v1/orgs?limit=50"),
  createOrg: (body: { username: string; description?: string; visibility?: string }) =>
    giteaFetch("POST", "/api/v1/orgs", body),
  patchOrg: (org: string, body: { description?: string; visibility?: string }) =>
    giteaFetch("PATCH", `/api/v1/orgs/${org}`, body),
  deleteOrg: (org: string) => giteaFetch("DELETE", `/api/v1/orgs/${org}`),
  addOrgMember: async (org: string, username: string, role = "write") => {
    const teams: any[] = await giteaFetch("GET", `/api/v1/orgs/${org}/teams`);
    let team = teams.find((t) => t.permission === role || t.name === role);
    if (!team) {
      team = await giteaFetch("POST", `/api/v1/orgs/${org}/teams`, {
        name: role,
        permission: role,
        units: ["repo.code", "repo.issues", "repo.pulls", "repo.releases", "repo.wiki"]
      });
    }
    await giteaFetch("PUT", `/api/v1/teams/${team.id}/members/${username}`);
    return { org, username, role, teamId: team.id, teamName: team.name };
  },
  removeOrgMember: async (org: string, username: string) => {
    const teams: any[] = await giteaFetch("GET", `/api/v1/orgs/${org}/teams`);
    const removedFrom: string[] = [];
    for (const t of teams) {
      try {
        await giteaFetch("DELETE", `/api/v1/teams/${t.id}/members/${username}`);
        removedFrom.push(t.name);
      } catch { /* 不在该团队，跳过 */ }
    }
    return { org, username, removedFrom };
  },

  // ---- Pull 镜像（Gitea 迁移 API，可带 GitHub Token 建私有镜像） ----
  createPullMirror: (owner: string, body: { clone_addr: string; repo_name: string; auth_token?: string; auth_username?: string; auth_password?: string; private?: boolean; mirror_interval?: string }) =>
    giteaFetch("POST", `/api/v1/repos/${owner}/migrate`, {
      clone_addr: body.clone_addr,
      repo_name: body.repo_name,
      mirror: true,
      mirror_interval: body.mirror_interval || "8h",
      auth_token: body.auth_token,
      auth_username: body.auth_username,
      auth_password: body.auth_password,
      private: body.private ?? true
    }),

  // ---- 搜索 ----
  searchRepos: (q: string, page = 1, limit = 30) =>
    giteaFetch(
      "GET",
      `/api/v1/repos/search?q=${encodeURIComponent(q)}&page=${page}&limit=${limit}`
    ),

  // ---- Release ----
  listReleases: (owner: string, repo: string, page = 1, limit = 30) =>
    giteaFetch("GET", `/api/v1/repos/${owner}/${repo}/releases?page=${page}&limit=${limit}`),
  createRelease: (
    owner: string,
    repo: string,
    body: { tag_name: string; name?: string; body?: string; draft?: boolean; prerelease?: boolean; target_commitish?: string }
  ) =>
    giteaFetch("POST", `/api/v1/repos/${owner}/${repo}/releases`, {
      tag_name: body.tag_name,
      name: body.name || body.tag_name,
      body: body.body || "",
      draft: !!body.draft,
      prerelease: !!body.prerelease,
      target_commitish: body.target_commitish
    })
};



