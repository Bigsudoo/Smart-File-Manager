# 目录改名后的收尾脚本
#
# 背景：Electron 在非 ASCII 路径下启动会崩（0xC0000005 / 0x80000003）。
# 项目目录改名为纯英文（例如 <项目根>）后，用这个脚本修好文档里的绝对路径、
# 重建依赖链接并重新验证。
#
# 用法（在新路径下的普通 PowerShell 窗口里）：
#   cd '<项目根>'
#   powershell -ExecutionPolicy Bypass -File .\scripts\post-move.ps1 -OldPath '<旧项目目录>'

param(
  [string]$OldPath = '<旧项目目录>'
)

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$oldPath = $OldPath

Write-Host "== 迁移收尾 =="
Write-Host ("新路径: " + $root)

# 1. 更新文档与配置里的绝对路径
$changed = 0
$extensions = @('*.md', '*.json', '*.yaml', '*.yml', '*.ps1', '*.mjs', '*.ts')
$files = Get-ChildItem -LiteralPath $root -Recurse -File -Include $extensions |
  Where-Object {
    $_.FullName -notmatch '\\node_modules\\|\\\.git\\|\\dist\\|\\\.pnpm-store\\' -and
    $_.FullName -ne $PSCommandPath
  }

foreach ($file in $files) {
  try {
    $text = [System.IO.File]::ReadAllText($file.FullName)
    if ($text.Contains($oldPath)) {
      $updated = $text.Replace($oldPath, $root)
      [System.IO.File]::WriteAllText($file.FullName, $updated, (New-Object System.Text.UTF8Encoding($false)))
      $changed += 1
      Write-Host ("  已更新: " + $file.FullName.Substring($root.Length).TrimStart('\'))
    }
  } catch {
    Write-Host ("  跳过（不可写）: " + $file.FullName)
  }
}
Write-Host ("路径引用更新: " + $changed + " 个文件")

# 2. 重装依赖，修复 pnpm 的符号链接（旧路径的链接搬过来会失效）
Write-Host '-- pnpm install --ignore-scripts --'
& pnpm install --ignore-scripts
if ($LASTEXITCODE -ne 0) { Write-Host '  依赖安装有问题，请看上面的报错' }

# 3. Electron 运行时：若 dist 被重装清掉，用缓存/本地 zip 恢复（38.8.6 基线）
$exe = Join-Path $root 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path $exe)) {
  Write-Host '-- Electron 运行时缺失，尝试用缓存恢复 --'
  $zip = 'D:\tools\electron-v38.8.6-win32-x64.zip'
  if (Test-Path $zip) {
    $dist = Join-Path $root 'node_modules\electron\dist'
    New-Item -ItemType Directory -Force -Path $dist | Out-Null
    & tar -xf $zip -C $dist
    [System.IO.File]::WriteAllText((Join-Path $root 'node_modules\electron\path.txt'), 'electron.exe')
    Write-Host '  已从本地 zip 解压'
  } else {
    Write-Host '  找不到 D:\tools\electron-v38.8.6-win32-x64.zip，请手动执行：pnpm fetch:electron 38.8.6'
  }
} else {
  Write-Host '-- Electron 运行时已存在，跳过 --'
}

# 4. 重新构建并自检
Write-Host '-- pnpm build --'
& pnpm build
Write-Host '-- pnpm preflight --'
& pnpm preflight
Write-Host '-- pnpm test --'
& pnpm test

Write-Host ''
Write-Host '完成。下一步：pnpm start'
