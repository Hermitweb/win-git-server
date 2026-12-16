// tests/app-ini-merge.test.js — writeAppIni 合并语义回归（v1.2.8 面板全量可编辑化的地基）
//
// 旧实现的合并方向是「模板覆盖现有值」，配置页改过的键（注册开关 / 日志级别 /
// ROOT_URL / INSTALL_LOCK…）在下次服务启动被悄悄重置。新实现分两层：
//   forced：store 驱动键（域名/端口/DB/存储路径/APP_NAME），每次启动从 store 重写；
//   fill：默认值键，仅当 ini 中不存在时写入（applyIniFill）——用户配置永久生效。
'use strict';
require('./_setup');

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');

const mockStore = require('./_mock-store');
require.cache[require.resolve('../src/main/store')] = { exports: mockStore };

// 数据目录指到临时目录（getDataDir 用 APPDATA）
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wgs-ini-'));
process.env.APPDATA = tmpRoot;
const dataDir = path.join(tmpRoot, 'WinGitServer');
const iniPath = path.join(dataDir, 'app.ini');

const gitea = require('../src/main/gitea');
const bootstrap = require('../src/main/bootstrap');

// 每个用例前准备 store 值（_mock-store 是共享内存对象）
function seedStore(over = {}) {
  const base = {
    appName: 'MyGit', giteaPort: 3100, sshPort: 2323, domain: '10.0.0.9',
    startSshServer: true, pgHost: '127.0.0.1', pgPort: 5544, pgUser: 'gitea',
    pgPassword: 'pgpass', pgDatabase: 'giteadb',
    repoRoot: 'C:/repos', lfsPath: 'C:/repos/lfs',
    attachmentPath: 'C:/repos/attach', avatarPath: 'C:/repos/avatars'
  };
  for (const k of Object.keys(mockStore.store)) delete mockStore.store[k];
  Object.assign(mockStore.store, base, over);
}

test('首次写入：APP_NAME 来自 store、INSTALL_LOCK 不由模板写、默认值齐备', () => {
  seedStore();
  const p = gitea.writeAppIni();
  assert.equal(p, iniPath);
  const txt = fs.readFileSync(iniPath, 'utf8');

  // store 驱动键
  assert.match(txt, /^APP_NAME = MyGit/m, '顶层 APP_NAME 应取 store.appName');
  assert.match(txt, /^RUN_MODE = prod/m);
  assert.match(txt, /^DOMAIN = 10\.0\.0\.9/m);
  assert.match(txt, /^HTTP_PORT = 3100/m);
  assert.match(txt, /^ROOT_URL = http:\/\/10\.0\.0\.9:3100\/$/m);
  assert.match(txt, /^SSH_PORT = 2323/m);
  assert.match(txt, /^SSH_LISTEN_PORT = 2323/m);
  assert.match(txt, /^HOST = 127\.0\.0\.1:5544/m);
  assert.match(txt, /^PASSWD = pgpass/m);
  assert.match(txt, /^ROOT = C:\/repos$/m, '[repository] ROOT 应取 repoRoot');

  // fill 默认值
  assert.match(txt, /^DISABLE_REGISTRATION = true/m);
  assert.match(txt, /^DEFAULT_BRANCH = main/m);
  assert.match(txt, /^MODE = file/m);
  assert.match(txt, /^SCHEDULE = @every 10m/m);

  // 顶层键必须先于任何 [section]（Gitea 语义）
  const firstSec = txt.search(/^\[/m);
  const appNameIdx = txt.indexOf('APP_NAME = MyGit');
  assert.ok(appNameIdx !== -1 && appNameIdx < firstSec, 'APP_NAME 必须在任何 [section] 之前');

  // INSTALL_LOCK 不由 writeAppIni 写（首启由 bootstrap.ensureInstallLock 负责）
  assert.ok(!txt.includes('INSTALL_LOCK'), 'writeAppIni 不应写 INSTALL_LOCK');

  // 首启链路：ensureInstallLock 补上锁
  assert.equal(bootstrap.ensureInstallLock(iniPath), true);
  assert.match(fs.readFileSync(iniPath, 'utf8'), /\[security\][\s\S]*INSTALL_LOCK = true/);
});

test('用户配置不被模板重置：注册开关 / 日志级别 / 安装锁 / 自定义 ROOT_URL 存活', () => {
  seedStore();
  // 模拟用户在 Gitea 配置页改过这些键（writeConfig 落盘的样子）
  const cfg = require('../src/main/gitea-config');
  cfg.writeConfig(iniPath, {
    service: { DISABLE_REGISTRATION: false },
    log: { LEVEL: 'Debug', MODE: 'console' },
    server: { ROOT_URL: 'https://git.corp.example.com/', PROTOCOL: 'https' },
    security: { INSTALL_LOCK: false }
  });
  gitea.writeAppIni();
  const txt = fs.readFileSync(iniPath, 'utf8');

  assert.match(txt, /^DISABLE_REGISTRATION = false/m, '配置页改的注册开关不应被启动模板重置');
  assert.match(txt, /^LEVEL = Debug/m);
  assert.match(txt, /^MODE = console/m);
  assert.match(txt, /^ROOT_URL = https:\/\/git\.corp\.example\.com\/$/m, '自定义 ROOT_URL（反代/HTTPS）应保留');
  assert.match(txt, /^PROTOCOL = https/m, '自定义协议应保留');
  assert.match(txt, /^INSTALL_LOCK = false/m, '用户显式解锁应保留（ensureInstallLock 尊重现值）');
  assert.equal(bootstrap.ensureInstallLock(iniPath), false, '已有 INSTALL_LOCK 时 ensureInstallLock 不动它');

  // store 键仍然每次启动强制同步
  assert.match(txt, /^DOMAIN = 10\.0\.0\.9/m);
  assert.match(txt, /^HTTP_PORT = 3100/m);
  assert.match(txt, /^APP_NAME = MyGit/m);
});

test('自动模式 ROOT_URL 跟随域名/端口变化（IP 变化自动更新克隆地址）', () => {
  // 全新 ini：先按旧 IP 生成自动 ROOT_URL，再改 IP 重写 → 应跟随
  seedStore({ domain: '10.0.0.5', giteaPort: 3000 });
  fs.removeSync(iniPath);
  gitea.writeAppIni();
  assert.match(fs.readFileSync(iniPath, 'utf8'), /^ROOT_URL = http:\/\/10\.0\.0\.5:3000\/$/m);

  seedStore({ domain: '10.0.0.77', giteaPort: 3200 });
  gitea.writeAppIni();
  const txt = fs.readFileSync(iniPath, 'utf8');
  assert.match(txt, /^ROOT_URL = http:\/\/10\.0\.0\.77:3200\/$/m, '自动拼接模式的 ROOT_URL 应跟随新 IP');
  assert.match(txt, /^DOMAIN = 10\.0\.0\.77/m);
  assert.match(txt, /^HTTP_PORT = 3200/m);
});

test('giteaWorkPath 可配置：app.ini 写到新工作目录（数据目录迁移的地基）', () => {
  seedStore();
  const altDir = path.join(tmpRoot, 'alt-work');
  mockStore.store.giteaWorkPath = altDir;
  try {
    const p = gitea.writeAppIni();
    assert.equal(p, path.join(altDir, 'app.ini'), 'app.ini 应写到自定义工作目录');
    const txt = fs.readFileSync(p, 'utf8');
    assert.match(txt, /^APP_NAME = MyGit/m);
    // log ROOT_PATH 跟随新工作目录
    assert.match(txt, new RegExp('^ROOT_PATH = ' + altDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\\/g, '/') + '/logs$', 'm'));
  } finally {
    delete mockStore.store.giteaWorkPath;
  }
});

test('cleanup', () => { fs.removeSync(tmpRoot); });

test('LFS_START_SERVER 写进 [server]，并从 [lfs] 迁移旧值 / 清除残留键', () => {
  seedStore();
  fs.ensureDirSync(dataDir);
  // 模拟 1.4.5 及更早写出的 app.ini：开关被错放在 [lfs]（Gitea 不读 → LFS 404）
  fs.writeFileSync(iniPath, [
    '[server]',
    'DOMAIN = old.example',
    'HTTP_PORT = 3000',
    '',
    '[lfs]',
    'PATH = C:/repos/lfs',
    'START_SERVER = false',
    ''
  ].join('\n'));

  gitea.writeAppIni();
  const txt = fs.readFileSync(iniPath, 'utf8');

  // 取某键所在的 section 与值
  const find = (section, key) => {
    let cur = null;
    for (const line of txt.split(/\r?\n/)) {
      const m = line.trim().match(/^\[([^\]]+)\]$/);
      if (m) { cur = m[1].trim(); continue; }
      const kv = line.trim().match(/^([^=]+?)\s*=\s*(.*)$/);
      if (kv && cur === section && kv[1].trim() === key) return kv[2].trim();
    }
    return undefined;
  };

  assert.equal(find('server', 'LFS_START_SERVER'), 'false', '[server].LFS_START_SERVER 应迁移旧值 false');
  assert.equal(find('lfs', 'START_SERVER'), undefined, '[lfs] 段里的 START_SERVER 必须被清除');
});

test('布尔字符串不丢：startSshServer=false 必须写成 false（曾因 "false" 为真值写成 true）', () => {
  seedStore({ startSshServer: false });
  fs.removeSync(iniPath);
  gitea.writeAppIni();
  const txt = fs.readFileSync(iniPath, 'utf8');
  assert.match(txt, /^START_SSH_SERVER = false$/m, '关闭 SSH 后 app.ini 必须是 false');
});
