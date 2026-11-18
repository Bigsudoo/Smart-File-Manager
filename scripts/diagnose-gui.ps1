# GUI 启动诊断脚本（在普通 PowerShell 窗口里运行）
#
# 用法：
#   cd 'D:\folio'
#   powershell -ExecutionPolicy Bypass -File .\scripts\diagnose-gui.ps1
#
# 产出：
#   docs\engineering\gui-diagnosis.txt

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $root 'node_modules\electron\dist\electron.exe'
$mini = Join-Path $root 'smoke-mini'
$assets = Join-Path $PSScriptRoot 'diagnose-assets'
$ready = Join-Path $mini 'ready.txt'
$report = Join-Path $root 'docs\engineering\gui-diagnosis.txt'

$lines = New-Object System.Collections.Generic.List[string]
function Add-Line([string]$text) {
  $script:lines.Add($text)
  Write-Host $text
}

Add-Line "== FolioMind GUI diagnosis =="
Add-Line ("time: " + (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))
Add-Line ("session: " + $env:SESSIONNAME + "  user: " + $env:USERNAME)

$mandatoryLines = @()
try {
  $whoamiOutput = whoami /groups 2>$null
  foreach ($line in $whoamiOutput) {
    if ($line -match 'Mandatory') { $mandatoryLines += $line.Trim() }
  }
} catch {
  $mandatoryLines += ('whoami failed: ' + $_.Exception.Message)
}
Add-Line ("integrity: " + ($mandatoryLines -join ' ; '))

try {
  $ver = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
  Add-Line ("os: " + $ver.ProductName + " " + $ver.DisplayVersion + " build " + $ver.CurrentBuildNumber + "." + $ver.UBR)
} catch {
  Add-Line ("os: read failed " + $_.Exception.Message)
}

if (Test-Path $exe) {
  $f = Get-Item $exe
  Add-Line ("electron.exe bytes: " + $f.Length + "  version: " + $f.VersionInfo.FileVersion)
  Add-Line ("electron.exe sha256: " + (Get-FileHash $exe -Algorithm SHA256).Hash.ToLower())
} else {
  Add-Line "electron.exe missing"
  $lines -join "`r`n" | Set-Content -LiteralPath $report -Encoding UTF8
  exit 1
}

New-Item -ItemType Directory -Force -Path $mini | Out-Null
Copy-Item -LiteralPath (Join-Path $assets 'main.cjs') -Destination (Join-Path $mini 'main.cjs') -Force
Copy-Item -LiteralPath (Join-Path $assets 'package.json') -Destination (Join-Path $mini 'package.json') -Force

$variants = @(
  @('--no-sandbox', '--disable-gpu'),
  @('--no-sandbox', '--disable-gpu', '--single-process'),
  @('--no-sandbox', '--disable-gpu', '--in-process-gpu', '--disable-software-rasterizer'),
  @('--no-sandbox', '--disable-gpu', '--no-zygote')
)

$index = 0
foreach ($flags in $variants) {
  $index += 1
  Remove-Item $ready -Force -ErrorAction SilentlyContinue
  $arguments = @('smoke-mini') + $flags
  $proc = Start-Process -FilePath $exe -ArgumentList $arguments -WorkingDirectory $root -PassThru
  $deadline = (Get-Date).AddSeconds(12)
  while (-not (Test-Path $ready) -and (Get-Date) -lt $deadline -and -not $proc.HasExited) {
    Start-Sleep -Milliseconds 300
  }
  $ok = Test-Path $ready
  $exited = $proc.HasExited
  $code = 'still-running'
  if ($exited) { $code = $proc.ExitCode }
  if (-not $exited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
  Add-Line ("variant " + $index + " [" + ($flags -join ' ') + "] ready=" + $ok + " exited=" + $exited + " exit=" + $code)
  Start-Sleep -Milliseconds 500
}

Add-Line '-- electron.exe application errors (last 30 min) --'
$found = $false
try {
  $events = Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Id = 1000; StartTime = (Get-Date).AddMinutes(-30) } -ErrorAction Stop
  foreach ($event in $events) {
    if ($event.Message -match 'electron') {
      $found = $true
      $flat = ($event.Message -split "`r?`n" | Where-Object { $_ -match '0xc0|fault|electron' }) -join ' | '
      Add-Line ($event.TimeCreated.ToString('HH:mm:ss') + ' | ' + $flat)
    }
  }
} catch {
  Add-Line ('event log read failed: ' + $_.Exception.Message)
}
if (-not $found) { Add-Line 'none' }

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $report) | Out-Null
$lines -join "`r`n" | Set-Content -LiteralPath $report -Encoding UTF8
Write-Host ''
Write-Host ('report written: ' + $report)
