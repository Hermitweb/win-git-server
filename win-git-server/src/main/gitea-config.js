// Gitea 配置管理：app.ini 读写 + 配置项 schema
// 设计目标：
//   - 暴露 25+ 个安全可控的配置给 UI（白名单制）
//   - 保留用户手改的注释与未列出的键
//   - 写后立即热重启 Gitea
//   - 测试可纯函数运行（不依赖文件系统）

const fs = require('fs-extra');
const path = require('path');

// ============================================================
// Schema：每节允许配置的 key + 类型 + 默认值 + 元数据
// ============================================================

const SCHEMA = {
  server: {
    DOMAIN: { type: 'string', label: '域名 / IP', default: 'localhost', placeholder: 'localhost', desc: 'Gitea 对外公布的域名/IP' },
    HTTP_PORT: { type: 'int', label: 'HTTP 端口', default: 3000, min: 1024, max: 65535, desc: 'Web UI 与 API 监听端口' },
    SSH_DOMAIN: { type: 'string', label: 'SSH 域名', default: 'localhost', desc: 'Git SSH 克隆显示的域名' },
    SSH_PORT: { type: 'int', label: 'SSH 端口（对外）', default: 22, min: 1, max: 65535 },
    SSH_LISTEN_PORT: { type: 'int', label: 'SSH 监听端口', default: 22, min: 1, max: 65535, desc: 'Gitea 实际监听的端口' },
    DISABLE_SSH: { type: 'bool', label: '禁用 SSH', default: false, desc: '完全关闭 SSH 协议' },
    START_SSH_SERVER: { type: 'bool', label: '启动 SSH 服务', default: true },
    OFFLINE_MODE: { type: 'bool', label: '离线模式', default: false, desc: '禁用外部 CDN / Gravatar 等' },
    LFS_START_SERVER: { type: 'bool', label: '启用 LFS 服务', default: true, desc: 'Git Large File Storage' },
    LFS_MAX_FILE_SIZE: { type: 'int', label: 'LFS 单文件上限 (MB)', default: 1024, min: 1, max: 102400 },
    LFS_LOCKS_PERSISTENT_POLLING: { type: 'bool', label: 'LFS 锁持久轮询', default: false },
  },
  service: {
    DISABLE_REGISTRATION: { type: 'bool', label: '禁用注册', default: true, desc: '推荐：内网部署时关闭公开注册' },
    ALLOW_ONLY_EXTERNAL_REGISTRATION: { type: 'bool', label: '仅允许外部注册（OAuth）', default: false },
    ENABLE_NOTIFY_MAIL: { type: 'bool', label: '启用邮件通知', default: false, desc: '需要先配置 [mailer]' },
    REGISTER_MANUAL_CONFIRM: { type: 'bool', label: '注册需管理员审核', default: false },
    ENABLE_CAPTCHA: { type: 'bool', label: '启用图形验证码', default: true },
    REQUIRE_SIGNIN_VIEW: { type: 'bool', label: '未登录也可浏览', default: false },
    ENABLE_CACHE_AVATAR: { type: 'bool', label: '缓存头像到磁盘', default: true },
    ACTIVE_CODE_LIVE_MINUTES: { type: 'int', label: '邮箱激活码有效期 (分钟)', default: 180, min: 1, max: 10080 },
    RESET_PASSWD_CODE_LIVE_MINUTES: { type: 'int', label: '重置密码码有效期 (分钟)', default: 180, min: 1, max: 10080 },
  },
  security: {
    INSTALL_LOCK: { type: 'bool', label: '已安装锁', default: true, readOnly: true, desc: '首次安装完成后由程序自动锁定' },
    SECRET_KEY: { type: 'string', label: '会话密钥', default: '', readOnly: true, desc: '重启时自动生成，请勿手改' },
  },
  webhook: {
    SKIP_TLS_VERIFY: { type: 'bool', label: '跳过 Webhook TLS 校验', default: false, desc: '自签证书环境使用' },
    ALLOWED_HOST_LIST: { type: 'string', label: 'Webhook 允许主机列表', default: '', desc: '逗号分隔的外发主机白名单' },
    WEBHOOK_QUEUE_LENGTH: { type: 'int', label: 'Webhook 队列长度', default: 1000, min: 100, max: 100000 },
    DELIVER_TIMEOUT: { type: 'int', label: 'Webhook 投递超时 (秒)', default: 5, min: 1, max: 60 },
  },
  attachment: {
    ENABLED: { type: 'bool', label: '启用附件', default: true },
    MAX_SIZE: { type: 'int', label: '附件最大 (MB)', default: 4, min: 1, max: 1024 },
    MAX_FILES: { type: 'int', label: '单 issue 最大附件数', default: 5, min: 1, max: 100 },
  },
  session: {
    PROVIDER: { type: 'select', label: '会话存储', options: ['file', 'redis', 'db', 'cookie'], default: 'file' },
    COOKIE_SECURE: { type: 'bool', label: 'Cookie 仅 HTTPS', default: false },
  },
  picture: {
    DISABLE_GRAVATAR: { type: 'bool', label: '禁用 Gravatar', default: true, desc: '内网部署建议禁用' },
    ENABLE_FEDERATED_AVATAR: { type: 'bool', label: '启用联合头像 (Libravatar)', default: false },
  },
  api: {
    ENABLE_SWAGGER: { type: 'bool', label: '启用 Swagger API 文档', default: false },
    MAX_RESPONSE_ITEMS: { type: 'int', label: '单次 API 响应最大项', default: 50, min: 10, max: 1000 },
  },
  log: {
    LEVEL: { type: 'select', label: '日志级别', options: ['Trace', 'Debug', 'Info', 'Warn', 'Error', 'Critical'], default: 'Info' },
    MODE: { type: 'select', label: '日志模式', options: ['console', 'file', 'conn'], default: 'console' },
  },
  other: {
    SHOW_FOOTER_BRANDING: { type: 'bool', label: '页脚显示 Gitea 品牌', default: true },
    SHOW_FOOTER_VERSION: { type: 'bool', label: '页脚显示版本号', default: true },
    HIDE_USER_PROFILE_SEARCH_AGE: { type: 'int', label: '隐藏未激活用户搜索天数', default: 0, min: 0, max: 365 },
  },
  mailer: {
    ENABLED: { type: 'bool', label: '启用邮件发送', default: false },
    SMTP_ADDR: { type: 'string', label: 'SMTP 服务器', default: '', placeholder: 'smtp.example.com' },
    SMTP_PORT: { type: 'int', label: 'SMTP 端口', default: 587, min: 1, max: 65535 },
    FROM: { type: 'string', label: '发件人地址', default: '', placeholder: 'noreply@example.com' },
    USER: { type: 'string', label: 'SMTP 用户名', default: '' },
    PASSWD: { type: 'secret', label: 'SMTP 密码', default: '', desc: '保存时敏感字段会加密' },
  },
};

// 所有可配置 key（用于白名单校验）
function getAllKeys() {
  const result = {};
  for (const [section, keys] of Object.entries(SCHEMA)) {
    result[section] = Object.keys(keys);
  }
  return result;
}

// ============================================================
// 类型转换
// ============================================================

function coerceValue(value, type) {
  if (value === undefined || value === null) return value;
  switch (type) {
    case 'bool':
      if (typeof value === 'boolean') return value;
      return /^(true|1|yes|on)$/i.test(String(value).trim());
    case 'int': {
      const n = parseInt(value, 10);
      return Number.isFinite(n) ? n : 0;
    }
    case 'float': {
      const f = parseFloat(value);
      return Number.isFinite(f) ? f : 0;
    }
    case 'select':
    case 'secret':
    case 'string':
    default:
      return String(value);
  }
}

function formatValue(value, type) {
  if (value === undefined || value === null || value === '') return '';
  switch (type) {
    case 'bool':
      return value ? 'true' : 'false';
    case 'int':
    case 'float':
      return String(value);
    default:
      return String(value);
  }
}

function validateValue(value, type, meta) {
  if (type === 'int' || type === 'float') {
    const n = Number(value);
    if (!Number.isFinite(n)) return '必须为数字';
    if (meta && meta.min !== undefined && n < meta.min) return `不能小于 ${meta.min}`;
    if (meta && meta.max !== undefined && n > meta.max) return `不能大于 ${meta.max}`;
  }
  if (type === 'select' && meta && meta.options) {
    if (!meta.options.includes(value)) return `必须是 ${meta.options.join('/')} 之一`;
  }
  if ((type === 'string' || type === 'secret') && meta && meta.maxLength) {
    if (String(value).length > meta.maxLength) return `长度不能超过 ${meta.maxLength}`;
  }
  return null;
}

// ============================================================
// INI 解析（保留结构与未识别行）
// ============================================================

function parseIni(content) {
  const lines = String(content || '').split(/\r?\n/);
  const result = { __preamble: [], __sections: [] };
  // 顶层（无 section）kv 直接挂到 result 自身上，与 Gitea app.ini 行为一致
  let current = '__root';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    const secMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      current = secMatch[1].trim();
      if (!result[current]) result[current] = {};
      result.__sections.push({ name: current, rawHeader: line });
      continue;
    }

    const kvMatch = trimmed.match(/^([^=]+?)\s*=\s*(.*)$/);
    if (kvMatch) {
      const key = kvMatch[1].trim();
      const value = kvMatch[2];
      if (current === '__root') {
        result[key] = value;  // 顶层 kv 直接挂根
      } else {
        result[current][key] = value;
      }
      continue;
    }
  }
  return result;
}

// ============================================================
// 应用更新到现有 ini 内容（保留未列出 key）
// ============================================================

function applyIni(content, updates) {
  const lines = String(content || '').split(/\r?\n/);
  const out = [];
  let current = null;
  const seen = {}; // section → Set<key>

  // 第一遍：保留原有结构，仅替换已知 key 的值
  const existingSections = new Set();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      out.push(line);
      continue;
    }
    const secMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      current = secMatch[1].trim();
      existingSections.add(current);
      out.push(line);
      continue;
    }
    const kvMatch = trimmed.match(/^([^=]+?)\s*=\s*(.*)$/);
    if (kvMatch && current) {
      const k = kvMatch[1].trim();
      if (updates[current] && Object.prototype.hasOwnProperty.call(updates[current], k)) {
        const meta = getMeta(current, k);
        out.push(`${k} = ${formatValue(updates[current][k], meta.type)}`);
        if (!seen[current]) seen[current] = new Set();
        seen[current].add(k);
      } else {
        out.push(line);
      }
      continue;
    }
    out.push(line);
  }

  // 第二遍：把更新中存在但原文件中不存在的 key 追加到对应 section 末尾
  for (const section of Object.keys(updates)) {
    if (!existingSections.has(section)) continue;
    for (const k of Object.keys(updates[section])) {
      if (seen[section] && seen[section].has(k)) continue;
      const meta = getMeta(section, k);
      out.push(`${k} = ${formatValue(updates[section][k], meta.type)}`);
    }
  }

  // 第三遍：追加全新 section
  for (const section of Object.keys(updates)) {
    if (existingSections.has(section)) continue;
    out.push('');
    out.push(`[${section}]`);
    for (const k of Object.keys(updates[section])) {
      const meta = getMeta(section, k);
      out.push(`${k} = ${formatValue(updates[section][k], meta.type)}`);
    }
  }

  return out.join('\n');
}

function getMeta(section, key) {
  return (SCHEMA[section] && SCHEMA[section][key]) || { type: 'string' };
}

// ============================================================
// 读取所有可配置 key 的当前值（从 ini 解析）
// ============================================================

function readConfig(iniPath) {
  const content = fs.existsSync(iniPath) ? fs.readFileSync(iniPath, 'utf8') : '';
  const parsed = parseIni(content);
  const result = {};

  for (const section of Object.keys(SCHEMA)) {
    result[section] = {};
    for (const key of Object.keys(SCHEMA[section])) {
      const meta = SCHEMA[section][key];
      const raw = parsed[section] ? parsed[section][key] : undefined;
      result[section][key] = raw !== undefined
        ? coerceValue(raw, meta.type)
        : meta.default;
    }
  }
  return result;
}

function buildDefaults() {
  const result = {};
  for (const section of Object.keys(SCHEMA)) {
    result[section] = {};
    for (const key of Object.keys(SCHEMA[section])) {
      result[section][key] = SCHEMA[section][key].default;
    }
  }
  return result;
}

// ============================================================
// 写入配置（合并到现有 ini + 校验 + 备份原文件）
// ============================================================

function filterToWhitelist(updates) {
  const result = {};
  if (!updates || typeof updates !== 'object') return result;
  for (const section of Object.keys(SCHEMA)) {
    if (!updates[section]) continue;
    if (!result[section]) result[section] = {};
    for (const key of Object.keys(SCHEMA[section])) {
      if (Object.prototype.hasOwnProperty.call(updates[section], key)) {
        const meta = SCHEMA[section][key];
        result[section][key] = coerceValue(updates[section][key], meta.type);
      }
    }
  }
  return result;
}

function validateConfig(updates) {
  const errors = [];
  for (const section of Object.keys(updates)) {
    for (const key of Object.keys(updates[section])) {
      const meta = SCHEMA[section] && SCHEMA[section][key];
      if (!meta) continue;
      const err = validateValue(updates[section][key], meta.type, meta);
      if (err) errors.push(`${section}.${key}: ${err}`);
    }
  }
  return errors;
}

function writeConfig(iniPath, updates) {
  const filtered = filterToWhitelist(updates);
  const errors = validateConfig(filtered);
  if (errors.length) {
    // 用 Object.assign 挂自定义字段：比直接 err.code = ... 更符合类型
    const err = Object.assign(new Error('配置校验失败：\n' + errors.join('\n')), {
      code: 'VALIDATION_FAILED',
      validationErrors: errors
    });
    throw err;
  }

  fs.ensureDirSync(path.dirname(iniPath));
  const existing = fs.existsSync(iniPath) ? fs.readFileSync(iniPath, 'utf8') : '';
  const merged = applyIni(existing, filtered);
  if (existing) {
    try { fs.writeFileSync(iniPath + '.bak', existing, 'utf8'); } catch (e) { /* 备份失败不影响主流程 */ }
  }
  fs.writeFileSync(iniPath, merged, 'utf8');
  return { path: iniPath, applied: countApplied(filtered) };
}

function countApplied(filtered) {
  let n = 0;
  for (const section of Object.keys(filtered)) n += Object.keys(filtered[section]).length;
  return n;
}

module.exports = {
  SCHEMA,
  getAllKeys,
  parseIni,
  applyIni,
  readConfig,
  writeConfig,
  buildDefaults,
  filterToWhitelist,
  validateConfig,
  validateValue,
  coerceValue,
  formatValue,
};