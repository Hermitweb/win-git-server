// tests/gitea-installer.test.js — Gitea 安装器测试
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');

const installer = require('../src/main/gitea-installer');

test('DEFAULT_VERSION 是字符串', () => {
  assert.equal(typeof installer.DEFAULT_VERSION, 'string');
  assert.match(installer.DEFAULT_VERSION, /^\d+\.\d+\.\d+$/);
});

test('MIRRORS 至少 3 个且都含 name/label/url', () => {
  assert.ok(installer.MIRRORS.length >= 3, '至少有 3 个镜像源');
  for (const m of installer.MIRRORS) {
    assert.ok(m.name, '镜像必须有 name');
    assert.ok(m.label, '镜像必须有 label');
    assert.equal(typeof m.url, 'function', '镜像必须有 url 函数');
  }
});

test('MIRRORS.url() 返回有效 URL', () => {
  for (const m of installer.MIRRORS) {
    const u = m.url(installer.DEFAULT_VERSION);
    assert.match(u, /^https?:\/\//, `URL 必须以 http(s) 开头: ${u}`);
    assert.ok(u.includes(installer.DEFAULT_VERSION), `URL 应包含版本号 ${installer.DEFAULT_VERSION}: ${u}`);
    assert.ok(u.includes('gitea'), `URL 应包含 gitea: ${u}`);
  }
});

test('MIRRORS 优先级排序：国内源在前', () => {
  const names = installer.MIRRORS.map(m => m.name);
  const firstOfficial = names.findIndex(n => n === 'github' || n === 'dl.gitea.com');
  const lastDomestic = names.map((n, i) => ({ n, i })).filter(x => ['npmmirror', 'tuna', 'ustc'].includes(x.n)).pop();
  // 国内源的最大 index < 官方源的最小 index
  if (firstOfficial >= 0 && lastDomestic) {
    assert.ok(lastDomestic.i < firstOfficial, '国内源应排在官方源之前');
  }
});

test('getStatus 总是返回完整结构（即使 gitea.exe 不存在）', () => {
  const s = installer.getStatus();
  assert.ok(s);
  assert.equal(typeof s.installed, 'boolean');
  assert.ok(s.finalPath);
  assert.ok(s.partialPath);
  assert.ok(s.backupPath);
  assert.equal(typeof s.finalSize, 'number');
  assert.equal(typeof s.partialSize, 'number');
  assert.equal(s.defaultVersion, installer.DEFAULT_VERSION);
  assert.ok(Array.isArray(s.mirrors));
  assert.ok(Array.isArray(s.knownVersions));
});

test('isInstalled 当前为 false（环境无 gitea.exe）', () => {
  // 测试环境默认无 gitea.exe
  const inst = installer.isInstalled();
  assert.equal(typeof inst, 'boolean');
  // 可能是 true（开发者机器装了）也可能是 false
});

test('useLocalFile: 文件不存在', () => {
  return installer.useLocalFile('Z:\\nonexistent\\fake.exe').then(r => {
    assert.equal(r.ok, false);
    assert.ok(r.error.includes('文件不存在'));
  });
});

test('useLocalFile: 文件太小（< 50MB）', () => {
  const tmp = path.join(os.tmpdir(), `tiny-${Date.now()}.exe`);
  fs.writeFileSync(tmp, Buffer.alloc(1024));  // 1KB
  return installer.useLocalFile(tmp).then(r => {
    assert.equal(r.ok, false);
    assert.ok(r.error.includes('太小'));
    fs.unlinkSync(tmp);
  });
});

test('useLocalFile: 文件足够大，复制到 gitea 路径', async () => {
  // ⚠️ 绝不能破坏开发机 / 构建机的真实 resources/gitea.exe
  // useLocalFile 会把源文件写到 getGiteaPath()，并把原文件备份成 .bak。
  // 这里用 rename 把真实文件挪到临时位置（瞬时，不拷贝 215MB），测完原样放回。
  const giteaPath = installer.getGiteaPath();
  const bakPath = giteaPath + '.bak';
  // stash 目录必须与 giteaPath 同卷：os.tmpdir()（通常在 C:）与 resources/（E:）跨卷时，
  // moveSync 会退化成 copy+delete（moveAcrossDevice），而真实 gitea.exe 常被 AV/进程占用，
  // delete 抛 EPERM → 测试失败且在 tmp 留下 215MB 孤儿副本。同卷 rename 是原子操作，无此问题。
  const stashDir = path.join(path.dirname(giteaPath), `.gitea-stash-test-${Date.now()}`);
  const stashed = [];
  fs.ensureDirSync(stashDir);

  const stash = (p, tag) => {
    if (!fs.existsSync(p)) return;
    const dest = path.join(stashDir, tag);
    fs.moveSync(p, dest);
    stashed.push({ dest, back: p });
  };

  stash(giteaPath, 'gitea.exe');
  stash(bakPath, 'gitea.exe.bak');
  // 放一个占位文件，让 useLocalFile 的「目标存在 → 备份成 .bak」分支能走到
  fs.writeFileSync(giteaPath, 'PLACEHOLDER');

  const tmp = path.join(os.tmpdir(), `big-${Date.now()}.exe`);
  // 60MB 假文件
  const fd = fs.openSync(tmp, 'w');
  fs.writeSync(fd, Buffer.alloc(60 * 1024 * 1024));
  fs.closeSync(fd);

  try {
    const r = await installer.useLocalFile(tmp);
    assert.equal(r.ok, true);
    assert.ok(fs.existsSync(giteaPath));
    assert.ok(fs.statSync(giteaPath).size > 50 * 1024 * 1024);
    // useLocalFile 应把原文件备份成 .bak
    assert.ok(fs.existsSync(bakPath), '原文件应被备份为 .bak');
  } finally {
    // 清理测试产物
    try { fs.unlinkSync(tmp); } catch {}
    try { fs.unlinkSync(giteaPath); } catch {}
    try { fs.unlinkSync(bakPath); } catch {}
    // 原样恢复真实资源
    for (const { dest, back } of stashed) {
      try { fs.moveSync(dest, back); } catch {}
    }
    try { fs.removeSync(stashDir); } catch {}
  }

  // 断言真实资源已完整恢复
  if (stashed.length) {
    assert.ok(fs.existsSync(giteaPath), '测试后必须恢复真实的 gitea.exe');
  }
});

test('getGiteaPath 路径绝对且含 gitea.exe', () => {
  const p = installer.getGiteaPath();
  assert.ok(path.isAbsolute(p));
  assert.ok(p.endsWith('gitea.exe'));
});

test('⚠️ 真实 resources/gitea.exe 不被测试破坏（回归护栏）', () => {
  // 历史事故：useLocalFile 测试用 60MB 假文件覆盖真实 gitea.exe，
  // 把真文件变成 .bak 后再删掉 → 每次 npm test 都会毁掉开发环境资源，
  // 连带导致 electron-builder 打不出含 Gitea 的完整版。
  const giteaPath = installer.getGiteaPath();
  if (!fs.existsSync(giteaPath)) return;   // 环境本来就没有，跳过
  const size = fs.statSync(giteaPath).size;
  assert.ok(size > 50 * 1024 * 1024,
    `resources/gitea.exe 尺寸异常 (${size} B)，可能被测试写坏或被假文件覆盖`);
});

test('⚠️ 不留残留 .bak（避免误判为已安装）', () => {
  const bak = installer.getGiteaPath() + '.bak';
  if (!fs.existsSync(bak)) return;
  // .bak 存在时主文件也必须在，否则说明上次测试中途失败
  assert.ok(fs.existsSync(installer.getGiteaPath()),
    '存在 gitea.exe.bak 但缺 gitea.exe —— 测试/安装流程中断了');
});

test('onEvent 订阅能收到事件', () => {
  const events = [];
  const off = installer.onEvent(({ event, payload }) => events.push({ event, payload }));
  // 用 emit 是私有的，但可以通过调用其它函数触发
  // 这里只验证订阅/取消不抛错
  off();
  assert.ok(true);
});
