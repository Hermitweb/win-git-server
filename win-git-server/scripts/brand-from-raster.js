// scripts/brand-from-raster.js — 从位图品牌图里派生全套标识图标
//
// 输入：build/icons/brand-source.png（1536×1536 的 3D 渲染图）
// 产出：
//   build/icons/logo-mark.png      提取出的 Git 分支标记（品牌蓝，透明底）—— 托盘/标题栏用
//   build/icon.png (256)           应用图标
//   build/icon.ico (多分辨率)      exe / 安装包图标
//   resources/icon.png (256)       运行时回退
//   build/splash-{128,256,512}.png 闪屏
//   build/tray-{16,24,32}.png      托盘（深色任务栏）
//   build/tray-light-{16,24,32}.png 托盘（浅色任务栏）
//
// 为什么要"提取标记"而不是直接缩图：
//   任务栏托盘图标只有 16px，整张 3D 渲染图缩下去是一团蓝色糊。
//   3D 渲染图里的品牌符号（蓝色 Git 分支 + 节点）才是可缩放的识别主体，
//   所以按"蓝色饱和度"抠出来，做成透明底矢量感的标记。

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { default: pngToIco } = require('png-to-ico');

const ROOT = path.join(__dirname, '..');
const ICONS = path.join(ROOT, 'build', 'icons');
const BUILD = path.join(ROOT, 'build');
const RESOURCES = path.join(ROOT, 'resources');
const SRC = path.join(ICONS, 'brand-source.png');

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const TRAY_SIZES = [16, 24, 32];
const SPLASH_SIZES = [128, 256, 512];

// 品牌蓝（取自 3D 渲染图里的主色）
const BRAND_BLUE = { r: 47, g: 124, b: 232 };

function log(m) { process.stdout.write(m + '\n'); }

/**
 * 源图是固定的设计稿（1536×1536），几何关系已知，所以裁剪框直接显式声明，
 * 比"自动检测"可靠得多（背景是蓝紫粉渐变，任何基于颜色的自动检测都会把背景
 * 一起框进来 —— 实测背景浅蓝 sat 0.36，字形核心 sat 0.67~0.74）。
 *
 * 坐标系基于原图像素，源图换了需要同步调整。
 */
const ART = {
  width: 1536,
  height: 1536,
  // 应用图标：裁到便签卡片，让卡片撑满画面（四周留一点渐变）
  card: { left: 150, top: 140, width: 1240, height: 1240 },
  // 搜索 Git 分支标记的范围（卡片中央，天然排除四周渐变）
  markSearch: { left: 240, top: 440, width: 1060, height: 680 }
};

/**
 * 在搜索范围内找高饱和蓝（字形核心），返回包围盒
 */
async function findMarkBox(file) {
  const { data, info } = await sharp(file)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const W = info.width, C = info.channels;
  const S = ART.markSearch;

  let minX = W, minY = info.height, maxX = -1, maxY = -1, count = 0;
  for (let y = S.top; y < S.top + S.height; y++) {
    for (let x = S.left; x < S.left + S.width; x++) {
      const i = (y * W + x) * C;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const s = mx === 0 ? 0 : (mx - mn) / mx;
      // 字形核心：饱和度 > 0.45（背景渐变最高才 0.36，卡片白 0.10）
      if (s > 0.45 && b - r > 60) {
        count++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return { minX, minY, maxX, maxY, count, width: W, height: info.height };
}

/**
 * 抠出标记：alpha 按饱和度梯度生成（保留 3D 柔边）
 * 搜索范围已在卡片内部，所以背景渐变不会混进来
 */
async function extractMark(file, box, outFile) {
  const { data, info } = await sharp(file)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height, C = info.channels;

  const out = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const si = (y * W + x) * C;
      const di = (y * W + x) * 4;
      const r = data[si], g = data[si + 1], b = data[si + 2];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const s = mx === 0 ? 0 : (mx - mn) / mx;
      // 饱和度 → alpha：卡片白(0.10)→0，字形核心(0.67~0.74)→1，3D 柔边(0.22~0.34)→半透
      let a = Math.min(1, Math.max(0, (s - 0.16) / 0.34));
      out[di] = r; out[di + 1] = g; out[di + 2] = b; out[di + 3] = Math.round(a * 255);
    }
  }

  const pad = Math.round((box.maxX - box.minX) * 0.05);
  const left = Math.max(0, box.minX - pad);
  const top = Math.max(0, box.minY - pad);
  const w = Math.min(W - left, box.maxX - box.minX + pad * 2);
  const h = Math.min(H - top, box.maxY - box.minY + pad * 2);

  // 裁成正方形（居中），托盘图标才不会被拉扁
  const side = Math.max(w, h);
  const cw = Math.round(side), ch = Math.round(side);
  const left2 = Math.round(left - (cw - w) / 2);
  const top2 = Math.round(top - (ch - h) / 2);

  await sharp(out, { raw: { width: W, height: H, channels: 4 } })
    .extract({
      left: Math.max(0, Math.min(W - cw, left2)),
      top: Math.max(0, Math.min(H - ch, top2)),
      width: Math.min(cw, W), height: Math.min(ch, H)
    })
    .png()
    .toFile(outFile);
  return { width: cw, height: ch };
}

/** 给标记上色（托盘浅色版用纯白） */
async function tint(srcFile, outFile, color) {
  await sharp(srcFile)
    .ensureAlpha()
    .linear([1, 0, 0], [color.r, color.g, color.b])  // 近似：按比例着色
    .png()
    .toFile(outFile);
}

async function main() {
  if (!fs.existsSync(SRC)) {
    console.error('缺少品牌源图：' + SRC);
    process.exit(1);
  }
  fs.mkdirSync(BUILD, { recursive: true });
  fs.mkdirSync(RESOURCES, { recursive: true });
  // ---------- 1. 定位并提取标记 ----------
  const box = await findMarkBox(SRC);
  log(`标记包围盒: x=${box.minX}..${box.maxX}  y=${box.minY}..${box.maxY}  核心蓝像素 ${box.count}`);
  if (box.count < 5000) {
    console.error('标记提取失败：蓝色像素太少（源图几何可能变了，需调整 ART.markSearch）');
    process.exit(1);
  }
  const markFile = path.join(ICONS, 'logo-mark.png');
  const markSize = await extractMark(SRC, box, markFile);
  log(`✔ logo-mark.png ${markSize.width}x${markSize.height}`);

  // ---------- 2. 应用图标（裁到卡片，让卡片撑满画面） ----------
  const appPng = async (size) => sharp(SRC)
    .extract(ART.card)
    .resize(size, size, { fit: 'cover' })
    .png()
    .toBuffer();
  const icon256 = await appPng(256);
  fs.writeFileSync(path.join(BUILD, 'icon.png'), icon256);
  fs.writeFileSync(path.join(RESOURCES, 'icon.png'), icon256);
  log('✔ build/icon.png + resources/icon.png (256)');

  const icoBuffers = [];
  for (const s of ICO_SIZES) icoBuffers.push(await appPng(s));
  const ico = await pngToIco(icoBuffers);
  fs.writeFileSync(path.join(BUILD, 'icon.ico'), ico);
  log(`✔ build/icon.ico (${ICO_SIZES.join('/')})`);

  // ---------- 3. 闪屏（整张图，居中留白） ----------
  for (const s of SPLASH_SIZES) {
    const buf = await sharp(SRC)
      .resize(s, s, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toBuffer();
    fs.writeFileSync(path.join(BUILD, `splash-${s}.png`), buf);
  }
  fs.copyFileSync(path.join(BUILD, 'splash-512.png'), path.join(BUILD, 'splash.png'));
  log(`✔ build/splash-{${SPLASH_SIZES.join(',')}}.png`);

  // 托盘图标不在这里出 —— 小尺寸用平版 SVG 标记（build/icons/tray.svg），
  // 由 build-icons.js 生成。3D 渲染图缩到 16px 不具备可读性。

  log('✔ 标识图标（应用/exe/闪屏）生成完毕');
}

module.exports = { main, ART };

if (require.main === module) {
  main().catch(e => { console.error(e); process.exit(1); });
}
