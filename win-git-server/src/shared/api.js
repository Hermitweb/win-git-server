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
const addPushMirror = (owner, repo, githubUrl, githubUser, githubToken) => {
  return req('POST', `/api/v1/repos/${owner}/${repo}/mirrors`, {
    remote_address: githubUrl,
    interval: '8h',
    push: true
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
