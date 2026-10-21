// scripts/strip-emoji-html.js
// 替换 index.html / renderer.js 里的 emoji 为 SVG icon class
const fs = require('fs');
const path = require('path');

const EMOJI_TO_ICON = {
  '📊': 'i-dashboard',
  '📦': 'i-repo',
  '👥': 'i-users',
  '🔄': 'i-mirror',
  '💾': 'i-storage',
  '⚙': 'i-gear',
  '⚙️': 'i-gear',
  '🤖': 'i-ai',
  '📋': 'i-logs',
  '🌓': 'i-moon',
  '☀': 'i-sun',
  '☀️': 'i-sun',
  '⚠': 'i-alert',
  '⚠️': 'i-alert',
  '🗑': 'i-trash',
  '🗑️': 'i-trash',
  '📂': 'i-folder',
  '✕': 'i-close',
  '✖': 'i-close',
  '✅': 'i-check',
  '❌': 'i-close',
  '🛡': 'i-shield',
  '🛡️': 'i-shield',
  '🔐': 'i-lock',
  '🔒': 'i-lock',
  '🔓': 'i-lock',
};

function stripEmoji(text) {
  // 1. emoji → icon span（如果前后是文字标签，把 icon 放最前）
  let out = text;
  for (const [emoji, icon] of Object.entries(EMOJI_TO_ICON)) {
    // 模式 A：emoji 在按钮/标题里 → 放在 <span class="icon i-X"></span> 前
    out = out.replace(
      new RegExp(`(\\S*)${emoji.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}(\\S*)`, 'g'),
      (m, before, after) => {
        // 如果已经是 <span ...> 包裹，跳过
        return `${before}<span class="icon ${icon}"></span>${after}`;
      }
    );
    // 模式 B：emoji 紧跟在 <tag> 后 + 标签
    out = out.replace(
      new RegExp(`>([^<]*?)${emoji.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}([^<]*?)<`, 'g'),
      (m, before, after) => `>${before}<span class="icon ${icon}"></span>${after}<`
    );
  }
  return out;
}

const targets = [
  ['src/renderer/index.html', stripEmoji],
  ['src/renderer/renderer.js', stripEmoji],
  ['src/renderer/splash.html', stripEmoji],
];

for (const [rel, fn] of targets) {
  const p = path.join(__dirname, '..', rel);
  if (!fs.existsSync(p)) { console.log('skip:', rel); continue; }
  const orig = fs.readFileSync(p, 'utf8');
  const next = fn(orig);
  if (next !== orig) {
    fs.writeFileSync(p, next, 'utf8');
    console.log('  ✓ cleaned', rel);
  } else {
    console.log('  - no change', rel);
  }
}