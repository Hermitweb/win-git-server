// scripts/audit-globals.d.ts — Node 运行时全局声明（给静态审计用）
//
// 只声明 src/ 里真正用到的 Node 全局，避免 @types/node 依赖。
// 刻意写得宽松（any），这样审计只会报"名字不存在"，不会报类型不匹配。

declare const require: any;
declare const module: any;
declare const exports: any;
declare const __dirname: string;
declare const __filename: string;
declare const process: any;
declare const Buffer: any;
declare const console: any;
declare const global: any;
declare const globalThis: any;
declare const setTimeout: any;
declare const clearTimeout: any;
declare const setInterval: any;
declare const clearInterval: any;
declare const setImmediate: any;
declare const clearImmediate: any;
declare const queueMicrotask: any;
declare const structuredClone: any;
declare const fetch: any;
declare const URL: any;
declare const URLSearchParams: any;
declare const TextEncoder: any;
declare const TextDecoder: any;
declare const AbortController: any;
declare const performance: any;
declare const crypto: any;

// ===== 浏览器全局（渲染进程用） =====
declare const window: any;
declare const document: any;
declare const navigator: any;
declare const location: any;
declare const history: any;
declare const localStorage: any;
declare const sessionStorage: any;
declare const alert: any;
declare const confirm: any;
declare const prompt: any;
declare const requestAnimationFrame: any;
declare const cancelAnimationFrame: any;
declare const matchMedia: any;
declare const MutationObserver: any;
declare const CustomEvent: any;
declare const Event: any;
declare const HTMLElement: any;
declare const Element: any;
declare const Node: any;
declare const NodeList: any;
declare const EventSource: any;
declare const MessageChannel: any;
declare const Worker: any;
