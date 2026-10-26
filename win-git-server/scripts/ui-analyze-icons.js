// scripts/ui-analyze-icons.js — 图标取色分析
//
// 目的：确认 CSS background-image 的 SVG 图标到底取什么颜色。
// 图标 SVG 用的是 stroke='currentColor'，而 SVG 作为背景图是独立文档，
// currentColor 不会继承宿主元素的 color —— 需要用像素证实。
//
// 用法：node scripts/ui-analyze-icons.js

const path = require('path');
const fs = require('fs');
const sharp = require('sharp');

const DIR = path.join(__dirname, '..', '..', 'docs', 'ui-audit');

async function analyze(file, label) {
  const p = path.join(DIR, file);
  if (!fs.existsSync(p)) { console.log(`✗ ${label}: 缺少 ${file}`); return; }
  const { data, info } = await sharp(p).raw().toBuffer({ resolveWithObject: true });
  const px = (x, y) => {
    const i = (y * info.width + x) * info.channels;
    return [data[i], data[i + 1], data[i + 2]];
  };

  // 统计：出现最多的颜色（量化到 16 级）
  const counts = new Map();
  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      const [r, g, b] = px(x, y);
      const key = `${r >> 4}-${g >> 4}-${b >> 4}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  console.log(`\n${label} (${info.width}x${info.height})`);
  for (const [k, n] of top) {
    const [r, g, b] = k.split('-').map(v => (Number(v) << 4) + 8);
    console.log(`   rgb(${r},${g},${b})  ${n}px  ${(n / (info.width * info.height) * 100).toFixed(1)}%`);
  }
}

(async () => {
  // 放大主按钮裁切，方便肉眼看
  const zoom = path.join(DIR, 'zoom-primary-btn.png');
  if (fs.existsSync(zoom)) {
    await sharp(zoom).resize({ width: (await sharp(zoom).metadata()).width * 6, kernel: 'nearest' })
      .png().toFile(path.join(DIR, 'zoom-primary-btn-6x.png'));
    console.log('✔ 放大图: docs/ui-audit/zoom-primary-btn-6x.png');
  }
  await analyze('zoom-primary-btn.png', '主按钮（蓝底白字）内的图标');
})();
