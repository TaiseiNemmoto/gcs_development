Set-Location $PSScriptRoot
Write-Host "GCS  http://127.0.0.1:5173"
if (Get-Command py -ErrorAction SilentlyContinue) {
  py -3 .\serve.py
} else {
  python .\serve.py
}
