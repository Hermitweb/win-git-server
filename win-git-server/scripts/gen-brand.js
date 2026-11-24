// scripts/gen-brand.js — 品牌大图生成器（矢量绘制，与玻璃拟态 UI 同语言）
//
// 设计：圆角方底座（品牌蓝渐变 #4062F0→#2F54EB + 顶部玻璃高光 + 底部深影）
//       + 中央白色 Git 分支标记（三实心节点 + 分叉连线；
//         与 build/icons/tray.svg、标题栏 .brand-icon 同一形状语言）
//
// 产物：
//   build/icons/brand-source.png  1536² 设计稿留档（可溯源/再编辑）
//   build/logo-mark.png           标记层透明底（托盘/文档场景备用）
//   build/icon.png (256)          应用图标
//   resources/icon.png (256)      运行时回退
//   build/icon.ico                多尺寸 ico（16/24/32/48/64/128/256）
//   build/splash-{128,256,512}.png 闪屏
//
// 旧管线 brand-from-raster.js 从 3D 渲染位图提取标记，已不匹配新 UI 语言，保留备查。

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { default: pngToIco } = require('png-to-ico');

const ROOT = path.join(__dirname, '..');
const BUILD = path.join(ROOT, 'build');
const RESOURCES = path.join(ROOT, 'resources');

const SIZE = 1536;          // 设计稿边长
const RADIUS = SIZE * 0.21; // 圆角（iOS 风比例）

// 24 网格分支标记（与 tray.svg 同构；此处节点画成实心，远距辨识度更高）
// 通过 transform 直接把 24 坐标系平移到 1536 画布中心
// GitHub Primer Octicons 官方 git-branch 形状（24 网格，fill 式）——
// 与 build/icons/tray.svg、tray-light.svg、标题栏 .brand-icon 完全同形（audit.js 门禁同源）
const OCT_GIT_BRANCH_PATHS = [
  'M15 4.75a3.25 3.25 0 1 1 6.5 0 3.25 3.25 0 0 1-6.5 0ZM2.5 19.25a3.25 3.25 0 1 1 6.5 0 3.25 3.25 0 0 1-6.5 0Zm0-14.5a3.25 3.25 0 1 1 6.5 0 3.25 3.25 0 0 1-6.5 0ZM5.75 6.5a1.75 1.75 0 1 0-.001-3.501A1.75 1.75 0 0 0 5.75 6.5Zm0 14.5a1.75 1.75 0 1 0-.001-3.501A1.75 1.75 0 0 0 5.75 21Zm12.5-14.5a1.75 1.75 0 1 0-.001-3.501A1.75 1.75 0 0 0 18.25 6.5Z',
  'M5.75 16.75A.75.75 0 0 1 5 16V8a.75.75 0 0 1 1.5 0v8a.75.75 0 0 1-.75.75Z',
  'M17.5 8.75v-1H19v1a3.75 3.75 0 0 1-3.75 3.75h-7a1.75 1.75 0 0 0-1.75 1.75H5A3.25 3.25 0 0 1 8.25 11h7a2.25 2.25 0 0 0 2.25-2.25Z'
];

// 大图：标记占画布 ~68%，居中放大
function markGroup(color) {
  const inner = OCT_GIT_BRANCH_PATHS.map(d => `<path d="${d}" fill="${color}"/>`).join('\n    ');
  return `<g transform="translate(${SIZE / 2},${SIZE / 2 + SIZE * 0.01}) scale(${SIZE / 24 * 0.68}) translate(-12,-12)">${inner}</g>`;
}

function brandSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#4A6CF7"/>
      <stop offset="1" stop-color="#2F54EB"/>
    </linearGradient>
    <clipPath id="rc"><rect x="0" y="0" width="${SIZE}" height="${SIZE}" rx="${RADIUS}"/></clipPath>
  </defs>
  <g clip-path="url(#rc)">
    <rect x="0" y="0" width="${SIZE}" height="${SIZE}" fill="url(#bg)"/>
    <!-- 顶部玻璃高光 -->
    <rect x="0" y="0" width="${SIZE}" height="${SIZE * 0.16}" fill="#ffffff" opacity="0.14"/>
    <ellipse cx="${SIZE / 2}" cy="${SIZE * 0.08}" rx="${SIZE * 0.34}" ry="${SIZE * 0.10}" fill="#ffffff" opacity="0.10"/>
    <!-- 底部深影托底 -->
    <ellipse cx="${SIZE / 2}" cy="${SIZE * 0.97}" rx="${SIZE * 0.46}" ry="${SIZE * 0.16}" fill="#0B2A6B" opacity="0.22"/>
  </g>
  ${markGroup('#ffffff')}
</svg>`;
}

function markOnlySvg(size) {
  const inner = OCT_GIT_BRANCH_PATHS.map(d => `<path d="${d}" fill="#ffffff"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <g transform="translate(${size / 2},${size / 2}) scale(${size / 24 * 0.68}) translate(-12,-12)">${inner}</g>
</svg>`;
}

async function render(svg, size) {
  return sharp(Buffer.from(svg), { density: 384 })
    .resize(size, size, { fit: 'contain' })
    .png()
    .toBuffer();
}

async function main() {
  console.log('▸ Generating brand assets (vector)…');
  fs.mkdirSync(BUILD, { recursive: true });
  fs.mkdirSync(RESOURCES, { recursive: true });
  fs.mkdirSync(path.join(BUILD, 'icons'), { recursive: true });

  // 设计稿留档
  await sharp(Buffer.from(brandSvg()), { density: 384 }).png().toFile(path.join(BUILD, 'icons', 'brand-source.png'));
  console.log('  ✔ brand-source.png 1536x1536');

  // 标记层（透明底）
  const mark = await render(markOnlySvg(512), 512);
  await fs.promises.writeFile(path.join(BUILD, 'logo-mark.png'), mark);
  console.log('  ✔ logo-mark.png 512x512');

  // 应用图标 / 运行时回退
  const icon = await render(brandSvg(), 256);
  await fs.promises.writeFile(path.join(BUILD, 'icon.png'), icon);
  await fs.promises.writeFile(path.join(RESOURCES, 'icon.png'), icon);
  console.log('  ✔ build/icon.png + resources/icon.png (256)');

  // ico（多尺寸）
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const frames = [];
  for (const s of sizes) frames.push(await render(brandSvg(), s));
  await fs.promises.writeFile(path.join(BUILD, 'icon.ico'), await pngToIco(frames));
  console.log(`  ✔ build/icon.ico (${sizes.join('/')})`);

  // 闪屏
  for (const s of [128, 256, 512]) {
    await fs.promises.writeFile(path.join(BUILD, `splash-${s}.png`), await render(brandSvg(), s));
  }
  console.log('  ✔ build/splash-{128,256,512}.png');
}

if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = { main };