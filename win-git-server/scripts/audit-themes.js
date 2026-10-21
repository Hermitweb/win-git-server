// scripts/audit-themes.js — 浅色 / 深色主题变量覆盖审计
//
// 目的：找出「A 主题定义了但 B 主题没定义」的 CSS 变量，
// 以及「代码里引用了但任何主题都没定义」的变量。
// 悬空 var() 会导致该属性回退到 initial/inherit，是浅色深色不一致的常见根因。
const fs = require('fs');
const path = require('path');

const CSS = path.join(__dirname, '..', 'src', 'renderer', 'app.css');
const css = fs.readFileSync(CSS, 'utf8');

function blockOf(theme) {
  const re = new RegExp(`:root\\[data-theme="${theme}"\\]\\s*\\{([\\s\\S]*?)\\n\\}`, 'm');
  const m = css.match(re);
  if (!m) throw new Error(`未找到 ${theme} 主题块`);
  const vars = new Map();
  for (const line of m[1].split('\n')) {
    const mm = line.match(/^\s*(--[\w-]+)\s*:\s*([^;]+);/);
    if (mm) vars.set(mm[1], mm[2].trim());
  }
  return vars;
}

const dark = blockOf('dark');
const light = blockOf('light');

// 代码里引用到的所有变量（剔除注释行，避免把文档里的示例当成引用）
const stripComments = t => t
  .split('\n')
  .filter(l => !l.trim().startsWith('//') && !l.trim().startsWith('*') && !l.trim().startsWith('/*'))
  .join('\n');

const used = new Set();
for (const m of stripComments(css).matchAll(/var\(\s*(--[\w-]+)/g)) used.add(m[1]);

// 也扫 renderer 的内联 style（index.html / renderer.js）
const REND = path.join(__dirname, '..', 'src', 'renderer');
const inlineVars = new Set();
for (const f of ['index.html', 'renderer.js', 'icons.css']) {
  const p = path.join(REND, f);
  if (!fs.existsSync(p)) continue;
  const t = stripComments(fs.readFileSync(p, 'utf8'));
  for (const m of t.matchAll(/var\(\s*(--[\w-]+)/g)) inlineVars.add(m[1]);
}

const allUsed = new Set([...used, ...inlineVars]);

const onlyDark = [...dark.keys()].filter(k => !light.has(k)).sort();
const onlyLight = [...light.keys()].filter(k => !dark.has(k)).sort();
const undefinedEverywhere = [...allUsed].filter(k => !dark.has(k) && !light.has(k)).sort();

// 浅色块内部引用了但浅色没定义的（会回落到继承/invalid）
const lightRefMissing = [];
for (const m of light.values()) {
  for (const r of m.matchAll(/var\(\s*(--[\w-]+)/g)) {
    if (!light.has(r[1]) && !dark.has(r[1])) lightRefMissing.push(`${r[1]} (used by light token)`);
  }
}
const darkRefMissing = [];
for (const m of dark.values()) {
  for (const r of m.matchAll(/var\(\s*(--[\w-]+)/g)) {
    if (!dark.has(r[1]) && !light.has(r[1])) darkRefMissing.push(`${r[1]} (used by dark token)`);
  }
}

console.log('=== 主题变量覆盖审计 ===\n');
console.log(`dark 定义: ${dark.size} 个`);
console.log(`light 定义: ${light.size} 个`);
console.log(`代码引用: ${allUsed.size} 个\n`);

console.log('--- 只在 dark 定义（light 缺失）---');
for (const k of onlyDark) console.log(`  ${k}  =  ${dark.get(k)}`);
if (!onlyDark.length) console.log('  （无）');

console.log('\n--- 只在 light 定义（dark 缺失）---');
for (const k of onlyLight) console.log(`  ${k}  =  ${light.get(k)}`);
if (!onlyLight.length) console.log('  （无）');

console.log('\n--- 两边都没有（悬空引用）---');
for (const k of undefinedEverywhere) console.log(`  ${k}`);
if (!undefinedEverywhere.length) console.log('  （无）');

console.log('\n--- light 块内引用了未定义变量 ---');
for (const k of [...new Set(lightRefMissing)]) console.log(`  ${k}`);
if (!lightRefMissing.length) console.log('  （无）');

console.log('\n--- dark 块内引用了未定义变量 ---');
for (const k of [...new Set(darkRefMissing)]) console.log(`  ${k}`);
if (!darkRefMissing.length) console.log('  （无）');

// 关键判定：别名指向的变量必须在本主题内存在
console.log('\n--- 别名解析检查（别名指向的变量必须在本主题内存在）---');
let aliasBroken = 0;
for (const [theme, vars] of [['dark', dark], ['light', light]]) {
  for (const [k, v] of vars) {
    const r = v.match(/^var\(\s*(--[\w-]+)\s*\)$/);
    if (r && !vars.has(r[1])) {
      console.log(`  ✗ ${theme}: ${k} → var(${r[1]})  ← ${r[1]} 在 ${theme} 未定义`);
      aliasBroken++;
    }
  }
}
if (!aliasBroken) console.log('  （无断链）');

process.exitCode = (undefinedEverywhere.length || aliasBroken) ? 1 : 0;