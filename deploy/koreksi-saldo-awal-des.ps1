<#
  koreksi-saldo-awal-des.ps1 - koreksi data sekali jalan di PC toko (Des 2026).

  Jalankan SESUDAH update-omega.ps1 (kode commit "stok minus ditutup pembelian"
  sudah terpasang, migrasi 996 + 997 sudah jalan). Jalankan di luar jam toko,
  SEBELUM operator menginput pembelian Desember yang tertunda.

  Urutan (tidak boleh dibalik):
    1. Backup database (sebelum-koreksi-saldo-awal-*.dump)
    2. Migrasi (memastikan 996 + 997 sudah ada; tidak apa-apa kalau sudah)
    3. D3  - pindah tanggal saldo awal ke 2026-12-01   (dry-run -> konfirmasi -> eksekusi)
    4. E2  - catat & tutup stok minus lama, Royco ditahan (dry-run -> konfirmasi -> eksekusi)

  Pemakaian (dari folder repo, PowerShell):
    .\deploy\koreksi-saldo-awal-des.ps1 -MasterUser master
    .\deploy\koreksi-saldo-awal-des.ps1 -MasterUser master -DryRunOnly   # hanya lihat angka

  Setiap langkah eksekusi meminta ketik LANJUT. Jawaban lain = berhenti, tidak ada yang diubah
  oleh langkah itu. Kalau hasil akhirnya salah, pulihkan dump dari langkah 1 dengan
  deploy\restore.ps1.
#>
param(
    [Parameter(Mandatory = $true)][string]$MasterUser,
    [string]$Tanggal = '2026-12-01',
    [string[]]$Kecuali = @('2610170001'),
    [switch]$DryRunOnly
)

. "$PSScriptRoot\_common.ps1"
Set-Location $Root
Assert-Docker
if (-not (Test-Path $EnvFile)) { throw ".env tidak ditemukan di $Root" }

$ReasonD3 = "Saldo awal ditetapkan $Tanggal (keputusan 28 Des 2026)"
$ReasonE2 = 'Tutup stok minus historis (E2); Royco ditahan menunggu koreksi kemasan'

function Invoke-BackendScript {
    param([Parameter(Mandatory)][string]$Name, [string[]]$ScriptArgs)
    # Array splatting: setiap elemen jadi satu argumen (alasan yang berspasi tetap utuh).
    $all = @('exec', '-T', 'backend', 'node', "dist/scripts/$Name.js") + $ScriptArgs
    Compose @all
}

function Confirm-Step {
    param([Parameter(Mandatory)][string]$What)
    if ($DryRunOnly) {
        Write-Host "(-DryRunOnly: $What tidak dieksekusi)" -ForegroundColor Yellow
        return $false
    }
    Write-Host ''
    $answer = Read-Host "Periksa angka di atas. Ketik LANJUT untuk mengeksekusi $What"
    if ($answer -ne 'LANJUT') {
        Write-Host "Dihentikan. $What TIDAK dieksekusi." -ForegroundColor Yellow
        return $false
    }
    return $true
}

$kecualiArgs = @()
foreach ($code in $Kecuali) { $kecualiArgs += @('--kecuali', $code) }
$d3Args = @('--tanggal', $Tanggal, '--user', $MasterUser, '--reason', $ReasonD3)
$e2Args = @('--user', $MasterUser, '--reason', $ReasonE2) + $kecualiArgs

Wait-Healthy 'backend'

if (-not $DryRunOnly) {
    Write-Host "`n[1/4] Backup database..." -ForegroundColor Cyan
    & "$PSScriptRoot\backup.ps1" -Prefix 'sebelum-koreksi-saldo-awal'
}

Write-Host "`n[2/4] Migrasi (harus sudah termasuk 996 dan 997)..." -ForegroundColor Cyan
if ($DryRunOnly) {
    Compose exec -T backend node dist/database/run-migrations.js show
} else {
    Invoke-Migrations
}

Write-Host "`n[3/4] D3: pindah tanggal saldo awal ke $Tanggal - DRY-RUN" -ForegroundColor Cyan
Invoke-BackendScript 'redate-opening-balance' $d3Args
if (-not (Confirm-Step 'D3 (pindah tanggal saldo awal)')) {
    Write-Host 'Langkah E2 juga tidak dijalankan, karena E2 wajib sesudah D3.' -ForegroundColor Yellow
    exit 0
}
Invoke-BackendScript 'redate-opening-balance' ($d3Args + @('--execute'))
Write-Host 'D3 selesai.' -ForegroundColor Green

Write-Host "`n[4/4] E2: tutup stok minus lama (ditahan: $($Kecuali -join ', ')) - DRY-RUN" -ForegroundColor Cyan
Invoke-BackendScript 'settle-stock-shortfalls' $e2Args
if (-not (Confirm-Step 'E2 (tutup stok minus)')) { exit 0 }
Invoke-BackendScript 'settle-stock-shortfalls' ($e2Args + @('--execute'))
Write-Host 'E2 selesai.' -ForegroundColor Green

Write-Host "`nCek ulang (dry-run kedua, harus 0 kekurangan baru):" -ForegroundColor Cyan
Invoke-BackendScript 'settle-stock-shortfalls' $e2Args

Write-Host "`nSELESAI. Simpan output layar ini (screenshot / salin) untuk dicocokkan." -ForegroundColor Green
Write-Host 'Royco masih ditahan: jalankan E2 lagi tanpa -Kecuali sesudah koreksi kemasan (D1).'
