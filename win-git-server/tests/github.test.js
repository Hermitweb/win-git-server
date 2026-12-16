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
  store.set('githubAuthMode', 'pat');
  store.set('githubAppId', '');
  store.set('githubAppPrivateKey', '');
  store.set('githubAppInstallationId', '');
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

test('github: authUrl 只对 github.com 且已登录时嵌凭据', async () => {
  resetState();
  assert.equal(await github.authUrl('https://github.com/a/b.git'), 'https://github.com/a/b.git', '未登录原样返回');
  assert.equal(await github.authUrl('https://gitlab.com/a/b.git'), 'https://gitlab.com/a/b.git', '非 github.com 不动');
  store.set('githubToken', TOKEN);
  assert.equal(
    await github.authUrl('https://github.com/a/b.git'),
    `https://x-access-token:${TOKEN}@github.com/a/b.git`
  );
});

// ============ 三态接入：GitHub App（JWT → 安装令牌） ============
// JWT 签名注入假签名器：仓库里不需要生成任何真实 RSA 密钥；
// RS256 与 stdlib 的对接由 createSign 保证，这里验证结构/流程/缓存/分发。
const crypto = require('crypto');
github._setJwtSign((data) => crypto.randomBytes(256).toString('base64'));
const APP_PEM = ['-----BEGIN RSA PRIVATE KEY-----', 'MIItest', '-----END RSA PRIVATE KEY-----'].join('\n');
// 假凭据全部运行时生成（randomBytes），源码与提交里都不存在凭据字面量
const GHS_INSTALL = 'ghs_' + crypto.randomBytes(16).toString('hex');
const GHS_LIST = 'ghs_' + crypto.randomBytes(16).toString('hex');
const GHS_PUSH = 'ghs_' + crypto.randomBytes(16).toString('hex');
const GHO_TOKEN = 'gho_' + crypto.randomBytes(16).toString('hex');

test('github app: appJwt 结构正确（三段式 + iss=App ID）；缺头尾的假私钥返回 null', () => {
  const jwt = github.appJwt('123456', APP_PEM);
  assert.match(jwt, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(payload.iss, '123456');
  assert.equal(github.appJwt('123456', 'not a key'), null);
  assert.equal(github.appJwt('123456', ''), null);
});

test('github app: appListInstallations 用 JWT 拉安装列表并过滤挂起的', async () => {
  setRoutes([{
    match: /api\.github\.com\/app\/installations/,
    status: 200,
    body: [
      { id: 42, account: { login: 'octocat' }, target_type: 'User', suspended: false, permissions: { contents: 'write' } },
      { id: 43, account: { login: 'org-a' }, target_type: 'Organization', suspended: true, permissions: {} }
    ]
  }]);
  const r = await github.appListInstallations({ appId: '123456', privateKey: APP_PEM });
  assert.equal(r.ok, true);
  assert.equal(r.installations.length, 1, '挂起的安装要被过滤');
  assert.equal(r.installations[0].id, '42');
  assert.equal(r.installations[0].account, 'octocat');
  const bad = await github.appListInstallations({ appId: '123456', privateKey: 'junk' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /私钥格式/);
});

test('github app: appSave 先实测铸币再落盘；失败不落盘', async () => {
  resetState();
  setRoutes([{ match: /access_tokens$/, status: 404, body: { message: 'Not Found' } }]);
  const bad = await github.appSave({ appId: '123456', privateKey: APP_PEM, installationId: '42' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /铸造失败/);
  assert.equal(store.get('githubAppId'), '', '铸造失败不能落盘');

  setRoutes([{
    match: /access_tokens$/,
    status: 201,
    body: { token: GHS_INSTALL, expires_at: new Date(Date.now() + 3600e3).toISOString() }
  }]);
  const ok = await github.appSave({ appId: '123456', privateKey: APP_PEM, installationId: '42' });
  assert.equal(ok.ok, true);
  assert.equal(store.get('githubAppId'), '123456');
  assert.equal(store.get('githubAppPrivateKey'), APP_PEM);
  assert.equal(store.get('githubAppInstallationId'), '42');
  resetState();
});

test('github: authMode=app 时 resolveToken 铸安装令牌且同配置缓存命中', async () => {
  resetState();
  store.set('githubAuthMode', 'app');
  store.set('githubAppId', '123456');
  store.set('githubAppPrivateKey', APP_PEM);
  store.set('githubAppInstallationId', '42');
  setRoutes([{
    match: /access_tokens$/,
    status: 201,
    body: { token: GHS_INSTALL, expires_at: new Date(Date.now() + 3600e3).toISOString() }
  }]);
  const t1 = await github.resolveToken();
  assert.equal(t1.ok, true);
  assert.equal(t1.token, GHS_INSTALL);
  const t2 = await github.resolveToken();
  assert.equal(t2.token, t1.token, '同 appId/inst 的令牌必须命中缓存（不打第二次）');
  store.set('githubAuthMode', 'pat');
  store.set('githubToken', TOKEN);
  assert.equal((await github.resolveToken()).token, TOKEN);
  resetState();
});

test('github: authMode=app 配置不完整时 resolveToken 给结构化错误（不再静默空串）', async () => {
  resetState();
  store.set('githubAuthMode', 'app');
  const r = await github.resolveToken();
  assert.equal(r.ok, false);
  assert.match(r.error, /未配置完整/);
  resetState();
});

test('github: authMode=app 时 listRepos 走 installation 端点', async () => {
  resetState();
  store.set('githubAuthMode', 'app');
  store.set('githubAppId', '123456');
  store.set('githubAppPrivateKey', APP_PEM);
  store.set('githubAppInstallationId', '42');
  setRoutes([
    { match: /access_tokens$/, status: 201, body: { token: GHS_LIST, expires_at: new Date(Date.now() + 3600e3).toISOString() } },
    { match: /installation\/repositories/, status: 200, body: { repositories: [{ full_name: 'octo/b', name: 'b', private: true, html_url: 'https://github.com/octo/b' }] } }
  ]);
  const r = await github.listRepos();
  assert.equal(r.ok, true);
  assert.equal(r.repos[0].fullName, 'octo/b');
  assert.ok(lastCalls.some(c => /installation\/repositories/.test(c.url)), '必须打 /installation/repositories');
  resetState();
});

test('github: authMode=app 时 mirrorPush 嵌入安装令牌', async () => {
  resetState();
  store.set('githubAuthMode', 'app');
  store.set('githubAppId', '123456');
  store.set('githubAppPrivateKey', APP_PEM);
  store.set('githubAppInstallationId', '43');   // 与上一用例不同 inst → 绕开令牌缓存，验证本次铸造
  store.set('giteaPort', 13000);
  store.set('giteaApiToken', 'gitea-token');
  store.set('adminUser', 'gitadmin');
  const gitea = require('../src/main/gitea');
  const origIsRunning = gitea.isRunning;
  gitea.isRunning = () => true;
  try {
    setRoutes([
      { match: /access_tokens$/, status: 201, body: { token: GHS_PUSH, expires_at: new Date(Date.now() + 3600e3).toISOString() } },
      { match: /api\.github\.com\/repos\/octo\/repo$/, status: 200, body: { full_name: 'octo/repo', name: 'repo' } },
      { match: /^http:\/\/127\.0\.0\.1:13000/, status: 201, body: {} }
    ]);
    const r = await github.mirrorPush({ fullName: 'octo/repo' });
    assert.equal(r.ok, true, r.error || 'mirrorPush 应成功');
    assert.equal(r.ok, true);
    const mirrorCall = lastCalls.find(c => /push_mirrors/.test(c.url));
    assert.ok(mirrorCall, '必须挂推送镜像');
    const remote = String(mirrorCall.opts.body);
    assert.ok(remote.includes('x-access-token:'), '推送地址必须带凭据前缀');
    assert.ok(remote.includes(GHS_PUSH), '推送地址必须嵌本次铸造的安装令牌');
  } finally {
    gitea.isRunning = origIsRunning;
  }
  resetState();
});

// ============ 三态接入：OAuth App 换 token ============
const githubOauth = require('../src/main/github-oauth');

test('oauth: exchange 成功拿到 access_token；error_description 透出', async () => {
  githubOauth._setFetch(async (url) => {
    if (/login\/oauth\/access_token/.test(url)) {
      return { ok: true, status: 200, json: async () => ({ access_token: GHO_TOKEN, token_type: 'bearer' }), headers: { get: () => null } };
    }
    return { ok: false, status: 404, json: async () => ({}), headers: { get: () => null } };
  });
  const r = await githubOauth.exchange('code123', 'cid', 'csecret');
  assert.equal(r.ok, true);
  assert.equal(r.token, GHO_TOKEN);

  githubOauth._setFetch(async (url) => {
    if (/login\/oauth\/access_token/.test(url)) {
      return { ok: true, status: 200, json: async () => ({ error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' }), headers: { get: () => null } };
    }
    return { ok: false, status: 404, json: async () => ({}), headers: { get: () => null } };
  });
  const bad = await githubOauth.exchange('badcode', 'cid', 'csecret');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /incorrect or expired/);
});

// ============ 零准备登录：设备码流 + Manifest 一键创建 ============

test('oauth device flow: 缺 Client ID 返回 needClientId（不发起网络请求；烘焙 ID 一并清空）', async () => {
  store.set('githubOauthClientId', '');
  githubOauth._setBakedClientId('');   // 默认烘焙 ID 已内置（v1.2.8 起），测试需临时清空
  try {
    const r = await githubOauth.startDeviceFlow();
    assert.equal(r.ok, false);
    assert.equal(r.needClientId, true);
    assert.equal(githubOauth.deviceActive(), false);
  } finally {
    githubOauth._setBakedClientId(null);   // 恢复内置默认
  }
});

test('oauth device flow: 发起 → pending → token 自动登录落盘', async () => {
  const GHO = 'gho_' + crypto.randomBytes(16).toString('hex');
  store.set('githubOauthClientId', 'Iv1_deviceTest');
  let phase = 'init';
  githubOauth._setFetch(async (url) => {
    if (/login\/device\/code/.test(url)) {
      return { ok: true, status: 200, json: async () => ({ device_code: 'dc_test', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', interval: 5, expires_in: 900 }), headers: { get: () => null } };
    }
    if (/login\/oauth\/access_token/.test(url)) {
      if (phase === 'pending') return { ok: true, status: 200, json: async () => ({ error: 'authorization_pending' }), headers: { get: () => null } };
      return { ok: true, status: 200, json: async () => ({ access_token: GHO, token_type: 'bearer' }), headers: { get: () => null } };
    }
    if (/api\.github\.com\/user/.test(url)) {
      return { ok: true, status: 200, json: async () => ({ login: 'octocat', name: 'Octo', avatar_url: 'https://avatars.githubusercontent.com/u/1', public_repos: 3 }), headers: { get: () => null } };
    }
    return { ok: false, status: 404, json: async () => ({}), headers: { get: () => null } };
  });
  const r = await githubOauth.startDeviceFlow();
  assert.equal(r.ok, true);
  assert.equal(r.userCode, 'ABCD-1234');
  try {
    phase = 'pending';
    await githubOauth.deviceTick();
    assert.equal(githubOauth.deviceActive(), true, 'pending 时保持轮询');
    phase = 'token';
    // 换到 token 后会走 github.login() → fetchUser：github.js 自己的 fetch 也要给 /user 路由
    setRoutes([{
      match: /api\.github\.com\/user$/,
      status: 200,
      body: { login: 'octocat', name: 'Octo', avatar_url: 'https://avatars.githubusercontent.com/u/1', public_repos: 3 },
      headers: { 'x-oauth-scopes': 'repo, delete_repo' }
    }]);
    await githubOauth.deviceTick();
    assert.equal(githubOauth.deviceActive(), false, '拿到 token 后收尾');
    assert.equal(store.get('githubToken'), GHO, '设备码换到的 token 已登录落盘');
  } finally {
    githubOauth.cancelDeviceFlow();
    store.set('githubOauthClientId', '');
    store.set('githubToken', '');
    store.set('githubUser', '');
  }
});

test('oauth device flow: 取消后状态清干净', async () => {
  store.set('githubOauthClientId', 'Iv1_deviceTest');
  githubOauth._setFetch(async (url) => {
    if (/login\/device\/code/.test(url)) {
      return { ok: true, status: 200, json: async () => ({ device_code: 'dc_x', user_code: 'ZZZZ-9999', verification_uri: 'https://github.com/login/device', interval: 5, expires_in: 900 }), headers: { get: () => null } };
    }
    return { ok: false, status: 404, json: async () => ({}), headers: { get: () => null } };
  });
  await githubOauth.startDeviceFlow();
  assert.equal(githubOauth.deviceActive(), true);
  const c = githubOauth.cancelDeviceFlow();
  assert.equal(c.ok, true);
  assert.equal(githubOauth.deviceActive(), false);
  store.set('githubOauthClientId', '');
});

test('github app manifest: conversion 无需密钥即可换回全套凭据（含 pem）', async () => {
  const PEM = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIfake', '-----END RSA PRIVATE KEY-----'].join('\n');
  githubOauth._setFetch(async (url) => {
    if (/app-manifests\/[^/]+\/conversion/.test(url)) {
      return {
        ok: true, status: 201,
        json: async () => ({ id: 999, slug: 'wingitserver-pc-ab', client_id: 'Iv1_conv', client_secret: 'cs_conv', pem: PEM, html_url: 'https://github.com/apps/wingitserver-pc-ab' }),
        headers: { get: () => null }
      };
    }
    return { ok: false, status: 404, json: async () => ({}), headers: { get: () => null } };
  });
  const r = await githubOauth.convertManifest('codeXYZ');
  assert.equal(r.ok, true);
  assert.equal(r.app.id, 999);
  assert.match(r.app.pem, /BEGIN RSA PRIVATE KEY/);
  assert.equal(r.app.client_secret, 'cs_conv');
});

// ============ 安全 ============
test('github: githubToken 必须在 secret-store 加密字段清单里', () => {
  assert.ok(secret.SECRET_FIELDS.includes('githubToken'),
    'githubToken 与密码同级敏感，漏掉就是明文落盘');
});

// ============ 网络抖动重试 ============
test('github: 网络抖动自动重试（前两次 SSL 失败，第三次成功）', async () => {
  resetState();
  let userCalls = 0;
  github._setFetch(async (url) => {
    if (String(url).includes('/user')) {
      userCalls++;
      if (userCalls <= 2) throw Object.assign(new Error('SSL connection could not be established'), { name: 'Error' });
      return fakeResponse({ status: 200, body: { login: 'retry-user', avatar_url: '' } });
    }
    return fakeResponse({ status: 200, body: {} });   // 头像等附加请求
  });
  try {
    const r = await github.login(TOKEN);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.user.login, 'retry-user');
    assert.equal(userCalls, 3, '应在第 3 次 /user 请求成功');
  } finally {
    github._setFetch(fakeFetch);
  }
});

test('github: 持续网络失败 → 重试 3 次后报网络错误', async () => {
  resetState();
  let calls = 0;
  github._setFetch(async () => { calls++; throw new Error('SSL connection could not be established'); });
  try {
    const r = await github.login(TOKEN);
    assert.equal(r.ok, false);
    assert.match(r.error, /网络错误/);
    assert.equal(calls, 3, '应恰好重试 3 次');
    assert.equal(store.get('githubToken'), '', '失败登录不能落盘');
  } finally {
    github._setFetch(fakeFetch);
  }
});

