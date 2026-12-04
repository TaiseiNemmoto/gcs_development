param(
  [Parameter(Mandatory = $true)]
  [ValidateRange(1, 20)]
  [int]$Count,
  [string]$Distro = "Ubuntu-24.04"
)

$ErrorActionPreference = "Stop"
$repoWin = Split-Path $PSScriptRoot -Parent
$full = [System.IO.Path]::GetFullPath($repoWin)
if ($full -notmatch '^([A-Za-z]):\\(.*)$') {
  throw "Windows パスを WSL に変換できません: $full"
}
$drive = $Matches[1].ToLower()
$rest = $Matches[2] -replace '\\', '/'
$repo = "/mnt/$drive/$rest"

Write-Host "SITL  count=$Count  $repo/sitl"
wsl -d $Distro -- bash -lc "cd '$repo' && exec bash sitl/start.sh $Count"
