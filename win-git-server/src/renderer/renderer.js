// renderer.js — 渲染端主逻辑
// 所有 onclick / 事件处理都集中在这里

// ============== 全局错误捕获（诊断"点击没反应"） ==============
// 除了 toast，还落到主进程磁盘日志（日志页「渲染端错误」可回看）；toast 有 3 秒自动消失，写盘才能留着排障
function persistRendererError(level, reason) {
  try {
    const msg = (reason && (reason.stack || reason.message)) || String(reason);
    window.api.rendererLog?.(level, msg);
  } catch {}
}
window.addEventListener('error', (e) => {
  console.error('[renderer error]', e.error || e.message);
  persistRendererError('script', e.error || e.message);
  toast('脚本错误：' + (e.error?.message || e.message), false);
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('[renderer unhandled]', e.reason);
  persistRendererError('unhandled', e.reason);
  toast('异步错误：' + (e.reason?.message || e.reason), false);
});

const $ = id => document.getElementById(id);
let config = {};
let logAutoTimer = null;
let currentTheme = 'dark';

// ============== 工具 ==============
function safeCall(fn) {
  return async (...args) => {
    try { return await fn(...args); }
    catch (e) {
      console.error('[safeCall]', e);
      toast('操作失败：' + (e.message || e), false);
      return { ok: false, error: e.message };
    }
  };
}

function toast(msg, ok = true) {
  const c = $('toastContainer');
  if (!c) return;
  const t = document.createElement('div');
  t.className = 'toast ' + (ok === true ? 'ok' : ok === 'warn' ? 'warn' : 'err');
  t.innerHTML = `<span>${escapeHtml(String(msg))}</span><span class="close" title="关闭"><span class="icon i-close"></span></span>`;
  t.querySelector('.close').onclick = () => t.remove();
  c.appendChild(t);
  setTimeout(() => t.remove(), 3000);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}
// GitHub 区沿用同一转义实现（别名保留旧调用点；放顶部避免 const 不提升）
const ghEsc = escapeHtml;

// ============ 应用内文本输入弹窗（替代 window.prompt） ============
// Electron 不支持 window.prompt —— 调了就抛「prompt() is and will not be
// supported」异步错误并落进渲染端错误日志（1.2.6 实机反馈：转移仓库 / 用户改密 /
// Gitea 版本升级三处都踩过）。统一走 #textAsk 弹窗：Esc 取消（resolve null）、
// 回车 / 确定提交（resolve 输入值）。调用方语义与 prompt 等价：取消 → null，
// 空白提交 → ''，两者在现有的 falsy 判断里行为不变。
let textAskResolve = null;
async function askText(opts = {}) {
  const box = $('textAsk');
  const input = $('textAskInput');
  if (!box || !input) return null;
  $('textAskTitle').textContent = opts.title || '';
  $('textAskDesc').textContent = opts.desc || '';
  input.value = opts.defaultValue || '';
  input.placeholder = opts.placeholder || '';
  box.style.display = '';
  input.focus();
  input.select();
  return new Promise((resolve) => {
    textAskResolve = (v) => { textAskResolve = null; resolve(v); };
  });
}
function closeTextAsk() {
  if (textAskResolve) textAskResolve(null);
  const box = $('textAsk');
  if (box) box.style.display = 'none';
}
function submitTextAsk() {
  const input = $('textAskInput');
  if (textAskResolve) textAskResolve(input ? input.value : '');
  const box = $('textAsk');
  if (box) box.style.display = 'none';
}
// 输入框内：回车提交 / Esc 取消；document 层兜底（焦点在按钮上时 Esc 也生效）
const taInput0 = $('textAskInput');
if (taInput0) {
  taInput0.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submitTextAsk(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeTextAsk(); }
  });
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && textAskResolve && document.activeElement !== $('textAskInput')) closeTextAsk();
});

function fmtSize(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1073741824) return (bytes / 1024 / 1024).toFixed(2) + ' MB';
  if (bytes < 1099511627776) return (bytes / 1073741824).toFixed(2) + ' GB';
  return (bytes / 1099511627776).toFixed(2) + ' TB';
}

// ============== 主题 ==============
function applyTheme(theme) {
  currentTheme = theme;
  document.documentElement.dataset.theme = theme;
  $('themeToggle').innerHTML = theme === 'dark' ? '<span class="icon i-sun"></span>️' : '<span class="icon i-moon"></span>';
}

async function initTheme() {
  const r = await window.api.themeGet();
  if (r?.theme) applyTheme(r.theme === 'light' ? 'light' : 'dark');
}

$('themeToggle').onclick = async () => {
  const next = currentTheme === 'dark' ? 'light' : 'dark';
  await window.api.themeSet(next);
  applyTheme(next);
};

// ============== 窗口控制（无边框） ==============
$('winMin').onclick = () => window.api.winMinimize();
$('winMax').onclick = async () => {
  const r = await window.api.winToggleMax();
  if (r?.maximized) {
    $('winMax').title = '还原';
  } else {
    $('winMax').title = '最大化';
  }
};
$('winClose').onclick = () => window.api.winClose();

// ============== 导航 ==============
document.querySelectorAll('.nav-item').forEach(el => {
  el.addEventListener('click', () => gotoPage(el.dataset.page));
});

function gotoPage(p) {
  document.querySelectorAll('.nav-item').forEach(e => e.classList.toggle('active', e.dataset.page === p));
  document.querySelectorAll('.page').forEach(e => e.classList.toggle('active', e.id === 'page-' + p));
  const navEl = document.querySelector(`.nav-item[data-page="${p}"]`);
  if (navEl) $('pageTitle').textContent = navEl.textContent.trim();
  if (p === 'dashboard') loadDashboard();
  if (p === 'repos') loadRepos();
  if (p === 'issues') { loadGlobalIssues(); loadGlobalPulls(); }
  if (p === 'permissions') { loadOrgs(); loadCollabRepoOptions(); loadCollabs(); }
  if (p === 'mirrorStatus') loadMirrorSync();
  if (p === 'storage') { checkNas(); loadStorageInfo(); }
  if (p === 'users') loadUsers();
  if (p === 'mirror') loadGithub();
  if (p === 'ai') loadAiPage();
  if (p === 'backup') loadBackups();
  if (p === 'logs') loadLogs();
  if (p === 'giteaCfg') { loadGiteaCfg(); giteaInstallInit(); }
  if (p === 'pgCfg') { loadConfig(); pgInstallInit(); refreshPgCfg(); }
  if (p === 'settings') { loadSystemInfo(); giteaInstallInit(); pgInstallInit(); loadAbout(); loadIpOptions(); loadBootstrapCard(); loadAppSettingsFields(); refreshFwStatus(); }
}

/** 应用设置分区（主题 / 启动行为）+ 防火墙状态 */
async function loadAppSettingsFields() {
  if (config) {
    const a = $('cfgAutoStart'); if (a) a.value = config.autoStartOnLaunch === false ? 'false' : 'true';
    const b = $('cfgAutoBrowser'); if (b) b.value = config.autoOpenBrowser === false ? 'false' : 'true';
    const s = $('cfgStartSsh'); if (s) s.value = config.startSshServer === false ? 'false' : 'true';
  }
  const t = await window.api.themeGet();
  const sel = $('cfgTheme');
  if (sel) sel.value = t?.theme === 'light' ? 'light' : 'dark';
}

/** 系统设置页的「访问与网络」卡：防火墙规则状态 + 克隆地址 */
async function refreshFwStatus() {
  const info = await window.api.networkInfo();
  const el = $('fwStatus');
  const msg = $('fwMsg');
  if (!el) return;
  if (info?.ok) {
    const fw = info.firewall || {};
    $('fwLanUrl').innerHTML = `<code>${escapeHtml(info.lanUrl || '-')}</code>`;
    $('fwSshUrl').innerHTML = `<code>ssh://git@${ghEsc(info.domain || '127.0.0.1')}:${config.sshPort || 2222}/&lt;user&gt;/&lt;repo&gt;.git</code>`;
    if (fw.exists) el.innerHTML = '<span class="pill ok">已放行</span>';
    else el.innerHTML = `<span class="pill warn">待放行</span><span class="gh-hint"> Windows 防火墙默认拦截入站，同网段其他电脑可能连不上</span>`;
    if (msg) msg.textContent = '';
  } else {
    el.innerHTML = '<span class="pill">检测失败</span>';
    if (msg) msg.textContent = info?.error || '网络信息不可用';
  }
}

async function fwEnsure() {
  const btn = $('fwEnsureBtn');
  if (btn) { btn.disabled = true; btn.textContent = '正在放行…'; }
  const r = await window.api.ensureFirewall();
  if (btn) { btn.disabled = false; btn.innerHTML = '<span class="icon i-shield"></span> 放行入站端口'; }
  const msg = $('fwMsg');
  if (r?.ok) {
    if (msg) msg.textContent = '防火墙规则已创建';
    toast('防火墙已放行 Gitea 端口', true);
  } else {
    if (msg) msg.textContent = r?.error || '放行失败';
    toast('防火墙放行失败：' + ((r && r.error) || '需要管理员权限或 UAC 被取消'), false);
  }
  refreshFwStatus();
}

async function fwRemove() {
  const r = await window.api.removeFirewall();
  if (r?.ok) toast('防火墙规则已移除', true);
  else toast('移除失败：' + ((r && r.error) || ''), false);
  refreshFwStatus();
}

/** 系统设置页标签页切换：服务与凭据 / 应用与系统 */
function setSettingsTab(tab) {
  document.querySelectorAll('#page-settings .gh-tab').forEach(e => e.classList.toggle('active', e.dataset.tab === tab));
  const service = $('settingsTabService'), app = $('settingsTabApp');
  if (service) service.style.display = tab === 'service' ? '' : 'none';
  if (app) app.style.display = tab === 'app' ? '' : 'none';
}

/** 应用与系统：启动行为（只改行为开关，不动服务端口，所以不重启 Gitea） */
async function saveAppSettings() {
  const patch = {
    autoStartOnLaunch: $('cfgAutoStart').value === 'true',
    autoOpenBrowser: $('cfgAutoBrowser').value === 'true'
  };
  await window.api.setConfig(patch);
  Object.assign(config, patch);
  const msg = $('appSettingsMsg');
  if (msg) { msg.textContent = '已保存'; msg.style.color = 'var(--success)'; setTimeout(() => { msg.textContent = ''; }, 2500); }
  toast('应用设置已保存');
}

/** 主题切换（与标题栏按钮共用 theme:set，选 system 时标题栏按钮跟系统走） */
async function saveAppTheme() {
  const v = $('cfgTheme').value;
  const r = await window.api.themeSet(v);
  if (v === 'dark' || v === 'light') applyTheme(v);
  toast('主题已切换为' + (v === 'dark' ? '深色' : v === 'light' ? '浅色' : '跟随系统'));
}

// ============== 配置导入 / 导出 ==============

/** 导出：主进程取加密视图，浏览器触发下载 */
async function exportConfig() {
  const r = await window.api.configExport();
  if (!r?.ok) return toast('导出失败：' + (r?.error || '未知错误'), false);
  const data = JSON.stringify(r.data, null, 2);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
  a.download = 'wingitserver-config.json';
  a.click();
  URL.revokeObjectURL(a.href);
  toast('配置已导出（敏感项在 WINGIT_ENCRYPT=1 时为密文）', true);
}

/** 导入：选 json 文件 → 逐项合并（未知键主进程会丢弃）→ 重载配置 */
async function importConfig(input) {
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  let data;
  try { data = JSON.parse(await file.text()); }
  catch { return toast('文件不是合法 JSON', false); }
  const r = await window.api.configImport(data);
  const msg = $('cfgMigrateMsg');
  if (r?.ok) {
    toast(`导入完成，更新 ${r.touched?.length || 0} 项`, true);
    if (msg) { msg.textContent = '已导入 ' + (r.touched?.length || 0) + ' 项'; msg.style.color = 'var(--success)'; setTimeout(() => { msg.textContent = ''; }, 3000); }
    config = await window.api.getConfig();
    loadConfig();
    await refreshStatus();
  } else {
    toast('导入失败：' + (r?.error || '未知错误'), false);
  }
}

// ============== 开箱即用凭据卡 ==============
let bootstrapDismissed = false;

async function loadBootstrapCard() {
  const card = $('bootstrapCard');
  if (!card || bootstrapDismissed) return;
  const c = await window.api.bootstrapCredentials();
  if (!c || !c.adminUser) return;
  $('bsUrl').textContent = c.giteaUrl;
  $('bsUrl').href = c.giteaUrl;
  $('bsAdminUser').textContent = c.adminUser;
  $('bsAdminPwd').textContent = c.adminPassword || '(未设置)';
  $('bsDb').textContent = `PostgreSQL ${c.pgUser}@${c.pgHost}:${c.pgPort} / ${c.pgDatabase}`;
  $('bootstrapHint').innerHTML = '<span class="icon i-check"></span> 已自动生成';
  card.style.display = '';
}

function hideBootstrapCard() {
  bootstrapDismissed = true;
  const card = $('bootstrapCard');
  if (card) card.style.display = 'none';
}

async function copyBootstrapPwd() {
  const c = await window.api.bootstrapCredentials();
  if (!c?.adminPassword) return toast('无密码可复制', false);
  try {
    await navigator.clipboard.writeText(c.adminPassword);
    toast('管理员密码已复制', true);
  } catch {
    toast('复制失败，请手动选中', false);
  }
}

async function regenBootstrapPwd() {
  if (!confirm('重置管理员密码？需要在系统设置里保存后重启 Gitea 才会生效。')) return;
  await window.api.setConfig({ adminPassword: '' });
  toast('已标记重置，下次启动 Gitea 时会生成新密码');
  await loadBootstrapCard();
}

// ============== 首次运行引导（开箱即用） ==============
// 主进程在启动后自动跑完整条链路，这里负责把进度显示出来：
//   firstRunStep = 当前正在做哪一步（hint 区，单行）
//   firstRunLog  = 已经走过的步骤（累积列表，一行一条）
let firstRunSteps = [];
let firstRunCurrent = '';
function renderFirstRunLog() {
  const log = $('firstRunLog');
  if (!log) return;
  if (!firstRunSteps.length) { log.textContent = ''; return; }
  log.innerHTML = firstRunSteps
    .map(s => `<div><span class="icon i-check"></span> ${escapeHtml(s)}</div>`)
    .join('');
}

// 主进程也可能主动弹提示（托盘操作时窗口不可见）
window.api.onToast?.(({ message, ok }) => toast(message, ok));

window.api.onBootstrapEvent?.(({ event, payload }) => {
  const card = $('firstRunCard');
  if (!card) return;
  const msg = payload?.msg || '';

  // 启动链路每一步同步到顶部按钮区的过程提示（首启自动初始化与手动启动共用）
  if (event === 'start') svcBusy = true;
  if (event === 'progress' && svcBusy) setSvcHint(msg);
  if (event === 'done' || event === 'error') { svcBusy = false; if (event === 'done') setSvcHint(''); }

  if (event === 'start') {
    // 新一轮初始化：清空上一次的步骤清单
    firstRunSteps = [];
    firstRunCurrent = '';
    card.style.display = '';
    $('firstRunStep').textContent = payload?.msg || '准备中…';
    renderFirstRunLog();
  } else if (event === 'progress') {
    card.style.display = '';
    const msg = payload?.msg || '';
    // 上一条进度进入"已完成"清单，当前这条留在标题旁（不提前打勾）
    if (firstRunCurrent && firstRunCurrent !== msg) firstRunSteps.push(firstRunCurrent);
    firstRunCurrent = msg;
    $('firstRunStep').textContent = msg;
    renderFirstRunLog();
  } else if (event === 'warn') {
    card.style.display = '';
    $('firstRunStep').innerHTML = '<span class="pill warn">注意</span>';
    if (firstRunCurrent) { firstRunSteps.push(firstRunCurrent); firstRunCurrent = ''; }
    firstRunSteps.push(msg);
    renderFirstRunLog();
  } else if (event === 'error') {
    card.style.display = '';
    $('firstRunStep').innerHTML = '<span class="pill err">失败</span>';
    if (firstRunCurrent) { firstRunSteps.push(firstRunCurrent); firstRunCurrent = ''; }
    firstRunSteps.push(msg);
    renderFirstRunLog();
    toast('初始化失败：' + msg, false);
  } else if (event === 'done') {
    if (firstRunCurrent) { firstRunSteps.push(firstRunCurrent); firstRunCurrent = ''; }
    card.style.display = 'none';
    // silent = 已安装机的常规启动完成：只收卡片 + 刷新状态，不弹首启向导和 toast
    if (!payload?.silent) {
      toast('开箱即用完成，Gitea 已就绪', true);
      showFirstRunWizard();
    }
    refreshStatus();
    refreshLanCard();
    loadDashboard();
    loadBootstrapCard();
  }
});

// ============== 首启完成向导（凭据用途标注 + 克隆地址 + 下一步直达） ==============
let firstRunWizardDismissed = false;

async function showFirstRunWizard() {
  if (firstRunWizardDismissed) return;
  const card = $('firstRunDoneCard');
  if (!card) return;
  const c = await window.api.bootstrapCredentials();
  if (c && c.adminUser) {
    $('doneUrl').textContent = c.giteaUrl;
    $('doneUrl').href = c.giteaUrl;
    $('doneUser').textContent = c.adminUser;
    $('donePwd').textContent = c.adminPassword || '(未设置)';
  }
  const info = await window.api.networkInfo();
  if (info?.ok) {
    $('doneClone').textContent = info.lanUrl || c?.giteaUrl || '';
  } else if (c?.giteaUrl) {
    $('doneClone').textContent = c.giteaUrl;
  }
  card.style.display = '';
}

function dismissFirstRunDone() {
  firstRunWizardDismissed = true;
  const card = $('firstRunDoneCard');
  if (card) card.style.display = 'none';
}

async function copyFirstRunDonePwd() {
  const c = await window.api.bootstrapCredentials();
  if (!c?.adminPassword) return toast('无密码可复制', false);
  try { await navigator.clipboard.writeText(c.adminPassword); toast('管理员密码已复制', true); }
  catch { toast('复制失败，请手动选中', false); }
}

async function copyFirstRunDoneClone() {
  await copyTextStr($('doneClone').textContent || '', '克隆地址已复制');
}

async function copyFirstRunDoneSsh() {
  const info = await window.api.networkInfo();
  if (!info?.ok) return copyTextStr($('doneClone').textContent || '', 'SSH 模板（无网络信息，退回 HTTP 地址）');
  const host = info.domain || info.lanIp || '127.0.0.1';
  const sshPort = config?.sshPort || 2222;
  await copyTextStr(`ssh://git@${host}:${sshPort}/<user>/<repo>.git`, 'SSH 模板已复制（把 <user>/<repo> 换成仓库全名）');
}

// ============== 全局搜索（Ctrl/Cmd + K）：仓库 / 用户 / Issue 三合一 ==============
async function openGlobalSearch() {
  const box = $('globalSearch');
  const input = $('globalSearchInput');
  if (!box || !input) return;
  input.value = '';
  const clr = box.querySelector('.search-clear');
  if (clr) clr.style.display = 'none';
  $('globalSearchResults').innerHTML = '<div class="empty" style="padding:14px">输入开始搜索…</div>';
  box.style.display = '';
  input.focus();
}

function closeGlobalSearch() {
  const box = $('globalSearch');
  if (box) box.style.display = 'none';
}

async function doGlobalSearch() {
  const q = ($('globalSearchInput')?.value || '').trim().toLowerCase();
  const host = $('globalSearchResults');
  if (!q) { if (host) host.innerHTML = '<div class="empty" style="padding:14px">输入开始搜索…</div>'; return; }

  // 三路并发：仓库 / 用户 / 开放 Issue（limit 取前 50 就够筛选）
  // 旧版 Gitea 无全局 /api/v1/issues：先探测再选请求，聚合回退
  const [reposR, usersR, issuesR] = await Promise.all([
    window.api.call('GET', '/api/v1/repos/search?q=' + encodeURIComponent(q) + '&limit=20'),
    window.api.call('GET', '/api/v1/admin/users'),
    (await supportsGlobalIssues())
      ? window.api.call('GET', '/api/v1/issues?state=all&limit=50')
      : { ok: true, data: { data: await listAllIssuesByStates(['open']) } }
  ]);

  const repoList = (reposR?.ok ? reposR.data?.data : []) || [];
  const userList = (usersR?.ok ? usersR.data : []) || [];
  const issueList = (issuesR?.ok ? (issuesR.data?.data || []) : []) || [];

  const rows = [];
  repoList.filter(r => (r.full_name || '').toLowerCase().includes(q)).slice(0, 8)
    .forEach(r => rows.push({ kind: 'repo', title: r.full_name, sub: r.description || '',
      go: () => { closeGlobalSearch(); openRepoDetail(r.full_name); } }));
  userList.filter(u => (u.login || '').toLowerCase().includes(q) || (u.email || '').toLowerCase().includes(q))
    .slice(0, 5)
    .forEach(u => rows.push({ kind: 'user', title: u.login, sub: `${u.email || ''}${u.is_admin ? '（管理员）' : ''}`,
      go: () => { closeGlobalSearch(); gotoPage('users'); } }));
  issueList.filter(i => (i.title || '').toLowerCase().includes(q) || (i.repo?.full_name || '').toLowerCase().includes(q))
    .slice(0, 8)
    .forEach(i => rows.push({ kind: 'issue', title: `#${i.number} ${i.title}`, sub: i.repo?.full_name || '',
      go: () => { closeGlobalSearch(); openRepoDetail(i.repo?.full_name); } }));

  if (!rows.length) {
    host.innerHTML = '<div class="empty" style="padding:14px">没有匹配「' + ghEsc(q) + '」</div>';
    return;
  }
  const label = { repo: '仓库', user: '用户', issue: 'Issue' };
  host.innerHTML = rows.map((r, i) =>
    `<div data-i="${i}" style="display:flex;gap:10px;padding:9px 14px;cursor:pointer;border-bottom:1px solid var(--border);font-size:13px">
      <span class="pill" style="min-width:44px;text-align:center">${label[r.kind]}</span>
      <span><b>${ghEsc(r.title)}</b>${r.sub ? `<div style="color:var(--text-mute);font-size:11px">${ghEsc(r.sub)}</div>` : ''}</span>
    </div>`).join('');
  host.querySelectorAll('[data-i]').forEach(el => {
    el.onclick = () => { const r = rows[+el.dataset.i]; if (r?.go) r.go(); };
    el.onmouseenter = () => { el.style.background = 'rgba(127,127,127,.1)'; };
    el.onmouseleave = () => { el.style.background = ''; };
  });
}

// 键位：Ctrl/Cmd + K 开，Esc 关
document.addEventListener('keydown', async (e) => {
  const box = $('globalSearch');
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    openGlobalSearch();
    return;
  }
  if (!box || box.style.display === 'none') return;
  if (e.key === 'Escape') { e.preventDefault(); closeGlobalSearch(); }
  if (e.key === 'Enter') { e.preventDefault(); doGlobalSearch(); }
});
// 搜索框输入 200ms 防抖自动查；顺带同步「清空 X」按钮显隐
document.addEventListener('input', (e) => {
  if (e.target && e.target.id === 'globalSearchInput') {
    const clr = e.target.closest('#globalSearch')?.querySelector('.search-clear');
    if (clr) clr.style.display = e.target.value ? 'flex' : 'none';
    clearTimeout(window.__gsTimer);
    window.__gsTimer = setTimeout(doGlobalSearch, 200);
  }
});
// 全局搜索的「清空 X」：清空后立刻回「输入开始搜索…」并聚焦
{
  const gsInput = $('globalSearchInput');
  const gsClear = $('globalSearch')?.querySelector('.search-clear');
  if (gsClear && gsInput) {
    gsClear.addEventListener('click', () => {
      gsInput.value = '';
      gsClear.style.display = 'none';
      gsInput.focus();
      doGlobalSearch();
    });
  }
}

// ============== 局域网访问卡片 ==============
async function refreshLanCard() {
  const info = await window.api.networkInfo();
  if (!info?.ok) return;

  // 连接地址同步刷新（别让用户拿到 127.0.0.1 的地址去连别的机器）
  const connHttp = $('connHttp');
  if (connHttp) connHttp.textContent = info.lanUrl;
  const connSsh = $('connSsh');
  if (connSsh) connSsh.textContent = `ssh://git@${info.domain}:${config.sshPort || 2222}/<user>/<repo>.git`;

  const hint = $('lanHint');
  const fwRow = $('lanFwRow');
  const btn = $('btnFixFirewall');
  if (!hint || !fwRow) return;

  if (info.firewall?.exists) {
    hint.innerHTML = '<span class="icon i-check"></span> 已放行';
    fwRow.innerHTML = `Windows 防火墙已放行 TCP 端口 <b>${info.giteaPort}</b>，同网段可直接访问。`;
    if (btn) btn.style.display = 'none';
  } else {
    hint.innerHTML = '<span class="pill warn">待放行</span>';
    fwRow.innerHTML = 'Windows 防火墙默认拦截入站，<b>同网段的其他电脑可能连不上</b>。点下方按钮放行（需要管理员权限）。';
    if (btn) btn.style.display = '';
  }
}

async function fixFirewall() {
  const btn = $('btnFixFirewall');
  if (btn) { btn.disabled = true; btn.textContent = '正在放行…'; }
  try {
    const r = await window.api.ensureFirewall();
    if (r?.ok) {
      toast('防火墙已放行 Gitea 端口', true);
    } else {
      toast('放行失败：' + (r?.error || '未知错误'), false);
    }
  } finally {
    if (btn) { btn.disabled = false; btn.innerHTML = '<span class="icon i-shield"></span> 放行防火墙端口'; }
    await refreshLanCard();
  }
}

async function openGitea() {
  const r = await window.api.openGitea();
  if (!r?.ok) toast('打开失败', false);
}

/** 复制任意节点文本（连接地址等） */
async function copyText(elId) {
  const el = $(elId);
  const text = el ? el.textContent.trim() : '';
  if (!text || text === '-') return toast('地址还没就绪，请先启动服务', false);
  return copyTextStr(text, '已复制：' + text);
}

/** 复制仓库克隆地址（仪表盘最近仓库用） */
async function copyRepoClone(url) {
  return copyTextStr(url, '克隆地址已复制：' + url);
}

/**
 * 仓库三地址复制：HTTP（局域网通用）/ SSH / 带凭据 HTTPS（粘贴即用）。
 * 带凭据地址由主进程拼（token 不落地到渲染端），未生成 token 时该项给提示。
 */
async function copyRepoCloneFull(fullName, kind) {
  const r = await window.api.cloneUrls(fullName);
  if (!r?.ok) return toast('获取克隆地址失败：' + (r?.error || ''), false);
  if (kind === 'http') return copyTextStr(r.http, 'HTTP 克隆地址已复制');
  if (kind === 'ssh') return copyTextStr(r.ssh, 'SSH 克隆地址已复制');
  if (!r.credAvailable) {
    toast('尚未生成 Gitea API token，无法拼带凭据地址（可在系统设置启动服务后生成）', false);
    return;
  }
  return copyTextStr(r.cred, '带凭据 HTTP 地址已复制（用户名:token 内嵌）');
}

async function copyTextStr(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg, true);
  } catch {
    toast('复制失败，请手动选中', false);
  }
}

// ============== 服务启停 ==============

// 启停过程中顶部按钮区的实时反馈（启动链路的每一步 / 空闲态摘要）
let svcBusy = false;
function setSvcHint(t) { const el = $('svcHint'); if (el) el.textContent = t || ''; }

/** 按钮加载态：不能用 textContent——会把 SVG 图标 span 一并冲掉；转圈图标表示进行中 */
function btnLoading(btn, text) {
  btn.dataset.orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<span class="icon i-restart spin"></span> ${text}`;
}
function btnReset(btn) {
  if (btn.dataset.orig) btn.innerHTML = btn.dataset.orig;
  btn.disabled = false;
  delete btn.dataset.orig;
}

$('btnStart').onclick = safeCall(async () => {
  const btn = $('btnStart');
  const stop = $('btnStop');
  svcBusy = true;
  btnLoading(btn, '启动中…');
  stop.disabled = true;
  setSvcHint('正在启动服务…');
  try {
    const r = await window.api.start();
    if (r.ok) {
      toast(r.alreadyRunning ? '服务已在运行（PostgreSQL + Gitea 均就绪）'
        : r.firstTime ? '首启初始化完成，服务已全部拉起'
        : '服务启动成功（PostgreSQL + Gitea）', true);
      // 启动成功后所有依赖 Gitea 的展示数据全部刷新
      refreshStatus();
      loadDashboard();
      refreshLanCard();
      loadBootstrapCard();
    } else if (r.needInstall) {
      // 缺 Gitea 二进制：直接把用户带到安装面板，而不是干一句报错
      toast(r.error || '缺少 Gitea 二进制', false);
      gotoPage('giteaCfg');
      // 滚到 Gitea 安装卡
      setTimeout(() => {
        const el = $('giteaInstallCard');
        if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
      }, 200);
    } else {
      toast('启动失败：' + (r.error || '未知错误'), false);
      setSvcHint('启动失败');
      refreshStatus();
    }
    refreshServiceStatus();
  } finally {
    svcBusy = false;
    btnReset(btn);
    stop.disabled = false;
    refreshStatus();   // 统一收场：空闲摘要 + 按钮随运行态显隐
  }
});

$('btnStop').onclick = safeCall(async () => {
  const btn = $('btnStop');
  const start = $('btnStart');
  svcBusy = true;
  btnLoading(btn, '停止中…');
  start.disabled = true;
  setSvcHint('正在停止服务…');
  try {
    // 与「启动服务」对称的全停：Gitea（含遗留孤儿进程）+ PostgreSQL
    const r = await window.api.stop();
    const pgOk = r && r.pg && r.pg.ok !== false;
    toast(pgOk ? '已停止全部服务（Gitea + PostgreSQL）' : 'Gitea 已停止（PostgreSQL 停止失败，可手动关闭）', pgOk);
    await refreshStatus();
    await refreshServiceStatus();
  } finally {
    svcBusy = false;
    btnReset(btn);
    start.disabled = false;
    refreshStatus();   // 统一收场：空闲摘要 + 按钮随运行态显隐
  }
});

/** 顶部状态点：以 Gitea 运行态为准，PG 异常在文字里如实标出；
 *  同时驱动顶部按钮区：按钮随运行态显隐，空闲摘要进过程提示行（启动/停止进行中时不覆盖） */
async function refreshStatus() {
  const s = await window.api.serviceStatus();
  if (!s) return;
  const gOk = !!(s.gitea && s.gitea.running);
  const pOk = !!(s.pg && s.pg.ok);
  $('dot').className = 'dot ' + (gOk ? 'on' : 'off');
  $('statusText').textContent = gOk ? (pOk ? '运行中' : '运行中（PG 异常）') : '已停止';
  const btnStart = $('btnStart');
  const btnStop = $('btnStop');
  if (btnStart && !btnStart.disabled) btnStart.style.display = gOk ? 'none' : '';
  if (btnStop && !btnStop.disabled) btnStop.style.display = gOk ? '' : 'none';
  if (!svcBusy) setSvcHint(gOk ? `运行中 · 端口 ${s.gitea.port}` : '服务未运行');
}

// ============== 配置 ==============
async function loadConfig() {
  config = await window.api.getConfig();
  if (!config) return;
  $('cfgRepoRoot').value = config.repoRoot || '';
  $('cfgLfs').value = config.lfsPath || '';
  $('cfgAttach').value = config.attachmentPath || '';
  $('cfgAvatar').value = config.avatarPath || '';
  $('cfgPgHost').value = config.pgHost || '';
  $('cfgPgPort').value = config.pgPort || 5432;
  $('cfgPgUser').value = config.pgUser || '';
  $('cfgPgPwd').value = config.pgPassword || '';
  $('cfgPgDb').value = config.pgDatabase || '';
  $('cfgHttpPort').value = config.giteaPort || 3000;
  $('cfgSshPort').value = config.sshPort || 2222;
  const ssh = $('cfgStartSsh'); if (ssh) ssh.value = config.startSshServer === false ? 'false' : 'true';
  const as1 = $('cfgAutoStart'); if (as1) as1.value = config.autoStartOnLaunch === false ? 'false' : 'true';
  const as2 = $('cfgAutoBrowser'); if (as2) as2.value = config.autoOpenBrowser === false ? 'false' : 'true';
  $('cfgDomain').value = config.domain || '';
  $('cfgAdminUser').value = config.adminUser || 'gitadmin';
  $('connHttp').textContent = `http://${config.domain || '127.0.0.1'}:${config.giteaPort || 3000}`;
  renderBackupStat();
}

/**
 * 「最近备份」指标卡：来自自动备份配置。
 */
function renderBackupStat() {
  const el = $('statBackup');
  if (!el) return;
  if (!config.autoBackupEnabled) {
    el.textContent = '未开启';
    el.title = '在「备份恢复」页开启自动备份';
    return;
  }
  if (!config.lastAutoBackupAt) {
    el.textContent = '等待首次备份';
    el.title = '自动备份已开启，尚未到计划时间';
    return;
  }
  const d = new Date(config.lastAutoBackupAt);
  const ok = config.lastAutoBackupOk !== false;
  el.textContent = fmtDate(d);
  el.title = `${ok ? '成功' : '失败'} · ${d.toLocaleString()}（计划：${config.autoBackupPreset === 'daily' ? '每天' : config.autoBackupPreset === 'weekly' ? '每周' : config.autoBackupPreset}）`;
  if (!ok) el.innerHTML = '<span class="pill err">失败</span>';
}

function fmtDate(d) {
  if (!d || isNaN(d)) return '-';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ============== 仪表盘 ==============
async function loadDashboard() {
  await Promise.all([loadDashboardStats(), loadRecentRepos()]);
  refreshServiceStatus();
  runHealth();
  checkLanIpChange();
  pollProcChart(); // 曲线图轮询自带节流：非仪表盘页自动停
}

// ============== Gitea 进程资源曲线（内存 / CPU，最近 30 点） ==============
const procSamples = []; // [{cpu, memMB}]
let procChartTimer = null;

/** 每 5 秒采一次；只在仪表盘激活时跑，离开页面自动停 */
function pollProcChart() {
  clearTimeout(procChartTimer);
  const active = document.querySelector('.page.active');
  if (!active || active.id !== 'page-dashboard' || !$('procChart')) return;
  sampleProcOnce().finally(() => {
    procChartTimer = setTimeout(pollProcChart, 5000);
  });
}

async function sampleProcOnce() {
  const r = await window.api.monitorProc();
  if (r?.running) {
    if (r.cpu != null || r.memMB != null) {
      procSamples.push({ cpu: r.cpu ?? 0, memMB: r.memMB ?? 0 });
      if (procSamples.length > 30) procSamples.shift();
      drawProcChart();
      const now = $('procNow');
      if (now) now.textContent =
        `CPU ${r.cpu != null ? r.cpu + '%' : '…'} · 内存 ${r.memMB != null ? r.memMB + ' MB' : '…'}`;
    }
  } else {
    // 未运行：清空曲线并提示
    procSamples.length = 0;
    drawProcChart();
    const now = $('procNow');
    if (now) now.textContent = 'Gitea 未运行';
  }
}

/** 双线 sparkline：内存（蓝，主轴）+ CPU%（橙，归一化各自最大值） */
function drawProcChart() {
  const cv = $('procChart');
  if (!cv) return;
  const ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  // 背景网格
  ctx.strokeStyle = 'rgba(127,127,127,.18)';
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i++) {
    const y = (H / 4) * i;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
  }
  if (!procSamples.length) {
    ctx.fillStyle = 'rgba(127,127,127,.5)';
    ctx.font = '11px sans-serif';
    ctx.fillText('暂无采样（Gitea 运行后每 5 秒记录一次）', 10, H / 2 + 4);
    return;
  }
  const drawLine = (vals, color) => {
    const max = Math.max(...vals, 1);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    vals.forEach((v, i) => {
      const x = procSamples.length > 1 ? (i / (vals.length - 1)) * (W - 8) + 4 : W / 2;
      const y = H - 6 - (v / max) * (H - 14);
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    });
    ctx.stroke();
  };
  drawLine(procSamples.map(s => s.memMB), '#4a7dff');
  drawLine(procSamples.map(s => s.cpu), '#f59e0b');
}

/** 一键体检：仪表盘「服务体检」卡，单项失败不影响整张卡 */
async function runHealth() {
  const list = $('healthList');
  const overall = $('healthOverall');
  if (!list) return;
  list.innerHTML = '<span class="empty">检查中…</span>';
  const r = await window.api.healthCheck();
  if (!r?.ok) {
    list.innerHTML = `<span style="color:var(--danger)">体检失败：${escapeHtml(r?.error || '未知错误')}</span>`;
    if (overall) overall.textContent = '';
    return;
  }
  const icon = { ok: 'i-check', warn: 'i-alert', fail: 'i-close' };
  const color = { ok: 'var(--success)', warn: 'var(--warning)', fail: 'var(--danger)' };
  list.innerHTML = r.checks.map(c =>
    `<div><span class="icon ${icon[c.status] || 'i-close'}" style="color:${color[c.status]};margin-right:6px"></span>` +
    `<b>${escapeHtml(c.label)}</b>　<span style="color:var(--text-mute)">${escapeHtml(c.detail)}</span></div>`
  ).join('');
  if (overall) {
    const t = { ok: '全部正常', warn: '有隐患', fail: '有故障' }[r.overall] || r.overall;
    overall.innerHTML = `<span class="pill ${r.overall === 'ok' ? 'ok' : ''}" style="color:${color[r.overall]}">${t}</span>`;
    overall.style.color = color[r.overall];
  }
}

/** 导出故障报告 zip 到用户文档目录 */
async function exportDiag() {
  const btn = document.querySelector('#healthCard .btn-default');
  if (btn) { btn.disabled = true; btn.textContent = '打包中…'; }
  const r = await window.api.diagReport();
  if (btn) { btn.disabled = false; btn.innerHTML = '<span class="icon i-download"></span> 导出故障报告'; }
  if (r?.ok) toast('故障报告已导出：' + r.path, true);
  else toast('导出失败：' + (r?.error || '未知错误'), false);
}

// ============== 局域网 IP 变化感知 ==============
let lanIpBase = '';
let ipChangeDismissed = false;

/** 每 60s 探一次（仪表盘停留时），当前配置里的 domain 和实际网卡 IP 对不上就提示 */
async function checkLanIpChange() {
  if (ipChangeDismissed) return;
  // preload invoke 统一包装：主进程返回 {ok, ip}，裸字符串不会再被包成 {ok, data}
  const r = await window.api.lanIp();
  const cur = r && r.ok ? String(r.ip) : '';
  if (!cur) return;
  if (!lanIpBase) { lanIpBase = cur; return; }
  const setDomain = String(config?.domain || '').trim();
  const card = $('ipChangeCard');
  if (card && card.style.display === 'block') return;
  if (setDomain && setDomain !== cur && !cur.includes(setDomain)) {
    $('ipChangeMsg').textContent =
      `本机局域网 IP 已变为 ${cur}，但配置里对外地址仍是 ${setDomain}。` +
      '其他电脑之前复制的克隆地址会失效，点「应用新 IP」即时更新所有克隆地址。';
    card.style.display = '';
  }
}

async function applyNewLanIp() {
  const r = await window.api.lanIp();
  const cur = r && r.ok ? String(r.ip) : '';
  if (!cur) return toast('未探测到局域网 IP', false);
  await window.api.setConfig({ domain: cur });
  config.domain = cur;
  ipChangeDismissed = true;
  $('ipChangeCard').style.display = 'none';
  lanIpBase = cur;
  toast('对外地址已更新为 ' + cur, true);
  refreshLanCard();
}

function dismissIpChange() {
  ipChangeDismissed = true;
  $('ipChangeCard').style.display = 'none';
}

/** 「连接与克隆」卡里的服务状态行：Gitea / PG 各自就绪没 */
async function refreshServiceStatus() {
  const row = $('svcStatusRow');
  if (!row) return;
  const r = await window.api.serviceStatus();
  if (!r?.ok) { row.innerHTML = ''; return; }
  const gOk = !!r.gitea?.running;
  const pOk = !!r.pg?.ok;
  row.innerHTML =
    `<span class="icon ${gOk ? 'i-check' : 'i-close'}"></span> Gitea：${gOk ? `运行中（端口 ${r.gitea.port}）` : '未运行'}` +
    `　·　<span class="icon ${pOk ? 'i-check' : 'i-close'}"></span> PostgreSQL：${pOk ? '已连接' : '不可达'}`;
  row.style.color = (gOk && pOk) ? 'var(--text-soft)' : 'var(--warning)';
}

/**
 * 指标卡：仓库数 / 用户数 / 最近推送。
 * 服务未启动时 Gitea API 调用会失败——保持「-」占位，不报错刷屏。
 */
async function loadDashboardStats() {
  const reposR = await window.api.call('GET', '/api/v1/repos/search?limit=50');
  const repos = reposR?.ok ? (reposR.data?.data || []) : [];
  const statRepos = $('statRepos');
  if (statRepos) statRepos.textContent = reposR?.ok ? repos.length : '-';

  const statLastPush = $('statLastPush');
  if (statLastPush) {
    const last = repos
      .filter(x => x.updated_at)
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
    if (last) {
      statLastPush.textContent = `${last.name} · ${fmtDate(new Date(last.updated_at))}`;
      statLastPush.title = `${last.full_name} · ${new Date(last.updated_at).toLocaleString()}`;
    } else {
      statLastPush.textContent = reposR?.ok ? '暂无推送' : '-';
      statLastPush.title = '';
    }
  }

  const usersR = await window.api.call('GET', '/api/v1/admin/users');
  const statUsers = $('statUsers');
  // Gitea 真实 API 返回数组；旧桩返回 {data:[...]}，两种都认
  const userList = Array.isArray(usersR?.data) ? usersR.data : usersR?.data?.data;
  if (statUsers) statUsers.textContent = usersR?.ok && userList ? userList.length : '-';

  renderBackupStat();
}

/** 最近更新的 5 个仓库 + 一键复制克隆地址 */
async function loadRecentRepos() {
  const tbody = $('recentRepoTable');
  if (!tbody) return;
  const r = await window.api.call('GET', '/api/v1/repos/search?limit=50');
  if (!r?.ok) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty">服务未启动，启动后显示仓库</td></tr>';
    return;
  }
  const repos = (r.data?.data || [])
    .slice()
    .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
    .slice(0, 5);
  if (!repos.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty">还没有仓库 — 在下方「快速操作」里创建第一个</td></tr>';
    return;
  }
  tbody.innerHTML = repos.map(x => `
    <tr>
      <td><strong>${escapeHtml(x.full_name)}</strong></td>
      <td>${x.private ? '<span class="pill warn">私有</span>' : '<span class="pill ok">公开</span>'}</td>
      <td>${x.updated_at ? fmtDate(new Date(x.updated_at)) : '—'}</td>
      <td><button class="btn btn-default btn-sm" onclick="copyRepoClone('${ghEsc(x.clone_url || '')}')"><span class="icon i-copy"></span> 复制克隆</button></td>
    </tr>`).join('');
}

async function saveStorage() {
  await window.api.setConfig({
    repoRoot: $('cfgRepoRoot').value,
    lfsPath: $('cfgLfs').value,
    attachmentPath: $('cfgAttach').value,
    avatarPath: $('cfgAvatar').value
  });
  // 服务运行中改的是 Gitea 数据位置——提示重启才生效，并给按钮直达
  const st = await window.api.status();
  if (st && st.running) {
    toast('存储路径已保存。正在重启服务使新路径生效…', true);
    const r = await window.api.giteaRestart();
    if (r && r.ok) { toast('重启完成，新路径已生效', true); await loadStorageInfo(); }
    else toast('重启失败，可稍后手动「停止 / 启动服务」再试', false);
  } else {
    toast('存储路径已保存（下次启动服务时生效）');
  }
}

/** 在资源管理器中打开某个存储路径（只认四个已知键，主进程再校验一次） */
async function openStorageDir(key) {
  const r = await window.api.storageOpenDir(key);
  if (r && !r.ok) toast('打开失败：' + r.error, false);
}

/**
 * 存储体检 + 磁盘容量（存储设置页）。
 * 路径体检（stat 快）同步做；占用统计（walk 慢）异步回填，避免卡界面。
 */
async function loadStorageInfo(force) {
  const tbody = $('storageHealthTable');
  if (tbody) tbody.innerHTML = '<tr><td colspan="4" class="empty">体检中...</td></tr>';
  const pathsR = await window.api.storagePaths();
  const paths = pathsR?.ok ? pathsR.paths : null;
  renderStorageHealthTable(paths);
  renderStorageDrives();

  // 只统计前两项（仓库根 / LFS 大头），逐个异步回填，限量 10 万文件
  const targets = (paths || []).filter(p => p.path && p.status === 'ok');
  for (const p of targets.slice(0, 4)) {
    const size = await window.api.storageDirSize(p.path);
    updateStorageHealthRow(p.key, size);
  }
}

function storageHealthCell(p, force = false) {
  if (!p || !p.path) return '<span class="pill">未配置</span>';
  switch (p.status) {
    case 'ok':       return '<span class="pill ok">就绪</span>';
    case 'missing':  return '<span class="pill err">不存在</span>';
    case 'notdir':   return '<span class="pill err">不是目录</span>';
    case 'network':  return '<span class="pill warn">网络路径</span>';
    default:         return '<span class="pill">-</span>';
  }
}

function renderStorageHealthTable(paths) {
  const tbody = $('storageHealthTable');
  if (!tbody || !paths) return;
  tbody.innerHTML = paths.map(p => `
    <tr id="storageRow_${p.key}">
      <td><b>${p.label}</b><div class="gh-desc">${escapeHtml(p.path || '（未配置）')}</div></td>
      <td>${storageHealthCell(p)}</td>
      <td data-sizecell>—</td>
      <td data-drivcell></td>
    </tr>`).join('');
}

/** 占用统计完成后回填对应行（walk 是慢操作，结果后到） */
function updateStorageHealthRow(key, size) {
  const row = $('storageRow_' + key);
  if (!row) return;
  const sizeCell = row.querySelector('[data-sizecell]');
  if (!size) {
    if (sizeCell) sizeCell.textContent = '—';
    return;
  }
  const text = size.error
    ? `不可统计（${escapeHtml(size.error)}）`
    : `${fmtSize(size.bytes)}${size.truncated ? ' ↑（统计受限，实际可能更多）' : ''} · ${size.files} 个文件`;
  if (sizeCell) sizeCell.innerHTML = text;
}

/** 磁盘容量表：按使用率着色（>90% 红、>75% 黄） */
async function renderStorageDrives() {
  const r = await window.api.storageDrives();
  const tbody = $('storageDriveTable');
  if (!tbody) return;
  const drives = (r?.drives || []);
  if (!drives.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty">未检测到固定磁盘</td></tr>';
    return;
  }
  tbody.innerHTML = drives.map(d => {
    const total = Number(d.Size) || 0;
    const free = Number(d.FreeSpace) || 0;
    const usedPct = total ? Math.round((total - free) / total * 100) : 0;
    const color = usedPct >= 90 ? 'var(--error)' : (usedPct >= 75 ? 'var(--warning)' : 'var(--success)');
    return `<tr>
      <td><b>${escapeHtml(d.DeviceID || d.drive || '')}</b></td>
      <td>${fmtSize(free)}</td>
      <td>${fmtSize(total)}</td>
      <td><div class="progress" style="margin-bottom:4px"><div class="progress-bar" style="width:${usedPct}%;background:${color}"></div></div>
        <div style="font-size:11px;color:var(--text-mute)">${usedPct}% 已用</div></td>
    </tr>`;
  }).join('');

  // 给体检表「所在磁盘」列填可用空间（按盘符匹配）
  for (const p of (r?.paths || [])) {
    const row = $('storageRow_' + p.key);
    if (!row || !p.drive) continue;
    const cell = row.querySelector('[data-drivcell]');
    if (!cell) continue;
    const d = drives.find(x => String(x.DeviceID || x.drive || '').toUpperCase() === p.drive);
    cell.innerHTML = d
      ? `${p.drive}: 可用 <b>${fmtSize(Number(d.FreeSpace) || 0)}</b>`
      : p.drive;
  }
}

/**
 * 仓库根目录 NAS / 网络路径兼容性检测：
 * UNC 路径、映射盘符等场景主进程有一份适配清单，这里把告警呈现出来。
 */
async function checkNas() {
  const el = $('nasWarn');
  if (!el) return;
  const p = $('cfgRepoRoot').value.trim();
  if (!p) { el.innerHTML = ''; return; }
  const r = await window.api.nasCompatibility(p);
  const warns = (r && Array.isArray(r.warnings)) ? r.warnings : [];
  el.innerHTML = warns.length
    ? warns.map(w => `<div class="gh-hint gh-hint-warn" style="margin:0 0 10px 142px">${escapeHtml(w)}</div>`).join('')
    : '';
}

async function saveSettings() {
  const adminPwd = $('cfgAdminPwd').value;
  if (adminPwd) {
    const c = await window.api.validatePassword(adminPwd);
    if (!c.ok) return toast('管理员密码不符合策略：' + c.reason, false);
  }
  const patch = {
    giteaPort: +$('cfgHttpPort').value, sshPort: +$('cfgSshPort').value,
    startSshServer: $('cfgStartSsh').value === 'true',
    domain: $('cfgDomain').value,
    adminUser: $('cfgAdminUser').value
  };
  // 密码框默认不显示已有密码（见 loadConfig），所以留空 = 保持不变，
  // 直接写进去会把管理员密码清成空串（凭据卡变成"未设置"）。
  if (adminPwd) patch.adminPassword = adminPwd;

  // 端口预检：输入框清空时 `+''` 会得到 0，直接提交只会收到主进程的拒绝。
  // 在这里按字段给出能定位的人话提示。
  const PORT_FIELDS = [
    ['giteaPort', 'cfgHttpPort', 'HTTP 端口'],
    ['sshPort', 'cfgSshPort', 'SSH 端口']
  ];
  for (const [key, id, label] of PORT_FIELDS) {
    const n = $(id).value.trim() === '' ? NaN : Number($(id).value);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      return toast(`${label}必须是 1-65535 的整数`, false);
    }
    patch[key] = n;
  }

  const saveRes = await window.api.setConfig(patch);
  if (!saveRes || !saveRes.ok) {
    // 保存失败绝不能顺着往下走「正在重启」流程——那会让用户以为改成功了
    toast('保存失败：' + ((saveRes && saveRes.error) || '未知错误'), false);
    return;
  }
  // 按钮写的是「保存并重启服务」——服务在跑就当场重启，别让用户自己去点
  const st = await window.api.status();
  if (st && st.running) {
    toast('配置已保存，正在重启 Gitea…', true);
    const r = await window.api.giteaRestart();
    if (r && r.ok) toast('重启完成，配置已生效', true);
    else toast('重启失败：' + ((r && r.error) || '未知错误') + '，可到日志页排查', false);
  } else {
    toast('配置已保存，下次启动服务时生效', true);
  }
  await loadConfig();
  await refreshStatus();
}

/** 局域网 IP 自动探测（服务端口与域名卡） */
async function autoDetectDomain() {
  const info = await window.api.networkInfo();
  if (!info?.ok) return toast('探测失败：' + ((info && info.error) || '网络信息不可用'), false);
  $('cfgDomain').value = info.lanIp || info.domain || '';
  toast('已探测到本机局域网 IP：' + $('cfgDomain').value, true);
}

/** 填充局域网 IP 候选下拉（datalist，进设置页时刷新一次） */
async function loadIpOptions() {
  const dl = $('ipList');
  if (!dl) return;
  const info = await window.api.networkInfo();
  const ips = (info && Array.isArray(info.ipv4List)) ? info.ipv4List : [];
  dl.innerHTML = ips.map(ip => `<option value="${ghEsc(ip)}"></option>`).join('');
}

// ============== 仓库 ==============
let repoCache = [];

async function loadRepos() {
  const r = await window.api.call('GET', '/api/v1/repos/search?limit=50');
  repoCache = r?.ok ? (r.data?.data || []) : [];
  renderRepoTable();
  const statRepos = $('statRepos');
  if (statRepos) statRepos.textContent = r?.ok ? repoCache.length : '-';
}

function renderRepoTable() {
  const tbody = $('repoTable');
  if (!tbody) return;
  const q = ($('repoFilter')?.value || '').trim().toLowerCase();
  const list = q ? repoCache.filter(x => (x.full_name || '').toLowerCase().includes(q)) : repoCache;
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty">${q ? '没有匹配的仓库' : '暂无仓库（或服务未启动）'}</td></tr>`;
    return;
  }
  tbody.innerHTML = list.map(x => `
    <tr>
      <td><strong>${escapeHtml(x.full_name)}</strong>${x.archived ? ' <span class="pill" style="color:var(--text-mute)">已归档</span>' : ''}${x.description ? `<div class="gh-desc">${escapeHtml(x.description)}</div>` : ''}</td>
      <td>${x.private ? '<span class="pill warn">私有</span>' : '<span class="pill ok">公开</span>'}</td>
      <td><code>${escapeHtml(x.clone_url)}</code></td>
      <td>${x.updated_at ? fmtDate(new Date(x.updated_at)) : '—'}</td>
      <td><div class="gh-actions">
        <button class="btn btn-default btn-sm" title="看 Issue / PR / 分支 / 提交" onclick="openRepoDetail('${ghEsc(x.full_name)}')">详情</button>
        <button class="btn btn-default btn-sm" title="在 Gitea Web 里打开" onclick="openRepoWeb('${ghEsc(x.full_name)}')"><span class="icon i-external"></span> 打开</button>
        <button class="btn btn-default btn-sm" title="复制 HTTP 克隆地址" onclick="copyRepoCloneFull('${ghEsc(x.full_name)}','http')"><span class="icon i-copy"></span> HTTP</button>
        <button class="btn btn-default btn-sm" title="复制 SSH 克隆地址" onclick="copyRepoCloneFull('${ghEsc(x.full_name)}','ssh')">SSH</button>
        <button class="btn btn-default btn-sm" title="复制带凭据 HTTPS（粘贴即用，含内嵌 token）" onclick="copyRepoCloneFull('${ghEsc(x.full_name)}','cred')"><span class="icon i-lock"></span> 带凭据</button>
        <button class="btn btn-default btn-sm" title="${x.archived ? '取消归档恢复读写' : '归档为只读'}" onclick="editRepo('${ghEsc(x.full_name)}')">编辑</button>
        <button class="btn btn-danger btn-sm" onclick="delRepo('${ghEsc(x.full_name)}')">删除</button>
      </div></td>
    </tr>`).join('');
}

/** 在 Gitea Web 界面里打开仓库（经主进程 shell.openExternal，本机回环、不受 CSP 限制） */
async function openRepoWeb(fullName) {
  const r = await window.api.openRepo(fullName);
  if (!r?.ok) toast('打开失败：' + (r?.error || ''), false);
}

// 仓库编辑
let repoEditTarget = '';

/** 打开编辑面板，预填当前值（全名 = owner/repo） */
function editRepo(fullName) {
  const x = repoCache.find(r => r.full_name === fullName) || {
    full_name: fullName, description: '', private: true
  };
  repoEditTarget = fullName;
  $('repoEditPanel').style.display = '';
  $('repoEditTarget').textContent = fullName;
  $('editRepoName').value = '';
  $('editRepoName').placeholder = `当前：${fullName.split('/')[1]}（留空不改名）`;
  $('editRepoDesc').value = x.description || '';
  $('editRepoPrivate').checked = !!x.private;
  $('editRepoArchived').checked = !!x.archived;
  $('editRepoTransfer').value = '';
}

function closeRepoEdit() {
  $('repoEditPanel').style.display = 'none';
  repoEditTarget = '';
}

/**
 * 转移仓库所有权（编辑面板）：Gitea POST /repos/x/transfer {new_owner}。
 * 高危操作：owner 变了克隆地址全变 —— 两次确认，第二次要求输入仓库名。
 */
async function transferRepo() {
  if (!repoEditTarget) return;
  const target = ($('editRepoTransfer').value || '').trim();
  if (!target) return toast('请填写目标用户 / 组织名', false);
  if (!confirm(`确认把 ${repoEditTarget} 转移给「${target}」？\n转移后克隆地址会变成 ${target}/…，所有同事的远程地址都要更新。`)) return;
  const typed = await askText({
    title: '高危操作确认',
    desc: `请输入完整仓库名（${repoEditTarget}）以继续转移`,
  });
  if (typed !== repoEditTarget) return toast('输入不一致，已取消转移', false);
  const [owner, repo] = repoEditTarget.split('/');
  const r = await window.api.call('POST', `/api/v1/repos/${owner}/${repo}/transfer`, { new_owner: target });
  if (r?.ok) {
    toast(`已转移给 ${target}，请把新的克隆地址发给同事`, true);
    closeRepoEdit();
    await loadRepos();
  } else {
    toast('转移失败：' + ((r && r.data && (r.data.message || r.data)) || (r && r.error) || ''), false);
  }
}

/** 保存仓库修改：PUT 更新（改名 / 描述 / 可见性 / 归档） */
async function saveRepoEdit() {
  if (!repoEditTarget) return;
  const newName = $('editRepoName').value.trim();
  const newDesc = $('editRepoDesc').value.trim();
  const isPrivate = $('editRepoPrivate').checked;
  const archived = $('editRepoArchived').checked;
  const [owner, repo] = repoEditTarget.split('/');
  const body = {};
  if (newName) body.name = newName;
  body.description = newDesc;
  body.private = isPrivate;
  body.archived = archived; // Gitea EditRepoOption.archived：true 归档（只读）/ false 取消归档
  const r = await window.api.call('PATCH', `/api/v1/repos/${owner}/${repo}`, body);
  if (r?.ok) {
    toast(archived ? '仓库已归档（只读）' : '仓库已更新', true);
    closeRepoEdit();
    await loadRepos();
  } else {
    toast('保存失败：' + ((r && r.data && (r.data.message || r.data)) || (r && r.error) || ''), false);
  }
}

async function createRepo() {
  const name = $('newRepoName').value.trim();
  if (!name) return toast('请输入仓库名', false);
  const btn = $('btnCreateRepo');
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '创建中…';
  try {
    const r = await window.api.call('POST', '/api/v1/user/repos', {
      name,
      private: $('newRepoPrivate').checked,
      description: $('newRepoDesc').value.trim(),
      auto_init: $('newRepoInit').checked,
      default_branch: 'main'
    });
    if (r.ok) {
      toast('仓库已创建', true);
      $('newRepoName').value = '';
      $('newRepoDesc').value = '';
      await loadRepos();
    } else {
      toast('失败：' + ((r.data && r.data.message) || r.error || ''), false);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '创建';
  }
}

async function delRepo(full) {
  if (!confirm(`确认删除仓库 ${full}？\n\n仓库内的代码、Issue、PR 将一并永久删除，此操作不可恢复！`)) return;
  const body = { remove_mirror: true, auto_mirror: false };
  const r = await window.api.call('DELETE', `/api/v1/repos/${full}`, body);
  if (r.ok) { toast('已删除', true); await loadRepos(); }
  else toast('删除失败：' + ((r.data && r.data.message) || r.error || ''), false);
}

// ============== 仓库详情下钻（Issue / PR / 分支 / 提交） ==============
let repoDetailFull = '';
let repoDetailTab = 'issues';

/** 打开仓库详情（从列表点「详情」进来） */
async function openRepoDetail(fullName) {
  repoDetailFull = fullName;
  repoDetailTab = 'issues';
  $('repoDetailCard').style.display = '';
  $('repoDetailName').textContent = fullName;
  document.querySelectorAll('#repoDetailTabs .gh-tab')
    .forEach(b => b.classList.toggle('active', b.dataset.tab === 'issues'));
  await loadRepoDetailTab('issues');
  $('repoDetailCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function closeRepoDetail() {
  $('repoDetailCard').style.display = 'none';
  repoDetailFull = '';
}

function setRepoDetailTab(tab) {
  repoDetailTab = tab;
  document.querySelectorAll('#repoDetailTabs .gh-tab')
    .forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  loadRepoDetailTab(tab);
}

/** 发评论：展开某 Issue 行的评论框，拉历史 + 可发新评论 */
async function openIssueComments(full, number) {
  const host = Array.from(document.querySelectorAll('#repoDetailBody tr[data-issue]'))
    .find(tr => tr.dataset.issue === String(number));
  if (!host) return;
  let panel = host.nextElementSibling?.id === 'issueCommentPanel-' + number
    ? host.nextElementSibling : null;
  if (panel) { panel.remove(); return; } // 再点一次收起
  const extra = document.createElement('tr');
  extra.id = 'issueCommentPanel-' + number;
  extra.innerHTML = `<td colspan="5" style="background:var(--bg);border-radius:6px;padding:10px">
    <div id="cc-list" style="font-size:12px;color:var(--text-soft);line-height:1.7;margin-bottom:8px">加载历史评论…</div>
    <textarea id="cc-input" rows="2" placeholder="回复…" style="width:100%;box-sizing:border-box;padding:7px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);font-size:13px;resize:vertical"></textarea>
    <div style="margin-top:6px"><button class="btn btn-primary btn-sm" onclick="postIssueComment('${full}',${number})">发表</button></div>
  </td>`;
  host.after(extra);
  // 拉历史
  const rr = await window.api.call('GET', `/api/v1/repos/${full}/issues/${number}/comments?limit=30`);
  const list = $('cc-list');
  if (list) {
    const items = rr?.ok ? rr.data : [];
    list.innerHTML = items.length
      ? items.map(c => `<div><b>${escapeHtml(c.user?.login || '?')}</b>：${escapeHtml(c.body || '')}</div>`).join('')
      : '暂无评论';
  }
}

/** 发评论到某 Issue */
async function postIssueComment(full, number) {
  const body = $('cc-input')?.value.trim();
  if (!body) return toast('评论内容为空', false);
  const r = await window.api.commentIssue({ fullName: full, issueNumber: number, body });
  if (r?.ok) {
    toast('评论已发表', true);
    const panel = $('issueCommentPanel-' + number);
    if (panel) panel.remove();
    setRepoDetailTab('issues'); // 重拉 issues 表
  } else {
    toast('发评论失败：' + (r?.error || '未知错误'), false);
  }
}

/** 保护分支：POST branch_protections（禁直推，改动必须走 PR）；Gitea 1.22 用 rule_name */
async function protectBranch(full, branch) {
  if (!confirm(`保护分支 ${branch}？保护后禁止直接 push，改动必须通过 PR 合入。`)) return;
  const [owner, repo] = full.split('/');
  const body = {
    rule_name: branch,
    branch_name: branch, // 1.22 已废弃但仍接受，带上兼容旧版本
    enable_push: false
  };
  const r = await window.api.call('POST', `/api/v1/repos/${owner}/${repo}/branch_protections`, body);
  if (r?.ok) { toast(`${branch} 已受保护`, true); setRepoDetailTab('branches'); }
  else toast('保护失败：' + ((r && r.data && (r.data.message || r.data)) || (r && r.error) || ''), false);
}

/** 解除分支保护：DELETE branch_protections/{rule_name} */
async function unprotectBranch(full, branch) {
  if (!confirm(`解除 ${branch} 的保护？解除后所有人都能直接 push。`)) return;
  const [owner, repo] = full.split('/');
  const r = await window.api.call('DELETE', `/api/v1/repos/${owner}/${repo}/branch_protections/${encodeURIComponent(branch)}`);
  if (r?.ok) { toast(`${branch} 已解除保护`, true); setRepoDetailTab('branches'); }
  else toast('解除失败：' + ((r && r.data && (r.data.message || r.data)) || (r && r.error) || ''), false);
}

/** 新建 Issue（仓库详情 issues tab 顶部表单） */
async function createIssueForRepo(full) {
  const title = $('newIssueTitle')?.value.trim();
  const body = $('newIssueBody')?.value.trim();
  const msg = $('newIssueMsg');
  if (!title) { if (msg) { msg.textContent = '标题不能为空'; msg.style.color = 'var(--danger)'; } return; }
  if (msg) { msg.textContent = '提交中…'; msg.style.color = 'var(--text-mute)'; }
  const r = await window.api.createIssue({ fullName: full, title, body });
  if (r?.ok) {
    toast('Issue #' + r.number + ' 已创建', true);
    setRepoDetailTab('issues'); // 刷新列表
  } else {
    if (msg) { msg.textContent = '失败：' + (r?.error || '未知错误'); msg.style.color = 'var(--danger)'; }
    toast('创建失败：' + (r?.error || ''), false);
  }
}

/** 加载详情卡的某个 tab 内容 */
let repoDetailRenderSeq = 0;   // 渲染代际令牌：快速切 tab 时丢弃过期结果（先发的慢响应不能覆盖后发的）

async function loadRepoDetailTab(tab) {
  const seq = ++repoDetailRenderSeq;
  const bodyEl = $('repoDetailBody');
  const full = repoDetailFull;
  if (!full) return;
  const [owner, repo] = full.split('/');
  const api = `/api/v1/repos/${owner}/${repo}/`;
  // body 用代际守卫代理：过期渲染对 innerHTML 的写入直接丢弃（含函数内全部赋值点）。
  // get 必须把原生 DOM 方法绑回真实元素——经代理取出的函数 this 是代理本身，一调用就 Illegal invocation
  const body = new Proxy(bodyEl, {
    set(t, k, v) { if (k === 'innerHTML' && seq !== repoDetailRenderSeq) return true; t[k] = v; return true; },
    get(t, k) {
      const v = Reflect.get(t, k);
      return typeof v === 'function' ? v.bind(t) : v;
    }
  });
  body.innerHTML = '<div class="empty">加载中...</div>';
  let r;
  if (tab === 'issues') {
    r = await window.api.call('GET', api + 'issues?state=all&limit=50');
    if (!r?.ok) { body.innerHTML = '<div class="empty">加载失败</div>'; return; }
    const list = r.data || [];
    const form = `
      <div style="display:grid;grid-template-columns:1fr;gap:8px;margin-bottom:14px;max-width:560px">
        <input id="newIssueTitle" placeholder="新建 Issue 标题" style="width:100%;box-sizing:border-box;padding:7px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);font-size:13px" />
        <textarea id="newIssueBody" rows="3" placeholder="正文（可选，支持 Markdown）" style="width:100%;box-sizing:border-box;padding:7px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);font-size:13px;resize:vertical"></textarea>
        <div style="display:flex;gap:8px">
          <button class="btn btn-primary btn-sm" onclick="createIssueForRepo('${full}')"><span class="icon i-plus"></span> 提交 Issue</button>
          <span id="newIssueMsg" style="font-size:12px;color:var(--text-mute);align-self:center"></span>
        </div>
      </div>`;
    body.innerHTML = list.length ? `<table><thead><tr><th>#</th><th>标题</th><th>状态</th><th>提出人</th><th>操作</th></tr></thead>
      <tbody>${list.map(x => `
        <tr data-issue="${x.number}">
          <td>${x.number}</td>
          <td><strong>${escapeHtml(x.title)}</strong></td>
          <td>${x.pull_request ? '<span class="pill">PR</span>'
            : x.state === 'open' ? '<span class="pill ok">开放</span>' : '<span class="pill">已关闭</span>'}</td>
          <td>${escapeHtml(x.user?.login || '-')}</td>
          <td style="white-space:nowrap">
            <button class="btn btn-default btn-sm" onclick="openIssueComments('${full}',${x.number})">评论</button>
            <button class="btn btn-default btn-sm" onclick="toggleIssue('${full}',${x.number})">${x.state === 'open' ? '关闭' : '重开'}</button>
          </td>
        </tr>`).join('')}</tbody></table>`
      : '<div class="empty">该仓库没有 Issue</div>';
    // 列表上方插入新建表单（Gitea 支持 PR 仓库也走 issues 通道，这里只对新仓库开放避免歧义）
    body.insertAdjacentHTML('afterbegin', form);
  } else if (tab === 'pulls') {
    r = await window.api.call('GET', api + 'pulls?state=all&limit=50');
    if (!r?.ok) { body.innerHTML = '<div class="empty">加载失败</div>'; return; }
    const list = r.data || [];
    body.innerHTML = list.length ? `<table><thead><tr><th>#</th><th>标题</th><th>状态</th><th>提交者</th><th>操作</th></tr></thead>
      <tbody>${list.map(x => `
        <tr>
          <td>${x.number}</td>
          <td><strong>${escapeHtml(x.title)}</strong></td>
          <td>${x.merged ? '<span class="pill ok">已合并</span>'
            : x.state === 'open' ? '<span class="pill ok">开放</span>' : '<span class="pill">已关闭</span>'}</td>
          <td>${escapeHtml(x.user?.login || '-')}</td>
          <td>${x.state === 'open' ? `<button class="btn btn-default btn-sm" onclick="toggleIssue('${full}',${x.number})">关闭</button>` : ''}</td>
        </tr>`).join('')}</tbody></table>`
      : '<div class="empty">该仓库没有 PR</div>';
  } else if (tab === 'branches') {
    // 分支保护规则列表（Gitea 1.22：rule_name 为准；branches 的 protected 字段来自分支本身）
    const protR = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}/branch_protections`);
    const protRules = protR?.ok ? (protR.data || []) : [];
    const metaR = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}`);
    const defaultBranch = (metaR?.data?.default_branch) || 'main';
    r = await window.api.call('GET', api + 'branches?limit=100');
    if (!r?.ok) { body.innerHTML = '<div class="empty">加载失败</div>'; return; }
    const list = r.data || [];
    body.innerHTML = `
      <div class="gh-toolbar" style="margin:0 0 10px;align-items:center;flex-wrap:wrap;gap:8px">
        <input id="repoBranchNew" placeholder="新分支名，例如：feature-x" style="width:220px" />
        <span class="gh-hint" style="margin:0">基于默认分支 <code>${escapeHtml(defaultBranch)}</code> 创建</span>
        <button class="btn btn-primary btn-sm" onclick="repoBranchCreate('${full}')"><span class="icon i-plus"></span> 新建分支</button>
      </div>` + (list.length ? `<table><thead><tr><th>分支</th><th>保护状态</th><th>HEAD 提交</th><th>操作</th></tr></thead>
      <tbody>${list.map(x => `
        <tr>
          <td><code>${escapeHtml(x.name)}</code>${x.name === defaultBranch ? ' <span class="pill ok">默认</span>' : ''}</td>
          <td>${x.protected ? '<span class="pill warn">受保护（禁直推）</span>' : '<span class="pill">未保护</span>'}</td>
          <td>${escapeHtml((x.commit?.message || '').split('\n')[0].slice(0, 60))}</td>
          <td style="white-space:nowrap">
            ${x.protected
              ? `<button class="btn btn-default btn-sm" onclick="unprotectBranch('${full}','${ghEsc(x.name)}')">解除保护</button>`
              : `<button class="btn btn-default btn-sm" title="禁止直接 push，改动必须走 PR" onclick="protectBranch('${full}','${ghEsc(x.name)}')">保护</button>`}
            ${x.name !== defaultBranch
              ? `<button class="btn btn-default btn-sm" title="把仓库默认分支切到该分支" onclick="repoSetDefault('${full}','${ghEsc(x.name)}')">设为默认</button>
                 <button class="btn btn-danger btn-sm" onclick="repoBranchDelete('${full}','${ghEsc(x.name)}')">删除</button>`
              : ''}
          </td>
        </tr>`).join('')}</tbody></table>
      ${protRules.length && !list.some(b => b.protected) ? '<p class="gh-hint" style="margin-top:8px">存在保护规则但列表里没有受保护分支（规则可能是通配的），到 Gitea Web 后台可查看完整规则。</p>' : ''}`
      : '<div class="empty">该仓库还没有分支</div>');
  } else if (tab === 'commits') {
    r = await window.api.call('GET', api + 'commits?limit=30');
    if (!r?.ok) { body.innerHTML = '<div class="empty">加载失败</div>'; return; }
    const list = r.data || [];
    body.innerHTML = list.length ? `<table><thead><tr><th>提交</th><th>作者</th><th>时间</th><th>说明</th></tr></thead>
      <tbody>${list.map(x => `
        <tr>
          <td><code>${escapeHtml(x.sha?.slice(0, 7) || '-')}</code></td>
          <td>${escapeHtml(x.author?.name || x.commit?.author?.name || '-')}</td>
          <td>${x.commit?.author?.date ? fmtDate(new Date(x.commit.author.date)) : '—'}</td>
          <td>${escapeHtml((x.commit?.message || '').split('\n')[0].slice(0, 80))}</td>
        </tr>`).join('')}</tbody></table>`
      : '<div class="empty">该仓库还没有提交</div>';
  } else if (tab === 'mirrors') {
    const meta = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}`);
    const m = meta?.data || {};
    let html = '';
    if (m.mirror) {
      html += `<div class="gh-hint" style="margin:0 0 8px">拉取镜像：每 ${escapeHtml(m.mirror_interval || '?')} 自动同步一次` +
        (m.mirror_updated ? `，最近同步 ${fmtDate(new Date(m.mirror_updated))}` : '') + `。</div>
        <button class="btn btn-primary btn-sm" onclick="repoPullSync('${full}')"><span class="icon i-restart"></span> 立即同步（从远端拉取最新）</button>
        <p class="gh-hint" style="margin:8px 0 0">同步会把远端仓库的新提交拉进内网；推送方向在下方推送镜像里配置。</p>
        <hr class="gh-sep" />`;
    } else {
      html += `<div class="gh-hint" style="margin:0 0 8px">本仓库不是拉取镜像。到「GitHub 镜像」页添加拉取镜像后，这里会出现一键同步。</div><hr class="gh-sep" />`;
    }
    const pr = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}/push_mirrors`);
    const pushList = pr?.ok ? (pr.data || []) : [];
    html += `<h3 style="font-size:14px;margin:4px 0 8px">推送镜像（内网 → 远端）</h3>` +
      (pushList.length
        ? `<button class="btn btn-primary btn-sm" style="margin-bottom:8px" onclick="repoPushMirrorSync('${full}')"><span class="icon i-restart"></span> 全部立即推送</button>
           <table><thead><tr><th>名称</th><th>远端地址</th><th>最近推送</th><th>操作</th></tr></thead><tbody>${pushList.map(x => `
             <tr>
               <td><code>${escapeHtml(x.remote_name || '-')}</code></td>
               <td><code style="font-size:12px">${escapeHtml(String(x.remote_address || '').replace(/\/\/[^@/]+:[^@]+@/, '//***@'))}</code></td>
               <td>${x.last_update && !x.last_update.startsWith('0001') ? fmtDate(new Date(x.last_update)) : '—'}</td>
               <td><button class="btn btn-danger btn-sm" onclick="repoPushMirrorDelete('${full}','${ghEsc(x.remote_name || '')}')">删除</button></td>
             </tr>`).join('')}</tbody></table>`
        : '<div class="empty">没有推送镜像 —— 在「GitHub 镜像」页或下方手动镜像卡里添加</div>');
    body.innerHTML = html;
  } else if (tab === 'hooks') {
    const r = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}/hooks`);
    const list = r?.ok ? (r.data || []) : [];
    const hookRows = list.length ? `<table><thead><tr><th>类型</th><th>目标 URL</th><th>状态</th><th>触发事件</th><th>操作</th></tr></thead>
      <tbody>${list.map(x => `
        <tr>
          <td>${escapeHtml(x.type || '-')}</td>
          <td><code style="font-size:12px;word-break:break-all">${escapeHtml(x.config?.url || '-')}</code></td>
          <td>${x.active ? '<span class="pill ok">启用</span>' : '<span class="pill">停用</span>'}</td>
          <td>${escapeHtml((x.events || []).join(', ') || '-')}</td>
          <td><button class="btn btn-danger btn-sm" onclick="repoHookDelete('${full}',${x.id})">删除</button></td>
        </tr>`).join('')}</tbody></table>`
      : '<div class="empty">还没有 Webhook</div>';
    body.innerHTML = `<h3 style="font-size:14px;margin:4px 0 8px">已有 Webhook</h3>${hookRows}
      <hr class="gh-sep" />
      <h3 style="font-size:14px;margin:4px 0 8px">新增 Webhook</h3>
      <div class="form-row"><label>目标 URL</label><input id="repoHookUrl" placeholder="http://192.168.x.x:9000/hook 或 https://example.com/hook" /></div>
      <div class="form-row"><label>Secret（可选，HMAC 验签）</label><input id="repoHookSecret" type="password" placeholder="对端用来校验签名" autocomplete="off" /></div>
      <div class="gh-checks" style="margin:6px 0 10px">
        <label><input type="checkbox" id="repoHookEvPush" checked /> push</label>
        <label><input type="checkbox" id="repoHookEvPr" /> pull_request</label>
        <label><input type="checkbox" id="repoHookEvRelease" /> release</label>
        <label><input type="checkbox" id="repoHookEvIssues" /> issues</label>
      </div>
      <button class="btn btn-primary btn-sm" onclick="repoHookAdd('${full}')"><span class="icon i-plus"></span> 添加 Webhook</button>
      <p class="gh-hint" style="margin:8px 0 0">推送的是 Gitea 标准事件负载（application/json）；对端可用 Secret 做 HMAC 校验。</p>`;
  }
}

/** 关闭 / 重开单个 Issue 或 PR（PUT state） */
async function toggleIssue(fullName, number) {
  const [owner, repo] = fullName.split('/');
  const cur = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}/issues/${number}`);
  const next = cur?.data?.state === 'open' ? 'closed' : 'open';
  const r = await window.api.call('PATCH', `/api/v1/repos/${owner}/${repo}/issues/${number}`, { state: next });
  if (r?.ok) {
    toast(next === 'closed' ? `#${number} 已关闭` : `#${number} 已重开`, true);
    loadRepoDetailTab(repoDetailTab);
  } else {
    toast('操作失败：' + ((r?.data?.message) || r?.error || ''), false);
  }
}

// ============== 仓库详情：分支 / 镜像 / Webhook 操作 ==============

/** 新建分支（基于当前默认分支） */
async function repoBranchCreate(fullName) {
  const name = ($('repoBranchNew')?.value || '').trim();
  if (!name) return toast('请填写新分支名', false);
  if (!/^[^~^:?*[\s\\]+$/.test(name)) return toast('分支名不能包含空格或 ~ ^ : ? * [ \\', false);
  const [owner, repo] = fullName.split('/');
  const meta = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}`);
  const base = meta?.data?.default_branch || 'main';
  const r = await window.api.call('POST', `/api/v1/repos/${owner}/${repo}/branches`, {
    new_branch_name: name, old_ref_name: base   // Gitea 字段名是 new_branch_name，不是 branch
  });
  if (r?.ok) {
    $('repoBranchNew').value = '';
    toast(`分支 ${name} 已创建（基于 ${base}）`, true);
    setRepoDetailTab('branches');
  } else {
    toast('创建失败：' + ((r?.data?.message) || r?.error || ''), false);
  }
}

/** 删除分支（默认分支 Gitea 会拒绝，这里提前拦） */
async function repoBranchDelete(fullName, branch) {
  if (!confirm(`删除分支 ${branch}？\n未合并的提交将不可通过该分支访问（分支可重建，提交对象短期内仍在）。`)) return;
  const [owner, repo] = fullName.split('/');
  const r = await window.api.call('DELETE', `/api/v1/repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}`);
  if (r?.ok) {
    toast(`分支 ${branch} 已删除`, true);
    setRepoDetailTab('branches');
  } else {
    toast('删除失败：' + ((r?.data?.message) || r?.error || ''), false);
  }
}

/** 切换仓库默认分支（PUT edit repo） */
async function repoSetDefault(fullName, branch) {
  if (!confirm(`把 ${fullName} 的默认分支切到「${branch}」？\n克隆和 Issue 列表默认都会指向新分支（克隆地址本身不变）。`)) return;
  const [owner, repo] = fullName.split('/');
  const r = await window.api.call('PATCH', `/api/v1/repos/${owner}/${repo}`, { default_branch: branch });
  if (r?.ok) {
    toast(`默认分支已切换为 ${branch}`, true);
    setRepoDetailTab('branches');
  } else {
    toast('切换失败：' + ((r?.data?.message) || r?.error || ''), false);
  }
}

/** 拉取镜像：立即从远端同步进内网 */
async function repoPullSync(fullName) {
  const [owner, repo] = fullName.split('/');
  const r = await window.api.call('POST', `/api/v1/repos/${owner}/${repo}/mirror-sync`);
  if (r?.ok) toast('同步任务已下发，稍候在「镜像同步」页看结果', true);
  else toast('同步失败：' + ((r?.data?.message) || r?.error || ''), false);
}

/** 推送镜像：全部立即推送到远端 */
async function repoPushMirrorSync(fullName) {
  const [owner, repo] = fullName.split('/');
  const r = await window.api.call('POST', `/api/v1/repos/${owner}/${repo}/push_mirrors-sync`);
  if (r?.ok) toast('推送任务已下发', true);
  else toast('推送失败：' + ((r?.data?.message) || r?.error || ''), false);
}

/** 删除一条推送镜像 */
async function repoPushMirrorDelete(fullName, remoteName) {
  if (!confirm(`删除推送镜像「${remoteName}」？\n只删除推送配置，内网仓库与远端仓库本身不受影响。`)) return;
  const [owner, repo] = fullName.split('/');
  const r = await window.api.call('DELETE',
    `/api/v1/repos/${owner}/${repo}/push_mirrors/${encodeURIComponent(remoteName)}`);
  if (r?.ok) {
    toast('推送镜像已删除', true);
    setRepoDetailTab('mirrors');
  } else {
    toast('删除失败：' + ((r?.data?.message) || r?.error || ''), false);
  }
}

/** 新增仓库 Webhook（Gitea 标准事件负载，application/json） */
async function repoHookAdd(fullName) {
  const url = ($('repoHookUrl')?.value || '').trim();
  const secret = ($('repoHookSecret')?.value || '').trim();
  if (!/^https?:\/\//.test(url)) return toast('请填写 http(s) 开头的目标 URL', false);
  const events = [];
  if ($('repoHookEvPush')?.checked) events.push('push');
  if ($('repoHookEvPr')?.checked) events.push('pull_request');
  if ($('repoHookEvRelease')?.checked) events.push('release');
  if ($('repoHookEvIssues')?.checked) events.push('issues');
  if (!events.length) return toast('至少勾选一个触发事件', false);
  const [owner, repo] = fullName.split('/');
  const r = await window.api.call('POST', `/api/v1/repos/${owner}/${repo}/hooks`, {
    type: 'gitea',
    config: { url, content_type: 'json', secret: secret || undefined },
    events, active: true
  });
  if (r?.ok) {
    $('repoHookUrl').value = '';
    $('repoHookSecret').value = '';
    toast('Webhook 已添加（GitHub 侧会先收到一个 ping）', true);
    setRepoDetailTab('hooks');
  } else {
    toast('添加失败：' + ((r?.data?.message) || r?.error || ''), false);
  }
}

/** 删除仓库 Webhook */
async function repoHookDelete(fullName, id) {
  if (!confirm(`删除这条 Webhook（#${id}）？对端将不再收到事件。`)) return;
  const [owner, repo] = fullName.split('/');
  const r = await window.api.call('DELETE', `/api/v1/repos/${owner}/${repo}/hooks/${id}`);
  if (r?.ok) {
    toast('Webhook 已删除', true);
    setRepoDetailTab('hooks');
  } else {
    toast('删除失败：' + ((r?.data?.message) || r?.error || ''), false);
  }
}

// ============== Issue / PR 全局面板 ==============
let globalIssues = [];
let globalIssuesWhy = ''; // 空表时给用户的原因（服务未启动 / 没仓库 / 旧版聚合为空）

// Gitea 1.22 没有全局 /api/v1/issues（1.23+ 才有）：先探测一次，
// 不可用就按仓库逐个聚合，两种后端都能出数据
let globalIssuesApi = null;
async function supportsGlobalIssues() {
  if (globalIssuesApi !== null) return globalIssuesApi;
  const r = await window.api.call('GET', '/api/v1/issues?state=open&limit=1');
  globalIssuesApi = !!(r && r.ok);
  return globalIssuesApi;
}

// 空列表原因化：空 ≠ 一律「还没有…」。先分清 服务未启动 / 还没有仓库 / 旧版 Gitea 聚合后为空 / 真没数据
async function emptyListReason(noun, opts = {}) {
  const st = await window.api.status().catch(() => null);
  if (st && st.running === false) return 'Gitea 服务未启动 —— 启动服务后这里会显示数据';
  if (opts.needsRepo) {
    const rr = await window.api.call('GET', '/api/v1/repos/search?limit=1');
    if (!rr?.ok) return 'Gitea 接口不可用 —— 到「仪表盘」确认服务状态后刷新';
    if (!(rr.data?.data || []).length) return '还没有仓库 —— 先到「仓库管理」新建仓库，这里才会有内容';
  }
  if (opts.legacy) return `Gitea 低于 1.23（无全局端点）：已按仓库聚合查询，结果为空说明确实还没有${noun}`;
  return `没有符合条件的${noun}`;
}

// 按仓库聚合 Issue（旧版 Gitea 回退路径）；states = ['open'] / ['closed'] / 两者
async function listAllIssuesByStates(states) {
  const reposR = await window.api.call('GET', '/api/v1/repos/search?limit=50');
  const repos = ((reposR?.ok ? reposR.data?.data : []) || []).slice(0, 30);
  const out = [];
  for (const x of repos) {
    for (const st of states) {
      const r = await window.api.call('GET', `/api/v1/repos/${x.owner?.login}/${x.name}/issues?state=${st}&limit=30`);
      const raw = r?.ok ? (Array.isArray(r.data) ? r.data : (r.data?.data || [])) : [];
      for (const it of raw) out.push({ ...it, repo: { full_name: x.full_name } });
    }
  }
  return out;
}

async function loadGlobalIssues() {
  const state = $('issueState').value; // all / open / closed
  let list = [];
  if (await supportsGlobalIssues()) {
    const r = await window.api.call('GET', `/api/v1/issues?state=${state === 'all' ? 'all' : state}&limit=50`);
    list = r?.ok ? (r.data?.data || []) : [];
  } else {
    // 旧版（1.22）无全局端点：聚合所有仓库（open/closed 分开拉）
    const states = state === 'all' ? ['open', 'closed'] : [state];
    list = await listAllIssuesByStates(states);
    if (state !== 'all') list = list.filter(x => x.state === state);
  }
  globalIssues = list;
  globalIssuesWhy = list.length ? '' : await emptyListReason('Issue', { needsRepo: !globalIssuesApi, legacy: !globalIssuesApi });
  renderGlobalIssues();
}

function renderGlobalIssues() {
  const tbody = $('globalIssueTable');
  if (!tbody) return;
  const q = ($('issueFilter')?.value || '').trim().toLowerCase();
  const list = q ? globalIssues.filter(x =>
    ((x.repo?.full_name || '').toLowerCase().includes(q) || (x.title || '').toLowerCase().includes(q)))
    : globalIssues;
  if (!list.length) { tbody.innerHTML = `<tr><td colspan="5" class="empty">${escapeHtml(globalIssuesWhy || '没有符合条件的 Issue')}</td></tr>`; return; }
  tbody.innerHTML = list.map(x => `
    <tr>
      <td><strong>${escapeHtml(x.repo?.full_name || '-')}</strong></td>
      <td>#${x.number}</td>
      <td>${escapeHtml(x.title)}</td>
      <td>${x.pull_request ? '<span class="pill">PR</span>'
        : x.state === 'open' ? '<span class="pill ok">开放</span>' : '<span class="pill">已关闭</span>'}</td>
      <td><button class="btn btn-default btn-sm" onclick="toggleGlobalIssue('${ghEsc(x.repo?.full_name || '')}',${x.number})">
        ${x.state === 'open' ? '关闭' : '重开'}</button></td>
    </tr>`).join('');
}

async function toggleGlobalIssue(fullName, number) {
  if (!fullName) return;
  const [owner, repo] = fullName.split('/');
  const cur = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}/issues/${number}`);
  const next = cur?.data?.state === 'open' ? 'closed' : 'open';
  const r = await window.api.call('PATCH', `/api/v1/repos/${owner}/${repo}/issues/${number}`, { state: next });
  if (r?.ok) { toast(`${fullName} #${number} 已${next === 'closed' ? '关闭' : '重开'}`, true); loadGlobalIssues(); }
  else toast('操作失败：' + ((r?.data?.message) || r?.error || ''), false);
}

// Gitea 1.22 没有全局 /api/v1/pulls（1.23+ 才有）：同 Issue 一样按仓库聚合回退
let globalPullsApi = null;
async function supportsGlobalPulls() {
  if (globalPullsApi !== null) return globalPullsApi;
  const r = await window.api.call('GET', '/api/v1/pulls?state=open&limit=1');
  globalPullsApi = !!(r && r.ok);
  return globalPullsApi;
}

// 按仓库聚合 PR（旧版 Gitea 回退路径）；state: all/open/closed，merged 是结果内过滤
async function listAllPullsByState(state) {
  const reposR = await window.api.call('GET', '/api/v1/repos/search?limit=50');
  const repos = ((reposR?.ok ? reposR.data?.data : []) || []).slice(0, 30);
  const out = [];
  for (const x of repos) {
    const r = await window.api.call('GET', `/api/v1/repos/${x.owner?.login}/${x.name}/pulls?state=${state}&limit=30`);
    const raw = r?.ok ? (Array.isArray(r.data) ? r.data : (r.data?.data || [])) : [];
    for (const it of raw) out.push({ ...it, repo: { full_name: x.full_name } });
  }
  return out;
}

async function loadGlobalPulls() {
  let state = $('pullState').value; // all / open / closed / merged
  let list = [];
  if (await supportsGlobalPulls()) {
    // 新版：一个请求拉全量，merged 用字段过滤
    const qs = state === 'merged' ? 'state=all&limit=50' : `state=${state === 'all' ? 'all' : state}&limit=50`;
    const r = await window.api.call('GET', `/api/v1/pulls?${qs}`);
    list = r?.ok ? (r.data?.data || []) : [];
    if (state === 'merged') list = list.filter(x => x.merged);
  } else {
    // 旧版（1.22）：按仓库聚合。per-repo 端点 state=all 一次拉齐（含 merged / closed），
    // 无需 open + closed 两趟
    const q = (state === 'all' || state === 'merged') ? 'all' : state;
    list = await listAllPullsByState(q);
    if (state === 'merged') list = list.filter(x => x.merged);
  }
  const tbody = $('globalPullTable');
  if (!list.length) {
    const why = await emptyListReason('PR', { needsRepo: !globalPullsApi, legacy: !globalPullsApi });
    tbody.innerHTML = `<tr><td colspan="5" class="empty">${escapeHtml(why)}</td></tr>`;
    return;
  }
  tbody.innerHTML = list.map(x => `
    <tr>
      <td><strong>${ghEsc(x.repo?.full_name || '-')}</strong></td>
      <td>#${x.number}</td>
      <td>${escapeHtml(x.title)}</td>
      <td>${x.merged ? '<span class="pill ok">已合并</span>'
        : x.state === 'open' ? '<span class="pill ok">开放</span>' : '<span class="pill">已关闭</span>'}</td>
      <td>${!x.merged && x.state === 'open'
        ? `<button class="btn btn-default btn-sm" onclick="closeGlobalPull('${ghEsc(x.repo?.full_name || '')}',${x.number})">关闭</button>` : ''}</td>
    </tr>`).join('');
}

async function closeGlobalPull(fullName, number) {
  if (!fullName) return;
  const [owner, repo] = fullName.split('/');
  const r = await window.api.call('PATCH', `/api/v1/repos/${owner}/${repo}/pulls/${number}`, { state: 'closed' });
  if (r?.ok) { toast(`${fullName} #${number} 已关闭`, true); loadGlobalPulls(); }
  else toast('操作失败：' + ((r?.data?.message) || r?.error || ''), false);
}

// ============== 组织与权限 ==============
let currentOrg = '';

async function loadOrgs() {
  const r = await window.api.call('GET', '/api/v1/orgs');
  const el = $('orgList');
  if (!r?.ok) { el.innerHTML = '<div class="empty">加载失败（服务未启动？）</div>'; return; }
  const list = r.data || [];
  el.innerHTML = list.length ? list.map(o => `
    <div class="gh-toolbar" style="margin:0 0 8px">
      <strong>@${escapeHtml(o.name || o.full_name)}</strong>
      <span class="gh-hint" style="margin:0">${escapeHtml(o.full_name && o.full_name !== o.name ? o.full_name : (o.description || ''))}</span>
      <span style="flex:1"></span>
      <button class="btn btn-default btn-sm" onclick="manageOrgMembers('${ghEsc(o.name || o.full_name)}')">管理成员</button>
      <button class="btn btn-danger btn-sm" onclick="deleteOrgByName('${ghEsc(o.name || o.full_name)}')">删除</button>
    </div>`).join('')
    : '<div class="empty">还没有组织 —— 在下方创建第一个</div>';
}

/** 创建组织（面板内闭环，不需要去 Gitea Web 端） */
async function createOrg() {
  const name = $('newOrgName').value.trim();
  const desc = $('newOrgDesc').value.trim();
  const visibility = $('newOrgVisibility').value;
  if (!name) return toast('请填写组织名', false);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    return toast('组织名只能用字母 / 数字开头，含 . _ -（Gitea 命名规则）', false);
  }
  const r = await window.api.call('POST', '/api/v1/orgs', {
    username: name,
    description: desc || undefined,
    visibility
  });
  if (!r?.ok) {
    const msg = (r && r.data && r.data.message) || (r && r.error) || '未知错误';
    return toast('创建组织失败：' + msg, false);
  }
  $('newOrgName').value = '';
  $('newOrgDesc').value = '';
  toast(`组织 @${name} 已创建`, true);
  await loadOrgs();
}

/** 删除组织（双重确认：会解除组织与其成员/团队的关联，仓库本身保留） */
async function deleteOrgByName(name) {
  if (!confirm(`删除组织 @${name}？\n该组织的团队与成员授权将被解除（组织下的仓库会保留，转为无归属状态）。`)) return;
  if (!confirm(`再次确认：真的删除 @${name} 吗？此操作不可撤销。`)) return;
  const r = await window.api.call('DELETE', `/api/v1/orgs/${encodeURIComponent(name)}`);
  if (!r?.ok) {
    const msg = (r && r.data && r.data.message) || (r && r.error) || '未知错误';
    return toast('删除失败：' + msg, false);
  }
  if (currentOrg === name) {
    currentOrg = '';
    $('orgMemberPanel').style.display = 'none';
  }
  toast(`组织 @${name} 已删除`, true);
  await loadOrgs();
}

async function manageOrgMembers(orgName) {
  currentOrg = orgName;
  $('orgMemberPanel').style.display = '';
  $('orgName').textContent = orgName;
  await loadOrgMembers();
  $('orgMemberPanel').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function loadOrgMembers() {
  if (!currentOrg) return;
  const r = await window.api.call('GET', `/api/v1/orgs/${currentOrg}/members`);
  const tbody = $('orgMemberTable');
  const list = r?.ok ? (r.data || []) : [];
  if (!r?.ok) { tbody.innerHTML = '<tr><td colspan="4" class="empty">加载失败</td></tr>'; return; }
  tbody.innerHTML = list.length ? list.map(m => `
    <tr>
      <td><strong>${escapeHtml(m.login)}</strong></td>
      <td>${escapeHtml(m.email || '-')}</td>
      <td><span class="pill">${escapeHtml(m.role || 'read')}</span></td>
      <td><button class="btn btn-danger btn-sm" onclick="removeOrgMember('${ghEsc(currentOrg)}','${ghEsc(m.login)}')">移出</button></td>
    </tr>`).join('') : '<tr><td colspan="4" class="empty">该组织还没有成员</td></tr>';
}

async function addOrgMember() {
  const name = $('orgMemberName').value.trim();
  if (!name) return toast('请输入用户名', false);
  const r = await window.api.call('POST', `/api/v1/orgs/${currentOrg}/members`, {
    username: name, role: $('orgMemberRole').value
  });
  if (r?.ok) { toast(`已将 ${name} 加入组织 ${currentOrg}`, true); $('orgMemberName').value = ''; await loadOrgMembers(); }
  else toast('授权失败：' + ((r?.data?.message) || r?.error || ''), false);
}

async function removeOrgMember(orgName, username) {
  if (!confirm(`将 ${username} 移出组织 ${orgName}？`)) return;
  const r = await window.api.call('DELETE', `/api/v1/orgs/${orgName}/members/${username}`);
  if (r?.ok) { toast('已移出', true); await loadOrgMembers(); }
  else toast('操作失败：' + ((r?.data?.message) || r?.error || ''), false);
}

function closeOrgMembers() { $('orgMemberPanel').style.display = 'none'; currentOrg = ''; }

/** 协作者区：仓库下拉（复用 repoCache，保证有数据） */
async function loadCollabRepoOptions() {
  await loadRepos();
  const sel = $('collabRepo');
  sel.innerHTML = repoCache.map(x =>
    `<option value="${ghEsc(x.full_name)}">${ghEsc(x.full_name)}（${x.private ? '私有' : '公开'}）</option>`).join('');
  if (repoCache.length) loadCollabs();
}

async function loadCollabs() {
  const full = $('collabRepo').value;
  const tbody = $('collabTable');
  if (!full) { tbody.innerHTML = '<tr><td colspan="3" class="empty">选择仓库后显示当前协作者</td></tr>'; return; }
  const [owner, repo] = full.split('/');
  const r = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}/collaborators`);
  const list = r?.ok ? (r.data || []) : [];
  tbody.innerHTML = list.length ? list.map(m => `
    <tr>
      <td><strong>${escapeHtml(m.login)}</strong></td>
      <td><span class="pill">${escapeHtml(m.permissions?.write ? 'write' : m.permissions?.admin ? 'admin' : 'read')}</span></td>
      <td><button class="btn btn-danger btn-sm" onclick="removeCollabOne('${ghEsc(full)}','${ghEsc(m.login)}')">取消</button></td>
    </tr>`).join('')
    : '<tr><td colspan="3" class="empty">该仓库还没有协作者（仓库 owner 除外）</td></tr>';
}

async function addCollab() {
  const full = $('collabRepo').value;
  const user = $('collabUser').value.trim();
  if (!full || !user) return toast('请选择仓库并输入用户名', false);
  const [owner, repo] = full.split('/');
  const r = await window.api.call('POST', `/api/v1/repos/${owner}/${repo}/collaborators/${user}`, {
    permission: $('collabRole').value
  });
  if (r?.ok) { toast(`已将 ${user} 授权到 ${full}（${$('collabRole').value}）`, true); await loadCollabs(); }
  else toast('授权失败：' + ((r?.data?.message) || r?.error || ''), false);
}

async function removeCollab() {
  await removeCollabOne($('collabRepo').value, $('collabUser').value.trim());
}

async function removeCollabOne(full, username) {
  if (!full || !username) return;
  const [owner, repo] = full.split('/');
  if (!confirm(`取消 ${username} 对 ${full} 的授权？`)) return;
  const r = await window.api.call('DELETE', `/api/v1/repos/${owner}/${repo}/collaborators/${username}`);
  if (r?.ok) { toast('已取消授权', true); await loadCollabs(); }
  else toast('操作失败：' + ((r?.data?.message) || r?.error || ''), false);
}

// ============== 镜像同步状态 ==============
async function loadMirrorSync() {
  const tbody = $('mirrorSyncTable');
  // 列表来源：新版 Gitea 用 admin/repos（全实例仓库）；旧版（1.22 无此端点）
  // 回退到 repos/search（admin token 下返回全实例仓库，能覆盖其他用户的仓库）
  const adminR = await window.api.call('GET', '/api/v1/admin/repos?limit=100');
  let repos = adminR?.ok ? (adminR.data?.data || adminR.data || []) : null;
  if (!repos || !Array.isArray(repos)) {
    const sr = await window.api.call('GET', '/api/v1/repos/search?limit=100');
    repos = sr?.ok ? (sr.data?.data || []) : [];
  }
  if (!Array.isArray(repos)) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty">加载失败（需服务已启动）</td></tr>';
    return;
  }
  // 只留启用了拉取/推送镜像的仓库（mirror 非空 = 拉取镜像；auto_mirror = 自动推送到远程镜像）
  const mirrored = repos.filter(x => x.mirror || x.auto_mirror);
  const rows = [];
  for (const x of mirrored.slice(0, 30)) {
    const pm = await window.api.call('GET', `/api/v1/repos/${x.owner?.login}/${x.name}/push_mirrors`);
    for (const m of (pm?.ok ? pm.data : [])) {
      rows.push({ full: `${x.owner?.login}/${x.name}`, kind: '推送 → GitHub', remote: m.remote_address, at: m.last_update_date, err: m.last_error, ok: !m.last_error });
    }
  }
  if (!rows.length) {
    const why = repos.length
      ? '还没有启用镜像同步的仓库 —— 在「GitHub 镜像」页配置后这里会显示每个镜像最近的成功 / 失败'
      : '还没有仓库 —— 先到「仓库管理」新建仓库，再到「GitHub 镜像」页配置同步';
    tbody.innerHTML = `<tr><td colspan="5" class="empty">${why}</td></tr>`;
    return;
  }
  tbody.innerHTML = rows.map(m => `
    <tr>
      <td><strong>${ghEsc(m.full)}</strong></td>
      <td>${ghEsc(m.kind)}</td>
      <td><code>${ghEsc(m.remote?.replace(/x-access-token:[^@]+@/, 'x-access-token:***@'))}</code></td>
      <td>${m.at ? new Date(m.at).toLocaleString() : '从未同步'}</td>
      <td>${m.ok ? '<span class="pill ok">成功</span>'
        : `<span class="pill err" title="${ghEsc(m.err || '')}">失败</span>`}</td>
    </tr>`).join('');
}

// ============== 用户 ==============
/** 每行的补充统计（仓库数 / 最近活动），随 loadUsers 拉一次 */
let userStats = {};

async function loadUsers() {
  const r = await window.api.call('GET', '/api/v1/admin/users');
  const tbody = $('userTable');
  if (!r || !r.ok || !r.data?.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty">暂无用户（或服务未启动）</td></tr>';
    userStats = {};
    return;
  }
  // 统计拉取与渲染并行：先画主表（仓库数/最近活动稍后补），避免大团队时卡屏
  userStats = {};
  tbody.innerHTML = r.data.map(x => renderUserRow(x)).join('');
  $('statUsers').textContent = r.data.length;
  for (const x of r.data.slice(0, 50)) { // 大团队时前 50 个拉统计，超出显示 "—"
    try {
      const [repos, acts] = await Promise.all([
        window.api.call('GET', `/api/v1/users/${x.login}/repos?limit=100`),
        window.api.call('GET', `/api/v1/users/${x.login}/actions?limit=5`)
      ]);
      const repoCount = repos.ok ? (repos.data?.length ?? 0) : null;
      const latest = acts.ok && acts.data?.length ? acts.data[0].created_at : null;
      userStats[x.login] = { repoCount, latest };
      fillUserStatCells(x.login);
    } catch { /* 服务中途停：保留占位符 */ }
  }
}

/** 一行：用户名(可点开下钻) / 邮箱 / 角色 / 仓库数 / 最近活动；操作按钮挂在角色列下 */
function renderUserRow(x) {
  const role = x.login_disabled
    ? '<span class="pill" style="color:var(--danger)">已锁定</span>'
    : (x.is_admin ? '<span class="pill ok">管理员</span>' : '<span class="pill">成员</span>');
  const ops = [
    '<button class="btn btn-default btn-sm" data-act="pwd">改密</button>',
    `<button class="btn btn-default btn-sm" data-act="role">${x.is_admin ? '设为成员' : '设为管理员'}</button>`,
    `<button class="btn btn-default btn-sm" data-act="lock">${x.login_disabled ? '解锁' : '锁定'}</button>`,
    '<button class="btn btn-default btn-sm" data-act="token" title="生成可用于推送的访问 token">生成 token</button>',
    '<button class="btn btn-danger btn-sm" data-act="del">删除</button>'
  ].join('');
  return `
    <tr>
      <td><a href="javascript:void(0)" onclick="showUserDetail('${ghEsc(x.login)}')" style="color:var(--primary)"><b>${escapeHtml(x.login)}</b></a></td>
      <td>${escapeHtml(x.email)}</td>
      <td>${role}
        <div class="gh-user-actions" data-u="${ghEsc(x.login)}" data-admin="${x.is_admin ? 1 : 0}" data-lock="${x.login_disabled ? 1 : 0}" style="display:flex;gap:4px;margin-top:4px;flex-wrap:wrap">
          ${ops}
        </div>
      </td>
      <td data-stat="repos">…</td>
      <td data-stat="latest">…</td>
    </tr>`;
}

/** 统计拉完回填「仓库数 / 最近活动」两列 */
function fillUserStatCells(login) {
  const st = userStats[login];
  if (!st) return;
  const row = $('userTable').querySelector(`.gh-user-actions[data-u="${login}"]`)?.closest('tr');
  if (!row) return;
  const cells = row.querySelectorAll('[data-stat]');
  const repos = cells[0], latest = cells[1];
  if (repos) repos.textContent = st.repoCount == null ? '—' : st.repoCount;
  if (latest) latest.textContent = st.latest ? fmtDate(new Date(st.latest)) : '无活动记录';
}

/** 事件委托：用户行上的 改密 / 角色 / 锁定 按钮 */
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('.gh-user-actions button[data-act]');
  if (!btn || !$('userTable')?.contains(btn)) return;
  const wrap = btn.parentElement;
  const login = wrap.dataset.u;
  const isAdmin = wrap.dataset.admin === '1';
  if (btn.dataset.act === 'pwd') return userChangePwd(login);
  if (btn.dataset.act === 'role') return userToggleRole(login, isAdmin, btn);
  if (btn.dataset.act === 'lock') return userToggleLock(login, btn);
  if (btn.dataset.act === 'del') return delUser(login);
  if (btn.dataset.act === 'token') return userGenerateToken(login);
});

/** 改密：新密码在输入框里给，走 CLI（OpenAPI 改不了别人的密码） */
async function userChangePwd(login) {
  const input = await askText({
    title: `为用户 ${login} 设置新密码`,
    desc: '至少 8 位，需同时包含字母和数字。',
    placeholder: '新密码',
  });
  if (!input) return;
  const pw = await window.api.validatePassword(input);
  if (!pw.ok) return toast('密码不符合策略：' + pw.reason, false);
  const r = await window.api.userChangePassword({ username: login, password: input });
  if (r?.ok) toast('密码已更新，该用户下次登录生效', true);
  else toast('改密失败：' + ((r && r.error) || '未知错误'), false);
}

/** 角色：管理员 ↔ 成员（PUT admin/users，即时生效） */
async function userToggleRole(login, isAdmin, btn) {
  const r = await window.api.call('PATCH', `/api/v1/admin/users/${login}`, { is_admin: !isAdmin });
  if (r?.ok) {
    toast(isAdmin ? `${login} 已降级为成员` : `${login} 已升为管理员`, true);
    await loadUsers();
  } else toast('操作失败：' + ((r && r.error) || '未知错误'), false);
}

/** 锁定：禁/启登录（login_disabled），不影响已有会话直到下次登录 */
async function userToggleLock(login, btn) {
  const wrap = btn.closest('.gh-user-actions');
  const locked = wrap.dataset.lock === '1';
  const res = await window.api.call('PATCH', `/api/v1/admin/users/${login}`, { login_disabled: !locked });
  if (res?.ok) toast(locked ? `${login} 已解锁` : `${login} 已锁定（下次登录被拒）`, true);
  else toast('操作失败：' + ((res && res.error) || '未知错误'), false);
  await loadUsers();
}

/** 下钻：该用户名下的仓库（含最近提交时间与可见性） */
async function showUserDetail(login) {
  const card = $('userDetailCard');
  $('userDetailName').textContent = login;
  card.style.display = '';
  $('userDetailTable').innerHTML = '<tr><td colspan="3" class="empty">加载中...</td></tr>';
  const reposR = await window.api.call('GET', `/api/v1/users/${login}/repos?limit=100`);
  const tbody = $('userDetailTable');
  if (!reposR?.ok || !reposR.data?.length) {
    tbody.innerHTML = '<tr><td colspan="3" class="empty">该用户名下没有仓库</td></tr>';
    return;
  }
  tbody.innerHTML = reposR.data.map(rp => {
    const vis = rp.license ? '公开' : '私有';
    const last = rp.updated_at ? fmtDate(new Date(rp.updated_at)) : '—';
    return `<tr>
      <td><b>${escapeHtml(rp.name)}</b></td>
      <td>${vis}</td>
      <td>${last}（最近更新）</td>
    </tr>`;
  }).join('');
  card.scrollIntoView({ block: 'nearest' });
}

function hideUserDetail() {
  const card = $('userDetailCard');
  if (card) card.style.display = 'none';
}

async function createUser() {
  const username = $('newUser').value.trim();
  const pwd = $('newPwd').value;
  const email = $('newEmail').value.trim();
  if (!username) return toast('请输入用户名', false);
  if (!email) return toast('请输入邮箱', false);
  const pw = await window.api.validatePassword(pwd);
  if (!pw.ok) return toast('密码不符合策略：' + pw.reason, false);
  const btn = $('btnCreateUser');
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '创建中…';
  try {
    const r = await window.api.call('POST', '/api/v1/admin/users', {
      username, password: pwd, email, send_notify: false
    });
    if (r.ok) {
      toast('用户已创建', true);
      $('newUser').value = $('newPwd').value = $('newEmail').value = '';
      await loadUsers();
    } else {
      toast('失败：' + (r.error || ''), false);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '创建';
  }
}

/** 为该用户生成 personal access token（明文一次性展示 + 复制） */
async function userGenerateToken(login) {
  const r = await window.api.createToken({ username: login, name: 'win-git-server' });
  if (!r?.ok) {
    toast('生成 token 失败：' + (r?.error || '未知错误'), false);
    return;
  }
  const tok = r.token || '';
  try { await navigator.clipboard.writeText(tok); } catch {}
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:99';
  const tip = 'git push 时密码位填这个 token（用户名保持 ' + ghEsc(login) + '，不要带尖括号）。';
  box.innerHTML = `
    <div style="background:var(--bg,#1b1f24);border:1px solid var(--border);border-radius:10px;padding:20px;max-width:460px">
      <div style="font-weight:600;margin-bottom:8px">已为用户 ${ghEsc(login)} 生成访问 token</div>
      <div style="font-size:12px;color:var(--text-soft);margin-bottom:10px;line-height:1.6">${tip}<br/>token 只显示这一次，已自动复制到剪贴板，请妥善保存。</div>
      <code id="tokBox" style="display:block;user-select:all;background:rgba(127,127,127,.12);padding:8px;border-radius:6px;word-break:break-all;font-size:12px">${escapeHtml(tok)}</code>
      <div style="display:flex;gap:8px;margin-top:14px">
        <button class="btn btn-primary btn-sm" id="tokCopy">复制 token</button>
        <button class="btn btn-default btn-sm" id="tokClose">关闭</button>
      </div>
    </div>`;
  document.body.appendChild(box);
  const close = () => box.remove();
  box.querySelector('#tokCopy').onclick = async () => {
    try { await navigator.clipboard.writeText(tok); toast('token 已复制', true); }
    catch { toast('复制失败，请手动选中', false); }
  };
  box.querySelector('#tokClose').onclick = close;
  box.onclick = (e) => { if (e.target === box) close(); };
}

async function delUser(name) {
  if (!confirm(`确认删除用户 ${name}？`)) return;
  const r = await window.api.call('DELETE', `/api/v1/admin/users/${name}`);
  if (r.ok) { toast('已删除', true); await loadUsers(); }
  else toast('删除失败：' + (r.error || ''), false);
}

// ============== GitHub 账号 & 仓库管理 ==============
let ghRepos = [];
let ghPage = 1;
let ghHasMore = false;

// onclick 属性里的字符串参数转义
// （ghEsc 已并入顶部 escapeHtml）

// ---- 三态接入（PAT / OAuth App / GitHub App）+ Webhook ----

function ghCopyText(t) {
  const s = String(t || '').trim();
  if (!s) return;
  navigator.clipboard.writeText(s).then(() => toast('已复制：' + s, true)).catch(() => toast('复制失败，请手动选择复制', false));
}

/** 登录方式页签切换（PAT / OAuth App / GitHub App 三选一展示，登录态条共用） */
function ghAuthTab(mode) {
  const map = { pat: 'ghViewPat', oauth: 'ghViewOauth', app: 'ghViewApp' };
  for (const [m, id] of Object.entries(map)) {
    const el = document.getElementById(id);
    if (el) el.style.display = m === mode ? '' : 'none';
  }
  for (const [m, id] of Object.entries({ pat: 'ghTabPat', oauth: 'ghTabOauth', app: 'ghTabApp' })) {
    const b = document.getElementById(id);
    if (b) b.classList.toggle('btn-primary', m === mode);
  }
}

async function ghLoadAccessPanel() {
  // OAuth / GitHub App 表单预填 + Webhook 卡状态
  const cfg = await window.api.getConfig();
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
  set('ghDeviceClientId', cfg.githubOauthClientId);   // 设备码流的 Client ID（填一次常驻）
  set('ghOauthClientId', cfg.githubOauthClientId);
  set('ghOauthClientSecret', cfg.githubOauthClientSecret);
  set('ghAppId', cfg.githubAppId);
  set('ghAppPrivateKey', cfg.githubAppPrivateKey);
  const useApp = document.getElementById('ghUseAppMode');
  if (useApp) useApp.checked = cfg.githubAuthMode === 'app';
  await ghWebhookRefresh();
}

/** Webhook 卡：状态 + 接收地址 + 事件流 */
async function ghWebhookRefresh() {
  const r = await window.api.githubWebhookStatus();
  if (!r || !r.ok) return;
  const pill = document.getElementById('ghWebhookPill');
  if (pill) pill.innerHTML = r.running
    ? '<span class="pill ok">接收中</span>'
    : (r.enabled ? '<span class="pill warn">未运行</span>' : '<span class="pill">已停用</span>');
  const url = document.getElementById('ghWebhookUrl');
  if (url) url.textContent = r.url || '';
  const en = document.getElementById('ghWebhookEnabled');
  const as = document.getElementById('ghWebhookAutoSync');
  const port = document.getElementById('ghWebhookPort');
  if (en) en.checked = !!r.enabled;
  if (as) as.checked = r.autoSync !== false;
  if (port && document.activeElement !== port) port.value = r.port || '';
  ghRenderWebhookEvents(r.events || []);
}

function ghRenderWebhookEvents(list) {
  const el = document.getElementById('ghWebhookEvents');
  if (!el) return;
  if (!list.length) { el.innerHTML = '<p class="gh-hint">尚未收到事件。</p>'; return; }
  el.innerHTML = list.map(e => {
    const cls = e.ok === false ? 'var(--danger)' : (e.synced ? 'var(--success)' : 'var(--text-mute)');
    const mark = e.ok === false
      ? '<span class="icon i-close"></span>'
      : (e.synced ? '<span class="icon i-restart"></span> 已同步' : '');
    return `<div style="display:flex;gap:8px;padding:3px 0;border-bottom:1px solid var(--border)">` +
      `<span style="color:var(--text-mute);white-space:nowrap">${escapeHtml(String(e.at || '').slice(5, 16).replace('T', ' '))}</span>` +
      `<span class="pill">${escapeHtml(e.event || '')}</span>` +
      `<span style="flex:1">${escapeHtml(e.repo || '')} ${escapeHtml(e.summary || '')}</span>` +
      `<span style="color:${cls};white-space:nowrap">${mark}${e.note ? ' ' + escapeHtml(e.note) : ''}</span></div>`;
  }).join('');
}

async function ghOauthStart() {
  const btn = document.getElementById('ghOauthStartBtn');
  const clientId = $('ghOauthClientId').value.trim();
  const clientSecret = $('ghOauthClientSecret').value.trim();
  if (!clientId || !clientSecret) return toast('请先填写 Client ID 和 Client Secret', false);
  if (btn) btn.disabled = true;
  // 先落凭据（加密由 secret-store 负责），再发起授权
  const saveRes = await window.api.setConfig({ githubOauthClientId: clientId, githubOauthClientSecret: clientSecret });
  if (!saveRes || !saveRes.ok) {
    if (btn) btn.disabled = false;
    return toast('保存 OAuth 凭据失败：' + ((saveRes && saveRes.error) || '未知错误'), false);
  }
  const r = await window.api.githubOauthStart();
  if (btn) btn.disabled = false;
  const st = document.getElementById('ghOauthStatus');
  if (r && r.ok) {
    document.getElementById('ghOauthCancelBtn').style.display = '';
    if (st) st.textContent = '已打开浏览器等待授权…完成或超时后会自动回到这里';
  } else {
    if (st) st.textContent = '';
    toast('OAuth 发起失败：' + ((r && r.error) || '未知错误'), false);
  }
}

async function ghOauthCancel() {
  await window.api.githubOauthCancel();
  document.getElementById('ghOauthCancelBtn').style.display = 'none';
  const st = document.getElementById('ghOauthStatus');
  if (st) st.textContent = '已取消。';
}

// ---- 设备码流（第三方登录式：点按钮 → 浏览器输码 → 完成） ----

async function ghDeviceStart() {
  const btn = document.getElementById('ghDeviceStartBtn');
  const cid = $('ghDeviceClientId').value.trim();
  if (cid) {
    const s = await window.api.setConfig({ githubOauthClientId: cid });
    if (!s || !s.ok) return toast('保存 Client ID 失败：' + ((s && s.error) || '未知错误'), false);
  }
  if (btn) btn.disabled = true;
  const r = await window.api.githubDeviceStart();
  if (btn) btn.disabled = false;
  const st = document.getElementById('ghDeviceStatus');
  if (r && r.ok) {
    document.getElementById('ghDeviceCodeBox').style.display = '';
    $('ghDeviceUserCode').textContent = r.userCode || '';
    $('ghDeviceUri').textContent = r.verificationUri || 'https://github.com/login/device';
    document.getElementById('ghDeviceCancelBtn').style.display = '';
    if (st) st.textContent = '已打开 GitHub 授权页，输入设备码即可；授权完成后这里自动变绿。';
  } else if (r && r.needClientId) {
    // 首次使用：展开注册引导（预填注册页 + 三步提示），填完 Client ID 再点一次就通了
    document.getElementById('ghDeviceClientRow').style.display = '';
    if (st) st.textContent = '首次使用需要一次性的 Client ID（只需上面三步，之后永久免填）。完成后回到这里再点「使用 GitHub 登录」。';
    document.getElementById('ghDeviceClientId').focus();
  } else {
    if (st) st.textContent = '';
    toast('设备码授权发起失败：' + ((r && r.error) || '未知错误'), false);
  }
}

/** 打开预填好的 OAuth App 注册页（name/url 走 query 预填；Device Flow 无需回调地址） */
function ghOpenOauthRegister() {
  const url = 'https://github.com/settings/developers/new-oauth-app' +
    '?name=' + encodeURIComponent('WinGitServer') +
    '&url=' + encodeURIComponent('https://github.com/Hermitweb/win-git-server');
  window.api.githubOpen(url).then(r => {
    if (!r || !r.ok) toast('打开注册页失败：' + ((r && r.error) || '未知错误'), false);
  });
}

async function ghDeviceCancel() {
  await window.api.githubDeviceCancel();
  document.getElementById('ghDeviceCancelBtn').style.display = 'none';
  document.getElementById('ghDeviceCodeBox').style.display = 'none';
  const st = document.getElementById('ghDeviceStatus');
  if (st) st.textContent = '已取消。';
}

// ---- GitHub App Manifest 一键创建 ----

async function ghManifestStart() {
  const btn = document.getElementById('ghManifestStartBtn');
  if (btn) btn.disabled = true;
  const r = await window.api.githubAppManifestStart();
  if (btn) btn.disabled = false;
  const st = document.getElementById('ghManifestStatus');
  if (r && r.ok) {
    document.getElementById('ghManifestCancelBtn').style.display = '';
    if (st) st.textContent = '已打开浏览器：表单已预填，在 GitHub 页面点一下「Create GitHub App」，其余（凭据回传/私钥保存/安装检测）全自动。';
  } else {
    if (st) st.textContent = '';
    toast('一键创建发起失败：' + ((r && r.error) || '未知错误'), false);
  }
}

async function ghManifestCancel() {
  await window.api.githubAppManifestCancel();
  document.getElementById('ghManifestCancelBtn').style.display = 'none';
  const st = document.getElementById('ghManifestStatus');
  if (st) st.textContent = '已取消。';
}

async function ghAppVerify() {
  const st = document.getElementById('ghAppStatus');
  const appId = $('ghAppId').value.trim();
  const privateKey = $('ghAppPrivateKey').value;
  if (!appId || !privateKey.trim()) return toast('请先填写 App ID 和私钥（.pem 全文）', false);
  st.textContent = '正在用私钥签 JWT 并向 GitHub 查询安装…';
  const r = await window.api.githubAppListInstallations({ appId, privateKey });
  if (!r || !r.ok) {
    st.textContent = '';
    return toast('验证失败：' + ((r && r.error) || '未知错误'), false);
  }
  const sel = document.getElementById('ghAppInstallation');
  sel.innerHTML = r.installations.map(x =>
    `<option value="${escapeHtml(x.id)}">${escapeHtml(x.account)}（${escapeHtml(x.target)}，权限 ${escapeHtml(x.permissions.join('/'))}）</option>`
  ).join('');
  document.getElementById('ghAppInstWrap').style.display = '';
  st.textContent = `验证通过：找到 ${r.installations.length} 个安装。选好位置后点「保存并启用」。`;
}

async function ghAppSave() {
  const appId = $('ghAppId').value.trim();
  const privateKey = $('ghAppPrivateKey').value;
  const installationId = $('ghAppInstallation').value;
  const st = document.getElementById('ghAppStatus');
  const r = await window.api.githubAppSave({ appId, privateKey, installationId });
  if (r && r.ok) {
    if (st) st.textContent = '已保存。在下方勾选「镜像/仓库操作改用 GitHub App 令牌」即可切换到细粒度凭据。';
    toast('GitHub App 凭据已保存并实测可用', true);
  } else {
    toast('保存失败：' + ((r && r.error) || '未知错误'), false);
  }
}

async function ghSetAppMode(on) {
  const r = await window.api.setConfig({ githubAuthMode: on ? 'app' : 'pat' });
  if (!r || !r.ok) return toast('切换失败：' + ((r && r.error) || '未知错误'), false);
  toast(on ? '已切换到 GitHub App 令牌（细粒度权限）' : '已切回 PAT / OAuth 凭据', true);
  await loadGithub();
}

async function ghWebhookSave() {
  const port = $('ghWebhookPort').value.trim();
  const secret = $('ghWebhookSecret').value.trim();
  if (port && !/^\d+$/.test(port)) return toast('端口必须是数字', false);
  const patch = {
    githubWebhookEnabled: $('ghWebhookEnabled').checked,
    githubWebhookAutoSync: $('ghWebhookAutoSync').checked
  };
  if (port) patch.githubWebhookPort = Number(port);
  if (secret) patch.githubWebhookSecret = secret;
  const r = await window.api.githubWebhookSave(patch);
  if (!r || !r.ok) return toast('保存失败：' + ((r && r.error) || '未知错误'), false);
  $('ghWebhookSecret').value = '';
  toast(r.running ? `Webhook 接收器已启动（端口 ${r.port}）` : '已保存，接收器当前未运行', true);
  await ghWebhookRefresh();
}

// GitHub 事件（OAuth/设备码/Manifest 授权进度 / Webhook 收包）→ 实时刷 UI
window.api.onGithubEvent?.(({ event, payload }) => {
  // --- 回调式 OAuth（高级路径） ---
  if (event === 'waiting') {
    const st = document.getElementById('ghOauthStatus');
    if (st) st.textContent = '已打开浏览器等待授权…';
  } else if (event === 'success') {
    ghOauthFlowDone('');
    toast(`GitHub 授权登录成功：@${(payload.user && payload.user.login) || ''}`, true);
    loadGithub();
  } else if (event === 'device:waiting') {
    document.getElementById('ghDeviceCodeBox').style.display = '';
    $('ghDeviceUserCode').textContent = payload.userCode || '';
    $('ghDeviceUri').textContent = payload.verificationUri || 'https://github.com/login/device';
    document.getElementById('ghDeviceCancelBtn').style.display = '';
    const st = document.getElementById('ghDeviceStatus');
    if (st) st.textContent = '等待你在浏览器里输码授权…完成后自动回到这里。';
  } else if (event === 'device:success') {
    ghDeviceFlowDone('');
    toast(`GitHub 授权登录成功：@${(payload.user && payload.user.login) || ''}`, true);
    loadGithub();
  } else if (event === 'device:timeout' || event === 'device:error' || event === 'device:cancelled') {
    ghDeviceFlowDone(event === 'device:cancelled' ? '已取消。' : '');
    if (event !== 'device:cancelled') toast(payload.msg || '设备码授权未完成', false);
  } else if (event === 'manifest:waiting') {
    document.getElementById('ghManifestCancelBtn').style.display = '';
  } else if (event === 'manifest:created') {
    const st = document.getElementById('ghManifestStatus');
    if (st) st.textContent = `GitHub App「${payload.slug || ''}」已创建，凭据（含私钥）已自动加密保存。`;
  } else if (event === 'manifest:needInstall') {
    const st = document.getElementById('ghManifestStatus');
    if (st) st.innerHTML = `还差最后一步：安装到你的账号 —— <a href="#" onclick="ghCopyText('${escapeHtml(payload.installUrl || '')}');return false;">复制安装链接</a> 或在已打开的 GitHub 页面点 Install。装好后自动完成。`;
    toast('GitHub App 已创建，请在浏览器里点 Install 完成安装', true);
  } else if (event === 'manifest:complete') {
    ghManifestFlowDone(`已连接到 @${payload.account || '安装'}，勾选下方开关即可启用细粒度凭据。`);
    toast('GitHub App 全部就绪', true);
    loadGithub();
  } else if (event === 'manifest:timeout' || event === 'manifest:error' || event === 'manifest:cancelled') {
    ghManifestFlowDone(event === 'manifest:cancelled' ? '已取消。' : '');
    if (event !== 'manifest:cancelled') toast(payload.msg || '创建流程未完成', false);
  } else if (event === 'error' || event === 'timeout' || event === 'cancelled') {
    ghOauthFlowDone(event === 'cancelled' ? '已取消。' : '');
    if (event !== 'cancelled') toast(payload.msg || '授权未完成', false);
  } else if (event === 'delivery' || event === 'started' || (event === 'error' && payload && payload.port)) {
    ghWebhookRefresh();
  }
});

function ghOauthFlowDone(statusText) {
  const c = document.getElementById('ghOauthCancelBtn');
  if (c) c.style.display = 'none';
  const st = document.getElementById('ghOauthStatus');
  if (st) st.textContent = statusText;
}
function ghDeviceFlowDone(statusText) {
  const c = document.getElementById('ghDeviceCancelBtn');
  if (c) c.style.display = 'none';
  const box = document.getElementById('ghDeviceCodeBox');
  if (box) box.style.display = 'none';
  const st = document.getElementById('ghDeviceStatus');
  if (st) st.textContent = statusText;
}
function ghManifestFlowDone(statusText) {
  const c = document.getElementById('ghManifestCancelBtn');
  if (c) c.style.display = 'none';
  const st = document.getElementById('ghManifestStatus');
  if (st) st.textContent = statusText;
}

async function loadGithub() {
  $('ghExpiredHint').style.display = 'none';
  ghAuthTab('pat');
  ghLoadAccessPanel();
  const st = await window.api.githubStatus();
  if (!st || !st.ok) {
    $('ghLoggedOut').style.display = '';
    $('ghLoggedIn').style.display = 'none';
    $('ghRepoCard').style.display = 'none';
    return toast('GitHub 状态获取失败：' + ((st && st.error) || ''), false);
  }
  if (st.loggedIn) {
    renderGhAccount(st.user, st.unverified, st.appMode);
    $('ghLoggedOut').style.display = 'none';
    $('ghLoggedIn').style.display = '';
    $('ghRepoCard').style.display = '';
    await ghLoadRepos(1);
  } else {
    if (st.expired) $('ghExpiredHint').style.display = '';
    $('ghLoggedOut').style.display = '';
    $('ghLoggedIn').style.display = 'none';
    $('ghRepoCard').style.display = 'none';
  }
}

function renderGhAccount(user, unverified, appMode) {
  const img = $('ghAvatar');
  if (user && user.avatarData) { img.src = user.avatarData; img.style.visibility = ''; }
  else { img.removeAttribute('src'); img.style.visibility = 'hidden'; }   // App 模式无头像：留白不裂图
  $('ghName').textContent = user ? (user.name || user.login) : '';
  $('ghLoginName').textContent = user ? '@' + user.login : '';
  $('ghUnverified').style.display = unverified ? '' : 'none';
  const el = $('ghScopes');
  if (appMode) {
    // 安装令牌是机器身份，查不了 /user 也无 scopes 概念：给出模式标识而不是「权限未知」
    el.innerHTML = '<span class="pill ok" title="安装令牌权限由 GitHub App 的 Permissions 决定，1 小时自动续期">GitHub App · 细粒度权限</span>';
    return;
  }
  const scopes = (user && user.scopes) || [];
  if (!scopes.length) {
    el.innerHTML = '<span class="pill warn" title="fine-grained Token 不回报权限范围；若私有仓库不可见，请改用 classic Token">权限未知</span>';
  } else {
    el.innerHTML = scopes.map(s => `<span class="pill">${ghEsc(s)}</span>`).join('') +
      (scopes.some(s => s === 'repo' || s.startsWith('repo:')) ? '' : '<span class="pill warn" title="缺少 repo 权限，无法读写私有仓库">缺 repo</span>');
  }
}

async function ghLogin() {
  const btns = [...document.querySelectorAll('#ghLoggedOut .btn')];
  const token = $('ghToken').value.trim();
  if (!token) {
    toast('请先粘贴 Token', false);
    $('ghToken').focus();
    return;
  }
  // 验证中：按钮进加载态，避免"点了没反应"的观感
  btns.forEach(b => { b.disabled = true; });
  const primary = btns[0];
  if (primary) primary.textContent = '验证中…';
  toast('正在验证 Token（首次约 1-5 秒）…');
  let r;
  try {
    r = await window.api.githubLogin(token);
  } catch (e) {
    r = { ok: false, error: e.message || String(e) };
  }
  btns.forEach(b => { b.disabled = false; });
  if (primary) primary.textContent = '登录';
  if (r.ok) {
    $('ghToken').value = '';
    toast(`已登录 GitHub：@${r.user.login}`, true);
    await loadGithub();
  } else {
    // 没登录成功就留在输入框里，方便直接改
    toast('登录失败：' + (r.error || '未知错误'), false);
  }
}

async function ghLogout() {
  const cfg = await window.api.getConfig();
  const inAppMode = cfg && cfg.githubAuthMode === 'app';
  const msg = inAppMode
    ? '退出 GitHub 登录？将清除 PAT/OAuth Token，并把凭据模式切回 PAT。\n（GitHub App 凭据保留，随时可在页签里重新勾选启用）'
    : '退出 GitHub 账号？本地保存的 Token 将被清除。';
  if (!confirm(msg)) return;
  if (inAppMode) {
    const r = await window.api.setConfig({ githubAuthMode: 'pat' });
    if (!r || !r.ok) return toast('切回 PAT 模式失败：' + ((r && r.error) || '未知错误'), false);
  }
  await window.api.githubLogout();
  toast('已退出 GitHub 账号', true);
  await loadGithub();
}

async function ghRefresh() { await loadGithub(); }

function ghNewTokenPage() {
  window.api.githubOpen('https://github.com/settings/tokens/new?description=WinGitServer&scopes=repo,delete_repo');
}

async function ghLoadRepos(page) {
  const tbody = $('ghRepoTable');
  if (page === 1) tbody.innerHTML = '<tr><td colspan="6" class="empty">加载中...</td></tr>';
  const r = await window.api.githubRepos({ page, perPage: 30 });
  if (!r || !r.ok) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty">${ghEsc((r && r.error) || '加载失败')}</td></tr>`;
    $('ghMoreWrap').style.display = 'none';
    return;
  }
  ghRepos = page === 1 ? r.repos : ghRepos.concat(r.repos);
  ghPage = page;
  ghHasMore = !!r.hasMore;
  renderGhRepos();
}

function renderGhRepos() {
  const q = ($('ghFilter').value || '').trim().toLowerCase();
  const list = q ? ghRepos.filter(x => x.fullName.toLowerCase().includes(q)) : ghRepos;
  const tbody = $('ghRepoTable');
  $('ghMoreWrap').style.display = ghHasMore && !q ? '' : 'none';
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty">${q ? '没有匹配的仓库' : '账号下还没有仓库'}</td></tr>`;
    return;
  }
  tbody.innerHTML = list.map(x => `
    <tr>
      <td><strong>${ghEsc(x.fullName)}</strong>${x.description ? `<div class="gh-desc">${ghEsc(x.description)}</div>` : ''}</td>
      <td>${x.private ? '<span class="pill warn">私有</span>' : '<span class="pill ok">公开</span>'}</td>
      <td>${ghEsc(x.language || '—')}</td>
      <td>${x.stars}</td>
      <td>${x.pushedAt ? ghEsc(x.pushedAt.slice(0, 10)) : '—'}</td>
      <td><div class="gh-actions">
        <button class="btn btn-default btn-sm" title="备份到内网（私有仓库也支持）" onclick="ghPull('${ghEsc(x.fullName)}')">拉取</button>
        <button class="btn btn-default btn-sm" title="内网同名仓库 → GitHub（目标不存在会自动创建）" onclick="ghPush('${ghEsc(x.fullName)}')">推送</button>
        <button class="btn btn-default btn-sm" title="在浏览器打开" onclick="ghOpenRepo('${ghEsc(x.htmlUrl)}')"><span class="icon i-external"></span></button>
        <button class="btn btn-danger btn-sm" onclick="ghDelete('${ghEsc(x.fullName)}')">删除</button>
      </div></td>
    </tr>`).join('');
}

async function ghPull(fullName) {
  const info = ghRepos.find(x => x.fullName === fullName);
  toast('正在创建拉取镜像…');
  const r = await window.api.githubMirrorPull({
    cloneUrl: info ? info.cloneUrl : `https://github.com/${fullName}.git`,
    name: fullName.split('/')[1],
    isPrivate: info ? info.private : true
  });
  if (r.ok) toast(`拉取镜像已创建：内网 ${r.repo}（每 10 分钟自动同步）`, true);
  else toast('失败：' + r.error, false);
}

async function ghPush(fullName) {
  toast('正在配置推送镜像…');
  const r = await window.api.githubMirrorPush({ fullName });
  if (r.ok) toast(`推送镜像已就绪：内网 ${r.local} → ${r.remote}（提交后自动同步）`, true);
  else toast('失败：' + r.error, false);
}

function ghOpenRepo(url) {
  window.api.githubOpen(url).then(r => { if (r && !r.ok) toast(r.error, false); });
}

async function ghDelete(fullName) {
  if (!confirm(`确认删除 GitHub 上的 ${fullName}？\n\n仓库将被永久删除，此操作不可恢复！`)) return;
  if (!confirm(`再次确认：真的要永久删除 ${fullName} 吗？`)) return;
  const r = await window.api.githubDeleteRepo(fullName);
  if (r.ok) { toast(`已删除 ${fullName}`, true); await ghLoadRepos(1); }
  else toast('删除失败：' + r.error, false);
}

function ghToggleCreate() {
  const f = $('ghCreateForm');
  f.style.display = f.style.display === 'none' ? '' : 'none';
}

async function ghCreateRepo() {
  const name = $('ghNewName').value.trim();
  if (!name) return toast('请填写仓库名', false);
  const r = await window.api.githubCreateRepo({
    name,
    isPrivate: $('ghNewPrivate').checked,
    description: $('ghNewDesc').value.trim(),
    autoInit: $('ghNewAutoInit').checked
  });
  if (r.ok) {
    toast(`GitHub 仓库 ${r.repo.fullName} 已创建`, true);
    $('ghNewName').value = '';
    $('ghNewDesc').value = '';
    ghToggleCreate();
    await ghLoadRepos(1);
  } else {
    toast('创建失败：' + r.error, false);
  }
}

// ============== 手动镜像（任意地址） ==============
async function pullMirror() {
  const src = $('mirrorSrc').value.trim();
  if (!src) return toast('请填写源仓库地址', false);
  const m = src.match(/^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  if (m) {
    // GitHub 源：走主进程通道，已登录时自动带 Token（私有仓库也能拉）
    const r = await window.api.githubMirrorPull({
      cloneUrl: src,
      name: $('mirrorName').value.trim() || m[2],
      isPrivate: true
    });
    if (r.ok) toast(`拉取镜像已添加：内网 ${r.repo}，10 分钟内首次同步`, true);
    else toast('失败：' + r.error, false);
    return;
  }
  const r = await window.api.call('POST', '/api/v1/repos/migrate', {
    clone_addr: src,
    repo_name: $('mirrorName').value || undefined,
    mirror: true, private: true
  });
  if (r.ok) toast('拉取镜像已添加，10 分钟内自动同步', true);
  else toast('失败：' + ((r.data && r.data.message) || r.error || ''), false);
}

async function pushMirror() {
  const [owner, repo] = $('pushTarget').value.split('/').map(s => s.trim());
  if (!owner || !repo) return toast('请填 owner/repo 格式', false);
  const dest = $('pushDest').value.trim();
  if (!dest) return toast('请填写目标地址', false);
  // github.com 目标且已登录时，主进程会把凭据嵌进地址（私有仓库也能推）
  const auth = await window.api.githubAuthUrl(dest);
  const url = (auth && auth.ok) ? auth.url : dest;
  const r = await window.api.call('POST', `/api/v1/repos/${owner}/${repo}/push_mirrors`, {
    interval: '8h', remote_address: url, sync_on_commit: true, push_update: true
  });
  if (r.ok) toast('推送镜像已添加，提交后自动同步', true);
  else toast('失败：' + ((r.data && r.data.message) || r.error || ''), false);
}

// ============== AI 集成 ==============
async function loadAiPage() {
  $('cfgTavily').value = config.tavilyKey || '';
  $('tavilyTestResult').textContent = '';
  // 1) 两个内置 MCP 的服务状态 + 工具清单（真实解析 bundle，不再写死 21 / 4）
  const st = await window.api.mcpStatus();
  const tools = await window.api.mcpTools();
  if (st) {
    $('stGiteaMcp').innerHTML   = st.giteaMcpExists   ? '<span class="icon i-check"></span> 就绪' : '<span class="icon i-close"></span> 未构建（npm run build:mcp）';
    $('stGiteaMcp').style.color   = st.giteaMcpExists   ? 'var(--success)' : 'var(--danger)';
    $('stToolboxMcp').innerHTML = st.toolboxMcpExists ? '<span class="icon i-check"></span> 就绪' : '<span class="icon i-close"></span> 未构建（npm run build:mcp）';
    $('stToolboxMcp').style.color = st.toolboxMcpExists ? 'var(--success)' : 'var(--danger)';
  }
  if (tools) {
    $('stGiteaMcpCount').textContent   = tools.gitea?.length   ? `${tools.gitea.length} 个工具` : '-';
    $('stToolboxMcpCount').textContent = tools.toolbox?.length ? `${tools.toolbox.length} 个工具` : '-';
    renderToolList('mcpToolListGitea', tools.gitea || []);
    renderToolList('mcpToolListToolbox', tools.toolbox || []);
  }
  // 2) 客户端接入状态（含已保存的自定义客户端）
  const cs = await window.api.mcpClientStatus();
  renderMcpClients(cs?.ok ? cs.clients : []);
  renderMcpCustom(cs?.ok ? cs.clients : []);
  const cfg = await window.api.mcpConfig();
  $('mcpConfigPreview').textContent = JSON.stringify(cfg, null, 2);
}

/** 工具清单：可折叠的「工具名 + 中文说明」列表 */
function renderToolList(elId, tools) {
  const el = $(elId);
  if (!el) return;
  el.innerHTML = tools.length
    ? `<div style="font-size:12px;color:var(--text-soft);line-height:1.9">` +
        tools.map(t => `<div><code>${ghEsc(t.name)}</code>　<span style="color:var(--text-mute)">${escapeHtml(t.desc)}</span></div>`).join('') +
      '</div>'
    : '<div class="empty">无法解析工具清单（MCP 未构建或文件缺失）</div>';
}

function toggleMcpTools(name, btn) {
  const el = $('mcpToolList' + (name === 'gitea' ? 'Gitea' : 'Toolbox'));
  if (!el) return;
  const show = el.style.display === 'none';
  el.style.display = show ? '' : 'none';
  btn.innerHTML = show
    ? (name === 'gitea' ? '<span class="icon i-chevron-down"></span> 收起 gitea-mcp 工具清单'
                        : '<span class="icon i-chevron-down"></span> 收起 toolbox-mcp 工具清单')
    : (name === 'gitea' ? '<span class="icon i-logs"></span> 展开 gitea-mcp 工具清单'
                        : '<span class="icon i-search"></span> 展开 toolbox-mcp 工具清单');
}

/** 客户端接入状态表：每个客户端一行，显示配置路径 / 是否已写入 / 一键接入按钮 */
function renderMcpClients(clients) {
  const tbody = $('mcpClientTable');
  if (!tbody) return;
  if (!clients.length) { tbody.innerHTML = '<tr><td colspan="4" class="empty">检测失败</td></tr>'; return; }
  tbody.innerHTML = clients.map(c => {
    let state, stateCls;
    if (!c.configExists) { state = '未检测到客户端配置'; stateCls = 'var(--text-mute)'; }
    else if (c.registered) { state = '已接入 WinGitServer MCP'; stateCls = 'var(--success)'; }
    else { state = '有配置但尚未接入'; stateCls = 'var(--warning)'; }
    return `
      <tr>
        <td><b>${ghEsc(c.label)}</b></td>
        <td><code>${escapeHtml(c.configPath)}</code></td>
        <td style="color:${stateCls};font-size:12px">${state}</td>
        <td><button class="btn btn-primary btn-sm" onclick="installMcp('${ghEsc(c.client)}')">一键接入</button></td>
      </tr>`;
  }).join('');
}

async function saveTavily() {
  await window.api.setConfig({ tavilyKey: $('cfgTavily').value.trim() });
  config.tavilyKey = $('cfgTavily').value.trim();
  toast('Tavily Key 已保存');
  await loadAiPage();
}

/** 测一次 Tavily Key 是否真的能用（发一条最小搜索请求） */
async function testTavily() {
  const el = $('tavilyTestResult');
  el.innerHTML = '测试中…';
  el.style.color = 'var(--text-soft)';
  const r = await window.api.mcpTestTavily();
  if (r?.ok) {
    el.innerHTML = `<span class="icon i-check" style="color:var(--success)"></span> 连通成功${r.sample ? '：命中「' + escapeHtml(r.sample) + '」' : ''}`;
    el.style.color = 'var(--success)';
    toast('Tavily 连通正常', true);
  } else {
    el.innerHTML = `<span class="icon i-close" style="color:var(--danger)"></span> ` + escapeHtml(r?.error || '未知错误');
    el.style.color = 'var(--danger)';
    toast('Tavily 测试失败：' + (r?.error || ''), false);
  }
}

async function installMcp(client) {
  const r = await window.api.mcpInstall(client);
  const labels = {
    claude: 'Claude Desktop', 'claude-code': 'Claude Code',
    cursor: 'Cursor', windsurf: 'Windsurf',
    codex: 'Codex CLI', gemini: 'Gemini CLI',
    hermes: 'Hermes Agent', openclaw: 'OpenClaw'
  };
  const name = labels[client] || String(client).replace(/^custom:/, '');
  if (r.ok) {
    $('mcpInstallResult').innerHTML = `<span class="icon i-check"></span> 已写入：<code>${escapeHtml(r.path)}</code><br/>请重启 ${escapeHtml(name)}`;
    toast('安装成功');
  } else {
    $('mcpInstallResult').innerHTML = '<span class="icon i-close"></span> ' + escapeHtml(r.error || '');
    toast('安装失败：' + (r.error || ''), false);
  }
  await loadAiPage(); // 刷新「客户端接入状态」列
}

/**
 * 通用自定义客户端：保存定义 + 一键写入配置（主进程做 4 种格式的合并写入）。
 * 保存后出现在「客户端接入状态」表里，之后可重复「一键接入」而不用再填路径。
 */
async function installMcpCustom() {
  const name = $('customMcpName').value.trim() || 'custom';
  const p = $('customMcpPath').value.trim();
  if (!p) return toast('请填写配置文件绝对路径', false);
  const saveR = await window.api.mcpCustomSave({
    name,
    label: $('customMcpName').value.trim() || '自定义',
    filePath: p,
    format: $('customMcpFormat').value || 'auto',
    serverKey: $('customMcpKey').value.trim() || undefined
  });
  if (!saveR?.ok) {
    $('customMcpResult').innerHTML = '<span class="icon i-close"></span> ' + escapeHtml(saveR?.error || '');
    return toast('保存失败：' + (saveR?.error || ''), false);
  }
  const r = await window.api.mcpInstall('custom:' + name);
  if (r.ok) {
    $('customMcpResult').innerHTML =
      `<span class="icon i-check"></span> 已保存并写入：<code>${escapeHtml(r.path)}</code>`;
    toast('写入成功，重启该工具后生效', true);
  } else {
    $('customMcpResult').innerHTML =
      '<span class="icon i-close"></span> ' + escapeHtml(r.error || '');
    toast('写入失败：' + (r.error || ''), false);
  }
  await loadAiPage();
}

/** 自定义客户端一行：一键接入 + 移除（只删记录，不动配置文件） */
async function mcpCustomInstall(name) {
  const r = await window.api.mcpInstall('custom:' + name);
  if (r.ok) toast('已写入 ' + name + '，重启该工具后生效');
  else toast('写入失败：' + (r.error || ''), false);
  await loadAiPage();
}

async function mcpCustomRemove(name) {
  const r = await window.api.mcpCustomRemove(name);
  if (r?.ok) toast('已移除 ' + name);
  else toast('移除失败：' + (r?.error || ''), false);
  await loadAiPage();
}

/** 渲染「已保存的自定义客户端」小表（从 clientStatus 的 custom:* 行取） */
function renderMcpCustom(allClients) {
  const rows = (allClients || []).filter(c => c.client.startsWith('custom:'));
  const tbody = $('mcpCustomTable');
  if (!tbody) return;
  if (!rows.length) { tbody.innerHTML = '<tr><td colspan="3" class="empty">还没有保存过</td></tr>'; return; }
  tbody.innerHTML = rows.map(c => {
    const name = c.client.slice('custom:'.length);
    const state = !c.configExists ? '配置文件不存在'
      : c.registered ? '已接入 WinGitServer MCP'
      : '有配置但尚未接入';
    const stateCls = !c.configExists ? 'var(--text-mute)'
      : c.registered ? 'var(--success)' : 'var(--warning)';
    return `<tr>
      <td><b>${ghEsc(c.label)}</b><div style="font-size:11px;color:var(--text-mute)"><code>${escapeHtml(c.configPath)}</code></div></td>
      <td style="font-size:12px;color:${stateCls}">${state}</td>
      <td style="white-space:nowrap">
        <button class="btn btn-default btn-sm" onclick="mcpCustomInstall('${ghEsc(name)}')">一键接入</button>
        <button class="btn btn-default btn-sm" style="color:var(--danger)" onclick="mcpCustomRemove('${ghEsc(name)}')">移除</button>
      </td>
    </tr>`;
  }).join('');
}

async function copyMcpConfig() {
  const cfg = await window.api.mcpConfig();
  await navigator.clipboard.writeText(JSON.stringify(cfg, null, 2));
  toast('配置已复制到剪贴板');
}

// ============== 备份恢复 ==============
async function loadBackups() {
  const r = await window.api.backupList();
  if (!r) return;
  $('backupDir').textContent = r.dir || '-';
  $('cfgAutoEnabled').value = String(!!config.autoBackupEnabled);
  $('cfgAutoPreset').value = config.autoBackupPreset || 'weekly';
  $('cfgAutoKeep').value = config.autoBackupKeep || 10;
  $('cfgCopyEnabled').value = String(!!config.backupCopyEnabled);
  $('cfgCopyPath').value = config.backupCopyPath || '';
  $('cfgCopyKeep').value = config.backupCopyKeep || 12;
  if (config.lastAutoBackupAt) {
    const ok = config.lastAutoBackupOk ? '<span class="icon i-check"></span> 成功' : '<span class="icon i-close"></span> 失败';
    $('lastAutoBackup').textContent = `上次自动备份：${new Date(config.lastAutoBackupAt).toLocaleString()}（${ok}）`;
  } else {
    $('lastAutoBackup').textContent = '尚未执行过自动备份';
  }
  const tbody = $('backupTable');
  if (!r.items?.length) { tbody.innerHTML = '<tr><td colspan="5" class="empty">暂无备份</td></tr>'; return; }
  tbody.innerHTML = r.items.map(b => `
    <tr>
      <td><code>${escapeHtml(b.name)}</code></td>
      <td>${fmtSize(b.size)}</td>
      <td>${new Date(b.mtime).toLocaleString()}</td>
      <td><span id="bakCheck_${ghEsc(b.name)}" style="font-size:12px">未校验</span></td>
      <td><div class="gh-actions">
        <button class="btn btn-default btn-sm" title="校验 gzip 完整性 + 成员 + MANIFEST" onclick="verifyBackupOne('${ghEsc(b.name)}','${b.path.replace(/\\/g, '\\\\')}')">校验</button>
        <button class="btn btn-default btn-sm" onclick="doRestore('${b.path.replace(/\\/g, '\\\\')}')">恢复</button>
        <button class="btn btn-danger btn-sm" onclick="doDeleteBackup('${b.path.replace(/\\/g, '\\\\')}')">删除</button>
      </div></td>
    </tr>`).join('');
  const bk = $('bakKeep'); if (bk) bk.value = config.autoBackupKeep || 10;
}

/** 校验单个备份完整性，结果写进该行「完整性」列 */
async function verifyBackupOne(name, path) {
  const cell = $('bakCheck_' + name);
  if (cell) cell.textContent = '校验中…';
  const r = await window.api.backupVerify(path);
  if (!r || !r.ok) {
    if (cell) { cell.innerHTML = '<span class="pill err">损坏</span>'; cell.title = r?.error || ''; }
    return toast(`校验失败：${r?.error || '未知'}`, false);
  }
  if (cell) cell.innerHTML = '<span class="pill ok">完整</span>';
  toast(`${name} 校验通过（${r.members} 个成员）`, true);
}

/** 恢复前先校验一次，损坏的备份不覆盖数据库 */
async function doRestore(path) {
  if (!confirm('恢复将停止 Gitea 服务并覆盖当前数据库，确认继续？')) return;
  const v = await window.api.backupVerify(path);
  if (v && !v.ok) {
    toast('恢复中断：备份不完整（' + (v.error || '未知原因') + '），请换一份或重新备份', false);
    return;
  }
  const name = String(path).split(/[\\/]/).pop();
  const cell = $('bakCheck_' + name);
  if (cell && v && v.ok) cell.innerHTML = '<span class="pill ok">完整</span>';
  const r = await window.api.backupRestore(path);
  if (r.ok) {
    let msg = '恢复完成，请点顶部「启动服务」';
    if (r.preRecoveryBackup) msg += `\n恢复前快照：${r.preRecoveryBackup}`;
    toast(msg, true);
  } else {
    toast('恢复失败：' + (r.error || ''), false);
  }
  await refreshStatus();
}

/** 顺序校验全部备份并标记状态 */
async function verifyAllBackups() {
  const r = await window.api.backupList();
  const items = r?.items || [];
  if (!items.length) return toast('没有可校验的备份', false);
  toast(`正在校验 ${items.length} 份备份…`);
  let bad = 0;
  for (const b of items) {
    const rv = await window.api.backupVerify(b.path);
    const cell = $('bakCheck_' + b.name);
    if (rv?.ok) { if (cell) cell.innerHTML = '<span class="pill ok">完整</span>'; }
    else { bad++; if (cell) { cell.innerHTML = '<span class="pill err">损坏</span>'; cell.title = rv?.error || ''; } }
  }
  toast(bad ? `校验完成：${bad} 份异常（见各行标记）` : '校验完成：全部完整', bad === 0);
}

/** 按保留份数 + 总大小上限清理旧备份（最新一份始终保留） */
async function cleanupBackups() {
  const keep = Math.max(1, parseInt($('bakKeep').value, 10) || 1);
  const maxGb = parseFloat($('bakMaxGb').value) || 0;
  const maxBytes = maxGb > 0 ? Math.floor(maxGb * 1073741824) : 0;
  const desc = `保留最新 ${keep} 份${maxGb > 0 ? `、总大小 ≤ ${maxGb} GB` : ''}`;
  if (!confirm(`确认按规则清理旧备份？（${desc}，最新一份始终保留）`)) return;
  const r = await window.api.backupCleanup({ keep, maxTotalBytes: maxBytes });
  if (r?.ok) {
    toast(`清理完成：删除 ${r.removed.length} 份，释放 ${fmtSize(r.freed)}`, true);
    await loadBackups();
  } else {
    toast('清理失败：' + (r?.error || ''), false);
  }
}

async function doBackup() {
  $('btnDoBackup').disabled = true;
  $('btnDoBackup').textContent = '备份中…';
  try {
    const r = await window.api.backupCreate();
    if (r.ok) {
      let msg = `备份成功：${fmtSize(r.size)}`;
      if (r.nasCopy) msg += `（已复制到 NAS）`;
      toast(msg, true);
    } else {
      toast('备份失败：' + (r.error || ''), false);
    }
    await loadBackups();
  } finally {
    $('btnDoBackup').disabled = false;
    $('btnDoBackup').textContent = '开始备份';
  }
}

async function doDeleteBackup(path) {
  if (!confirm('确认删除此备份？')) return;
  const r = await window.api.backupDelete(path);
  if (r.ok) { toast('已删除', true); await loadBackups(); }
  else toast('删除失败：' + (r.error || ''), false);
}

async function saveAutoBackup() {
  await window.api.setConfig({
    autoBackupEnabled: $('cfgAutoEnabled').value === 'true',
    autoBackupPreset: $('cfgAutoPreset').value,
    autoBackupKeep: parseInt($('cfgAutoKeep').value) || 10,
    backupCopyEnabled: $('cfgCopyEnabled').value === 'true',
    backupCopyPath: $('cfgCopyPath').value.trim(),
    backupCopyKeep: parseInt($('cfgCopyKeep').value) || 12
  });
  toast('自动备份设置已保存，调度器已重启');
}

async function runNow() {
  toast('开始执行自动备份...', 'warn');
  const r = await window.api.schedulerRunNow();
  if (r.ok) { toast('自动备份执行完成', true); await loadBackups(); }
  else toast('执行失败：' + (r.error || ''), false);
}

// ============== 日志 ==============
async function loadLogs() { await refreshLogs(); await loadLogFiles(); await loadRendererErrors(); }
async function refreshLogs() {
  const r = await window.api.getLogs();
  if (!r) return;
  if (!r.ok) { $('logView').textContent = '加载失败：' + (r.error || ''); return; }
  const out = Array.isArray(r.stdout) ? r.stdout : [];
  const err = Array.isArray(r.stderr) ? r.stderr : [];
  const lines = [];
  out.forEach(l => lines.push({ kind: 'out', text: l }));
  err.forEach(l => lines.push({ kind: 'err', text: l }));
  const view = $('logView');
  if (!lines.length) {
    view.innerHTML = '<span class="placeholder">暂无日志 —— 启动服务后，Gitea 的运行输出会实时出现在这里</span>';
  } else {
    view.innerHTML = lines.map(l =>
      l.kind === 'err'
        ? `<span class="err">[err]</span> ${escapeHtml(l.text)}\n`
        : `<span>[out]</span> ${escapeHtml(l.text)}\n`
    ).join('');
  }
  $('logStdoutCount').textContent = out.length;
  $('logStderrCount').textContent = err.length;
  view.scrollTop = view.scrollHeight;
}
function autoRefreshToggle() {
  if (logAutoTimer) {
    clearInterval(logAutoTimer); logAutoTimer = null;
    $('autoRefreshLabel').textContent = '开启自动刷新';
  } else {
    logAutoTimer = setInterval(refreshLogs, 2000);
    $('autoRefreshLabel').textContent = '关闭自动刷新';
  }
}
async function clearLogs() {
  if (!confirm('清空 Gitea 日志缓冲？')) return;
  const r = await window.api.clearLogs();
  if (r?.ok) { toast('已清空', true); await refreshLogs(); }
  else toast('清空失败', false);
}

// ============== 日志文件管理（落盘） ==============
let logFilesCache = [];

/** 列出 logs/ 目录下的 Gitea 日志文件 */
async function loadLogFiles() {
  const tbody = $('logFileTable');
  if (!tbody) return;
  const r = await window.api.getLogFiles();
  logFilesCache = (r?.files || []);
  // 日志目录路径展示
  const dirEl = $('logDirPath');
  if (dirEl && r?.files?.length) {
    const p = String(r.files[0].path || '');
    const idx = p.lastIndexOf(/[\\/]/);
    if (idx > 0) dirEl.textContent = p.slice(0, idx + 1);
  }
  if (!logFilesCache.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty">还没有日志文件 —— Gitea 以 file 模式启动服务后即会生成（重启一次服务生效）</td></tr>';
    return;
  }
  tbody.innerHTML = logFilesCache.map(f => `
    <tr>
      <td><strong>${ghEsc(f.name)}</strong></td>
      <td>${fmtSize(f.size)}</td>
      <td>${fmtDateTime(f.mtime)}</td>
      <td><div class="gh-actions">
        <button class="btn btn-default btn-sm" onclick="viewLogFile('${ghEsc(f.name)}')">查看</button>
        <button class="btn btn-default btn-sm" onclick="truncateLogFile('${ghEsc(f.name)}')" title="只保留最近 2000 行">截断</button>
        <button class="btn btn-danger btn-sm" onclick="deleteLogFile('${ghEsc(f.name)}')">删除</button>
      </div></td>
    </tr>`).join('');
}

/** 查看某日志文件最后 1000 行 */
async function viewLogFile(name) {
  const r = await window.api.readLogTail(name);
  const view = $('logFileView');
  const label = $('logFileViewLabel');
  if (!r?.ok) { toast('读取失败：' + (r?.error || ''), false); return; }
  view.style.display = '';
  label.style.display = '';
  view.innerHTML = (r.lines.length
    ? r.lines.map(l => escapeHtml(l) + '\n').join('')
    : '（空文件）');
  label.textContent = `${name} · 最后 ${r.lines.length} 行`;
  view.scrollTop = view.scrollHeight;
}

async function truncateLogFile(name) {
  if (!confirm(`截断 ${name}？\n\n只保留最近 2000 行，其余历史内容将丢失。`)) return;
  const r = await window.api.truncateFileLog(name);
  if (r?.ok) { toast(`${name} 已截断（保留 ${r.kept} 行）`, true); await loadLogFiles(); }
  else toast('截断失败：' + (r?.error || ''), false);
}

async function deleteLogFile(name) {
  if (!confirm(`确认删除日志文件 ${name}？`)) return;
  const r = await window.api.deleteLogFile(name);
  if (r?.ok) { toast(`已删除 ${name}`, true); await loadLogFiles(); }
  else toast('删除失败：' + (r?.error || ''), false);
}

async function openLogDir() {
  const r = await window.api.openLogDir();
  if (r && !r.ok) toast('打开失败：' + r.error, false);
}

// 渲染端错误（落盘的诊断日志）：出过「脚本错误 / 异步错误」就留在这里，重启也还在
async function loadRendererErrors() {
  const box = $('rendererErrView');
  if (!box) return;
  const r = await window.api.rendererLogTail();
  if (!r || !r.ok) { box.textContent = '加载失败：' + (r?.error || ''); return; }
  $('rendererErrFile').textContent = r.file || '';
  if (!r.lines.length) {
    box.innerHTML = '<span class="placeholder">暂无渲染端错误 —— 一切正常</span>';
  } else {
    box.innerHTML = r.lines.map(escapeHtml).join('\n');
  }
  box.scrollTop = box.scrollHeight;
}

/** 年月日 时分（紧凑） */
function fmtDateTime(mtime) {
  const d = new Date(mtime);
  if (isNaN(d)) return '—';
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ============== Gitea 二进制安装 ==============
let giteaInstallListenerRegistered = false;
async function giteaInstallInit() {
  const s = await window.api.giteaInstallStatus();
  if (!s) return;
  $('giteaInstallPath').textContent = '目标路径：' + s.finalPath;
  if (s.installed) {
    $('giteaInstallHint').innerHTML = '<span class="icon i-check"></span> 已就绪';
    $('giteaInstallHint').style.color = 'var(--success)';
    $('giteaInstallDesc').innerHTML = `Gitea v${s.installedVersion || s.defaultVersion} 已就绪（${fmtSize(s.finalSize)}）。可升级到最新版本。`;
    $('giteaInstallDownload').disabled = false;
    $('giteaInstallDownload').innerHTML = '<span class="icon i-download"></span> 重新下载';
    // 启用升级按钮
    const upgradeBtn = $('giteaInstallUpgrade');
    if (upgradeBtn) upgradeBtn.disabled = false;
  } else {
    $('giteaInstallHint').innerHTML = '<span class="icon i-close"></span> 缺失';
    $('giteaInstallHint').style.color = 'var(--danger)';
    $('giteaInstallDesc').innerHTML = `首次启动需要 Gitea v${s.defaultVersion} 二进制。点「一键下载」自动从国内镜像下载（约 100 MB），或「选择本地 gitea.exe」用你已下载的文件。`;
    $('giteaInstallDownload').disabled = false;
    $('giteaInstallDownload').innerHTML = '<span class="icon i-download"></span> 一键下载';
  }

  // 注册事件订阅（只注册一次，避免重复累积）
  if (!giteaInstallListenerRegistered) {
    giteaInstallListenerRegistered = true;
    window.api.onGiteaInstallEvent(({ event, payload }) => {
      switch (event) {
        case 'mirror-trying':
          $('giteaInstallStatus').textContent = `尝试镜像 ${payload.index + 1}/${payload.total}: ${payload.label}…`;
          $('giteaInstallBar').style.width = '0%';
          break;
        case 'mirror-failed':
          $('giteaInstallStatus').textContent = `${payload.label} 失败: ${payload.error}，切换下一个…`;
          break;
        case 'warn':
          $('giteaInstallStatus').textContent = payload.msg;
          break;
        case 'progress':
          $('giteaInstallBar').style.width = (payload.percent || 0) + '%';
          $('giteaInstallStatus').textContent =
            `[${payload.mirror || ''}] ${payload.percent || 0}% · ${fmtSize(payload.downloaded)} / ${fmtSize(payload.total)}`;
          break;
        case 'done':
          $('giteaInstallBar').style.width = '100%';
          $('giteaInstallStatus').innerHTML = `<span class="icon i-check"></span> 下载完成 (${fmtSize(payload.size)})`;
          $('giteaInstallProgress').style.display = 'none';
          $('giteaInstallDownload').disabled = false;
          $('giteaInstallDownload').innerHTML = '<span class="icon i-check"></span> 已安装';
          toast('Gitea 已就绪，可启动服务', true);
          setTimeout(giteaInstallInit, 800);
          break;
        case 'upgrade-start':
          toast(`开始升级 Gitea (${payload.from} → ${payload.to})`, 'warn');
          break;
        case 'upgrade-done':
          toast(`升级完成：${payload.from} → ${payload.to}`, true);
          setTimeout(giteaInstallInit, 800);
          break;
      }
    });
  }
}

async function giteaInstallStart() {
  $('giteaInstallDownload').disabled = true;
  $('giteaInstallDownload').textContent = '下载中…';
  $('giteaInstallProgress').style.display = 'block';
  $('giteaInstallBar').style.width = '0%';
  $('giteaInstallStatus').textContent = '准备下载…';
  try {
    const r = await window.api.giteaInstallDownload();
    if (!r?.ok) {
      toast('下载失败：' + (r?.error || '未知错误'), false);
      $('giteaInstallDownload').disabled = false;
      $('giteaInstallDownload').textContent = '⬇ 重试下载';
    }
  } catch (e) {
    toast('下载异常：' + e.message, false);
    $('giteaInstallDownload').disabled = false;
    $('giteaInstallDownload').textContent = '⬇ 重试下载';
  }
}

async function giteaInstallOpenDir() {
  await window.api.giteaInstallOpenDir();
}

async function giteaInstallPick() {
  const r = await window.api.giteaInstallPick();
  if (r?.ok) {
    toast('已选用本地 gitea.exe', true);
    setTimeout(giteaInstallInit, 500);
  } else if (!r?.canceled) {
    toast('选用失败：' + (r?.error || ''), false);
  }
}

// 渲染端进度更新：监听 download 内部进度时由主进程 emit 一个虚拟事件
// 我们这里额外做一个轮询方式，简单点用 main 的 onProgress 走 IPC
// 改进：直接订阅主进程 emit 出来的 progress（已在 installer 中做）
// 补：让 installStart 走进度轮询
// （实现已包含在 giteaInstallStart 中；进度条由主进程 emit 触发）

// ============== PostgreSQL 安装 ==============
let pgInstallListenerRegistered = false;
async function pgInstallInit() {
  const s = await window.api.pgInstallStatus();
  if (!s) return;
  $('pgInstallPath').textContent = 'PG 数据目录：' + s.pgDir;
  if (s.installed) {
    $('pgInstallHint').innerHTML = '<span class="icon i-check"></span> 已就绪';
    $('pgInstallHint').style.color = 'var(--success)';
    $('pgInstallDesc').innerHTML = `PostgreSQL ${s.installedVersion} 已就绪（${fmtSize(s.installedSize)}）。`;
    $('pgInstallDownload').disabled = false;
    $('pgInstallDownload').innerHTML = '<span class="icon i-download"></span> 重新下载';
    // 暴露"一键启动 PG"按钮
    const startBtn = $('pgInstallStart');
    if (startBtn) {
      startBtn.style.display = '';
      startBtn.disabled = false;
      startBtn.innerHTML = '<span class="icon i-play"></span> 启动 PG 服务 + 初始化数据';
    }
  } else {
    $('pgInstallHint').innerHTML = '<span class="icon i-close"></span> 未安装便携版';
    $('pgInstallHint').style.color = 'var(--text-mute)';
    $('pgInstallDesc').innerHTML = `需要便携版 PostgreSQL 时可下载（约 180 MB），或在「系统设置」里配置已有 PG 服务地址。下载完成后会解压到 resources/pgsql/。`;
    $('pgInstallDownload').disabled = false;
    $('pgInstallDownload').innerHTML = '<span class="icon i-download"></span> 一键下载';
  }
  if (!pgInstallListenerRegistered) {
    pgInstallListenerRegistered = true;
    window.api.onPgInstallEvent(({ event, payload }) => {
      switch (event) {
        case 'mirror-trying':
          $('pgInstallStatus').textContent = `尝试镜像 ${payload.index + 1}/${payload.total}: ${payload.label}…`;
          $('pgInstallBar').style.width = '0%';
          break;
        case 'mirror-failed':
          $('pgInstallStatus').textContent = `${payload.label} 失败: ${payload.error}，切换下一个…`;
          break;
        case 'warn':
          $('pgInstallStatus').textContent = payload.msg;
          break;
        case 'progress':
          $('pgInstallBar').style.width = (payload.percent || 0) + '%';
          $('pgInstallStatus').textContent =
            `[${payload.mirror || ''}] ${payload.percent || 0}% · ${fmtSize(payload.downloaded)} / ${fmtSize(payload.total)}`;
          break;
        case 'zip-done':
          toast('下载完成，正在解压…', 'warn');
          $('pgInstallStatus').textContent = '解压中…';
          break;
        case 'done':
          $('pgInstallBar').style.width = '100%';
          $('pgInstallStatus').innerHTML = `<span class="icon i-check"></span> 安装完成`;
          $('pgInstallProgress').style.display = 'none';
          $('pgInstallDownload').disabled = false;
          $('pgInstallDownload').innerHTML = '<span class="icon i-check"></span> 已就绪';
          toast('PostgreSQL 便携版已就绪', true);
          setTimeout(pgInstallInit, 800);
          break;
      }
    });
  }
}

async function pgInstallStart() {
  $('pgInstallDownload').disabled = true;
  $('pgInstallDownload').textContent = '下载中…';
  $('pgInstallProgress').style.display = 'block';
  $('pgInstallBar').style.width = '0%';
  $('pgInstallStatus').textContent = '准备下载…';
  try {
    const r = await window.api.pgInstallDownload();
    if (!r?.ok) {
      toast('下载失败：' + (r?.error || '未知错误'), false);
      $('pgInstallDownload').disabled = false;
      $('pgInstallDownload').innerHTML = '<span class="icon i-download"></span> 重试下载';
    }
  } catch (e) {
    toast('下载异常：' + e.message, false);
    $('pgInstallDownload').disabled = false;
    $('pgInstallDownload').innerHTML = '<span class="icon i-download"></span> 重试下载';
  }
}

// 一键启动 PG（initdb + pg_ctl start + 创建 gitea 库）
async function pgInstallInitStart() {
  const startBtn = $('pgInstallStart');
  if (startBtn) {
    startBtn.disabled = true;
    startBtn.innerHTML = '<span class="icon i-loading"></span> 初始化中…';
  }
  const r = await window.api.pgInstallInitStart();
  if (r?.ok) {
    toast('PG 已启动并完成初始化', true);
    if (startBtn) {
      startBtn.innerHTML = '<span class="icon i-check"></span> 已启动';
      startBtn.style.color = 'var(--success)';
    }
  } else {
    toast('PG 启动失败：' + (r?.error || '未知错误'), false);
    if (startBtn) {
      startBtn.disabled = false;
      startBtn.innerHTML = '<span class="icon i-play"></span> 重试启动 PG';
    }
  }
}

async function pgInstallPick() {
  const r = await window.api.pgInstallPick();
  if (r?.ok) {
    toast('已选用本地 ZIP', true);
    setTimeout(pgInstallInit, 500);
  } else if (!r?.canceled) {
    toast('选用失败：' + (r?.error || ''), false);
  }
}

// ============== PostgreSQL 配置页（状态 / 服务控制 / 连接参数） ==============

/** 状态卡：运行态 + 版本 + 目录 + 体积；按钮随运行态禁用 */
async function refreshPgCfg() {
  // getStatus 会同步递归统计 pgsql 目录体积（冷缓存时秒级耗时），先给占位再等数据
  const pill0 = $('pgCfgRun');
  if (pill0 && !pill0.innerHTML) pill0.innerHTML = '<span class="pill">检测中…</span>';
  const s = await window.api.pgInstallStatus();
  const st = await window.api.serviceStatus();
  const pgOk = !!(st && st.pg && st.pg.ok);
  const pill = $('pgCfgRun');
  if (pill) pill.innerHTML = pgOk ? '<span class="pill ok">运行中</span>' : '<span class="pill warn">未运行</span>';
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v || '-'; };
  set('pgCfgVer', s && s.installedVersion ? 'PostgreSQL ' + s.installedVersion : '未安装便携版');
  set('pgCfgDir', s && s.pgDir);
  set('pgCfgExe', s && s.pgExePath);
  set('pgCfgSize', s && s.installed ? fmtSize(s.pgDirSize) : '-');
  const btnStart = document.getElementById('btnPgStart');
  const btnStop = document.getElementById('btnPgStop');
  if (btnStart) btnStart.disabled = pgOk;
  if (btnStop) btnStop.disabled = !pgOk;
}

/** 启动 PG（幂等：已初始化时只拉起服务）；进度走安装卡的进度条 */
async function pgStartNow() {
  const btn = $('btnPgStart');
  btnLoading(btn, '启动中…');
  try {
    const r = await window.api.pgInstallInitStart();
    if (r?.ok) toast('PostgreSQL 已启动', true);
    else toast('PG 启动失败：' + ((r && (r.error || r.msg)) || '未知错误'), false);
  } finally {
    btnReset(btn);
    await refreshPgCfg();
  }
}

/** 停止 PG（pg_ctl -m fast）；Gitea 还在跑时先提醒 */
async function pgStopNow() {
  const st = await window.api.serviceStatus();
  if (st && st.gitea && st.gitea.running) {
    if (!confirm('Gitea 服务正在运行，停止 PG 会导致 Gitea 数据库连接中断。\n确定继续停止 PostgreSQL 吗？')) return;
  }
  const btn = $('btnPgStop');
  btnLoading(btn, '停止中…');
  try {
    const r = await window.api.pgStop();
    toast(r && r.ok ? 'PostgreSQL 已停止' : 'PG 停止失败：' + ((r && (r.error || r.msg)) || '未知错误'), !!(r && r.ok));
  } finally {
    btnReset(btn);
    await refreshPgCfg();
  }
}

/** 连接参数保存（从设置页迁入）：密码留空不改；Gitea 运行中保存后自动重启使其生效 */
async function savePgConn() {
  const port = Number($('cfgPgPort').value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return toast('PostgreSQL 端口必须是 1-65535 的整数', false);
  }
  const patch = {
    pgHost: $('cfgPgHost').value.trim() || '127.0.0.1',
    pgPort: port,
    pgUser: $('cfgPgUser').value.trim() || 'gitea',
    pgDatabase: $('cfgPgDb').value.trim() || 'gitea'
  };
  const pwd = $('cfgPgPwd').value;
  if (pwd) patch.pgPassword = pwd;   // 留空 = 保持不变
  const r = await window.api.setConfig(patch);
  if (!r || !r.ok) return toast('保存失败：' + ((r && r.error) || '未知错误'), false);
  $('cfgPgPwd').value = '';
  const st = await window.api.serviceStatus();
  if (st && st.gitea && st.gitea.running) {
    toast('连接参数已保存，正在重启 Gitea 使其生效…', true);
    const rr = await window.api.giteaRestart();
    toast(rr && rr.ok ? 'Gitea 已重启，新连接参数生效' : 'Gitea 重启失败：' + ((rr && rr.error) || '请到日志页排查'), rr && rr.ok);
  } else {
    toast('连接参数已保存，下次启动 Gitea 时生效', true);
  }
}

async function pgInstallOpenDir() {
  await window.api.pgInstallOpenDir();
}

async function giteaInstallUpgrade() {
  if (!confirm('升级 Gitea 会重启服务，并保留旧版本为 .bak。是否继续？')) return;
  const st = await window.api.giteaInstallStatus();
  if (!st?.installed) return toast('未安装 Gitea，无法升级', false);
  const target = await askText({
    title: '升级 Gitea',
    desc: `目标版本（默认 ${st.defaultVersion}，留空 = 默认版本）：`,
    defaultValue: st.defaultVersion,
  });
  if (!target) return;
  toast('开始升级…', 'warn');
  const r = await window.api.giteaInstallUpgrade(target);
  if (r?.ok) {
    toast(`已升级到 ${target}`, true);
    setTimeout(giteaInstallInit, 800);
  } else {
    toast('升级失败：' + (r?.error || ''), false);
  }
}

async function giteaInstallRollback() {
  if (!confirm('回滚会恢复 .bak 版本，是否继续？')) return;
  const r = await window.api.giteaInstallRollback();
  if (r?.ok) {
    toast('已回滚', true);
    setTimeout(giteaInstallInit, 800);
  } else {
    toast('回滚失败：' + (r?.error || ''), false);
  }
}

// ============== 版本检测 ==============
async function checkAllVersions() {
  const st = await window.api.giteaInstallStatus();
  const pgSt = await window.api.pgInstallStatus();
  const r = await window.api.versionCheckAll({
    giteaCurrent: st?.installedVersion || null,
    pgCurrent: pgSt?.installedVersion || null
  });
  const out = $('versionCheckResult');
  if (!out) return;
  const items = [];
  if (r.gitea.latest) {
    const tag = r.gitea.hasUpdate ? '<span class="pill warn">有新版本</span>' : '<span class="pill ok">已是最新</span>';
    items.push(`<tr><td>Gitea</td><td>当前 ${r.gitea.current || '未安装'}</td><td>最新 ${r.gitea.latest}</td><td>${tag}</td></tr>`);
  }
  if (r.postgres.latest) {
    const tag = r.postgres.hasUpdate ? '<span class="pill warn">有新版本</span>' : '<span class="pill ok">已是最新</span>';
    items.push(`<tr><td>PostgreSQL</td><td>当前 ${r.postgres.current || '未安装'}</td><td>最新 ${r.postgres.latest}</td><td>${tag}</td></tr>`);
  }
  out.innerHTML = items.join('') || '<tr><td colspan="4">暂未获取到版本信息</td></tr>';
  return r;
}

// ============== About 卡片 ==============
// window.api.about() 失败时 preload 返回 {ok:false,error}（字段全缺）。
// 曾经不加设防直接 a.name/a.repository 往下灌 → 面板整片 undefined / NaN 链接。
async function loadAbout() {
  const a = await window.api.about();
  const DASH_IDS = ['aboutName','aboutVersion','aboutVariant','aboutDescription','aboutLicense',
    'aboutComponents','aboutInstalledAt','aboutDataDir','aboutBackupDir','aboutProgramDir',
    'aboutRepo','aboutReleases','aboutDocs','aboutIssues','aboutElectron','aboutPlatform','aboutUptime'];
  if (!a || a.ok === false) {
    DASH_IDS.forEach(id => { const el = $(id); if (el) el.textContent = '-'; });
    $('aboutComponents').textContent = `信息获取失败：${(a && a.error) || '未知错误'}`;
    return;
  }
  // 单字段兜底：任何缺失字段显示 '-'，绝不出现字面量 "undefined"
  const v = (x, fb = '-') => (x === undefined || x === null || x === '') ? fb : String(x);
  $('aboutName').textContent = v(a.name);
  $('aboutVersion').textContent = v(a.version);
  $('aboutVariant').textContent = {
    full: '完整版（内置 Gitea + PG）',
    gitea: 'Gitea 版（PG 运行时下载）',
    lite: 'Lite 版（组件运行时下载）'
  }[a.variant] || v(a.variant);
  $('aboutDescription').textContent = v(a.description);
  $('aboutLicense').textContent = v(a.license);
  const comps = [];
  // 组件按「已装版本 + 运行态」展示：只报文件名（未内置）太浅，用户看不出服务现在活没活
  if (a.giteaInstalled) {
    comps.push(`Gitea ${v(a.giteaVersion, '?')}${a.giteaRunning ? '（运行中）' : '（未运行）'}`);
  }
  if (a.pgInstalled) {
    comps.push(`PostgreSQL ${v(a.pgVersion, '便携版')}${a.pgListening ? '（运行中）' : '（未运行）'}`);
  } else {
    comps.push('PostgreSQL 未内置');
  }
  $('aboutComponents').textContent = comps.join(' · ') || '无内置组件';
  $('aboutDataDir').textContent = v(a.dataDir);
  $('aboutBackupDir').textContent = v(a.backupDir);
  $('aboutProgramDir').textContent = v(a.programDir);
  if (a.installedAt) {
    try {
      const d = new Date(a.installedAt);
      $('aboutInstalledAt').textContent = isNaN(d.getTime()) ? a.installedAt : d.toLocaleDateString('zh-CN');
    } catch { $('aboutInstalledAt').textContent = a.installedAt; }
  } else {
    $('aboutInstalledAt').textContent = '尚未完成初始化';
  }
  const link = (url, label) => (typeof url === 'string' && /^https?:\/\//.test(url))
    ? `<a href="${url}" target="_blank">${label}</a>` : '-';
  $('aboutRepo').innerHTML = link(a.repository, v(a.repository));
  $('aboutReleases').innerHTML = link(a.releases, '查看 Release 历史');
  $('aboutDocs').innerHTML = link(a.docs, '在线文档');
  $('aboutIssues').innerHTML = link(a.issues, '报告问题');
  $('aboutElectron').textContent = `${v(a.electronVersion)} · Node ${v(a.nodeVersion)} · Chrome ${v(a.chromeVersion)}`;
  $('aboutPlatform').textContent = `${v(a.osVersion || a.platform)} · ${v(a.locale)}`;
  $('aboutUptime').textContent = Number.isFinite(a.uptime)
    ? `已运行 ${Math.floor(a.uptime / 60)} 分钟` : '-';
}

// ============== 自动更新 ==============
async function updInit() {
  const s = await window.api.updaterStatus();
  if (s) {
    $('updAppVersion').textContent = s.appVersion || '-';
    if (!s.enabled) {
      $('updStatus').textContent = '开发模式不可用';
      $('updBtnCheck').disabled = true;
    }
  }
  window.api.onUpdaterEvent(({ event, payload }) => {
    switch (event) {
      case 'checking':        $('updStatus').textContent = '检查中…'; break;
      case 'available':       $('updStatus').textContent = `有新版本：${payload?.version || '?'}`; $('updBtnDownload').disabled = false; toast(`新版本 ${payload?.version} 可用`, true); break;
      case 'not-available':   $('updStatus').textContent = `已是最新（${s?.appVersion || ''}）`; toast('已是最新版本'); break;
      case 'progress':        $('updProgress').textContent = `下载中：${Math.floor(payload?.percent || 0)}% (${fmtSize(payload?.transferred)} / ${fmtSize(payload?.total)})`; break;
      case 'downloaded':      $('updProgress').textContent = '下载完成'; $('updBtnInstall').disabled = false; toast('更新已下载'); break;
      case 'error':           $('updStatus').textContent = '更新出错：' + (payload?.message || '?'); toast('更新失败：' + (payload?.message || ''), false); break;
    }
  });
}
async function updCheck() {
  $('updBtnCheck').disabled = true;
  try {
    const r = await window.api.updaterCheck();
    if (!r?.ok) toast('检查失败：' + (r?.error || ''), false);
  } finally {
    $('updBtnCheck').disabled = false;
  }
}
async function updDownload() {
  $('updBtnDownload').disabled = true;
  const r = await window.api.updaterDownload();
  if (!r?.ok) toast('下载失败：' + (r?.error || ''), false);
  $('updBtnDownload').disabled = false;
}
async function updInstall() {
  if (!confirm('安装更新将关闭应用并重启，确认？')) return;
  const r = await window.api.updaterInstall();
  if (!r?.ok) toast('安装失败：' + (r?.error || ''), false);
}

// ============== Gitea 配置项管理 ==============
let giteaCfgSchema = null;
let giteaCfgValues = null;

async function loadGiteaCfg() {
  const loading = $('giteaCfgLoading');
  const form = $('giteaCfgForm');
  loading.textContent = '加载 schema…';
  loading.style.display = 'block';
  form.style.display = 'none';

  const [schemaR, readR] = await Promise.all([
    window.api.giteaConfigSchema(),
    window.api.giteaConfigRead(),
  ]);

  if (!schemaR?.ok || !readR?.ok) {
    loading.textContent = '加载失败：' + (schemaR?.error || readR?.error || '未知错误');
    loading.style.color = 'var(--danger)';
    return;
  }

  giteaCfgSchema = schemaR.schema;
  giteaCfgValues = readR.values || {};
  loading.style.display = 'none';
  form.style.display = 'block';
  form.innerHTML = renderGiteaCfgForm(giteaCfgSchema, giteaCfgValues);
  $('giteaCfgStatus').textContent = `路径：${readR.path || '-'}`;
}

function renderGiteaCfgForm(schema, values) {
  // 分组排序：常用 → 安全 → 服务 → 高级
  const sectionOrder = ['server', 'service', 'mailer', 'webhook', 'attachment', 'lfs', 'session', 'picture', 'api', 'log', 'security', 'other'];
  const html = [];
  for (const section of sectionOrder) {
    const keys = schema[section];
    if (!keys) continue;
    html.push(`<fieldset style="border-top:1px dashed var(--border);padding-top:12px;margin-top:12px">`);
    html.push(`<legend style="font-weight:600;color:var(--text);padding:0 6px">[${escapeHtml(section)}]</legend>`);
    for (const [key, meta] of Object.entries(keys)) {
      const v = (values[section] && values[section][key] !== undefined) ? values[section][key] : meta.default;
      html.push(renderField(section, key, meta, v));
    }
    html.push(`</fieldset>`);
  }
  return html.join('');
}

function renderField(section, key, meta, value) {
  const id = `cfg_${section}_${key}`;
  const desc = meta.desc ? `<div style="font-size:11px;color:var(--text-soft);margin-top:2px">${escapeHtml(meta.desc)}</div>` : '';
  const ro = meta.readOnly ? 'readonly disabled' : '';
  const label = `<label for="${id}" style="display:inline-block;min-width:140px">${escapeHtml(meta.label || key)}</label>`;
  let input;
  switch (meta.type) {
    case 'bool':
      input = `<input type="checkbox" id="${id}" ${value ? 'checked' : ''} ${ro} />`;
      break;
    case 'int':
      input = `<input type="number" id="${id}" value="${escapeHtml(String(value ?? ''))}" ${meta.min !== undefined ? `min="${meta.min}"` : ''} ${meta.max !== undefined ? `max="${meta.max}"` : ''} ${ro} style="width:160px" />`;
      break;
    case 'select':
      input = `<select id="${id}" ${ro}>${(meta.options || []).map(o => `<option value="${escapeHtml(o)}" ${o === value ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('')}</select>`;
      break;
    case 'secret':
      input = `<input type="password" id="${id}" value="${escapeHtml(String(value ?? ''))}" ${ro} placeholder="${escapeHtml(meta.placeholder || '')}" autocomplete="off" />`;
      break;
    case 'string':
    default:
      input = `<input type="text" id="${id}" value="${escapeHtml(String(value ?? ''))}" ${ro} placeholder="${escapeHtml(meta.placeholder || '')}" />`;
  }
  return `<div class="form-row" style="display:flex;align-items:flex-start;gap:8px;margin:6px 0">${label}<div style="flex:1">${input}${desc}</div></div>`;
}

function collectGiteaCfgValues(schema) {
  const out = {};
  for (const [section, keys] of Object.entries(schema)) {
    out[section] = {};
    for (const key of Object.keys(keys)) {
      const el = $('cfg_' + section + '_' + key);
      if (!el) continue;
      const meta = keys[key];
      if (meta.readOnly) continue;
      let v;
      switch (meta.type) {
        case 'bool':
          v = el.checked; break;
        case 'int':
          v = parseInt(el.value, 10);
          v = Number.isFinite(v) ? v : 0;
          break;
        case 'select':
        case 'string':
        case 'secret':
        default:
          v = el.value;
      }
      out[section][key] = v;
    }
  }
  return out;
}

async function saveGiteaCfg() {
  if (!giteaCfgSchema) return toast('配置未加载', false);
  const btn = $('btnGiteaCfgSave');
  btn.disabled = true;
  btn.textContent = '保存中…';
  const values = collectGiteaCfgValues(giteaCfgSchema);
  const doRestart = $('giteaCfgRestart').checked;
  const r = await window.api.giteaConfigWrite(values, doRestart);
  if (!r?.ok) {
    toast('保存失败：' + (r?.error || r?.validationErrors?.join('; ') || '未知错误'), false);
    btn.disabled = false;
    btn.textContent = '保存并重启';
    return;
  }
  toast(`已应用 ${r.applied} 项配置`, true);
  $('giteaCfgStatus').textContent = `已写入：${r.path}`;
  if (doRestart) {
    btn.textContent = '重启中…';
    if (r.restart && r.restart.ok) {
      toast('Gitea 已重启', true);
      $('giteaCfgStatus').textContent += '（Gitea 已重启并健康）';
    } else if (r.restart && !r.restart.ok) {
      toast('重启失败：' + (r.restart.error || r.restart.msg || ''), false);
      $('giteaCfgStatus').textContent += '（重启失败，请手动启动）';
    } else {
      $('giteaCfgStatus').textContent += '（Gitea 未运行，无需重启）';
    }
    await refreshStatus();
  }
  btn.disabled = false;
  btn.textContent = '保存并重启';
  await loadGiteaCfg();
}

async function giteaManualRestart() {
  if (!confirm('立即重启 Gitea？运行中的 SSH / Web 连接会短暂中断')) return;
  $('giteaCfgStatus').textContent = '重启中…';
  const r = await window.api.giteaRestart();
  if (r?.ok) {
    toast('重启完成', true);
    $('giteaCfgStatus').textContent = 'Gitea 已重启';
    await refreshStatus();
  } else {
    toast('重启失败：' + (r?.error || r?.msg || ''), false);
    $('giteaCfgStatus').textContent = '重启失败：' + (r?.error || r?.msg || '');
  }
}

// ============== 系统信息卡（Windows 版本 + 调度状态） ==============
async function loadSystemInfo() {
  const [winDescRaw, winDetail, sched] = await Promise.all([
    window.api.winInfo(),
    window.api.winDetail(),
    window.api.schedulerStatus()
  ]);
  // 兼容 preload 包装层：可能是 {ok:true, data: str} 或裸字符串/对象
  const winDesc = (winDescRaw && typeof winDescRaw === 'object' && 'data' in winDescRaw) ? winDescRaw.data : winDescRaw;
  $('sysWinInfo').textContent = (winDesc && typeof winDesc === 'string') ? winDesc : '-';
  if (winDetail?.features) {
    const f = winDetail.features;
    const parts = [];
    if (f.tls13) parts.push('TLS 1.3');
    else if (f.tls12) parts.push('TLS 1.2');
    if (f.hasSmb3) parts.push('SMB 3');
    $('sysWinFeat').textContent = parts.join(' · ') || '受限';
  }
  // 调度状态
  if (sched) {
    const s = sched.stats || {};
    $('sysScheduler').textContent =
      `${sched.expr || '未启用'} · 已跑 ${s.totalRuns || 0} 次 · 跳过 ${s.skipped || 0} · 补走 ${s.missed || 0} · jitter ${sched.jitterSec || 0}s`;
  }
  // 上次自动备份
  if (config.lastAutoBackupAt) {
    const ok = config.lastAutoBackupOk ? '<span class="pill ok">成功</span>' : '<span class="pill err">失败</span>';
    $('sysLastBackup').innerHTML = `${new Date(config.lastAutoBackupAt).toLocaleString()} ${ok}`;
  } else {
    $('sysLastBackup').textContent = '尚未执行';
  }
  // 适配建议
  if (winDetail?.notes?.length) {
    $('sysNotes').innerHTML = '<b style="color:var(--text-soft)">适配建议：</b><br/>' +
      winDetail.notes.map(n => `<span class="pill warn" style="margin:2px 2px 0 0">${n}</span>`).join('');
  } else {
    $('sysNotes').textContent = '';
  }
}
(async () => {
  try {
    await initTheme();
    await loadConfig();
    await refreshStatus();
    await loadSystemInfo();
    await updInit();
    await refreshLanCard();
    await loadDashboard();
    if (!config.installed) {
      // 首次运行：主进程会自动跑完开箱即用流程，这里只展示进度卡片
      const card = $('firstRunCard');
      if (card) card.style.display = '';
      const step = $('firstRunStep');
      if (step) step.textContent = '正在自动初始化…';
    }
  } catch (e) {
    console.error('[init]', e);
    toast('初始化失败：' + e.message, false);
  }
})();
