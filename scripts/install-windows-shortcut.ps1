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
$protocolKey = 'HKCU:\Software\Classes\lunampv'

if ($Uninstall) {
    if (Test-Path -LiteralPath $shortcutPath) {
        Remove-Item -LiteralPath $shortcutPath -Force
        Write-Host "Removed Start Menu shortcut: $shortcutPath"
    } else {
        Write-Host "Start Menu shortcut not found: $shortcutPath"
    }
    if (Test-Path -LiteralPath $protocolKey) {
        Remove-Item -LiteralPath $protocolKey -Recurse -Force
        Write-Host "Removed lunampv:// protocol registration: $protocolKey"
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

New-Item -Path $protocolKey -Force | Out-Null
Set-ItemProperty -Path $protocolKey -Name '(Default)' -Value 'URL:LunaMPV Protocol'
New-ItemProperty -Path $protocolKey -Name 'URL Protocol' -Value '' -PropertyType String -Force | Out-Null
New-Item -Path (Join-Path $protocolKey 'DefaultIcon') -Force | Out-Null
Set-ItemProperty -Path (Join-Path $protocolKey 'DefaultIcon') -Name '(Default)' -Value "`"$exePath`",0"
New-Item -Path (Join-Path $protocolKey 'shell\open\command') -Force | Out-Null
Set-ItemProperty -Path (Join-Path $protocolKey 'shell\open\command') -Name '(Default)' -Value "`"$exePath`" `"%1`""

Write-Host "Installed Start Menu shortcut: $shortcutPath"
Write-Host "Registered lunampv:// URL protocol in HKCU"
Write-Host "Target: $exePath"
