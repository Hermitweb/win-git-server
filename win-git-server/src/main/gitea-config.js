// Gitea 配置管理：app.ini 读写 + 配置项 schema
// 设计目标：
//   - 暴露 30+ 个安全可控的配置给 UI（白名单制）
//   - 保留用户手改的注释与未列出的键
//   - store 驱动的键（端口/域名/存储路径等）由 writeAppIni 强制同步，
//     其余键用户在「Gitea 配置」页改一次就永久生效（不会在重启后被模板重置）
//   - 测试可纯函数运行（不依赖文件系统）

const fs = require('fs-extra');
const path = require('path');

// ============================================================
// Schema：每节允许配置的 key + 类型 + 默认值 + 元数据
// 特殊节 'app'：对应 app.ini 的顶层键（任何 [section] 之前的 kv），
// Gitea 的 APP_NAME / SCRIPT_TYPE 等就在顶层。
// ============================================================

const SCHEMA = {
  app: {
    APP_NAME: { type: 'string', label: '站点名称', default: 'WinGitServer', maxLength: 120, desc: '与「系统设置 → 应用与系统」联动（此处保存会同步过去），重启 Gitea 后生效' },
  },
  server: {
    DOMAIN: { type: 'string', label: '域名 / IP', default: 'localhost', desc: '与「系统设置」联动（对外服务的 IP/域名）' },
    HTTP_PORT: { type: 'int', label: 'HTTP 端口', default: 3000, min: 1024, max: 65535, desc: '与「系统设置」联动；本页限 ≥1024，更低端口请去系统设置' },
    PROTOCOL: { type: 'select', label: '访问协议', options: ['http', 'https'], default: 'http', desc: '改 https 需同时填 CERT_FILE / KEY_FILE（自签或机构证书）' },
    ROOT_URL: { type: 'string', label: '对外 ROOT_URL', default: '', placeholder: 'https://git.example.com/', desc: '留空 = 自动按域名+端口生成；填了自定义值（含反代地址）则不再自动更新' },
    CERT_FILE: { type: 'string', label: 'TLS 证书文件', default: '', placeholder: 'C:/certs/fullchain.pem' },
    KEY_FILE: { type: 'string', label: 'TLS 私钥文件', default: '', placeholder: 'C:/certs/privkey.pem' },
    SSH_DOMAIN: { type: 'string', label: 'SSH 域名', default: 'localhost', desc: '与「系统设置」的对外地址联动' },
    SSH_PORT: { type: 'int', label: 'SSH 端口（对外）', default: 22, min: 1, max: 65535, desc: '与「系统设置」联动（监听端口跟随此值）' },
    SSH_LISTEN_PORT: { type: 'int', label: 'SSH 监听端口', default: 22, min: 1, max: 65535, desc: '与 SSH 端口保持一致（此处保存会同步两者）' },
    DISABLE_SSH: { type: 'bool', label: '禁用 SSH', default: false, desc: '完全关闭 SSH 协议' },
    START_SSH_SERVER: { type: 'bool', label: '启动 SSH 服务', default: true, desc: '与「系统设置」的 SSH 开关联动' },
    LFS_START_SERVER: { type: 'bool', label: '启用 LFS 服务', default: true, desc: 'Git Large File Storage。注意：Gitea 只从 [server] 读取本键（[lfs] 段里的同名键会被忽略，LFS 端点会 404）' },
    OFFLINE_MODE: { type: 'bool', label: '离线模式', default: false, desc: '禁用外部 CDN / Gravatar 等' },
  },
  repository: {
    ROOT: { type: 'string', label: '仓库根目录', default: '', desc: '与「存储设置」联动' },
    DEFAULT_BRANCH: { type: 'string', label: '新建仓库默认分支', default: 'main' },
    DEFAULT_PRIVATE: { type: 'select', label: '新建仓库默认可见性', options: ['last', 'private', 'public', 'unlisted'], default: 'last', desc: 'last = 跟随用户上次选择' },
    MAX_CREATION_LIMIT: { type: 'int', label: '每用户仓库上限', default: -1, min: -1, max: 100000, desc: '-1 = 不限制' },
    DISABLE_HTTP_GIT: { type: 'bool', label: '禁用 HTTP Git', default: false, desc: '关闭 HTTP 协议的 push/pull（只留 SSH）' },
    ENABLE_PUSH_CREATE_USER: { type: 'bool', label: 'push 时自动建个人仓库', default: false },
    DISABLE_MIGRATIONS: { type: 'bool', label: '禁用仓库迁移', default: false },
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
    INSTALL_LOCK: { type: 'bool', label: '已安装锁', default: true, desc: '⚠️ 取消勾选会让 Gitea 重新弹出 Web 安装向导，可能用向导配置覆盖数据库设置；首启后请保持勾选' },
    SECRET_KEY: { type: 'string', label: '会话密钥', default: '', maxLength: 256, desc: '轮换后所有已登录会话 / Cookie 失效，需全员重新登录；可用下方按钮随机生成' },
  },
  webhook: {
    SKIP_TLS_VERIFY: { type: 'bool', label: '跳过 Webhook TLS 校验', default: false, desc: '自签证书环境使用' },
    ALLOWED_HOST_LIST: { type: 'string', label: 'Webhook 允许主机列表', default: '', desc: '逗号分隔的外发主机白名单' },
    WEBHOOK_QUEUE_LENGTH: { type: 'int', label: 'Webhook 队列长度', default: 1000, min: 100, max: 100000 },
    DELIVER_TIMEOUT: { type: 'int', label: 'Webhook 投递超时 (秒)', default: 5, min: 1, max: 60 },
  },
  attachment: {
    PATH: { type: 'string', label: '附件存储路径', default: '', desc: '与「存储设置」联动' },
    ENABLED: { type: 'bool', label: '启用附件', default: true },
    MAX_SIZE: { type: 'int', label: '附件最大 (MB)', default: 4, min: 1, max: 1024 },
    MAX_FILES: { type: 'int', label: '单 issue 最大附件数', default: 5, min: 1, max: 100 },
  },
  lfs: {
    PATH: { type: 'string', label: 'LFS 存储路径', default: '', desc: '与「存储设置」联动' },

    MAX_FILE_SIZE: { type: 'int', label: 'LFS 单文件上限 (MB)', default: 1024, min: 1, max: 102400 },
    LOCKS_PERSISTENT_POLLING: { type: 'bool', label: 'LFS 锁持久轮询', default: false },
  },
  session: {
    PROVIDER: { type: 'select', label: '会话存储', options: ['file', 'redis', 'db', 'cookie'], default: 'file' },
    COOKIE_SECURE: { type: 'bool', label: 'Cookie 仅 HTTPS', default: false },
  },
  picture: {
    AVATAR_UPLOAD_PATH: { type: 'string', label: '头像存储路径', default: '', desc: '与「存储设置」联动' },
    DISABLE_GRAVATAR: { type: 'bool', label: '禁用 Gravatar', default: true, desc: '内网部署建议禁用' },
    ENABLE_FEDERATED_AVATAR: { type: 'bool', label: '启用联合头像 (Libravatar)', default: false },
  },
  api: {
    ENABLE_SWAGGER: { type: 'bool', label: '启用 Swagger API 文档', default: false },
    MAX_RESPONSE_ITEMS: { type: 'int', label: '单次 API 响应最大项', default: 50, min: 10, max: 1000 },
  },
  log: {
    LEVEL: { type: 'select', label: '日志级别', options: ['Trace', 'Debug', 'Info', 'Warn', 'Error', 'Critical'], default: 'Info' },
    MODE: { type: 'select', label: '日志模式', options: ['console', 'file', 'conn'], default: 'file', desc: 'file = 落盘（日志页可管理）；console 只进内存环形缓冲' },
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
  actions: {
    ENABLED: { type: 'bool', label: '启用 Actions（CI）', default: false, desc: '仅服务端开关——真正执行工作流还需单独安装 act_runner 并准备容器运行时（Docker/Podman），WinGitServer 当前未内置' },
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
    case 'bool': {
      // 字符串 'false' 是真值：直接 value ? ... 会把它写成 true。
      // writeAppIni 的 forced 里就有 `cond ? 'true' : 'false'` 这种写法。
      const v = typeof value === 'string' ? value.trim().toLowerCase() : value;
      return (v === true || v === 'true' || v === '1' || v === 'yes') ? 'true' : 'false';
    }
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
// 应用更新到现有 ini 内容
//   - updates 里 section 'app' 映射到顶层键（第一个 [section] 之前）
//   - 保留未列出 key；mode 'fill' 时只补缺失键、绝不覆盖已有值
//    （writeAppIni 用 fill 写默认值，用户在配置页改过的值不会被重置）
// ============================================================

function applyIni(content, updates, { fillOnly = false } = {}) {
  const lines = String(content || '').split(/\r?\n/);
  const out = [];
  let current = null;
  const seen = {}; // section → Set<key>；顶层记在 'app'
  const existingSections = new Set();
  const pending = {}; // section → 待插入行（section 'app' = 顶层待插入行）

  // 第一遍：替换（或 fill 时跳过）已知 key，保留其他行
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      out.push(line);
      continue;
    }
    const secMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      current = secMatch[1].trim();
      existingSections.add(current);
      if (!seen[current]) seen[current] = new Set();
      out.push(line);
      continue;
    }
    const kvMatch = trimmed.match(/^([^=]+?)\s*=\s*(.*)$/);
    if (kvMatch && current) {
      const k = kvMatch[1].trim();
      seen[current].add(k);
      const upd = updates[current];
      if (upd && Object.prototype.hasOwnProperty.call(upd, k) && !fillOnly) {
        const meta = getMeta(current, k);
        out.push(`${k} = ${formatValue(upd[k], meta.type)}`);
      } else {
        out.push(line);
      }
      continue;
    }
    if (kvMatch && !current) {
      // 顶层 kv → 归 'app' 节
      const k = kvMatch[1].trim();
      if (!seen.app) seen.app = new Set();
      seen.app.add(k);
      const upd = updates.app;
      if (upd && Object.prototype.hasOwnProperty.call(upd, k) && !fillOnly) {
        const meta = getMeta('app', k);
        out.push(`${k} = ${formatValue(upd[k], meta.type)}`);
      } else {
        out.push(line);
      }
      continue;
    }
    out.push(line);
  }

  // 第二遍：收集缺失键 → 对应 section 末尾 / 顶层第一个 section 前
  for (const section of Object.keys(updates)) {
    if (!seen[section]) seen[section] = new Set();
    for (const k of Object.keys(updates[section])) {
      if (seen[section].has(k)) continue;
      const meta = getMeta(section, k);
      const lineText = `${k} = ${formatValue(updates[section][k], meta.type)}`;
      if (existingSections.has(section)) {
        if (!pending[section]) pending[section] = [];
        pending[section].push(lineText);
      } else if (section === 'app') {
        if (!pending.app) pending.app = [];
        pending.app.push(lineText);
      }
    }
  }

  // 插入 pending：逐行重放，离开一个 section 时插入它的 pending 行
  const final = [];
  let cur = null;
  for (const line of out) {
    const m = line.trim().match(/^\[([^\]]+)\]$/);
    if (m) {
      if (cur && pending[cur] && pending[cur].length) final.push(...pending[cur]);
      cur = m[1].trim();
      final.push(line);
      continue;
    }
    final.push(line);
  }
  if (cur && pending[cur] && pending[cur].length) final.push(...pending[cur]);

  // 顶层 pending 插到第一个 [section] 头之前（Gitea 顶层键必须先于任何 section）
  if (pending.app && pending.app.length) {
    const firstSection = final.findIndex(l => /^\[[^\]]+\]\s*$/.test(l.trim()));
    if (firstSection === -1) final.push(...pending.app);
    else final.splice(firstSection, 0, ...pending.app);
  }

  // 第三遍：追加全新 section（'app' 没有独立 section，跳过）
  for (const section of Object.keys(updates)) {
    if (section === 'app' || existingSections.has(section)) continue;
    final.push('');
    final.push(`[${section}]`);
    for (const k of Object.keys(updates[section])) {
      const meta = getMeta(section, k);
      final.push(`${k} = ${formatValue(updates[section][k], meta.type)}`);
    }
  }

  return final.join('\n');
}

// 仅补缺失键（不覆盖已有值）：writeAppIni 给新键写默认值时用
function applyIniFill(content, updates) {
  return applyIni(content, updates, { fillOnly: true });
}

/**
 * 从指定 section 删除若干键（保留其余行与注释）。
 * 用于迁移「写错段」的键——例如历史上把 LFS_START_SERVER 写进 [lfs]，
 * 而 Gitea 只从 [server] 读取，残留键不会生效还容易误导排查。
 * @param {string} content app.ini 内容
 * @param {string} section 段名（不含方括号）
 * @param {string[]} keys 要删除的键
 */
function removeIniKeys(content, section, keys) {
  const set = new Set(keys);
  const out = [];
  let current = null;
  for (const line of String(content || '').split(/\r?\n/)) {
    const secMatch = line.trim().match(/^\[([^\]]+)\]$/);
    if (secMatch) { current = secMatch[1].trim(); out.push(line); continue; }
    if (current === section) {
      const kv = line.trim().match(/^([^=]+?)\s*=/);
      if (kv && set.has(kv[1].trim())) continue;   // 命中即丢弃该行
    }
    out.push(line);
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
      // 'app' 节的键在 ini 里是顶层 kv（parseIni 挂在根上）
      const raw = section === 'app'
        ? parsed[key]
        : (parsed[section] ? parsed[section][key] : undefined);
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

// ============================================================
// 双向联动：store 驱动键在配置页也可编辑（去 readOnly），
// 保存时从这里反向同步进 store，系统设置 / 存储设置页自动跟着变。
// store 仍是唯一事实来源（writeAppIni 每次启动从 store 强制重写）。
// ============================================================

/** schema 键（section.key）→ store 键；两个 SSH_DOMAIN 类键共享同一 store 值 */
const STORE_KEY_SYNC = {
  'app.APP_NAME': 'appName',
  'server.DOMAIN': 'domain',
  'server.SSH_DOMAIN': 'domain',
  'server.HTTP_PORT': 'giteaPort',
  'server.SSH_PORT': 'sshPort',
  'server.SSH_LISTEN_PORT': 'sshPort',
  'server.START_SSH_SERVER': 'startSshServer',
  'repository.ROOT': 'repoRoot',
  'lfs.PATH': 'lfsPath',
  'attachment.PATH': 'attachmentPath',
  'picture.AVATAR_UPLOAD_PATH': 'avatarPath'
};

/**
 * 从配置页提交值里抽出 store 键补丁。
 * @returns {{patch: Record<string, any>, errors: string[]}}
 *   errors：SSH_PORT 与 SSH_LISTEN_PORT 不一致 / 端口非法时给出可定位的人话
 */
function extractStoreSync(values) {
  const patch = {};
  const errors = [];
  if (!values || typeof values !== 'object') return { patch, errors };
  for (const [dotKey, storeKey] of Object.entries(STORE_KEY_SYNC)) {
    const [section, key] = dotKey.split('.');
    const sec = values[section];
    if (!sec || !Object.prototype.hasOwnProperty.call(sec, key)) continue;
    let v = sec[key];
    if (storeKey === 'giteaPort' || storeKey === 'sshPort') {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        errors.push(`${key} 必须是 1-65535 的整数`);
        continue;
      }
      v = n;
    }
    patch[storeKey] = v;
  }
  // 对外 SSH 端口与监听端口是同一个值：两处都提交且不一致 → 拒绝并提示
  if (values.server
      && Object.prototype.hasOwnProperty.call(values.server, 'SSH_PORT')
      && Object.prototype.hasOwnProperty.call(values.server, 'SSH_LISTEN_PORT')
      && Number(values.server.SSH_PORT) !== Number(values.server.SSH_LISTEN_PORT)) {
    errors.push('SSH 对外端口与监听端口必须一致（同一个端口既广播又监听，否则 SSH 克隆连不上）');
  }
  // DOMAIN 与 SSH_DOMAIN 共用 store.domain：同时提交且不一致 → 以 DOMAIN 为准
  return { patch, errors };
}

module.exports = {
  SCHEMA,
  getAllKeys,
  parseIni,
  applyIni,
  applyIniFill,
  removeIniKeys,
  readConfig,
  writeConfig,
  buildDefaults,
  filterToWhitelist,
  validateConfig,
  validateValue,
  coerceValue,
  formatValue,
  STORE_KEY_SYNC,
  extractStoreSync,
};


