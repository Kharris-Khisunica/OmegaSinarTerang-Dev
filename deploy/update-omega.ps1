<#
  update-omega.ps1 - update aplikasi Omega di PC operator (build di PC ini).

  Simpan di: <repo>\deploy\update-omega.ps1

  Pemakaian (dari folder repo, PowerShell):
    .\deploy\update-omega.ps1 -Version hotfix-tukar
    .\deploy\update-omega.ps1 -Version 1.4.0 -BuildFrontend   # kalau frontend ikut berubah
    .\deploy\update-omega.ps1 -Version 1.4.1 -SkipPull        # kode sudah di-pull manual

  Urutan: cek -> git pull -> backup -> build -> ganti APP_VERSION -> up -d
          -> migrasi -> health check. Kalau gagal sebelum migrasi selesai,
          APP_VERSION dikembalikan otomatis ke versi lama.
#>
param(
    [Parameter(Mandatory = $true)][string]$Version,
    [switch]$BuildFrontend,
    [switch]$SkipPull
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root
$Compose = @('--env-file', '.env', '-f', 'docker-compose.prod.yml')

function Run([scriptblock]$cmd, [string]$what) {
    & $cmd
    if ($LASTEXITCODE -ne 0) { throw "Gagal: $what (exit code $LASTEXITCODE)" }
}

function Set-AppVersion([string]$v) {
    (Get-Content .env) -replace '^APP_VERSION=.*', "APP_VERSION=$v" |
        Set-Content -Encoding ascii .env
}

function Get-Health {
    try {
        $code = & curl.exe -s -o NUL -w "%{http_code}" http://localhost/api/health
        return $code
    } catch { return '000' }
}

if (-not (Test-Path .env)) { throw ".env tidak ditemukan di $Root" }
if ($Version -notmatch '^[A-Za-z0-9._-]+$') { throw "Versi hanya boleh huruf, angka, titik, minus, underscore." }

$old = ((Select-String -Path .env -Pattern '^APP_VERSION=').Line -split '=', 2)[1].Trim()
if ($old -eq $Version) { throw "APP_VERSION sudah $Version. Pakai nomor versi baru." }
Write-Host "Versi sekarang: $old  ->  baru: $Version" -ForegroundColor Cyan

# 1. Kode terbaru
if (-not $SkipPull) {
    if (git status --porcelain) {
        Write-Warning "Ada perubahan lokal yang belum di-commit di repo:"
        git status --short
        throw "Bereskan dulu perubahan lokal (commit/stash), atau pakai -SkipPull."
    }
    Run { git pull } "git pull"
}
git log --oneline -3

# 2. Backup (wajib sukses; backup.ps1 akan melempar error kalau gagal)
Write-Host "`n[1/5] Backup database..." -ForegroundColor Cyan
& "$PSScriptRoot\backup.ps1" -Prefix "sebelum-update-$Version"

# 3. Build
Write-Host "`n[2/5] Build image backend..." -ForegroundColor Cyan
Run { docker build -t "omega-backend:$Version" ./backend } "docker build backend"

if ($BuildFrontend) {
    Write-Host "Build image frontend..." -ForegroundColor Cyan
    Run { docker build -t "omega-frontend:$Version" ./frontend } "docker build frontend"
} else {
    Run { docker tag "omega-frontend:$old" "omega-frontend:$Version" } "docker tag frontend"
}

# 4. Pindah versi
Write-Host "`n[3/5] Ganti versi dan jalankan..." -ForegroundColor Cyan
Set-AppVersion $Version
try {
    Run { docker compose @Compose up -d } "docker compose up"

    # tunggu backend siap (maks 90 detik)
    $ok = $false
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Seconds 3
        if ((Get-Health) -eq '200') { $ok = $true; break }
    }
    if (-not $ok) { throw "Health check /api/health tidak 200 setelah 90 detik." }

    # 5. Migrasi
    Write-Host "`n[4/5] Migrasi database..." -ForegroundColor Cyan
    Run { docker compose -f docker-compose.prod.yml exec -T backend node dist/database/run-migrations.js run } "migrasi"
}
catch {
    Write-Host "`nGAGAL: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host "Mengembalikan APP_VERSION ke $old ..." -ForegroundColor Yellow
    Set-AppVersion $old
    docker compose @Compose up -d
    Write-Host "Aplikasi dikembalikan ke versi $old." -ForegroundColor Yellow
    Write-Host "Kalau migrasi sempat berjalan sebagian, pulihkan database dari dump 'sebelum-update-$Version' dengan deploy\restore.ps1." -ForegroundColor Yellow
    exit 1
}

# 6. Cek akhir
Write-Host "`n[5/5] Cek akhir..." -ForegroundColor Cyan
docker compose -f docker-compose.prod.yml ps
$h = Get-Health
if ($h -ne '200') {
    Write-Warning "Health check mengembalikan $h. Cek: docker compose -f docker-compose.prod.yml logs --tail 80 backend"
    exit 1
}
Write-Host "`nSELESAI. Versi aktif: $Version (health 200)." -ForegroundColor Green
Write-Host "Rollback kode saja: ubah APP_VERSION di .env ke $old lalu 'docker compose --env-file .env -f docker-compose.prod.yml up -d'."
