# Changelog

All notable changes to WinGitServer are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versioning follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed
- **P0-1**: First-time install flow now auto-runs setup:init on `gitea:start`
  (no more 401s on first launch)
- **P0-2**: `setup:init` error field unified to `error` (was `msg`)
- **P0-3**: `gitea.js` now polls `/api/v1/version` for up to 30s instead of
  blind 3s sleep; exits and reports on failure
- **P1-A**: `gitea:start` pre-checks PG TCP reachability and surfaces a clear
  error if unreachable
- Backup `restoreBackup` now snapshots current DB to `preRecoveryBackup` before
  destructive operations

### Added
- **P1-B**: Minimal test suite (24 tests) covering scheduler cron parsing,
  backup prune logic, and MCP config structure
- **P1-C**: In-app log viewer page (📋 日志) — streams last 2000 lines of
  Gitea stdout/stderr with auto-refresh toggle
- **P1-D**: LICENSE (MIT), this CHANGELOG, `.gitignore`
- **P2-A**: `api:call` IPC now enforces a Gitea-API path/method whitelist
- **P2-B**: Sensitive fields (`pgPassword`, `adminPassword`, `giteaApiToken`)
  can be encrypted with Electron `safeStorage` via the `WINGIT_ENCRYPT=1` env
- **P2-C**: GitHub Actions CI: lint + test + build both MCP servers on PR

### Changed
- `mcp.js` adds `ELECTRON_RUN_AS_NODE=1` to spawned MCP env so the bundled
  Electron runs the MCP server in pure Node mode
- `scheduler.js` rewritten to use `node-cron` (supports full 5-field syntax
  with `,` `-` `/` operators)
- Default timezone for scheduled jobs is `Asia/Shanghai`

## [1.0.0] - 2026-10-14

### Added
- Initial release: Electron desktop app wrapping Gitea
- NAS-backed bare repository storage
- PostgreSQL metadata database
- GitHub bidirectional mirror
- GUI for repo/user management, system settings, AI integration
- Two bundled MCP servers (gitea-mcp 21 tools, toolbox-mcp 4 tools)
- Manual + scheduled + off-site backup with NAS copy
- One-click install of MCP into Claude Desktop / Cursor / Windsurf
