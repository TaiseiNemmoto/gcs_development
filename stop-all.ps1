param(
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

Write-Host "SITL とコンパニオンを停止します"
wsl -d $Distro -- bash -lc "cd '$repo' && bash sitl/stop-all.sh"

$gcsRoot = [regex]::Escape($full)
$gcs = Get-CimInstance Win32_Process | Where-Object {
  $_.CommandLine -and (
    $_.CommandLine -match "$gcsRoot\\gcs\\start\.ps1" -or
    ($_.Name -match 'python' -and $_.CommandLine -match 'serve\.py' -and $_.CommandLine -match "$gcsRoot\\gcs")
  )
}
foreach ($proc in $gcs) {
  Write-Host "GCS を停止します pid=$($proc.ProcessId)"
  Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
}

$listeners = @(Get-NetTCPConnection -LocalPort 5173 -State Listen -ErrorAction SilentlyContinue)
foreach ($conn in $listeners) {
  Write-Host "GCS 待受を停止します pid=$($conn.OwningProcess)"
  Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue
}

Write-Host "停止しました"
