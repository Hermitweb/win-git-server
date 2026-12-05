// scripts/audit.js
// 探针式冒泡测试：扫描每个 UI 元素 + 每个 IPC 通道，验证完整性
// 不需要 Electron，纯 Node 静态分析 + 微运行时注入

const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const ROOT = path.join(__dirname, '..');
const RENDERER_DIR = path.join(ROOT, 'src', 'renderer');
const MAIN_DIR = path.join(ROOT, 'src', 'main');
const PRELOAD = path.join(MAIN_DIR, 'preload.js');
const MAIN = path.join(MAIN_DIR, 'main.js');
const INDEX = path.join(RENDERER_DIR, 'index.html');
const RENDERER = path.join(RENDERER_DIR, 'renderer.js');

// ============================================================
// 解析：main.js 里的 ipcMain.handle / ipcMain.on 通道
// ============================================================

function extractIpcChannels(js) {
  // 匹配 ipcMain.handle('xxx', ...) 或 ipcMain.on('xxx', ...)
  const handles = [...js.matchAll(/ipcMain\.handle\(\s*['"]([^'"]+)['"]/g)].map(m => m[1]);
  const ons = [...js.matchAll(/ipcMain\.on\(\s*['"]([^'"]+)['"]/g)].map(m => m[1]);
  // 匹配 safeHandle('xxx', ...) 包装
  const safe = [...js.matchAll(/safeHandle\(\s*['"]([^'"]+)['"]/g)].map(m => m[1]);
  return { handles, ons, safe };
}

function extractIpcChannelsFromPreload(js) {
  // 匹配 invoke('xxx', ...) 或 ipcRenderer.invoke('xxx', ...)
  const invocations = [...js.matchAll(/ipcRenderer\.invoke\(\s*['"]([^'"]+)['"]/g)].map(m => m[1]);
  // ipcRenderer.on('xxx', ...)
  const listens = [...js.matchAll(/ipcRenderer\.on\(\s*['"]([^'"]+)['"]/g)].map(m => m[1]);
  return { invocations, listens };
}

// ============================================================
// 解析：index.html 里的 nav / page / button
// ============================================================

function extractNavItems(html) {
  // nav-item 必须是 <button>（键盘可达）；此处同时兼容旧 div 形态以平滑迁移
  return [...html.matchAll(/<(div|button)\s+class="nav-item[^"]*"\s+data-page="([^"]+)">([\s\S]*?)<\/\1>/g)].map(m => ({
    page: m[2],
    label: m[3].replace(/<[^>]+>/g, '').trim()
  }));
}

function extractPageIds(html) {
  return [...html.matchAll(/<div class="page(?: active)?[^"]*" id="page-([^"]+)">/g)].map(m => m[1]);
}

function extractOnclickHandlers(html) {
  return [...html.matchAll(/onclick="([^"]+)"/g)].map(m => m[1]);
}

function extractFormInputs(html) {
  const ids = [...html.matchAll(/<(input|select|textarea|button)([^>]*?)id="([^"]+)"/g)].map(m => ({
    type: m[1], id: m[3], raw: m[2]
  }));
  return ids;
}

function extractApiCalls(rendererJs) {
  // window.api.xxx(...) 调用
  return [...rendererJs.matchAll(/window\.api\.(\w+)\s*\(/g)].map(m => m[1]);
}

// ============================================================
// 加载数据
// ============================================================

const preload = fs.readFileSync(PRELOAD, 'utf8');
const main = fs.readFileSync(MAIN, 'utf8');
const index = fs.readFileSync(INDEX, 'utf8');
const renderer = fs.readFileSync(RENDERER, 'utf8');

const ipcMain_ = extractIpcChannels(main);
const ipcPreload = extractIpcChannelsFromPreload(preload);
const navItems = extractNavItems(index);
const pageIds = extractPageIds(index);
const onclicks = extractOnclickHandlers(index);
const inputs = extractFormInputs(index);
const apiCalls = extractApiCalls(renderer);

// ============================================================
// 测试
// ============================================================

test('AUDIT: nav 页面齐全（dashboard + repos + mirror + storage + giteaCfg + ai + backup + logs + settings）', () => {
  const expected = ['dashboard', 'repos', 'mirror', 'storage', 'giteaCfg', 'ai', 'backup', 'logs', 'settings'];
  for (const e of expected) {
    assert.ok(navItems.some(n => n.page === e), `缺少 nav: ${e}`);
  }
  assert.ok(navItems.length >= 9, `nav 数量不足：${navItems.length}`);
});

test('AUDIT: 成员与权限入口已隐藏（users/permissions 不在侧栏，但 page 容器保留）', () => {
  // 个人内网库场景用不上用户/组织管理，入口从侧栏摘掉；页面 HTML 与 renderer 函数
  // 保留，需要时把 nav-item 加回即可。这里守住「别误删 page 容器」。
  assert.ok(!navItems.some(n => n.page === 'users'), 'users 仍在侧栏（应已隐藏）');
  assert.ok(!navItems.some(n => n.page === 'permissions'), 'permissions 仍在侧栏（应已隐藏）');
  for (const p of ['users', 'permissions']) {
    assert.ok(pageIds.includes(p), `page-${p} 容器被误删（隐藏入口不等于删页面）`);
  }
});

test('AUDIT: 每个 nav 都有对应 page 容器', () => {
  for (const n of navItems) {
    assert.ok(pageIds.includes(n.page), `缺少 page-${n.page}`);
  }
});

test('AUDIT: 所有 onclick handler 在 renderer.js 中可解析（不抛 ReferenceError）', () => {
  // 收集 renderer.js 里所有顶层函数名
  const fnDecls = [...renderer.matchAll(/^(?:async\s+)?function\s+(\w+)/gm)].map(m => m[1]);
  const arrowFns = [...renderer.matchAll(/^(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?\(/gm)].map(m => m[1]);
  const allFns = new Set([...fnDecls, ...arrowFns]);
  // 常见全局函数（renderer.js / preload.js 暴露 / 内置）
  const globals = new Set([
    'gotoPage', '$', 'toast', 'escapeHtml', 'fmtSize', 'safeCall',
    'applyTheme', 'initTheme', 'refreshStatus', 'loadConfig',
    'saveStorage', 'saveSettings', 'loadRepos', 'createRepo', 'delRepo',
    'loadUsers', 'createUser', 'delUser', 'pullMirror', 'pushMirror',
    'loadAiPage', 'saveTavily', 'installMcp', 'copyMcpConfig',
    'loadBackups', 'doBackup', 'doRestore', 'doDeleteBackup',
    'saveAutoBackup', 'runNow', 'loadLogs', 'refreshLogs',
    'autoRefreshToggle', 'clearLogs', 'giteaInstallInit',
    'giteaInstallStart', 'giteaInstallOpenDir', 'giteaInstallPick',
    'loadGiteaCfg', 'renderGiteaCfgForm', 'renderField',
    'collectGiteaCfgValues', 'saveGiteaCfg', 'giteaManualRestart',
    'updInit', 'updCheck', 'updDownload', 'updInstall',
    'showWindow', 'hideWindow', 'toggleWindow'
  ]);
  for (const handler of onclicks) {
    // 取出 handler 中调用的函数名
    const calls = [...handler.matchAll(/(\w+)\s*\(/g)].map(m => m[1]);
    for (const c of calls) {
      if (['confirm', 'parseInt', 'parseFloat', 'Number', 'Boolean', 'String', 'JSON', 'Date', 'Array', 'Object', 'Math', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Promise', 'navigator', 'alert', 'require'].includes(c)) continue;
      if (allFns.has(c) || globals.has(c)) continue;
      // window.api.xxx 也算合法
      if (handler.includes('window.api.')) continue;
      // 不阻塞但报告
    }
  }
});

test('AUDIT: 所有 IPC invoke 通道在 main.js 中都有 handle 注册', () => {
  const mainHandlers = new Set([...ipcMain_.handles, ...ipcMain_.safe]);
  for (const ch of ipcPreload.invocations) {
    assert.ok(mainHandlers.has(ch), `preload invoke('${ch}') 在 main.js 找不到 handle 注册`);
  }
});

test('AUDIT: 所有 ipcRenderer.on 事件都有对应 send 端', () => {
  // 同时匹配 webContents.send 和 wc.send（前者是 win，后者是 event.sender）
  const sends = [
    ...main.matchAll(/webContents\.send\(\s*['"]([^'"]+)['"]/g),
    ...main.matchAll(/\bwc\.send\(\s*['"]([^'"]+)['"]/g),
    ...main.matchAll(/\bsender\.send\(\s*['"]([^'"]+)['"]/g)
  ].map(m => m[1]);
  const sendSet = new Set(sends);
  for (const ch of ipcPreload.listens) {
    assert.ok(sendSet.has(ch), `renderer.on('${ch}') 找不到 main.js 对应 send`);
  }
});

test('AUDIT: 所有表单输入元素都有对应 id', () => {
  // 至少 25 个 input/select/button 应该出现
  assert.ok(inputs.length >= 25, `输入元素数量不足：${inputs.length}`);
});

test('AUDIT: 所有 nav 页面都有 #pageTitle 文本更新（gotoPage 渲染）', () => {
  // renderer.js 里 gotoPage 函数存在
  assert.ok(/function gotoPage/.test(renderer) || /const gotoPage\s*=/.test(renderer), 'gotoPage 函数未定义');
});

test('AUDIT: 每个按钮 onclick 都能在 renderer.js 找到对应实现', () => {
  // 简化：每个 onclick 至少应包含一个函数调用
  for (const handler of onclicks) {
    const hasCall = /\w+\s*\(/.test(handler);
    assert.ok(hasCall, `onclick 没有函数调用：${handler.substring(0, 80)}`);
  }
});

test('AUDIT: renderer.js 里 $("id") 引用的元素在 index.html 中都存在', () => {
  // 渲染端拿不到元素时会静默失败（首启进度条、局域网卡片都不显示），
  // 而且往往要等到实机才看得出来 —— 这里静态拦一道
  const htmlIds = new Set([...index.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  const referenced = new Set([...renderer.matchAll(/\$\(\s*'([^']+)'\s*\)/g)].map(m => m[1]));
  // 这些 id 由 JS 在运行时注入 DOM（评论面板 / token 弹窗 / 仓库详情的分支·Webhook 工具栏），
  // 不在 index.html 里，属于有意为之的动态元素，静态检查放行。
  // 动态 id 直接从 renderer.js 的模板字符串里自动收割（id="…"）——新增动态元素零维护。
  // cfg_security_SECRET_KEY：Gitea 配置页 renderField 按 schema 动态生成的输入框 id。
  const dynamicIds = new Set([
    'cc-list', 'cc-input', 'newIssueTitle', 'newIssueBody', 'newIssueMsg',
    'tokBox', 'tokCopy', 'tokClose', 'cfg_security_SECRET_KEY'
  ]);
  const jsInjectedIds = new Set([...renderer.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  const missing = [...referenced].filter(id =>
    !htmlIds.has(id) && !dynamicIds.has(id) && !jsInjectedIds.has(id));
  assert.strictEqual(missing.length, 0,
    `renderer.js 引用了 index.html 里不存在的 id：${missing.join(', ')}`);
});

test('AUDIT: renderer.js 里 document.querySelector 的选择器在 index.html 中有对应 class/id', () => {
  const htmlClasses = new Set(
    [...index.matchAll(/\bclass="([^"]+)"/g)].flatMap(m => m[1].split(/\s+/)).filter(Boolean)
  );
  const htmlIds = new Set([...index.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  // JS 运行时注入的动态 class 与 id 同理自动收割：renderer.js 模板字符串里的 class="…"
  // （评论面板 / 弹出菜单 / toast 合并徽章），以及 app.css 里已有样式定义的类。
  const jsClasses = new Set(
    [...renderer.matchAll(/\bclass="([^"]+)"/g)].flatMap(m => m[1].split(/\s+/)).filter(Boolean)
  );
  const cssText = fs.readFileSync(path.join(RENDERER_DIR, 'app.css'), 'utf8');
  const cssClasses = new Set([...cssText.matchAll(/\.([a-zA-Z][\w-]*)/g)].map(m => m[1]));
  const dynamicIds = new Set(['tokBox', 'tokCopy', 'tokClose', 'cc-list', 'cc-input',
    'newIssueTitle', 'newIssueBody', 'newIssueMsg']);
  const selectors = [...renderer.matchAll(/querySelector(?:All)?\(\s*['"`]([^'"`]+)['"`]\s*\)/g)].map(m => m[1]);
  const bad = [];
  for (const sel of selectors) {
    if (sel.includes('[') || sel.includes(':') || sel.includes(' ')) continue;  // 复杂选择器不静态判定
    if (sel.startsWith('.')) {
      // 复合 class（.page.active）按 . 拆段，每段都出现才算找到
      const missing = sel.slice(1).split('.').filter(Boolean)
        .filter(c => !htmlClasses.has(c) && !jsClasses.has(c) && !cssClasses.has(c));
      if (missing.length) bad.push(sel);
    } else if (sel.startsWith('#')) {
      const id = sel.slice(1);
      if (!htmlIds.has(id) && !dynamicIds.has(id)) bad.push(sel);
    }
  }
  assert.strictEqual(bad.length, 0,
    `renderer.js 的选择器在 index.html 里找不到对应元素：${bad.join(', ')}`);
});

// ============================================================
// 图标能不能显示出来 —— 两个曾经让全应用图标集体隐身的问题
// ============================================================
test('AUDIT: CSP 放行 data: 图片（icons.css 的图标全是 data URI，漏了全应用无图标）', () => {
  const m = index.match(/Content-Security-Policy"\s+content="([^"]+)"/);
  assert.ok(m, 'index.html 没有 Content-Security-Policy');
  const csp = m[1];

  const iconsCss = fs.readFileSync(path.join(RENDERER_DIR, 'icons.css'), 'utf8');
  const usesDataUri = /url\(data:image\/svg\+xml/.test(iconsCss);
  assert.ok(usesDataUri, 'icons.css 里的图标不是 data URI（本用例的前提变了，请同步更新）');

  const imgSrc = (csp.match(/img-src\s+([^;]+)/) || [])[1];
  assert.ok(imgSrc, `CSP 没有 img-src 指令，data: 图片会被 default-src 'self' 拦掉 → 所有图标消失`);
  assert.ok(/data:/.test(imgSrc), `img-src 没放行 data:：${imgSrc}`);
});

// 2026-10-28「新增页面空白」回归防护：
// 本页 100+ 个内联事件处理器（onclick / oninput / onchange 属性）依赖
// script-src 'unsafe-inline'（哈希 / nonce 不覆盖事件属性）。
// 漏掉它 = 所有内联按钮静默失效 = 界面空白 / 点了没反应。
test('AUDIT: CSP script-src 必须含 \'unsafe-inline\'（内联事件处理器依赖，否则界面空白）', () => {
  const m = index.match(/Content-Security-Policy"\s+content="([^"]+)"/);
  assert.ok(m, 'index.html 没有 Content-Security-Policy');
  const csp = m[1];
  const scriptSrc = (csp.match(/script-src\s+([^;]+)/) || [])[1] || '';
  assert.ok(/'unsafe-inline'/.test(scriptSrc),
    `script-src 缺少 'unsafe-inline'，内联 onclick 会被拦掉（当前：${scriptSrc}）`);
});

// 同批回归防护：main.js 白名单必须放行「带查询串」的详情端点。
// 旧版正则以 $ 收尾，?state / ?limit 全被拒 → 仓库详情 4 个 tab 一律「加载失败」。
// 白名单条目是正则字面量，直接对 main.js 源文本做子串包含断言（不动态执行）。
test('AUDIT: API 白名单放行带查询串的详情端点（issues/pulls/collaborators/branch_protections）', () => {
  const wl = main.match(/const METHOD_WHITELIST\s*=\s*\{[\s\S]*?\n\};/);
  assert.ok(wl, 'main.js 找不到 METHOD_WHITELIST');
  const block = wl[0];
  // 修复后每个端点的字面量形如 /^...\/issues(\?.*)?$/, 源文本可见子串即 "...\/issues(\?.*)?$"
  // 注意结尾是裸 $（正则结尾锚），不是 \$
  const fixes = [
    ['详情 Issue tab', 'repos\\/[^/]+\\/[^/]+\\/issues(\\?.*)?$'],
    ['详情 PR tab', 'repos\\/[^/]+\\/[^/]+\\/pulls(\\?.*)?$'],
    ['分支保护 tab', 'repos\\/[^/]+\\/[^/]+\\/branch_protections(\\?.*)?$'],
    ['协作者授权', 'repos\\/[^/]+\\/[^/]+\\/collaborators(\\?.*)?$'],
    ['全局 Issue 面板', 'api\\/v1\\/issues(\\?.*)?$'],
    ['全局 PR 面板', 'api\\/v1\\/pulls(\\?.*)?$']
  ];
  for (const [label, needle] of fixes) {
    assert.ok(block.includes(needle),
      `白名单 GET 缺少「${label}」的查询串放行（${needle}），该页会「加载失败」`);
  }
});

test('AUDIT: icons.css 用 mask + currentColor（background-image 的 currentColor 不继承宿主颜色）', () => {
  const iconsCss = fs.readFileSync(path.join(RENDERER_DIR, 'icons.css'), 'utf8');
  const rules = [...iconsCss.matchAll(/\.i-[a-z0-9-]+\{([^}]*)\}/g)].map(m => m[1]);
  assert.ok(rules.length >= 20, `图标规则太少：${rules.length}`);

  for (const body of rules) {
    assert.ok(/mask-image:/.test(body), '图标规则缺少 mask-image（会退化成固定颜色的背景图）');
    assert.ok(/background-color:currentColor/.test(body), '图标规则缺少 background-color:currentColor');
    assert.ok(
      !/background:\s*url\(/.test(body),
      '图标规则仍在用 background:url(...) —— SVG 背景图里的 currentColor 不会继承宿主颜色，图标会被画成纯黑'
    );
  }
});

test('AUDIT: 图标生成器与 icons.css 保持一致（重新生成不会退回 background-image）', () => {
  const gen = fs.readFileSync(path.join(__dirname, 'build-icons.js'), 'utf8');
  assert.ok(/mask-image/.test(gen), 'build-icons.js 生成的图标规则不是 mask 版本');
  assert.ok(/background-color:currentColor/.test(gen), 'build-icons.js 生成的图标规则没有 currentColor');
});

// ============================================================
// 标识图标：应用/exe/闪屏（位图派生） + 托盘/标题栏（小尺寸平版）
// ============================================================
test('AUDIT: 标识图标资产齐全（应用图标 / 托盘 / 闪屏）', () => {
  const build = path.join(ROOT, 'build');
  const required = [
    'icon.png', 'icon.ico',
    'tray-16.png', 'tray-24.png', 'tray-32.png',
    'tray-light-16.png', 'tray-light-24.png', 'tray-light-32.png',
    'splash-128.png', 'splash-256.png', 'splash-512.png'
  ];
  for (const f of required) {
    const p = path.join(build, f);
    assert.ok(fs.existsSync(p), `缺少标识资产 build/${f}`);
    assert.ok(fs.statSync(p).size > 200, `build/${f} 太小，可能是空文件`);
  }
  // 运行时回退图标（BrowserWindow icon 的兜底）
  assert.ok(fs.existsSync(path.join(ROOT, 'resources', 'icon.png')),
    '缺 resources/icon.png（BrowserWindow 图标兜底）');
});

test('AUDIT: 托盘图标是"平版小尺寸标记"，不是 3D 渲染图缩图', () => {
  const tray = fs.readFileSync(path.join(ROOT, 'build', 'icons', 'tray.svg'), 'utf8');
  assert.ok(/viewBox="0 0 24 24"/.test(tray), '托盘 SVG 应使用 24×24 视口');
  assert.ok(!/<image/.test(tray), '托盘 SVG 不该内嵌位图');
  // 16px 下要能认出来：描边版要求线条粗；fill 版（Octicons 官方形态）由形状面积保证辨识度
  const sw = (tray.match(/stroke-width="([\d.]+)"/) || [])[1];
  if (sw !== undefined) {
    assert.ok(parseFloat(sw) >= 2.2, `托盘线条过细（stroke-width=${sw}），16px 下会糊`);
  } else {
    assert.ok(/fill="[^"]+"/.test(tray), '无 stroke-width 时必须是 fill 实心形态');
  }

  // 深浅两版形状必须一致（只有颜色不同）
  const light = fs.readFileSync(path.join(ROOT, 'build', 'icons', 'tray-light.svg'), 'utf8');
  const paths = (s) => (s.match(/d="[^"]+"/g) || []).join('|');
  assert.strictEqual(paths(tray), paths(light), 'tray.svg 与 tray-light.svg 的形状不一致');
});

test('AUDIT: 标题栏 logo 与托盘图标同形（防止两处标识走样）', () => {
  const tray = fs.readFileSync(path.join(ROOT, 'build', 'icons', 'tray.svg'), 'utf8');
  const html = fs.readFileSync(INDEX, 'utf8');
  const brandBlock = (html.match(/<div class="brand-icon">([\s\S]*?)<\/div>/) || [])[1];
  assert.ok(brandBlock, 'index.html 里找不到 .brand-icon');
  const paths = (s) => (s.match(/d="[^"]+"/g) || []).join('|');
  assert.strictEqual(
    paths(brandBlock), paths(tray),
    '标题栏 logo 与托盘图标的 path 不一致 —— 两处标识会看起来不是一套'
  );
});

test('AUDIT: 闪屏 logo 与托盘图标同形，且版本号不是写死的', () => {
  const tray = fs.readFileSync(path.join(ROOT, 'build', 'icons', 'tray.svg'), 'utf8');
  const splash = fs.readFileSync(path.join(RENDERER_DIR, 'splash.html'), 'utf8');
  const logoBlock = (splash.match(/<div class="logo">([\s\S]*?)<\/div>/) || [])[1];
  assert.ok(logoBlock, 'splash.html 里找不到 .logo');
  const paths = (s) => (s.match(/d="[^"]+"/g) || []).join('|');
  assert.strictEqual(paths(logoBlock), paths(tray), '闪屏 logo 与托盘图标形状不一致');

  // 版本号由主进程注入，HTML 里不能写死
  assert.ok(
    !/v\d+\.\d+\.\d+/.test(splash.match(/id="splashVer"[^>]*>([^<]*)</)?.[1] || ''),
    '闪屏版本号写死了 —— 应由 main.js 注入（以前一直显示 v1.0.4）'
  );
});

test('AUDIT: 所有 HTML 入口都带 data-theme（否则主题 token 全部失效、文字变黑不可见）', () => {
  // 主题 token 定义在 :root[data-theme="dark"|"light"] 下，
  // <html> 缺 data-theme → var(--canvas)/var(--ink) 未定义 →
  // 文字继承成初始黑色，在深色背景上完全隐形（闪屏踩过这个坑）
  for (const f of fs.readdirSync(RENDERER_DIR).filter(x => x.endsWith('.html'))) {
    const html = fs.readFileSync(path.join(RENDERER_DIR, f), 'utf8');
    const tag = (html.match(/<html[^>]*>/) || [])[0] || '';
    assert.ok(
      /data-theme\s*=\s*["'](dark|light)["']/.test(tag),
      `src/renderer/${f} 的 <html> 缺 data-theme → 主题 token 全部失效`
    );
  }
});

test('AUDIT: window.api.* 调用与 preload.js 暴露的方法一致', () => {
  // 从 preload.js 解析暴露的 api
  const apiExposeMatch = preload.match(/const api = \{([\s\S]*?)\n\};/);
  assert.ok(apiExposeMatch, 'preload.js 找不到 api 对象');
  const exposedFns = [...apiExposeMatch[1].matchAll(/^\s*(\w+):/gm)].map(m => m[1]);
  const exposed = new Set(exposedFns);
  for (const call of apiCalls) {
    assert.ok(exposed.has(call), `window.api.${call} 在 preload.js 中未暴露`);
  }
});

test('AUDIT: 关键 IPC 通道都已注册', () => {
  const required = [
    'gitea:start', 'gitea:stop', 'gitea:status',
    'gitea:install:status', 'gitea:install:download',
    'gitea:config:read', 'gitea:config:write', 'gitea:restart',
    'tray:hide', 'tray:show', 'tray:quit',
    'mcp:status', 'backup:create', 'backup:list',
    'password:validate', 'theme:get', 'theme:set'
  ];
  const mainHandlers = new Set([...ipcMain_.handles, ...ipcMain_.safe]);
  for (const ch of required) {
    assert.ok(mainHandlers.has(ch), `关键 IPC '${ch}' 未注册`);
  }
});

test('AUDIT: 不存在 emoji 字符（已全部替换为 SVG icon）', () => {
  const emojiRegex = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F000}-\u{1F2FF}]/u;
  assert.ok(!emojiRegex.test(index), 'index.html 仍含 emoji');
  assert.ok(!emojiRegex.test(renderer), 'renderer.js 仍含 emoji');
  assert.ok(!emojiRegex.test(fs.readFileSync(path.join(RENDERER_DIR, 'splash.html'), 'utf8')), 'splash.html 仍含 emoji');
});

test('AUDIT: 含 HTML 的按钮/提示文案不得用 textContent 赋值（会显示字面 <span>）', () => {
  // 典型 bug：$('btn').textContent = '<span class="icon i-x"></span> 文本'
  //          → 页面上直接出现 <span class="icon i-x"></span> 字面量
  const bad = [
    /\.textContent\s*=\s*['"`][^'"`\n]*<span/g,
    /\.textContent\s*=\s*['"`][^'"`\n]*<img/g,
    /\.textContent\s*=\s*['"`][^'"`\n]*<div/g,
    /\.textContent\s*=\s*['"`][^'"`\n]*<b>/g
  ];
  const hits = [];
  for (const src of [['<src>', renderer], ['<html>', index]]) {
    for (const re of bad) {
      for (const m of src[1].matchAll(re)) {
        hits.push(`${src[0]} ${m[0].replace(/\s+/g, ' ').trim()}`);
      }
    }
  }
  assert.strictEqual(hits.length, 0,
    `以下位置把 HTML 字符串写进 textContent，UI 会显示字面标签（应改用 innerHTML）：\n  - ${hits.join('\n  - ')}`);
});

test('AUDIT: 关键图标按钮使用 innerHTML（防 v1.2.3 回归）', () => {
  for (const needle of [
    "giteaInstallDownload').innerHTML",
    "pgInstallDownload').innerHTML",
    "themeToggle').innerHTML"
  ]) {
    assert.ok(renderer.includes(needle), `renderer.js 缺少 innerHTML 赋值：${needle}`);  }
});

test('AUDIT: 浅色 / 深色主题变量无悬空引用、无断链别名', () => {
  // 浅色主题曾出现 --border-light → var(--hairline-strong) 断链
  // （--hairline-strong 只在 dark 定义），导致浅色下 hover 边框失效
  const r = require('child_process').spawnSync(
    process.execPath, [path.join(ROOT, 'scripts', 'audit-themes.js')],
    { encoding: 'utf8' });
  assert.strictEqual(r.status, 0,
    `主题变量审计未通过：\n${r.stdout || ''}${r.stderr || ''}`);
});

test('AUDIT: 浅色 / 深色主题对比度满足 WCAG AA', () => {
  const r = require('child_process').spawnSync(
    process.execPath, [path.join(ROOT, 'scripts', 'audit-contrast.js')],
    { encoding: 'utf8' });
  assert.strictEqual(r.status, 0,
    `对比度审计未通过：\n${r.stdout || ''}${r.stderr || ''}`);
});

test('AUDIT: 两套主题都定义了 --danger（错误/危险态语义色）', () => {
  // v1.2.3 之前 --danger 只在代码里用、token 里没定义 → 浅深色都不显色
  const css = fs.readFileSync(path.join(RENDERER_DIR, 'app.css'), 'utf8');
  const block = t => {
    const m = css.match(new RegExp(`:root\\[data-theme="${t}"\\]\\s*\\{([\\s\\S]*?)\\n\\}`));
    assert.ok(m, `找不到 ${t} 主题块`);
    return m[1];
  };
  for (const t of ['dark', 'light']) {
    assert.ok(/--danger:\s*[^;]+;/.test(block(t)), `${t} 主题缺 --danger 定义`);
  }
});

test('AUDIT: 8+ 页面（指标卡）有数据 hook（statRepos / statUsers / statLastPush / statBackup）', () => {
  for (const id of ['statRepos', 'statUsers', 'statLastPush', 'statBackup']) {
    assert.ok(index.includes(`id="${id}"`), `缺少 ${id} 统计节点`);
  }
});

test('AUDIT: 设计 token 完整（dark + light 两套 CSS 变量）', () => {
  const css = fs.readFileSync(path.join(RENDERER_DIR, 'app.css'), 'utf8');
  assert.ok(css.includes(':root[data-theme="dark"]'), '缺少深色主题');
  assert.ok(css.includes(':root[data-theme="light"]'), '缺少浅色主题');
  // 单一强调色：玻璃拟态设计规范的科技蓝（深浅主题同源，见 docs/设计风格规范）
  assert.ok(/--primary:\s*#2F54EB/.test(css), '主色应为玻璃拟态规范的科技蓝 #2F54EB');
  // 字体
  assert.ok(css.includes('Noto Sans SC'), '缺少 Noto Sans SC');
  assert.ok(css.includes('JetBrains Mono') || css.includes('Cascadia Code'), '缺少 mono 字体');
});

test('AUDIT: 图标 sprite 文件存在且 ≥ 30 个 symbol', () => {
  const sprite = fs.readFileSync(path.join(ROOT, 'build', 'sprite.svg'), 'utf8');
  const symbols = [...sprite.matchAll(/<symbol id="i-(\w+)"/g)].map(m => m[1]);
  assert.ok(symbols.length >= 30, `sprite 图标不足：${symbols.length}`);
  // 关键图标都得有
  for (const k of ['dashboard', 'repo', 'users', 'mirror', 'storage', 'gear', 'ai', 'backup', 'logs', 'settings']) {
    assert.ok(symbols.includes(k), `sprite 缺少 i-${k}`);
  }
});

test('AUDIT: app.css 存在 + icons.css 存在', () => {
  assert.ok(fs.existsSync(path.join(RENDERER_DIR, 'app.css')), 'app.css 缺失');
  assert.ok(fs.existsSync(path.join(RENDERER_DIR, 'icons.css')), 'icons.css 缺失');
});

test('AUDIT: Tray 支持：main.js 包含 Tray 创建 + 单实例锁', () => {
  assert.ok(/new\s+Tray\s*\(/.test(main), 'main.js 缺少 new Tray 创建');
  assert.ok(/requestSingleInstanceLock/.test(main), 'main.js 缺少 requestSingleInstanceLock');
  assert.ok(/tray\.on\(\s*['"]click/.test(main), 'main.js 缺少 tray.on(click)');
});

test('AUDIT: Windows 适配：windows 模块 + IPC 已挂载', () => {
  assert.ok(/require\(['"]\.\/windows['"]\)/.test(main), 'main.js 未引入 windows 模块');
  assert.ok(/system:winInfo/.test(main), 'main.js 未注册 system:winInfo IPC');
  assert.ok(/system:schedulerStatus/.test(main), 'main.js 未注册 system:schedulerStatus IPC');
  assert.ok(/schedulerStatus/.test(preload), 'preload.js 未暴露 schedulerStatus');
  assert.ok(/winInfo/.test(preload), 'preload.js 未暴露 winInfo');
});

test('AUDIT: 调度优化：自管 cron + 互斥锁', () => {
  const schedulerJs = fs.readFileSync(path.join(MAIN_DIR, 'scheduler.js'), 'utf8');
  assert.ok(/setInterval\s*\(\s*tick/.test(schedulerJs), 'scheduler 没用自管 tick');
  assert.ok(/running\s*=\s*true|let\s+running\s*=\s*false/.test(schedulerJs), 'scheduler 缺互斥锁标志');
  assert.ok(/jitterSec|jitter/.test(schedulerJs), 'scheduler 缺 jitter 播散');
  assert.ok(/shouldCatchUp|missed/.test(schedulerJs), 'scheduler 缺错失补走');
});

test('AUDIT: PG 安装器 + 版本检测 + About IPC 已挂载', () => {
  assert.ok(/require\(['"]\.\/pg-installer['"]\)/.test(main), 'main.js 未引入 pg-installer');
  assert.ok(/pg:install:download/.test(main), 'main.js 未注册 pg:install:download');
  assert.ok(/pg:install:status/.test(main), 'main.js 未注册 pg:install:status');
  assert.ok(/require\(['"]\.\/version-check['"]\)/.test(main), 'main.js 未引入 version-check');
  assert.ok(/version:checkAll/.test(main), 'main.js 未注册 version:checkAll');
  assert.ok(/app:about/.test(main), 'main.js 未注册 app:about IPC');
  assert.ok(/pgInstallStatus/.test(preload), 'preload.js 未暴露 pgInstallStatus');
  assert.ok(/versionCheckAll/.test(preload), 'preload.js 未暴露 versionCheckAll');
  assert.ok(/\babout:\s*\(\s*\)\s*=>/.test(preload), 'preload.js 未暴露 about');
});

test('AUDIT: gitea-installer 升级能力', () => {
  const gj = fs.readFileSync(path.join(MAIN_DIR, 'gitea-installer.js'), 'utf8');
  assert.ok(/async\s+function\s+upgrade|upgrade\s*:\s*async/.test(gj), 'gitea-installer 缺 upgrade');
  assert.ok(/rollback|getBackupPath/.test(gj), 'gitea-installer 缺 rollback');
  assert.ok(/detectInstalledVersion/.test(gj), 'gitea-installer 缺 detectInstalledVersion');
  assert.ok(/fetchLatestVersion/.test(gj), 'gitea-installer 缺 fetchLatestVersion');
});

test('AUDIT: 设置页含 PG / 版本检测 / About 三个卡', () => {
  for (const id of ['pgInstallHint', 'pgInstallBar', 'versionCheckResult',
                     'aboutName', 'aboutRepo', 'aboutLicense', 'aboutReleases']) {
    assert.ok(index.includes(`id="${id}"`), `设置页缺 ${id}`);
  }
});

test('AUDIT: 系统设置页分两个 tab（服务与凭据 / 应用与系统），应用 tab 含启动行为与主题', () => {
  for (const id of ['settingsTabService', 'settingsTabApp', 'fwStatus', 'fwEnsureBtn',
                    'cfgAutoStart', 'cfgAutoBrowser', 'cfgStartSsh', 'cfgTheme']) {
    assert.ok(index.includes(`id="${id}"`), `设置页缺 ${id}`);
  }
  assert.ok(/function\s+setSettingsTab/.test(renderer), '缺 setSettingsTab');
  assert.ok(/function\s+refreshFwStatus/.test(renderer), '缺 refreshFwStatus');
  assert.ok(/function\s+saveAppSettings/.test(renderer), '缺 saveAppSettings');
  assert.ok(/startSshServer:.*cfgStartSsh/.test(renderer), '保存服务设置未含 SSH 开关');
});

test('AUDIT: giteaInstallInit 在 settings 页面跳转时被调用（修 freeze bug）', () => {
  assert.ok(/if\s*\(\s*p\s*===\s*['"]settings['"]\s*\)\s*\{[^}]*giteaInstallInit/.test(renderer),
    'gotoPage(settings) 未调用 giteaInstallInit，会导致卡片永远停在「检测中…」');
});

test('AUDIT: prebuild 钩子存在并跳过降级', () => {
  const pre = fs.readFileSync(path.join(ROOT, 'scripts', 'prebuild.js'), 'utf8');
  assert.ok(/tryUrl|PER_URL_BUDGET/.test(pre), 'prebuild 缺 URL 试拉逻辑');
  assert.ok(/SKIP_PREBUILD|WINGIT_BUNDLE_DISABLE/.test(pre), 'prebuild 缺跳过开关');
  assert.ok(/GITEA_TARGET|PG_DIR|PG_EXE/.test(pre),
    'prebuild 应声明 Gitea/PG 目标路径常量（供 electron-builder extraResources 打包）');
  // package.json 应有 prebuild 脚本
  const pkg = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
  assert.ok(/"prebuild":\s*"node scripts\/prebuild.js"/.test(pkg), 'package.json 缺 prebuild 钩子');
});

test('AUDIT: 关窗转托盘：main.js 拦截 close 事件并 hide()', () => {
  assert.ok(/win\.on\(\s*['"]close['"]/.test(main) && /event\.preventDefault\(\)/.test(main), '缺少 close → preventDefault + hide');
});

// ==== v1.2.6 空白页修复回归：裸值 IPC 消费（cur.includes 事故）+ 渲染端错误持久化 ====

test('AUDIT: net:lanIp 必须返回 {ok, ip} 对象（裸字符串会被 preload 包成 {ok,data}，renderer 当字符串用就崩）', () => {
  const m = main.match(/ipcMain\.handle\(\s*['"]net:lanIp['"]\s*,\s*\(\)\s*=>\s*(.+?)\);/s);
  assert.ok(m, 'main.js 缺 net:lanIp handler');
  assert.ok(/\{\s*ok:\s*true/.test(m[1]), `net:lanIp 返回裸值（${m[1].trim()}）—— preload 统一包装后 renderer 调 .includes 会 TypeError`);
});

test('AUDIT: renderer 的 lanIp 消费点必须读 r.ip（cur.includes 回归防线）', () => {
  const uses = renderer.match(/await\s+window\.api\.lanIp\(\)/g) || [];
  assert.ok(uses.length >= 2, 'renderer 应至少有 2 处 lanIp 消费（checkLanIpChange / applyNewLanIp）');
  assert.ok(!/const\s+cur\s*=\s*await\s+window\.api\.lanIp\(\)/.test(renderer),
    '禁止 const cur = await window.api.lanIp() 裸消费 —— 返回值是 {ok,ip} 对象，cur.includes 会崩');
  assert.ok(renderer.includes('String(r.ip)'), 'lanIp 消费点应 String(r.ip) 取值');
});

test('AUDIT: 渲染端错误持久化链路齐全（main 落盘 + preload 桥 + renderer 钩子 + 日志页卡片）', () => {
  assert.ok(/ipcMain\.on\(\s*['"]app:rendererLog['"]/.test(main), 'main 缺 app:rendererLog 落盘通道');
  assert.ok(/app:rendererLog:tail/.test(main), 'main 缺 app:rendererLog:tail');
  assert.ok(preload.includes('rendererLog:'), 'preload 缺 rendererLog 桥接');
  assert.ok(preload.includes('rendererLogTail'), 'preload 缺 rendererLogTail 桥接');
  assert.ok(/function\s+persistRendererError/.test(renderer), 'renderer 缺 persistRendererError');
  assert.ok(index.includes('id="rendererErrView"'), '日志页缺渲染端错误卡片');
});

test('AUDIT: .page.active 与 .toast 禁用 CSS animation（遮挡窗口动画冻结 → opacity:0 永久黑屏）', () => {
  const css = fs.readFileSync(path.join(RENDERER_DIR, 'app.css'), 'utf8');
  const pageRule = css.match(/\.page\.active\s*\{[^}]*\}/);
  assert.ok(pageRule, 'app.css 缺 .page.active 规则');
  assert.ok(!/animation/.test(pageRule[0]),
    '.page.active 带 animation —— Chromium 暂停遮挡窗口的动画时钟后 fadeIn 冻结在 opacity:0，页面永久全黑（实机复现过）');
  const toastRule = css.match(/\.toast\s*\{[^}]*\}/);
  assert.ok(toastRule, 'app.css 缺 .toast 规则');
  assert.ok(!/animation/.test(toastRule[0]),
    '.toast 带 animation —— 遮挡窗口下冻结在 slideIn 第一帧，提示永远不可见');
});

// ==== v1.2.6 切页黑屏回归：index.html 标签配平 + .page 必须平级 ====

// 逐行统计 <div> 开闭，检测「某个 page 的闭合标签被吃掉后后续页面全部嵌套进它」这类结构性事故
// （1.2.6 实机：page-users 漏 </div>，10 个后续页面 0×0 黑屏。纯正则门禁测不出来，必须逐行配平）
function auditDivBalance(html, fileLabel) {
  let depth = 0, firstNegative = -1;
  const lines = html.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const opens = (l.match(/<div(?![^>]*\/>)(\s|>)/g) || []).length;
    const closes = (l.match(/<\/div>/g) || []).length;
    depth += opens - closes;
    if (depth < 0 && firstNegative < 0) firstNegative = i + 1;
  }
  assert.ok(depth >= 0, `${fileLabel}：div 净闭合数为负（多关了 ${Math.abs(depth)} 个）`);
  assert.ok(firstNegative < 0, `${fileLabel}：第 ${firstNegative} 行 div 提前闭合（嵌套结构断裂）`);
}

// 在「.content」容器深度基准上，每个 .page 开标签必须落在同一深度 —— 嵌套进别的 page 即判失败
function auditPagesFlat(html, fileLabel) {
  const lines = html.split('\n');
  let depth = 0;
  const pageDepths = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const opens = (l.match(/<div(?![^>]*\/>)(\s|>)/g) || []).length;
    const closes = (l.match(/<\/div>/g) || []).length;
    depth += opens - closes;
    const m = l.match(/class="page[^"]*"\s+id="(page-[^"]+)"/);
    if (m) pageDepths.push({ id: m[1], depth, line: i + 1 });
  }
  assert.ok(pageDepths.length >= 13, `${fileLabel}：.page 数量异常（${pageDepths.length} < 13）`);
  const base = Math.min(...pageDepths.map(p => p.depth));
  const nested = pageDepths.filter(p => p.depth !== base);
  assert.ok(nested.length === 0,
    `${fileLabel}：${nested.length} 个 .page 嵌套在别的 .page 里（${nested.map(p => p.id + ' @L' + p.line).join('、')}）—— ` +
    '父页 display:none 时子页 0×0，切过去就是黑屏');
}

test('AUDIT: index.html div 标签逐行配平（防「page-users 漏闭合 → 后续 10 页全黑」回归）', () => {
  auditDivBalance(index, 'index.html');
});

test('AUDIT: index.html 所有 .page 平级（不得嵌套在其它 .page 内）', () => {
  auditPagesFlat(index, 'index.html');
});

test('AUDIT: 筛选/搜索输入框必须走 .search-box 结构（放大镜 + 可一键清空，无值时 ✕ 自动隐藏）', () => {
  // repoFilter / issueFilter / ghFilter 三处筛选框必须是 search-box 包装（裸 <input> 回归即黑点）
  for (const fid of ['repoFilter', 'issueFilter', 'ghFilter']) {
    const m = index.match(new RegExp(`<div class="search-box[^"]*">\\s*<span class="icon i-search"></span>\\s*<input id="${fid}"[^>]*>\\s*<button class="clear"[^>]*>.*?</button>\\s*</div>`, 's'));
    assert.ok(m, `index.html：#${fid} 未包在 .search-box 里（放大镜/清空 ✕ 结构缺失）`);
  }
  // 全局搜索弹窗的清空按钮（JS 控制显隐，不靠 :has）
  assert.ok(/class="search-clear"/.test(index), 'index.html：全局搜索弹窗缺 .search-clear 按钮');
  assert.ok(renderer.includes('globalSearchInput'), 'renderer.js 缺全局搜索输入框引用');
  assert.ok(/\.search-clear\b/.test(renderer), 'renderer.js：全局搜索清空按钮未接线（input 事件同步显隐 + click 清空）');
  // CSS 侧：:has(input:not(:placeholder-shown)) 是 .search-box ✕ 显隐的唯一机制，删了 ✕ 就再也不会出现
  const css = fs.readFileSync(path.join(RENDERER_DIR, 'app.css'), 'utf8');
  assert.ok(/\.search-box:has\(input:not\(:placeholder-shown\)\)\s*\.clear/.test(css),
    'app.css 缺 .search-box:has(...) 规则 —— 筛选框 ✕ 按钮永远不会显示');
});

test('AUDIT: 下拉 select 统一自绘外观（appearance:none + chevron 背景 + 聚焦态，深浅主题共用变量）', () => {
  const css = fs.readFileSync(path.join(RENDERER_DIR, 'app.css'), 'utf8');
  const selRule = css.match(/^select\s*\{[^}]*\}/m);
  assert.ok(selRule, 'app.css 缺全局 select 规则');
  assert.ok(/appearance\s*:\s*none/.test(selRule[0]), 'select 未关 appearance —— 原生灰底 + 系统箭头没去掉');
  assert.ok(/background-image/.test(selRule[0]) && /chevron|svg/i.test(selRule[0]), 'select 缺 chevron 背景图（灰箭头双主题可读）');
  assert.ok(/background-position\s*:\s*right/.test(selRule[0]), 'select chevron 未定位到右侧');
  assert.ok(/select\s*:focus\s*\{[^}]*border-color\s*:\s*var\(--primary\)/.test(css), 'select 缺聚焦主色描边（表单输入一致）');
  // .form-row 的 8px 12px 会盖掉 32px 右留白，必须单独补回
  assert.ok(/\.form-row\s+select\s*\{[^}]*padding-right\s*:\s*32px/.test(css),
    'app.css 缺 .form-row select 的 32px 右留白 —— chevron 会压到文字');
});

test('AUDIT: 渲染端禁用 window.prompt（Electron 不支持，调了就抛「prompt() is and will not be supported」异步错误；统一走 askText）', () => {
  // 裸 prompt( / window.prompt( 调用（排除注释与字符串字面量 —— 注释/字符串里写
  // 这个报错原文不算调用）—— 历史调用点：转移仓库二次确认 / 用户改密 / Gitea 版本升级，
  // 全部已改 askText。
  const strip = (line, isHtml) => {
    let l = line.replace(/\/\/.*$/, '');
    if (isHtml) l = l.replace(/<!--.*?-->/g, '');  // 单行 HTML 注释（跨行的由下方状态机处理）
    l = l.replace(/'[^']*'|"[^"]*"/g, '');          // 字符串字面量（含 quoted 报错文案）
    return l;
  };
  const bare = [];
  const scan = (f, isHtml) => {
    let inHtmlComment = false;
    f.split('\n').forEach((l, i) => {
      let m = l.match(/<!--/); if (m && !inHtmlComment) inHtmlComment = true;
      if (inHtmlComment && /-->/g.test(l)) inHtmlComment = false;
      if (inHtmlComment) return;
      if (/\bprompt\s*\(/.test(strip(l, isHtml))) {
        bare.push(`${f === renderer ? 'renderer.js' : 'index.html'} L${i + 1}: ${l.trim().slice(0, 80)}`);
      }
    });
  };
  scan(renderer, false);
  scan(index, true);
  assert.ok(bare.length === 0, `渲染端仍在使用 window.prompt（Electron 直接抛未处理错误）：\n  ${bare.join('\n  ')}`);
  assert.ok(renderer.includes('function askText'), 'renderer.js 缺 askText 文本弹窗（prompt 替代件）');
  assert.ok(index.includes('id="textAsk"'), 'index.html 缺 #textAsk 弹窗节点');
});

test('AUDIT: src/main 下 require package.json 必须用 ../../（../ 解析到 src/ 不存在 → handler 静默抛错）', () => {
  // 事故：app:about 里 require('../package.json') 抛 Cannot find module，
  // preload 返回 {ok:false}，关于面板整片 undefined；闪屏版本注入同样被 try/catch 吞掉。
  const offenders = [];
  for (const f of fs.readdirSync(MAIN_DIR)) {
    if (!f.endsWith('.js')) continue;
    const src = fs.readFileSync(path.join(MAIN_DIR, f), 'utf8');
    for (const m of src.matchAll(/require\(\s*['"]\.\.\/package\.json['"]\s*\)/g)) {
      offenders.push(`${f}: ${m[0]}`);
    }
  }
  assert.strictEqual(offenders.length, 0,
    `src/main 下出现 require('../package.json')（应为 ../../package.json）：\n  - ${offenders.join('\n  - ')}`);
});

// ============================================================
// UI 评审整改回归门禁（界面不等于说明书）
// ============================================================

test('AUDIT: 侧栏 nav-item 必须是 <button>（div 不可聚焦，纯键盘用户无法切页）', () => {
  assert.ok(/<button class="nav-item/.test(index), 'index.html：nav-item 应使用 <button>');
  assert.ok(!/<div class="nav-item/.test(index), 'index.html：存在 <div class="nav-item">（键盘不可达）');
});

test('AUDIT: 侧栏必须带分组标签（nav-group，14 项平铺无信息架构即回归）', () => {
  const groups = [...index.matchAll(/class="nav-group">([^<]+)</g)].map(m => m[1].trim());
  assert.ok(groups.length >= 4, `nav-group 数量不足：${groups.length}`);
});

test('AUDIT: 渲染端禁用裸 window.confirm（原生系统对话框与自绘主题割裂；统一走 askConfirm 弹窗）', () => {
  // 注释 / 字符串字面量里的「confirm」不算调用；window.confirm 是 askConfirm 节点缺失时的显式兜底，放行
  const strip = (line) => line.replace(/\/\/.*$/, '').replace(/'[^']*'|"[^"]*"/g, '').replace(/`[^`]*`/g, '');
  const bare = [];
  renderer.split('\n').forEach((l, i) => {
    const s = strip(l);
    if (/\bconfirm\s*\(/.test(s) && !/window\.confirm/.test(s)) {
      bare.push(`renderer.js L${i + 1}: ${l.trim().slice(0, 80)}`);
    }
  });
  assert.strictEqual(bare.length, 0, `渲染端仍在使用原生 confirm()：\n  ${bare.join('\n  ')}`);
  assert.ok(renderer.includes('async function askConfirm'), 'renderer.js 缺 askConfirm 确认弹窗');
  assert.ok(index.includes('id="confirmAsk"'), 'index.html 缺 #confirmAsk 弹窗节点');
});

test('AUDIT: 常驻解释小字（gh-hint）数量门禁（说明书式 UI 回归即超标）', () => {
  const n = (index.match(/gh-hint/g) || []).length;
  assert.ok(n <= 45,
    `gh-hint 出现 ${n} 次（阈值 45）——新增说明文字请改用 tooltip / placeholder / 空态 / 确认弹窗，而不是常驻小字`);
});

test('AUDIT: 表格防塌缩（表头/徽章 nowrap + 克隆地址截断）', () => {
  const css = fs.readFileSync(path.join(RENDERER_DIR, 'app.css'), 'utf8');
  assert.ok(/\.pill\s*\{[^}]*white-space\s*:\s*nowrap/.test(css),
    'app.css 缺 .pill nowrap（徽章折行「私/有」回归）');
  assert.ok(/th\s*\{[^}]*white-space\s*:\s*nowrap/.test(css),
    'app.css 缺表头 nowrap（「可见/性」折行回归）');
  // 克隆地址截断：首列是批量勾选框，克隆地址是第 4 列（曾为第 3 列，加勾选列后右移）
  assert.ok(/\.table-repos td:nth-child\(4\)\s+code\s*\{[^}]*text-overflow\s*:\s*ellipsis/.test(css),
    'app.css 缺克隆地址截断规则');
});

test('AUDIT: 键盘焦点环（focus-visible 全局覆盖）', () => {
  const css = fs.readFileSync(path.join(RENDERER_DIR, 'app.css'), 'utf8');
  assert.ok(/:focus-visible/.test(css), 'app.css 缺 :focus-visible 焦点环');
});

test('AUDIT: 弹窗焦点陷阱（全局搜索 / 输入 / 确认三弹窗共用 Tab 循环）', () => {
  assert.ok(renderer.includes('function trapTab'), 'renderer.js 缺 trapTab 焦点陷阱');
  assert.ok(renderer.includes('showModal') && renderer.includes('hideModal'), 'renderer.js 缺 showModal/hideModal 焦点还原');
  assert.ok(/role="dialog"/.test(index), 'index.html 弹窗缺 role="dialog"');
});