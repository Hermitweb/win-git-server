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
// Git 分支标记（Octicons 拓扑：左列两环节 + 右上环节 + 竖线 + 带钩分叉），
// 但按 UI 图标语言重绘：圆头描边线条 + 空心环节（对齐 app.css sprite 的 stroke/round 风格）。
// 四处使用（大图白、托盘蓝/白、标题栏蓝、闪屏蓝）必须保持完全一致的形状数据。
const MARK_NODES = [[5.75, 6.5], [5.75, 21], [18.25, 6.5]]; // 环节中心
const MARK_R = 2.55;          // 环节半径
const MARK_W = 2.2;           // 线宽（与 UI sprite 1.75 同族，24 网格下略粗保证小尺寸可读）
const MARK_PATHS = [
  `M5.75 9.05 V18.45`,                                            // 左竖（两环节间）
  `M18.25 9.05 V11.5 Q18.25 14.2 15.5 14.2 H5.75`               // 分叉（右环节下行 → 圆弧左转 → 汇入左线）
];

function markShapes(color) {
  const nodes = MARK_NODES.map(([cx, cy]) =>
    `<circle cx="${cx}" cy="${cy}" r="${MARK_R}" fill="none" stroke="${color}" stroke-width="${MARK_W}"/>`).join('');
  const lines = MARK_PATHS.map(d =>
    `<path d="${d}" fill="none" stroke="${color}" stroke-width="${MARK_W}" stroke-linecap="round" stroke-linejoin="round"/>`).join('');
  return nodes + lines;
}

// 大图：标记占画布 ~68%，居中放大
function markGroup(color) {
  return `<g transform="translate(${SIZE / 2},${SIZE / 2 + SIZE * 0.01}) scale(${SIZE / 24 * 0.68}) translate(-12,-12)">${markShapes(color)}</g>`;
}

function brandSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#4A6CF7"/>
      <stop offset="1" stop-color="#2F54EB"/>
    </linearGradient>
    <radialGradient id="glowTop" cx="0.5" cy="0.08" r="0.9">
      <stop offset="0" stop-color="#FFFFFF" stop-opacity="0.28"/>
      <stop offset="0.55" stop-color="#FFFFFF" stop-opacity="0.05"/>
      <stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="glowBottom" cx="0.5" cy="1" r="0.75">
      <stop offset="0" stop-color="#7AA2FF" stop-opacity="0.35"/>
      <stop offset="1" stop-color="#7AA2FF" stop-opacity="0"/>
    </radialGradient>
    <clipPath id="rc"><rect x="0" y="0" width="${SIZE}" height="${SIZE}" rx="${RADIUS}"/></clipPath>
  </defs>
  <g clip-path="url(#rc)">
    <rect x="0" y="0" width="${SIZE}" height="${SIZE}" fill="url(#bg)"/>
    <!-- 玻璃质感三层：顶光径向 + 斜向光斑 + 底部冷蓝辉光 -->
    <rect x="0" y="0" width="${SIZE}" height="${SIZE}" fill="url(#glowTop)"/>
    <ellipse cx="${SIZE * 0.36}" cy="${SIZE * 0.17}" rx="${SIZE * 0.52}" ry="${SIZE * 0.24}" fill="#ffffff" opacity="0.10"/>
    <ellipse cx="${SIZE * 0.34}" cy="${SIZE * 0.235}" rx="${SIZE * 0.44}" ry="${SIZE * 0.09}" fill="#ffffff" opacity="0.06"/>
    <rect x="0" y="0" width="${SIZE}" height="${SIZE}" fill="url(#glowBottom)"/>
    <!-- 内描边（玻璃边缘） -->
    <rect x="${SIZE * 0.012}" y="${SIZE * 0.012}" width="${SIZE * 0.976}" height="${SIZE * 0.976}" rx="${RADIUS * 0.94}"
      fill="none" stroke="#ffffff" stroke-opacity="0.38" stroke-width="${SIZE * 0.011}"/>
  </g>
  ${markGroup('#ffffff')}
</svg>`;
}

function markOnlySvg(size) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <g transform="translate(${size / 2},${size / 2 + size * 0.005}) scale(${size / 24 * 0.68}) translate(-12,-12)">${markShapes('#ffffff')}</g>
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