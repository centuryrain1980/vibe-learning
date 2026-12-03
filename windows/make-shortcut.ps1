# 在桌面上放两个快捷方式：双击「Vibe Learning」就能打开，双击「关闭 Vibe Learning」能关掉服务。
# 用法：右键这个文件 →「使用 PowerShell 运行」；或者在终端里：powershell -ExecutionPolicy Bypass -File windows\make-shortcut.ps1
$ErrorActionPreference = 'Stop'
$app = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$desktop = [Environment]::GetFolderPath('Desktop')

# 找 node（图标和运行都要用）
$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) {
  foreach ($c in @("$env:LOCALAPPDATA\Programs\nodejs\node.exe", "$env:ProgramFiles\nodejs\node.exe")) {
    if (Test-Path $c) { $node = $c; break }
  }
}
if (-not $node) { Write-Host '找不到 Node，先装好 Node 18 或更新的版本。' -ForegroundColor Red; exit 1 }

$ws = New-Object -ComObject WScript.Shell
function Set-Shortcut($file, $target, $desc) {
  $p = Join-Path $desktop $file
  $s = $ws.CreateShortcut($p)
  $s.TargetPath = $target
  $s.WorkingDirectory = $app
  $s.IconLocation = "$node,0"
  $s.Description = $desc
  $s.Save()
  Write-Host ("  做好了：{0}" -f $p)
}

Write-Host '在桌面上放快捷方式：'
Set-Shortcut 'Vibe Learning.lnk' (Join-Path $app 'windows\launch.cmd') '打开 Vibe Learning'
Set-Shortcut '关闭 Vibe Learning.lnk' (Join-Path $app 'windows\stop.cmd') '关掉 Vibe Learning 的本机服务'
Write-Host ''
Write-Host '以后双击桌面上「Vibe Learning」就能打开，不用再敲命令。'
