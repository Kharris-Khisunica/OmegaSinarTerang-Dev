# Teks Git Commit — Hari 10 s.d. Terbaru

Format mengikuti konvensi repo: `Hari NN: <ringkasan>`.
Urutan di bawah = urutan commit yang disarankan (lama → baru).

---

## Hari 10 — StockRecorder + FIFO (SUDAH DI-COMMIT: 0ca1d65)

```
Hari 10: StockRecorder + FIFO, tabel stok

- StockRecorderService: recordIn/recordOut/transfer dengan FIFO (SELECT FOR UPDATE, lot_date tertua),
  stok minus diizinkan + stockWarning, fallback cost = lot terakhir unit_cost > 0
- Migration: stock_movements, product_stock_balance, stock_cost_lots (supplier_id nullable),
  stock_cost_consumptions; sequence kode brands/units/salesmen
- StockRecorderModule didaftarkan ke AppModule
```

## Hari 11 — Integration Test 5 Invarian + VOID Engine

```
Hari 11: VoidEngine, TaxRates, 5 invarian akuntansi + dashboard/nav FE

- VoidEngineService: jurnal pembalik bertanggal hari ini, void_reason, unique index reversed_entry_id
- PeriodLockValidator sebagai satu titik masuk (MVP: backdate 2 hari)
- Modul tax_rates (effective_from/effective_to), AccountResolver
- Integration test 5 invarian (jurnal balance, stok = jumlah lot, dst.)
- FE: dashboard & navigasi per role
```

## Hari 12 — Jurnal Manual & Saldo Awal

```
Hari 12: mesin Jurnal Manual (JE) + alur Saldo Awal bertanggal 1 Sep

- journal-manual: ditolak untuk akun Persediaan/Piutang/Hutang, hanya MASTER
- opening-balance: stok, piutang, hutang satu alur lewat StockRecorder + JournalPoster,
  dikecualikan eksplisit dari validator backdate
- Setting opening_balance_date; flag akun persediaan/hutang di chart_of_accounts
```

## Hari 13 — Mutasi Gudang lanjutan

```
Hari 13: penyempurnaan Mutasi Gudang (unit_cost read-only, referensi faktur penjualan)

- unit_cost mutasi hanya informasi, tidak bisa diketik
- Nota mutasi tanpa nilai, ikut kunci cetak
- warehouse_mutations menyimpan rujukan faktur penjualan (titipan)
```

## Hari 14 — Faktur Pembelian

```
Hari 14: Faktur Pembelian (B1) BE + FE

- Tiga tanggal terpisah: receipt_date (lot_date FIFO), supplier_invoice_date, due_date
- Baris bonus is_bonus (unit_price 0, lot unit_cost 0), PPN masukan sesuai company_is_pkp
- Jurnal Persediaan/PPN Masukan/Hutang Usaha; selalu masuk gudang STORE
- Migration CreatePurchaseInvoices
```

## Hari 15 — Edit/VOID Pembelian + Kunci Cetak Generik

```
Hari 15: Edit/VOID Faktur Pembelian + kunci cetak generik (7 dokumen)

- PrintLockService: print_status NOT_PRINTED/PRINTED/PRINT_CANCELLED, print_count, revision_number
- Edit/VOID setelah cetak wajib UNLOCK_PRINT + intent EDIT|VOID + reason (satu permintaan, satu persetujuan)
- Cetak ulang VOIDED boleh dengan tanda VOID
- assertLotsUnconsumed: faktur yang barangnya sudah terjual sebagian tidak bisa di-VOID
```

## Hari 16 / 16A / 16B — Retur Pembelian + sisipan Frontend

```
Hari 16: Retur Pembelian (RB) dari BAD_STOCK; Hari 16A-16B: sisipan rapi-rapi FE

- RB: pilih supplier -> BS disaring ke produk supplier itu, Selisih Retur Pembelian dua arah
- Akun flag purchase_return_diff pada COA
- 16A/16B (FE saja): penyeragaman DataTable/CrudFormPage dan layar sesuai PANDUAN_UI.md
```

## Hari 17 / 17A — Biaya Operasional + Restrukturisasi COA

```
Hari 17: Biaya Operasional + approval kas besar; Hari 17A: restrukturisasi bagan akun (108 akun)

- Biaya operasional (KK) per akun kas, StepUp 412 untuk pengeluaran Kas Besar (requires_outflow_approval)
- 17A: COA v2 hasil rekonsiliasi laporan Juli klien, header Grup/Kategori is_postable = false,
  akun kas & bank di-seed, 11 akun generik 52xx dihapus
- JournalPoster: validasi ke-6 (akun harus is_postable)
- FE: CRUD COA tree, layar biaya operasional
```

## Hari 18 — CRUD COA penuh untuk MASTER

```
Hari 18: CRUD COA penuh untuk MASTER + kunci customers.ar_account_id

- POST/PATCH/DELETE /chart-of-accounts hanya MASTER, akun piutang customer dikunci selama saldo belum nol
- FE: layar CRUD COA (tree)
```

## Hari 19 — Sales Order + Saluran Penjualan

```
Hari 19: Sales Order (SO) + saluran PENGIRIMAN/TOKO

- Enum sales_channel, SO wajib untuk PENGIRIMAN, tidak menahan stok, tidak ikut kunci cetak
- Migration CreateSalesOrders
```

## Hari 20 — Price Suggestion + skema Faktur Penjualan

```
Hari 20: price-suggestion + skema Faktur Penjualan (JL) + mulai form FE + endpoint sisa stok

- price-suggestion: 10 transaksi terakhir, fallback 3 tingkat, indeks (customer_id, product_id, unit_id, id DESC)
- Migration sales_invoices (customer_id didenormalisasi ke sales_invoice_lines)
```

## Hari 21 — POST Faktur Penjualan + FE penuh

```
Hari 21: POST /sales-invoices alur penuh + batas jual di bawah harga pokok + FE Faktur Penjualan

- Rumus bruto: Diskon Penjualan kontra pendapatan, HPP dari FIFO (unit_cost_fifo), tanpa pembulatan
- SELL_BELOW_COST: satu permintaan per faktur, lot bonus nol dilewati
- ArAccountResolver: customer.ar_account_id ?? default
- FE: grid, Ctrl+H/Ctrl+D, riwayat harga, sisa stok, modal tambah pelanggan
```

## Hari 22 / 22A — Edit/VOID Penjualan + Cetak Nota A5 + Pengecekan Invoice

```
Hari 22: Edit/VOID Faktur Penjualan + cetak nota A5; Hari 22A: Pengecekan Invoice Harian

- Edit bersyarat + VOID lewat kunci cetak
- Nota A5 landscape, 14 baris/halaman, audit cetak
- review_status BELUM_DICEK/DISETUJUI/BERMASALAH, halaman pengecekan untuk SUPERVISOR
```

## Hari 23 — Retur Penjualan

```
Hari 23: Retur Penjualan (RJ) wajib menunjuk faktur asal

- HPP dari unit_cost_fifo faktur asal, barang selalu ke BAD_STOCK
- settlement_type REDUCE_INVOICE | CASH
- Akun Retur Penjualan (kontra pendapatan)
```

## Hari 24 — Master Kendaraan + skema Surat Jalan

```
Hari 24: Master Kendaraan + skema Surat Jalan (SJ), status pengiriman
```

## Hari 25 — Endpoint + cetak Surat Jalan

```
Hari 25: Endpoint Surat Jalan, halaman daftar/detail/cetak A5, kunci cetak penuh, tombol "Buat Surat Jalan" dari faktur
```

## Hari 26 — Payment (skema + preview)

```
Hari 26: Payment (PAY) skema + preview alokasi pembayaran
```

## Hari 27 — Payment confirm + Selisih Pembayaran

```
Hari 27: POST /payments/confirm, Selisih Pembayaran (satu akun dua arah), VOID payment batch, kwitansi A5

- Selisih hanya saat faktur dinyatakan lunas; > Rp 10.000 ditandai di layar pengecekan
- Metode pembayaran dipindah ke level baris faktur, preview-allocation dihapus
- REDUCE_INVOICE atas faktur bulan tertutup tetap diizinkan
```

## Hari 28 — Laporan Kontinuitas Nomor Dokumen

```
Hari 28: Laporan Kontinuitas Nomor Dokumen per jenis per periode + export Excel (BE + FE)
```

## Hari 29 — Laporan Stok & Barang Titipan

```
Hari 29: Laporan Stok, Laporan Barang Titipan, worksheet Stok Opname (BE + FE)
```

## Hari 30 — Laporan Penjualan, Piutang, Hutang

```
Hari 30: Laporan Penjualan/Piutang/Hutang (un-postponed 03 Sep) + aging bucket setting

- Perlu dikonfirmasi ke klien (keputusan kerja)
```

## Hari 31 — Rekap Kas Harian + utang teknis

```
Hari 31: Rekap Kas Harian + pelunasan utang teknis
```

## Hari 32 — Rekonsiliasi Stok

```
Hari 32: Rekonsiliasi stok + query manual retur & stok minus (docs/queries.md)
```

## Hari 32A — Biaya Operasional lanjutan, Pindah Buku Kas, Laporan Biaya

```
Hari 32A: Biaya Operasional (satu bukti per hari per akun, review_status), Pindah Buku Kas (PB), Laporan Biaya Operasional

- Header operational_expense_documents + lines, edit bebas sebelum DISETUJUI, backdate 7 hari
- Master Pekerja & kendaraan di baris biaya (BBM, upah angkut), Kasbon via Piutang Karyawan
- Akun Ongkos Kirim Pembelian & Ongkos Bongkar Barang Masuk
- Pindah Buku Kas: approval setelah-fakta (bukan 412), tab Pengecekan
- POST /operational-expenses/batch (paket R10), laporan rekap per akun + Excel
```

---

# Hari tambahan: paket revisi hasil testing klien (R1–R11, 09–20 Sep 2026)

Dinomori sesudah Hari 32A, satu hari per kelompok paket. Seluruh keputusan K1–K7, A1–A5 dan L1
**belum dikonfirmasi klien** (`docs/KONFIRMASI_KLIEN_REVISI.md`).

## Hari 33 — Fondasi UI + Penamaan Produk (R1, R2)

```
Hari 33: huruf besar otomatis, MoneyInput/QtyInput, sidebar bersarang, display_name produk

- R1: toUpperTrim di 9 modul master + backfill, perbaikan race condition document_counters
- R2: display_name Merek·Kemasan·Keterangan·Ukuran·UoM (asumsi A5), kode produk tidak disentuh
```

## Hari 34 — Sisa Stok + Alur SO → Faktur → Surat Jalan (R3, R4)

```
Hari 34: StockBadge terhubung di Sales Order & Faktur Pembelian, jalan masuk SO -> Faktur -> Surat Jalan (FE saja)
```

## Hari 35 — Faktur Penjualan: diskon, kunci harga, cetak (R5)

```
Hari 35: diskon penjualan dihilangkan dari layar & nota, Ctrl+H/Ctrl+D dicabut, baris PPN nol tidak dicetak

- Kolom diskon tetap di DB (faktur lama terbaca), DTO menolak nilai != 0
```

## Hari 36 — Revisi di Tempat Faktur (R6)

```
Hari 36: DocumentReviseService + PATCH /sales-invoices/:id/revise & /purchase-invoices/:id/revise

- Nomor tetap, revision_number++, jurnal+stok lama dibalik, posting ulang bertanggal dokumen asli
- stock_cost_lots.movement_id; SELL_BELOW_COST dievaluasi ulang; jendela revisi 2 hari
```

## Hari 37 — Faktur Pembelian: diskon & nomor supplier (R7, BE saja)

```
Hari 37: Faktur Pembelian tanpa diskon baris, diskon faktur rupiah saja -> akun Diskon Pembelian (07.110.00005)

- Harga pokok eksak tanpa residu; supplier_invoice_no opsional; rumus baru berlaku maju
- BE saja: form FE pembelian/faktur belum disentuh
```

## Hari 38 — Mutasi Gudang: Titipan per Faktur (R8)

```
Hari 38: titipan pelanggan wajib memilih faktur penjualan asal (K7)
```

## Hari 39 — Kas & Bank multi-baris + Biaya Operasional batch (R9, R10)

```
Hari 39: Pindah Buku Kas + tab Pengecekan (R9), entri batch Biaya Operasional (R10)
```

## Hari 40 — Laporan (R11)

```
Hari 40: Stok Opname dibatasi MASTER+SUPERVISOR (L1), filter salesman di rincian Laporan Penjualan (L2)

- Export PDF laporan (A4) dikembalikan di halaman laporan/*
```

## Hari 41 — Salesman pada Sales Order (02 Okt 2026)

```
Hari 41: Sales Order menyimpan salesman (PJ); faktur PENGIRIMAN mengunci salesman dari SO

- Migration AddSalesmanToSalesOrders
- dto.salesmanId diabaikan untuk faktur dari SO, PATCH faktur menolak ubah salesman bila ada salesOrderId
- Field Salesman di FE read-only untuk saluran PENGIRIMAN
```

---

## Alternatif: SATU commit gabungan

Seluruh pekerjaan Hari 10 s.d. terbaru saat ini masih **belum di-commit** (±246 file berubah). Kalau ingin satu commit:

```
Hari 10-41: engine stok/FIFO, pembelian, penjualan, retur, surat jalan, payment, laporan, biaya operasional, paket revisi testing klien

Engine: StockRecorder FIFO, VoidEngine, PeriodLockValidator, kunci cetak generik, DocumentReviseService
Transaksi: Mutasi Gudang, Faktur Pembelian, Retur Pembelian, Sales Order, Faktur Penjualan, Retur Penjualan,
           Surat Jalan, Payment + Selisih Pembayaran, Biaya Operasional, Pindah Buku Kas
Akuntansi: restrukturisasi COA v2, Jurnal Manual, Saldo Awal, diskon pembelian
Laporan: Kontinuitas Nomor, Stok, Barang Titipan, Penjualan/Piutang/Hutang, Rekap Kas Harian, Biaya Operasional,
         Stok Opname, Rekonsiliasi Stok
```
