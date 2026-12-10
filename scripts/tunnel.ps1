$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$bin = Join-Path $root 'tools'
New-Item -ItemType Directory -Force $bin | Out-Null
$exe = Join-Path $bin 'cloudflared.exe'

if (-not (Test-Path $exe)) {
  Write-Host 'Downloading cloudflared...'
  curl.exe -L --retry 3 -o $exe 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
}

$port = if ($env:PORT) { $env:PORT } else { '8787' }

Write-Host ''
Write-Host "  Starting a free Cloudflare quick tunnel for http://localhost:$port" -ForegroundColor Cyan
Write-Host '  A public address like https://something.trycloudflare.com will appear below.' -ForegroundColor Cyan
Write-Host '  Paste it into the app: Profile -> Server.' -ForegroundColor Cyan
Write-Host ''

& $exe tunnel --url "http://127.0.0.1:$port" --no-autoupdate
