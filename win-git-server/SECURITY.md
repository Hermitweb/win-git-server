# Security Policy

## Supported Versions

| 版本 | 支持状态 |
| --- | --- |
| 1.2.x | ✅ 活跃支持 |
| 1.1.x | ✅ 安全更新 |
| 1.0.x | ⚠️ 仅关键修复 |
| < 1.0 | ❌ 不再支持 |

## Reporting a Vulnerability

**请勿在公开 issue 中报告安全问题。**

请通过以下私密渠道报告：

- **GitHub Security Advisory**（推荐）：https://github.com/Hermitweb/win-git-server/security/advisories/new
- 邮件：security@yourcompany.example（替换为真实地址；如果是个人项目，至少留一个 contact 入口）
- 加密：使用 GitHub Advisory 流程会自动用 PGP 加密

### 报告内容应包含

1. **漏洞描述**：问题本质 + 触发条件
2. **影响范围**：哪个版本 / 哪个组件
3. **复现步骤**：最小复现案例 + 输入
4. **影响评估**：CVSS 评分（如能给出）+ 是否已被利用
5. **建议修复**（可选）：你认为正确的做法

### 我们的响应承诺

- **48 小时内**：确认收到报告
- **7 天内**：评估严重性 + 给出修复时间表
- **修复发布**：高危 ≤ 7 天；中危 ≤ 30 天；低危 ≤ 90 天
- **致谢**：修复发布后，公开致谢报告者（除非你要求匿名）

## 安全设计要点

WinGitServer 在设计层面已实施：

- **contextIsolation: true** + preload bridge — 渲染端无法访问 Node API
- **API 白名单**：渲染端调 Gitea API 只能走白名单（GET / POST / DELETE，无 PUT / PATCH）
- **敏感字段加密**：`pgPassword` / `adminPassword` / `giteaApiToken` 可选 `WINGIT_ENCRYPT=1` 走 Electron `safeStorage`
- **强密码策略**：≥ 8 位 + 字母数字混合 + 弱密码黑名单（`src/main/password-policy.js`）
- **pre-backup snapshot**：恢复前先做 preRecoveryBackup，防回滚丢数据
- **单实例锁**：防双开造成端口冲突
- **外链拦截**：渲染端 `window.open` / `will-navigate` 一律拦截，禁用外部 URL 跳转
- **自动更新签名**：`electron-updater` 支持 ED25519 签名（生产部署时启用）

## 已知安全权衡

- 本应用为内网工具，TLS 校验默认关闭（生产 NAS 场景常用自签证书）
- 镜像下载源含 GitHub + dl.gitea.com 等公网源，下载文件未做 SHA256 校验（建议在隔离环境先校验）
- 管理员 token 默认 32 天滚动前硬编码到 store.json，建议每月手工轮换

## 安全更新订阅

订阅 GitHub Release 通知：

```
https://github.com/Hermitweb/win-git-server/releases
```

或在 Watch 选 "Custom" → "Releases only"。

---

_本政策遵循 [GitHub Security Policy](https://docs.github.com/en/code-security/security-advisories/guidance-on-publishing-and-maintaining-security-advisories) 推荐结构。_