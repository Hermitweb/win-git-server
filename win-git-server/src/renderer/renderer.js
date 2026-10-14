// renderer.js — 渲染端主逻辑
// 所有 onclick / 事件处理都集中在这里

// ============== 全局错误捕获（诊断"点击没反应"） ==============
window.addEventListener('error', (e) => {
  console.error('[renderer error]', e.error || e.message);
  toast('脚本错误：' + (e.error?.message || e.message), false);
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('[renderer unhandled]', e.reason);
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
  t.innerHTML = `<span>${escapeHtml(String(msg))}</span><span class="close" title="关闭">✕</span>`;
  t.querySelector('.close').onclick = () => t.remove();
  c.appendChild(t);
  setTimeout(() => t.remove(), 3000);
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

function fmtSize(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(2) + ' MB';
}

// ============== 主题 ==============
function applyTheme(theme) {
  currentTheme = theme;
  document.documentElement.dataset.theme = theme;
  $('themeToggle').textContent = theme === 'dark' ? '☀️' : '🌓';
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
  if (p === 'repos') loadRepos();
  if (p === 'users') loadUsers();
  if (p === 'ai') loadAiPage();
  if (p === 'backup') loadBackups();
  if (p === 'logs') loadLogs();
}

// ============== 服务启停 ==============
$('btnStart').onclick = safeCall(async () => {
  $('btnStart').disabled = true;
  $('btnStart').textContent = '启动中…';
  try {
    const r = await window.api.start();
    if (r.ok) {
      toast(r.firstTime ? '首启初始化完成，已拉起 Gitea' : 'Gitea 启动成功', true);
    } else {
      toast('启动失败：' + (r.error || '未知错误'), false);
    }
    await refreshStatus();
  } finally {
    $('btnStart').disabled = false;
    $('btnStart').textContent = '▶ 启动服务';
  }
});

$('btnStop').onclick = safeCall(async () => {
  await window.api.stop();
  toast('已停止');
  await refreshStatus();
});

async function refreshStatus() {
  const s = await window.api.status();
  if (!s) return;
  $('dot').className = 'dot ' + (s.running ? 'on' : 'off');
  $('statusText').textContent = s.running ? '运行中' : '已停止';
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
  $('cfgSshPort').value = config.sshPort || 222;
  $('cfgDomain').value = config.domain || '';
  $('cfgAdminUser').value = config.adminUser || 'admin';
  $('connHttp').textContent = `http://${config.domain || '127.0.0.1'}:${config.giteaPort || 3000}`;
  $('statPort').textContent = config.giteaPort || 3000;
  $('statRepoRoot').textContent = (config.repoRoot || '').split('\\').pop() || '-';
}

async function saveStorage() {
  await window.api.setConfig({
    repoRoot: $('cfgRepoRoot').value,
    lfsPath: $('cfgLfs').value,
    attachmentPath: $('cfgAttach').value,
    avatarPath: $('cfgAvatar').value
  });
  toast('存储路径已保存（重启服务后生效）');
}

async function saveSettings() {
  const adminPwd = $('cfgAdminPwd').value;
  if (adminPwd) {
    const c = await window.api.validatePassword(adminPwd);
    if (!c.ok) return toast('管理员密码不符合策略：' + c.reason, false);
  }
  await window.api.setConfig({
    pgHost: $('cfgPgHost').value, pgPort: +$('cfgPgPort').value,
    pgUser: $('cfgPgUser').value, pgPassword: $('cfgPgPwd').value, pgDatabase: $('cfgPgDb').value,
    giteaPort: +$('cfgHttpPort').value, sshPort: +$('cfgSshPort').value,
    domain: $('cfgDomain').value,
    adminUser: $('cfgAdminUser').value, adminPassword: adminPwd
  });
  toast('配置已保存，请手动重启服务');
  await loadConfig();
}

// ============== 仓库 ==============
async function loadRepos() {
  const r = await window.api.call('GET', '/api/v1/repos/search?limit=50');
  const tbody = $('repoTable');
  if (!r || !r.ok || !r.data?.data?.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty">暂无仓库（或服务未启动）</td></tr>';
    return;
  }
  tbody.innerHTML = r.data.data.map(x => `
    <tr>
      <td>${escapeHtml(x.full_name)}</td><td>${x.private ? '私有' : '公开'}</td>
      <td><code>${escapeHtml(x.clone_url)}</code></td>
      <td><button class="btn btn-danger btn-sm" onclick="delRepo('${x.full_name}')">删除</button></td>
    </tr>`).join('');
  $('statRepos').textContent = r.data.data.length;
}

async function createRepo() {
  const name = $('newRepoName').value.trim();
  if (!name) return toast('请输入仓库名', false);
  const r = await window.api.call('POST', '/api/v1/user/repos', { name, private: true });
  if (r.ok) {
    toast('仓库已创建', true);
    $('newRepoName').value = '';
    await loadRepos();
  } else {
    toast('失败：' + (r.error || ''), false);
  }
}

async function delRepo(full) {
  if (!confirm(`确认删除 ${full}？`)) return;
  const r = await window.api.call('DELETE', `/api/v1/repos/${full}`);
  if (r.ok) { toast('已删除', true); await loadRepos(); }
  else toast('删除失败：' + (r.error || ''), false);
}

// ============== 用户 ==============
async function loadUsers() {
  const r = await window.api.call('GET', '/api/v1/admin/users');
  const tbody = $('userTable');
  if (!r || !r.ok || !r.data?.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty">暂无用户（或服务未启动）</td></tr>';
    return;
  }
  tbody.innerHTML = r.data.map(x => `
    <tr><td>${escapeHtml(x.login)}</td><td>${escapeHtml(x.email)}</td><td>${x.is_admin ? '是' : '否'}</td>
    <td><button class="btn btn-danger btn-sm" onclick="delUser('${x.login}')">删除</button></td></tr>`).join('');
  $('statUsers').textContent = r.data.length;
}

async function createUser() {
  const username = $('newUser').value.trim();
  const pwd = $('newPwd').value;
  const email = $('newEmail').value.trim();
  if (!username) return toast('请输入用户名', false);
  if (!email) return toast('请输入邮箱', false);
  const pw = await window.api.validatePassword(pwd);
  if (!pw.ok) return toast('密码不符合策略：' + pw.reason, false);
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
}

async function delUser(name) {
  if (!confirm(`确认删除用户 ${name}？`)) return;
  const r = await window.api.call('DELETE', `/api/v1/admin/users/${name}`);
  if (r.ok) { toast('已删除', true); await loadUsers(); }
  else toast('删除失败：' + (r.error || ''), false);
}

// ============== 镜像 ==============
async function pullMirror() {
  const r = await window.api.call('POST', '/api/v1/repos/migrate', {
    clone_addr: $('mirrorSrc').value,
    repo_name: $('mirrorName').value || undefined,
    mirror: true, private: true
  });
  if (r.ok) toast('拉取镜像已添加，10 分钟内自动同步', true);
  else toast('失败：' + (r.error || ''), false);
}

async function pushMirror() {
  const [owner, repo] = $('pushTarget').value.split('/');
  if (!owner || !repo) return toast('请填 owner/repo 格式', false);
  const r = await window.api.call('POST', `/api/v1/repos/${owner}/${repo}/mirrors`, {
    remote_address: $('pushDest').value,
    interval: '8h', push: true
  });
  if (r.ok) toast('推送镜像已添加', true);
  else toast('失败：' + (r.error || ''), false);
}

// ============== AI 集成 ==============
async function loadAiPage() {
  $('cfgTavily').value = config.tavilyKey || '';
  const st = await window.api.mcpStatus();
  if (st) {
    $('stGiteaMcp').textContent   = st.giteaMcpExists   ? '✅ 就绪' : '❌ 未构建（npm run build:mcp）';
    $('stGiteaMcp').style.color   = st.giteaMcpExists   ? 'var(--success)' : 'var(--danger)';
    $('stToolboxMcp').textContent = st.toolboxMcpExists ? '✅ 就绪' : '❌ 未构建（npm run build:mcp）';
    $('stToolboxMcp').style.color = st.toolboxMcpExists ? 'var(--success)' : 'var(--danger)';
  }
  const cfg = await window.api.mcpConfig();
  $('mcpConfigPreview').textContent = JSON.stringify(cfg, null, 2);
}

async function saveTavily() {
  await window.api.setConfig({ tavilyKey: $('cfgTavily').value.trim() });
  config.tavilyKey = $('cfgTavily').value.trim();
  toast('Tavily Key 已保存');
  await loadAiPage();
}

async function installMcp(client) {
  const r = await window.api.mcpInstall(client);
  if (r.ok) {
    const name = client === 'claude' ? 'Claude Desktop' : client === 'cursor' ? 'Cursor' : 'Windsurf';
    $('mcpInstallResult').innerHTML = `✅ 已写入：<code>${escapeHtml(r.path)}</code><br/>请重启 ${name}`;
    toast('安装成功');
  } else {
    $('mcpInstallResult').textContent = '❌ ' + (r.error || '');
    toast('安装失败：' + (r.error || ''), false);
  }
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
    const ok = config.lastAutoBackupOk ? '✅ 成功' : '❌ 失败';
    $('lastAutoBackup').textContent = `上次自动备份：${new Date(config.lastAutoBackupAt).toLocaleString()}（${ok}）`;
  } else {
    $('lastAutoBackup').textContent = '尚未执行过自动备份';
  }
  const tbody = $('backupTable');
  if (!r.items?.length) { tbody.innerHTML = '<tr><td colspan="4" class="empty">暂无备份</td></tr>'; return; }
  tbody.innerHTML = r.items.map(b => `
    <tr>
      <td><code>${escapeHtml(b.name)}</code></td>
      <td>${fmtSize(b.size)}</td>
      <td>${new Date(b.mtime).toLocaleString()}</td>
      <td>
        <button class="btn btn-default btn-sm" onclick="doRestore('${b.path.replace(/\\/g, '\\\\')}')">恢复</button>
        <button class="btn btn-danger btn-sm" onclick="doDeleteBackup('${b.path.replace(/\\/g, '\\\\')}')">删除</button>
      </td>
    </tr>`).join('');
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

async function doRestore(path) {
  if (!confirm('恢复将停止 Gitea 服务并覆盖当前数据库，确认继续？')) return;
  const r = await window.api.backupRestore(path);
  if (r.ok) {
    let msg = '恢复完成，请点顶部"启动服务"';
    if (r.preRecoveryBackup) msg += `\n恢复前快照：${r.preRecoveryBackup}`;
    toast(msg, true);
  } else {
    toast('恢复失败：' + (r.error || ''), false);
  }
  await refreshStatus();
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
async function loadLogs() { await refreshLogs(); }
async function refreshLogs() {
  const r = await window.api.getLogs();
  if (!r) return;
  if (!r.ok) { $('logView').textContent = '加载失败：' + (r.error || ''); return; }
  const lines = [];
  r.stdout.forEach(l => lines.push({ kind: 'out', text: l }));
  r.stderr.forEach(l => lines.push({ kind: 'err', text: l }));
  const view = $('logView');
  view.innerHTML = lines.map(l =>
    l.kind === 'err'
      ? `<span class="err">[err]</span> ${escapeHtml(l.text)}\n`
      : `<span>[out]</span> ${escapeHtml(l.text)}\n`
  ).join('');
  $('logStdoutCount').textContent = r.stdout.length;
  $('logStderrCount').textContent = r.stderr.length;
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

// ============== 初始化 ==============
(async () => {
  try {
    await initTheme();
    await loadConfig();
    await refreshStatus();
    await updInit();
    if (!config.installed) {
      setTimeout(() => gotoPage('settings'), 500);
      toast('首次使用：请在系统设置中配置 PostgreSQL 和 NAS 路径，然后点启动', 'warn');
    }
  } catch (e) {
    console.error('[init]', e);
    toast('初始化失败：' + e.message, false);
  }
})();
