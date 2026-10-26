// scripts/audit-undef.js — 静态门禁：抓「引用了不存在的名字」
//
// 为什么需要它：
//   v1.2.4 里 gitea.js 用了未定义的 iniPath（另一个函数里的局部变量），
//   213 个单测全绿、打包正常、装上去一点反应没有 —— 因为单测全在 mock。
//   这类"作用域用错"的 bug 只有静态分析或真实拉起进程才能发现。
//
// 做法：用 TypeScript 编译器 API 做 JS 语义检查，只挑**高信号**诊断：
//   TS2304/TS2551/TS2552  找不到名字（未定义变量 / 拼错）
//   TS2339               属性不存在（比如在普通 fs 上调 fs.ensureDirSync）
//   TS2554               参数个数不对
//   TS2454               变量在使用前未赋值
// 其余类型噪音（any 推断之类）一律不报，避免门禁变成噪声源。
//
// 既能当测试跑（node --test scripts/audit-undef.js），
// 也能单独跑（node scripts/audit-undef.js）。

const path = require('path');
const fs = require('fs');
const test = require('node:test');
const assert = require('node:assert');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const GLOBALS_DTS = path.join(__dirname, 'audit-globals.d.ts');

const WANT_CODES = new Set([
  2304, // Cannot find name 'x'
  2551, // Cannot find name 'x'. Did you mean 'y'?
  2552, // Cannot find name 'x'. Did you mean 'y'? (变体)
  2339, // Property 'x' does not exist on type 'y'
  2554, // Expected N arguments, but got M
  2454  // Variable 'x' is used before being assigned
]);

function collectJs(dir, out = []) {
  for (const it of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, it.name);
    if (it.isDirectory()) collectJs(full, out);
    else if (it.name.endsWith('.js')) out.push(full);
  }
  return out;
}

/**
 * 已知误报过滤：
 * @types/node 里 NonSharedBuffer.toString() 的签名是 () => string，
 * 没有 encoding 重载（重载在 SharedBuffer 上），
 * 于是 Buffer.toString('base64') 会被报成 "Expected 0 arguments, but got 1"。
 * 运行时完全正常，不该当 bug 拦。
 */
function isKnownFalsePositive(d) {
  if (d.code !== 2554) return false;
  if (!d.file || d.start == null) return false;
  const { line } = d.file.getLineAndCharacterOfPosition(d.start);
  const text = d.file.text.split('\n')[line] || '';
  return /\.toString\s*\(/.test(text);
}

function runAudit() {
  const files = collectJs(SRC);
  const program = ts.createProgram([...files, GLOBALS_DTS], {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    lib: ['lib.es2022.d.ts'],
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    types: [],              // 不依赖 @types/node：Node 全局在 audit-globals.d.ts 里声明
    skipLibCheck: true,
    strict: false,
    noImplicitAny: false,
    allowSyntheticDefaultImports: true,
    esModuleInterop: true
  });

  const diags = ts.getPreEmitDiagnostics(program)
    .filter(d => WANT_CODES.has(d.code))
    .filter(d => !isKnownFalsePositive(d));

  return { files, diags };
}

function formatDiag(d) {
  if (!d.file || d.start == null) {
    return `${d.file ? d.file.fileName : '(全局)'} — ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
  }
  const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
  const rel = path.relative(ROOT, d.file.fileName).replace(/\\/g, '/');
  return `${rel}:${line + 1}:${character + 1}  ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}  (TS${d.code})`;
}

test('AUDIT: 源码里没有引用未定义的名字 / 不存在的属性', () => {
  const { files, diags } = runAudit();
  assert.ok(files.length > 0, '没扫到任何源文件');
  if (diags.length) {
    const detail = diags.map(formatDiag).join('\n    ');
    assert.fail(
      `静态审计发现 ${diags.length} 个问题（运行时会 ReferenceError / TypeError）：\n    ${detail}`
    );
  }
});

// 单独运行时（非 node --test）也给出人话输出
if (require.main === module) {
  const { files, diags } = runAudit();
  if (!diags.length) {
    console.log(`\x1b[32m✔\x1b[0m 静态审计：${files.length} 个文件，未发现未定义名字 / 不存在的属性`);
  } else {
    console.log(`\x1b[31m✗\x1b[0m 静态审计发现 ${diags.length} 个问题：\n`);
    for (const d of diags) console.log(`  \x1b[31m${formatDiag(d)}\x1b[0m`);
    console.log('\n  这些问题会让功能在运行时报错或静默失效，必须修掉。');
    process.exitCode = 1;
  }
}
