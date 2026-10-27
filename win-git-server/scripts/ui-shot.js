// scripts/ui-shot.js — 在真实 Electron 环境里给界面截图（界面走查用）
//
// 用法：npx electron scripts/ui-shot.js
// 产出：docs/ui-audit/<name>.png
//
// 为什么不用外部 Chrome：走查必须以应用真实运行环境（Electron 自带的
// Chromium）为准 —— 页面自身的 CSP 对图标/字体的加载策略在不同环境下
// 表现可能不同，外部浏览器容易得出错误结论。

const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, '..', 'docs', 'ui-audit');
const RENDERER = path.join(ROOT, 'src', 'renderer', 'index.html');

// 要截的页面：主题 + 页面 + 预置的渲染状态
const SHOTS = [
  { name: 'dashboard-dark', theme: 'dark', page: 'dashboard' },
  { name: 'dashboard-light', theme: 'light', page: 'dashboard' },
  { name: 'settings-dark', theme: 'dark', page: 'settings' },
  { name: 'settings-app-dark', theme: 'dark', page: 'settings', tab: 'app' },
  { name: 'settings-light', theme: 'light', page: 'settings' },
  { name: 'firstrun-dark', theme: 'dark', page: 'dashboard', firstRun: true },
  { name: 'firstrun-light', theme: 'light', page: 'dashboard', firstRun: true },
  { name: 'credentials-dark', theme: 'dark', page: 'settings', scrollTo: '#bootstrapCard' },
  { name: 'repos-dark', theme: 'dark', page: 'repos' },
  { name: 'github-dark', theme: 'dark', page: 'mirror' },
  { name: 'github-light', theme: 'light', page: 'mirror' },
  { name: 'users-dark', theme: 'dark', page: 'users' },
  { name: 'issues-dark', theme: 'dark', page: 'issues' },
  { name: 'permissions-dark', theme: 'dark', page: 'permissions' },
  { name: 'mirrorStatus-dark', theme: 'dark', page: 'mirrorStatus' },
  { name: 'storage-dark', theme: 'dark', page: 'storage' },
  { name: 'giteaCfg-dark', theme: 'dark', page: 'giteaCfg' },
  { name: 'ai-dark', theme: 'dark', page: 'ai' },
  { name: 'backup-dark', theme: 'dark', page: 'backup' },
  { name: 'logs-dark', theme: 'dark', page: 'logs' },
  { name: 'settings2-dark', theme: 'dark', page: 'settings' }
];

// stdout 可能被管道提前关闭（`| Select-Object -First N` 会立刻断流）。
// EPIPE 是流上的**异步** error 事件，try/catch 拦不住，
// 不挂 error 监听就会变成主进程未捕获异常 → 弹错误框。
for (const s of [process.stdout, process.stderr]) {
  s.on('error', (e) => { if (e && e.code === 'EPIPE') { /* 管道关了，忽略 */ } });
}

const log = (m) => { try { process.stdout.write(m + '\n'); } catch {} };

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true });

  const win = new BrowserWindow({
    width: 1280, height: 820, show: false,
    backgroundColor: '#0e1116',
    webPreferences: {
      preload: path.join(__dirname, 'ui-shot-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  win.webContents.on('console-message', (_e, _lvl, msg) => log('   [renderer] ' + msg));
  win.webContents.on('did-fail-load', (_e, code, desc) => log(`   [load fail] ${code} ${desc}`));

  await win.loadFile(RENDERER);
  await new Promise(r => setTimeout(r, 900));

  for (const shot of SHOTS) {
    try {
      await win.webContents.executeJavaScript(`
        (async () => {
          // 关掉过渡/动画，保证截图是稳定后的状态
          if (!document.getElementById('__noanim__')) {
            const st = document.createElement('style');
            st.id = '__noanim__';
            st.textContent = '*,*::before,*::after{transition:none!important;animation:none!important}';
            document.head.appendChild(st);
          }
          await applyTheme('${shot.theme}');
          await loadConfig();
          await refreshStatus();
          await refreshLanCard();
          ${shot.firstRun ? `
            // 走真实事件链：模拟主进程逐步汇报
            window.api.__emitBootstrap('start', { msg: '开始初始化' });
            const seq = [
              '首次运行：正在自动完成初始化…',
              '已生成随机凭据',
              '对外地址已设为 192.168.15.205',
              '正在初始化 PostgreSQL…',
              '正在启动 PG 服务...',
              '创建 gitea 角色和数据库...',
              '正在创建管理员账号…',
              '正在生成 API Token…'
            ];
            for (const m of seq) {
              window.api.__emitBootstrap('progress', { msg: m });
              await new Promise(r => setTimeout(r, 40));
            }
          ` : `
            const c = document.getElementById('firstRunCard');
            if (c) c.style.display = 'none';
          `}
          gotoPage('${shot.page}');
          ${shot.tab ? `setSettingsTab('${shot.tab}');` : ''}
          await new Promise(r => setTimeout(r, 300));
          ${shot.scrollTo ? `
            const t = document.querySelector('${shot.scrollTo}');
            if (t) t.scrollIntoView({ block: 'center' });
          ` : ''}
        })();
      `);
      await new Promise(r => setTimeout(r, 700));
      const state = await win.webContents.executeJavaScript(`
        (() => {
          const act = document.querySelector('.page.active');
          const body = getComputedStyle(document.body);
          return {
            theme: document.documentElement.dataset.theme,
            activePage: act ? act.id : '(无)',
            bodyBg: body.backgroundColor,
            bodyColor: body.color
          };
        })()
      `);
      log(`   状态: ${JSON.stringify(state)}`);
      const img = await win.webContents.capturePage();
      const file = path.join(OUT, `${shot.name}.png`);
      fs.writeFileSync(file, img.toPNG());
      log('✔ ' + file);
    } catch (e) {
      log(`✗ ${shot.name}: ${e.message}`);
    }
  }

  // ---------- 闪屏单独截 ----------
  {
    const splashWin = new BrowserWindow({
      width: 480, height: 300, show: false,
      backgroundColor: '#0e1116',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
    try {
      await splashWin.loadFile(path.join(ROOT, 'src', 'renderer', 'splash.html'));
      await new Promise(r => setTimeout(r, 700));
      const img = await splashWin.webContents.capturePage();
      fs.writeFileSync(path.join(OUT, 'splash-dark.png'), img.toPNG());
      log('✔ ' + path.join(OUT, 'splash-dark.png'));
    } catch (e) {
      log('✗ splash: ' + e.message);
    }
    splashWin.destroy();
  }

  // 放大裁切：图标元素（用来精确取色，验证图标是否跟随文字颜色）
  await win.webContents.executeJavaScript(`
    (async () => { await applyTheme('dark'); gotoPage('dashboard'); await new Promise(r => setTimeout(r, 300)); })()
  `);
  const ZOOMS = [
    { name: 'zoom-primary-btn', sel: '#page-dashboard .btn-primary .i-repo' },
    { name: 'zoom-nav-icon', sel: '.nav-item .i-repo' },
    { name: 'zoom-header-icon', sel: '#themeToggle .i-sun, #themeToggle .i-moon' },
    { name: 'zoom-lan-hint', sel: '#lanHint' }
  ];
  for (const z of ZOOMS) {
    try {
      const rect = await win.webContents.executeJavaScript(`
        (() => {
          const el = document.querySelector('${z.sel}');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          const pad = 6;
          return {
            x: Math.max(0, Math.round(r.x - pad)),
            y: Math.max(0, Math.round(r.y - pad)),
            width: Math.round(r.width + pad * 2),
            height: Math.round(r.height + pad * 2)
          };
        })()
      `);
      if (!rect) { log(`✗ ${z.name}: 找不到 ${z.sel}`); continue; }
      const img = await win.webContents.capturePage(rect);
      const file = path.join(OUT, `${z.name}.png`);
      fs.writeFileSync(file, img.toPNG());
      log(`✔ ${file}  (${rect.width}x${rect.height})`);
    } catch (e) {
      log('✗ ' + z.name + ': ' + e.message);
    }
  }

  app.quit();
});
