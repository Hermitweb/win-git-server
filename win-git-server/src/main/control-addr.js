// 本机控制 API 的实际地址：main 绑定成功后回写，mcp 生成配置时读取。
// 单独成模块是因为 main.js 与 mcp.js 互相不能 require（会成环），
// 而端口被占用时需要回退，回退后的真实端口必须让 mcp 侧也知道。
let url = '';

/** main 绑定成功后写入实际地址；绑定失败写空串（mcp 侧据此返回「未启用」而不是拿着错地址去连） */
function set(v) { url = String(v || ''); }
function get() { return url; }

module.exports = { set, get };
