// 本机控制 API 的实际地址：main 绑定成功后回写，mcp 生成配置时读取。
// 单独成模块是因为 main.js 与 mcp.js 互相不能 require（会成环），
// 而端口被占用时需要回退，回退后的真实端口必须让 mcp 侧也知道。
let url = '';

/** main 绑定成功后写入实际地址；绑定失败写空串（mcp 侧据此返回「未启用」而不是拿着错地址去连） */
function set(v) { url = String(v || ''); }
function get() { return url; }

// 控制 API 的固定候选端口：主端口在前，回退端口随后。
// 与 main.js startControlApi 的绑定顺序必须一致，否则体检会探测错端口。
const CONTROL_PORT = 3875;
const CONTROL_PORT_FALLBACKS = [3876, 3877, 3878, 3879, 3880];

/**
 * 探测控制 API 是否真的在服务。
 * 进程内变量 get() 只反映「本进程绑定过」，体检/诊断跑在别的进程（或子进程）里时
 * 它永远是空的——那不能说明控制 API 没就绪。这里做真实探测：
 *   1) 本进程有地址 → 先验那个；验不过（如应用重启后端口已换）再扫候选端口。
 *   2) 扫 CONTROL_PORT + fallbacks，逐个请求 /status。
 * 只认「HTTP 200 且 JSON ok:true」的响应——裸端口被别的程序占用时不会误判。
 * @param {string} [token] 控制 API 的 Bearer token（即 giteaApiToken）
 * @param {{timeoutMs?:number}} [opts]
 * @returns {Promise<{ok:boolean, url?:string, error?:string}>}
 */
async function probe(token, opts = {}) {
  const timeoutMs = opts.timeoutMs || 1200;
  const seen = new Set();
  const candidates = [];
  const self = get();
  if (self) { candidates.push(self); seen.add(self); }
  candidates.push(`http://127.0.0.1:${CONTROL_PORT}`);
  for (const p of CONTROL_PORT_FALLBACKS) candidates.push(`http://127.0.0.1:${p}`);

  let lastErr = '';
  for (const base of candidates) {
    if (seen.has(base) && base !== self) continue;
    seen.add(base);
    try {
      const res = await fetch(`${base}/status`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (res.status !== 200) { lastErr = `HTTP ${res.status}`; continue; }
      const body = await res.json().catch(() => null);
      if (body && body.ok === true) return { ok: true, url: base };
      lastErr = '响应非控制 API';
    } catch (e) {
      lastErr = e && e.name === 'TimeoutError' ? '超时' : String((e && e.message) || e);
    }
  }
  return { ok: false, error: lastErr || '未找到监听的控制 API' };
}

module.exports = { set, get, probe, CONTROL_PORT, CONTROL_PORT_FALLBACKS };
