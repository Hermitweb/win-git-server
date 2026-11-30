// 故障报告导出：一键打包「配置(脱敏) + 组件版本 + 体检结果 + 最近日志」到 zip
// 发 issue 时不用手动扒日志。敏感字段（密码 / token）一律打码，不打进报告。
const fs = require('fs-extra');
const path = require('path');
const os = require('os');
const store = require('./store');
const secret = require('./secret-store');
const health = require('./health');
const gitea = require('./gitea');
const network = require('./network');
const pkg = require('../../package.json');

/** 只保留用于排障的配置项，敏感值打码成 ***（长度保留） */
function sanitizedConfig() {
  const pick = ['giteaPort', 'sshPort', 'domain', 'adminUser', 'pgHost', 'pgPort',
    'pgUser', 'pgDatabase', 'repoRoot', 'lfsPath', 'attachmentPath', 'avatarPath',
    'autoBackupEnabled', 'autoBackupPreset', 'autoBackupKeep', 'backupCopyPath',
    'autoStartOnLaunch', 'autoOpenBrowser', 'startSshServer', 'installed', 'installedAt'];
  const raw = {};
  pick.forEach(k => { raw[k] = store.get(k); });
  // 敏感字段：逐个取出打码（保留长度），绝不打原文进报告。
  // store.get 会先经 secret-store 解密，所以这里的 length 是明文长度（不是密文长度）。
  for (const s of secret.SECRET_FIELDS || []) {
    raw[s] = store.get(s) ? `***（${String(store.get(s)).length} 字符）` : '';
  }
  raw.githubToken = '***（长度 ' + String(store.get('githubToken') || '').length + '）';
  raw.giteaApiToken = '***（长度 ' + String(store.get('giteaApiToken') || '').length + '）';
  return raw;
}

/** 最近一次 Gitea 日志的尾部 500 行（不阻塞：日志目录缺失就空串） */
function recentLogs() {
  const files = gitea.getLogFiles();
  const out = [];
  for (const f of (files || []).slice(0, 2)) {
    out.push(`===== ${f.name}（尾部 500 行） =====`);
    try {
      const r = gitea.getFileLog(f.name, 500);
      // getFileLog 返回 {ok, lines}；测试桩可能直接给数组，两种都认
      out.push(Array.isArray(r) ? r.join('\n')
        : (r?.ok && Array.isArray(r.lines) ? r.lines.join('\n') : `（${r?.error || '读取失败'}）`));
    } catch { out.push('（读取失败）'); }
  }
  return out.join('\n\n');
}

/** 生成故障报告 zip（默认输出到用户文档目录，返回文件路径） */
async function buildReport() {
  const archiver = require('archiver');
  const when = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.join(process.env.USERPROFILE || os.homedir(), 'Documents');
  const outPath = path.join(outDir, `wingitserver-diag-${when}.zip`);
  fs.ensureDirSync(outDir);

  const items = [];
  try { items.push(await health.runChecks()); } catch { items.push([]); }
  const summary = health.summarize(items);

  let fw = { exists: false, error: '' };
  try { fw = await network.firewallRuleExists(network.ruleName(store.get('giteaPort'))); } catch {}

  const report = {
    generatedAt: new Date().toISOString(),
    app: { name: pkg.name, version: pkg.version, electron: process.versions.electron },
    os: { platform: process.platform, release: os.release(), arch: process.arch },
    giteaRunning: gitea.isRunning(),
    giteaVersion: store.get('giteaInstalledVersion') || '',
    overall: summary,
    healthChecks: items,
    firewall: fw,
    config: sanitizedConfig(),
    logs: recentLogs()
  };

  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(outPath);
    const archive = archiver('zip', { zlib: { level: 6 } });
    out.on('close', () => resolve({ ok: true, path: outPath, bytes: out.bytesWritten }));
    archive.on('error', reject);
    out.on('error', reject);
    archive.pipe(out);
    archive.append(JSON.stringify(report, null, 2), { name: 'report.json' });
    archive.finalize();
  });
}

module.exports = { buildReport, sanitizedConfig, recentLogs };
