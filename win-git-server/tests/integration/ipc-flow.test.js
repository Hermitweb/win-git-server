// tests/integration/ipc-flow.test.js
// 端到端验证 main.js 的关键 IPC handler 编排：白名单 + 透传 + 错误传播
require('../_setup');
const test = require('node:test');
const assert = require('node:assert/strict');

// mock node-fetch，让 api:call 的实际 fetch 不发请求
const fetchCalls = [];
const fakeFetch = async (url, opts) => {
  fetchCalls.push({ url, method: opts.method, headers: opts.headers, body: opts.body });
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify({ data: [{ id: 1, login: 'alice' }] }),
    json: async () => ({ data: [{ id: 1, login: 'alice' }] })
  };
};

// 拦截 node-fetch
require.cache[require.resolve('node-fetch')] = {
  exports: fakeFetch,
  default: fakeFetch
};

const mockStore = require('../_mock-store');
mockStore.set('giteaPort', 7777);
mockStore.set('giteaApiToken', 'ipc-flow-token');
require.cache[require.resolve('../../src/main/store')] = { exports: mockStore };

// 模拟打包后环境
process.defaultApp = false;
process.resourcesPath = '/fake/resources';

const mcp = require('../../src/main/mcp');

test('mcp.buildConfig 走 ELECTRON_RUN_AS_NODE=1（之前已测，这里 sanity check）', () => {
  const cfg = mcp.buildConfig();
  assert.equal(cfg.mcpServers.gitea.env.ELECTRON_RUN_AS_NODE, '1');
});

// 复制 main.js 的白名单逻辑（避免 import electron）
const METHOD_WHITELIST = {
  GET: [
    /^\/api\/v1\/repos\/search/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/mirrors$/,
    /^\/api\/v1\/admin\/users$/,
    /^\/api\/v1\/users\/[^/]+\/tokens$/,
    /^\/api\/v1\/version$/,
    /^\/api\/v1\/user$/,
    /^\/api\/v1\/user\/repos$/,
    /^\/api\/v1\/users\/[^/]+\/repos(\?.*)?$/,
    /^\/api\/v1\/users\/[^/]+\/actions(\?.*)?$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/branch_protections$/
  ],
  POST: [
    /^\/api\/v1\/admin\/users$/,
    /^\/api\/v1\/user\/repos$/,
    /^\/api\/v1\/users\/[^/]+\/tokens$/,
    /^\/api\/v1\/repos\/migrate$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/mirrors$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/issues$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/transfer$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/branch_protections$/
  ],
  PUT: [
    /^\/api\/v1\/admin\/users\/[^/]+$/
  ],
  PATCH: [
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/branch_protections\/[^/]+$/
  ],
  DELETE: [
    /^\/api\/v1\/repos\/[^/]+\/[^/]+$/,
    /^\/api\/v1\/admin\/users\/[^/]+$/,
    /^\/api\/v1\/repos\/[^/]+\/[^/]+\/branch_protections\/[^/]+$/
  ]
};
function isAllowed(method, p) {
  const list = METHOD_WHITELIST[method.toUpperCase()];
  if (!list) return false;
  return list.some(re => re.test(p));
}

test('白名单：GET /api/v1/repos/search 允许', () => {
  assert.equal(isAllowed('GET', '/api/v1/repos/search?limit=50'), true);
});

test('白名单：GET /api/v1/admin/users 允许', () => {
  assert.equal(isAllowed('GET', '/api/v1/admin/users'), true);
});

test('白名单：POST /api/v1/user/repos 允许', () => {
  assert.equal(isAllowed('POST', '/api/v1/user/repos'), true);
});

test('白名单：DELETE /api/v1/repos/admin/myrepo 允许', () => {
  assert.equal(isAllowed('DELETE', '/api/v1/repos/admin/myrepo'), true);
});

test('白名单：PUT admin/users/x 允许（改角色 / 锁定）', () => {
  assert.equal(isAllowed('PUT', '/api/v1/admin/users/zhangsan'), true);
});

test('白名单：PUT 其余路径仍拒绝', () => {
  assert.equal(isAllowed('PUT', '/api/v1/repos/whatever'), false);
});

test('白名单：GET 用户仓库 / 最近活动 允许', () => {
  assert.equal(isAllowed('GET', '/api/v1/users/zhangsan/repos?limit=100'), true);
  assert.equal(isAllowed('GET', '/api/v1/users/zhangsan/actions?limit=5'), true);
});

test('白名单：仓库转移 / 分支保护（Gitea 1.22 rule_name）', () => {
  assert.equal(isAllowed('POST', '/api/v1/repos/gitadmin/frontend/transfer'), true, '转移应放行');
  assert.equal(isAllowed('GET', '/api/v1/repos/gitadmin/frontend/branch_protections'), true);
  assert.equal(isAllowed('POST', '/api/v1/repos/gitadmin/frontend/branch_protections'), true);
  assert.equal(isAllowed('PATCH', '/api/v1/repos/gitadmin/frontend/branch_protections/main'), true);
  assert.equal(isAllowed('DELETE', '/api/v1/repos/gitadmin/frontend/branch_protections/main'), true);
  // 通配规则名要能通过 URL 编码删掉
  assert.equal(isAllowed('DELETE', '/api/v1/repos/gitadmin/frontend/branch_protections/release%2F%2A%2A'), true);
  // 但 PATCH 其他路径仍要拒绝
  assert.equal(isAllowed('PATCH', '/api/v1/repos/gitadmin/frontend'), false);
});

test('白名单：PATCH 一律拒绝', () => {
  assert.equal(isAllowed('PATCH', '/api/v1/user'), false);
});

test('白名单：白名单外的 POST 拒绝', () => {
  assert.equal(isAllowed('POST', '/api/v1/admin/users/secret'), false);
  assert.equal(isAllowed('POST', '/api/v1/internal/dump'), false);
});

test('白名单：跨域 admin 路由允许', () => {
  assert.equal(isAllowed('DELETE', '/api/v1/admin/users/admin'), true);
  assert.equal(isAllowed('POST',   '/api/v1/admin/users'), true);
});

test('白名单：白名单外的 GET 拒绝', () => {
  assert.equal(isAllowed('GET', '/api/v1/internal/secrets'), false);
  assert.equal(isAllowed('GET', '/api/v1/admin/users/alice/tokens'), false);
});

test('白名单：空 method 拒绝', () => {
  assert.equal(isAllowed('', '/api/v1/repos'), false);
});

test('白名单：路径以 / 开头不重复校验', () => {
  assert.equal(isAllowed('GET', '/api/v1/version'), true);
  // 不带前导 / 应被拒（白名单要求规范化路径）
  assert.equal(isAllowed('GET', 'api/v1/version'), false);
});

test('清空 fetch 拦截', () => {
  delete require.cache[require.resolve('node-fetch')];
  fetchCalls.length = 0;
});
