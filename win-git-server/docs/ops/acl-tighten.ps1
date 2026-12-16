<#
.SYNOPSIS
  收紧共享存储（如 Z:\）的 NTFS 权限：只给 Gitea 运行账户必要权限，移除宽泛授权。

.DESCRIPTION
  默认只「演练」（打印将执行的 icacls 命令，不改任何权限）。
  加 -Apply 才会真正执行；执行前会把当前 ACL 导出为 icacls 文本备份到脚本同目录。

  注意：Gitea 由 WinGitServer 以「当前登录用户」身份启动（子进程继承）。
  因此 -Account 通常填运行 WinGitServer 的那个用户，例如 "DOMAIN\user" 或 "$env:USERNAME"。

.EXAMPLE
  # 演练：查看会对 Z:\git-data 做什么
  .\acl-tighten.ps1 -Path Z:\git-data -Account $env:USERNAME

.EXAMPLE
  # 真正执行：只给该账户 Modify（读/写/删自己的文件），移除 Everyone / Authenticated Users
  .\acl-tighten.ps1 -Path Z:\git-data -Account $env:USERNAME -Apply
#>
param(
  [Parameter(Mandatory = $true)][string]$Path,
  [Parameter(Mandatory = $true)][string]$Account,
  [ValidateSet('Modify', 'Read', 'ReadAndExecute')][string]$Access = 'Modify',
  [switch]$Apply
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $Path)) { throw "路径不存在：$Path" }
$resolved = (Resolve-Path -LiteralPath $Path).Path
Write-Host "目标：$resolved"
Write-Host "服务账户：$Account"
Write-Host "授权：$Access"

# 1) 备份当前 ACL（出问题可 icacls <path> /restore <file> 还原）
$backupFile = Join-Path $PSScriptRoot ("acl-backup-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + ".txt")
if ($Apply) {
  icacls $resolved /save $backupFile /T /C | Out-Null
  Write-Host "已备份当前 ACL → $backupFile"
} else {
  Write-Host "[演练] 将备份 ACL → $backupFile"
}

$commands = @(
  # 移除宽泛授权（不存在时会报错，用 /C 继续）
  @('icacls', $resolved, '/remove:g', 'Everyone', '/T', '/C'),
  @('icacls', $resolved, '/remove:g', 'BUILTIN\Users', '/T', '/C'),
  @('icacls', $resolved, '/remove:g', 'NT AUTHORITY\Authenticated Users', '/T', '/C'),
  # 给运行账户授权（OI=对象继承 CI=容器继承）
  @('icacls', $resolved, '/grant', "$($Account):(OI)(CI)$($Access)", '/T', '/C')
)

foreach ($c in $commands) {
  $line = ($c | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
  if ($Apply) {
    Write-Host "> $line"
    & $c[0] @($c[1..($c.Count - 1)]) | Out-Null
  } else {
    Write-Host "[演练] $line"
  }
}

if ($Apply) {
  Write-Host "`n完成。校验："
  icacls $resolved
  Write-Host "`n若 Gitea 报权限错误，请确认 -Account 是运行 WinGitServer 的用户，"
  Write-Host "并可用备份还原：icacls $resolved /restore $backupFile"
} else {
  Write-Host "`n演练结束。确认无误后加 -Apply 执行。"
}
