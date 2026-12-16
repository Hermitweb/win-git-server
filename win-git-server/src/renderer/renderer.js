// renderer.js — 渲染端主逻辑
// 所有 onclick / 事件处理都集中在这里

// ============== 全局错误捕获（诊断"点击没反应"） ==============
// 除了 toast，还落到主进程磁盘日志（日志页「渲染端错误」可回看）。
// 用户可见的 toast 只出一句人话 + 行动指引；技术细节（原始 message / stack）只进日志页。
function persistRendererError(level, reason) {
  try {
    const msg = (reason && (reason.stack || reason.message)) || String(reason);
    window.api.rendererLog?.(level, msg);
  } catch {}
}
/** 把开发者向的异常翻译成用户能行动的一句话（原文仍落盘，日志页可查） */
function friendlyError(raw) {
  const s = String(raw || '');
  if (/is not a function/.test(s)) return '界面与主进程版本不匹配，部分功能不可用——重启应用可修复；详情见「日志」页';
  if (/Cannot read propert/.test(s)) return '界面数据异常，操作已中止；详情见「日志」页';
  if (/Failed to fetch|ECONNREFUSED|network/i.test(s)) return '网络请求失败——请确认 Gitea 服务是否正在运行';
  if (/EACCES|EPERM|permission/i.test(s)) return '权限不足，操作被系统拒绝';
  if (/ENOENT/i.test(s)) return '文件或目录不存在';
  return '操作失败，详情见「日志」页';
}
window.addEventListener('error', (e) => {
  console.error('[renderer error]', e.error || e.message);
  persistRendererError('script', e.error || e.message);
  toast(friendlyError(e.error?.message || e.message), false);
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('[renderer unhandled]', e.reason);
  persistRendererError('unhandled', e.reason);
  toast(friendlyError(e.reason?.message || e.reason), false);
});

const $ = id => document.getElementById(id);
let config = {};
let logAutoTimer = null;
let logAutoOn = false;   // 用户是否开启了自动刷新（切页暂停、回页按此恢复）
let currentTheme = 'dark';
let backupInFlight = false;   // 备份中：防双击并发（主进程也有锁，双保险）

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

// ============ Toast（去重 / 限量 / 不遮页头） ============
// - 同文案 3 秒内重复出现 → 合并为一条并计次数（×n），不再刷屏叠罗汉
// - 容器最多同时 3 条，超出淘汰最旧
// - 超长文案截断展示（完整内容进 title），错误类自动给行动指引
const TOAST_MAX = 3;
const TOAST_MS = 3200;
const TOAST_CLIP = 160;
const activeToasts = new Map();   // msg -> {el, count, timer, badge}

function toast(msg, ok = true) {
  const c = $('toastContainer');
  if (!c) return;
  const text = String(msg);
  const kind = ok === true ? 'ok' : ok === 'warn' ? 'warn' : 'err';
  // 去重合并
  const hit = activeToasts.get(text);
  if (hit && hit.el.isConnected) {
    hit.count++;
    if (hit.badge) hit.badge.textContent = '×' + hit.count;
    clearTimeout(hit.timer);
    hit.timer = setTimeout(() => removeToast(text), TOAST_MS);
    return;
  }
  // 限量：超过 3 条淘汰最旧
  while (c.children.length >= TOAST_MAX) {
    const oldest = c.firstElementChild;
    const key = oldest?.__toastKey;
    if (key !== undefined) removeToast(key); else oldest?.remove();
  }
  const t = document.createElement('div');
  t.className = 'toast ' + kind;
  t.__toastKey = text;
  const clipped = text.length > TOAST_CLIP ? text.slice(0, TOAST_CLIP) + '…' : text;
  t.title = text;   // 完整内容悬停可见
  t.innerHTML = `<span>${escapeHtml(clipped)}</span><span class="dup-badge"></span><span class="close" title="关闭"><span class="icon i-close"></span></span>`;
  t.querySelector('.close').onclick = () => removeToast(text);
  c.appendChild(t);
  const rec = { el: t, count: 1, badge: t.querySelector('.dup-badge'), timer: setTimeout(() => removeToast(text), TOAST_MS) };
  activeToasts.set(text, rec);
}
function removeToast(msg) {
  const rec = activeToasts.get(msg);
  if (!rec) return;
  clearTimeout(rec.timer);
  rec.el.remove();
  activeToasts.delete(msg);
}

// ============ 输入防呆：字段级内联错误（红框 + 字段下方提示 + 焦点定位） ============
// toast 3 秒就消失且不指明错在哪一格；这里把错误钉在出问题的字段上：
// fieldErr(id, msg) 高亮输入框、在 .form-row 下方插入红色提示并 focus；
// 任何字段一输入就自动清掉自己的错误态（全局委托，表单无需单独写清错逻辑）。
function fieldErr(id, msg) {
  const el = $(id);
  if (!el) { toast(msg, false); return; }
  el.classList.add('input-err');
  const row = el.closest('.form-row');
  let tip = el.__fieldErrTip;
  if (!tip || !tip.isConnected) {
    tip = document.createElement('div');
    tip.className = 'field-err' + (row ? ' in-row' : '');
    (row || el).parentNode.insertBefore(tip, (row || el).nextSibling);
    el.__fieldErrTip = tip;
  }
  tip.textContent = msg;
  try { el.focus(); } catch {}
}

function clearFieldErr(id) {
  const el = $(id);
  if (!el) return;
  el.classList.remove('input-err');
  if (el.__fieldErrTip) { el.__fieldErrTip.remove(); el.__fieldErrTip = null; }
}

/** 密码 / Token 输入框明文切换：盲输密码没法当场核对，点一下「显示」即可 */
function togglePwdShow(id, btn) {
  const el = $(id);
  if (!el) return;
  const show = el.type === 'password';
  el.type = show ? 'text' : 'password';
  if (btn) btn.textContent = show ? '隐藏' : '显示';
}

document.addEventListener('input', (e) => {
  const el = e.target;
  if (el && el.classList && el.classList.contains('input-err') && el.id) clearFieldErr(el.id);
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}
// GitHub 区沿用同一转义实现（别名保留旧调用点；放顶部避免 const 不提升）
const ghEsc = escapeHtml;

// ============ 应用内文本输入弹窗（替代 window.prompt） ============
// Electron 不支持 window.prompt —— 调了就抛异步错误并落进渲染端错误日志
// （1.2.6 实机反馈：转移仓库 / 用户改密 / Gitea 版本升级三处都踩过）。
// 统一走 #textAsk 弹窗：Esc 取消（resolve null）、回车 / 确定提交
// （resolve 输入值）。调用方语义与原 API 等价：取消 → null，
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
  showModal(box, input);
  input.select();
  return new Promise((resolve) => {
    textAskResolve = (v) => { textAskResolve = null; resolve(v); };
  });
}
function closeTextAsk() {
  if (textAskResolve) textAskResolve(null);
  const box = $('textAsk');
  if (box) hideModal(box);
}
function submitTextAsk() {
  const input = $('textAskInput');
  if (textAskResolve) textAskResolve(input ? input.value : '');
  const box = $('textAsk');
  if (box) hideModal(box);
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

// ============ 主题化确认弹窗（替代原生 window.confirm） ============
// 原生 confirm 是系统级对话框，与自绘主题/无边框窗口完全割裂；统一走 #confirmAsk：
// 返回 Promise<boolean>（Esc / 取消 → false）；danger 变体确认按钮为红色；
// requireText 用于高危操作（输入完整名称才能点确认，防误触）。
let confirmResolve = null;
let secretResolve = null;
/** 口令输入：复用确认弹窗，输入框切为 password 类型；取消返回 null */
async function askSecret(opts = {}) {
  const box = $('confirmAsk');
  if (!box) return askText({ title: opts.title || '请输入口令', desc: opts.desc || '' });
  $('confirmAskTitle').textContent = opts.title || '请输入口令';
  $('confirmAskDesc').textContent = opts.desc || '';
  const okBtn = $('confirmAskOk');
  okBtn.textContent = opts.okText || '确定';
  okBtn.classList.remove('btn-danger');
  okBtn.classList.add('btn-primary');
  okBtn.disabled = false;
  const input = $('confirmAskInput');
  input.type = 'password';
  input.style.display = '';
  input.value = '';
  input.placeholder = opts.placeholder || '备份口令';
  delete input.dataset.require;
  showModal(box, input);
  return new Promise((resolve) => { secretResolve = (v) => { secretResolve = null; resolve(v); }; });
}
async function askConfirm(opts = {}) {
  const box = $('confirmAsk');
  if (!box) return Boolean(window.confirm(opts.desc || '确认？'));  // 节点缺失兜底，不阻塞流程
  $('confirmAskTitle').textContent = opts.title || '确认操作';
  $('confirmAskDesc').textContent = opts.desc || '';
  const okBtn = $('confirmAskOk');
  okBtn.textContent = opts.okText || '确定';
  okBtn.classList.toggle('btn-danger', !!opts.danger);
  okBtn.classList.toggle('btn-primary', !opts.danger);
  const input = $('confirmAskInput');
  input.type = 'text';   // askSecret 可能切成 password，这里恢复
  if (opts.requireText) {
    input.style.display = '';
    input.value = '';
    input.placeholder = `输入 ${opts.requireText} 以确认`;
    input.dataset.require = opts.requireText;
    okBtn.disabled = true;
    showModal(box, input);
  } else {
    input.style.display = 'none';
    input.value = '';
    delete input.dataset.require;
    okBtn.disabled = false;
    showModal(box, okBtn);
  }
  return new Promise((resolve) => { confirmResolve = (v) => { confirmResolve = null; resolve(v); }; });
}
function closeConfirmAsk() {
  if (secretResolve) { secretResolve(null); }
  if (confirmResolve) confirmResolve(false);
  const box = $('confirmAsk');
  if (box) hideModal(box);
}
function submitConfirmAsk() {
  const input = $('confirmAskInput');
  // 口令输入模式：把值交还 askSecret（不做 requireText 校验）
  if (secretResolve) {
    const v = input.value;
    const r = secretResolve;
    secretResolve = null;
    r(v);
    const bx = $('confirmAsk'); if (bx) hideModal(bx);
    return;
  }
  const req = input?.dataset.require;
  if (req && input.value.trim() !== req) return;  // 名称不一致：确认按钮本就禁用，兜底再拦一道
  if (confirmResolve) confirmResolve(true);
  const box = $('confirmAsk');
  if (box) hideModal(box);
}
{
  const input = $('confirmAskInput');
  input?.addEventListener('input', () => {
    const okBtn = $('confirmAskOk');
    if (okBtn) okBtn.disabled = input.dataset.require ? input.value.trim() !== input.dataset.require : false;
  });
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submitConfirmAsk(); }
  });
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && confirmResolve) { e.preventDefault(); closeConfirmAsk(); }
});

// ============ 弹窗焦点管理：打开记焦点 / 关闭还原 + Tab 循环（focus trap） ============
// 键盘 Tab 不会游离到被遮罩的背景页面；关闭后焦点回到触发元素。
let modalLastFocus = null;
function showModal(box, focusEl) {
  modalLastFocus = document.activeElement;
  box.style.display = '';
  if (focusEl) { try { focusEl.focus(); } catch {} }
}
function hideModal(box) {
  box.style.display = 'none';
  if (modalLastFocus && modalLastFocus.isConnected) { try { modalLastFocus.focus(); } catch {} }
  modalLastFocus = null;
}
function trapTab(box, e) {
  const list = Array.from(box.querySelectorAll('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])'))
    .filter(el => !el.disabled && el.offsetParent !== null);
  if (!list.length) return;
  const first = list[0], last = list[list.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab') return;
  const box = ['#globalSearch', '#textAsk', '#confirmAsk']
    .map(sel => document.querySelector(sel))
    .find(el => el && el.style.display !== 'none');
  if (box) trapTab(box, e);
});

// ============ 行内下拉菜单（复制克隆地址 / 行内更多操作） ============
// 轻量弹出菜单：点击按钮出现，点击别处 / Esc / 滚动自动关闭。
// items：{label, icon, danger, title, onClick} 或 'sep'。
let openMenuEl = null;
function closeMenu() {
  if (openMenuEl) { openMenuEl.remove(); openMenuEl = null; }
}
function openMenu(anchor, items) {
  closeMenu();
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.setAttribute('role', 'menu');
  for (const it of items) {
    if (it === 'sep') { const s = document.createElement('div'); s.className = 'menu-sep'; menu.appendChild(s); continue; }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'menu-item' + (it.danger ? ' danger' : '');
    b.setAttribute('role', 'menuitem');
    if (it.title) b.title = it.title;
    b.innerHTML = `${it.icon ? `<span class="icon ${it.icon}"></span>` : ''}<span>${escapeHtml(it.label)}</span>`;
    b.onclick = () => { closeMenu(); it.onClick?.(); };
    menu.appendChild(b);
  }
  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  let x = Math.max(8, Math.min(r.left, window.innerWidth - mw - 8));
  let y = r.bottom + 4;
  if (y + mh > window.innerHeight - 8) y = Math.max(8, r.top - mh - 4);
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
  openMenuEl = menu;
  const firstItem = menu.querySelector('.menu-item');
  if (firstItem) firstItem.focus();
}
document.addEventListener('click', (e) => {
  if (openMenuEl && !openMenuEl.contains(e.target)) closeMenu();
}, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && openMenuEl) { closeMenu(); e.preventDefault(); } });
window.addEventListener('scroll', closeMenu, true);
window.addEventListener('resize', closeMenu);

// ============ 批量操作基础设施（仓库 / GitHub 镜像 / Gitee 镜像 三张表共用） ============
// 一套声明式批量基建：每张表用 createBatchTable(cfg) 注册，通用层负责选择 Set、
// 勾选框（事件委托，survive 重绘）、全选、动作条、顺序执行器；各表只提供 config + run(key)。
// 并发模型：全部顺序执行——批量拉取每个最多 5min（Gitea migrate 同步），并行会让进度失去意义。
const batchTables = Object.create(null);

/** 注册一张可批量操作的表。getAll(): 当前已加载（可经过滤）的行数组；keyOf(row): 选择键。 */
function createBatchTable(cfg) {
  const st = { ...cfg, selected: new Set(), running: false, progress: null };
  batchTables[cfg.id] = st;
  return st;
}

/** 单行勾选切换。只更新 Set + 动作条，不整表重绘（避免丢焦点/抖动）。 */
function batchToggle(tableId, key, checked) {
  const st = batchTables[tableId];
  if (!st || st.running) return;
  if (checked) st.selected.add(key); else st.selected.delete(key);
  batchSyncHeader(tableId);
  renderBatchBar(tableId);
}

/** 表头全选/取消全选（只作用于当前已加载/筛选的行）。 */
function batchToggleAll(tableId, checked) {
  const st = batchTables[tableId];
  if (!st || st.running) return;
  const rows = st.getAll();
  if (checked) rows.forEach(r => st.selected.add(st.keyOf(r)));
  else rows.forEach(r => st.selected.delete(st.keyOf(r)));
  batchSyncRowChecks(tableId);
  batchSyncHeader(tableId);
  renderBatchBar(tableId);
}

/** 按当前 Set 同步可见行的勾选框 checked（DOM query，不重写 innerHTML）。 */
function batchSyncRowChecks(tableId) {
  const st = batchTables[tableId];
  document.querySelectorAll(`#${st.tbodyId} input.batch-chk`).forEach(cb => {
    cb.checked = st.selected.has(cb.dataset.key);
  });
}

/** 同步表头全选框：全选 / 半选（indeterminate）/ 未选。 */
function batchSyncHeader(tableId) {
  const st = batchTables[tableId];
  const hd = $(st.headerChkId);
  if (!hd) return;
  const keys = st.getAll().map(st.keyOf);
  const n = keys.filter(k => st.selected.has(k)).length;
  hd.checked = keys.length > 0 && n === keys.length;
  hd.indeterminate = n > 0 && n < keys.length;
}

/** 清空选择（运行中不允许）。 */
function batchClearSelection(tableId) {
  const st = batchTables[tableId];
  if (st.running) return;
  st.selected.clear();
  batchSyncRowChecks(tableId);
  batchSyncHeader(tableId);
  renderBatchBar(tableId);
}

/** 渲染动作条：未运行显示「已选 N 项 + 动作按钮 + 取消」；运行中显示进度。 */
function renderBatchBar(tableId) {
  const st = batchTables[tableId];
  const bar = $(st.barId);
  if (!bar) return;
  if (st.running) {
    bar.style.display = '';
    bar.className = 'batch-bar running';
    const p = st.progress;
    const pct = p.total ? (p.done / p.total * 100).toFixed(1) : '0';
    bar.innerHTML =
      `<span class="batch-count">批量${ghEsc(st.runningLabel)}中…</span>` +
      `<span class="batch-prog-text">正在处理 ${p.done + 1}/${p.total}：<b>${ghEsc(p.current)}</b></span>` +
      `<span class="batch-prog-track"><span class="batch-prog-fill" style="width:${pct}%"></span></span>` +
      `<span class="batch-counts">成功 ${p.ok} · 失败 ${p.fail}</span>`;
    return;
  }
  const n = st.selected.size;
  bar.style.display = n ? '' : 'none';
  bar.className = 'batch-bar';
  bar.innerHTML = n
    ? `<span class="batch-count">已选 ${n} 项</span>` +
      `<span class="batch-actions">${st.actions.map(a =>
        `<button class="btn btn-sm ${a.cls || 'btn-default'}${a.danger ? ' btn-danger' : ''}" data-act="${a.id}">${ghEsc(a.label)}</button>`
      ).join('')}</span>` +
      `<button class="btn btn-ghost btn-sm" data-act="__cancel">取消</button>`
    : '';
}

/**
 * 顺序执行一个批量动作。逐个 await act.run(key)，累计 ok/fail/失败清单，
 * 每个后跑 afterEach + 重绘动作条，结束清空选择、toast 汇总、跑 afterAll。
 */
async function runBatch(tableId, actionId, keysOverride) {
  const st = batchTables[tableId];
  const act = st.actions.find(a => a.id === actionId);
  if (!act) return;
  const keys = keysOverride || [...st.selected];
  if (!keys.length) return;
  // 动作属性名用 gate（而非 confirm）：confirm 会撞「禁用裸 window.confirm」审计的正则
  if (act.gate && !(await act.gate(keys))) return;

  st.running = true;
  st.runningLabel = act.label;
  st.progress = { total: keys.length, done: 0, ok: 0, fail: 0, current: '', failures: [] };
  renderBatchBar(tableId);

  for (const key of keys) {
    st.progress.current = key;
    renderBatchBar(tableId);
    try {
      await act.run(key);
      st.progress.ok++;
    } catch (err) {
      st.progress.fail++;
      st.progress.failures.push({ key, error: (err && (err.error || err.message)) || String(err) });
    }
    st.progress.done++;
    if (act.afterEach) await act.afterEach(key);
    renderBatchBar(tableId);
  }

  const { ok, fail, failures } = st.progress;
  st.running = false;
  st.selected.clear();
  batchSyncHeader(tableId);
  renderBatchBar(tableId);
  toast(`批量${act.label}完成：成功 ${ok}${fail ? `，失败 ${fail}（${failures.map(f => f.key).join('、')}）` : ''}`,
    fail ? false : true);
  if (act.afterAll) await act.afterAll();
}

/** 用显式 keys 跑一个批量动作（供「同步所有落后的」等数据推导范围使用）。 */
async function runBatchKeys(tableId, actionId, keys) {
  const st = batchTables[tableId];
  const saved = new Set(st.selected);
  st.selected = new Set(keys);
  try {
    await runBatch(tableId, actionId, keys);
  } finally {
    st.selected = saved;
  }
}

/**
 * 「同步所有落后的」：收集本地已拉取、但一致性为「落后」的镜像，逐个 mirror-sync。
 * 忽略勾选（范围是数据推导的「所有落后」，与「按勾选」混在一个按钮里会困惑）。
 * @param {'gh'|'ge'} provider
 */
async function batchSyncBehind(provider) {
  const src = provider === 'gh' ? ghRepos : geRepos;
  // 本地已拉取（localMirrorMap 有值）且云端比本地新（mirrorConsistency = 落后）的仓库
  const keys = src
    .filter(x => localMirrorMap.get(x.name) && mirrorConsistency(x.pushedAt, localMirrorMap.get(x.name)).text === '落后')
    .map(x => x.name);
  if (!keys.length) return toast('没有落后的镜像，全部已同步', true);
  const ok = await askConfirm({
    title: '同步所有落后的镜像',
    desc: `将立即同步 ${keys.length} 个落后的镜像到内网：\n${keys.slice(0, 20).join('、')}${keys.length > 20 ? ` 等共 ${keys.length} 个` : ''}`,
    okText: '开始同步',
  });
  if (!ok) return;
  // 复用「批量拉取」动作的 runner（mirror-sync 与 migrate 是两条路径，这里改走 mirror-sync）
  const st = batchTables[provider];
  const pullAct = st.actions.find(a => a.id === 'pull');
  // 临时替换 run：落后镜像已存在，走 mirror-sync 而非 migrate
  const savedRun = pullAct.run;
  pullAct.run = async (name) => {
    const r = await window.api.call('POST', `/api/v1/repos/${config.adminUser || 'gitadmin'}/${name}/mirror-sync`);
    if (!r?.ok) throw (r || new Error('同步失败'));
  };
  try {
    await runBatchKeys(provider, 'pull', keys);
  } finally {
    pullAct.run = savedRun;
  }
}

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
  $('themeToggle').innerHTML = theme === 'dark' ? '<span class="icon i-sun"></span>' : '<span class="icon i-moon"></span>';
}

/** theme:get 返回 themeSource（dark/light/system）：system 档按 shouldUseDark 解析。
    浅色是玻璃拟态规范的主档位，仅系统明确深色时才回深色。 */
function themeFromPayload(r) {
  if (r?.theme === 'dark' || r?.theme === 'light') return r.theme;
  return r?.shouldUseDark ? 'dark' : 'light';
}

async function initTheme() {
  applyTheme(themeFromPayload(await window.api.themeGet()));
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
  // 切页复位滚动：内容区沿用上一页的滚动偏移，会让新页从中间内容开始
  const contentEl = document.querySelector('.content');
  if (contentEl) contentEl.scrollTop = 0;
  // 日志自动刷新：离开日志页暂停（省 2s 空转 IPC），回到日志页按用户选择恢复
  if (p !== 'logs' && logAutoTimer) { clearInterval(logAutoTimer); logAutoTimer = null; }
  if (p === 'logs' && logAutoOn) startLogAutoRefresh();
  if (p === 'dashboard') loadDashboard();
  if (p === 'repos') loadRepos();
  if (p === 'packages') loadPackages();
  if (p === 'issues') { loadGlobalIssues(); loadGlobalPulls(); }
  if (p === 'permissions') { loadOrgs(); loadCollabRepoOptions(); loadCollabs(); }
  if (p === 'mirrorStatus') loadMirrorSync();
  if (p === 'storage') { checkNas(); loadStorageInfo(); }
  if (p === 'users') loadUsers();
  if (p === 'mirror') loadGithub();
  if (p === 'gitee') loadGitee();
  if (p === 'ai') loadAiPage();
  if (p === 'backup') loadBackups();
  if (p === 'logs') loadLogs();
  if (p === 'giteaCfg') { loadGiteaCfg(); giteaInstallInit(); }
  if (p === 'pgCfg') { loadConfig(); pgInstallInit(); refreshPgCfg(); }
  if (p === 'settings') { loadSystemInfo(); giteaInstallInit(); pgInstallInit(); loadAbout(); loadIpOptions(); loadBootstrapCard(); loadAppSettingsFields(); refreshFwStatus(); loadDataDirs(); }
}

/** 应用设置分区（主题 / 启动行为 / 开机自启）+ 防火墙状态 */
async function loadAppSettingsFields() {
  if (config) {
    const a = $('cfgAutoStart'); if (a) a.value = config.autoStartOnLaunch === false ? 'false' : 'true';
    const b = $('cfgAutoBrowser'); if (b) b.value = config.autoOpenBrowser === false ? 'false' : 'true';
    const s = $('cfgStartSsh'); if (s) s.value = config.startSshServer === false ? 'false' : 'true';
  }
  const li = await window.api.loginItemGet();
  const login = $('cfgLoginItem');
  if (login) login.value = li?.ok ? (li.openAtLogin ? 'true' : 'false') : 'false';
  const t = await window.api.themeGet();
  const sel = $('cfgTheme');
  // 下拉框显示原始 themeSource（dark/light/system），system 档不再被误显示为 dark
  if (sel) sel.value = t?.theme === 'dark' || t?.theme === 'light' ? t.theme : 'system';
}

// ============== 数据目录（Gitea 工作目录 / PG 数据目录） ==============

/** 读运行时生效路径（含默认值展示与迁移前置条件） */
async function loadDataDirs() {
  const r = await window.api.pathsEffective();
  const msg = $('dataDirMsg');
  if (!r?.ok) {
    if (msg) msg.textContent = '读取失败：' + (r?.error || '未知错误');
    return;
  }
  const g = $('cfgGiteaWorkPath'); if (g) g.value = r.giteaWorkPath || '';
  const p = $('cfgPgDataDir'); if (p) p.value = r.pgDataDir || '';
  if (msg) {
    const isDefault = (r.giteaWorkPath === r.defaultGiteaWorkPath) && (r.pgDataDir === r.defaultPgDataDir);
    msg.textContent = isDefault
      ? '当前均为默认 AppData 目录' + (r.giteaRunning ? '；迁移前请先停止服务' : '')
      : '已迁移：改动需服务停止后才能再次迁移';
  }
}

/** 路径输入框「选择…」：系统目录选择框，选中后回填输入框（触发 oninput 联动，
 *  如存储页的 NAS 兼容性检查）；保存仍走各自的保存按钮 */
async function pickDataDir(inputId, title) {
  const r = await window.api.pickDir(title);
  if (r && r.ok && r.path) {
    const el = $(inputId);
    if (!el) return;
    el.value = r.path;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    toast('路径已填入，点对应保存按钮生效', true);
  }
}

/** 保存并迁移数据目录：一键到底——服务运行中自动「停止 → 迁移 → 完成后自动重启」，
 *  不再让用户自己先停服再迁移（旧流程迁移会直接被主进程拒绝，是一处死胡同） */
async function saveDataDirs() {
  const gw = $('cfgGiteaWorkPath').value.trim();
  const pd = $('cfgPgDataDir').value.trim();
  const eff = await window.api.pathsEffective();
  if (!eff?.ok) return toast('读取当前目录失败', false);
  if (gw === eff.giteaWorkPath && pd === eff.pgDataDir) return toast('目录没有变化', false);
  const parts = [];
  if (gw !== eff.giteaWorkPath) parts.push(`Gitea 工作目录 → ${gw || '(清空回默认)'}`);
  if (pd !== eff.pgDataDir) parts.push(`PG 数据目录 → ${pd || '(清空回默认)'}`);
  const running = !!eff.giteaRunning;
  let restartAfter = false;
  if (running) {
    if (!(await askConfirm({
      title: '迁移数据目录',
      desc: `服务正在运行。\n\n${parts.join('\n')}\n\n是否自动执行「停止服务 → 迁移 → 完成后自动重启」？（迁移会把 app.ini、日志、数据库等搬到新目录，同名文件跳过不覆盖）`,
      okText: '停止并迁移',
      danger: true,
    }))) return;
    restartAfter = true;
  } else {
    if (!(await askConfirm({
      title: '迁移数据目录',
      desc: `${parts.join('\n')}\n\n迁移会把 app.ini、日志、数据库等搬到新目录（同名文件跳过不覆盖）。`,
      okText: '开始迁移',
    }))) return;
  }
  const msg = $('dataDirMsg');
  if (restartAfter) {
    if (msg) msg.textContent = '正在停止服务…';
    await window.api.stop();
    await refreshStatus();
  }
  if (msg) msg.textContent = '迁移中…（数据量越大耗时越久，请勿关闭应用）';
  const r = await window.api.dataDirChange({
    giteaWorkPath: gw === eff.giteaWorkPath ? '' : gw,
    pgDataDir: pd === eff.pgDataDir ? '' : pd
  });
  if (r?.ok) {
    const detail = [
      r.moved?.length ? `已搬移：${r.moved.join('、')}` : '',
      r.skipped?.length ? r.skipped.join('；') : '',
      r.errors?.length ? `异常：${r.errors.join('；')}` : ''
    ].filter(Boolean).join('　·　');
    if (msg) { msg.textContent = detail || '迁移完成'; msg.style.color = 'var(--success)'; }
    await loadDataDirs();
    if (restartAfter) {
      toast('数据目录迁移完成，正在自动重启服务…', true);
      await runServiceStart();
    } else {
      toast('数据目录迁移完成', true);
      await refreshStatus();
    }
  } else {
    if (msg) { msg.textContent = r?.error || '迁移失败'; msg.style.color = 'var(--danger)'; }
    toast(restartAfter
      ? '迁移失败：' + (r?.error || '未知错误') + '（服务当前已停止，排除问题后点顶部「启动服务」即可恢复）'
      : '迁移失败：' + (r?.error || '未知错误'), false);
    await refreshStatus();
  }
}

async function openDataDirPath(kind) {
  const r = await window.api.storageOpenDir(kind);
  if (r && !r.ok) toast('打开失败：' + (r.error || ''), false);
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

/** 应用与系统：站点名称 + 启动行为 + 开机自启（不动服务端口，不强制重启） */
async function saveAppSettings() {
  const patch = {
    appName: $('cfgAppName').value.trim() || 'WinGitServer',
    autoStartOnLaunch: $('cfgAutoStart').value === 'true',
    autoOpenBrowser: $('cfgAutoBrowser').value === 'true'
  };
  const r = await window.api.setConfig(patch);
  if (r && !r.ok) return toast('保存失败：' + (r.error || '未知错误'), false);
  Object.assign(config, patch);
  // 开机自启走系统登录项（与托盘菜单里的开关是同一份状态）
  const li = await window.api.loginItemSet($('cfgLoginItem').value === 'true');
  const msg = $('appSettingsMsg');
  if (msg) { msg.textContent = '已保存'; msg.style.color = 'var(--success)'; setTimeout(() => { msg.textContent = ''; }, 2500); }
  // 站点名称写进 app.ini（config:set 保存时已同步写盘），Gitea 重启后才显示新标题
  const st = await window.api.status();
  const loginMsg = li && !li.ok ? '；开机自启写入失败（权限不足？）' : '';
  toast((st && st.running ? '已保存；站点名称需重启 Gitea 后生效' : '应用设置已保存') + loginMsg, !loginMsg);
}

/** 主题切换（与标题栏按钮共用 theme:set，选 system 时标题栏按钮跟系统走） */
async function saveAppTheme() {
  const v = $('cfgTheme').value;
  const r = await window.api.themeSet(v);
  if (!r?.ok) return toast('主题切换失败：' + (r?.error || ''), false);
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
  const tok = $('bsToken');
  if (tok) { tok.value = c.giteaToken || ''; tok.type = 'password'; const b = tok.nextElementSibling; if (b) b.textContent = '显示'; }
  $('bsDb').textContent = `PostgreSQL ${c.pgUser}@${c.pgHost}:${c.pgPort} / ${c.pgDatabase}`;
  $('bootstrapHint').innerHTML = '<span class="icon i-check"></span> 已自动生成';
  card.style.display = '';
}

/** 凭据卡 API Token 显示/隐藏（明文不落日志，仅切换输入框类型） */
function toggleBsToken() {
  const tok = $('bsToken');
  if (!tok) return;
  tok.type = tok.type === 'password' ? 'text' : 'password';
  const btn = tok.nextElementSibling;
  if (btn) btn.textContent = tok.type === 'password' ? '显示' : '隐藏';
}

async function copyBsToken() {
  const tok = $('bsToken');
  if (!tok?.value) return toast('Token 尚未生成（先启动服务完成初始化）', false);
  try {
    await navigator.clipboard.writeText(tok.value);
    toast('API Token 已复制', true);
  } catch {
    toast('复制失败，请点「显示」后手动选中', false);
  }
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
  if (!(await askConfirm({
    title: '重置管理员密码',
    desc: '重置后需在系统设置保存并重启 Gitea 才会生效。',
    okText: '重置',
  }))) return;
  await window.api.setConfig({ adminPassword: '' });
  toast('已标记重置，下次启动 Gitea 时会生成新密码');
  await loadBootstrapCard();
}

/** 重新生成 Gitea API Token（泄漏 / 401 时用）：生成后主进程立即换用，无需重启服务 */
async function regenApiToken() {
  if (!(await askConfirm({
    title: '重新生成 API Token',
    desc: '旧 Token 立即失效，本面板马上换用新 Token 继续工作。',
    okText: '重新生成',
    danger: true,
  }))) return;
  const r = await window.api.regenToken();
  if (r?.ok) {
    toast('API Token 已重新生成并启用', true);
    await refreshStatus();
  } else {
    toast('重新生成失败：' + (r?.error || '未知错误') + '（Gitea 未运行时请先启动服务）', false);
  }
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

  // svcHint 只表达服务启停状态；首启初始化的每一步在首启卡内展示（firstRunStep / firstRunLog）
  if (event === 'start') svcBusy = true;
  if (event === 'done' || event === 'error') svcBusy = false;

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
    if (payload?.needInstall) {
      // lite 变体首启：给一条可点击的出路，而不是把卡片永远停在失败上
      $('firstRunStep').innerHTML = '<span class="pill warn">待安装</span>';
      $('firstRunLog').innerHTML =
        '<div style="margin:8px 0"><button class="btn btn-primary" onclick="gotoGiteaInstallAndDownload()">' +
        '<span class="icon i-download"></span> 一键下载并自动完成初始化</button>' +
        '<span class="gh-hint" style="margin-left:10px">下载完成后会自动继续：初始化数据库 → 创建管理员 → 启动服务</span></div>';
      toast('Gitea 组件未安装：点上方按钮即可全自动完成', true);
    } else {
      $('firstRunStep').innerHTML = '<span class="pill err">失败</span>';
      if (firstRunCurrent) { firstRunSteps.push(firstRunCurrent); firstRunCurrent = ''; }
      firstRunSteps.push(msg);
      renderFirstRunLog();
      toast('初始化失败：' + msg, false);
    }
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

// 恢复 / 备份的分步提示（主进程 backup:event）：显示在「备份恢复」页的即时反馈行，
// 不再占用页头 svcHint（那是全局服务状态的位置）
window.api.onBackupEvent?.(({ msg }) => {
  if (!msg) return;
  const el = $('backupProgress');
  if (el && $('page-backup')?.classList.contains('active')) el.textContent = msg;
});

// ============== 首启完成向导（凭据用途标注 + 克隆地址 + 下一步直达） ==============
let firstRunWizardDismissed = false;

async function showFirstRunWizard() {
  if (firstRunWizardDismissed) return;
  // 点过「不再显示」的用户：永久收起（配置持久化，重启也不回来）
  if (config && config.firstRunDoneDismissed) return;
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

/** 「不再显示」：本次会话收起 + 写入配置，之后每次启动都不再弹出完成卡 */
function dismissFirstRunDoneForever() {
  dismissFirstRunDone();
  window.api.setConfig({ firstRunDoneDismissed: true }).then(r => {
    if (r && r.ok) config = { ...config, firstRunDoneDismissed: true };
    toast('完成卡已永久隐藏，凭据可在「系统设置」查看', true);
  });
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
  showModal(box, input);
}

function closeGlobalSearch() {
  const box = $('globalSearch');
  if (box) hideModal(box);
}

async function doGlobalSearch() {
  const q = ($('globalSearchInput')?.value || '').trim().toLowerCase();
  const host = $('globalSearchResults');
  if (!q) { if (host) host.innerHTML = '<div class="empty" style="padding:14px">输入开始搜索…</div>'; return; }

  // 两路并发：仓库 / 开放 Issue（limit 取前 50 就够筛选）
  // 旧版 Gitea 无全局 /api/v1/issues：先探测再选请求，聚合回退
  // 用户结果已摘（成员与权限入口隐藏，跳 users 页会落到隐藏页），也不再打 /admin/users。
  const [reposR, issuesR] = await Promise.all([
    window.api.call('GET', '/api/v1/repos/search?q=' + encodeURIComponent(q) + '&limit=20'),
    (await supportsGlobalIssues())
      ? window.api.call('GET', '/api/v1/issues?state=all&limit=50')
      : { ok: true, data: { data: await listAllIssuesByStates(['open']) } }
  ]);

  const repoList = (reposR?.ok ? reposR.data?.data : []) || [];
  const issueList = (issuesR?.ok ? (issuesR.data?.data || []) : []) || [];

  const rows = [];
  repoList.filter(r => (r.full_name || '').toLowerCase().includes(q)).slice(0, 8)
    .forEach(r => rows.push({ kind: 'repo', title: r.full_name, sub: r.description || '',
      go: () => { closeGlobalSearch(); openRepoDetail(r.full_name); } }));
  issueList.filter(i => (i.title || '').toLowerCase().includes(q) || (i.repo?.full_name || '').toLowerCase().includes(q))
    .slice(0, 8)
    .forEach(i => rows.push({ kind: 'issue', title: `#${i.number} ${i.title}`, sub: i.repo?.full_name || '',
      go: () => { closeGlobalSearch(); openRepoDetail(i.repo?.full_name); } }));

  if (!rows.length) {
    host.innerHTML = '<div class="empty" style="padding:14px">没有匹配「' + ghEsc(q) + '」</div>';
    return;
  }
  const label = { repo: '仓库', issue: 'Issue' };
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

  // 防火墙状态徽章驱动：已放行不再整句复述；待放行才出现一句风险提示 + 行动按钮
  if (info.firewall?.exists) {
    hint.innerHTML = '<span class="icon i-check"></span> 已放行';
    fwRow.innerHTML = '';
    if (btn) btn.style.display = 'none';
  } else {
    hint.innerHTML = '<span class="pill warn">待放行</span>';
    fwRow.innerHTML = 'Windows 防火墙默认拦截入站，<b>同网段的其他电脑可能连不上</b>。';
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
// 「服务未运行」横幅：×关闭只在本会话生效，下次启动照常提示
let svcBannerDismissed = false;
// 启动失败等「需要留在原地被看见」的提示：refreshStatus 刷新空闲摘要时优先展示它，
// 直到用户再次尝试启停才清除（否则 finally 的收场刷新会立刻盖掉失败指引）
let svcHintSticky = '';
// 最近一次已知服务运行态（refreshStatus 维护）：仓库列表等空态文案按它分支，
// 避免「服务未启动的话 一键启动」在服务已运行时仍然显示
let svcRunningNow = false;
let svcOpInFlight = false;   // 服务启停串行化（备份 / 恢复不参与，避免挡住启动服务）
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

/** 服务启动通用流程：按钮态 + 过程提示 + needInstall 引导到安装卡。
 *  顶部「启动服务」按钮 / 恢复备份后自启 / 「服务未运行」横幅三处共用同一条链路 */
async function runServiceStart(force = false) {
  // 只串行化「服务启停」本身：备份 / 恢复不该挡住启动服务。
  // force 给「恢复完成后自启」用：那条路径已持有 svcOpInFlight 的外层语境
  if (svcOpInFlight && !force) return;
  const btn = $('btnStart');
  const stop = $('btnStop');
  svcOpInFlight = true;
  svcBusy = true;
  svcHintSticky = '';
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
      // 缺 Gitea 二进制：不让用户再找入口——直接跳安装卡并自动开始下载，
      // 下载完成后自动接续初始化启动（见 onGiteaInstallEvent 的 done 分支），一次点击全程到底
      toast('缺少 Gitea 二进制，已为你自动开始下载，完成后自动启动服务', true);
      gotoGiteaInstallAndDownload();
    } else {
      toast('启动失败：' + (r.error || '未知错误'), false);
      // 失败后的下一步去哪看？直接写在过程提示行里，不用用户猜
      svcHintSticky = '启动失败——打开「日志」页可看 Gitea 实时输出定位原因';
      setSvcHint(svcHintSticky);
      refreshStatus();
    }
    return r;
  } finally {
    svcOpInFlight = false;
    svcBusy = false;
    btnReset(btn);
    stop.disabled = false;
    refreshStatus();   // 统一收场：空闲摘要 + 按钮随运行态显隐
  }
}

$('btnStart').onclick = safeCall(() => runServiceStart());

/** 跳到 Gitea 安装卡并立即开始下载（lite 变体 / 组件缺失的一键出路）。
 *  下载完成由 onGiteaInstallEvent 的 done 分支自动接续初始化启动 */
function gotoGiteaInstallAndDownload() {
  gotoPage('giteaCfg');
  setTimeout(() => {
    const el = $('giteaInstallCard');
    if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, 200);
  giteaInstallStart();
}

function dismissSvcBanner() {
  svcBannerDismissed = true;
  const b = $('svcDownBanner');
  if (b) b.style.display = 'none';
}

$('btnStop').onclick = safeCall(async () => {
  if (svcOpInFlight) return;
  const btn = $('btnStop');
  const start = $('btnStart');
  svcOpInFlight = true;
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
  } finally {
    svcOpInFlight = false;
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
  const wasRunning = svcRunningNow;
  svcRunningNow = gOk;
  const pOk = !!(s.pg && s.pg.ok);
  $('dot').className = 'dot ' + (gOk ? 'on' : 'off');
  $('statusText').textContent = gOk ? (pOk ? '运行中' : '运行中（PG 异常）') : '已停止';
  const btnStart = $('btnStart');
  const btnStop = $('btnStop');
  if (btnStart && !btnStart.disabled) btnStart.style.display = gOk ? 'none' : '';
  if (btnStop && !btnStop.disabled) btnStop.style.display = gOk ? '' : 'none';
  if (!svcBusy) setSvcHint(gOk ? `运行中 · 端口 ${s.gitea.port}` : (svcHintSticky || '服务未运行'));
  // 运行态翻转时重取依赖它的列表：空态文案（「服务未启动的话 一键启动」）与数据同步收敛
  if (wasRunning !== gOk) {
    if (document.getElementById('page-repos')?.classList.contains('active')) loadRepos();
    if (document.getElementById('page-dashboard')?.classList.contains('active')) loadRecentRepos();
  }
  // 「服务未运行」横幅：停机 + 空闲 + 未被关闭时显示（启动中自动隐藏，避免和过程提示打架）
  const banner = $('svcDownBanner');
  if (banner) banner.style.display = (!gOk && !svcBusy && !svcBannerDismissed) ? '' : 'none';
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
  const appName = $('cfgAppName'); if (appName) appName.value = config.appName || 'WinGitServer';
  const dump = $('cfgPgDumpPath'); if (dump) dump.value = config.pgDumpPath || '';
  const dumpHint = $('pgDumpHint');
  if (dumpHint) dumpHint.textContent = config.pgDumpPath ? '已手动指定' : '未指定（自动探测内置 / 已安装的 PG）';
  await renderBackupStat();
}

/**
 * 「最近备份」指标卡：计划开关取自 config；最近执行时间/结果读 scheduler 状态
 * （内存态 + 落盘态），避免渲染端 config 快照陈旧导致「已备份却显示等待首次」。
 */
async function renderBackupStat() {
  const el = $('statBackup');
  if (!el) return;
  if (!config.autoBackupEnabled) {
    el.textContent = '未开启';
    el.title = '在「备份恢复」页开启自动备份';
    bumpStat(el);
    return;
  }
  let lastAt = config.lastAutoBackupAt || null;
  let lastOk = config.lastAutoBackupOk !== false;
  try {
    const sched = await window.api.schedulerStatus();
    if (sched) {
      // 内存态仅在本次会话真跑过时有效（lastRunOk 初值 false 不能当失败用）；否则用落盘态
      if (sched.lastRunAt) { lastAt = sched.lastRunAt; lastOk = sched.lastRunOk !== false; }
      else if (sched.storeLastRunAt) { lastAt = sched.storeLastRunAt; lastOk = sched.storeLastRunOk !== false; }
    }
  } catch { /* IPC 异常时退回 config 快照 */ }
  if (!lastAt) {
    el.textContent = '等待首次备份';
    el.title = '自动备份已开启，尚未到计划时间';
    bumpStat(el);
    return;
  }
  const d = new Date(lastAt);
  el.textContent = fmtDate(d);
  el.title = `${lastOk ? '成功' : '失败'} · ${d.toLocaleString()}（计划：${config.autoBackupPreset === 'daily' ? '每天' : config.autoBackupPreset === 'weekly' ? '每周' : config.autoBackupPreset}）`;
  if (!lastOk) el.innerHTML = '<span class="pill err">失败</span>';
  bumpStat(el);
}

function fmtDate(d) {
  if (!d || isNaN(d)) return '-';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ============== 仪表盘 ==============
async function loadDashboard() {
  await Promise.all([loadDashboardStats(), loadRecentRepos()]);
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

/** 统计数值微动效（玻璃拟态规范 §6）：渲染内容变化时触发一次跳动。
    纯装饰级动画，遮挡窗口冻结在中间帧无害——区别于 .page/.toast 的
    「首帧不可见」禁动画场景。 */
const statPrev = new WeakMap();
function bumpStat(el) {
  if (!el) return;
  const cur = el.innerHTML;
  if (statPrev.get(el) === cur) return;
  statPrev.set(el, cur);
  el.classList.remove('num-bump');
  void el.offsetWidth;   // 强制重排，连续更新也能重播
  el.classList.add('num-bump');
}

/**
 * 指标卡：仓库数 / 用户数 / 最近推送。
 * 服务未启动时 Gitea API 调用会失败——保持「-」占位，不报错刷屏。
 */
async function loadDashboardStats() {
  const reposR = await window.api.call('GET', '/api/v1/repos/search?limit=50');
  const repos = reposR?.ok ? (reposR.data?.data || []) : [];
  const statRepos = $('statRepos');
  if (statRepos) { statRepos.textContent = reposR?.ok ? repos.length : '-'; bumpStat(statRepos); }

  const statLastPush = $('statLastPush');
  if (statLastPush) {
    const last = repos
      .filter(x => x.updated_at)
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
    if (last) {
      // 主行仓库名、副行日期：与纯数字统计卡保持同一扫描节奏
      statLastPush.innerHTML = `${escapeHtml(last.name)} <span class="stat-sub">${fmtDate(new Date(last.updated_at))}</span>`;
      statLastPush.title = `${last.full_name} · ${new Date(last.updated_at).toLocaleString()}`;
    } else {
      statLastPush.textContent = reposR?.ok ? '暂无推送' : '-';
      statLastPush.title = '';
    }
    bumpStat(statLastPush);
  }

  const usersR = await window.api.call('GET', '/api/v1/admin/users');
  const statUsers = $('statUsers');
  // Gitea 真实 API 返回数组；旧桩返回 {data:[...]}，两种都认
  const userList = Array.isArray(usersR?.data) ? usersR.data : usersR?.data?.data;
  if (statUsers) { statUsers.textContent = usersR?.ok && userList ? userList.length : '-'; bumpStat(statUsers); }

  await renderBackupStat();
}

/** 最近更新的 5 个仓库 + 一键复制克隆地址 */
async function loadRecentRepos() {
  const tbody = $('recentRepoTable');
  if (!tbody) return;
  const r = await window.api.call('GET', '/api/v1/repos/search?limit=50');
  if (!r?.ok) {
    // 服务没起：只做说明（启动入口统一收敛到页头「启动服务」，不在空态里重复放按钮）
    tbody.innerHTML = `<tr><td colspan="4" class="empty">服务未启动，启动后显示仓库</td></tr>`;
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
  renderStorageHealthTable(paths, pathsR?.error);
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

function renderStorageHealthTable(paths, error) {
  const tbody = $('storageHealthTable');
  if (!tbody) return;
  // 体检失败不能只是 return：否则表格永远停在「体检中...」
  if (!paths) {
    tbody.innerHTML = `<tr><td colspan="4" class="empty">${escapeHtml(error || '体检失败——主进程接口无响应')}</td></tr>`;
    return;
  }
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
    if (!c.ok) { fieldErr('cfgAdminPwd', '管理员密码不符合策略：' + c.reason); return; }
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
  // 在这里按字段给出能定位的人话提示（红框 + 字段下方文字 + 焦点）。
  const PORT_FIELDS = [
    ['giteaPort', 'cfgHttpPort', 'HTTP 端口'],
    ['sshPort', 'cfgSshPort', 'SSH 端口']
  ];
  PORT_FIELDS.forEach(([, id]) => clearFieldErr(id));
  for (const [key, id, label] of PORT_FIELDS) {
    const n = $(id).value.trim() === '' ? NaN : Number($(id).value);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      fieldErr(id, `${label}必须是 1-65535 的整数`);
      return;
    }
    patch[key] = n;
  }

  const saveRes = await window.api.setConfig(patch);
  if (!saveRes || !saveRes.ok) {
    // 保存失败绝不能顺着往下走「正在重启」流程——那会让用户以为改成功了
    toast('保存失败：' + ((saveRes && saveRes.error) || '未知错误'), false);
    return;
  }
  // 端口变了 → 克隆地址跟着变、防火墙规则要重放：行为化提示替代常驻说明文字
  const portChanged = (patch.giteaPort !== (config.giteaPort || 3000)) || (patch.sshPort !== (config.sshPort || 2222));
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
  if (portChanged) {
    toast('端口已修改：其他电脑的克隆地址会跟着变，请到「访问与网络」重新放行防火墙', 'warn');
    refreshFwStatus();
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
let repoLoadError = false;   // 上次拉取失败：空表文案要区分「真的没有」与「没拉到」

// 本地镜像状态缓存（供 GitHub / Gitee 镜像页做「已拉取」检测 + 一致性比对）。
// Map：仓库 name → { updated, fullName }。只收 x.mirror === true 的本地仓库。
// 按 name 匹配（本地拉取镜像固定建在 gitadmin/<云端name>）——跨 owner 同名仓库会
// 映射到同一个本地仓库，是已接受的启发式局限（tooltip 已标注）。
let localMirrorMap = new Map();
// 正在拉取的仓库 name → 阶段文案（创建中/克隆中），驱动行内阶段 pill 与按钮文案
const pullingStages = new Map();

/** 拉取本地镜像仓库列表，重建 localMirrorMap。页面进入 / 拉取完成后调用。 */
async function loadLocalMirrorState() {
  // 与 loadMirrorSync 同款：新版 Gitea 用 admin/repos（全实例），旧版回退 repos/search
  const adminR = await window.api.call('GET', '/api/v1/admin/repos?limit=100');
  let repos = adminR?.ok ? (adminR.data?.data || adminR.data || []) : null;
  if (!repos || !Array.isArray(repos)) {
    const sr = await window.api.call('GET', '/api/v1/repos/search?limit=100');
    repos = sr?.ok ? (sr.data?.data || []) : [];
  }
  const map = new Map();
  if (Array.isArray(repos)) {
    for (const x of repos) {
      if (x.mirror && x.name) {
        map.set(x.name, { updated: x.mirror_updated || '', fullName: x.full_name || '' });
      }
    }
  }
  localMirrorMap = map;
  // 若 GitHub / Gitee 镜像页正显示，重绘徽章
  const active = document.querySelector('.page.active')?.id || '';
  if (active === 'page-mirror') renderGhRepos();
  else if (active === 'page-gitee') renderGeRepos();
}

/**
 * 本地镜像 ↔ 云端一致性比对（纯函数，可单测）。
 * @param {string} cloudPushedAt 云端最近推送时间（ISO，可能为空）
 * @param {{updated?: string, fullName?: string}|undefined} local 本地镜像状态（localMirrorMap.get(name)）
 * @returns {{cls: string, text: string, title: string}} pill 类名 / 文案 / tooltip
 * 注意：mirror_updated 是 Gitea「上次同步尝试时间」而非上次提交时间，是启发式；
 * 失败的同步也会刷新它。±2min 容差吸收云端 API 与 Gitea 的时钟偏移。
 */
function mirrorConsistency(cloudPushedAt, local) {
  if (!local) return { cls: '', text: '未拉取', title: '本地还没有这个仓库的拉取镜像（按仓库名匹配）' };
  const updated = local.updated ? Date.parse(local.updated) : NaN;
  const pushed = cloudPushedAt ? Date.parse(cloudPushedAt) : NaN;
  const syncedAt = local.updated ? new Date(local.updated).toLocaleString() : '';
  const base = `本地镜像 ${local.fullName || ''}${syncedAt ? '，上次同步 ' + syncedAt : '，从未同步'}（按仓库名匹配；mirror_updated 为上次同步尝试时间，启发式）`;
  if (Number.isNaN(updated)) {
    // 记录存在但从未同步成功：克隆可能没跑完，或还没到首次同步
    return { cls: 'warn', text: '同步中/未知', title: base };
  }
  if (Number.isNaN(pushed)) {
    // 云端拿不到推送时间（可能为 null）：无法比对，按已同步处理
    return { cls: 'ok', text: '已同步', title: base };
  }
  const TOL = 2 * 60 * 1000;   // ±2 分钟容差
  if (pushed > updated + TOL) {
    return { cls: 'warn', text: '落后', title: base + '；云端比本地新，建议同步' };
  }
  return { cls: 'ok', text: '已同步', title: base };
}

async function loadRepos() {
  const r = await window.api.call('GET', '/api/v1/repos/search?limit=50');
  // 失败不能当空列表：否则服务未启动 / 接口异常时显示「暂无仓库」，
  // 用户会以为真的没仓库而去重建一个
  repoLoadError = !r?.ok;
  if (!repoLoadError) repoCache = r.data?.data || [];
  renderRepoTable();
  const statRepos = $('statRepos');
  if (statRepos) { statRepos.textContent = r?.ok ? repoCache.length : '-'; bumpStat(statRepos); }
}

function renderRepoTable() {
  const tbody = $('repoTable');
  if (!tbody) return;
  const q = ($('repoFilter')?.value || '').trim().toLowerCase();
  const list = q ? repoCache.filter(x => (x.full_name || '').toLowerCase().includes(q)) : repoCache;
  if (!list.length) {
    tbody.innerHTML = repoLoadError
      ? '<tr><td colspan="6" class="empty">加载失败（Gitea 服务未启动或接口异常）——点「启动服务」后重试</td></tr>'
      : (q
        ? '<tr><td colspan="6" class="empty">没有匹配的仓库</td></tr>'
        : '<tr><td colspan="6" class="empty">暂无仓库——直接在上方填个名字点「创建」即可</td></tr>');
    batchSyncHeader('repo');
    return;
  }
  tbody.innerHTML = list.map(x => `
    <tr>
      <td class="batch-cell"><input type="checkbox" class="batch-chk" data-key="${ghEsc(x.full_name)}" ${batchTables.repo && batchTables.repo.selected.has(x.full_name) ? 'checked' : ''} /></td>
      <td><strong>${escapeHtml(x.full_name)}</strong>${x.archived ? ' <span class="pill" style="color:var(--text-mute)">已归档</span>' : ''}${x.description ? `<div class="gh-desc">${escapeHtml(x.description)}</div>` : ''}</td>
      <td>${x.private ? '<span class="pill warn">私有</span>' : '<span class="pill ok">公开</span>'}</td>
      <td class="cell-clone"><code title="${escapeHtml(x.clone_url)}">${escapeHtml(x.clone_url)}</code></td>
      <td>${x.updated_at ? fmtDate(new Date(x.updated_at)) : '—'}</td>
      <td><div class="gh-actions row-actions">
        <button class="btn btn-default btn-sm" title="看 Issue / PR / 分支 / 提交" onclick="openRepoDetail('${ghEsc(x.full_name)}')">详情</button>
        <button class="btn btn-default btn-sm" title="复制克隆地址" onclick="repoCloneMenu(this,'${ghEsc(x.full_name)}')"><span class="icon i-copy"></span> 复制<span class="icon i-chevron-down"></span></button>
        <button class="btn btn-default btn-sm" title="更多操作" onclick="repoMoreMenu(this,'${ghEsc(x.full_name)}',${x.archived ? 1 : 0})"><span class="icon i-gear"></span></button>
        <button class="btn btn-danger btn-sm" title="永久删除仓库" onclick="delRepo('${ghEsc(x.full_name)}')">删除</button>
      </div></td>
    </tr>`).join('');
  batchSyncHeader('repo');
}

// 批量裸操作：单条（delRepo/saveRepoEdit）与批量共用同一套 URL/body，避免两处漂移
/** 删除仓库（连带镜像）。 */
function deleteRepoRaw(full) {
  return window.api.call('DELETE', `/api/v1/repos/${full}`, { remove_mirror: true, auto_mirror: false });
}
/** 改仓库标志（private / archived 等）。 */
function setRepoFlag(full, patch) {
  const [owner, repo] = full.split('/');
  return window.api.call('PATCH', `/api/v1/repos/${owner}/${repo}`, patch);
}

/** 批量删除确认：danger + 列出清单 + 固定确认词「删除」（复用 askConfirm 的 requireText 减速带）。 */
async function batchDeleteConfirm(keys) {
  const shown = keys.slice(0, 20).join('、') + (keys.length > 20 ? ` 等共 ${keys.length} 个` : '');
  return askConfirm({
    title: `批量永久删除 ${keys.length} 个仓库`,
    desc: `以下仓库及其代码、Issue、PR 将一并永久删除，不可恢复：\n${shown}`,
    okText: `永久删除 ${keys.length} 个`,
    danger: true,
    requireText: '删除',
  });
}

// 仓库管理表批量配置：可见性 / 归档（可逆，无确认）+ 删除（danger + 确认门禁）
createBatchTable({
  id: 'repo', tbodyId: 'repoTable', barId: 'repoBatchBar', headerChkId: 'batchAllRepo',
  getAll: () => {
    const q = ($('repoFilter')?.value || '').trim().toLowerCase();
    return q ? repoCache.filter(x => (x.full_name || '').toLowerCase().includes(q)) : repoCache;
  },
  keyOf: x => x.full_name,
  actions: [
    { id: 'pub',    label: '设为公开', run: k => setRepoFlag(k, { private: false }), afterAll: loadRepos },
    { id: 'priv',   label: '设为私有', run: k => setRepoFlag(k, { private: true }),  afterAll: loadRepos },
    { id: 'arch',   label: '批量归档', run: k => setRepoFlag(k, { archived: true }),  afterAll: loadRepos },
    { id: 'unarch', label: '取消归档', run: k => setRepoFlag(k, { archived: false }), afterAll: loadRepos },
    { id: 'del',    label: '批量删除', cls: 'btn-danger', danger: true,
      gate: batchDeleteConfirm, run: k => deleteRepoRaw(k), afterAll: loadRepos },
  ],
});

/** 行内「复制」下拉：HTTP / SSH / 带凭据 HTTPS 三个目标天然成组 */
function repoCloneMenu(anchor, fullName) {
  openMenu(anchor, [
    { label: 'HTTP 克隆地址', icon: 'i-copy', title: '局域网通用', onClick: () => copyRepoCloneFull(fullName, 'http') },
    { label: 'SSH 克隆地址', icon: 'i-copy', onClick: () => copyRepoCloneFull(fullName, 'ssh') },
    { label: '带凭据 HTTPS', icon: 'i-lock', title: '粘贴即用，token 内嵌在地址里', onClick: () => copyRepoCloneFull(fullName, 'cred') },
  ]);
}

/** 行内「更多」菜单：低频操作收进来，行内只留高频动作 */
function repoMoreMenu(anchor, fullName, archived) {
  openMenu(anchor, [
    { label: '打开本机目录', icon: 'i-folder', title: '定位到该仓库在本机的实际目录', onClick: () => openRepoLocal(fullName) },
    { label: '在 Gitea Web 打开', icon: 'i-external', onClick: () => openRepoWeb(fullName) },
    { label: archived ? '取消归档恢复读写' : '编辑（名称 / 描述 / 可见性）', icon: 'i-gear', onClick: () => editRepo(fullName) },
  ]);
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
  $('editRepoTopics').value = Array.isArray(x.topics) ? x.topics.join(', ') : '';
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
  if (!(await askConfirm({
    title: '转移仓库所有权',
    desc: `确认把 ${repoEditTarget} 转移给「${target}」？转移后克隆地址会变成 ${target}/…，所有同事的远程地址都要更新。`,
    okText: '继续转移',
    danger: true,
  }))) return;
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
  const topicsRaw = $('editRepoTopics').value.trim();
  const [owner, repo] = repoEditTarget.split('/');
  const body = {};
  if (newName) body.name = newName;
  body.description = newDesc;
  body.private = isPrivate;
  body.archived = archived; // Gitea EditRepoOption.archived：true 归档（只读）/ false 取消归档
  const r = await window.api.call('PATCH', `/api/v1/repos/${owner}/${repo}`, body);
  if (!r?.ok) {
    return toast('保存失败：' + ((r && r.data && (r.data.message || r.data)) || (r && r.error) || ''), false);
  }
  // topics 整体替换（PUT）；留空 = 不变。全清空需要输入一个空格占位再清——面板内简化为不支持清空到 0 个
  if (topicsRaw) {
    const topics = topicsRaw.split(/[,，]/).map(s => s.trim().toLowerCase()).filter(Boolean);
    const t = await window.api.call('PUT', `/api/v1/repos/${owner}/${repo}/topics`, { topics });
    if (!t?.ok) toast('Topics 更新失败：' + ((t?.data && (t.data.message || '')) || t?.error || ''), false);
  }
  toast(archived ? '仓库已归档（只读）' : '仓库已更新', true);
  closeRepoEdit();
  await loadRepos();
}

async function createRepo() {
  const name = $('newRepoName').value.trim();
  clearFieldErr('newRepoName');
  if (!name) { fieldErr('newRepoName', '请输入仓库名'); return; }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    fieldErr('newRepoName', '仓库名只能用字母 / 数字开头，可含 . _ -（Gitea 命名规则）');
    return;
  }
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
      $('newRepoName').value = '';
      $('newRepoDesc').value = '';
      await loadRepos();
      // 建仓即给克隆地址：自动复制 HTTP 地址到剪贴板，省去再开详情页找复制按钮
      const full = (r.data && (r.data.full_name
        || ((r.data.owner && r.data.owner.login) ? `${r.data.owner.login}/${r.data.name}` : r.data.name))) || name;
      const urls = await window.api.cloneUrls(full);
      if (urls && urls.ok) {
        try { await navigator.clipboard.writeText(urls.http); } catch {}
        toast(`仓库已创建！HTTP 克隆地址已复制到剪贴板：\n${urls.http}`, true);
      } else {
        toast('仓库已创建', true);
      }
    } else {
      toast('失败：' + ((r.data && r.data.message) || r.error || ''), false);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '创建';
  }
}

/** 打开仓库在本机的实际目录（Gitea 裸库，资源管理器定位到该仓库） */
async function openRepoLocal(full) {
  const r = await window.api.repoOpenLocal(full);
  if (r && r.ok) toast('已在资源管理器打开：' + r.path, true);
  else toast((r && r.error) || '打开失败', false);
}

async function delRepo(full) {
  if (!(await askConfirm({
    title: '删除仓库',
    desc: `仓库 ${full} 及其中的代码、Issue、PR 将一并永久删除，此操作不可恢复。`,
    okText: '永久删除',
    danger: true,
    requireText: full,
  }))) return;
  const r = await deleteRepoRaw(full);
  if (r.ok) { toast('已删除', true); await loadRepos(); }
  else toast('删除失败：' + ((r.data && r.data.message) || r.error || ''), false);
}

// ============== 仓库详情下钻（Issue / PR / 分支 / 提交） ==============
let repoDetailFull = '';
let repoDetailTab = 'issues';
// 代码浏览（files tab）状态：当前目录相对路径（''=仓库根）、分支/ref、已拉取的分支名缓存
let repoFilesPath = '';
let repoFilesRef = '';
let repoFilesBranches = [];

/** 打开仓库详情（从列表点「详情」进来） */
async function openRepoDetail(fullName) {
  repoDetailFull = fullName;
  repoDetailTab = 'issues';
  repoFilesPath = '';
  repoFilesRef = '';
  repoFilesBranches = [];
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
    <div id="cc-list-${number}" style="font-size:12px;color:var(--text-soft);line-height:1.7;margin-bottom:8px">加载历史评论…</div>
    <textarea id="cc-input-${number}" rows="2" placeholder="回复…" style="width:100%;box-sizing:border-box;padding:7px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);font-size:13px;resize:vertical"></textarea>
    <div style="margin-top:6px"><button class="btn btn-primary btn-sm" onclick="postIssueComment('${ghEsc(full)}',${number})">发表</button></div>
  </td>`;
  host.after(extra);
  // 拉历史
  const rr = await window.api.call('GET', `/api/v1/repos/${full}/issues/${number}/comments?limit=30`);
  const list = $('cc-list-' + number);
  if (list) {
    const items = rr?.ok ? rr.data : [];
    issueCommentCache = {};
    list.innerHTML = items.length
      ? items.map(c => {
          issueCommentCache[c.id] = c.body || '';
          return `<div style="margin-bottom:4px"><b>${escapeHtml(c.user?.login || '?')}</b>：${escapeHtml(c.body || '')}
            <button class="btn btn-ghost btn-sm" title="编辑评论" onclick="editIssueComment('${ghEsc(full)}',${c.id},${number})">编辑</button>
            <button class="btn btn-danger btn-sm" title="删除评论" onclick="deleteIssueComment('${ghEsc(full)}',${c.id},${number})">删除</button></div>`;
        }).join('')
      : '暂无评论';
  }
}

/** 评论正文缓存（编辑弹窗预填用） */
let issueCommentCache = {};

/** 编辑 Issue 评论（PATCH …/issues/comments/{id}） */
async function editIssueComment(full, commentId, number) {
  const cur = issueCommentCache[commentId] || '';
  const next = await askText({
    title: `编辑评论（${full} #${number}）`,
    desc: '保存后立即生效。',
    defaultValue: cur,
  });
  if (next === null) return;
  const [owner, repo] = full.split('/');
  const r = await window.api.call('PATCH', `/api/v1/repos/${owner}/${repo}/issues/comments/${commentId}`, { body: next });
  if (r?.ok) {
    toast('评论已更新', true);
    issueCommentCache[commentId] = next;
    setRepoDetailTab('issues');
  } else {
    toast('编辑失败：' + ((r?.data && r.data.message) || r?.error || '未知错误'), false);
  }
}

/** 删除 Issue 评论（DELETE …/issues/comments/{id}） */
async function deleteIssueComment(full, commentId, number) {
  if (!(await askConfirm({
    title: '删除评论',
    desc: `删除 ${full} #${number} 的这条评论？此操作不可恢复。`,
    okText: '删除',
    danger: true,
  }))) return;
  const [owner, repo] = full.split('/');
  const r = await window.api.call('DELETE', `/api/v1/repos/${owner}/${repo}/issues/comments/${commentId}`);
  if (r?.ok) {
    toast('评论已删除', true);
    setRepoDetailTab('issues');
  } else {
    toast('删除失败：' + ((r?.data && r.data.message) || r?.error || '未知错误'), false);
  }
}

/** 发评论到某 Issue */
async function postIssueComment(full, number) {
  // 评论面板可同时开多个，输入框 id 带 number 后缀；用全局 $('cc-input')
  // 会取到文档里的第一个面板，把 B 的评论发成 A 的
  const body = $('cc-input-' + number)?.value.trim();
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

/** 编辑 Issue 标题（PATCH issues/{index} {title}，即时生效） */
async function editIssueTitle(full, number) {
  const [owner, repo] = full.split('/');
  const cur = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}/issues/${number}`);
  const next = await askText({
    title: `编辑 Issue #${number} 标题`,
    desc: `仓库：${full}`,
    defaultValue: cur?.data?.title || '',
  });
  if (next === null) return;
  const title = next.trim();
  if (!title) return toast('标题不能为空', false);
  const r = await window.api.call('PATCH', `/api/v1/repos/${owner}/${repo}/issues/${number}`, { title });
  if (r?.ok) {
    toast('标题已更新', true);
    setRepoDetailTab('issues');
  } else {
    toast('编辑失败：' + ((r?.data && (r.data.message || '')) || r?.error || '未知错误'), false);
  }
}

/** 保护分支：POST branch_protections（禁直推，改动必须走 PR）；Gitea 1.22 用 rule_name */
async function protectBranch(full, branch) {
  if (!(await askConfirm({
    title: '保护分支',
    desc: `保护 ${branch} 后禁止直接 push，改动必须通过 PR 合入。`,
    okText: '保护',
  }))) return;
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
  if (!(await askConfirm({
    title: '解除分支保护',
    desc: `解除 ${branch} 的保护后，所有人都能直接 push。`,
    okText: '解除保护',
  }))) return;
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
      if (typeof v !== 'function') return v;
      // insertAdjacentHTML 也是写面：只拦 innerHTML 的话，过期渲染仍能往新 tab 内容里插表单
      if (k === 'insertAdjacentHTML') {
        return (...a) => { if (seq !== repoDetailRenderSeq) return; return v.apply(t, a); };
      }
      // get 必须把原生 DOM 方法绑回真实元素——经代理取出的函数 this 是代理本身，一调用就 Illegal invocation
      return v.bind(t);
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
          <button class="btn btn-primary btn-sm" onclick="createIssueForRepo('${ghEsc(full)}')"><span class="icon i-plus"></span> 提交 Issue</button>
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
            <button class="btn btn-default btn-sm" onclick="openIssueComments('${ghEsc(full)}',${x.number})">评论</button>
            <button class="btn btn-default btn-sm" title="改标题" onclick="editIssueTitle('${ghEsc(full)}',${x.number})">编辑</button>
            <button class="btn btn-default btn-sm" onclick="toggleIssue('${ghEsc(full)}',${x.number})">${x.state === 'open' ? '关闭' : '重开'}</button>
          </td>
        </tr>`).join('')}</tbody></table>`
      : '<div class="empty">该仓库没有 Issue</div>';
    // 列表上方插入新建表单（Gitea 支持 PR 仓库也走 issues 通道，这里只对新仓库开放避免歧义）
    body.insertAdjacentHTML('afterbegin', form);
  } else if (tab === 'pulls') {
    const metaR = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}`);
    const defaultBranch = (metaR?.data?.default_branch) || 'main';
    r = await window.api.call('GET', api + 'pulls?state=all&limit=50');
    if (!r?.ok) {
      // 空仓库 pulls 返回 404「The target couldn't be found」，给友好提示而非「加载失败」
      const msg = (r?.data?.message) || r?.error || '';
      body.innerHTML = /couldn't be found|empty/i.test(msg)
        ? '<div class="empty">空仓库——还没有可发起 PR 的分支</div>'
        : `<div class="empty">加载失败：${escapeHtml(msg)}</div>`;
      return;
    }
    const list = r.data || [];
    const prForm = `
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px;max-width:640px">
        <input id="newPrHead" placeholder="源分支（例如 feature-x）" style="box-sizing:border-box;padding:7px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);font-size:13px" />
        <input id="newPrBase" value="${escapeHtml(defaultBranch)}" placeholder="目标分支" style="box-sizing:border-box;padding:7px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);font-size:13px" />
        <input id="newPrTitle" placeholder="PR 标题" style="grid-column:1/-1;box-sizing:border-box;padding:7px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);font-size:13px" />
        <div style="grid-column:1/-1;display:flex;gap:8px;align-items:center">
          <button class="btn btn-primary btn-sm" onclick="repoCreatePr('${ghEsc(full)}')"><span class="icon i-plus"></span> 新建 PR</button>
          <span id="newPrMsg" style="font-size:12px;color:var(--text-mute)"></span>
        </div>
      </div><hr class="gh-sep" />`;
    body.innerHTML = prForm + (list.length ? `<table><thead><tr><th>#</th><th>标题</th><th>状态</th><th>提交者</th><th>操作</th></tr></thead>
      <tbody>${list.map(x => `
        <tr>
          <td>${x.number}</td>
          <td><strong>${escapeHtml(x.title)}</strong></td>
          <td>${x.merged ? '<span class="pill ok">已合并</span>'
            : x.state === 'open' ? '<span class="pill ok">开放</span>' : '<span class="pill">已关闭</span>'}</td>
          <td>${escapeHtml(x.user?.login || '-')}</td>
          <td style="white-space:nowrap">${x.state === 'open' ? `
            <button class="btn btn-primary btn-sm" title="合并到目标分支" onclick="repoMergePr('${ghEsc(full)}',${x.number})">合并</button>
            <button class="btn btn-default btn-sm" onclick="toggleIssue('${ghEsc(full)}',${x.number})">关闭</button>` : ''}</td>
        </tr>`).join('')}</tbody></table>`
      : '<div class="empty">该仓库没有 PR</div>');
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
        <button class="btn btn-primary btn-sm" onclick="repoBranchCreate('${ghEsc(full)}')"><span class="icon i-plus"></span> 新建分支</button>
      </div>` + (list.length ? `<table><thead><tr><th>分支</th><th>保护状态</th><th>HEAD 提交</th><th>操作</th></tr></thead>
      <tbody>${list.map(x => `
        <tr>
          <td><code>${escapeHtml(x.name)}</code>${x.name === defaultBranch ? ' <span class="pill ok">默认</span>' : ''}</td>
          <td>${x.protected ? '<span class="pill warn">受保护（禁直推）</span>' : '<span class="pill">未保护</span>'}</td>
          <td>${escapeHtml((x.commit?.message || '').split('\n')[0].slice(0, 60))}</td>
          <td style="white-space:nowrap">
            ${x.protected
              ? `<button class="btn btn-default btn-sm" onclick="unprotectBranch('${ghEsc(full)}','${ghEsc(x.name)}')">解除保护</button>`
              : `<button class="btn btn-default btn-sm" title="禁止直接 push，改动必须走 PR" onclick="protectBranch('${ghEsc(full)}','${ghEsc(x.name)}')">保护</button>`}
            ${x.name !== defaultBranch
              ? `<button class="btn btn-default btn-sm" title="把仓库默认分支切到该分支" onclick="repoSetDefault('${ghEsc(full)}','${ghEsc(x.name)}')">设为默认</button>
                 <button class="btn btn-danger btn-sm" onclick="repoBranchDelete('${ghEsc(full)}','${ghEsc(x.name)}')">删除</button>`
              : ''}
          </td>
        </tr>`).join('')}</tbody></table>
      ${protRules.length && !list.some(b => b.protected) ? '<p class="gh-hint" style="margin-top:8px">存在保护规则但列表里没有受保护分支（规则可能是通配的），到 Gitea Web 后台可查看完整规则。</p>' : ''}`
      : '<div class="empty">该仓库还没有分支</div>');
  } else if (tab === 'commits') {
    r = await window.api.call('GET', api + 'commits?limit=30');
    if (!r?.ok) {
      // 空仓库 Gitea 返回 409「Git Repository is empty」，给友好提示而非「加载失败」
      const msg = (r?.data?.message) || r?.error || '';
      body.innerHTML = /empty/i.test(msg)
        ? '<div class="empty">空仓库——还没有任何提交</div>'
        : `<div class="empty">加载失败：${escapeHtml(msg)}</div>`;
      return;
    }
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
      // 同步间隔可改（PATCH repo mirror_interval），下拉按当前值就近选中
      const intervals = ['10m', '30m', '1h', '6h', '8h', '24h'];
      const cur = String(m.mirror_interval || '').replace(/0s$/, '').replace(/(\d+)h0m$/, '$1h');
      const sel = `<select id="pullIntervalSel" onchange="repoSetMirrorInterval('${ghEsc(full)}', this.value)">` +
        intervals.map(v => `<option value="${v}" ${cur === v ? 'selected' : ''}>每 ${v}</option>`).join('') +
        `</select>`;
      html += `<div class="gh-hint" style="margin:0 0 8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">拉取镜像：同步间隔 ${sel}` +
        (m.mirror_updated ? `，最近同步 ${fmtDate(new Date(m.mirror_updated))}` : '') + `</div>
        <button class="btn btn-primary btn-sm" onclick="repoPullSync('${ghEsc(full)}')"><span class="icon i-restart"></span> 立即同步（从远端拉取最新）</button>
        <p class="gh-hint" style="margin:8px 0 0">同步会把远端仓库的新提交拉进内网；推送方向在下方推送镜像里配置。</p>
        <hr class="gh-sep" />`;
    } else {
      html += `<div class="gh-hint" style="margin:0 0 8px">本仓库不是拉取镜像。到「GitHub 镜像」页添加拉取镜像后，这里会出现一键同步。</div><hr class="gh-sep" />`;
    }
    const pr = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}/push_mirrors`);
    const pushList = pr?.ok ? (pr.data || []) : [];
    repoDetailPushMirrors = pushList;
    const pushAddForm = `
      <div class="gh-toolbar" style="margin:0 0 10px;align-items:center;flex-wrap:wrap;gap:8px">
        <input id="newPushMirrorAddr" placeholder="目标地址 https://host/you/repo.git" style="width:320px" />
        <input id="newPushMirrorInt" value="${escapeHtml(config.githubPushMirrorInterval || '8h')}" style="width:70px" title="同步间隔，如 8h" />
        <button class="btn btn-primary btn-sm" onclick="repoPushMirrorAdd('${ghEsc(full)}')"><span class="icon i-plus"></span> 添加推送镜像</button>
        <span class="gh-hint" style="margin:0">目标带凭据请写进地址（https://user:pass@host/…）；本仓库不是拉取镜像时也可单独推送备份。</span>
      </div>`;
    html += `<h3 style="font-size:14px;margin:4px 0 8px">推送镜像（内网 → 远端）</h3>` +
      pushAddForm +
      (pushList.length
        ? `<button class="btn btn-primary btn-sm" style="margin-bottom:8px" onclick="repoPushMirrorSync('${ghEsc(full)}')"><span class="icon i-restart"></span> 全部立即推送</button>
           <table><thead><tr><th>名称</th><th>远端地址</th><th>间隔</th><th>最近推送</th><th>操作</th></tr></thead><tbody>${pushList.map(x => `
             <tr>
               <td><code>${escapeHtml(x.remote_name || '-')}</code></td>
               <td><code style="font-size:12px">${escapeHtml(String(x.remote_address || '').replace(/\/\/[^@/]+:[^@]+@/, '//***@'))}</code></td>
               <td>${escapeHtml(String(x.interval || '-').replace(/0s$/, ''))}</td>
               <td>${x.last_update && !x.last_update.startsWith('0001') ? fmtDate(new Date(x.last_update)) : '—'}</td>
               <td style="white-space:nowrap">
                 <button class="btn btn-default btn-sm" title="改远端地址 / 同步间隔" onclick="editPushMirror('${ghEsc(full)}','${ghEsc(x.remote_name || '')}')">编辑</button>
                 <button class="btn btn-danger btn-sm" onclick="repoPushMirrorDelete('${ghEsc(full)}','${ghEsc(x.remote_name || '')}')">删除</button>
               </td>
             </tr>`).join('')}</tbody></table>`
        : '<div class="empty">还没有推送镜像 —— 用上方表单添加</div>');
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
          <td style="white-space:nowrap">
            <button class="btn btn-default btn-sm" title="向目标 URL 发送测试事件" onclick="repoHookTest('${ghEsc(full)}',${x.id})">测试</button>
            <button class="btn btn-default btn-sm" onclick="repoHookToggle('${ghEsc(full)}',${x.id},${x.active ? 1 : 0})">${x.active ? '停用' : '启用'}</button>
            <button class="btn btn-danger btn-sm" onclick="repoHookDelete('${ghEsc(full)}',${x.id})">删除</button>
          </td>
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
      <button class="btn btn-primary btn-sm" onclick="repoHookAdd('${ghEsc(full)}')"><span class="icon i-plus"></span> 添加 Webhook</button>
      <p class="gh-hint" style="margin:8px 0 0">推送的是 Gitea 标准事件负载（application/json）；对端可用 Secret 做 HMAC 校验。</p>`;
  } else if (tab === 'releases') {
    // Release 列表 + 新建表单。附件下载走 openReleaseAsset（api:call 带不了二进制）。
    const r = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}/releases`);
    if (!r?.ok) { body.innerHTML = `<div class="empty">加载失败：${escapeHtml((r?.data?.message) || r?.error || '')}</div>`; return; }
    const list = Array.isArray(r.data) ? r.data : [];
    const rows = list.length ? `<table><thead><tr><th>标签</th><th>名称</th><th>说明</th><th>创建时间</th><th>附件</th><th>操作</th></tr></thead>
      <tbody>${list.map(x => {
        const assets = (x.assets || []).map(a =>
          `<button class="btn btn-default btn-sm" title="下载附件" onclick="openReleaseAsset('${ghEsc(full)}',${x.id},${a.id})">${escapeHtml(a.name)}（${fmtSize(a.size)}）</button>`).join(' ');
        return `
        <tr>
          <td><code>${escapeHtml(x.tag_name || '-')}</code>${x.draft ? ' <span class="pill warn">草稿</span>' : ''}${x.prerelease ? ' <span class="pill">预发布</span>' : ''}</td>
          <td><strong>${escapeHtml(x.name || x.tag_name || '-')}</strong></td>
          <td style="max-width:260px"><div class="gh-desc">${escapeHtml((x.body || '').split('\n')[0].slice(0, 120))}</div></td>
          <td>${x.created_at ? fmtDate(new Date(x.created_at)) : '—'}</td>
          <td>${assets || '—'}</td>
          <td style="white-space:nowrap">
            <button class="btn btn-default btn-sm" onclick="editRelease('${ghEsc(full)}',${x.id})">编辑</button>
            <button class="btn btn-danger btn-sm" onclick="deleteRelease('${ghEsc(full)}',${x.id},'${ghEsc(x.tag_name || '')}')">删除</button>
          </td>
        </tr>`;
      }).join('')}</tbody></table>`
      : '<div class="empty">该仓库还没有 Release</div>';
    const form = `<div style="display:grid;grid-template-columns:1fr;gap:8px;margin-bottom:12px;max-width:640px">
      <div class="form-row"><label>标签名 *</label><input id="newRelTag" placeholder="例如：v1.0.0" /></div>
      <div class="form-row"><label>名称</label><input id="newRelName" placeholder="留空则用标签名" /></div>
      <div class="form-row"><label>说明（Markdown）</label><textarea id="newRelBody" rows="4" placeholder="本次发布改了什么"></textarea></div>
      <div><button class="btn btn-primary btn-sm" onclick="createRelease('${ghEsc(full)}')"><span class="icon i-plus"></span> 新建 Release</button>
      <span class="gh-hint" id="newRelMsg" style="margin:0"></span></div>
    </div>`;
    body.innerHTML = `<h3 style="font-size:14px;margin:4px 0 8px">Release 列表</h3>${rows}<hr class="gh-sep" />`;
    // 列表上方插入新建表单（与 Issue tab 同款：innerHTML 放表格，表单 afterbegin 插入）
    body.insertAdjacentHTML('afterbegin', form);
  } else if (tab === 'files') {
    // 代码浏览：只用 contents/{path}?ref=（git/trees 在本实例返回 500，不可靠）。
    // 返回数组 = 目录；返回对象 = 单文件（Gitea 对文件路径回文件元数据 + base64 content）。
    const metaR = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}`);
    const defaultBranch = (metaR?.data?.default_branch) || 'main';
    const ref = repoFilesRef || defaultBranch;
    const encPath = repoFilesPath.split('/').filter(Boolean).map(encodeURIComponent).join('/');
    const r = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}/contents/${encPath}?ref=${encodeURIComponent(ref)}`);
    if (!r?.ok) {
      // 空仓库 contents 可能返回 409/404（Git Repository is empty / object does not exist）
      const msg = (r?.data?.message) || r?.error || '';
      body.innerHTML = /empty|does not exist/i.test(msg)
        ? '<div class="empty">空仓库——还没有任何文件</div>'
        : `<div class="empty">加载失败：${escapeHtml(msg)}</div>`;
      return;
    }
    if (!Array.isArray(r.data)) { openFileViewer(full, ref, repoFilesPath, r.data); return; }
    const entries = r.data;
    if (!entries.length) {
      // 根目录为空 = 空仓库；子目录为空 = 空目录
      const isEmptyRepo = !repoFilesPath;
      body.innerHTML = `<div class="empty">${isEmptyRepo ? '空仓库——还没有任何文件' : '空目录'}</div>`;
      return;
    }
    const sorted = entries.slice().sort((a, b) => (a.type === b.type ? String(a.name).localeCompare(String(b.name)) : a.type === 'dir' ? -1 : 1));
    const crumbs = renderFileCrumbs(full, ref, repoFilesPath);
    body.innerHTML = `
      <div class="gh-toolbar" style="margin:0 0 10px;align-items:center;flex-wrap:wrap;gap:8px">
        <select id="repoFilesRef" onchange="repoFilesSetRef(this.value)" title="切换分支"></select>
        <input id="repoFilesFilter" placeholder="在当前目录内过滤…" style="width:200px" oninput="repoFilesFilterRows()" />
        <span class="gh-hint">${escapeHtml(ref)}</span>
      </div>
      <div id="repoFilesCrumbs" style="margin-bottom:8px;font-size:13px">${crumbs}</div>
      <table id="repoFilesTable"><thead><tr><th>名称</th><th>类型</th><th>大小</th></tr></thead>
      <tbody>${sorted.map(x => `
        <tr data-name="${escapeHtml(x.name)}" data-type="${x.type}">
          <td><a href="javascript:void(0)" onclick="repoFilesOpen('${ghEsc(full)}','${ghEsc(ref)}','${ghEsc(x.path)}','${x.type}')">
            <span class="icon ${x.type === 'dir' ? 'i-folder' : 'i-repo'}"></span> ${escapeHtml(x.name)}</a></td>
          <td>${x.type === 'dir' ? '目录' : '文件'}</td>
          <td>${x.type === 'file' ? fmtSize(x.size) : '—'}</td>
        </tr>`).join('')}</tbody></table>
      ${sorted.length ? '' : '<div class="empty">空目录</div>'}`;
    // ref 下拉：懒加载一次分支列表
    if (!repoFilesBranches.length) {
      const br = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}/branches?limit=100`);
      repoFilesBranches = br?.ok ? (br.data || []).map(b => b.name).filter(Boolean) : [defaultBranch];
    }
    const refSel = $('repoFilesRef');
    if (refSel) refSel.innerHTML = repoFilesBranches.map(b =>
      `<option value="${escapeHtml(b)}" ${b === ref ? 'selected' : ''}>${escapeHtml(b)}</option>`).join('');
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

/** 新建 PR（POST …/pulls）：源分支 → 目标分支 */
async function repoCreatePr(fullName) {
  const [owner, repo] = fullName.split('/');
  const head = $('newPrHead')?.value.trim();
  const base = $('newPrBase')?.value.trim();
  const title = $('newPrTitle')?.value.trim();
  const msg = $('newPrMsg');
  const fail = (t) => { if (msg) { msg.textContent = t; msg.style.color = 'var(--danger)'; } toast(t, false); };
  if (!head || !base || !title) return fail('源分支 / 目标分支 / 标题都要填');
  if (msg) { msg.textContent = '提交中…'; msg.style.color = 'var(--text-mute)'; }
  const r = await window.api.call('POST', `/api/v1/repos/${owner}/${repo}/pulls`, { head, base, title });
  if (r?.ok) {
    toast(`PR #${r.data?.number ?? ''} 已创建`, true);
    setRepoDetailTab('pulls');
  } else {
    fail('创建失败：' + ((r?.data && (r.data.message || '')) || r?.error || '未知错误'));
  }
}

/** 合并 PR（POST …/pulls/{index}/merge，默认 merge 方式） */
async function repoMergePr(fullName, number) {
  if (!(await askConfirm({
    title: '合并 PR',
    desc: `合并 PR #${number}？合并后源分支的提交进入目标分支。`,
    okText: '合并',
  }))) return;
  const [owner, repo] = fullName.split('/');
  const r = await window.api.call('POST', `/api/v1/repos/${owner}/${repo}/pulls/${number}/merge`, { Do: 'merge' });
  if (r?.ok) {
    toast(`PR #${number} 已合并`, true);
    setRepoDetailTab('pulls');
  } else {
    toast('合并失败：' + ((r?.data && (r.data.message || '')) || r?.error || '未知错误'), false);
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
  if (!(await askConfirm({
    title: '删除分支',
    desc: `删除分支 ${branch}？未合并的提交将不可通过该分支访问（分支可重建，提交对象短期内仍在）。`,
    okText: '删除',
    danger: true,
  }))) return;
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
  if (!(await askConfirm({
    title: '切换默认分支',
    desc: `把 ${fullName} 的默认分支切到「${branch}」？克隆和 Issue 列表默认都会指向新分支（克隆地址本身不变）。`,
    okText: '切换',
  }))) return;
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
  if (!(await askConfirm({
    title: '删除推送镜像',
    desc: `删除推送镜像「${remoteName}」？只删除推送配置，内网仓库与远端仓库本身不受影响。`,
    okText: '删除',
  }))) return;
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
  if (!(await askConfirm({
    title: '删除 Webhook',
    desc: `删除这条 Webhook（#${id}）？对端将不再收到事件。`,
    okText: '删除',
  }))) return;
  const [owner, repo] = fullName.split('/');
  const r = await window.api.call('DELETE', `/api/v1/repos/${owner}/${repo}/hooks/${id}`);
  if (r?.ok) {
    toast('Webhook 已删除', true);
    setRepoDetailTab('hooks');
  } else {
    toast('删除失败：' + ((r?.data?.message) || r?.error || ''), false);
  }
}

/** 测试仓库 Webhook：向目标 URL 投递一条测试事件（POST …/hooks/{id}/test） */
async function repoHookTest(fullName, id) {
  const [owner, repo] = fullName.split('/');
  const r = await window.api.call('POST', `/api/v1/repos/${owner}/${repo}/hooks/${id}/test`);
  if (r?.ok) toast('测试事件已投递，到对端确认是否收到', true);
  else toast('测试失败：' + ((r?.data?.message) || r?.error || ''), false);
}

/** 启用 / 停用仓库 Webhook（PATCH …/hooks/{id} {active}），即时生效 */
async function repoHookToggle(fullName, id, active) {
  const [owner, repo] = fullName.split('/');
  const r = await window.api.call('PATCH', `/api/v1/repos/${owner}/${repo}/hooks/${id}`, { active: !active });
  if (r?.ok) {
    toast(!active ? 'Webhook 已启用' : 'Webhook 已停用', true);
    setRepoDetailTab('hooks');
  } else {
    toast('操作失败：' + ((r?.data?.message) || r?.error || ''), false);
  }
}

// ============== Release 管理 ==============

/** 新建 Release（POST releases，body 带 tag_name；名称留空则用标签名） */
async function createRelease(full) {
  const [owner, repo] = full.split('/');
  const tag = $('newRelTag').value.trim();
  const msg = $('newRelMsg');
  if (!tag) { if (msg) msg.textContent = '请填写标签名'; return; }
  const r = await window.api.call('POST', `/api/v1/repos/${owner}/${repo}/releases`, {
    tag_name: tag,
    name: $('newRelName').value.trim() || tag,
    body: $('newRelBody').value,
    draft: false,
    prerelease: false,
  });
  if (r?.ok) {
    toast('Release 已创建', true);
    setRepoDetailTab('releases');
  } else {
    const err = (r?.data?.message) || r?.error || '';
    if (msg) msg.textContent = '创建失败：' + err;
    toast('创建失败：' + err, false);
  }
}

/** 编辑 Release：用 askText 改名称 + 说明（v1 简化，body 长文本走这里够用） */
async function editRelease(full, id) {
  const [owner, repo] = full.split('/');
  const cur = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}/releases/${id}`);
  if (!cur?.ok) return toast('读取 Release 失败', false);
  const rel = cur.data || {};
  const name = await askText({ title: '编辑 Release 名称', defaultValue: rel.name || '', placeholder: 'Release 名称' });
  if (name === null) return;
  const body = await askText({ title: '编辑 Release 说明（Markdown）', defaultValue: rel.body || '', placeholder: '本次发布改了什么' });
  if (body === null) return;
  const r = await window.api.call('PATCH', `/api/v1/repos/${owner}/${repo}/releases/${id}`, {
    name: name.trim() || rel.tag_name,
    body,
  });
  if (r?.ok) { toast('Release 已更新', true); setRepoDetailTab('releases'); }
  else toast('更新失败：' + ((r?.data?.message) || r?.error || ''), false);
}

/** 删除 Release（含附件，不可恢复）。requireText 输标签名防误删。 */
async function deleteRelease(full, id, tag) {
  if (!(await askConfirm({
    title: '删除 Release',
    desc: `删除 ${full} 的 Release ${tag}？附件一并删除，不可恢复。`,
    okText: '永久删除',
    danger: true,
    requireText: tag,
  }))) return;
  const [owner, repo] = full.split('/');
  const r = await window.api.call('DELETE', `/api/v1/repos/${owner}/${repo}/releases/${id}`);
  if (r?.ok) { toast('Release 已删除', true); setRepoDetailTab('releases'); }
  else toast('删除失败：' + ((r?.data?.message) || r?.error || ''), false);
}

/** 下载 Release 附件（走 release:openAsset IPC，主进程改写回环地址后交系统浏览器） */
async function openReleaseAsset(full, releaseId, assetId) {
  const r = await window.api.openReleaseAsset(full, assetId);
  if (!r?.ok) toast('下载失败：' + (r?.error || ''), false);
}

// ============== 代码浏览（files tab） ==============

/** 切分支：重置到该分支根目录并重渲染 */
function repoFilesSetRef(v) {
  repoFilesRef = v;
  repoFilesPath = '';
  setRepoDetailTab('files');
}

/** 当前目录内过滤（纯 DOM，不重渲染） */
function repoFilesFilterRows() {
  const q = ($('repoFilesFilter')?.value || '').toLowerCase();
  document.querySelectorAll('#repoFilesTable tbody tr').forEach(tr => {
    tr.style.display = (tr.dataset.name || '').toLowerCase().includes(q) ? '' : 'none';
  });
}

/** 防目录穿越：path 任一段是 .. 就拒绝 */
function repoFilesSafe(path) {
  return !String(path).split('/').some(seg => seg === '..');
}

/** 打开目录 / 文件。目录 → 更新 path 重渲染；文件 → 取内容进查看器。 */
async function repoFilesOpen(full, ref, path, type) {
  if (!repoFilesSafe(path)) return toast('非法路径', false);
  repoFilesRef = ref;
  if (type === 'dir') { repoFilesPath = path; setRepoDetailTab('files'); return; }
  const [owner, repo] = full.split('/');
  const encPath = path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  const r = await window.api.call('GET', `/api/v1/repos/${owner}/${repo}/contents/${encPath}?ref=${encodeURIComponent(ref)}`);
  if (!r?.ok) return toast('读取失败：' + ((r?.data?.message) || r?.error || ''), false);
  openFileViewer(full, ref, path, r.data);
}

/** 文件查看器：文本文件 base64 解码进 <pre>；二进制 / 超大文件给兜底文案。 */
function openFileViewer(full, ref, path, entry) {
  const bodyEl = $('repoDetailBody');
  if (!bodyEl) return;
  const hasContent = !!entry.content;
  let text = '';
  if (hasContent) {
    try { text = atob(entry.content.replace(/\s/g, '')); }
    catch { text = '（内容解码失败）'; }
  }
  const parent = path.split('/').slice(0, -1).join('/');
  const escParent = ghEsc(parent);
  bodyEl.innerHTML = `
    <div class="gh-toolbar" style="margin:0 0 8px;align-items:center;flex-wrap:wrap;gap:8px">
      <button class="btn btn-ghost btn-sm" onclick="repoFilesPath='${escParent}';setRepoDetailTab('files')">
        <span class="icon i-external"></span> 返回目录</button>
      <code>${escapeHtml(path)}</code>
      <span class="gh-hint">${fmtSize(entry.size)} · ${escapeHtml(ref)}</span>
      <button class="btn btn-default btn-sm" onclick="openRepoWeb('${ghEsc(full)}')"><span class="icon i-external"></span> 在 Gitea 打开</button>
    </div>
    ${hasContent
      ? `<pre style="max-height:60vh;overflow:auto;background:var(--bg);border:1px solid var(--border);border-radius:6px;padding:10px;font-size:12px;white-space:pre-wrap">${escapeHtml(text)}</pre>`
      : '<div class="empty">文件过大或为二进制，请在 Gitea Web 查看。</div>'}`;
}

/** 面包屑：仓库根 / dir / subdir，每段可点回上级 */
function renderFileCrumbs(full, ref, path) {
  const segs = String(path).split('/').filter(Boolean);
  const parts = [`<a href="javascript:void(0)" onclick="repoFilesPath='';setRepoDetailTab('files')">${escapeHtml(full)}</a>`];
  let acc = '';
  segs.forEach(s => {
    acc = acc ? acc + '/' + s : s;
    const escAcc = ghEsc(acc);
    parts.push(`<a href="javascript:void(0)" onclick="repoFilesPath='${escAcc}';setRepoDetailTab('files')">${escapeHtml(s)}</a>`);
  });
  return parts.join(' / ');
}

// ============== 软件包（Packages，owner 级） ==============
let pkgOwnersLoaded = false;

/** 加载软件包列表。owner 下拉懒加载一次（admin/users + config.adminUser 兜底）。 */
async function loadPackages() {
  const sel = $('pkgOwnerSel');
  const body = $('pkgBody');
  if (!sel || !body) return;
  if (!pkgOwnersLoaded) {
    const u = await window.api.call('GET', '/api/v1/admin/users?limit=100');
    const owners = u?.ok ? (u.data || []).map(x => x.login).filter(Boolean) : [];
    const admin = config?.adminUser || 'gitadmin';
    if (!owners.includes(admin)) owners.unshift(admin);
    sel.innerHTML = owners.map(o => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('');
    pkgOwnersLoaded = true;
  }
  const owner = sel.value;
  if (!owner) { body.innerHTML = '<div class="empty">没有可选的 owner</div>'; return; }
  const type = $('pkgTypeSel')?.value || '';
  const q = type ? `?type=${encodeURIComponent(type)}&limit=100` : '?limit=100';
  const r = await window.api.call('GET', `/api/v1/packages/${encodeURIComponent(owner)}${q}`);
  const list = r?.ok ? (r.data || []) : [];
  if (!r?.ok) { body.innerHTML = `<div class="empty">加载失败：${escapeHtml((r?.data?.message) || r?.error || '')}</div>`; return; }
  body.innerHTML = list.length ? `<table><thead><tr><th>类型</th><th>包名</th><th>版本</th><th>大小</th><th>创建时间</th><th>操作</th></tr></thead>
    <tbody>${list.map(x => `
      <tr>
        <td><span class="pill">${escapeHtml(x.type || '-')}</span></td>
        <td><code>${escapeHtml(x.name || '-')}</code></td>
        <td><code>${escapeHtml(x.version || '-')}</code></td>
        <td>${fmtSize(x.size)}</td>
        <td>${x.created_at ? fmtDate(new Date(x.created_at)) : '—'}</td>
        <td><button class="btn btn-danger btn-sm" onclick="deletePackage('${ghEsc(owner)}','${ghEsc(x.type)}','${ghEsc(x.name)}','${ghEsc(x.version)}')">删除</button></td>
      </tr>`).join('')}</tbody></table>`
    : '<div class="empty">该 owner 没有软件包</div>';
  const msg = $('pkgMsg');
  if (msg) msg.textContent = `共 ${list.length} 个版本`;
}

/** 删除某个包版本（owner/type/name/version 四段；requireText 输 version 防误删）。 */
async function deletePackage(owner, type, name, version) {
  if (!(await askConfirm({
    title: '删除软件包版本',
    desc: `删除 ${owner} 的 ${type} 包 ${name}@${version}？此操作不可恢复。`,
    okText: '永久删除',
    danger: true,
    requireText: version,
  }))) return;
  const r = await window.api.call('DELETE',
    `/api/v1/packages/${encodeURIComponent(owner)}/${encodeURIComponent(type)}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`);
  if (r?.ok) { toast('已删除', true); loadPackages(); }
  else toast('删除失败：' + ((r?.data?.message) || r?.error || ''), false);
}

// ============== 拉取 / 推送镜像编辑 ==============

/** 镜像 tab 的推送镜像缓存（编辑弹窗预填用） */
let repoDetailPushMirrors = [];

/** 改拉取镜像同步间隔（PATCH repo mirror_interval，保存后立即生效） */
async function repoSetMirrorInterval(fullName, interval) {
  const [owner, repo] = fullName.split('/');
  const r = await window.api.call('PATCH', `/api/v1/repos/${owner}/${repo}`, { mirror_interval: interval });
  if (r?.ok) toast(`拉取镜像同步间隔已改为每 ${interval}`, true);
  else {
    toast('修改失败：' + ((r?.data?.message) || r?.error || ''), false);
    setRepoDetailTab('mirrors'); // 回滚下拉显示
  }
}

/** 详情页添加推送镜像（POST push_mirrors，目标地址可带凭据） */
async function repoPushMirrorAdd(fullName) {
  const [owner, repo] = fullName.split('/');
  const addr = $('newPushMirrorAddr')?.value.trim();
  const interval = ($('newPushMirrorInt')?.value.trim() || '8h');
  if (!addr) return toast('请填写目标地址', false);
  if (!/^https?:\/\/|^git@/.test(addr)) return toast('目标地址需以 http(s):// 或 git@ 开头', false);
  const r = await window.api.call('POST', `/api/v1/repos/${owner}/${repo}/push_mirrors`, {
    remote_address: addr, interval, sync_on_commit: true, push_update: true
  });
  if (r?.ok) {
    toast('推送镜像已添加，提交后自动同步', true);
    setRepoDetailTab('mirrors');
  } else {
    toast('添加失败：' + ((r?.data && (r.data.message || '')) || r?.error || '未知错误'), false);
  }
}

/** 编辑推送镜像：远端地址（留掩码不变 = 只改间隔）+ 同步间隔 */
async function editPushMirror(fullName, remoteName) {
  const [owner, repo] = fullName.split('/');
  const cur = repoDetailPushMirrors.find(x => x.remote_name === remoteName);
  if (!cur) return toast('找不到该推送镜像，请刷新后重试', false);
  const masked = String(cur.remote_address || '').replace(/\/\/[^@/]+:[^@]+@/, '//***@');
  const addr = await askText({
    title: `编辑推送镜像 ${remoteName}`,
    desc: '远端地址（带凭据部分显示为 ***，保持原样 = 不修改凭据；改地址时请填写完整含凭据的新地址）：',
    defaultValue: masked,
    placeholder: 'https://github.com/you/repo.git',
  });
  if (addr === null) return;
  const curInterval = String(cur.interval || '8h').replace(/0s$/, '').replace(/(\d+)h0m$/, '$1h');
  const interval = await askText({
    title: '推送间隔',
    desc: 'Gitea 时长格式：30m / 1h / 8h / 24h 等。',
    defaultValue: curInterval,
    placeholder: '8h',
  });
  if (interval === null) return;
  const body = { interval: interval.trim() || '8h' };
  if (addr.trim() && addr.trim() !== masked) body.remote_address = addr.trim(); // 掩码未动 = 保留原凭据
  const r = await window.api.call('PATCH', `/api/v1/repos/${owner}/${repo}/push_mirrors/${encodeURIComponent(remoteName)}`, body);
  if (r?.ok) {
    toast('推送镜像已更新', true);
    setRepoDetailTab('mirrors');
  } else {
    toast('更新失败：' + ((r?.data?.message) || r?.error || ''), false);
  }
}

// ============== Issue / PR 全局面板 ==============
let globalIssues = [];
let globalIssuesWhy = ''; // 空表时给用户的原因（服务未启动 / 没仓库 / 旧版聚合为空）

// 三分类来源：local（内网 Gitea）/ github / gitee。GitHub/Gitee 需先选仓库再抓该仓库的 Issue/PR。
let issueSource = 'local';
let pullSource = 'local';

// 来源徽章（Issue/PR 页仓库列前缀，区分数据来自哪个端）
function sourceBadge(source) {
  if (source === 'github') return '<span class="pill">GitHub</span> ';
  if (source === 'gitee') return '<span class="pill rec">Gitee</span> ';
  return '<span class="pill ok">本地</span> ';
}

// Gitea 1.22 没有全局 /api/v1/issues（1.23+ 才有）：先探测一次，
// 不可用就按仓库逐个聚合，两种后端都能出数据
let globalIssuesApi = null;
async function supportsGlobalIssues() {
  if (globalIssuesApi !== null) return globalIssuesApi;
  const r = await window.api.call('GET', '/api/v1/issues?state=open&limit=1');
  // 只在探测成功时缓存：服务没起时拿到 ok:false 就永久缓存 false，
  // 之后服务起来也只好走旧版按仓库聚合（30 仓 × 多态 = 几十次串行 IPC）
  if (r && r.ok) globalIssuesApi = true;
  return globalIssuesApi === true;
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

/** 限量并发：把「N 个请求串行 await」压平，又不对 Gitea 打出过高并发 */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

// 按仓库聚合 Issue（旧版 Gitea 回退路径）；states = ['open'] / ['closed'] / 两者
async function listAllIssuesByStates(states) {
  const reposR = await window.api.call('GET', '/api/v1/repos/search?limit=50');
  const repos = ((reposR?.ok ? reposR.data?.data : []) || []).slice(0, 30);
  const out = [];
  // 30 仓 × 2 态串行 = 60 次 IPC；并发 6 把排队压平
  await mapLimit(repos, 6, async (x) => {
    for (const st of states) {
      const r = await window.api.call('GET', `/api/v1/repos/${x.owner?.login}/${x.name}/issues?state=${st}&limit=30`);
      const raw = r?.ok ? (Array.isArray(r.data) ? r.data : (r.data?.data || [])) : [];
      for (const it of raw) out.push({ ...it, repo: { full_name: x.full_name } });
    }
  });
  return out;
}

async function loadGlobalIssues() {
  const state = $('issueState').value; // all / open / closed
  let list = [];
  if (issueSource === 'github' || issueSource === 'gitee') {
    // GitHub / Gitee：按选中的仓库抓该仓库的 Issue（避免全账号 N 次请求）
    const fullName = $('issueRepo')?.value || '';
    if (!fullName) { globalIssues = []; globalIssuesWhy = '请先在上方选择一个仓库'; renderGlobalIssues(); return; }
    const api = issueSource === 'github' ? window.api.githubIssues : window.api.giteeIssues;
    const r = await api({ fullName, state });
    if (r && r.ok) { globalIssues = r.issues || []; globalIssuesWhy = ''; }
    else { globalIssues = []; globalIssuesWhy = (r && r.error) || '抓取失败'; }
    renderGlobalIssues();
    return;
  }
  if (await supportsGlobalIssues()) {
    const r = await window.api.call('GET', `/api/v1/issues?state=${state === 'all' ? 'all' : state}&limit=50`);
    list = (r?.ok ? (r.data?.data || []) : []).map(x => ({ ...x, source: 'local' }));
  } else {
    // 旧版（1.22）无全局端点：聚合所有仓库（open/closed 分开拉）
    const states = state === 'all' ? ['open', 'closed'] : [state];
    list = (await listAllIssuesByStates(states)).map(x => ({ ...x, source: 'local' }));
    if (state !== 'all') list = list.filter(x => x.state === state);
  }
  globalIssues = list;
  globalIssuesWhy = list.length ? '' : await emptyListReason('Issue', { needsRepo: !globalIssuesApi, legacy: !globalIssuesApi });
  renderGlobalIssues();
}

/** 切换 Issue 来源标签：本地库 / GitHub / Gitee */
async function setIssueSourceTab(source) {
  issueSource = source;
  document.querySelectorAll('#issueSourceTabs .gh-tab')
    .forEach(b => b.classList.toggle('active', b.dataset.source === source));
  // GitHub / Gitee 需要先选仓库；本地库查全部内网仓库
  $('issueRepoWrap').style.display = (source === 'local') ? 'none' : 'flex';
  if (source !== 'local') await fillIssueRepoSelect(source);
  loadGlobalIssues();
}

/** 填充 Issue/PR 的远程仓库下拉（复用 GitHub/Gitee 页已缓存的仓库列表） */
async function fillIssueRepoSelect(source) {
  const sel = $('issueRepo');
  if (!sel) return;
  sel.innerHTML = '<option value="">加载中…</option>';
  let repos = [];
  try {
    if (source === 'github') { const r = await window.api.githubRepos({ page: 1, perPage: 100 }); repos = (r && r.ok && r.repos) || []; }
    else { const r = await window.api.giteeRepos({ page: 1, perPage: 100 }); repos = (r && r.ok && r.repos) || []; }
  } catch { repos = []; }
  if (!repos.length) { sel.innerHTML = '<option value="">（未登录或没有仓库）</option>'; return; }
  sel.innerHTML = repos.map(x => `<option value="${ghEsc(x.fullName)}">${ghEsc(x.fullName)}</option>`).join('');
}

/** 刷新当前选中的 Issue 来源 */
function reloadIssueSource() { loadGlobalIssues(); }

function renderGlobalIssues() {
  const tbody = $('globalIssueTable');
  if (!tbody) return;
  const q = ($('issueFilter')?.value || '').trim().toLowerCase();
  const list = q ? globalIssues.filter(x =>
    ((x.repo?.full_name || '').toLowerCase().includes(q) || (x.title || '').toLowerCase().includes(q)))
    : globalIssues;
  if (!list.length) { tbody.innerHTML = `<tr><td colspan="5" class="empty">${escapeHtml(globalIssuesWhy || '没有符合条件的 Issue')}</td></tr>`; return; }
  tbody.innerHTML = list.map(x => {
    const remote = x.source === 'github' || x.source === 'gitee';
    // 远程 Issue 不能用内网 Gitea API 关闭：操作列给「在 GitHub/Gitee 打开」外链
    const action = remote
      ? (x.htmlUrl ? `<a class="btn btn-default btn-sm" href="${ghEsc(x.htmlUrl)}" target="_blank">打开</a>` : '')
      : `<button class="btn btn-default btn-sm" onclick="toggleGlobalIssue('${ghEsc(x.repo?.full_name || '')}',${x.number})">${x.state === 'open' ? '关闭' : '重开'}</button>`;
    return `
    <tr>
      <td>${sourceBadge(x.source)}<strong>${escapeHtml(x.repo?.full_name || '-')}</strong></td>
      <td>#${x.number}</td>
      <td>${escapeHtml(x.title)}</td>
      <td>${x.pull_request ? '<span class="pill">PR</span>'
        : x.state === 'open' ? '<span class="pill ok">开放</span>' : '<span class="pill">已关闭</span>'}</td>
      <td>${action}</td>
    </tr>`;
  }).join('');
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
  // 同 supportsGlobalIssues：失败不缓存，服务起来后能自动切回新端点
  if (r && r.ok) globalPullsApi = true;
  return globalPullsApi === true;
}

// 按仓库聚合 PR（旧版 Gitea 回退路径）；state: all/open/closed，merged 是结果内过滤
async function listAllPullsByState(state) {
  const reposR = await window.api.call('GET', '/api/v1/repos/search?limit=50');
  const repos = ((reposR?.ok ? reposR.data?.data : []) || []).slice(0, 30);
  const out = [];
  await mapLimit(repos, 6, async (x) => {
    const r = await window.api.call('GET', `/api/v1/repos/${x.owner?.login}/${x.name}/pulls?state=${state}&limit=30`);
    const raw = r?.ok ? (Array.isArray(r.data) ? r.data : (r.data?.data || [])) : [];
    for (const it of raw) out.push({ ...it, repo: { full_name: x.full_name } });
  });
  return out;
}

async function loadGlobalPulls() {
  let state = $('pullState').value; // all / open / closed / merged
  let list = [];
  if (pullSource === 'github' || pullSource === 'gitee') {
    // GitHub / Gitee：按选中的仓库抓该仓库的 PR
    const fullName = $('pullRepo')?.value || '';
    if (!fullName) { renderPullEmpty('请先在上方选择一个仓库'); return; }
    const api = pullSource === 'github' ? window.api.githubPulls : window.api.giteePulls;
    const r = await api({ fullName, state: state === 'merged' ? 'all' : state });
    if (r && r.ok) { list = r.pulls || []; }
    else { renderPullEmpty((r && r.error) || '抓取失败'); return; }
    if (state === 'merged') list = list.filter(x => x.merged);
  } else if (await supportsGlobalPulls()) {
    // 新版：一个请求拉全量，merged 用字段过滤
    const qs = state === 'merged' ? 'state=all&limit=50' : `state=${state === 'all' ? 'all' : state}&limit=50`;
    const r = await window.api.call('GET', `/api/v1/pulls?${qs}`);
    list = (r?.ok ? (r.data?.data || []) : []).map(x => ({ ...x, source: 'local' }));
    if (state === 'merged') list = list.filter(x => x.merged);
  } else {
    // 旧版（1.22）：按仓库聚合。per-repo 端点 state=all 一次拉齐（含 merged / closed），
    // 无需 open + closed 两趟
    const q = (state === 'all' || state === 'merged') ? 'all' : state;
    list = (await listAllPullsByState(q)).map(x => ({ ...x, source: 'local' }));
    if (state === 'merged') list = list.filter(x => x.merged);
  }
  const tbody = $('globalPullTable');
  if (!list.length) {
    const why = pullSource === 'local' ? await emptyListReason('PR', { needsRepo: !globalPullsApi, legacy: !globalPullsApi }) : '该仓库没有符合条件的 PR';
    renderPullEmpty(why);
    return;
  }
  tbody.innerHTML = list.map(x => {
    const remote = x.source === 'github' || x.source === 'gitee';
    const action = remote
      ? (x.htmlUrl ? `<a class="btn btn-default btn-sm" href="${ghEsc(x.htmlUrl)}" target="_blank">打开</a>` : '')
      : (!x.merged && x.state === 'open'
        ? `<button class="btn btn-default btn-sm" onclick="closeGlobalPull('${ghEsc(x.repo?.full_name || '')}',${x.number})">关闭</button>` : '');
    return `
    <tr>
      <td>${sourceBadge(x.source)}<strong>${ghEsc(x.repo?.full_name || '-')}</strong></td>
      <td>#${x.number}</td>
      <td>${escapeHtml(x.title)}</td>
      <td>${x.merged ? '<span class="pill ok">已合并</span>'
        : x.state === 'open' ? '<span class="pill ok">开放</span>' : '<span class="pill">已关闭</span>'}</td>
      <td>${action}</td>
    </tr>`;
  }).join('');
}

function renderPullEmpty(why) {
  const tbody = $('globalPullTable');
  if (tbody) tbody.innerHTML = `<tr><td colspan="5" class="empty">${escapeHtml(why || '没有符合条件的 PR')}</td></tr>`;
}

/** 切换 PR 来源标签：本地库 / GitHub / Gitee */
async function setPullSourceTab(source) {
  pullSource = source;
  document.querySelectorAll('#pullSourceTabs .gh-tab')
    .forEach(b => b.classList.toggle('active', b.dataset.source === source));
  $('pullRepoWrap').style.display = (source === 'local') ? 'none' : 'flex';
  if (source !== 'local') await fillPullRepoSelect(source);
  loadGlobalPulls();
}

/** 填充 PR 的远程仓库下拉 */
async function fillPullRepoSelect(source) {
  const sel = $('pullRepo');
  if (!sel) return;
  sel.innerHTML = '<option value="">加载中…</option>';
  let repos = [];
  try {
    if (source === 'github') { const r = await window.api.githubRepos({ page: 1, perPage: 100 }); repos = (r && r.ok && r.repos) || []; }
    else { const r = await window.api.giteeRepos({ page: 1, perPage: 100 }); repos = (r && r.ok && r.repos) || []; }
  } catch { repos = []; }
  if (!repos.length) { sel.innerHTML = '<option value="">（未登录或没有仓库）</option>'; return; }
  sel.innerHTML = repos.map(x => `<option value="${ghEsc(x.fullName)}">${ghEsc(x.fullName)}</option>`).join('');
}

/** 刷新当前选中的 PR 来源 */
function reloadPullSource() { loadGlobalPulls(); }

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
      <button class="btn btn-default btn-sm" onclick="editOrg('${ghEsc(o.name || o.full_name)}')">编辑</button>
      <button class="btn btn-default btn-sm" onclick="manageOrgMembers('${ghEsc(o.name || o.full_name)}')">管理成员</button>
      <button class="btn btn-danger btn-sm" onclick="deleteOrgByName('${ghEsc(o.name || o.full_name)}')">删除</button>
    </div>`).join('')
    : '<div class="empty">还没有组织 —— 在下方创建第一个</div>';
}

// ============== 组织编辑（描述 / 可见性） ==============
let orgEditTarget = '';

/** 打开编辑面板：拉组织详情预填 */
async function editOrg(name) {
  const r = await window.api.call('GET', `/api/v1/orgs/${encodeURIComponent(name)}`);
  if (!r?.ok) return toast('读取组织详情失败：' + ((r?.data && r.data.message) || r?.error || ''), false);
  orgEditTarget = name;
  $('orgEditName').textContent = '@' + name;
  $('orgEditDesc').value = r.data.description || '';
  $('orgEditVisibility').value = ['private', 'limited', 'public'].includes(r.data.visibility) ? r.data.visibility : 'private';
  $('orgEditPanel').style.display = '';
}

/** 保存组织修改（PATCH /orgs/{org}，立即生效） */
async function saveOrgEdit() {
  if (!orgEditTarget) return;
  const body = {
    description: $('orgEditDesc').value,
    visibility: $('orgEditVisibility').value
  };
  const r = await window.api.call('PATCH', `/api/v1/orgs/${encodeURIComponent(orgEditTarget)}`, body);
  if (r?.ok) {
    toast(`组织 @${orgEditTarget} 已更新`, true);
    closeOrgEdit();
    await loadOrgs();
  } else {
    toast('保存失败：' + ((r?.data && (r.data.message || '')) || r?.error || '未知错误'), false);
  }
}

function closeOrgEdit() {
  orgEditTarget = '';
  const p = $('orgEditPanel');
  if (p) p.style.display = 'none';
}

/** 创建组织（面板内闭环，不需要去 Gitea Web 端） */
async function createOrg() {
  const name = $('newOrgName').value.trim();
  const desc = $('newOrgDesc').value.trim();
  const visibility = $('newOrgVisibility').value;
  clearFieldErr('newOrgName');
  if (!name) { fieldErr('newOrgName', '请填写组织名'); return; }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    fieldErr('newOrgName', '组织名只能用字母 / 数字开头，含 . _ -（Gitea 命名规则）');
    return;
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

/** 删除组织（双重确认合并为一道：输入组织名 + 危险色确认；会解除组织与其成员/团队的关联，仓库本身保留） */
async function deleteOrgByName(name) {
  if (!(await askConfirm({
    title: '删除组织',
    desc: `删除组织 @${name}？该组织的团队与成员授权将被解除（组织下的仓库会保留，转为无归属状态），此操作不可撤销。`,
    okText: '永久删除',
    danger: true,
    requireText: name,
  }))) return;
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
  if (!(await askConfirm({
    title: '移出成员',
    desc: `将 ${username} 移出组织 ${orgName}？`,
    okText: '移出',
  }))) return;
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
  if (!(await askConfirm({
    title: '取消授权',
    desc: `取消 ${username} 对 ${full} 的授权？`,
    okText: '取消授权',
  }))) return;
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
    userCache = [];
    return;
  }
  // 统计拉取与渲染并行：先画主表（仓库数/最近活动稍后补），避免大团队时卡屏
  userStats = {};
  userCache = r.data;
  tbody.innerHTML = r.data.map(x => renderUserRow(x)).join('');
  $('statUsers').textContent = r.data.length;
  bumpStat($('statUsers'));
  // 分批并发拉统计：50 人 × 2 请求串行 await 在大团队下要几十秒，
  // 并发 8 个把 IPC 排队压平（Gitea 侧也扛得住）
  const statList = r.data.slice(0, 50); // 大团队时前 50 个拉统计，超出显示 "—"
  const CONCURRENCY = 8;
  for (let i = 0; i < statList.length; i += CONCURRENCY) {
    await Promise.all(statList.slice(i, i + CONCURRENCY).map(async (x) => {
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
    }));
  }
}

/** 一行：用户名(可点开下钻) / 邮箱 / 角色 / 仓库数 / 最近活动；行内只留高频「改密」，其余收进「更多」菜单 */
function renderUserRow(x) {
  const role = x.login_disabled
    ? '<span class="pill" style="color:var(--danger)">已锁定</span>'
    : (x.is_admin ? '<span class="pill ok">管理员</span>' : '<span class="pill">成员</span>');
  const ops = [
    '<button class="btn btn-default btn-sm" data-act="pwd" title="设置新密码">改密</button>',
    '<button class="btn btn-default btn-sm" data-act="more" title="更多操作"><span class="icon i-gear"></span></button>',
  ].join('');
  return `
    <tr>
      <td><a href="javascript:void(0)" onclick="showUserDetail('${ghEsc(x.login)}')" style="color:var(--primary)"><b>${escapeHtml(x.login)}</b></a></td>
      <td>${escapeHtml(x.email)}</td>
      <td>${role}
        <div class="gh-user-actions row-actions" data-u="${ghEsc(x.login)}" data-admin="${x.is_admin ? 1 : 0}" style="display:flex;gap:4px;margin-top:4px">
          ${ops}
        </div>
      </td>
      <td data-stat="repos">…</td>
      <td data-stat="latest">…</td>
    </tr>`;
}

/** 用户行「更多」菜单：编辑资料 / 角色 / 锁定 / token / 删除 */
function userMoreMenu(anchor, login, isAdmin) {
  const u = userCache.find(x => x.login === login);
  const locked = !!(u && u.login_disabled);
  openMenu(anchor, [
    { label: '编辑资料', icon: 'i-users', onClick: () => userEditProfile(login) },
    { label: isAdmin ? '设为成员' : '设为管理员', icon: 'i-shield', onClick: () => userToggleRole(login, isAdmin) },
    { label: locked ? '解锁' : '锁定', icon: 'i-lock', onClick: () => userToggleLock(login) },
    { label: '生成 token', icon: 'i-copy', title: '生成可用于推送的访问 token', onClick: () => userGenerateToken(login) },
    'sep',
    { label: '删除用户', icon: 'i-trash', danger: true, onClick: () => delUser(login) },
  ]);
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

/** 事件委托：用户行上的 改密 / 更多 按钮 */
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('.gh-user-actions button[data-act]');
  if (!btn || !$('userTable')?.contains(btn)) return;
  const wrap = btn.parentElement;
  const login = wrap.dataset.u;
  const isAdmin = wrap.dataset.admin === '1';
  if (btn.dataset.act === 'pwd') return userChangePwd(login);
  if (btn.dataset.act === 'more') return userMoreMenu(btn, login, isAdmin);
});

// ============== 用户资料编辑（邮箱 / 全名） ==============
let userCache = [];   // 最近一次 admin users 列表（编辑资料预填用）
let userProfileTarget = '';

/** 打开资料编辑卡：从缓存的用户列表预填 */
async function userEditProfile(login) {
  const u = userCache.find(x => x.login === login);
  if (!u) return toast('找不到该用户，请刷新后重试', false);
  userProfileTarget = login;
  $('userProfileName').textContent = login;
  $('userProfileEmail').value = u.email || '';
  $('userProfileFullName').value = u.full_name || '';
  $('userProfileCard').style.display = '';
  $('userProfileMsg').textContent = '';
}

/** 保存资料（PATCH admin/users/{login}，即时生效） */
async function saveUserProfile() {
  if (!userProfileTarget) return;
  const email = $('userProfileEmail').value.trim();
  const fullName = $('userProfileFullName').value.trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return toast('邮箱格式不合法', false);
  }
  const body = { email, full_name: fullName };
  const r = await window.api.call('PATCH', `/api/v1/admin/users/${userProfileTarget}`, body);
  const msg = $('userProfileMsg');
  if (r?.ok) {
    if (msg) { msg.textContent = '已保存'; msg.style.color = 'var(--success)'; setTimeout(() => { msg.textContent = ''; }, 2500); }
    toast(`@${userProfileTarget} 的资料已更新`, true);
    await loadUsers();
  } else {
    if (msg) { msg.textContent = '保存失败：' + ((r?.data && (r.data.message || '')) || r?.error || ''); msg.style.color = 'var(--danger)'; }
  }
}

function hideUserProfile() {
  userProfileTarget = '';
  const card = $('userProfileCard');
  if (card) card.style.display = 'none';
}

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
async function userToggleRole(login, isAdmin) {
  const r = await window.api.call('PATCH', `/api/v1/admin/users/${login}`, { is_admin: !isAdmin });
  if (r?.ok) {
    toast(isAdmin ? `${login} 已降级为成员` : `${login} 已升为管理员`, true);
    await loadUsers();
  } else toast('操作失败：' + ((r && r.error) || '未知错误'), false);
}

/** 锁定：禁/启登录（login_disabled），不影响已有会话直到下次登录；锁定态从 userCache 读取 */
async function userToggleLock(login) {
  const u = userCache.find(x => x.login === login);
  const locked = !!(u && u.login_disabled);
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
    const vis = rp.private ? '私有' : '公开';   // 与仓库列表口径一致（有无 LICENSE 不等于公开与否）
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
  clearFieldErr('newUser'); clearFieldErr('newPwd'); clearFieldErr('newEmail');
  if (!username) { fieldErr('newUser', '请输入用户名'); return; }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(username)) {
    fieldErr('newUser', '用户名只能用字母 / 数字开头，可含 . _ -（Gitea 命名规则）');
    return;
  }
  if (!email) { fieldErr('newEmail', '请输入邮箱（同事找回密码 / 接收通知用）'); return; }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    fieldErr('newEmail', '邮箱格式看起来不对，形如 name@example.com');
    return;
  }
  const pw = await window.api.validatePassword(pwd);
  if (!pw.ok) { fieldErr('newPwd', '密码不符合策略：' + pw.reason); return; }
  const btn = $('btnCreateUser');
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '创建中…';
  try {
    const r = await window.api.call('POST', '/api/v1/admin/users', {
      username, password: pwd, email, send_notify: false
    });
    if (r.ok) {
      // 初始密码直接复制进剪贴板 + 给出登录地址：发同事这件事一步完成
      try { await navigator.clipboard.writeText(pwd); } catch {}
      const host = String(config.domain || '').trim() || '127.0.0.1';
      $('newUser').value = $('newPwd').value = $('newEmail').value = '';
      await loadUsers();
      toast(`用户已创建！登录地址 http://${host}:${config.giteaPort || 3000} ，初始密码已复制到剪贴板，可直接发给同事`, true);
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
  if (!(await askConfirm({
    title: '删除用户',
    desc: `删除用户 ${name}？该用户将无法登录 Gitea。`,
    okText: '删除',
    danger: true,
  }))) return;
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

/** 登录方式精简为两种（官方授权 / Token），无页签切换 */

async function ghLoadAccessPanel() {
  // Webhook 卡状态（GitHub App / OAuth 凭据由官方授权与登录流程自动管理，无手工表单）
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

// ---- GitHub 登录：两种方式（官方授权 / Token），状态行与取消按钮统一 ----

function ghLoginStatus(t) {
  const st = document.getElementById('ghLoginStatus');
  if (st) st.textContent = t || '';
}
function ghLoginCancelShow() {
  const c = document.getElementById('ghLoginCancelBtn');
  if (c) c.style.display = '';
}
function ghLoginFlowDone(statusText) {
  const c = document.getElementById('ghLoginCancelBtn');
  if (c) c.style.display = 'none';
  ghLoginStatus(statusText);
}

/** 统一取消：设备码 / 回调授权 / manifest 创建三条流程一并取消 */
async function ghLoginCancel() {
  try { await window.api.githubDeviceCancel(); } catch { /* 会话不存在 */ }
  try { await window.api.githubOauthCancel(); } catch { /* 会话不存在 */ }
  try { await window.api.githubAppManifestCancel(); } catch { /* 会话不存在 */ }
  ghLoginFlowDone('已取消。');
}

/** 主路径登录：官方设备码授权（内置 Client ID，无需 Secret / 无需创建任何 App）。
 *  点击 → 浏览器打开 github.com/login/device → 输 9 位码 → 确认授权 → 登录完成。
 *  前提：OAuth App 设置里勾选 Enable Device Flow（失败时状态行给出精确引导）。
 *  manifest 一键创建保留为兜底（设备码不可用时的官方授权替代路径）。 */
async function ghOfficialLogin() {
  const btn = document.getElementById('ghOfficialLoginBtn');
  if (btn) btn.disabled = true;
  ghLoginCancelShow();
  // ① 设备码优先（内置 Client ID；GitHub 侧需开启 Device Flow 开关）
  const r = await window.api.githubDeviceStart();
  if (btn) btn.disabled = false;
  if (r && r.ok) {
    document.getElementById('ghDeviceCodeBox').style.display = '';
    $('ghDeviceUserCode').textContent = r.userCode || '';
    $('ghDeviceUri').textContent = r.verificationUri || 'https://github.com/login/device';
    ghLoginStatus('已打开 GitHub 设备码授权页，输入设备码并确认授权后自动回来完成登录。');
    return;
  }
  // ② 设备码不可用（GitHub 侧未开启 Device Flow 或网络问题）→ 自动落到 manifest
  //    一键创建（GitHub 官方授权的零配置路径，预填表单点一下即完成）
  const msg = (r && r.error) || '';
  if (/Device Flow/i.test(msg)) {
    toast('设备码登录需在 GitHub 应用设置开启 Device Flow；本次已自动改用「创建 GitHub App」流程完成授权', true);
  }
  await ghManifestStart();
}

// ---- GitHub App Manifest 一键创建（设备码不可用时的兜底官方授权） ----

async function ghManifestStart() {
  const btn = document.getElementById('ghOfficialLoginBtn');
  if (btn) btn.disabled = true;
  ghLoginCancelShow();
  const r = await window.api.githubAppManifestStart();
  if (btn) btn.disabled = false;
  if (r && r.ok) {
    ghLoginStatus('已打开浏览器：表单已预填，在 GitHub 页面点一下「Create GitHub App」，其余（凭据回传/私钥保存/安装检测）全自动。');
  } else {
    ghLoginStatus('');
    toast('一键创建发起失败：' + ((r && r.error) || '未知错误'), false);
  }
}

/** 生成随机 Webhook Secret：填入输入框（转为明文可见）并复制到剪贴板。
 *  用户不再需要自己发明 secret——粘贴到 GitHub 仓库 / 组织的 Webhook 设置即可 */
async function ghGenerateWebhookSecret() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const secret = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
  const input = $('ghWebhookSecret');
  if (input) { input.type = 'text'; input.value = secret; }
  try {
    await navigator.clipboard.writeText(secret);
    toast('已生成随机 Secret 并复制——请粘贴到 GitHub 仓库 / 组织的 Webhook 设置，再点「保存并生效」', true);
  } catch {
    toast('已生成随机 Secret（已填入输入框，可手动复制）——粘贴到 GitHub 侧后点「保存并生效」', true);
  }
}

async function ghWebhookSave() {
  const port = $('ghWebhookPort').value.trim();
  const secret = $('ghWebhookSecret').value.trim();
  clearFieldErr('ghWebhookPort');
  if (port && (!/^\d+$/.test(port) || +port < 1 || +port > 65535)) {
    fieldErr('ghWebhookPort', '端口必须是 1-65535 的数字，默认 8399');
    return;
  }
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
  // --- 设备码授权（官方授权主路径）：成功/失败/取消实时刷新 ---
  if (event === 'device:waiting') {
    ghLoginCancelShow();
  } else if (event === 'device:success') {
    ghLoginFlowDone(`已连接到 @${(payload.user && payload.user.login) || ''}。官方授权登录完成。`);
    toast('GitHub 官方授权登录成功', true);
    loadGithub();
  } else if (event === 'device:error' || event === 'device:timeout') {
    ghLoginFlowDone('');
    toast(payload.msg || '授权未完成', false);
    ghLoginStatus('授权流程未完成：' + (payload.msg || '') + '——请重新点「开始官方授权」重试，也可改用下方 Token 登录。');
  } else if (event === 'device:cancelled') {
    ghLoginFlowDone('已取消。');
  }
  // --- 授权进度（manifest 创建流程为兜底） ---
  if (event === 'manifest:waiting') {
    document.getElementById('ghLoginCancelBtn').style.display = '';
  } else if (event === 'manifest:created') {
    ghLoginStatus(`GitHub App「${payload.slug || ''}」已创建，凭据（含私钥）已自动加密保存。`);
  } else if (event === 'manifest:needInstall') {
    ghLoginStatusHTML(`还差最后一步：安装到你的账号 —— <a href="#" onclick="ghCopyText('${escapeHtml(payload.installUrl || '')}');return false;">复制安装链接</a> 或在已打开的 GitHub 页面点 Install。装好后自动完成。`);
    toast('GitHub App 已创建，请在浏览器里点 Install 完成安装', true);
  } else if (event === 'manifest:complete') {
    ghLoginFlowDone(`已连接到 @${payload.account || '安装'}。`);
    toast('GitHub App 全部就绪', true);
    loadGithub();
  } else if (event === 'manifest:timeout' || event === 'manifest:error' || event === 'manifest:cancelled') {
    ghLoginFlowDone(event === 'manifest:cancelled' ? '已取消。' : '');
    if (event !== 'manifest:cancelled') toast(payload.msg || '创建流程未完成', false);
    if (event === 'manifest:error') ghLoginStatus('授权流程未完成：' + (payload.msg || '') + '——请重新点「开始官方授权」重试（会生成全新流程）。也可改用下方 Token 登录。');
  } else if (event === 'error' || event === 'timeout' || event === 'cancelled') {
    ghLoginFlowDone(event === 'cancelled' ? '已取消。' : '');
    if (event !== 'cancelled') toast(payload.msg || '授权未完成', false);
  } else if (event === 'delivery' || event === 'started' || (event === 'error' && payload && payload.port)) {
    ghWebhookRefresh();
  }
});

function ghLoginStatusHTML(html) {
  const st = document.getElementById('ghLoginStatus');
  if (st) st.innerHTML = html;
}

async function loadGithub() {
  $('ghExpiredHint').style.display = 'none';
  ghLoadAccessPanel();
  // 默认同步间隔（新建拉取/推送镜像用；可保存为长期默认）
  const pi = $('cfgMirrorPullInt'); if (pi && !pi.value) pi.value = config.githubPullMirrorInterval || '10m';
  const po = $('cfgMirrorPushInt'); if (po && !po.value) po.value = config.githubPushMirrorInterval || '8h';
  const gp = $('cfgGitProxy'); if (gp && !gp.value) gp.value = config.gitProxyUrl || '';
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
    loadLocalMirrorState();   // 拉本地镜像状态刷新「已拉取 / 一致性」徽章（resolve 后重绘，不阻塞首屏）
  } else {
    if (st.expired) $('ghExpiredHint').style.display = '';
    $('ghLoggedOut').style.display = '';
    $('ghLoggedIn').style.display = 'none';
    $('ghRepoCard').style.display = 'none';
  }
}

/** 保存镜像默认同步间隔（新建镜像时生效） */
async function saveMirrorIntervals() {
  const pull = $('cfgMirrorPullInt').value.trim() || '10m';
  const push = $('cfgMirrorPushInt').value.trim() || '8h';
  const bad = (v) => !/^(\d+\s*[smhd])+$/i.test(v);
  if (bad(pull) || bad(push)) return toast('间隔格式：10m / 1h / 8h / 24d 等（数字+单位）', false);
  const r = await window.api.setConfig({ githubPullMirrorInterval: pull, githubPushMirrorInterval: push });
  if (r && !r.ok) return toast('保存失败：' + (r.error || '未知错误'), false);
  config.githubPullMirrorInterval = pull;
  config.githubPushMirrorInterval = push;
  toast(`默认间隔已保存：拉取 ${pull} / 推送 ${push}`, true);
}

/**
 * 保存出网代理（兜底）。GitHub / Gitee 两页共用同一个 gitProxyUrl，
 * 传入各自的输入框 id。留空 = 直连（清空代理）。
 * 只在 spawn Gitea 时读取，改完需重启 Gitea 才对镜像拉取生效。
 */
async function saveGitProxy(inputId) {
  const el = $(inputId || 'cfgGitProxy');
  const url = (el ? el.value : '').trim();
  if (url && !/^https?:\/\//i.test(url)) {
    return toast('代理格式应为 http://127.0.0.1:7890（以 http:// 或 https:// 开头）', false);
  }
  const r = await window.api.setConfig({ gitProxyUrl: url });
  if (r && !r.ok) return toast('保存失败：' + (r.error || '未知错误'), false);
  config.gitProxyUrl = url;
  // 两页输入框同步成同一值
  ['cfgGitProxy', 'cfgGeGitProxy'].forEach(id => { const e = $(id); if (e) e.value = url; });
  toast(url ? `出网代理已保存：${url}（重启 Gitea 后对镜像拉取生效）` : '出网代理已清空（直连，重启 Gitea 生效）', true);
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
    // 原始 scope 名进 title（可复制可核对），可见文案用中文
    const scopeLabel = { repo: '仓库读写', delete_repo: '删除仓库', workflow: 'Workflow', user: '账号', gist: 'Gist', 'admin:org': '组织管理' };
    el.innerHTML = scopes.map(s => `<span class="pill" title="${ghEsc(s)}">${ghEsc(scopeLabel[s] || s)}</span>`).join('') +
      (scopes.some(s => s === 'repo' || s.startsWith('repo:')) ? '' : '<span class="pill warn" title="缺少 repo 权限，无法读写私有仓库">缺仓库权限</span>');
  }
}

// GitHub PAT 面板的独立状态行
function ghPatLoginStatus(html) {
  const st = document.getElementById('ghPatLoginStatus');
  if (st) st.innerHTML = html;
}

async function ghLogin() {
  const btns = [...document.querySelectorAll('#ghLoggedOut .btn')];
  const token = $('ghToken').value.trim();
  clearFieldErr('ghToken');
  if (!token) {
    fieldErr('ghToken', '请先粘贴 Token');
    return;
  }
  // 与主进程同一套前缀规则：提前拦截，免得用户等 1-5 秒网络验证后才收到报错
  if (!/^(ghp_|gho_|ghu_|ghs_|github_pat_)/.test(token)) {
    fieldErr('ghToken', 'Token 格式不对：应以 ghp_ / gho_ / github_pat_ 开头。可点下方「获取 Token」按钮去 GitHub 生成（权限已预选）');
    return;
  }
  // 验证中：按钮进加载态，避免"点了没反应"的观感
  btns.forEach(b => { b.disabled = true; });
  const primary = btns[0];
  if (primary) primary.textContent = '验证中…';
  ghPatLoginStatus('正在验证 Token（首次约 1-5 秒）…');
  let r;
  try {
    r = await window.api.githubLogin(token);
  } catch (e) {
    r = { ok: false, error: e.message || String(e) };
  }
  btns.forEach(b => { b.disabled = false; });
  if (primary) primary.textContent = '登录';
  if (r.ok) {
    ghPatLoginStatus('');
    $('ghToken').value = '';
    toast(`已登录 GitHub：@${r.user.login}`, true);
    await loadGithub();
  } else {
    // 没登录成功就留在输入框里，方便直接改
    ghPatLoginStatus('登录失败：' + ghEsc(r.error || '未知错误'));
    toast('登录失败：' + (r.error || '未知错误'), false);
  }
}

async function ghLogout() {
  const cfg = await window.api.getConfig();
  const inAppMode = cfg && cfg.githubAuthMode === 'app';
  const msg = inAppMode
    ? '将清除 PAT/OAuth Token，并把凭据模式切回 PAT（GitHub App 凭据保留，随时可在页签里重新勾选启用）。'
    : '本地保存的 Token 将被清除。';
  if (!(await askConfirm({ title: '退出 GitHub 登录', desc: msg, okText: '退出', danger: true }))) return;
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
    tbody.innerHTML = `<tr><td colspan="7" class="empty">${q ? '没有匹配的仓库'
      : '账号下还没有仓库——点上方「+ 新建仓库」即可创建，或用下方「手动镜像」把任意 Git 地址拉到内网'}</td></tr>`;
    batchSyncHeader('gh');
    return;
  }
  tbody.innerHTML = list.map(x => `
    <tr>
      <td class="batch-cell"><input type="checkbox" class="batch-chk" data-key="${ghEsc(x.fullName)}" ${batchTables.gh && batchTables.gh.selected.has(x.fullName) ? 'checked' : ''} /></td>
      <td><strong>${ghEsc(x.fullName)}</strong>${x.description ? `<div class="gh-desc">${ghEsc(x.description)}</div>` : ''}${mirrorStatusBadges(x)}</td>
      <td>${x.private ? '<span class="pill warn">私有</span>' : '<span class="pill ok">公开</span>'}</td>
      <td>${ghEsc(x.language || '—')}</td>
      <td>${x.stars}</td>
      <td>${x.pushedAt ? ghEsc(x.pushedAt.slice(0, 10)) : '—'}</td>
      <td><div class="gh-actions row-actions">
        <button class="btn btn-default btn-sm" title="备份到内网（含私有仓库，默认每 10 分钟自动同步）" onclick="ghPull('${ghEsc(x.fullName)}', this)">拉取</button>
        <button class="btn btn-default btn-sm" title="内网同名仓库 → GitHub（目标不存在会自动创建，提交后自动同步）" onclick="ghPush('${ghEsc(x.fullName)}', this)">推送</button>
        <button class="btn btn-default btn-sm" title="在浏览器打开" onclick="ghOpenRepo('${ghEsc(x.htmlUrl)}')"><span class="icon i-external"></span></button>
        <button class="btn btn-default btn-sm" title="打开拉取后在本机的目录" onclick="openRepoLocal('${ghEsc((config.adminUser || 'gitadmin') + '/' + x.name)}')"><span class="icon i-folder"></span></button>
      </div></td>
    </tr>`).join('');
  batchSyncHeader('gh');
}

// GitHub 镜像表批量配置：批量拉取（复用 pullWithProgress 阶段进度）/ 批量推送
createBatchTable({
  id: 'gh', tbodyId: 'ghRepoTable', barId: 'ghBatchBar', headerChkId: 'batchAllGh',
  getAll: () => {
    const q = ($('ghFilter').value || '').trim().toLowerCase();
    return q ? ghRepos.filter(x => x.fullName.toLowerCase().includes(q)) : ghRepos;
  },
  keyOf: x => x.fullName,
  actions: [
    { id: 'pull', label: '批量拉取', run: async k => {
        const info = ghRepos.find(x => x.fullName === k);
        const r = await pullWithProgress(k, window.api.githubMirrorPull, info, `https://github.com/${k}.git`);
        if (!r.ok) throw r;
      },
      afterEach: () => renderGhRepos(),   // 刷新阶段 / 已拉取徽章
      afterAll: () => { loadLocalMirrorState(); loadMirrorSync(); } },
    { id: 'push', label: '批量推送', run: async k => {
        const r = await window.api.githubMirrorPush({ fullName: k });
        if (!r.ok) throw r;
      },
      afterAll: () => loadMirrorSync() },
  ],
});

/**
 * 云端仓库行的「已拉取 / 一致性」徽章（GitHub / Gitee 镜像页共用）。
 * 优先级：正在拉取 → 阶段 pill；本地有镜像 → 已拉取 + 一致性；否则 → 未拉取。
 * 内联在 name 单元格里，不动表格列结构。
 */
function mirrorStatusBadges(x) {
  const stage = pullingStages.get(x.name);
  if (stage) {
    return ` <span class="pill rec" title="正在从云端拉取镜像到内网">${ghEsc(stage)}</span>`;
  }
  const c = mirrorConsistency(x.pushedAt, localMirrorMap.get(x.name));
  if (!localMirrorMap.get(x.name)) {
    return ` <span class="pill" title="${ghEsc(c.title)}">${ghEsc(c.text)}</span>`;
  }
  return ` <span class="pill ok" title="${ghEsc(c.title)}">已拉取</span> <span class="pill ${c.cls}" title="${ghEsc(c.title)}">${ghEsc(c.text)}</span>`;
}

/**
 * 拉取镜像 + 阶段进度。Gitea migrate 是同步的（无逐任务进度端点），
 * 所以 await 阻塞 invoke 的同时并行轮询本地仓库 mirror_updated 驱动阶段：
 * 创建中（记录未建）→ 克隆中（记录在、mirror_updated 空）→ 完成/失败。
 * @param {string} fullName 云端仓库全名 owner/repo
 * @param {Function} mirrorPullApi window.api.githubMirrorPull / giteeMirrorPull
 * @param {object|undefined} info 云端仓库信息（ghRepos/geRepos 里那条）
 * @param {string} fallbackCloneUrl info 缺失时的兜底克隆地址
 * @returns {{ok:boolean, repo?:string, error?:string}} invoke 结果
 */
async function pullWithProgress(fullName, mirrorPullApi, info, fallbackCloneUrl) {
  const admin = config.adminUser || 'gitadmin';
  const name = fullName.split('/')[1];
  const t0 = Date.now();
  pullingStages.set(name, '创建中');
  // 并行轮询：每 3s 探一次本地仓库状态，更新阶段文案；满 5min 自终止
  const timer = setInterval(async () => {
    if (Date.now() - t0 > 300000) { clearInterval(timer); pullingStages.delete(name); return; }
    try {
      const r = await window.api.call('GET', `/api/v1/repos/${admin}/${name}`);
      if (r?.ok && r.data?.mirror) {
        pullingStages.set(name, r.data.mirror_updated ? '完成' : '克隆中');
      } else {
        pullingStages.set(name, '创建中');
      }
    } catch { /* 服务未就绪：保持当前阶段 */ }
  }, 3000);
  try {
    return await mirrorPullApi({
      cloneUrl: info ? info.cloneUrl : fallbackCloneUrl,
      name,
      isPrivate: info ? info.private : true
    });
  } finally {
    clearInterval(timer);
    pullingStages.delete(name);
  }
}

async function ghPull(fullName, btn) {
  const info = ghRepos.find(x => x.fullName === fullName);
  if (btn) { btn.disabled = true; btn.textContent = '创建中…'; }
  toast('正在创建拉取镜像…');
  try {
    const r = await pullWithProgress(fullName, window.api.githubMirrorPull, info, `https://github.com/${fullName}.git`);
    if (r.ok) {
      toast(`拉取镜像已创建：内网 ${r.repo}（每 10 分钟自动同步）`, true);
      // 让「镜像同步」页与仓库详情的下一次加载拿到最新状态
      loadMirrorSync();
    } else {
      toast('失败：' + r.error, false);
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '拉取'; }
    await loadLocalMirrorState();   // 刷新「已拉取 / 一致性」徽章
  }
}

async function ghPush(fullName, btn) {
  if (btn) { btn.disabled = true; btn.textContent = '推送中…'; }
  toast('正在配置推送镜像…');
  try {
    const r = await window.api.githubMirrorPush({ fullName });
    if (r.ok) {
      toast(`推送镜像已就绪：内网 ${r.local} → ${r.remote}（提交后自动同步）`, true);
      loadMirrorSync();
    } else {
      toast('失败：' + r.error, false);
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '推送'; }
  }
}

function ghOpenRepo(url) {
  window.api.githubOpen(url).then(r => { if (r && !r.ok) toast(r.error, false); });
}

function ghToggleCreate() {
  const f = $('ghCreateForm');
  f.style.display = f.style.display === 'none' ? '' : 'none';
}

async function ghCreateRepo() {
  const name = $('ghNewName').value.trim();
  clearFieldErr('ghNewName');
  if (!name) { fieldErr('ghNewName', '请填写仓库名'); return; }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    fieldErr('ghNewName', 'GitHub 仓库名只能用字母 / 数字开头，可含 . _ -');
    return;
  }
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
  const interval = $('cfgMirrorPullInt').value.trim() || '10m';
  const m = src.match(/^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  if (m) {
    // GitHub 源：走主进程通道，已登录时自动带 Token（私有仓库也能拉）
    const r = await window.api.githubMirrorPull({
      cloneUrl: src,
      name: $('mirrorName').value.trim() || m[2],
      isPrivate: true,
      interval
    });
    if (r.ok) toast(`拉取镜像已添加：内网 ${r.repo}，${interval} 内首次同步`, true);
    else toast('失败：' + r.error, false);
    return;
  }
  const r = await window.api.call('POST', '/api/v1/repos/migrate', {
    clone_addr: src,
    repo_name: $('mirrorName').value || undefined,
    mirror: true, mirror_interval: interval, private: true
  });
  if (r.ok) toast(`拉取镜像已添加，${interval} 内自动同步`, true);
  else toast('失败：' + ((r.data && r.data.message) || r.error || ''), false);
}

async function pushMirror() {
  const [owner, repo] = $('pushTarget').value.split('/').map(s => s.trim());
  clearFieldErr('pushTarget');
  if (!owner || !repo) {
    fieldErr('pushTarget', '请填 owner/repo 格式，例如 myteam/myrepo');
    return;
  }
  const dest = $('pushDest').value.trim();
  if (!dest) return toast('请填写目标地址', false);
  const interval = $('cfgMirrorPushInt').value.trim() || '8h';
  // github.com 目标且已登录时，主进程会把凭据嵌进地址（私有仓库也能推）
  const auth = await window.api.githubAuthUrl(dest);
  const url = (auth && auth.ok) ? auth.url : dest;
  const r = await window.api.call('POST', `/api/v1/repos/${owner}/${repo}/push_mirrors`, {
    interval, remote_address: url, sync_on_commit: true, push_update: true
  });
  if (r.ok) toast('推送镜像已添加，提交后自动同步', true);
  else toast('失败：' + ((r.data && r.data.message) || r.error || ''), false);
}

// ============== Gitee 镜像（与 GitHub 对等） ==============
let geRepos = [];
let gePage = 1;
let geHasMore = false;

function geCopyText(t) {
  const s = String(t || '').trim();
  if (!s) return;
  navigator.clipboard.writeText(s).then(() => toast('已复制：' + s, true)).catch(() => toast('复制失败，请手动选择复制', false));
}

function geLoginStatusHTML(html) {
  const st = document.getElementById('geLoginStatus');
  if (st) st.innerHTML = html;
}

// PAT 面板的独立状态行（OAuth 折叠区默认收起，PAT 主路径的状态要单独可见）
function gePatLoginStatus(html) {
  const st = document.getElementById('gePatLoginStatus');
  if (st) st.innerHTML = html;
}

async function loadGitee() {
  $('geExpiredHint').style.display = 'none';
  const pi = $('cfgGeMirrorPullInt'); if (pi && !pi.value) pi.value = config.giteePullMirrorInterval || '10m';
  const po = $('cfgGeMirrorPushInt'); if (po && !po.value) po.value = config.giteePushMirrorInterval || '8h';
  const gp = $('cfgGeGitProxy'); if (gp && !gp.value) gp.value = config.gitProxyUrl || '';
  const st = await window.api.giteeStatus();
  if (!st || !st.ok) {
    $('geLoggedOut').style.display = '';
    $('geLoggedIn').style.display = 'none';
    $('geRepoCard').style.display = 'none';
    return toast('Gitee 状态获取失败：' + ((st && st.error) || ''), false);
  }
  if (st.loggedIn) {
    renderGeAccount(st.user, st.unverified);
    $('geLoggedOut').style.display = 'none';
    $('geLoggedIn').style.display = '';
    $('geRepoCard').style.display = '';
    await geLoadRepos(1);
    loadLocalMirrorState();   // 拉本地镜像状态刷新「已拉取 / 一致性」徽章（resolve 后重绘，不阻塞首屏）
  } else {
    if (st.expired) $('geExpiredHint').style.display = '';
    $('geLoggedOut').style.display = '';
    $('geLoggedIn').style.display = 'none';
    $('geRepoCard').style.display = 'none';
  }
}

/** 保存 Gitee 镜像默认同步间隔 */
async function saveGeMirrorIntervals() {
  const pull = $('cfgGeMirrorPullInt').value.trim() || '10m';
  const push = $('cfgGeMirrorPushInt').value.trim() || '8h';
  const bad = (v) => !/^(\d+\s*[smhd])+$/i.test(v);
  if (bad(pull) || bad(push)) return toast('间隔格式：10m / 1h / 8h / 24d 等（数字+单位）', false);
  const r = await window.api.setConfig({ giteePullMirrorInterval: pull, giteePushMirrorInterval: push });
  if (r && !r.ok) return toast('保存失败：' + (r.error || '未知错误'), false);
  config.giteePullMirrorInterval = pull;
  config.giteePushMirrorInterval = push;
  toast(`默认间隔已保存：拉取 ${pull} / 推送 ${push}`, true);
}

function renderGeAccount(user, unverified) {
  const img = $('geAvatar');
  if (user && user.avatarData) { img.src = user.avatarData; img.style.visibility = ''; }
  else { img.removeAttribute('src'); img.style.visibility = 'hidden'; }
  $('geName').textContent = user ? (user.name || user.login) : '';
  $('geLoginName').textContent = user ? '@' + user.login : '';
  $('geUnverified').style.display = unverified ? '' : 'none';
}

async function geLogin() {
  const token = $('geToken').value.trim();
  const btn = document.querySelector('#geLoggedOut .btn.btn-primary');
  clearFieldErr('geToken');
  if (!token) { fieldErr('geToken', '请先粘贴 Gitee 私人令牌'); return; }
  // 宽松格式校验：Gitee 私人令牌通常以纯字母数字开头；只拦截明显不像令牌的输入（含空格/明显过短），
  // 不写死前缀（Gitee 令牌格式历史上变过），避免误拦有效令牌。
  if (/\s/.test(token) || token.length < 16) {
    fieldErr('geToken', '不像有效令牌：应为连续 16 位以上的字符、不含空格。可点下方「去 Gitee 生成令牌」');
    return;
  }
  btn.disabled = true; btn.textContent = '验证中…';
  gePatLoginStatus('正在验证令牌（首次约 1-5 秒）…');
  let r;
  try { r = await window.api.giteeLogin(token); }
  catch (e) { r = { ok: false, error: e.message || String(e) }; }
  btn.disabled = false; btn.textContent = '登录';
  if (r.ok) {
    gePatLoginStatus('');
    $('geToken').value = '';
    toast(`已登录 Gitee：@${r.user.login}`, true);
    await loadGitee();
  } else {
    // 没登录成功就留在输入框里，方便直接改；状态行给出原因
    gePatLoginStatus('登录失败：' + ghEsc(r.error || '未知错误'));
    toast('登录失败：' + (r.error || '未知错误'), false);
  }
}

async function geLogout() {
  if (!(await askConfirm({ title: '退出 Gitee 登录', desc: '本地保存的 Gitee Token 将被清除。', okText: '退出', danger: true }))) return;
  await window.api.giteeLogout();
  toast('已退出 Gitee 账号', true);
  await loadGitee();
}

async function geRefresh() { await loadGitee(); }

function geNewTokenPage() {
  toast('已打开 Gitee 令牌页：生成时请勾选「projects」权限（读写仓库），生成后复制粘贴到上方输入框');
  window.api.giteeOpen('https://gitee.com/profile/personal_access_tokens');
}

async function geLoadRepos(page) {
  const tbody = $('geRepoTable');
  if (page === 1) tbody.innerHTML = '<tr><td colspan="6" class="empty">加载中...</td></tr>';
  const r = await window.api.giteeRepos({ page, perPage: 20 });
  if (!r || !r.ok) { tbody.innerHTML = `<tr><td colspan="6" class="empty">${ghEsc((r && r.error) || '加载失败')}</td></tr>`; return; }
  geRepos = page === 1 ? r.repos : geRepos.concat(r.repos);
  gePage = page;
  geHasMore = !!r.hasMore;
  renderGeRepos();
}

function renderGeRepos() {
  const q = ($('geFilter').value || '').trim().toLowerCase();
  const list = q ? geRepos.filter(x => x.fullName.toLowerCase().includes(q)) : geRepos;
  const tbody = $('geRepoTable');
  $('geMoreWrap').style.display = geHasMore && !q ? '' : 'none';
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty">${q ? '没有匹配的仓库'
      : '账号下还没有仓库——点上方「+ 新建仓库」即可创建，或用下方「手动镜像」把任意 Git 地址拉到内网'}</td></tr>`;
    batchSyncHeader('ge');
    return;
  }
  tbody.innerHTML = list.map(x => `
    <tr>
      <td class="batch-cell"><input type="checkbox" class="batch-chk" data-key="${ghEsc(x.fullName)}" ${batchTables.ge && batchTables.ge.selected.has(x.fullName) ? 'checked' : ''} /></td>
      <td><strong>${ghEsc(x.fullName)}</strong>${x.description ? `<div class="gh-desc">${ghEsc(x.description)}</div>` : ''}${mirrorStatusBadges(x)}</td>
      <td>${x.private ? '<span class="pill warn">私有</span>' : '<span class="pill ok">公开</span>'}</td>
      <td>${ghEsc(x.language || '—')}</td>
      <td>${x.stars}</td>
      <td>${x.pushedAt ? ghEsc(x.pushedAt.slice(0, 10)) : '—'}</td>
      <td><div class="gh-actions row-actions">
        <button class="btn btn-default btn-sm" title="备份到内网（含私有仓库，默认每 10 分钟自动同步）" onclick="gePull('${ghEsc(x.fullName)}', this)">拉取</button>
        <button class="btn btn-default btn-sm" title="内网同名仓库 → Gitee（目标不存在会自动创建，提交后自动同步）" onclick="gePush('${ghEsc(x.fullName)}', this)">推送</button>
        <button class="btn btn-default btn-sm" title="在浏览器打开" onclick="geOpenRepo('${ghEsc(x.htmlUrl)}')"><span class="icon i-external"></span></button>
        <button class="btn btn-default btn-sm" title="打开拉取后在本机的目录" onclick="openRepoLocal('${ghEsc((config.adminUser || 'gitadmin') + '/' + x.name)}')"><span class="icon i-folder"></span></button>
      </div></td>
    </tr>`).join('');
  batchSyncHeader('ge');
}

// Gitee 镜像表批量配置：与 GitHub 对称
createBatchTable({
  id: 'ge', tbodyId: 'geRepoTable', barId: 'geBatchBar', headerChkId: 'batchAllGe',
  getAll: () => {
    const q = ($('geFilter').value || '').trim().toLowerCase();
    return q ? geRepos.filter(x => x.fullName.toLowerCase().includes(q)) : geRepos;
  },
  keyOf: x => x.fullName,
  actions: [
    { id: 'pull', label: '批量拉取', run: async k => {
        const info = geRepos.find(x => x.fullName === k);
        const r = await pullWithProgress(k, window.api.giteeMirrorPull, info, `https://gitee.com/${k}.git`);
        if (!r.ok) throw r;
      },
      afterEach: () => renderGeRepos(),
      afterAll: () => { loadLocalMirrorState(); loadMirrorSync(); } },
    { id: 'push', label: '批量推送', run: async k => {
        const r = await window.api.giteeMirrorPush({ fullName: k });
        if (!r.ok) throw r;
      },
      afterAll: () => loadMirrorSync() },
  ],
});

async function gePull(fullName, btn) {
  const info = geRepos.find(x => x.fullName === fullName);
  if (btn) { btn.disabled = true; btn.textContent = '创建中…'; }
  toast('正在创建拉取镜像…');
  try {
    const r = await pullWithProgress(fullName, window.api.giteeMirrorPull, info, `https://gitee.com/${fullName}.git`);
    if (r.ok) {
      toast(`拉取镜像已创建：内网 ${r.repo}（每 10 分钟自动同步）`, true);
      loadMirrorSync();
    } else {
      toast('失败：' + r.error, false);
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '拉取'; }
    await loadLocalMirrorState();   // 刷新「已拉取 / 一致性」徽章
  }
}

async function gePush(fullName, btn) {
  if (btn) { btn.disabled = true; btn.textContent = '推送中…'; }
  toast('正在配置推送镜像…');
  try {
    const r = await window.api.giteeMirrorPush({ fullName });
    if (r.ok) {
      toast(`推送镜像已就绪：内网 ${r.local} → ${r.remote}（提交后自动同步）`, true);
      loadMirrorSync();
    } else {
      toast('失败：' + r.error, false);
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '推送'; }
  }
}

function geOpenRepo(url) {
  window.api.giteeOpen(url).then(r => { if (r && !r.ok) toast(r.error, false); });
}

function geToggleCreate() {
  const f = $('geCreateForm');
  f.style.display = f.style.display === 'none' ? '' : 'none';
}

async function geCreateRepo() {
  const name = $('geNewName').value.trim();
  clearFieldErr('geNewName');
  if (!name) { fieldErr('geNewName', '请填写仓库名'); return; }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    fieldErr('geNewName', 'Gitee 仓库名只能用字母 / 数字开头，可含 . _ -');
    return;
  }
  const r = await window.api.giteeCreateRepo({
    name,
    isPrivate: $('geNewPrivate').checked,
    description: $('geNewDesc').value.trim(),
    autoInit: $('geNewAutoInit').checked
  });
  if (r.ok) {
    toast(`Gitee 仓库 ${r.repo.fullName} 已创建`, true);
    $('geNewName').value = '';
    $('geNewDesc').value = '';
    geToggleCreate();
    await geLoadRepos(1);
  } else {
    toast('创建失败：' + r.error, false);
  }
}

// ---- Gitee 手动镜像（任意地址） ----
async function gePullMirror() {
  const src = $('geMirrorSrc').value.trim();
  if (!src) return toast('请填写源仓库地址', false);
  const interval = $('cfgGeMirrorPullInt').value.trim() || '10m';
  const m = src.match(/^https:\/\/gitee\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  if (m) {
    const r = await window.api.giteeMirrorPull({
      cloneUrl: src,
      name: $('geMirrorName').value.trim() || m[2],
      isPrivate: true,
      interval
    });
    if (r.ok) toast(`拉取镜像已添加：内网 ${r.repo}，${interval} 内首次同步`, true);
    else toast('失败：' + r.error, false);
    return;
  }
  const r = await window.api.call('POST', '/api/v1/repos/migrate', {
    clone_addr: src,
    repo_name: $('geMirrorName').value || undefined,
    mirror: true, mirror_interval: interval, private: true
  });
  if (r.ok) toast(`拉取镜像已添加，${interval} 内自动同步`, true);
  else toast('失败：' + ((r.data && r.data.message) || r.error || ''), false);
}

async function gePushMirror() {
  const [owner, repo] = $('gePushTarget').value.split('/').map(s => s.trim());
  clearFieldErr('gePushTarget');
  if (!owner || !repo) {
    fieldErr('gePushTarget', '请填 owner/repo 格式，例如 myteam/myrepo');
    return;
  }
  const dest = $('gePushDest').value.trim();
  if (!dest) return toast('请填写目标地址', false);
  const interval = $('cfgGeMirrorPushInt').value.trim() || '8h';
  // gitee.com 目标且已登录时，主进程会把凭据嵌进地址（私有仓库也能推）
  const auth = await window.api.giteeAuthUrl(dest);
  const url = (auth && auth.ok) ? auth.url : dest;
  const r = await window.api.call('POST', `/api/v1/repos/${owner}/${repo}/push_mirrors`, {
    interval, remote_address: url, sync_on_commit: true, push_update: true
  });
  if (r.ok) toast('推送镜像已添加，提交后自动同步', true);
  else toast('失败：' + ((r.data && r.data.message) || r.error || ''), false);
}

// ---- Gitee OAuth2 授权（授权码流程） ----
function geOauthStart() {
  const clientId = $('geOauthClientId').value.trim();
  const clientSecret = $('geOauthClientSecret').value.trim();
  console.log('[gitee-oauth] 点击开始授权：clientId长度=' + clientId.length + ' secret长度=' + clientSecret.length);
  clearFieldErr('geOauthClientId'); clearFieldErr('geOauthClientSecret');
  if (!clientId || !clientSecret) {
    if (!clientId) fieldErr('geOauthClientId', '请填写 Client ID');
    if (!clientSecret) fieldErr('geOauthClientSecret', '请填写 Client Secret');
    return;
  }
  // 先把凭据存起来（gitee-oauth.js 从 store 读），再发起授权
  window.api.setConfig({ giteeOauthClientId: clientId, giteeOauthClientSecret: clientSecret }).then(() => {
    console.log('[gitee-oauth] 凭据已存，发起 giteeOauthStart…');
    return window.api.giteeOauthStart();
  }).then((r) => {
    console.log('[gitee-oauth] giteeOauthStart 返回:', JSON.stringify(r));
    if (r && !r.ok) { geLoginStatusHTML(ghEsc(r.error || '发起授权失败')); return; }
    geOauthWaiting(r);
  }).catch((e) => { console.error('[gitee-oauth] 异常:', e); geLoginStatusHTML(ghEsc(e.message || '发起授权失败')); });
}

function geOauthWaiting(r) {
  r = r || {};
  $('geOauthStartBtn').disabled = true;
  $('geOauthCancelBtn').style.display = '';
  // 浏览器没自动弹出（无默认浏览器 / 远程无 GUI）时，给出可手动点击/复制的授权链接
  const link = r.authUrl
    ? `<a href="${ghEsc(r.authUrl)}" target="_blank" style="color:var(--primary)">点此打开 Gitee 授权页</a>（或复制到任意浏览器）`
    : '';
  if (r.browserOpened === false) {
    geLoginStatusHTML(`未能自动打开浏览器${r.browserError ? '：' + ghEsc(r.browserError) : ''}。请${link}完成授权。`);
  } else {
    geLoginStatusHTML(`浏览器已打开 Gitee 授权页，确认授权后自动回来完成登录…${link ? '<br>没弹出？' + link : ''}`);
  }
}

function geOauthCancel() {
  window.api.giteeOauthCancel();
  $('geOauthStartBtn').disabled = false;
  $('geOauthCancelBtn').style.display = 'none';
  geLoginStatusHTML('已取消授权。');
}

// Gitee OAuth 事件（waiting / success / error / timeout / cancelled）
window.api.onGiteeEvent(({ event, payload }) => {
  switch (event) {
    case 'waiting':
      geOauthWaiting(payload);
      break;
    case 'success':
      $('geOauthStartBtn').disabled = false;
      $('geOauthCancelBtn').style.display = 'none';
      geLoginStatusHTML('');
      toast(`Gitee 授权成功：@${payload.user && payload.user.login}`, true);
      loadGitee();
      break;
    case 'error':
    case 'timeout':
      $('geOauthStartBtn').disabled = false;
      $('geOauthCancelBtn').style.display = 'none';
      geLoginStatusHTML(ghEsc((payload && payload.msg) || '授权失败'));
      break;
    case 'cancelled':
      $('geOauthStartBtn').disabled = false;
      $('geOauthCancelBtn').style.display = 'none';
      geLoginStatusHTML('已取消授权。');
      break;
  }
});

// ============== AI 集成 ==============
async function loadAiPage() {
  $('cfgTavily').value = config.tavilyKey || '';
  $('tavilyTestResult').textContent = '';
  // 只读模式 + 调用审计（AI 安全与可观测）
  const ro = $('mcpReadOnlyChk'); if (ro) ro.checked = !!config.mcpReadOnly;
  loadMcpAudit();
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

/** 切换 MCP 只读模式：写进 store，MCP 客户端下次启动时读取 WGS_MCP_READONLY */
async function setMcpReadOnly(on) {
  const r = await window.api.mcpSetReadOnly(!!on);
  if (!r || !r.ok) { toast("切换只读模式失败", false); return; }
  config.mcpReadOnly = !!on;
  toast(on ? "已开启只读模式：AI 只能查询，写操作会被拒绝。请重启 MCP 客户端生效" : "已关闭只读模式：AI 可执行写操作。请重启 MCP 客户端生效", true);
}

/** 读取并渲染 MCP 调用审计（最近 100 条，倒序） */
async function loadMcpAudit() {
  const tbody = $("mcpAuditTable");
  const meta = $("mcpAuditMeta");
  const r = await window.api.mcpAuditTail(100);
  if (!r || !r.ok) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="4" class="empty">读取失败：${ghEsc((r && r.error) || "未知错误")}</td></tr>`;
    return;
  }
  const items = (r.items || []).slice().reverse();
  if (meta) meta.textContent = items.length ? `共 ${items.length} 条（最近 ${items.length} 次调用）` : "";
  if (!tbody) return;
  if (!items.length) {
    tbody.innerHTML = `<tr><td colspan="4" class="empty">还没有调用记录（客户端接入并调用工具后出现）</td></tr>`;
    return;
  }
  tbody.innerHTML = items.map(e => {
    const t = e.at ? new Date(e.at).toLocaleString() : "-";
    const args = JSON.stringify(e.args || {});
    const result = e.ok
      ? `<span class="pill ok">成功</span>${e.readonly ? " <span class=\"pill warn\">只读</span>" : ""}`
      : `<span class="pill err" title="${ghEsc(e.error || "")}">失败</span>`;
    return `<tr><td style="white-space:nowrap">${ghEsc(t)}</td><td><code>${ghEsc(e.tool || "")}</code></td><td>${result}</td><td style="max-width:420px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${ghEsc(args)}"><code style="font-size:11px">${ghEsc(args)}</code></td></tr>`;
  }).join("");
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
    else if (c.registered && c.stalePaths && c.stalePaths.length) {
      // 配置里写死的入口文件已不存在（旧版本路径 bug / 安装目录被移动）：需重新接入覆盖
      state = '配置已失效（入口文件不存在），请重新接入';
      stateCls = 'var(--danger)';
    }
    else if (c.registered) { state = '已接入 WinGitServer MCP'; stateCls = 'var(--success)'; }
    else { state = '有配置但尚未接入'; stateCls = 'var(--warning)'; }
    return `
      <tr>
        <td><b>${ghEsc(c.label)}</b></td>
        <td><code>${escapeHtml(c.configPath)}</code></td>
        <td style="color:${stateCls};font-size:12px">${state}</td>
        <td><button class="btn btn-primary btn-sm" title="写入客户端配置文件，重启该客户端后生效" onclick="installMcp('${ghEsc(c.client)}')">一键接入</button></td>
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
  // 调度器落盘态与备份列表并发拉取（config 快照可能滞后于后台自动备份）
  const schedP = window.api.schedulerStatus().catch(() => null);
  const r = await window.api.backupList();
  if (!r) return;
  $('backupDir').textContent = r.dir || '-';
  const bd = $('cfgBackupDir'); if (bd && document.activeElement !== bd) bd.value = config.backupDir || '';
  loadBackupEncryption();
  $('cfgAutoEnabled').value = String(!!config.autoBackupEnabled);
  const preset = $('cfgAutoPreset');
  // 自定义 cron 非空 → 下拉切到「自定义」并展开表达式输入框
  if (config.autoBackupCron && preset) {
    preset.value = 'custom';
  } else if (preset && !['daily', 'weekly', 'monthly'].includes(preset.value)) {
    preset.value = 'weekly';
  }
  onBackupPresetChange();
  const cron = $('cfgAutoCron'); if (cron) cron.value = config.autoBackupCron || '';
  $('cfgAutoKeep').value = config.autoBackupKeep || 10;
  $('cfgCopyEnabled').value = String(!!config.backupCopyEnabled);
  $('cfgCopyPath').value = config.backupCopyPath || '';
  $('cfgCopyKeep').value = config.backupCopyKeep || 12;
  const sched = await schedP;
  // 内存态优先（本次会话跑过），否则落盘态，再退回 config 快照
  const lastAt = sched?.lastRunAt || sched?.storeLastRunAt || config.lastAutoBackupAt;
  const lastOk = sched
    ? (sched.lastRunAt ? sched.lastRunOk !== false : sched.storeLastRunOk !== false)
    : (config.lastAutoBackupOk !== false);
  if (lastAt) {
    const ok = lastOk ? '<span class="icon i-check"></span> 成功' : '<span class="icon i-close"></span> 失败';
    $('lastAutoBackup').textContent = `上次自动备份：${new Date(lastAt).toLocaleString()}（${ok}）`;
  } else {
    $('lastAutoBackup').textContent = '尚未执行过自动备份';
  }
  const tbody = $('backupTable');
  if (!r.items?.length) { tbody.innerHTML = '<tr><td colspan="5" class="empty">暂无备份——点上方「开始备份」创建第一份</td></tr>'; return; }
  tbody.innerHTML = r.items.map(b => `
    <tr>
      <td><code>${escapeHtml(b.name)}</code></td>
      <td>${fmtSize(b.size)}</td>
      <td>${new Date(b.mtime).toLocaleString()}</td>
      <td><span id="bakCheck_${ghEsc(b.name)}" style="font-size:12px">未校验</span></td>
      <td><div class="gh-actions">
        <button class="btn btn-default btn-sm" title="校验 gzip 完整性 + 成员 + MANIFEST" onclick="verifyBackupOne('${ghEsc(b.name)}','${b.path.replace(/\\/g, '\\\\')}')">校验</button>
        <button class="btn btn-default btn-sm" onclick="doRestore('${b.path.replace(/\\/g, '\\\\')}', this)">恢复</button>
        <button class="btn btn-danger btn-sm" onclick="doDeleteBackup('${b.path.replace(/\\/g, '\\\\')}')">删除</button>
      </div></td>
    </tr>`).join('');
  const bk = $('bakKeep'); if (bk) bk.value = config.autoBackupKeep || 10;
}

/** 校验单个备份完整性，结果写进该行「完整性」列 */
async function verifyBackupOne(name, path) {
  const cell = $('bakCheck_' + name);
  if (cell) cell.textContent = '校验中…';
  let r = await window.api.backupVerify(path);
  if (r && r.needsPassphrase) {
    const pass = await askSecret({ title: '输入备份口令', desc: '该备份已加密，请输入创建时设置的口令', okText: '解密校验' });
    if (pass == null) { if (cell) cell.textContent = '已取消'; return; }
    r = await window.api.backupVerify(path, pass);
  }
  if (!r || !r.ok) {
    if (cell) { cell.innerHTML = '<span class="pill err">损坏</span>'; cell.title = r?.error || ''; }
    return toast(`校验失败：${r?.error || '未知'}`, false);
  }
  if (cell) cell.innerHTML = '<span class="pill ok">完整</span>';
  toast(`${name} 校验通过（${r.members} 个成员）`, true);
}

/** 恢复一键到底：先校验（损坏的备份不覆盖数据库）→ 恢复（按钮 busy + 过程提示实时显示每一步）
 *  → 成功后自动走与「启动服务」相同的链路重启服务，不用再手动点启动 */
async function doRestore(path, btn) {
  if (btn && btn.disabled) return;
  if (!(await askConfirm({
    title: '恢复备份',
    desc: '恢复将停止 Gitea 服务并覆盖当前数据库；恢复前会自动备份当前状态，完成后自动重启服务。',
    okText: '开始恢复',
    danger: true,
  }))) return;
  let pass = '';
  let v = await window.api.backupVerify(path);
  if (v && v.needsPassphrase) {
    pass = await askSecret({ title: '输入备份口令', desc: '该备份已加密，请输入创建时设置的口令', okText: '解密' });
    if (pass == null) return;
    v = await window.api.backupVerify(path, pass);
  }
  if (v && !v.ok) {
    toast('恢复中断：备份不完整（' + (v.error || '未知原因') + '），请换一份或重新备份', false);
    return;
  }
  const name = String(path).split(/[\\/]/).pop();
  const cell = $('bakCheck_' + name);
  if (cell && v && v.ok) cell.innerHTML = '<span class="pill ok">完整</span>';
  if (btn) { btn.disabled = true; btn.textContent = '恢复中…'; }
  const prog = $('backupProgress');
  svcBusy = true;   // 服务状态轮询期间不覆盖空闲摘要
  if (prog) prog.textContent = '正在恢复备份…';
  try {
    const r = await window.api.backupRestore(path, pass);
    if (r.ok) {
      const sr = await runServiceStart(true);
      const ok = !!(sr && sr.ok);
      let msg = ok ? '恢复完成，服务已自动重启' : '恢复完成，但服务未能自动启动——请点顶部「启动服务」';
      if (r.preRecoveryBackup) msg += `\n恢复前快照：${r.preRecoveryBackup}`;
      if (r.configSynced && r.configSynced.length) {
        msg += `\n已按备份配置同步：${r.configSynced.join('、')}`;
      }
      toast(msg, ok);
    } else {
      // 恢复失败：优先说明自动回滚的结果，再给出快照位置与「服务已停」的下一步
      let m = '恢复失败：' + (r.error || '');
      if (r.rolledBack === true) m += '；已自动回滚到恢复前快照';
      else if (r.rolledBack === false) m += '；自动回滚未成功';
      if (r.preRecoveryBackup) m += '；快照：' + r.preRecoveryBackup;
      m += '。Gitea 已停止——确认数据可用后请点顶部「启动服务」';
      toast(m, false);
      if (prog) prog.textContent = '恢复失败' + (r.rolledBack === true ? '（已回滚）' : '');
    }
  } finally {
    svcBusy = false;
    if (btn) { btn.disabled = false; btn.textContent = '恢复'; }
    if (prog) prog.textContent = '';
    await refreshStatus();
  }
}

/** 顺序校验全部备份并标记状态 */
async function verifyAllBackups() {
  const r = await window.api.backupList();
  const items = r?.items || [];
  if (!items.length) return toast('没有可校验的备份', false);
  toast(`正在校验 ${items.length} 份备份…`);
  let bad = 0;
  let pass = '';
  for (const b of items) {
    let rv = await window.api.backupVerify(b.path, pass);
    if (rv && rv.needsPassphrase) {
      pass = await askSecret({ title: '输入备份口令', desc: '存在加密备份，请输入创建时设置的口令', okText: '解密校验' }) || '';
      if (!pass) return;
      rv = await window.api.backupVerify(b.path, pass);
    }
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
  if (!(await askConfirm({
    title: '清理旧备份',
    desc: `按规则清理旧备份：${desc}，最新一份始终保留。`,
    okText: '清理',
  }))) return;
  const r = await window.api.backupCleanup({ keep, maxTotalBytes: maxBytes });
  if (r?.ok) {
    toast(`清理完成：删除 ${r.removed.length} 份，释放 ${fmtSize(r.freed)}`, true);
    await loadBackups();
  } else {
    toast('清理失败：' + (r?.error || ''), false);
  }
}

async function doBackup() {
  if (backupInFlight) return;
  const btn = $('btnDoBackup');
  if (btn.disabled) return;
  backupInFlight = true;
  btn.disabled = true;
  btn.textContent = '备份中…';
  const prog = $('backupProgress');
  svcBusy = true;   // 服务状态轮询期间不覆盖空闲摘要
  if (prog) prog.textContent = '正在备份…';
  try {
    const r = await window.api.backupCreate();
    if (r.ok) {
      let msg = `备份成功：${fmtSize(r.size)}`;
      if (r.nasCopy) msg += `（已复制到 NAS）`;
      if (r.sensitive && !r.encrypted) msg += '。注意：备份含凭据（app.ini 口令 / 数据库内容），请加密存放或开启「加密备份」';
      else if (r.encrypted) msg += '（已加密）';
      toast(msg, true);
    } else {
      toast('备份失败：' + (r.error || ''), false);
    }
    await loadBackups();
  } finally {
    backupInFlight = false;
    svcBusy = false;
    btn.disabled = false;
    btn.textContent = '开始备份';
    if (prog) prog.textContent = '';
  }
}

async function doDeleteBackup(path) {
  if (!(await askConfirm({
    title: '删除备份',
    desc: '确认删除此备份文件？',
    okText: '删除',
    danger: true,
  }))) return;
  const r = await window.api.backupDelete(path);
  if (r.ok) { toast('已删除', true); await loadBackups(); }
  else toast('删除失败：' + (r.error || ''), false);
}

async function saveAutoBackup() {
  const preset = $('cfgAutoPreset').value;
  const cronVal = preset === 'custom' ? $('cfgAutoCron').value.trim() : '';
  if (preset === 'custom' && cronVal && !/^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/.test(cronVal)) {
    return toast('cron 表达式需为 5 段（分 时 日 月 周），例如 0 3 * * *', false);
  }
  const r = await window.api.setConfig({
    autoBackupEnabled: $('cfgAutoEnabled').value === 'true',
    autoBackupPreset: preset,
    autoBackupCron: cronVal,
    autoBackupKeep: parseInt($('cfgAutoKeep').value) || 10,
    backupCopyEnabled: $('cfgCopyEnabled').value === 'true',
    backupCopyPath: $('cfgCopyPath').value.trim(),
    backupCopyKeep: parseInt($('cfgCopyKeep').value) || 12
  });
  if (r && !r.ok) return toast('保存失败：' + (r.error || '未知错误'), false);
  Object.assign(config, {
    autoBackupEnabled: $('cfgAutoEnabled').value === 'true',
    autoBackupPreset: preset, autoBackupCron: cronVal,
    backupCopyEnabled: $('cfgCopyEnabled').value === 'true',
    backupCopyPath: $('cfgCopyPath').value.trim(),
    backupCopyKeep: parseInt($('cfgCopyKeep').value) || 12
  });
  toast('自动备份设置已保存，调度器已按新计划重载');
}

/** 一键开启自动备份：套用推荐配置（每天凌晨 3 点、保留最近 10 份）并立即生效，
 *  不用逐项理解「频率 / 保留份数 / cron」这些概念——想再细调随时改表单 */
async function enableAutoBackupPreset() {
  $('cfgAutoEnabled').value = 'true';
  $('cfgAutoPreset').value = 'daily';
  onBackupPresetChange();
  $('cfgAutoKeep').value = 10;
  await saveAutoBackup();
  toast('自动备份已开启：每天凌晨 3 点自动打包数据库与配置，保留最近 10 份', true);
}

/** 备份频率下拉切换：custom 时展开 cron 表达式输入框 */
function onBackupPresetChange() {
  const row = $('cfgAutoCronRow');
  if (row) row.style.display = $('cfgAutoPreset').value === 'custom' ? '' : 'none';
}

/** 保存备份目录（立即生效：手动备份 / 定时备份 / 清理都按新目录读写，旧目录文件不动） */
async function saveBackupDir() {
  const dir = $('cfgBackupDir').value.trim();
  const r = await window.api.setConfig({ backupDir: dir });
  if (r && !r.ok) return toast('保存失败：' + (r.error || '未知错误'), false);
  config.backupDir = dir;
  const msg = $('backupDirMsg');
  if (msg) { msg.textContent = '已保存，立即生效'; msg.style.color = 'var(--success)'; setTimeout(() => { msg.textContent = ''; }, 2500); }
  toast('备份目录已保存：' + (dir || '（默认 AppData 目录）'), true);
  await loadBackups();
}


/** 备份加密设置：口令不回填，只提示是否已设置 */
function loadBackupEncryption() {
  const chk = $('cfgBackupEncrypt');
  if (chk) chk.checked = !!config.backupEncrypt;
  const pass = $('cfgBackupPass');
  if (pass) { pass.value = ''; pass.placeholder = config.backupPassphrase ? '已设置（留空保持不变）' : '至少 8 位；恢复时必须输入同一口令'; }
  const msg = $('backupEncMsg');
  if (msg) msg.textContent = config.backupEncrypt ? (config.backupPassphrase ? '已开启加密备份（新备份加密）' : '已开启加密但未设口令——备份会失败') : '未开启：备份为明文 tar.gz';
}

async function saveBackupEncryption() {
  const on = !!$('cfgBackupEncrypt')?.checked;
  const pass = ($('cfgBackupPass')?.value || '').trim();
  if (on && !pass && !config.backupPassphrase) return toast('开启加密备份前请先设置口令（至少 8 位）', false);
  if (pass && pass.length < 8) return toast('口令至少 8 位', false);
  const patch = { backupEncrypt: on };
  if (pass) patch.backupPassphrase = pass;
  const r = await window.api.setConfig(patch);
  if (!r || !r.ok) return toast('保存失败：' + ((r && r.error) || '未知错误'), false);
  config.backupEncrypt = on;
  if (pass) config.backupPassphrase = pass;
  $('cfgBackupPass').value = '';
  loadBackupEncryption();
  toast(on ? '已开启加密备份：新备份将加密' : '已关闭加密备份：新备份为明文', true);
}

async function copyRotationChecklist() {
  const el = $('rotationChecklist');
  const text = el ? el.innerText.trim() : '';
  try { await navigator.clipboard.writeText(text); toast('轮换清单已复制', true); }
  catch { toast('复制失败，请手动选择复制', false); }
}
/** 在资源管理器打开当前备份目录 */
async function openBackupDir() {
  const r = await window.api.backupOpenDir();
  if (r && !r.ok) toast('打开失败：' + (r.error || ''), false);
}

async function runNow(btn) {
  if (btn) { btn.disabled = true; btn.textContent = '执行中…'; }
  toast('开始执行自动备份...', 'warn');
  try {
    const r = await window.api.schedulerRunNow();
    if (r.ok) { toast('自动备份执行完成', true); await loadBackups(); }
    else if (r.skipped) toast('上一次备份仍在进行中，已跳过本次请求——等它完成后再看结果即可', false);
    else toast('执行失败：' + (r.error || ''), false);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '立即跑一次'; }
  }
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
    view.innerHTML = '<span class="placeholder">暂无日志，启动服务后实时输出会出现在这里</span>';
  } else {
    view.innerHTML = lines.map(l =>
      l.kind === 'err'
        ? `<span class="err">[err]</span> ${escapeHtml(l.text)}\n`
        : `<span>[out]</span> ${escapeHtml(l.text)}\n`
    ).join('');
  }
  view.scrollTop = view.scrollHeight;
}
function autoRefreshToggle() {
  if (logAutoTimer) {
    clearInterval(logAutoTimer); logAutoTimer = null; logAutoOn = false;
    $('autoRefreshLabel').textContent = '开启自动刷新';
  } else {
    startLogAutoRefresh();
  }
}
/** 启动日志自动刷新（切回日志页时按用户上次选择恢复） */
function startLogAutoRefresh() {
  if (logAutoTimer) return;
  logAutoTimer = setInterval(refreshLogs, 2000);
  logAutoOn = true;
  $('autoRefreshLabel').textContent = '关闭自动刷新';
}
async function clearLogs() {
  if (!(await askConfirm({
    title: '清空日志缓冲',
    desc: '清空当前缓冲区里的 Gitea 运行日志？',
    okText: '清空',
  }))) return;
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
  if (!(await askConfirm({
    title: '截断日志文件',
    desc: `截断 ${name}？只保留最近 2000 行，其余历史内容将丢失。`,
    okText: '截断',
  }))) return;
  const r = await window.api.truncateFileLog(name);
  if (r?.ok) { toast(`${name} 已截断（保留 ${r.kept} 行）`, true); await loadLogFiles(); }
  else toast('截断失败：' + (r?.error || ''), false);
}

async function deleteLogFile(name) {
  if (!(await askConfirm({
    title: '删除日志文件',
    desc: `删除日志文件 ${name}？`,
    okText: '删除',
    danger: true,
  }))) return;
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
          toast('下载完成，正在自动初始化并启动服务…', true);
          setTimeout(giteaInstallInit, 800);
          // 一键到底：下载完成自动接续完整启动链路（已在运行时会优雅返回「已在运行」）
          setTimeout(() => { runServiceStart(); }, 900);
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
  const failHint = () => {
    // 全部镜像失败时不只留一句报错：给出「选本地文件」这条现成的出路
    const st = $('giteaInstallStatus');
    if (st) st.textContent = '所有镜像均失败：可点「选择本地 gitea.exe」用你手动下载的文件，或稍后重试';
  };
  try {
    const r = await window.api.giteaInstallDownload();
    if (!r?.ok) {
      toast('下载失败：' + (r?.error || '未知错误'), false);
      $('giteaInstallDownload').disabled = false;
      $('giteaInstallDownload').textContent = '⬇ 重试下载';
      failHint();
    }
  } catch (e) {
    toast('下载异常：' + e.message, false);
    $('giteaInstallDownload').disabled = false;
    $('giteaInstallDownload').textContent = '⬇ 重试下载';
    failHint();
  }
}

async function giteaInstallOpenDir() {
  await window.api.giteaInstallOpenDir();
}

async function giteaInstallPick() {
  const r = await window.api.giteaInstallPick();
  if (r?.ok) {
    toast('已选用本地 gitea.exe，正在自动初始化并启动服务…', true);
    setTimeout(giteaInstallInit, 500);
    // 与一键下载同款闭环：本地文件就位后自动接续启动链路
    setTimeout(() => { runServiceStart(); }, 700);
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
let pgCurVersion = '';
async function pgInstallInit() {
  const s = await window.api.pgInstallStatus();
  if (!s) return;
  pgCurVersion = s.installedVersion || '';
  // 升级版本下拉：列出已知版本，当前版本带标记
  const upSel = $('pgUpgradeVersion');
  if (upSel) {
    upSel.innerHTML = (s.knownVersions || []).map(v =>
      `<option value="${ghEsc(v)}"${v === pgCurVersion ? ' selected' : ''}>${ghEsc(v)}${v === pgCurVersion ? '（当前）' : ''}</option>`).join('');
  }
  const upBtn = $('pgUpgradeBtn');
  if (upBtn) upBtn.style.display = s.installed ? '' : 'none';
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

/** PG 升级：自动备份 → 停服 → 换二进制 → 新 initdb → 提示到备份页恢复 */
async function pgUpgradeStart() {
  const sel = $('pgUpgradeVersion');
  const version = sel ? sel.value : '';
  if (!version) { toast('没有可选版本', false); return; }
  if (version === pgCurVersion) { toast(`当前已是 ${version}，无需升级`); return; }
  const okGo = await askConfirm({
    title: `升级 PostgreSQL 到 ${version}`,
    desc: `升级将自动执行：\n① 备份当前数据（pg_dump tar.gz，存入备份目录）\n② 停止 PG 服务\n③ 替换二进制并初始化全新数据目录\n\n旧数据目录保留为 pgdata.bak-${version}；升级完成后请到「备份恢复」页恢复最新备份（跨大版本必须恢复，否则是空库）。\n\n确定开始升级？（下载约 180-200 MB，过程中请勿关闭应用）`
  });
  if (!okGo) return;
  const btn = $('pgUpgradeBtn');
  btn.disabled = true;
  btn.innerHTML = '升级中…';
  $('pgInstallProgress').style.display = 'block';
  $('pgInstallBar').style.width = '0%';
  try {
    const r = await window.api.pgUpgrade(version);
    if (r?.ok) {
      toast('升级完成。' + (r.hint || ''), true);
      $('pgInstallStatus').textContent = '升级完成，请到「备份恢复」页恢复数据';
    } else {
      toast('升级失败：' + (r?.error || '未知错误'), false);
    }
  } catch (e) {
    toast('升级异常：' + e.message, false);
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<span class="icon i-download"></span> 升级并迁移数据';
    refreshPgCfg();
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
  ensurePgSuperPwd();
}

/** PG 超级用户口令：懒加载（进 PG 页才取），显示/隐藏切换 */
async function ensurePgSuperPwd() {
  const el = $('pgSuperPwd');
  if (!el || el.value) return;
  const r = await window.api.pgCredentials();
  if (r?.ok) el.value = r.pgSuperPassword || '(未生成，先完成初始化)';
}

function togglePgSuperPwd() {
  const el = $('pgSuperPwd');
  if (!el) return;
  el.type = el.type === 'password' ? 'text' : 'password';
  const btn = el.nextElementSibling;
  if (btn) btn.textContent = el.type === 'password' ? '显示' : '隐藏';
}

async function copyPgSuperPwd() {
  await ensurePgSuperPwd();
  const el = $('pgSuperPwd');
  if (!el?.value || el.value.startsWith('(未生成')) return toast('超级密码尚未生成', false);
  try {
    await navigator.clipboard.writeText(el.value);
    toast('postgres 超级密码已复制', true);
  } catch {
    toast('复制失败，请「显示」后手动选中', false);
  }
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

/** 停止 PG（pg_ctl -m fast）；Gitea 还在跑时先确认（依赖关系在确认弹窗里说明，不常驻页面） */
async function pgStopNow() {
  const st = await window.api.serviceStatus();
  if (st && st.gitea && st.gitea.running) {
    if (!(await askConfirm({
      title: '停止 PostgreSQL',
      desc: 'Gitea 服务正在运行，停止 PG 会导致 Gitea 数据库连接中断。确定继续吗？',
      okText: '停止 PG',
      danger: true,
    }))) return;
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

/** 保存 pg_dump 工具路径（备份/恢复立即生效；清空 = 恢复自动探测） */
async function savePgDumpPath() {
  const p = $('cfgPgDumpPath').value.trim();
  const r = await window.api.setConfig({ pgDumpPath: p });
  if (r && !r.ok) return toast('保存失败：' + (r.error || '未知错误'), false);
  config.pgDumpPath = p;
  const hint = $('pgDumpHint');
  if (hint) hint.textContent = p ? '已手动指定' : '未指定（自动探测内置 / 已安装的 PG）';
  toast(p ? 'pg_dump 路径已保存，备份/恢复立即使用' : '已清除，恢复自动探测', true);
}

/** 文件选择对话框挑 pg_dump.exe */
async function pgPickDump() {
  const r = await window.api.pgPickDump();
  if (r && r.ok && r.path) $('cfgPgDumpPath').value = r.path;
}

async function clearPgDumpPath() {
  $('cfgPgDumpPath').value = '';
  await savePgDumpPath();
}

async function giteaInstallUpgrade() {
  if (!(await askConfirm({
    title: '升级 Gitea',
    desc: '升级会重启服务，旧版本保留为 .bak。',
    okText: '继续升级',
  }))) return;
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
  if (!(await askConfirm({
    title: '回滚 Gitea',
    desc: '回滚会恢复 .bak 版本，是否继续？',
    okText: '回滚',
  }))) return;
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
    const act = r.gitea.hasUpdate ? '<button class="btn btn-primary btn-sm" onclick="jumpToUpgrade(\'gitea\')">去升级</button>' : '<span style="font-size:12px;color:var(--text-mute)">—</span>';
    items.push(`<tr><td>Gitea</td><td>当前 ${r.gitea.current || '未安装'}</td><td>最新 ${r.gitea.latest}</td><td>${tag}</td><td>${act}</td></tr>`);
  }
  if (r.postgres.latest) {
    const tag = r.postgres.hasUpdate ? '<span class="pill warn">有新版本</span>' : '<span class="pill ok">已是最新</span>';
    const act = r.postgres.hasUpdate ? '<button class="btn btn-primary btn-sm" onclick="jumpToUpgrade(\'pg\')">去升级</button>' : '<span style="font-size:12px;color:var(--text-mute)">—</span>';
    items.push(`<tr><td>PostgreSQL</td><td>当前 ${r.postgres.current || '未安装'}</td><td>最新 ${r.postgres.latest}</td><td>${tag}</td><td>${act}</td></tr>`);
  }
  out.innerHTML = items.join('') || '<tr><td colspan="5">暂未获取到版本信息</td></tr>';
  return r;
}

/** 版本检测「去升级」：跳到对应组件的二进制管理卡并滚动定位（升级动作在各自卡片内执行） */
function jumpToUpgrade(which) {
  if (which === 'gitea') {
    gotoPage('giteaCfg');
    setTimeout(() => { const el = document.getElementById('giteaInstallCard'); if (el) el.scrollIntoView({ block: 'center' }); }, 350);
  } else {
    gotoPage('pgCfg');
    setTimeout(() => { const el = document.getElementById('pgInstallCard'); if (el) el.scrollIntoView({ block: 'center' }); }, 350);
  }
}

/** About 卡「更改 / 打开」：目录设置分散在各页，从这里一键跳转定位 */
function jumpToDataDirs() {
  setSettingsTab('service');
  setTimeout(() => {
    const card = document.getElementById('dataDirsCard');
    if (card) card.scrollIntoView({ block: 'center' });
    const input = document.getElementById('cfgGiteaWorkPath');
    if (input) input.focus();
  }, 350);
}

function jumpToBackupDir() {
  gotoPage('backup');
  setTimeout(() => { const el = document.getElementById('backupDirCard'); if (el) el.scrollIntoView({ block: 'center' }); }, 350);
}

async function openProgramDir() {
  const r = await window.api.storageOpenDir('programDir');
  if (r && !r.ok) toast('打开失败：' + (r.error || '未知错误'), false);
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
    } else if (s.unsupported) {
      $('updStatus').textContent = '此构建不支持应用内更新（缺更新配置），请使用安装版';
      $('updBtnCheck').disabled = true;
      $('updBtnDownload').disabled = true;
    } else {
      // 界面刷新/重开后据更新器真实状态恢复按钮（否则下载完成后重开界面按钮仍禁用）
      if (s.downloaded) {
        $('updProgress').textContent = `下载完成（${s.downloaded.version || ''}），可安装并重启`;
        $('updBtnInstall').disabled = false;
        $('updStatus').textContent = `已下载更新：${s.downloaded.version || ''}`;
      } else if (s.available) {
        $('updStatus').textContent = `有新版本：${s.available.version || '?'}`;
        $('updBtnDownload').disabled = false;
      } else if (s.checking) {
        $('updStatus').textContent = '检查中…';
      }
    }
  }
  window.api.onUpdaterEvent(({ event, payload }) => {
    switch (event) {
      case 'checking':        $('updStatus').textContent = '检查中…'; break;
      case 'available':       $('updStatus').textContent = `有新版本：${payload?.version || '?'}`; $('updBtnDownload').disabled = false; toast(`新版本 ${payload?.version} 可用`, true); break;
      case 'not-available':   $('updStatus').textContent = `已是最新（${s?.appVersion || ''}）`; toast('已是最新版本'); break;
      case 'progress':        $('updProgress').textContent = `下载中：${Math.floor(payload?.percent || 0)}% (${fmtSize(payload?.transferred)} / ${fmtSize(payload?.total)})`; break;
      case 'downloaded':      $('updProgress').textContent = '下载完成'; $('updBtnInstall').disabled = false; toast('更新已下载'); break;
      case 'error':
        if (payload?.unsupported) {
          // 缺 app-update.yml 等「此构建不支持」：降级为提示，禁用按钮，不弹错误 toast
          $('updStatus').textContent = '此构建不支持应用内更新（缺更新配置），请使用安装版';
          $('updBtnCheck').disabled = true;
          $('updBtnDownload').disabled = true;
        } else {
          $('updStatus').textContent = '更新出错：' + (payload?.message || '?');
          toast('更新失败：' + (payload?.message || ''), false);
        }
        break;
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
  if (!(await askConfirm({
    title: '安装更新',
    desc: '安装更新将关闭应用并重启。',
    okText: '安装并重启',
  }))) return;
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
  // 分组排序：站点 → 常用 → 安全 → 服务 → 高级
  const sectionOrder = ['app', 'server', 'repository', 'service', 'mailer', 'actions', 'webhook', 'attachment', 'lfs', 'session', 'picture', 'api', 'log', 'security', 'other'];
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
  if (!(await askConfirm({
    title: '重启 Gitea',
    desc: '立即重启 Gitea？运行中的 SSH / Web 连接会短暂中断。',
    okText: '重启',
  }))) return;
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

/** 随机生成 32 位十六进制会话密钥填入 [security] SECRET_KEY（不自动保存，用户确认后点「保存并重启」） */
function giteaCfgGenSecret() {
  const el = $('cfg_security_SECRET_KEY');
  if (!el) return toast('请先加载 Gitea 配置', false);
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  el.value = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
  toast('已生成新密钥（尚未保存）；保存并重启后所有登录会话将失效', 'warn');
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
  // 上次自动备份：优先 scheduler 落盘态（config 快照可能陈旧）
  const lastAt = sched?.storeLastRunAt || config.lastAutoBackupAt;
  const lastOk = sched ? (sched.storeLastRunOk !== false) : (config.lastAutoBackupOk !== false);
  if (lastAt) {
    const ok = lastOk ? '<span class="pill ok">成功</span>' : '<span class="pill err">失败</span>';
    $('sysLastBackup').innerHTML = `${new Date(lastAt).toLocaleString()} ${ok}`;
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
// ============ 创建类操作防重复提交 ============
// 这些操作只把按钮置 disabled 或不加标记，双击（或两个入口同时触发）仍会重复提交：
// Issue / 组织 / 镜像 / Webhook 都不会被 Gitea 去重，会真实产生重复对象。
// 按函数名做 in-flight 去重：执行期间同名调用直接忽略。
const inFlightOps = new Set();
function guardOp(name, fn) {
  return async (...args) => {
    if (inFlightOps.has(name)) return;
    inFlightOps.add(name);
    try { return await fn(...args); }
    finally { inFlightOps.delete(name); }
  };
}
[
  'createRepo', 'createUser', 'createIssueForRepo', 'repoCreatePr', 'repoHookAdd',
  'repoPushMirrorAdd', 'repoBranchCreate', 'createOrg', 'addOrgMember', 'addCollab',
  'ghCreateRepo', 'pullMirror', 'pushMirror', 'userGenerateToken'
].forEach((n) => {
  if (typeof window[n] === 'function') window[n] = guardOp(n, window[n]);
});

// 批量操作事件委托（挂一次，survive tbody innerHTML 重绘）：
//   tbody change → 单行勾选切换；动作条 click → 跑对应动作 / 取消。
// 读 e.target.dataset.key / data-act，不在行模板里写内联 handler。
['repo', 'gh', 'ge'].forEach(id => {
  const st = batchTables[id];
  if (!st) return;
  const tbody = $(st.tbodyId);
  if (tbody) {
    tbody.addEventListener('change', e => {
      if (e.target.matches('input.batch-chk')) batchToggle(id, e.target.dataset.key, e.target.checked);
    });
  }
  const bar = $(st.barId);
  if (bar) {
    bar.addEventListener('click', e => {
      const b = e.target.closest('button[data-act]');
      if (!b || st.running) return;
      if (b.dataset.act === '__cancel') return batchClearSelection(id);
      runBatch(id, b.dataset.act);
    });
  }
});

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
  // 服务状态轻轮询：崩溃 / 被外部停掉时，状态点与「服务未运行」横幅能及时跟上，
  // 不用等用户切换页面或点按钮才发现。窗口隐藏到托盘时跳过，避免空转。
  setInterval(() => { if (!document.hidden && !svcBusy) refreshStatus(); }, 10000);
  // 局域网 IP 变化感知：注释一直写「每 60s 探一次」，但此前只在进仪表盘时探一次，
  // 换了 IP 必须重进页面才提示。按注释补上定时器（只在仪表盘停留时探）。
  setInterval(() => {
    if (!document.hidden && document.getElementById('page-dashboard')?.classList.contains('active')) checkLanIpChange();
  }, 60_000);
})();



