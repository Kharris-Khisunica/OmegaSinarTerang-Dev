# CLAUDE.md — Konteks Permanen Proyek

> Letakkan file ini di **root repo**. Claude Code membacanya otomatis setiap sesi.
> Tujuannya: prompt harian bisa pendek karena aturan main sudah ada di sini.
>
> **Versi 3 — 29 Juli 2026.** Menggantikan v2. Perubahan dari v2:
> **posting dipisahkan dari pelaporan** (§0),
> penomoran hari digeser (§1), kode faktur pembelian diseragamkan jadi `B1` (§3),
> kode status step-up ditetapkan **412** (§2.13), mekanisme **closing & saldo awal periode**
> ditambahkan (§2.15 + §4), Sales Order dikeluarkan dari kunci cetak (§2.16),
> rujukan silang §2.10 diperbaiki, dan akun COA disesuaikan (§3).
>
> **Peta penomoran hari lama → baru ada di `PROGRESS.md` §0.1.** Setiap penyebutan
> "Hari N" di file ini memakai penomoran v3.

---

## 0. Batas MVP: Posting Jalan, Pelaporan Menyusul

**Keputusan 29 Juli 2026.** Jurnal tetap ditulis di detik yang sama dengan transaksi —
itu tidak bisa ditunda, karena `unit_cost_fifo`, alokasi diskon, dan PPN masukan per baris
hanya bisa direkam saat kejadiannya. Yang ditunda adalah hal-hal yang sekadar **membaca**
data tersimpan; biayanya sama saja dikerjakan sekarang atau bulan depan.

**Aturan pemisahnya:** apa pun yang harus **direkam saat transaksi terjadi** tidak boleh
ditunda. Apa pun yang hanya **membaca** data yang sudah tersimpan, boleh.

| Ditunda ke pasca-MVP | Bekas hari | Tenggat sebenarnya |
|---|---|---|
| Tutup bulan + closing + buka kembali (§2.15) | 23A | sebelum 1 Nov (tutup bulan Oktober) |
| ~~Laporan penjualan, piutang, hutang~~ **un-postponed 03 Sep 2026, dikerjakan Hari 30** — belum dikonfirmasi ke klien, `PROGRESS.md` §1 | 30 | bulan pertama operasi |
| ~~Laporan biaya operasional~~ **un-postponed 05 Sep 2026, dikerjakan Hari 32A** — belum dikonfirmasi ke klien, `PROGRESS.md` §1/§3 | 32A (bekas 31) | bulan pertama operasi (cut-over 1 Okt) |
| Layar Jurnal Manual (mesinnya tetap dibangun) | 12 | tidak mendesak |

**Yang tetap dibangun dan tidak boleh ikut ditunda:** seluruh posting jurnal · 5 invarian ·
validator **backdate 2 hari** (kecuali Biaya Operasional & Pindah Buku Kas: **7 hari**,
lihat §3 "Biaya Operasional", keputusan klien 05 Sep — modul lain tetap 2 hari karena
menyentuh FIFO/stok) · laporan stok & barang titipan · rekap kas harian ·
Laporan Kontinuitas Nomor Dokumen · saldo awal.

Bentuk `PeriodLockValidator` (§2.9) tetap dibuat sebagai **satu titik masuk**, hanya saja
untuk MVP ia baru memeriksa backdate. Pemeriksaan periode tertutup menyusul ke tempat yang
sudah disediakan — jangan menyebar pemeriksaan tanggal ke tiap modul, atau menambahkannya
nanti berarti menyentuh semua modul lagi.

---

## 1. Identitas Proyek

Website operasional FMCG B2B grosir. Solo developer, **37 hari + 2 hari sisipan**
(27 Jul – 30 Agu 2026), cut-over **1 Oktober 2026 tanpa periode paralel**
*(rencana awal 1 September; diperbarui 6 Nov 2026 atas keputusan user)*.

Hari 7–9 adalah **rework** hasil revisi klien 28–29 Juli; seluruh hari sesudahnya bergeser +3
dari plan v2. Margin jadwal sekarang **nol** — buffer dan daftar potong sudah habis terpakai.

**Volume sebenarnya: ±330 faktur penjualan per bulan, 11–12 per hari kerja.**
Angka ini diverifikasi dari penomoran faktur sistem lama dan dikonfirmasi klien.
(v1 mengasumsikan 50–100/hari — asumsi itu salah dan sudah dicabut. Beberapa keputusan
di v1 dibangun di atas angka lama; lihat §8.)

Pola beban: burst — ±10 input dalam 20 menit, lalu jeda 1–2 jam.

Satu toko (`RM01`). Kemungkinan cabang kedua ada, **tapi di luar scope**:
identitas toko hidup di `settings`, tidak di-hardcode. Tidak ada `store_id` di tabel
transaksi. Cabang kedua = proyek terpisah berskala minggu, bukan setelan.

**Stack (jangan diganti tanpa diminta):**

| Lapis | Teknologi |
|---|---|
| Backend | NestJS (modular), TypeORM, PostgreSQL + `pgcrypto` |
| Frontend | Nuxt 3, Nuxt UI, Pinia/composables |
| Export | ExcelJS + PDFKit (A4) — **PDF di-un-cut 05 Sep 2026**, lihat §8 |
| Auth | JWT access + refresh (1 hari), bcrypt |
| Deploy | PC operator (Windows) merangkap server, **tanpa Docker** — Postgres native + NestJS sebagai Windows service + nginx untuk frontend statis |

**Role:** `MASTER`, `SUPERVISOR`, `OPERATOR`.

**Dua saluran penjualan** (field eksplisit di faktur, bukan disimpulkan):

| | `PENGIRIMAN` | `TOKO` |
|---|---|---|
| Sales Order | **Wajib** | Tidak perlu |
| Surat jalan | Ya | Tidak |
| Nota | Dibawa sopir untuk menagih | Diserahkan di tempat |

---

## 2. Aturan Arsitektur yang Tidak Boleh Dilanggar

1. **Tidak ada hard-delete.** Semua pembatalan lewat VOID + jurnal pembalik.
2. **Jurnal pembalik bertanggal hari ini**, bukan tanggal dokumen asli.
   Konsekuensi yang disengaja: mem-VOID dokumen lama **tidak pernah mengubah angka
   bulan yang sudah ditutup**. Ini yang membuat §2.15 aman.

   ⚠️ **Satu pengecualian tertulis, khusus jalur Revisi-di-Tempat (§2.16a, paket R6,
   keputusan K2).** `DocumentReviseService.revise()` membalik jurnal + stok LAMA **dan**
   memposting ulang yang BARU bertanggal **dokumen asli**, bukan hari ini — supaya
   koreksi salah harga/pelanggan faktur kemarin tetap tercatat di hari kemarin (rekap
   kas harian & laporan penjualan tetap cocok dengan nota fisik). **VOID sendiri
   (`VoidEngineService`) TIDAK berubah** dan tetap bertanggal hari ini seperti di atas —
   dua jalur, dua aturan tanggal, JANGAN diseragamkan. Jendela revisi mengikuti batas
   backdate 2 hari (§2.9) — faktur yang sudah keluar dari jendela itu tidak bisa
   direvisi lagi, jalan keluarnya VOID + faktur baru (yang jurnal pembaliknya tetap
   bertanggal hari ini, jadi tidak pernah menyentuh bulan yang sudah ditutup).
3. **Semua transaksi yang menyentuh stok + jurnal wajib dalam satu DB transaction.**
   Gagal di tengah = rollback penuh. Tidak ada state setengah jadi.
4. **Nomor dokumen** hanya boleh dari `DocumentCounterService.getNextNumber()`
   (`SELECT ... FOR UPDATE` di dalam transaction pemanggil). Dilarang `CREATE SEQUENCE`
   kecuali `supplier_code_seq` yang memang tidak reset bulanan.

   **Format: `KODE/{settings.store_code}-YYMMXXXX`** → `JL/RM01-26090001`
   Reset tiap bulan. `XXXX` 4 digit. Segmen toko dari `settings`, **tidak di-hardcode**.

   | Dokumen | Kode | Sumber |
   |---|---|---|
   | Faktur Penjualan | `JL` | sistem nyata |
   | Faktur Pembelian | `B1` | sistem nyata |
   | Mutasi Gudang | `GD` | sistem nyata |
   | Sales Order | `SO` | plan |
   | Surat Jalan | `SJ` | plan |
   | Retur Penjualan | `RJ` | plan |
   | Retur Pembelian | `RB` | plan |
   | Penerimaan Kas | `PAY` | plan |
   | Pengeluaran Kas (pembayaran hutang) | `PH` | 31 Des 2026, deret sendiri; `source_type` jurnal tetap `PAYMENT` |
   | Jurnal Manual | `JE` | plan |
   | Barter Barang (dulu Kompensasi Hutang-Piutang) | `KP` | 12 Des 2026 (§3 "Lain-lain") |

   **Nomor tidak boleh hilang.** Karena counter berupa tabel di dalam transaction
   pemanggil, rollback ikut mengembalikan nomor — tidak ada lubang dari transaksi gagal.
   Dokumen batal **selalu** VOID, tidak pernah dihapus. Wajib ada
   **Laporan Kontinuitas Nomor Dokumen** per jenis per periode yang menampilkan setiap
   nomor dari 0001 sampai terakhir terbit, statusnya, dan justifikasi VOID-nya.
5. **Setiap perubahan stok wajib lewat `StockRecorderService`.** Dilarang UPDATE langsung
   ke `product_stock_balance` dari modul lain.
6. **Setiap jurnal wajib lewat `JournalPosterService`** dengan 6 validasi:
   minimal 2 baris · satu sisi > 0 (`CHECK ((debit_amount > 0) <> (credit_amount > 0))`) ·
   `SUM(debit) = SUM(credit)` · akun aktif · nomor entry terisi · **akun `is_postable = true`**
   (header Grup/Kategori tidak bisa dijurnal — Hari 17A, `docs/COA_USULAN.md` §7.3).
7. **FIFO** pakai `SELECT ... FOR UPDATE` pada `stock_cost_lots` urut `lot_date` tertua.
   `lot_date` = **tanggal terima barang** (`receipt_date`), bukan tanggal invoice.
8. **Stok minus diizinkan**, bukan ditolak. Response mengandung `stockWarning`.
   Cost fallback = `unit_cost` lot terakhir **yang `unit_cost > 0`** — lot bonus berharga nol
   wajib dilewati (§3 Bonus). Satu fungsi bersama `getLatestCostBasis()` melayani ini dan §2.17.
9. **Backdate maksimum 2 hari.** Lebih dari itu → 400.
   Nanti ditambah: tidak boleh masuk ke bulan yang sudah ditutup (§2.15, **pasca-MVP**).
   Kedua pemeriksaan hidup di **satu validator bersama** (`PeriodLockValidator`) yang
   dipanggil semua modul transaksi. Untuk MVP validator itu baru memeriksa backdate,
   **tapi bentuknya tetap satu titik masuk** supaya pemeriksaan periode tinggal diselipkan.
10. **Tidak ada pembulatan di dokumen mana pun.** `total_amount` = nilai eksak sampai rupiah.
    Selisih diselesaikan saat alokasi pembayaran (**§2.18**), bukan saat dokumen dibuat.
    *(v1 mewajibkan pembulatan ke kelipatan 100 dengan akun Pendapatan Pembulatan.
    Klien tidak pernah memakainya. Aturan itu dicabut, akunnya tidak dibuat.)*
11. **PPN Keluaran dormant** — `settings.company_is_pkp = false` → PPN keluaran selalu 0,
    tidak peduli produknya BKP atau pelanggannya PKP.

    **PPN Masukan tidak pernah dormant.** Selama `supplier.is_pkp = true` dan
    `product.is_bkp = true`, PPN masukan tetap dibayar ke supplier:
    - `company_is_pkp = false` → PPN masukan **masuk ke `stock_cost_lots.unit_cost`**
      (tidak dapat dikreditkan, jadi bagian biaya perolehan)
    - `company_is_pkp = true` → PPN masukan masuk akun PPN Masukan, harga pokok = DPP

    Tarif dari tabel `tax_rates` (`effective_from`/`effective_to`) — **bukan** dari master
    produk dan bukan dari config.
12. **`audit_logs`**: strip `password`, `password_hash`, `token`, `refresh_token` dari
    `before_data`/`after_data` sebelum disimpan.
13. **VOID oleh Operator wajib lewat `authorization_requests`** (step-up, TTL 15 menit,
    `expires_at` dicek saat eksekusi, bukan hanya saat approve).
    **Kode status step-up = `412`**, baik dari guard maupun dari
    `StepUpService.requireApproval()` di dalam service. Satu kode, satu jalur penanganan
    di frontend. *(Implementasi Hari 5 memakai `428`; diseragamkan di Hari 9.)*
14. **Uang** disimpan `NUMERIC(16,2)`, **harga pokok** `NUMERIC(16,4)`,
    **qty** `NUMERIC(16,4)` dalam base unit. Dilarang `float`.
15. **Tutup bulan — ⏸ PASCA-MVP (ditunda 29 Juli).** Bulan pertama yang perlu ditutup adalah
    Oktober, sekitar 1 November — sebulan setelah cut-over. Aturan di bawah tetap
    mengikat saat dikerjakan nanti; jangan dirancang ulang dari nol.

    Ditutup oleh **MASTER**.

    **Yang diblokir** untuk dokumen bulan tertutup: edit · VOID · transaksi baru bertanggal
    di dalamnya. Koreksi jalannya lewat Retur Penjualan / Retur Pembelian — dan itu memang
    akuntansi yang benar, karena barang yang kembali di bulan berikutnya adalah peristiwa
    bulan berikutnya.

    **Yang TIDAK diblokir** — dan ini wajib, bukan kelonggaran: **pembayaran, retur, dan
    alokasi bertanggal hari ini yang menunjuk faktur bulan tertutup.** Faktur kredit hampir
    selalu ditagih setelah bulannya ditutup; kalau ini ikut diblokir, tidak ada satu pun
    piutang bulan lalu yang bisa ditagih. Memperbarui `paid_amount`/sisa tagihan faktur lama
    adalah perubahan **status sub-ledger**, bukan pengubahan dokumen, dan jurnalnya
    bertanggal hari ini.

    **Closing & saldo awal periode.** Saat bulan ditutup:
    - **Akun laba-rugi ditutup** — saldonya **tidak** terbawa ke bulan berikutnya.
    - **Akun neraca**: saldo akhir bulan ini **menjadi saldo awal bulan berikutnya**.
      Buku besar per akun dibuka dengan baris **Saldo Awal** di posisi normalnya, lalu diikuti
      transaksi bulan berjalan.
    - Contoh baku dari klien: piutang pelanggan A Rp 5 jt tanggal 29 belum dibayar →
      di neraca tanggal 31 muncul **saldo akhir Rp 5 jt di kredit** sebagai penyeimbang →
      tanggal 1 bulan berikutnya buku besar AR dibuka dengan **saldo awal Rp 5 jt di debit** →
      saat A membayar, muncul **Rp 5 jt di kredit**.
    - ⚠️ **PR terbuka:** apakah baris Saldo Awal / Saldo Akhir itu **jurnal sungguhan**
      (ada `journal_entries` penutup & pembuka tiap bulan) atau **konstruksi tampilan**
      buku besar per periode. Keduanya menghasilkan laporan yang sama tapi skema dan
      invarian testnya berbeda. **Berhenti dan tanya sebelum mengerjakan Hari 23A.**

    **Buka kembali**: MASTER boleh membuka bulan mana pun, **wajib mengisi alasan**,
    tercatat di `audit_logs`, dan bulan yang pernah dibuka diberi penanda permanen di
    daftar periode. Layar wajib memperingatkan bahwa laporan yang sudah diserahkan bisa berubah.

16. **Kunci cetak.** Berlaku untuk **8 dokumen**: `JL`, `B1`, `GD`, `SJ`, `RJ`, `RB`, `PAY`/`PH`,
    `KP` *(Barter Barang, ditambah 12 Des 2026)*.
    **Sales Order (`SO`) tidak ikut** — keputusan 29 Juli. SO bukan dokumen yang mengikat
    uang atau stok.

    Tiga sumbu status yang **tidak boleh dicampur**:

    | Sumbu | Nilai |
    |---|---|
    | `posting_status` | `POSTED` → `VOIDED` |
    | `print_status` | `NOT_PRINTED` → `PRINTED` → `PRINT_CANCELLED` |
    | `review_status` | `BELUM_DICEK` → `DISETUJUI` / `BERMASALAH` |

    - **Cetak ulang identik**: bebas, tanpa izin. `print_count++`, tercatat di `audit_logs`.
    - **Edit atau VOID setelah dicetak**: wajib batal cetak dulu.
      **Satu permintaan, satu persetujuan**, dengan niat dideklarasikan di depan:
      `actionType: UNLOCK_PRINT`, `intent: EDIT | VOID`, `reason` wajib.
      Token yang disetujui untuk `VOID` **hanya** bisa dipakai untuk VOID.
    - Nota hasil revisi wajib mencantumkan **nomor revisi**.
    - Dokumen ber-status `VOIDED` **boleh dicetak ulang dengan tanda VOID** untuk arsip.
    - **Pengecualian: status kirim Surat Jalan** (`delivery_status`) **bebas kunci cetak**
      *(keputusan 6 Okt 2026, `need_fixing.md` #18 — belum dikonfirmasi ulang ke klien,
      pola sama Payment §2.12)*. SJ selalu dicetak sebelum sopir berangkat, jadi tanpa
      pengecualian ini setiap update status butuh approval. Status kirim adalah status
      sub-ledger, bukan isi lembar (pola sama `paid_amount` faktur, §2.15): `print_status`
      dan `revision_number` tidak berubah, jejaknya di `audit_logs`. **VOID SJ tetap
      ikut kunci cetak** + `VOID_DOCUMENT` untuk Operator (§2.13), dan karena SJ tanpa
      jurnal/stok, VOID-nya tidak lewat `VoidEngineService`.
    - **Pengecualian kedua: daftar pekerja Surat Jalan** (`delivery_order_workers`,
      `PATCH /delivery-orders/:id/workers`) **bebas kunci cetak** *(keputusan 17 Okt 2026,
      revisi akhir klien sebelum deploy — Hari 44, belum dikonfirmasi ulang ke klien)*.
      Pola sama status kirim: `print_status`/`revision_number` tidak berubah, jejak di
      `audit_logs`. Pekerja **tercetak** di lembar SJ, jadi lembar lama bisa berbeda dari
      data sesudah diubah — disengaja, bukan bug.

16a. **Revisi-di-tempat Faktur Penjualan & Pembelian** (paket R6, `docs/RENCANA_REVISI_TESTING_KLIEN.md`
    §2A K1-K4 — **belum dikonfirmasi ulang ke klien**, pola sama Payment §2.12).
    Alternatif VOID+faktur-baru untuk 80–90% kesalahan lapangan (salah harga/pelanggan),
    lewat `DocumentReviseService` (`src/core/document-revise/`) + endpoint
    `PATCH /sales-invoices/:id/revise` dan `PATCH /purchase-invoices/:id/revise`:
    - **Nomor dokumen tetap**, `revision_number++`. Jurnal+stok LAMA dibalik lalu
      diposting ulang di SATU transaction, **bertanggal dokumen asli** (poin 2 di atas,
      pengecualian K2) — bukan VOID (yang tetap bertanggal hari ini).
    - **Jendela = batas backdate 2 hari** (§2.9). Lewat dari itu → 400, pesannya
      menyebut jalan keluar (VOID + faktur baru), bukan cuma menolak.
    - **Gerbang otorisasi PAKAI YANG SUDAH ADA** (K4) — tidak ada `ActionType` baru:
      `NOT_PRINTED` → bebas; `PRINTED` → `UNLOCK_PRINT` + `intent: EDIT` (poin 16 di
      atas); harga hasil revisi di bawah harga pokok → `SELL_BELOW_COST` (poin 17,
      **dievaluasi ulang**, bukan hanya saat create — kalau tidak, revisi jadi pintu
      belakang melewati kontrol itu).
    - Faktur pembelian yang barangnya **sudah terjual sebagian** tidak bisa direvisi
      (`StockRecorderService.assertLotsUnconsumed`, batas yang sama dengan VOID) — jalan
      keluarnya Retur Pembelian. Faktur penjualan yang **sudah punya Retur
      Penjualan** juga tidak bisa direvisi (baris lama dirujuk FK sungguhan dari
      `sales_return_lines`) — jalan keluarnya VOID + faktur baru.
    - **Faktur yang sudah punya Surat Jalan: hanya harga** *(keputusan user 30 Des 2026,
      belum dikonfirmasi ulang ke klien)*. Pelanggan sering menawar saat barang turun,
      sesudah SJ dicetak. Harga/diskon faktur (+ termin, salesman) boleh direvisi; barang,
      qty, satuan, pelanggan, tanggal, saluran, dan SO wajib sama, alasan wajib diisi.
      Baris faktur di-UPDATE di tempat (id tetap, FK `delivery_order_lines` aman) dan
      **stok/HPP tidak disentuh** (`DocumentReviseService` `keepStock`) — hanya jurnal
      dibalik + diposting ulang. Kunci cetak & `SELL_BELOW_COST` tetap berlaku. Ditolak
      kalau total baru < yang sudah dibayar. TOTAL FAKTUR di SJ yang sudah tercetak bisa
      berbeda — disengaja. SJ yang sudah VOID tetap dihitung "punya SJ".
    - **Retur Penjualan & Retur Pembelian** memakai mesin yang sama sejak 6 Okt 2026
      (`need_fixing.md` #19): `PATCH /sales-returns/:id/revise` & `/purchase-returns/:id/
      revise`. Faktur asal (RJ) / supplier (RB) **tidak bisa diganti** — jalan keluarnya
      VOID + retur baru. RJ yang barang Bad Stock-nya sudah keluar (diretur ke supplier/
      dipindah) tidak bisa direvisi maupun di-VOID. VOID retur: pola dua gerbang Faktur.
    - **Batch Pembayaran (`PAY`/`PH`)** memakai mesin yang sama sejak 9 Des 2026 *(keputusan
      user, belum dikonfirmasi ulang ke klien)*: `PATCH /payments/:id/revise`. Tanggal,
      catatan, baris faktur, metode, dan tanda lunas boleh diganti; **arah (Penerimaan/
      Pengeluaran) tidak** — jalan keluarnya VOID + entri baru. `CASH_OUTFLOW` dievaluasi
      ulang atas nominal baru. Baris `payments`/`payment_methods` lama ditulis ulang dalam
      satu event revisi, tanda selisih (§2.18) dihitung ulang dari baris baru.
    - **Barter Barang (`KP`)** memakai mesin yang sama sejak 31 Des 2026 *(keputusan user, belum
      dikonfirmasi ulang ke klien)*: `PATCH /compensations/:id/revise`. Tanggal, pelanggan, supplier,
      faktur, nilai, dan keterangan semuanya boleh diganti (tidak ada dokumen turunan); stok tidak
      disentuh. Sisa faktur dihitung ulang tanpa barter lama.
    - `stock_cost_lots.movement_id` (migration `AddMovementIdToStockCostLots`) mengunci
      satu lot ke movement `recordIn()` PERSIS yang membentuknya — **wajib**, supaya lot
      dari posting LAMA (sudah dibalik revisi sebelumnya) tidak pernah salah terbaca
      sebagai "barang sudah terjual" oleh `reverseIn()`/`assertLotsUnconsumed()` begitu
      dokumen yang sama posting ulang produk yang sama lebih dari sekali.
17. **Jual di bawah harga pokok wajib otorisasi.**
    Batas = `unit_cost` **lot terbaru yang `unit_cost > 0`** (urut `lot_date` terbaru)
    × angka konversi ke satuan baris. **Lot bonus berharga nol wajib dilewati** — kalau tidak,
    batasnya jadi nol dan kontrol ini berhenti bekerja tanpa error apa pun. Dibandingkan terhadap **harga bersih setelah diskon**, bukan harga kotor.
    Nilai batasnya **tidak ditampilkan** ke operator — hanya menghadang saat dilanggar.
    *(12 Des 2026, feedback testing #7: Master Produk menampilkan kolom Harga Pokok — nilai
    yang sama, per satuan terbesar — **hanya untuk MASTER/SUPERVISOR**; `GET /products
    ?includeCost=true` diabaikan backend untuk OPERATOR.)*
    Produk yang belum pernah dibeli (belum ada lot) → tidak ada batas, jangan error.
    Jenis aksi `SELL_BELOW_COST`, **satu permintaan per faktur** yang memuat semua baris
    yang melanggar — bukan satu permintaan per baris.
18. **Selisih pembayaran.** Muncul hanya saat operator menyatakan faktur **lunas**;
    pembayaran sebagian bukan selisih. Semua kasus masuk **satu akun `Selisih Pembayaran`**,
    dipakai dua arah. Selisih di atas **Rp 10.000** otomatis **ditandai** di layar
    pengecekan supervisor (tidak diblokir, tidak minta step-up).
19. **`authorization_requests` wajib membawa konteks dan mengikat aksi.**
    Kolom `payload` (JSONB) + `context_summary` (teks). Saat eksekusi, `consumeApproval`
    **memvalidasi ulang bahwa body request cocok dengan payload yang disetujui**.
    Tanpa ini, approval Rp 1 juta bisa dipakai untuk mengeksekusi Rp 100 juta.

---

## 3. Aturan Data Penting

**Produk**
- Kode produk = **barcode** format `YYMMDDXXXX` (contoh `2401200001` = 20 Jan 2024, produk ke-1).
  Diinput manual operator; kalau kosong, dibangkitkan otomatis. **Unik**, dan **dikunci
  setelah produk dipakai di transaksi pertama** — kode itu sudah tercetak di nota yang beredar.
  Tidak ada kode berjenjang, **tidak ada master kategori** (kategori diwakili merek).
- **`products.is_bkp`** ADA (boolean). Menentukan apakah PPN masukan dihitung (§2.11).
  *(v1 menyatakan `products.tax_status` tidak ada — itu keliru dan sudah dicabut.)*
- Nama tersusun dari **Merek** (master) + Keterangan + Kemasan + Ukuran + **UoM** (master).
  Contoh: `Bendera Putih Sachet 37 gr`. Simpan keempat bagiannya **plus** kolom
  `display_name` gabungan yang **terindeks** — operator mencari produk berdasarkan nama.
- **Dua konsep "satuan" yang tidak boleh tertukar:**

  | | Contoh | Fungsi |
  |---|---|---|
  | UoM kemasan | gr, ml, kg | Bagian dari **nama**. Deskriptif. Tidak pernah dihitung |
  | Satuan jual/beli | DUS, SACHET, RENCENG | Konversi qty dan penyimpanan stok |

- Konversi **satu tingkat saja**: `1 <satuan besar> = N <satuan dasar>`. Qty disimpan dalam
  satuan dasar. Tampilan stok dipecah per satuan ("12 dus 15 renceng"), bukan desimal.
- Input qty = **satu angka + pilihan satuan**, default **DUS**. Satu baris satu satuan.
  Klien tidak pernah mencampur satuan dalam satu transaksi.
- Kolom `Isi` (jumlah satuan dasar per satuan besar) **ditampilkan** di grid transaksi.
- Harga jual di master **hanya seed awal** — tidak dipakai di lapangan. **Satu tingkat harga**,
  tanpa harga bertingkat berdasarkan qty.
- Barcode EAN disimpan sebagai **field opsional**, tidak dipakai, tidak ada scanner di MVP.

**Riwayat harga (`price-suggestion`)**
- Panel menampilkan **10 transaksi terakhir** untuk kombinasi pelanggan + produk +
  **satuan yang sedang diketik**, dari faktur yang **tidak VOID**.
  Kolom: Tanggal · Qty · Satuan · @Harga.
- Fallback berurutan: (1) pelanggan+produk+satuan → (2) produk+satuan ke pelanggan mana pun
  → (3) harga master.
- Ini **jalur terpanas aplikasi**. `customer_id` **didenormalisasi** ke `sales_invoice_lines`
  dengan indeks `(customer_id, product_id, unit_id, id DESC)`. Keputusan ini diambil saat
  migration ditulis, bukan sesudahnya.
- Harga di faktur **diketik bebas** (harga berbeda per pelanggan dan fluktuatif).
  Field harga terkunci di balik **Ctrl+H**, diskon di balik **Ctrl+D** — pola dari sistem lama
  yang dipertahankan, **tapi wajib dibuat terlihat** (operator lama tidak tahu cara pakainya).

**Pelanggan & Supplier**
- **Master disederhanakan** *(revisi akhir klien 17 Okt 2026, Hari 44)*: supplier hanya
  **nama** (+ `display_code` otomatis + `is_pkp`), pelanggan hanya **nama + kota** (+ `code`
  otomatis/manual + `is_pkp` + `ar_account_id`). Kolom telepon/alamat/kecamatan/provinsi
  **di-DROP dari DB** (migration `1785080602983`/`…984`), masking supplier untuk OPERATOR
  dicabut. Kode tetap dibangkitkan — dipakai import saldo awal & laporan hutang/piutang.
- `customers.is_pkp`. Termin **diinput per faktur**, bukan disimpan di master pelanggan.
  Nilai default boleh diambil dari faktur terakhir pelanggan itu.
- **`suppliers.is_pkp`** ADA. Menggerbangi perhitungan PPN masukan (§2.11).
- **`customers.ar_account_id`** (nullable, FK ke `chart_of_accounts`).
  NULL = `settings.default_ar_account_id` (Piutang Usaha).
  - **Operator tidak pernah melihat field ini.** Modal tambah pelanggan dari form penjualan
    menyimpan NULL. §5 tetap utuh: operator tidak butuh akses COA.
  - **MASTER** memilihnya dari dropdown **tersaring hanya akun bertipe piutang yang aktif**.
  - **Tujuh tempat** menyentuh akun piutang: faktur penjualan, alokasi pembayaran,
    retur penjualan, pembalikan VOID, saldo awal piutang, **revisi faktur penjualan**
    (paket R6, §2.16a — akun piutang ikut berpindah kalau `customerId` diganti saat
    revisi), **Barter Barang** (`KP`, 12 Des 2026). Ketujuhnya **wajib**
    membaca `customer.ar_account_id ?? default` lewat
    **satu fungsi bersama**. Satu saja yang menuliskan akun default secara langsung →
    saldo pelanggan bocor tanpa error apa pun.
  - **Dikunci selama saldo pelanggan belum nol.**
- Akun kas & bank **DI-SEED sejak Hari 17A** (Kas Kecil, Kas Toko, Kas Besar, Bank BCA/BSI/
  Mandiri/BSI a.n. Asmiati) — menyimpang dari keputusan awal "tidak di-seed" karena struktur
  kas klien sudah diketahui lengkap dan `requires_outflow_approval` pada Kas Besar + seluruh
  bank adalah inti kontrol Hari 17 (`docs/COA_USULAN.md` §7.3). MASTER tetap bisa menambah
  akun kas/bank lain lewat CRUD COA (`is_cash_account`).

**Salesman**
- Master kecil: kode, nama, status aktif. Dipilih **per faktur penjualan**, bukan per pelanggan.
  Tercetak di nota. Tidak ada komisi. Gaji masuk biaya operasional tanpa dikaitkan ke salesman.
  Perlu laporan penjualan per salesman.
- **Koreksi 02 Okt 2026** *(keputusan kerja langsung, belum dikonfirmasi ulang ke klien, pola
  sama Payment §2.12)*: **Sales Order sekarang juga menyimpan salesman** — PJ (penanggung
  jawab) atas SO itu, wajib diisi operator saat input SO. Dasarnya praktik segregasi tugas
  klien: orang yang menjadi PJ/menulis SO harus berbeda dari orang yang melakukan pengecekan
  barang saat diangkut — sistem ini **belum membangun** peran "checker" itu (tidak ada
  validasi apa pun yang membandingkan PJ SO dengan siapa pun); yang ditambahkan murni
  pondasi pencatatannya.
  - Saat faktur **PENGIRIMAN** dibuat dari SO (selalu wajib SO, §1), salesman faktur
    **terkunci ikut salesman SO** — `dto.salesmanId` yang dikirim operator **diabaikan**,
    tidak dipakai sebagai fallback. Field Salesman di layar Faktur Penjualan terkunci
    (read-only) begitu saluran PENGIRIMAN, menampilkan PJ dari SO yang dipilih.
  - Saluran **TOKO** tidak berubah — tidak ada SO sama sekali, salesman tetap diketik
    manual seperti sebelumnya.
  - Edit faktur (`PATCH /sales-invoices/:id`) **menolak** mengubah `salesmanId` kalau
    faktur itu punya `salesOrderId` — jalan keluarnya VOID + faktur baru atau revisi penuh
    (`reviseInvoice()`, yang mengevaluasi ulang salesman dari SO apa adanya).
  - **Revisi 12 Des 2026** *(feedback testing 10 Des #1, keputusan user, belum dikonfirmasi
    ulang ke klien)*: salesman di SO **opsional** (`sales_orders.salesman_id` nullable,
    migration `1785080602990`). SO **yang punya** salesman → aturan terkunci di atas tetap.
    SO **tanpa** salesman → salesman faktur PENGIRIMAN diisi manual seperti TOKO (wajib),
    dan boleh diedit lewat `PATCH /sales-invoices/:id`.

**Gudang**
- `warehouse_type`: `STORE` · `TITIPAN_PELANGGAN` · `BAD_STOCK`.
  *(v1 menamainya `CUSTOMER_CONSIGNMENT` — nama itu salah dan menyesatkan. Klien
  **tidak menerima konsinyasi**. "Barang titipan" = pelanggan **sudah membeli dan sudah bayar**
  tapi belum mengambil barang. Barangnya bukan milik toko lagi.)*
- Mutasi ke `TITIPAN_PELANGGAN` → **hanya** insert `warehouse_mutations`.
  Tidak menyentuh `stock_movements` / `product_stock_balance` / lots. Tidak ada jurnal.
  Validasi: qty kumulatif ≤ qty yang sudah dibeli pelanggan tsb.
  Wajib ada **laporan barang titipan per pelanggan**, dan daftar titipan wajib muncul di
  proses stok opname sebagai penjelasan selisih fisik.
- **Saldo awal titipan** *(feedback testing 10 Des #11, 12 Des 2026, keputusan user — belum
  dikonfirmasi ulang ke klien)*: barang yang sudah dibeli & dibayar **sebelum** saldo awal
  tapi masih disimpan di toko → sheet `Titipan` di impor Saldo Awal (pelanggan, produk, qty).
  Satu mutasi `GD` per pelanggan, `warehouse_mutations.is_opening_balance = true`,
  `sales_invoice_id` NULL (CHECK di DB), bertanggal `opening_balance_date`, **tanpa** stok/
  lot/jurnal — barang ini **tidak boleh** ikut sheet `Stok`. Laporan Titipan menampilkannya
  dengan No. Faktur "Saldo Awal". Mutasi gudang tidak punya VOID di layar: salah input
  dibatalkan lewat `batal-titipan <nomor GD>` di `scripts/void-opening-balance.ts`
  (status → VOIDED + alasan, jejak `audit_logs`). Titipan **BS** (barang rusak milik pelanggan
  untuk ditukar, nilainya dipotong dari tagihan) **bukan** di sini — diproses sebagai Retur
  Penjualan Tanpa Faktur (§3 "Lain-lain").
- Mutasi ke `STORE` / `BAD_STOCK` → 2 baris `stock_movements` type `transfer`,
  lot ikut pindah dengan `unit_cost` sama, **tanpa jurnal**.
- **Lokasi tidak dipilih per baris** — selalu `STORE` secara default. Kolom lokasi di sistem
  lama adalah warisan multi-outlet dan sengaja tidak ditiru.

**Pembelian**
- Faktur pembelian **selalu masuk ke gudang `STORE`**. Tidak pernah langsung ke BAD_STOCK.
  Field "stock ke" di sistem lama tidak ditiru.
- **Tiga tanggal, semuanya disimpan terpisah:**

  | Field | Arti | Dipakai untuk |
  |---|---|---|
  | `receipt_date` | Tanggal barang diterima | **`lot_date` FIFO** (§2.7) |
  | `supplier_invoice_date` | Tanggal faktur supplier | Dasar hitung jatuh tempo |
  | `due_date` | `supplier_invoice_date + termin` | Umur hutang |

  Sistem lama memisahkan ketiganya dan nilainya memang bisa berbeda. Kalau digabung jadi
  satu kolom, urutan FIFO akan mengikuti tanggal yang salah **tanpa satu pun error muncul**.
- **`supplier_invoice_no` OPSIONAL** *(diputuskan 08 Sep 2026, paket R7, asumsi A3 —
  belum dikonfirmasi ulang ke klien, `docs/KONFIRMASI_KLIEN_REVISI.md`)*. Supplier tidak
  selalu menerbitkan nota bernomor. Kolom **dipertahankan** (bukan dihapus) — kalau diisi,
  tetap satu-satunya pegangan rekonsiliasi dengan tagihan supplier.
  *(v3 mewajibkannya — dicabut karena tidak sesuai kenyataan lapangan klien.)*
- Diskon baris pembelian **DI-DROP** *(paket R7, keputusan K5)* — kolom `discount_percent`/
  `discount_amount` di `purchase_invoice_lines` dipertahankan (faktur lama tetap terbaca),
  tapi faktur baru wajib mengirim 0 atau tidak mengirim sama sekali. Diskon faktur **rupiah
  saja** (mode persen di tingkat faktur juga di-drop) — lihat §4 untuk rumus barunya.
- **Ongkos kirim tidak dikapitalisasi** ke harga pokok. Masuk biaya operasional.
- Field `Adjust` di sistem lama **tidak dipakai**. Tidak ada Order Pembelian.

**Bonus dari supplier**
- Barang bonus dicatat sebagai **baris tersendiri dengan `unit_price = 0`** dan flag `is_bonus`.
  Lot terbentuk dengan **`unit_cost = 0`**.
- **Bonus selalu produk yang sama** dengan yang dibeli. Tidak ada kasus bonus produk berbeda.
- Karena nilainya nol, baris bonus mendapat **PPN masukan nol**. Total faktur tidak berubah.
  *(v3: juga menyebut "alokasi diskon faktur nol, pro-rata nilai" — konsep alokasi per baris
  itu sendiri sudah dihapus sejak paket R7/K5, lihat §4; baris bonus sekarang otomatis tidak
  pernah dapat bagian apa pun dari diskon faktur karena diskon faktur tidak lagi dialokasikan
  ke baris mana pun.)*
- **Aturan lintas modul:** setiap kali sistem mencari "lot terbaru" sebagai **dasar biaya**,
  lot berharga nol **dilewati**. Berlaku di §2.8 (fallback stok minus) dan §2.17 (batas jual-rugi).
  Tanpa aturan ini, satu pembelian berbonus mematikan batas jual-rugi sampai lot bonusnya habis.
- **Perilaku yang disengaja, bukan kesalahan hitung:** saat FIFO sampai ke lot bonus, HPP-nya
  nol dan margin faktur itu tampak 100%. Ini konsekuensi langsung dari keputusan harga pokok nol.
  Jangan "diperbaiki" tanpa perintah.

**Mutasi gudang**
- Nomor `GD`. **Ikut kunci cetak** (§2.16).
- **`unit_cost` di layar mutasi wajib read-only.** Ditampilkan sebagai informasi, tidak pernah
  bisa diketik. Kalau bisa diubah, operator punya jalan mengubah nilai persediaan tanpa jurnal:
  pindah `STORE` → `BAD_STOCK`, ubah harga, pindah balik. Tidak ada jurnal, tidak ada jejak.
- Nota mutasi hanya mencetak qty, **tanpa nilai** — mutasi tidak menyentuh uang.
- Alur "Permintaan Mutasi Gudang" di sistem lama **tidak dipakai**.

**Bad stock**
- Isinya berasal dari: **barang rusak** dan **retur pelanggan** (retur pelanggan
  masuk BS, tidak pernah kembali langsung ke stok jual — **kecuali** retur bertujuan
  `STORE`, lihat di bawah).
- **Pengecualian 12 Des 2026** *(feedback testing 10 Des #4, opsi A, keputusan user — belum
  dikonfirmasi ulang ke klien)*: `sales_returns.destination` = `BAD_STOCK` (default) |
  `STORE`. `STORE` **hanya** untuk barang yang **ditolak pelanggan saat pengiriman** dan
  dibawa balik dalam keadaan baik (diantar 100, diterima 70 → retur 30). Jurnal sama persis
  (§4 Retur Penjualan); bedanya hanya gudang lot masuk. RJ ber-`STORE` yang barangnya sudah
  terjual tidak bisa direvisi/VOID (`assertLotsUnconsumed`, batas sama).
- **Saldo awal Bad Stock** *(feedback testing 10 Des #15, 12 Des 2026)*: sheet `Stok BS` di
  template impor Saldo Awal, lot masuk gudang `BAD_STOCK` dengan `supplier_id` dari kolom
  Kode Supplier Asal (opsional — tanpa supplier, lot tidak muncul di Retur Pembelian).
- **Tidak dijual lagi ke pelanggan.** Nilai harga pokoknya tetap penuh, tidak diturunkan.
- **Bisa diretur ke supplier** (§4). Retur pembelian **selalu** mengambil dari BS.
- **`stock_cost_lots.supplier_id`** ADA (nullable) — melacak supplier asal.
  Lot dari faktur pembelian terisi; lot dari retur pelanggan bisa NULL.
- Alur retur: pilih **supplier** dulu → daftar BS **disaring ke produk yang pernah dibeli
  dari supplier itu** → pilih barang. Tidak menunjuk faktur pembelian asal.
- **Retur "Kurangi Hutang" wajib memilih faktur yang dipotong** *(31 Des 2026, keputusan user,
  belum dikonfirmasi ulang ke klien)*: `purchase_returns.applied_invoice_id`, pola sama retur
  penjualan. Faktur supplier yang sama, nilai retur ≤ sisa tagihan; bukan faktur **asal** barang.
  Tanpa ini Hutang Usaha turun tapi sisa faktur & Laporan Hutang tidak. Tidak ada faktur terbuka
  → Tunai. Faktur yang sudah dipotong retur tidak bisa di-VOID/direvisi sebelum retur itu
  di-VOID (`invoice-offset-guard.ts`).
- **BS → STORE wajib otorisasi supervisor** (barang jadi bisa dijual lagi).
  Arah sebaliknya (STORE → BS) bebas.
- **Tukar barang dengan supplier = dua dokumen**, bukan satu: Retur Pembelian (`RB`)
  lalu Faktur Pembelian (`B1`) baru. Hutang saling menutup.

**Biaya Operasional** *(keputusan kerja 05 Sep 2026, lewat sesi tertulis — bukan tatap muka
klien. Pola sama Payment §2.12: berlaku sekarang, wajib dikonfirmasi ulang ke klien.
Detail penuh & jejak tanya-jawab di `docs/PERTANYAAN_KLIEN_BIAYA_OPERASIONAL*.md` dan
`PROGRESS.md` §3 tanggal 05 Sep.)*
- **Satu bukti per hari per akun kas** (header `operational_expense_documents` + baris
  `operational_expense_lines`), kas sumber **selalu Kas Kecil**. Baris ditambahkan ke bukti
  hari itu lewat request terpisah-pisah sepanjang hari, bukan dikirim sekali di akhir hari.
- **Edit langsung diizinkan** selama `operational_expense_documents.review_status` belum
  `DISETUJUI` supervisor. Sesudah disetujui, koreksi wajib VOID + jurnal pembalik bertanggal
  hari ini (§2.1) seperti dokumen lain — **ini pengecualian eksplisit** terhadap kebiasaan
  "koreksi selalu VOID sejak baris pertama" yang berlaku di modul lain, disetujui klien
  karena sifat dokumennya baru "mengeras" setelah dicek, bukan setelah disimpan.
  Edit tersedia per baris (`PATCH /operational-expenses/lines/:lineId`) **dan per bukti**
  (`PATCH /operational-expenses/:id`, 9 Des 2026): tanggal (bulan yang sama, tanggal tujuan
  belum punya bukti), akun kas, ubah baris, tambah baris — satu transaction. **Menghapus
  baris tetap lewat VOID** (Operator wajib persetujuan, §2.13); semua baris aktif wajib
  ikut dikirim. Sisa kasbon pekerja tidak boleh jadi minus karena edit.
- **Backdate 7 hari**, khusus modul ini (dan Pindah Buku Kas) — bukan 2 hari seperti modul
  lain (§2.9). Alasan: pola nyata klien, bukti akhir pekan sering baru diketik Senin/Selasa.
  Modul yang menyentuh FIFO/stok TIDAK ikut dilonggarkan. Angka 7 ini **batas minimum**:
  kalau MASTER menaikkan `settings.backdate_max_days` di atas 7 (mis. sementara saat
  migrasi transaksi lama), modul ini ikut longgar *(9 Des 2026)*.
- **Tidak ikut kunci cetak §2.16** (kode dokumen `KK`, sama seperti keputusan Hari 17) dan
  **tidak ikut Laporan Kontinuitas Nomor Dokumen** — cetak ulang bebas untuk arsip, urutan
  nomor terjamin lewat `DocumentCounterService` seperti biasa tanpa perlu laporan terpisah.
- **Akun biaya real sudah ada sejak Hari 17A** (`06.110.xxx` Beban Penjualan & Distribusi,
  `06.120.xxx` Beban Umum & Administrasi, dari `docs/COA_USULAN.md` — direkonsiliasi ke
  laporan Juli klien). **Jangan menganggap ini masih placeholder** — 11 akun generik `52xx`
  dari Hari 17 pagi sudah dihapus migration yang sama hari itu juga.
  `06.110.00001 B. Gaji Salesman` **hanya boleh dipilih MASTER**; `06.110.00002 B. Upah
  Tukang Angkut` boleh dipilih OPERATOR. Dua akun baru perlu ditambah (belum ada di 108 akun
  Hari 17A): **Ongkos Kirim Pembelian** dan **Ongkos Bongkar Barang Masuk** (dari supplier,
  tanpa rujukan supplier/faktur pembelian — klien tidak pernah pisah per pengiriman).
- **`06.110.00006 B. BBM Kendaraan`** (dan akun servis/suku cadang/perizinan kendaraan
  sejenis) pakai **satu akun + kolom kendaraan** di baris (FK ke `vehicles`, master yang
  sama dipakai Surat Jalan Hari 24), bukan satu akun per plat. Kendaraan aktif sekarang:
  **D-8327 TD** dan **F 8746 SR**.
- **Master Pekerja/Tukang Angkut** (tabel baru, pola sama `salesmen`/`vehicles`: kode, nama,
  aktif) — orangnya karyawan tetap, bukan berganti-ganti, jadi layak jadi data bukan teks
  bebas. Dipakai di baris Gaji Tukang Angkut dan di Kasbon.
- **Kasbon karyawan** pakai akun `01.120.00002 Piutang Karyawan` (sudah ada sejak Hari 17A)
  di baris Biaya Operasional — pengecualian eksplisit terhadap aturan "hanya akun EXPENSE"
  di baris ini. Selalu dari Kas Kecil, dilunasi **setor tunai** (bukan potong gaji).
  Baris Kasbon **wajib memilih pekerja**. Pelunasan lewat dokumen **Pelunasan Kasbon**
  (kode `PK`, menu Kas & Bank — keputusan 6 Okt 2026, `need_fixing.md` #26, belum
  dikonfirmasi ulang ke klien): selalu ke **Kas Kecil**, jurnal Kas Kecil (D) / Piutang
  Karyawan (K), tidak boleh melebihi sisa kasbon pekerja, VOID oleh Operator wajib
  `VOID_DOCUMENT`. Backdate default 2 hari (bukan pengecualian 7 hari). Baris Kasbon yang
  sudah dilunasi tidak bisa di-VOID sebelum pelunasannya di-VOID.
- **Pindah Buku Kas** — dokumen baru, kode `PB` (`DocumentCounterService`), menu generik
  (dari kas → ke kas → nominal → keterangan). Isi ulang Kas Kecil **selalu Rp 1.000.000**;
  setoran Kas Toko → Kas Besar akhir hari **dipindahkan seluruhnya** (tidak disisakan modal
  kembalian). Approval supervisor **setelah-fakta** (transaksi jalan dulu, ditandai lewat
  `review_status` sama seperti Pengecekan Invoice Harian) — **bukan** StepUp 412 seperti
  `CASH_OUTFLOW`, karena ini pemindahan antar kas milik sendiri, bukan pengeluaran ke pihak
  luar. Tidak ikut kunci cetak §2.16 (sama seperti Biaya Operasional).
- **Laporan Biaya Operasional**: rekap per akun (`Nama Biaya | Jumlah` + Grand Total), bulan
  berjalan, export Excel saja (PDF tetap dipotong, §7 backlog). Kasbon/Piutang Karyawan
  **tidak ikut** rekap ini — itu bukan biaya, dilihat dari buku besar akunnya sendiri.

**Saldo Awal**
- **Bertanggal `settings.opening_balance_date`** (diubah MASTER lewat `PATCH /settings/:key`,
  bukan migration). *Keputusan 08 Des 2026: program mulai 1 Desember 2026 lewat migrasi
  transaksi lama dari 1 Des → saldo awal bertanggal **30 November 2026**.* (Keputusan
  "tanggal input" siang harinya dicabut sore itu juga — saldo awal wajib bertanggal sebelum
  transaksi pertama yang dimigrasikan.)
- Karena tanggalnya bisa di luar jendela backdate, alur saldo awal adalah **satu-satunya
  pengecualian** terhadap validator tanggal (§2.9) — `assertOpeningBalanceDate()`, tanggal
  wajib persis sama dengan setting. Kecualikan secara eksplisit, jangan dengan melonggarkan
  validatornya untuk semua modul.
- **Satu produk boleh beberapa baris** (satu baris = satu lot, mis. sisa pembelian lama
  @205.000 + pembelian terbaru @203.000). Lot bertanggal sama diurutkan `stock_cost_lots.seq`
  (urutan dibuat = urutan baris Excel): baris atas dijual dulu (FIFO §2.7), batas jual-rugi
  (§2.17) memakai baris paling bawah.
- **Jurnal Persediaan saldo awal = nilai rupiah persis** (qty × harga yang diketik,
  `lineValue`), pola sama Faktur Pembelian — bukan `qtyBaseUnit × unit_cost` yang membawa
  sisa pembulatan 4 desimal. Lot tetap menyimpan `unit_cost` 4 desimal, jadi `GET
  /opening-balance/verify` boleh menunjukkan selisih sebatas `roundingTolerance`.
- **Saldo awal kas & bank** *(31 Des 2026, keputusan user, belum dikonfirmasi ulang ke klien)*:
  bagian "Kas & Bank" di layar Saldo Awal (MASTER), `GET/POST /opening-balance/cash`. Yang
  dikirim = saldo awal yang **diinginkan** per akun; yang dijurnal hanya selisihnya (Kas ↔ Modal
  Pemilik, `source_type = OPENING_BALANCE`), **bertanggal `opening_balance_date` juga saat
  koreksi** (pengecualian §2.2 yang sama dengan `koreksi` di bawah). Di Rekap Kas Harian dan
  Laporan Harian jurnal ini dihitung **Saldo Awal** hari itu, bukan uang masuk.
- Input saldo awal yang salah dibatalkan lewat `backend/src/scripts/void-opening-balance.ts`
  (jurnal pembalik bertanggal hari ini + `reverseIn`, tanpa hard-delete).
- **Koreksi satu barang** lewat perintah `koreksi` di script yang sama *(keputusan user
  09 Des 2026)*: lot saldo awal barang itu dibalik lalu dibentuk ulang (mis. dipecah per
  harga), satu jurnal Persediaan K lama / D baru / Modal selisih. **Pembalikan DAN lot baru
  bertanggal `opening_balance_date`, bukan hari ini** — pengecualian tertulis kedua
  terhadap §2.2 (pola sama revisi K2), karena ini koreksi saldo awal itu sendiri. Hanya
  bisa kalau lot lama belum terpakai dan total qty tidak berubah.
- **Pelunasan piutang saldo awal** (tidak punya faktur, jadi tidak bisa lewat layar
  Penerimaan Kas) lewat perintah `lunasi-piutang` di script yang sama *(keputusan user
  09 Des 2026, sementara — semua piutang saldo awal lunas 1 Des)*: satu jurnal per pelanggan,
  Kas (D) / Piutang pelanggan (K) ber-`customer_id`, `source_type = OPENING_AR_PAYMENT`,
  tanpa nomor `PAY`/kwitansi. Tanggalnya **tidak** dikecualikan — divalidasi
  `PeriodLockValidator` biasa. Salah input dibalik lewat `batal-lunasi` (bertanggal hari ini,
  §2.2). Saldo awal yang piutangnya sudah dilunasi tidak bisa di-`void`.
- Angka final baru ada setelah klien berhenti memakai sistem lama 30 September. Yang diinput
  lebih awal adalah angka per tanggal potong; selisih sampai 30 September disesuaikan
  sebelum operasi pertama.
- Saldo awal stok, piutang, dan hutang **satu alur**: lot pembuka dan jurnal pembuka lahir
  dari angka yang sama, lewat `StockRecorder` dan `JournalPoster` yang sama dengan transaksi
  biasa. Tidak ada jalur khusus yang menulis langsung ke tabel.

**Akun (COA)**
- **Tidak ada** akun `Pendapatan Pembulatan` dan **tidak ada** `settings.rounding_multiple`
  — pembulatan dicabut (§2.10). Kalau masih ada sisa dari seed lama, hapus/nonaktifkan.
- Akun **Retur Pembelian tidak ada** (sistem perpetual).
- Akun **Retur Penjualan tetap ada** (kontra pendapatan).
- Wajib ada: `Diskon Penjualan` (kontra pendapatan, metode bruto) · `Selisih Pembayaran`
  (satu akun, dua arah) · `Selisih Retur Pembelian` (dua arah) · `Diskon Pembelian`
  (`07.110.00005`, Pendapatan Lain-lain — paket R7, keputusan K6; **beda arah** dari
  `Diskon Penjualan`: diskon pembelian menambah pendapatan lain, bukan mengurangi
  pendapatan penjualan, karena ia dilihat dari sisi pembeli).

**Lain-lain**
- **Retur penjualan wajib menunjuk faktur asal.** Harga pokoknya wajib dari
  `sales_invoice_lines.unit_cost_fifo`, bukan harga baru.
  - **Pengecualian sementara 12 Des 2026** *(feedback testing 10 Des #15, keputusan user,
    belum dikonfirmasi ulang ke klien)*: retur **tanpa faktur** (`sales_returns.source_kind
    = PRE_OPENING`) untuk barang BS yang terjual **sebelum saldo awal**. Harga pokok =
    `getLatestCostBasis()` (§2.8/§2.17), barang selalu masuk BAD_STOCK, PPN 0, tidak bisa
    direvisi (VOID + baru). Digerbangi `settings.allow_pre_opening_sales_return` — MASTER
    mematikannya begitu stok lama habis; sesudah itu aturan "wajib faktur asal" berlaku penuh.
  - **Dipotongkan ke faktur** *(12 Des 2026, feedback testing 10 Des)*: retur `REDUCE_INVOICE`
    boleh mengurangi sisa tagihan **faktur lain milik pelanggan yang sama**
    (`sales_returns.applied_invoice_id`, NULL = faktur asal) — faktur tgl 5 dipotong retur
    barang faktur tgl 4. Jurnal tidak berubah; nota faktur mencetak `POTONGAN RETUR … /
    SISA TAGIHAN` (status sub-ledger, bebas kunci cetak). Faktur yang sudah dipotong retur
    lain atau dibarter tidak bisa di-VOID/direvisi sebelum dokumen itu di-VOID
    (`invoice-offset-guard.ts`).
- **Barter Barang (`KP`)** — nama lama "Kompensasi Hutang-Piutang", diganti 31 Des 2026 di layar,
  cetak, dan jurnal baru; kode `KP`, tabel, dan endpoint `/compensations` tetap *(12 Des 2026, feedback testing 10 Des #5, keputusan
  user, belum dikonfirmasi ulang ke klien)*: barter — toko membeli 100 jt dari Bapak A, Bapak A
  membeli 70 jt → 70 jt dibarter, sisa 30 jt dibayar lewat Pengeluaran Kas. Jual-beli tetap
  lewat Faktur Pembelian & Faktur Penjualan biasa; KP hanya menyaling-hapuskan uang:
  Hutang Usaha (D) / Piutang pelanggan (K, `customer_id`). Pihak dipilih dua kali (master
  pelanggan & supplier terpisah). Σ faktur penjualan = Σ faktur pembelian, masing-masing ≤
  sisa tagihan. Sisa faktur dihitung satu tempat (`PaymentsService.getAlreadyReducedCents`).
  Ikut kunci cetak & Laporan Kontinuitas. **Bisa direvisi di tempat** sejak 31 Des 2026 (§2.16a);
  VOID: `VOID_DOCUMENT` untuk Operator.
- ~~`GET /suppliers` untuk `OPERATOR` ter-mask~~ — **dicabut 17 Okt 2026** (Hari 44): supplier
  hanya punya nama, tidak ada lagi yang disensor.
- **Sales Order tanpa harga** *(revisi 17 Okt 2026, Hari 44)*: layar SO tidak lagi menampilkan
  atau mengirim harga; `sales_order_lines.unit_price` tetap nullable untuk SO lama. Harga
  diketik di faktur (panel riwayat harga). Faktur yang dibuat dari SO **menampilkan nomor SO**
  (detail, daftar, cetak nota — `salesOrderNumber`, bukan kolom).
- **Surat Jalan mencatat pekerja** (master `workers`, wajib ≥ 1, boleh > 1) dan lembar cetaknya
  memuat **TOTAL FAKTUR** asal di halaman terakhir — baris barang tetap tanpa harga.
- **Sales Order tidak menahan stok.** Qty terikat SO terbuka hanya **ditampilkan** sebagai
  informasi. Stok berkurang saat faktur, bukan saat SO.
  SO **tidak ikut kunci cetak** dan **tidak masuk Laporan Kontinuitas Nomor** (§2.16).
  SO yang tidak jadi **dibatalkan** (status `CANCELLED` + alasan wajib, hanya dari `OPEN`,
  tanpa persetujuan — bukan VOID karena tidak ada jurnal; `need_fixing.md` #20).

---

## 4. Rumus Baku

### Faktur Penjualan

```
baris_kotor    = qty × unit_price
diskon_baris   = persen ATAU rupiah (alternatif, bukan bertingkat)
baris_bersih   = baris_kotor − diskon_baris

subtotal       = Σ baris_bersih
diskon_faktur  = persen ATAU rupiah, atas subtotal
total_diskon   = Σ diskon_baris + diskon_faktur

ppn            = company_is_pkp ? (subtotal − diskon_faktur) × tax_rate : 0
total_amount   = subtotal − diskon_faktur + ppn        ← EKSAK, tidak dibulatkan
```

> **Status diskon (9 Des 2026):** diskon **baris** dan diskon faktur **persen** tetap DI-DROP
> (paket R5/FP3, DTO menolak ≠ 0). Diskon faktur **rupiah** dihidupkan lagi *(keputusan user,
> belum dikonfirmasi ulang ke klien)* untuk potongan harga tanpa barang kembali; akun
> `04.110.00003 Diskon Penjualan` aktif lagi (migration `1785080602989`). Batas jual-rugi
> (§2.17) memperhitungkan diskon faktur secara pro-rata nilai baris.

> Syarat PPN keluaran **hanya** `company_is_pkp`. Status PKP pelanggan **tidak** menentukan
> apakah PPN dipungut — hanya menentukan apakah pelanggan bisa mengkreditkannya.
> (v1 menulis `company_is_pkp && customer.is_pkp` — itu keliru.)

Metode **bruto**: pendapatan dicatat kotor, diskon muncul sebagai akun kontra.

```
Piutang/Kas       (D) total_amount
Diskon Penjualan  (D) total_diskon
    Pendapatan        (K) Σ baris_kotor
    PPN Keluaran      (K) ppn
HPP               (D) totalCOGS
    Persediaan        (K) totalCOGS
```

Akun piutang = `customer.ar_account_id ?? settings.default_ar_account_id`.

### Faktur Pembelian

**Direvisi 08 Sep 2026 (paket R7, keputusan K5+K6) — belum dikonfirmasi ulang ke klien,
`docs/KONFIRMASI_KLIEN_REVISI.md`.** Rumus v3 (di bawah, digantikan) mengalokasikan diskon
faktur pro-rata ke tiap baris lalu melarutkannya ke `lot.unit_cost` — itu sumber harga pokok
tidak bulat yang ditemukan saat testing. Rumus baru menghapus alokasi itu sama sekali,
bukan menambalnya.

Urutan hitung wajib, per baris — **TIDAK ADA lagi diskon baris**:

```
1. baris[i]       = qty × harga                                    ← tidak ada diskon baris
2. subtotal       = Σ baris[i]
3. ppn_masukan[i] = (supplier.is_pkp && product.is_bkp) ? baris[i] × tax_rate : 0
4. harga_pokok[i] = baris[i] + (company_is_pkp ? 0 : ppn_masukan[i])
5. lot.unit_cost  = harga_pokok[i] ÷ qty dalam satuan dasar         ← EKSAK, tanpa residu
6. diskon_faktur  = angka RUPIAH di akhir faktur (mode persen di-drop)
7. total_bayar    = subtotal + Σ ppn_masukan[i] − diskon_faktur
```

**Diskon faktur (rupiah saja) TIDAK PERNAH dialokasikan ke baris dan TIDAK PERNAH menyentuh
harga pokok/`lot.unit_cost`.** Karena tidak ada lagi alokasi, tidak ada lagi "sisa pembulatan
dibebankan ke baris terakhir" — langkah 5 selalu eksak.

**Baris bonus** (`is_bonus = true`) melewati langkah 1-5: `baris[i] = 0`, PPN 0,
`lot.unit_cost = 0`. Qty-nya tetap masuk stok penuh (§3 "Bonus dari supplier").

```
company_is_pkp = false (sekarang):
  Persediaan          (D) Σ harga_pokok        ← sudah termasuk PPN masukan
      Hutang Usaha        (K) total_bayar
      Diskon Pembelian    (K) diskon_faktur     ← HANYA kalau diskon_faktur > 0

company_is_pkp = true (nanti):
  Persediaan          (D) Σ baris[i]
  PPN Masukan         (D) Σ ppn_masukan[i]
      Hutang Usaha        (K) total_bayar
      Diskon Pembelian    (K) diskon_faktur     ← HANYA kalau diskon_faktur > 0
```

Di kedua cabang, `total_bayar` (kredit Hutang Usaha) sama-sama `subtotal + Σ ppn_masukan −
diskon_faktur` — jurnal tetap balance baik diskon_faktur nol maupun tidak.

**Diskon pembelian SEKARANG masuk jurnal** — akun `07.110.00005 Diskon Pembelian`
(§3 "Akun (COA)", Pendapatan Lain-lain). Baris jurnal ini **hanya dibuat kalau
`diskon_faktur > 0`**, pola sama "Selisih Retur Pembelian" di Retur Pembelian.
*(v3 menulis kebalikannya — "akun Diskon Pembelian tidak dibuat, diskon larut ke harga
pokok" — itu sudah digantikan rumus di atas.)*

**Konsekuensi akuntansi yang disengaja, bukan bug:** persediaan sekarang tercatat **sebelum**
diskon faktur — nilainya **lebih tinggi** dari uang yang benar-benar dibayar ke supplier
(`total_bayar`), dan diskon faktur diakui sebagai pendapatan lain saat pembelian, bukan
pengurang harga pokok. Margin penjualan berikutnya karena itu tampak lebih tipis. Ini pilihan
klien (dan yang membuat harga pokok bulat) — jangan "diperbaiki" tanpa perintah, pola sama
catatan lot bonus di §3. **Rumus ini berlaku maju** — lot yang sudah terbentuk dengan rumus
lama (v3, sebelum 08 Sep 2026 paket R7) **tidak dihitung ulang**.

### Retur Pembelian (dari gudang BAD_STOCK)

Nilai retur **dinegosiasikan dengan supplier** dan bisa berbeda dari harga pokok lot —
prinsip klien: ambil yang menguntungkan toko. Persediaan **selalu** dikreditkan sebesar
harga pokok lot asal (FIFO dari BS); selisihnya adalah keuntungan negosiasi.

```
Hutang Usaha / Kas          (D) nilai_retur_disepakati
    Persediaan                  (K) Σ harga pokok lot (FIFO dari BAD_STOCK)
    Selisih Retur Pembelian     (K) selisih, bila nilai_retur > harga pokok
```

Bila `nilai_retur < harga pokok`, akun `Selisih Retur Pembelian` menjadi **debit** (kerugian).
Klien menyatakan ini tidak akan terjadi, tapi sistem wajib menanganinya.

### Retur Penjualan (wajib menunjuk faktur asal)

```
Retur Penjualan  (D) DPP
PPN Keluaran     (D) bila ada
    Piutang/Kas      (K) total
Persediaan       (D) HPP asli (unit_cost_fifo faktur asal)
    HPP              (K) HPP asli
```

Barang masuk ke gudang **BAD_STOCK** — kecuali retur bertujuan `STORE` (barang ditolak saat
pengiriman, §3 "Bad stock", 12 Des 2026), yang masuk gudang STORE. Jurnalnya sama.

### Selisih Pembayaran

Hanya saat faktur dinyatakan **lunas**. Satu akun, dua arah.

| Situasi | Jurnal |
|---|---|
| Pelanggan kurang bayar | Kas (D) · **Selisih Pembayaran (D)** · Piutang (K) |
| Pelanggan lebih bayar | Kas (D) · Piutang (K) · **Selisih Pembayaran (K)** |
| Kita kurang bayar supplier | Hutang (D) · Kas (K) · **Selisih Pembayaran (K)** |
| Kita lebih bayar supplier | Hutang (D) · **Selisih Pembayaran (D)** · Kas (K) |

`settlement_type` di setiap dokumen retur: `REDUCE_INVOICE` | `CASH`.
`REDUCE_INVOICE` atas faktur bulan **tertutup** tetap diizinkan — jurnalnya bertanggal hari
ini dan yang berubah adalah sisa tagihan, bukan isi dokumennya (§2.15).

### Closing Bulanan

```
Akun laba-rugi   → ditutup, saldo TIDAK terbawa ke bulan berikutnya
Akun neraca      → saldo akhir bulan N menjadi saldo awal bulan N+1
```

Buku besar tiap akun neraca dibuka dengan baris **Saldo Awal** di posisi normalnya.
Bentuk teknisnya (jurnal sungguhan vs konstruksi tampilan) masih **PR terbuka** — lihat §2.15.

---

## 5. Permission Matrix (ringkas — sumber kebenaran ada di plan §7)

| Endpoint / Fitur | MASTER | SUPERVISOR | OPERATOR |
|---|---|---|---|
| Sales Order / Sales Invoice / Purchase Invoice (write) | ✅ | ❌ 403 | ✅ |
| `GET /chart-of-accounts` | ✅ | ✅ | ❌ 403 |
| `POST/PATCH/DELETE /chart-of-accounts` | ✅ | ❌ 403 | ❌ 403 |
| Jurnal Manual | ✅* | ❌ 403 | ❌ 403 |
| Saldo Awal, Settings | ✅ | ❌ | ❌ 403 |
| **Tutup / buka bulan** | ✅ | ❌ 403 | ❌ 403 |
| Approve `authorization_requests` | ✅ | ✅ | ❌ |
| **Halaman Pengecekan Invoice Harian** | ✅ | ✅ | ❌ |
| Retur, Payment, Surat Jalan, Mutasi Gudang, Biaya Operasional | ✅ | ❌ write | ✅ |
| Laporan | ✅ | ✅ | ✅ (kecuali COA **dan Stok Opname**†) |

\* Jurnal Manual **ditolak** untuk akun Persediaan, Piutang, Hutang — meski Master.

† **Stok Opname** (paket R11/L1, keputusan kerja 20 Sep 2026 — belum dikonfirmasi ulang ke
klien, pola sama Payment §2.12) dibatasi **MASTER+SUPERVISOR**: operator tidak boleh melihat
angka sistem sebelum stok fisik dicek. Satu-satunya pengecualian di baris Laporan — laporan
lain tetap terbuka semua role. Sejak 6 Okt 2026 (`need_fixing.md` #25) hitungan **disimpan**
sebagai dokumen `OP` (DRAFT, MASTER/SUPERVISOR); **Posting = persetujuan koreksi, MASTER
saja** — selisih jadi movement stok (`adjustment`) + jurnal Persediaan ↔ `05.110.00002
Selisih Persediaan (Stok Opname)`, bertanggal hari posting. VOID (MASTER) membalik keduanya.

‡ **Jurnal** (`GET /journal-entries`, layar Akuntansi > Jurnal) MASTER+SUPERVISOR,
OPERATOR 403 (`need_fixing.md` #17, 6 Okt 2026).

§ **Neraca** (`GET /reports/balance-sheet?asOf=`, Laporan > Neraca) MASTER+SUPERVISOR,
OPERATOR 403 — pengecualian kedua di baris Laporan, pola sama Jurnal *(feedback testing
10 Des #10, 12 Des 2026, belum dikonfirmasi ulang ke klien)*. Murni membaca jurnal (§0), tidak
menunggu tutup bulan: saldo INCOME/EXPENSE kumulatif yang belum di-closing tampil sebagai satu
baris "Laba (Rugi) Belum Ditutup" di Ekuitas. Bentuk closing §2.15 tetap PR terbuka.

**Manajemen user & reset password** (layar Pengaturan > Pengguna, `/users`) MASTER saja
(`need_fixing.md` #24).

**Supervisor tidak punya dashboard.** Navigasinya hanya 3 item:
Pengecekan Invoice · Antrian Persetujuan · Laporan.

**Supervisor tidak pernah menulis ke faktur.** Kalau menemukan kesalahan saat pengecekan
sore, ia menandai `BERMASALAH` dan **meminta operator** yang memperbaiki. Ini menjaga §5 utuh.

**Pengecekan bersifat setelah-fakta, tidak memblokir.** Operator tidak pernah menunggu
supervisor untuk mencetak nota.

**Pengeluaran kas besar** butuh approval: kolom `chart_of_accounts.requires_outflow_approval`
dicentang Master untuk akun Kas Besar, ambang di `settings.cash_outflow_approval_threshold`.
Karena syaratnya bergantung pada isi transaksi (bukan sekadar role), dipakai
`StepUpService.requireApproval()` yang dipanggil **dari dalam service** dan melempar 412
dengan kontrak yang sama seperti guard — frontend cukup punya satu jalur penanganan.
Di layar Pengeluaran Kas: **satu persetujuan per entri** (31 Des 2026), mencakup semua baris dari
akun yang wajib persetujuan; payload mengikat faktur + akun + nominal tiap baris. Ambang
dibandingkan dengan **total per akun**. Revisi memakai header sendiri
(`x-cash-outflow-authorization-request-id`), terpisah dari `UNLOCK_PRINT`.

**MASTER tidak menunggu persetujuan** *(31 Des 2026, keputusan user, belum dikonfirmasi ulang ke
klien)* untuk `CASH_OUTFLOW`, `SELL_BELOW_COST`, `UNLOCK_PRINT`, `BS_TO_STORE` — daftar eksplisit di
`StepUpService`, jenis aksi baru tidak otomatis ikut. Setiap override tercatat di dalam transaction
dokumennya: baris `authorization_requests` berstatus `EXECUTED` (requester = approver) + `audit_logs`
`MASTER_OVERRIDE`. Alasan wajib, kunci cetak/nomor revisi, dan batas backdate tetap berlaku. MASTER
tetap **tidak bisa menyetujui permintaan miliknya sendiri** lewat antrian; SUPERVISOR dan OPERATOR
tidak berubah.

---

## 6. Konvensi Kode

**Backend**
- Satu modul = satu folder: `entities/`, `dto/`, `*.service.ts`, `*.controller.ts`, `*.module.ts`.
- Service engine (`JournalPoster`, `StockRecorder`, `DocumentCounter`, `VoidEngine`,
  `StepUpService`, `PeriodLockValidator`) hidup di `src/core/` dan **menerima `EntityManager`**
  dari pemanggil agar ikut transaction yang sama.
- DTO pakai `class-validator`. Tidak ada `any` di boundary controller.
- Migration TypeORM manual (bukan `synchronize: true`). Setiap migration wajib `down()` yang benar.
- Error bisnis → `BadRequestException` dengan `message` berbahasa Indonesia yang bisa dibaca operator.

**Frontend**
- **Baca `docs/PANDUAN_UI.md` sebelum menyentuh apa pun di `frontend/`.** Bentuk layar
  (tata letak, urutan tombol, nama kolom, istilah, kepadatan grid, template cetak)
  diturunkan dari screenshot sistem lama di `docs/referensi/`, bukan dikarang. File ini
  tetap menang untuk aturan bisnis; `PANDUAN_UI.md` menang untuk bentuk UI. Kalau
  keduanya bertabrakan dan tidak bisa didamaikan, **berhenti dan tanya** (§9.2).
- Semua tabel list memakai `<DataTable>`; semua form create/edit memakai `<CrudFormPage>`.
  **Dilarang copy-paste layout tabel/form.** Kalau butuh varian, tambah prop, jangan fork komponen.
- Format angka pakai satu composable `useRupiah()` / `useQty()`. Tidak ada `toLocaleString` tersebar.
- Panggilan API lewat `useApi()` yang sudah menyisipkan token & menangani 401 → refresh.

**Cetak**
- **Semua dokumen cetak A5 landscape, dua per lembar A4 portrait**, dipotong mendatar —
  nota penjualan, nota pembelian, surat jalan, dokumen retur, kwitansi, dan nota mutasi gudang.
- Nota pembelian memuat tiga baris tanda tangan (Dibuat / Diterima / Diketahui) — ruangnya
  sempit di A5, alokasikan sejak awal.
- Muat **14 baris** per halaman; lebih dari itu lanjut ke halaman 2 (`Hal. 1/2`).
  Di lapangan tidak pernah lebih dari 20 SKU, rata-rata 2–7.
- Kepala nota: identitas toko dari `settings` (nama, kota, telepon) — yang kosong tidak dicetak.
- Kaki nota: baris audit cetak (siapa & kapan), sesuai kebiasaan sistem lama.

---

## 7. Definition of Done Harian (berlaku untuk SEMUA hari)

Sebuah hari baru boleh ditandai `[x]` di `PROGRESS.md` kalau semuanya hijau:

- [ ] `npm run build` sukses di BE **dan** FE (0 error TypeScript)
- [ ] `npm run lint` bersih
- [ ] `npm run test` hijau (termasuk **5 invarian** setelah **Hari 11**)
- [ ] Migration `up` lalu `down` lalu `up` lagi berhasil di DB kosong
- [ ] `GET /health` mengembalikan 200
- [ ] Halaman/endpoint hari ini diuji manual minimal 1 happy path + 1 error path
- [ ] `PROGRESS.md` diperbarui (checkbox, Tgl Aktual, §4 Modul Selesai)
- [ ] Commit dengan pesan `Hari NN: <ringkasan>`

Jalankan `./scripts/verify.sh` untuk mengecek 5 poin pertama sekaligus.

---

## 8. Yang TIDAK Boleh Dipotong Saat Molor

**Direvisi 28 Juli 2026.** v1 melindungi seluruh ergonomi input dengan alasan yang ditulis
eksplisit: *"50–100 transaksi/hari — satu transaksi tiap 5–6 menit."* **Premis itu salah.**
Volume sebenarnya 11–12/hari — satu transaksi tiap ~50 menit. Daftar ini disusun ulang
berdasarkan **kebenaran data**, bukan kecepatan input.

**Tidak boleh dipotong — mesin akuntansi:**
Journal Poster · Stock Recorder + FIFO · VOID + reversing · **integration test Hari 11** ·
alur Saldo Awal · validator **backdate** (pemeriksaan periode menyusul pasca-MVP, §0).

**Tidak boleh dipotong — karena menyangkut kebenaran, bukan kecepatan:**
- **Panel riwayat harga** — harga berbeda per pelanggan dan fluktuatif. Tanpa ini operator
  tidak punya cara mengetahui harga yang benar. Ini bukan kenyamanan, ini satu-satunya sumber.
- **Sisa stok tampil saat mengetik**
- **Modal tambah pelanggan** dari form penjualan
- **Batas jual di bawah harga pokok** (§2.17)
- **Kunci cetak + jejak otorisasinya** (§2.16)

**Boleh diturunkan dari "sempurna" ke "cukup baik"** (disetujui klien 28 Juli):
navigasi keyboard penuh tanpa mouse · Enter menambah baris · fokus otomatis ke field pertama.
Tetap dibangun, tidak dipoles sampai bebas-mouse total.

**Sudah dipotong** (disepakati 28 Juli, urut): ~~Export PDF laporan~~ · Laporan retur &
stok minus · Cash opname · Rekap setoran agen.

> **Un-cut 05 Sep 2026**: Export PDF laporan **dikembalikan ke scope**, diputuskan
> langsung oleh user (bukan dikonfirmasi klien) karena kalender riil sudah lewat cut-over
> dan mesin (`ExportService.exportToPdf`, PDFKit) sudah generik sejak Hari 28 — cuma
> belum di-expose di FE (`<ExportButton :formats>` semua halaman `laporan/*` dibatasi
> `['xlsx']`). Format **A4** (landscape otomatis kalau kolom > 6), **bukan A5** — A5 tetap
> khusus dokumen transaksi (nota/faktur/surat jalan/kwitansi, §6), tidak dipakai untuk
> laporan tabular yang bisa banyak kolom. Dikerjakan: hapus prop `:formats="['xlsx']"` di
> 8 halaman `frontend/app/pages/laporan/*.vue`, sehingga jatuh ke default
> `ExportButton` (`['xlsx', 'pdf']`) yang sudah ada sejak Hari 26.
Sisa daftar: Sales Order **tidak boleh** (klien justru ingin memindahkannya dari kertas ke
program) · Bad stock **tidak bisa lagi** (retur pembelian bergantung padanya).

**Daftar potong sudah habis.** Permintaan baru = tukar scope atau geser tanggal.

**Ditunda ke pasca-MVP 29 Juli** (bukan dipotong — tetap dikerjakan, setelah 30 Agustus):
tutup bulan + closing · laporan penjualan/piutang/hutang · laporan biaya operasional ·
layar Jurnal Manual. Rinciannya di §0.

---

## 9. Cara Kerja dengan Saya (instruksi untuk Claude Code)

1. Sebelum mulai, **baca `PROGRESS.md` §4 (Modul Selesai)** supaya tahu apa yang sudah ada.
   Jangan membuat ulang yang sudah jadi.
   ⚠️ §4 merekam keadaan **sebelum** revisi klien: format nomor lama, skema produk lama,
   `CUSTOMER_CONSIGNMENT`, step-up `428`. Semuanya diperbaiki di **Hari 7–9**. Baca §4
   bersama Hari 7–9, jangan sendirian.
2. Kalau sebuah kebutuhan bertabrakan dengan aturan di §2, **berhenti dan tanya**.
   Jangan diam-diam melonggarkan aturan.
3. Kerjakan **hanya lingkup hari itu**. Kalau tergoda menyentuh modul lain,
   tulis catatannya di akhir jawaban, jangan langsung dikerjakan.
4. Setiap selesai, tampilkan: daftar file yang dibuat/diubah, perintah verifikasi yang
   sudah dijalankan beserta hasilnya, dan checklist DoD hari itu dalam bentuk `[x]`/`[ ]`.
5. Kalau ada langkah DoD yang gagal, **jangan lapor selesai**. Perbaiki dulu atau
   laporkan blocker dengan jelas.
6. Beberapa hal masih **PR terbuka** — lihat `KONTEKS_REVISI_2026-07-28.md` §4 dan
   `PROGRESS.md` §1. Kalau pekerjaan hari itu menyentuh salah satunya, **berhenti dan tanya**,
   jangan menebak. Hari bertanda 🛑 di `PROMPTS_HARIAN.md` sudah menandainya di depan.
7. **Margin jadwal nol.** Kalau sebuah hari meleset ≥ 0,5 hari, katakan hari itu juga —
   jangan diserap diam-diam ke hari berikutnya. Tidak ada lagi daftar potong yang tersisa.
