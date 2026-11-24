// scripts/build-icons.js
// 图标资产总流水线：
//   1. 托盘图标（小尺寸平版标记，SVG）
//   2. 品牌大图（应用/exe/闪屏）—— 委托给 brand-from-raster.js 从设计稿位图派生
//   3. UI 图标 sprite.svg + icons.css（SVG，mask + currentColor）
//
// 托盘为什么不用 3D 渲染图：16px 下细节点线和柔边会糊成一团，
// 所以大图走位图、小图走平版标记（同一视觉语言）。

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { default: pngToIco } = require('png-to-ico');

const ROOT = path.join(__dirname, '..');
const ICONS_DIR = path.join(ROOT, 'build', 'icons');
const UI_DIR = path.join(ICONS_DIR, 'ui');
const BUILD_DIR = path.join(ROOT, 'build');

const TRAY_SIZES = [16, 24, 32];

function svgToPngBuffer(svgPath, size) {
  return sharp(fs.readFileSync(svgPath), { density: 384 })
    .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();
}

// 提取 SVG 的 inner content（去掉 <svg> 包装），用于 sprite / inline
function svgInner(svgPath) {
  const content = fs.readFileSync(svgPath, 'utf8');
  return content
    .replace(/^[\s\S]*?<svg[^>]*>/, '')
    .replace(/<\/svg>\s*$/, '')
    .trim();
}

// 用 <svg> 包一层 viewBox + stroke（color via currentColor）
function wrapSvg(inner, viewBox = '0 0 24 24') {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
}

async function main() {
  console.log('▸ Building icon assets…');

  // ---- 1. 托盘图标（深色任务栏 / 浅色任务栏两版） ----
  for (const variant of ['tray', 'tray-light']) {
    const svg = path.join(ICONS_DIR, `${variant}.svg`);
    for (const s of TRAY_SIZES) {
      const buf = await svgToPngBuffer(svg, s);
      fs.writeFileSync(path.join(BUILD_DIR, `${variant}-${s}.png`), buf);
    }
  }
  console.log(`  ✓ tray icons generated (${TRAY_SIZES.join('/')}, dark + light)`);

  // ---- 2. 品牌大图（应用图标 / exe / 闪屏）—— 矢量生成（与托盘/标题栏/闪屏同构的 Git 分支标） ----
  // 旧管线 brand-from-raster.js 从 3D 渲染位图提取标记，已不匹配玻璃拟态 UI 语言，保留备查。
  const { main: buildBrand } = require('./gen-brand');
  await buildBrand();

  // ---- 3. UI 图标 sprite SVG（renderer 直接内嵌用） ----
  const uiFiles = fs.readdirSync(UI_DIR).filter(f => f.endsWith('.svg')).sort();
  const symbols = [];
  const viewBox = '0 0 24 24';
  for (const f of uiFiles) {
    const name = path.basename(f, '.svg');
    const inner = svgInner(path.join(UI_DIR, f));
    symbols.push(`  <symbol id="i-${name}" viewBox="${viewBox}" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${inner}</symbol>`);
  }
  const sprite = `<svg xmlns="http://www.w3.org/2000/svg" style="display:none">\n${symbols.join('\n')}\n</svg>\n`;
  fs.writeFileSync(path.join(BUILD_DIR, 'sprite.svg'), sprite);
  console.log(`  ✓ sprite.svg with ${uiFiles.length} icons`);

  // 同时复制一份到 src/renderer/，打包时一起打进 asar
  fs.copyFileSync(path.join(BUILD_DIR, 'sprite.svg'), path.join(ROOT, 'src', 'renderer', 'sprite.svg'));
  console.log('  ✓ copied to src/renderer/sprite.svg');

  // ---- 4. 生成 icons.css（为每个 icon 生成 .i-X 类） ----
  //
  // 用 mask 而不是 background-image：
  // SVG 作为 background-image 时是独立文档，里面的 currentColor **不会**
  // 继承宿主元素的 color —— 图标会被固定画成纯黑（深色主题下直接隐形，
  // 蓝色主按钮上则是黑图标配白字）。
  // 改成 mask-image 后，遮罩只取 alpha，颜色交给 background-color: currentColor，
  // 图标才会跟着文字颜色走（成功态绿色、危险态红色也能自动生效）。
  const cssRules = [];
  for (const f of uiFiles) {
    const name = path.basename(f, '.svg');
    const inner = svgInner(path.join(UI_DIR, f));
    const encoded = Buffer.from(
      `<svg xmlns='http://www.w3.org/2000/svg' viewBox='${viewBox}' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'>${inner}</svg>`
    ).toString('base64');
    const url = `url(data:image/svg+xml;base64,${encoded})`;
    cssRules.push(
      `.i-${name}{display:inline-block;width:1em;height:1em;vertical-align:-0.15em;` +
      `background-color:currentColor;` +
      `-webkit-mask-image:${url};mask-image:${url};` +
      `-webkit-mask-size:contain;mask-size:contain;` +
      `-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;` +
      `-webkit-mask-position:center;mask-position:center;}`
    );
  }
  fs.writeFileSync(path.join(ROOT, 'src', 'renderer', 'icons.css'), cssRules.join('\n') + '\n');
  console.log(`  ✓ icons.css with ${uiFiles.length} classes (mask + currentColor)`);

  console.log('✔ All icon assets built');
}

main().catch(e => { console.error(e); process.exit(1); });
