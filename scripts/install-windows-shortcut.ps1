# LunaMPV Windows Start Menu Shortcut Installer
# Creates %APPDATA%\Microsoft\Windows\Start Menu\Programs\LunaMPV.lnk
# so Windows Start Menu and launcher tools index the portable installation.

param(
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$exePath = Join-Path $scriptDir 'lunampv.exe'
$programsDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
$shortcutPath = Join-Path $programsDir 'LunaMPV.lnk'

if ($Uninstall) {
    if (Test-Path -LiteralPath $shortcutPath) {
        Remove-Item -LiteralPath $shortcutPath -Force
        Write-Host "Removed Start Menu shortcut: $shortcutPath"
    } else {
        Write-Host "Start Menu shortcut not found: $shortcutPath"
    }
    exit 0
}

if (-not (Test-Path -LiteralPath $exePath)) {
    throw "lunampv.exe was not found next to this script ($exePath). Run this script from the extracted LunaMPV folder."
}

if (-not (Test-Path -LiteralPath $programsDir)) {
    New-Item -ItemType Directory -Force -Path $programsDir | Out-Null
}

$wsh = New-Object -ComObject WScript.Shell
$shortcut = $wsh.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $exePath
$shortcut.WorkingDirectory = $scriptDir
$shortcut.IconLocation = "$exePath,0"
$shortcut.Description = 'LunaMPV - Lightweight cross-platform desktop video player'
$shortcut.Save()

Write-Host "Installed Start Menu shortcut: $shortcutPath"
Write-Host "Target: $exePath"
