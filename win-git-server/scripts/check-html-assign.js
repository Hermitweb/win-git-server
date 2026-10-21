// scripts/check-html-assign.js — 一次性诊断脚本
// 检查 app.asar 内 renderer.js 是否把含 HTML 的字符串误用 textContent 赋值
const fs = require('fs');
const path = require('path');

const asar = path.join(__dirname, '..', 'dist', 'win-unpacked', 'resources', 'app.asar');
if (!fs.existsSync(asar)) {
  console.log('SKIP: app.asar not found (需先 build）');
  process.exit(0);
}
const text = fs.readFileSync(asar, 'utf8');

// 提取 renderer.js 片段（asar 是拼接的裸文件，直接全文正则即可）
const badRe = /\.textContent\s*=\s*['"`][^'"`\n]*<span/gi;
const bad = text.match(badRe) || [];

const goodNeedles = [
  "giteaInstallDownload').innerHTML = '<span class=\"icon i-download\"></span> 重新下载'",
  "pgInstallDownload').innerHTML = '<span class=\"icon i-download\"></span> 重新下载'",
  "themeToggle').innerHTML",
  "pgInstallInitStart"
];

console.log(`app.asar: ${(fs.statSync(asar).size / 1024 / 1024).toFixed(2)} MB`);
console.log('');
for (const n of goodNeedles) {
  const ok = text.includes(n);
  console.log(`${ok ? 'PASS' : 'FAIL'}  contains: ${n.slice(0, 62)}`);
}
console.log('');
console.log(`textContent 误用（含 <span>）计数: ${bad.length}`);
if (bad.length) {
  for (const b of bad.slice(0, 20)) console.log('  ✗ ' + b.replace(/\s+/g, ' ').trim());
  process.exit(1);
}
console.log('全部通过：没有 textContent + HTML 误用');