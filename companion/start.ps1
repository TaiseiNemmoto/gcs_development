param(
  [switch]$One,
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
$arg = ""
if ($One) { $arg = "--one" }

Write-Host "companion  $repo/companion $arg"
wsl -d $Distro -- bash -lc "cd '$repo/companion' && exec bash ./start.sh $arg"
