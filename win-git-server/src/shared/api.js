// Gitea OpenAPI 封装（渲染进程和主进程共用）
const fetch = require('node-fetch');

let BASE = '';
let TOKEN = '';

function configure(base, token) {
  BASE = base.replace(/\/$/, '');
  TOKEN = token;
}

async function req(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Authorization': `token ${TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[${res.status}] ${text}`);
  }
  return res.json();
}

// ===== 仓库 =====
const listRepos   = ()            => req('GET', '/api/v1/repos/search?limit=50');
const createRepo  = (org, name)   => req('POST', '/api/v1/user/repos', { name, private: true });
const deleteRepo  = (owner, repo) => req('DELETE', `/api/v1/repos/${owner}/${repo}`);

// ===== 用户 =====
const listUsers   = () => req('GET', '/api/v1/admin/users');
const createUser  = (u) => req('POST', '/api/v1/admin/users', u);
const deleteUser  = (username) => req('DELETE', `/api/v1/admin/users/${username}`);

// ===== GitHub 镜像 =====
// 从 GitHub 拉取
const addPullMirror = async (githubCloneUrl, mirrorName) => {
  return req('POST', '/api/v1/repos/migrate', {
    clone_addr: githubCloneUrl,
    repo_name: mirrorName,
    mirror: true,
    private: true
  });
};

// 推送到 GitHub（在已有仓库上添加 push mirror）
// Gitea 1.22 的端点是 /push_mirrors（旧的 /mirrors + push:true 已废弃）；
// 凭据嵌进地址里，私有仓库才能推。token 只在主进程拼接，不进渲染层。
const addPushMirror = (owner, repo, githubUrl, githubToken) => {
  const address = githubToken
    ? String(githubUrl).replace(/^https:\/\//i, `https://x-access-token:${encodeURIComponent(githubToken)}@`)
    : githubUrl;
  return req('POST', `/api/v1/repos/${owner}/${repo}/push_mirrors`, {
    remote_address: address,
    interval: '8h',
    sync_on_commit: true,
    push_update: true
  });
};

const listMirrors = (owner, repo) => req('GET', `/api/v1/repos/${owner}/${repo}/mirrors`);

// ===== 首次安装：创建管理员 + 生成 API Token =====
const createAdmin = async (username, password, email) => {
  return req('POST', '/api/v1/admin/users', {
    username, password, email, admin: true, send_notify: false
  });
};

const generateToken = async (username, name) => {
  return req('POST', `/api/v1/users/${username}/tokens`, { name });
};

module.exports = {
  configure,
  listRepos, createRepo, deleteRepo,
  listUsers, createUser, deleteUser,
  addPullMirror, addPushMirror, listMirrors,
  createAdmin, generateToken
};
