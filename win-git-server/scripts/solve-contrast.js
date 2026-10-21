// scripts/solve-contrast.js — 给定前景色族，求满足对比度阈值的最浅/最深变体
// 用法: node scripts/solve-contrast.js <bgHex> <targetRatio> [mode]
//   mode = darker  找出能配白字的最深底色（toast 底）
//   mode = lighter 找出在深底上能读的最亮文字色（pill 文字）
const toRgb = h => { const s = h.replace('#',''); const x = s.length===3?s.split('').map(c=>c+c).join(''):s; return [0,2,4].map(i=>parseInt(x.substr(i,2),16)); };
const lum = hex => { const [r,g,b] = toRgb(hex).map(v=>{const c=v/255;return c<=0.03928?c/12.92:Math.pow((c+0.055)/1.055,2.4);}); return 0.2126*r+0.7152*g+0.0722*b; };
const ratio=(a,b)=>{const la=lum(a),lb=lum(b);const hi=Math.max(la,lb),lo=Math.min(la,lb);return (hi+0.05)/(lo+0.05);};

const [, , bgHex, targetStr, mode = 'darker'] = process.argv;
const bg = bgHex.replace('#','');
const target = parseFloat(targetStr);
const ink = mode === 'darker' ? '#FFFFFF' : '#FFFFFF';

const results = [];
for (let r = 0; r <= 255; r += 1) {
  for (let g = 0; g <= 255; g += 17) {
    for (let b = 0; b <= 255; b += 17) {
      const hex = '#' + [r,g,b].map(v=>v.toString(16).padStart(2,'0')).join('');
      const rr = ratio(hex, ink);
      const rb = ratio(hex, bgHex);
      if (rr >= target && rb >= target) {
        // 尽量接近原色相：按"最接近参考色"排序由调用方过滤，这里输出全部候选的子集
        results.push({ hex, rr, rb });
      }
    }
  }
}
if (!results.length) { console.log('无解'); process.exit(1); }
// 选对比度刚好达标、且亮度尽量高（在深底上可读）的那个
results.sort((a,b) => (a.rr + a.rb) - (b.rr + b.rb));
console.log('候选（对比白字 & 目标底色均达标）：');
results.slice(0, 12).forEach(x => {
  console.log(`  ${x.hex}  vs白字 ${x.rr.toFixed(2)}:1   vs${bgHex} ${x.rb.toFixed(2)}:1`);
});