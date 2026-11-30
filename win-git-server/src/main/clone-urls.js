// 克隆地址生成器：HTTP / SSH / 带凭据 HTTP 三种。
// 带凭据地址必须由主进程拼——token 只在主进程读得到（secret-store 解密），
// 渲染端拿到的只是最终字符串，避免把 token 暴露到 JS 环境。
const store = require('./store');

/**
 * @param {string} fullName 形如 owner/repo（校验后拼接）
 * @returns {{ok:boolean, error?:string, http?:string, ssh?:string, cred?:string, credAvailable?:boolean}}
 */
function cloneUrls(fullName) {
  const repo = String(fullName || '').trim().replace(/^\/+/, '');
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    return { ok: false, error: '仓库全名应为 owner/repo' };
  }
  // domain 由用户填（系统设置），可能误带协议 / 尾斜杠 / 端口——
  // 直接拼会得出 http://http://x:3000/... 或端口重复，克隆必然失败
  let host = String(store.get('domain') || '').trim() || '127.0.0.1';
  host = host.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (/:\d+$/.test(host) && !host.includes('::')) host = host.replace(/:\d+$/, '');
  const httpPort = store.get('giteaPort') || 3000;
  const sshPort = store.get('sshPort') || 2222;
  const http = `http://${host}:${httpPort}/${repo}.git`;
  const ssh = `ssh://git@${host}:${sshPort}/${repo}.git`;
  const token = String(store.get('giteaApiToken') || '').trim();
  // Gitea 的 HTTP 克隆用户名可以是任意用户，密码位放 token；
  // 用 gitadmin（内置管理员）作用户名，用户名本身不是敏感信息。
  const user = store.get('adminUser') || 'gitadmin';
  const cred = token
    ? `http://${encodeURIComponent(user)}:${encodeURIComponent(token)}@${host}:${httpPort}/${repo}.git`
    : '';
  return { ok: true, http, ssh, cred, credAvailable: !!cred };
}

module.exports = { cloneUrls };
