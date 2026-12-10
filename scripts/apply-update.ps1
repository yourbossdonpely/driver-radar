# Applies a downloaded DriverRadar update after the running app has stopped.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\apply-update.ps1 `
#     -Installer <setup.exe> -InstallDir <folder> -ResultFile <json> `
#     -WaitPid <engine pid> -ExpectVersion 2.1.2 [-LaunchExe <app.exe>]
#
# Why a separate process: the NSIS installer refuses to run while the app is
# open (it shows a dialog, or aborts when /S is used). The engine starts this
# script, answers the browser, and exits; this script then waits for the old
# process to go, closes the desktop shell, runs the installer silently, checks
# what actually landed, and writes the result as JSON. The next app start reads
# that file, so the user is told what happened instead of the app vanishing.
param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [Parameter(Mandatory = $true)][string]$InstallDir,
  [Parameter(Mandatory = $true)][string]$ResultFile,
  [int]$WaitPid = 0,
  [string]$ExpectVersion = '',
  [string]$LaunchExe = '',
  [int]$TimeoutMinutes = 10,
  [string]$FallbackArgs = ''
)

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

function Write-Result {
  param([bool]$Ok, [int]$Code, [string]$Installed, [string]$Detail)
  $payload = [ordered]@{
    ok           = $Ok
    code         = $Code
    installed    = $Installed
    installDir   = $InstallDir
    expectVersion = $ExpectVersion
    detail       = $Detail
    finishedAt   = (Get-Date).ToUniversalTime().ToString('o')
  }
  $dir = Split-Path -Parent $ResultFile
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  [System.IO.File]::WriteAllText(
    $ResultFile,
    ($payload | ConvertTo-Json -Depth 4 -Compress),
    (New-Object System.Text.UTF8Encoding($false))
  )
}

function Get-AppVersion {
  param([string]$Dir)
  $exe = Join-Path $Dir 'driver-radar-desktop.exe'
  if (-not (Test-Path -LiteralPath $exe)) { return $null }
  try {
    $v = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
    if ($v) { return ([string]$v).Trim() }
  } catch {
    # fall through to the registry
  }
  try {
    $loc = (Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\DriverRadar' -ErrorAction SilentlyContinue).InstallLocation
    if ($loc -and ((Resolve-Path -LiteralPath $loc -ErrorAction SilentlyContinue).Path -eq (Resolve-Path -LiteralPath $Dir -ErrorAction SilentlyContinue).Path)) {
      return (Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\DriverRadar' -ErrorAction SilentlyContinue).DisplayVersion
    }
  } catch {
    # no registry entry
  }
  return $null
}

try {
  # 1. Wait for the engine that started us. It exits right after its answer.
  if ($WaitPid -gt 0) {
    try { Wait-Process -Id $WaitPid -Timeout 120 -ErrorAction SilentlyContinue } catch { }
  }

  # 2. The desktop shell must not be running: NSIS's "app is running" check
  #    aborts a silent install, which is what made /S look like it did nothing.
  foreach ($name in @('driver-radar-desktop')) {
    Get-Process -Name $name -ErrorAction SilentlyContinue | ForEach-Object {
      try { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue } catch { }
    }
  }
  Start-Sleep -Milliseconds 800

  if (-not (Test-Path -LiteralPath $Installer)) {
    Write-Result -Ok $false -Code -2 -Installed $null -Detail "Installer file not found: $Installer"
    exit 0
  }

  # 3. A fresh machine has no install folder yet. NSIS /S without an existing
  #    folder (and without /D) aborted silently; create it and always pass /D.
  if (-not (Test-Path -LiteralPath $InstallDir)) {
    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  }

  # 4. Run it. /D= must be unquoted, so the command goes through cmd.exe:
  #    Start-Process would quote a /D value that contains spaces.
  $cmdLine = '"{0}" /S /D={1}' -f $Installer, $InstallDir
  if ($FallbackArgs) { $cmdLine = '"{0}" {1} /D={2}' -f $Installer, $FallbackArgs, $InstallDir }
  $proc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', $cmdLine -Wait -PassThru -WindowStyle Hidden
  $code = if ($null -ne $proc) { [int]$proc.ExitCode } else { -3 }

  Start-Sleep -Milliseconds 1500
  $installed = Get-AppVersion -Dir $InstallDir
  $versionOk = $true
  if ($ExpectVersion) { $versionOk = ($installed -eq $ExpectVersion) }
  $ok = ($code -eq 0) -and $versionOk

  $detail = ''
  if (-not $ok) {
    if ($code -ne 0) { $detail = "The installer exited with code $code." }
    else { $detail = "The installer reported success but the app folder reports version $installed instead of $ExpectVersion." }
  }

  Write-Result -Ok ([bool]$ok) -Code $code -Installed $installed -Detail $detail

  # 5. Bring the app back so the user sees the new version.
  if ($ok -and $LaunchExe -and (Test-Path -LiteralPath $LaunchExe)) {
    Start-Process -FilePath $LaunchExe -ErrorAction SilentlyContinue | Out-Null
  }
} catch {
  Write-Result -Ok $false -Code -4 -Installed $null -Detail ("The update helper failed: " + $_.Exception.Message)
  exit 0
}
