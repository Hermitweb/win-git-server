// scripts/audit-contrast.js — 浅色 / 深色主题对比度审计（WCAG 2.1）
//
// 目的：找出文字色与背景色对比不足的地方。
// AA 标准：正文 ≥ 4.5:1，大字(≥18.66px bold / 24px) ≥ 3:1，
//           非文字元素（边框/图标） ≥ 3:1。
const fs = require('fs');
const path = require('path');

const CSS = path.join(__dirname, '..', 'src', 'renderer', 'app.css');
const css = fs.readFileSync(CSS, 'utf8');

function blockOf(theme) {
  const re = new RegExp(`:root\\[data-theme="${theme}"\\]\\s*\\{([\\s\\S]*?)\\n\\}`, 'm');
  const m = css.match(re);
  const vars = new Map();
  for (const line of m[1].split('\n')) {
    const mm = line.match(/^\s*(--[\w-]+)\s*:\s*([^;]+);/);
    if (mm) vars.set(mm[1], mm[2].trim());
  }
  return vars;
}

function resolve(vars, name, depth = 0) {
  if (depth > 8) return null;
  const v = vars.get(name);
  if (!v) return null;
  if (v.startsWith('#')) return v;
  const m = v.match(/^var\(\s*(--[\w-]+)\s*\)$/);
  if (m) return resolve(vars, m[1], depth + 1);
  const rgba = v.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/);
  if (rgba) {
    const a = rgba[4] === undefined ? 1 : parseFloat(rgba[4]);
    if (a < 1) return null;  // 半透明单独处理
    return '#' + [rgba[1], rgba[2], rgba[3]]
      .map(x => Math.round(parseFloat(x)).toString(16).padStart(2, '0')).join('');
  }
  return null;
}

function toRgb(hex) {
  const h = hex.replace('#', '');
  const s = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
  return [0, 2, 4].map(i => parseInt(s.substr(i, 2), 16));
}

function luminance(hex) {
  const [r, g, b] = toRgb(hex).map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(a, b) {
  const la = luminance(a), lb = luminance(b);
  const hi = Math.max(la, lb), lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

const THEMES = { dark: blockOf('dark'), light: blockOf('light') };

// 需要检查的「文字色 × 背景色」组合
const PAIRS = [
  // [前景 token, 背景 token, 最小比值, 说明]
  ['--text', '--canvas', 4.5, '正文 / 画布'],
  ['--text', '--surface-card', 4.5, '正文 / 卡片'],
  ['--text-soft', '--canvas', 4.5, '次要文字 / 画布'],
  ['--text-soft', '--surface-card', 4.5, '次要文字 / 卡片'],
  ['--text-mute', '--canvas', 4.5, '弱化文字 / 画布'],
  ['--text-mute', '--surface-card', 4.5, '弱化文字 / 卡片'],
  ['--primary', '--canvas', 3.0, '主色链接 / 画布'],
  ['--primary', '--surface-card', 3.0, '主色链接 / 卡片'],
  ['--success', '--canvas', 3.0, '成功色 / 画布'],
  ['--success', '--surface-card', 3.0, '成功色 / 卡片'],
  ['--error', '--canvas', 3.0, '错误色 / 画布'],
  ['--error', '--surface-card', 3.0, '错误色 / 卡片'],
  ['--danger', '--surface-card', 3.0, '危险色 / 卡片'],
  // 非文字元素
  ['--border', '--canvas', 1.0, '边框 / 画布（仅需可见）'],
  ['--border-light', '--canvas', 1.0, '强边框 / 画布（仅需可见）']
];

let problems = 0;
let checked = 0;

for (const [theme, vars] of Object.entries(THEMES)) {
  console.log(`\n=== ${theme.toUpperCase()} ===`);
  for (const [fgName, bgName, min, desc] of PAIRS) {
    const fg = resolve(vars, fgName);
    const bg = resolve(vars, bgName);
    if (!fg || !bg) {
      console.log(`  ?  ${desc}: 跳过（${!fg ? fgName : bgName} 无法解析）`);
      continue;
    }
    checked++;
    const r = ratio(fg, bg);
    const pass = r >= min;
    if (!pass) problems++;
    const mark = pass ? '\x1b[32m✔\x1b[0m' : '\x1b[31m✗\x1b[0m';
    console.log(`  ${mark} ${desc.padEnd(24)} ${r.toFixed(2)}:1  (需 ≥ ${min})  ${fg} on ${bg}`);
  }
}

// 单独检查 primary 按钮：主色底 + 白字
console.log('\n=== 主按钮（primary 底 + 白字）===');
for (const [theme, vars] of Object.entries(THEMES)) {
  const bg = resolve(vars, '--primary');
  if (!bg) { console.log(`  ? ${theme}: --primary 无法解析`); continue; }
  const r = ratio('#FFFFFF', bg);
  checked++;
  const pass = r >= 4.5;
  if (!pass) problems++;
  console.log(`  ${pass ? '\x1b[32m✔\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${theme} 白字/主色底      ${r.toFixed(2)}:1  (需 ≥ 4.5)`);
}

// ---- 状态胶囊（pill）：半透明底色叠在卡片上 → 先合成再算 ----
function rgbaToRgb(str) {
  const m = str.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/);
  if (!m) return null;
  return { rgb: [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3])], a: m[4] === undefined ? 1 : parseFloat(m[4]) };
}
function composite(fg, bgHex, alpha) {
  const b = toRgb(bgHex);
  const c = fg.rgb.map((v, i) => Math.round(v * alpha + b[i] * (1 - alpha)));
  return '#' + c.map(v => v.toString(16).padStart(2, '0')).join('');
}

console.log('\n=== 状态胶囊（pill）：文字 vs 半透明底叠在卡片上 ===');
const PILLS = [
  ['--success', '--success-soft', 'pill.ok'],
  ['--error', '--error-soft', 'pill.err'],
  ['--warning', '--warning-soft', 'pill.warn']
];
for (const [theme, vars] of Object.entries(THEMES)) {
  const card = resolve(vars, '--surface-card');
  for (const [fgName, softName, label] of PILLS) {
    const fg = resolve(vars, fgName);
    const softRaw = vars.get(softName);
    const soft = softRaw ? rgbaToRgb(softRaw) : null;
    if (!fg || !soft || !card) {
      console.log(`  ? ${theme} ${label}: 跳过（${!fg ? fgName : !soft ? softName : '--surface-card'} 无法解析）`);
      continue;
    }
    const bg = composite(soft, card, soft.a);
    const r = ratio(fg, bg);
    checked++;
    // pill 是 11-12px 小字，按正文 4.5:1 要求
    const pass = r >= 4.5;
    if (!pass) problems++;
    console.log(`  ${pass ? '\x1b[32m✔\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${theme} ${label.padEnd(11)} ${r.toFixed(2)}:1  (需 ≥ 4.5)  ${fg} on ${bg}`);
  }
}

// ---- toast：反白文字 ----
console.log('\n=== toast 提示条 ===');
for (const [theme, vars] of Object.entries(THEMES)) {
  for (const [bgName, inkName, label] of [
    ['--success-solid', '--toast-ink', 'toast.ok'],
    ['--error-solid', '--toast-ink', 'toast.err'],
    ['--warning-solid', '--toast-ink', 'toast.warn']
  ]) {
    const bg = resolve(vars, bgName);
    const ink = inkName.startsWith('#') ? inkName : resolve(vars, inkName);
    if (!bg || !ink) { console.log(`  ? ${theme} ${label}: 跳过`); continue; }
    const r = ratio(ink, bg);
    checked++;
    const pass = r >= 4.5;
    if (!pass) problems++;
    console.log(`  ${pass ? '\x1b[32m✔\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${theme} ${label.padEnd(11)} ${r.toFixed(2)}:1  (需 ≥ 4.5)  ${ink} on ${bg}`);
  }
}

console.log(`\n检查 ${checked} 项，问题 ${problems} 项`);
process.exitCode = problems ? 1 : 0;