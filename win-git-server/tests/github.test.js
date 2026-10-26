// tests/github.test.js — GitHub PAT 登录 / 仓库管理 / 凭据镜像
// 全部走注入的假 fetch，离线可跑；只测主进程逻辑，不测真实 GitHub。
'use strict';
require('./_setup');

const test = require('node:test');
const assert = require('node:assert/strict');

const store = require('../src/main/store');
const secret = require('../src/main/secret-store');
const github = require('../src/main/github');

// ============ 假 fetch 基建 ============
// 路由表：match(path) 返回 { status, body, headers }；抛错模拟网络故障
let routes = [];
let lastCalls = [];
function fakeResponse({ status = 200, body = {}, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    arrayBuffer: async () => new ArrayBuffer(0),
    headers: { get: (name) => headers[name.toLowerCase()] ?? null }
  };
}
function setRoutes(list) { routes = list; lastCalls = []; }
function fakeFetch(url, opts = {}) {
  lastCalls.push({ url, opts });
  for (const r of routes) {
    if (r.match.test(url)) {
      if (r.reject) throw Object.assign(new Error(r.reject), { name: r.name || 'Error' });
      return Promise.resolve(fakeResponse(r));
    }
  }
  return Promise.resolve(fakeResponse({ status: 404, body: { message: 'Not Found' } }));
}
github._setFetch(fakeFetch);

const GITHUB_RE = /^https:\/\/api\.github\.com/;
const TOKEN = 'ghp_testToken1234567890';

function resetState() {
  store.set('githubToken', '');
  store.set('githubUser', '');
}

// ============ 登录 ============
test('github: login 空值 / 非 Token 格式直接拒绝（不打 API）', async () => {
  resetState();
  setRoutes([]);
  assert.equal((await github.login('')).ok, false);
  assert.equal((await github.login('   ')).ok, false);
  const r = await github.login('not-a-token');
  assert.equal(r.ok, false);
  assert.match(r.error, /settings\/tokens/);
  assert.equal(lastCalls.length, 0, '格式不对不应发出网络请求');
});

test('github: login 401 → 明确的"Token 无效或已过期"', async () => {
  resetState();
  setRoutes([{ match: GITHUB_RE, status: 401, body: { message: 'Bad credentials' } }]);
  const r = await github.login(TOKEN);
  assert.equal(r.ok, false);
  assert.match(r.error, /无效或已过期/);
  assert.equal(store.get('githubToken'), '', '失败的登录不能落盘');
});

test('github: login 成功 → 保存 Token + 账号信息，解析 x-oauth-scopes', async () => {
  resetState();
  setRoutes([{
    match: GITHUB_RE,
    status: 200,
    body: { login: 'octocat', name: 'The Octocat', avatar_url: 'https://avatars.githubusercontent.com/u/1', public_repos: 8 },
    headers: { 'x-oauth-scopes': 'repo, delete_repo' }
  }]);
  const r = await github.login(TOKEN);
  assert.equal(r.ok, true);
  assert.equal(r.user.login, 'octocat');
  assert.deepEqual(r.user.scopes, ['repo', 'delete_repo']);
  assert.equal(store.get('githubToken'), TOKEN, 'Token 应落盘');
  const saved = JSON.parse(store.get('githubUser'));
  assert.equal(saved.login, 'octocat');
  assert.ok('avatarData' in saved, '账号信息里应有 data URL 头像字段');
});

test('github: login 网络故障 → 归一化的中文错误', async () => {
  resetState();
  setRoutes([{ match: GITHUB_RE, reject: 'getaddrinfo ENOTFOUND', name: 'Error' }]);
  const r = await github.login(TOKEN);
  assert.equal(r.ok, false);
  assert.match(r.error, /网络错误/);
});

// ============ 状态 ============
test('github: status 未登录 → loggedIn:false', async () => {
  resetState();
  setRoutes([]);
  const st = await github.status();
  assert.equal(st.loggedIn, false);
});

test('github: status 在线 → fresh 账号信息', async () => {
  store.set('githubToken', TOKEN);
  setRoutes([{
    match: GITHUB_RE, status: 200,
    body: { login: 'octocat', name: 'The Octocat', avatar_url: 'https://avatars.githubusercontent.com/u/1' },
    headers: { 'x-oauth-scopes': 'repo' }
  }]);
  const st = await github.status();
  assert.equal(st.loggedIn, true);
  assert.equal(st.fresh, true);
  assert.equal(st.user.login, 'octocat');
});

test('github: status 401 → expired 而不是假在线', async () => {
  store.set('githubToken', TOKEN);
  setRoutes([{ match: GITHUB_RE, status: 401, body: { message: 'Bad credentials' } }]);
  const st = await github.status();
  assert.equal(st.loggedIn, false);
  assert.equal(st.expired, true);
});

test('github: status 网络不通 → 回退缓存账号 + unverified 标记（不能把人"登出"）', async () => {
  store.set('githubToken', TOKEN);
  store.set('githubUser', JSON.stringify({ login: 'cached', name: 'Cached User', avatarData: '', scopes: ['repo'] }));
  setRoutes([{ match: GITHUB_RE, reject: 'timeout', name: 'TimeoutError' }]);
  const st = await github.status();
  assert.equal(st.loggedIn, true, '网络故障不能等于登出');
  assert.equal(st.unverified, true);
  assert.equal(st.user.login, 'cached');
});

test('github: logout 清空凭据', async () => {
  store.set('githubToken', TOKEN);
  store.set('githubUser', '{"login":"x"}');
  const r = github.logout();
  assert.equal(r.ok, true);
  assert.equal(store.get('githubToken'), '');
  assert.equal(store.get('githubUser'), '');
});

// ============ 仓库列表 / 创建 / 删除 ============
test('github: listRepos 未登录 → 报错', async () => {
  resetState();
  setRoutes([]);
  assert.equal((await github.listRepos()).ok, false);
});

test('github: listRepos 精简映射 + Link 头翻页', async () => {
  store.set('githubToken', TOKEN);
  setRoutes([{
    match: GITHUB_RE,
    status: 200,
    body: [{
      full_name: 'octocat/demo', name: 'demo', private: true, description: 'hi',
      language: 'Go', stargazers_count: 3, pushed_at: '2026-10-26T00:00:00Z',
      html_url: 'https://github.com/octocat/demo', clone_url: 'https://github.com/octocat/demo.git',
      permissions: { push: true, admin: false }
    }],
    headers: { link: '<https://api.github.com/user/repos?page=2>; rel="next", <...>; rel="last"' }
  }]);
  const r = await github.listRepos({ page: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.hasMore, true);
  const x = r.repos[0];
  assert.equal(x.fullName, 'octocat/demo');
  assert.equal(x.private, true);
  assert.equal(x.stars, 3);
  assert.equal(x.permissions.push, true);
  assert.match(lastCalls[0].url, /per_page=30&page=1/);
});

test('github: createRepo 名称校验 + 422 归一化', async () => {
  store.set('githubToken', TOKEN);
  setRoutes([{ match: /\/user\/repos$/, status: 422, body: { message: 'name already exists' } }]);
  assert.equal((await github.createRepo({ name: '' })).ok, false);
  assert.equal((await github.createRepo({ name: 'bad name!' })).ok, false);
  const r = await github.createRepo({ name: 'demo', isPrivate: true });
  assert.equal(r.ok, false);
  assert.match(r.error, /校验失败|已存在/);
});

test('github: createRepo 成功路径带 private/description', async () => {
  store.set('githubToken', TOKEN);
  setRoutes([{ match: /\/user\/repos$/, status: 201, body: { full_name: 'octocat/demo', name: 'demo', private: true, html_url: 'https://github.com/octocat/demo', clone_url: 'https://github.com/octocat/demo.git' } }]);
  const r = await github.createRepo({ name: 'demo', isPrivate: true, description: 'd' });
  assert.equal(r.ok, true);
  const body = JSON.parse(lastCalls[0].opts.body);
  assert.equal(body.private, true);
  assert.equal(body.description, 'd');
});

test('github: deleteRepo 403 → 提示缺 delete_repo 权限；404 → 仓库不存在', async () => {
  store.set('githubToken', TOKEN);
  setRoutes([{ match: /\/repos\/octocat\/demo$/, status: 403, body: { message: 'Must have admin rights' } }]);
  let r = await github.deleteRepo('octocat/demo');
  assert.equal(r.ok, false);
  assert.match(r.error, /权限不足|delete_repo/);

  setRoutes([{ match: /\/repos\/octocat\/demo$/, status: 404, body: { message: 'Not Found' } }]);
  r = await github.deleteRepo('octocat/demo');
  assert.equal(r.ok, false);
  assert.match(r.error, /不存在/);

  setRoutes([{ match: /\/repos\/octocat\/demo$/, status: 204, body: {} }]);
  r = await github.deleteRepo('octocat/demo');
  assert.equal(r.ok, true);
});

test('github: deleteRepo 拒绝非 owner/repo 格式', async () => {
  store.set('githubToken', TOKEN);
  setRoutes([]);
  assert.equal((await github.deleteRepo('just-a-name')).ok, false);
  assert.equal(lastCalls.length, 0);
});

// ============ 镜像 ============
test('github: mirrorPull / mirrorPush 在 Gitea 未启动时给出可行动的错误', async () => {
  store.set('githubToken', TOKEN);
  setRoutes([]);
  const p = await github.mirrorPull({ cloneUrl: 'https://github.com/a/b.git' });
  assert.equal(p.ok, false);
  assert.match(p.error, /Gitea 未启动/);
  const s = await github.mirrorPush({ fullName: 'a/b' });
  assert.equal(s.ok, false);
  assert.match(s.error, /Gitea 未启动/);
});

test('github: mirrorPull 登录时 migrate 自动带 auth_token（私有仓库可拉）', async () => {
  store.set('githubToken', TOKEN);
  store.set('giteaPort', 13000);
  store.set('giteaApiToken', 'gitea-token');
  // 让 gitea.isRunning() 为真：直接替换 require.cache 的 isRunning
  const gitea = require('../src/main/gitea');
  const origIsRunning = gitea.isRunning;
  gitea.isRunning = () => true;
  try {
    setRoutes([
      { match: /^http:\/\/127\.0\.0\.1:13000/, status: 201, body: { full_name: 'gitadmin/b' } }
    ]);
    const r = await github.mirrorPull({ cloneUrl: 'https://github.com/octocat/b.git', name: 'b', isPrivate: true });
    assert.equal(r.ok, true);
    assert.equal(r.repo, 'gitadmin/b');
    const body = JSON.parse(lastCalls[0].opts.body);
    assert.equal(body.auth_token, TOKEN, 'migrate 必须带上 GitHub Token');
    assert.equal(body.mirror, true);
    assert.equal(lastCalls[0].opts.headers.Authorization, 'token gitea-token');
  } finally {
    gitea.isRunning = origIsRunning;
  }
});

test('github: authUrl 只对 github.com 且已登录时嵌凭据', () => {
  resetState();
  assert.equal(github.authUrl('https://github.com/a/b.git'), 'https://github.com/a/b.git', '未登录原样返回');
  assert.equal(github.authUrl('https://gitlab.com/a/b.git'), 'https://gitlab.com/a/b.git', '非 github.com 不动');
  store.set('githubToken', TOKEN);
  assert.equal(
    github.authUrl('https://github.com/a/b.git'),
    `https://x-access-token:${TOKEN}@github.com/a/b.git`
  );
});

// ============ 安全 ============
test('github: githubToken 必须在 secret-store 加密字段清单里', () => {
  assert.ok(secret.SECRET_FIELDS.includes('githubToken'),
    'githubToken 与密码同级敏感，漏掉就是明文落盘');
});
