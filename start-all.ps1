param(
  [Parameter(Mandatory = $true)]
  [ValidateRange(1, 20)]
  [int]$Count,
  [string]$Distro = "Ubuntu-24.04"
)

$ErrorActionPreference = "Stop"
$full = [System.IO.Path]::GetFullPath($PSScriptRoot)
if ($full -notmatch '^([A-Za-z]):\\(.*)$') {
  throw "Windows パスを WSL に変換できません: $full"
}
$drive = $Matches[1].ToLower()
$rest = $Matches[2] -replace '\\', '/'
$repo = "/mnt/$drive/$rest"

$gcs = Get-NetTCPConnection -LocalPort 5173 -State Listen -ErrorAction SilentlyContinue
if ($gcs) {
  Write-Host "GCS は既に http://127.0.0.1:5173 で待受中"
} else {
  Write-Host "GCS  http://127.0.0.1:5173"
  Start-Process powershell -ArgumentList @("-NoExit", "-File", "$PSScriptRoot\gcs\start.ps1") -WorkingDirectory "$PSScriptRoot\gcs"
}

Write-Host "SITL とコンパニオン  count=$Count"
wsl -d $Distro -- bash -lc "cd '$repo' && exec bash sitl/start-all.sh $Count"
