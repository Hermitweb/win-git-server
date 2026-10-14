// tests/_mock-store.js — 极简内存版 store，用于离线测试
const data = {};
module.exports = {
  get: (k) => data[k],
  set: (k, v) => { data[k] = v; },
  store: data
};
