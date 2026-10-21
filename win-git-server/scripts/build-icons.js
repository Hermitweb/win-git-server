// scripts/build-icons.js
// 把 build/icons/ 下的 SVG 转 PNG（多尺寸）→ ICO（多分辨率），以及生成 sprite.svg

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { default: pngToIco } = require('png-to-ico');

const ROOT = path.join(__dirname, '..');
const ICONS_DIR = path.join(ROOT, 'build', 'icons');
const UI_DIR = path.join(ICONS_DIR, 'ui');
const BUILD_DIR = path.join(ROOT, 'build');
const RESOURCES_DIR = path.join(ROOT, 'resources');

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const TRAY_SIZES = [16, 24, 32];
const SPLASH_SIZES = [128, 256, 512];

async function svgToPngBuffer(svgPath, size) {
  const svg = fs.readFileSync(svgPath);
  return await sharp(svg, { density: 384 })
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
  fs.mkdirSync(RESOURCES_DIR, { recursive: true });

  // ---- 1. 品牌 mark PNG（多尺寸） + ICO ----
  const brandSvg = path.join(ICONS_DIR, 'brand.svg');
  const brandPngs = {};
  for (const s of ICO_SIZES) {
    brandPngs[s] = await svgToPngBuffer(brandSvg, s);
  }
  // 写最常用尺寸到 resources/，electron 用作 BrowserWindow icon
  fs.writeFileSync(path.join(RESOURCES_DIR, 'icon.png'), brandPngs[256]);
  fs.writeFileSync(path.join(BUILD_DIR, 'icon.png'), brandPngs[256]);

  // ICO（多分辨率）
  const ico = await pngToIco(Object.values(brandPngs));
  fs.writeFileSync(path.join(BUILD_DIR, 'icon.ico'), ico);
  console.log('  ✓ icon.ico', fs.statSync(path.join(BUILD_DIR, 'icon.ico')).size, 'bytes');

  // ---- 2. 托盘图标（白色版 + 黑色版各 16/32，PNG） ----
  const traySvg = path.join(ICONS_DIR, 'tray.svg');
  for (const variant of ['tray', 'tray-light']) {
    for (const s of TRAY_SIZES) {
      const buf = await sharp(fs.readFileSync(traySvg), { density: 384 })
        .resize(s, s, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .png()
        .toBuffer();
      fs.writeFileSync(path.join(BUILD_DIR, `${variant}-${s}.png`), buf);
    }
  }
  console.log('  ✓ tray icons generated (16/24/32, dark + light)');

  // ---- 3. Splash logo（PNG 128/256/512） ----
  const splashSvg = path.join(ICONS_DIR, 'splash.svg');
  for (const s of SPLASH_SIZES) {
    const buf = await sharp(fs.readFileSync(splashSvg), { density: 384 })
      .resize(s, s, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toBuffer();
    fs.writeFileSync(path.join(BUILD_DIR, `splash-${s}.png`), buf);
  }
  fs.writeFileSync(path.join(BUILD_DIR, 'splash.png'), fs.readFileSync(path.join(BUILD_DIR, 'splash-512.png')));
  console.log('  ✓ splash logos generated (128/256/512)');

  // ---- 4. UI 图标 sprite SVG（renderer 直接内嵌用） ----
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

  // ---- 5. 生成 icons.css（为每个 icon 生成 .i-X 类） ----
  const cssRules = [];
  for (const f of uiFiles) {
    const name = path.basename(f, '.svg');
    const inner = svgInner(path.join(UI_DIR, f));
    // 编码到 data URL（fill=currentColor 自然继承主题色）
    const encoded = Buffer.from(
      `<svg xmlns='http://www.w3.org/2000/svg' viewBox='${viewBox}' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'>${inner}</svg>`
    ).toString('base64');
    cssRules.push(`.i-${name}{display:inline-block;width:1em;height:1em;vertical-align:-0.15em;background:url(data:image/svg+xml;base64,${encoded}) no-repeat center/contain;}`);
  }
  fs.writeFileSync(path.join(ROOT, 'src', 'renderer', 'icons.css'), cssRules.join('\n') + '\n');
  console.log(`  ✓ icons.css with ${uiFiles.length} classes`);

  console.log('✔ All icon assets built');
}

main().catch(e => { console.error(e); process.exit(1); });