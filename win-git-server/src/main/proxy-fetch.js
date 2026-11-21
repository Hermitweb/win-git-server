// src/main/proxy-fetch.js — 主进程出网请求的统一 fetch 实现
//
// 为什么不能用 node-fetch：它不走系统代理。代理环境下（公司网络 / 科学上网）
// 浏览器能开 github.com，但主进程直连会 15s 超时——「面板 GitHub 登录没反应」
// 的典型根因。Electron 的 net.fetch 走 Chromium 网络栈，自动继承系统代理与证书。
//
// Electron 不可用时（单测注入 / 纯 Node 环境）回退 node-fetch；
// github-oauth 的 _setFetch 测试注入点不受影响（只换默认实现）。

let cached = null;
function impl() {
  if (cached) return cached;
  try {
    const { net } = require('electron');
    if (net && net.fetch) {
      cached = net.fetch.bind(net);
      return cached;
    }
  } catch { /* 非 Electron 环境（单测） */ }
  cached = require('node-fetch');
  return cached;
}

module.exports = function proxyFetch(...args) {
  return impl()(...args);
};
