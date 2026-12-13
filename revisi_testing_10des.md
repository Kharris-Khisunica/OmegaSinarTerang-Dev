# Feedback User Testing — 10 Des 2026

Sumber: catatan WhatsApp testing 10 Des 2026. Keputusan user 12 Des 2026.
Status: ✅ = dikerjakan 12 Des (build/lint/test hijau, **belum diuji manual di browser**, belum di-commit).

| # | Catatan | Status | Keterangan |
|---|---|---|---|
| 1 | Salesman di SO opsional | ✅ | SO tanpa salesman → salesman faktur diisi manual. SO bersalesman tetap mengunci faktur. Migration `1785080602990`. |
| 2 | Double click untuk ubah | ✅ | `DataTable` prop `onRowDblclick`. Daftar dokumen → detail; grid baris entri → Ubah baris; master data → Ubah. |
| 3 | Sort SO default nomor | ✅ | FE + BE default `orderNumber desc`. |
| 4 | Dibawa balik karena ditolak sebagian | ✅ | Opsi A: Retur Penjualan punya Tujuan Barang `BAD_STOCK` / `STORE`. Migration `1785080602991`. |
| 5 | Barter barang (Toko Zia / Bapak A) | ✅ | Dokumen baru **Kompensasi Hutang-Piutang** (`KP`, Kas & Bank): pilih pihak sebagai pelanggan + sebagai supplier, centang faktur terbuka kedua sisi, Hutang Usaha (D) / Piutang (K). Sisa hutang dibayar lewat Pengeluaran Kas. Ikut kunci cetak & Laporan Kontinuitas, VOID tanpa revisi. Migration `1785080602993`. |
| 6 | Pak Andri hapus | ⏭ | Diabaikan (keputusan user). |
| 7 | Lihat harga dari stock | ✅ | Kolom Harga Pokok (per satuan terbesar) di Master Produk, hanya MASTER/SUPERVISOR. |
| 8 | Tandai lunas otomatis | ⏭ | Tetap centang manual (keputusan user). |
| 9 | Akun biaya di entri Biaya Operasional | ⏭ | Skip dulu. |
| 10 | Neraca | ✅ | Laporan > Neraca, MASTER+SUPERVISOR, export Excel/PDF. |
| 11 | Saldo awal barang titipan | ✅ | **Titipan BS** (dititip untuk ditukar, nilainya dipotong dari tagihan — jawaban user 12 Des): tidak perlu fitur baru, diproses sebagai Retur Penjualan Tanpa Faktur. **Titipan "gudang kedua"** (12 Des): sheet `Titipan` di impor Saldo Awal (Kode Pelanggan, Kode Produk, Qty, Satuan) → mutasi GD `is_opening_balance` tanpa faktur/stok/jurnal, tampil "Saldo Awal" di Laporan Titipan. Salah input: `void-opening-balance.js batal-titipan <GD>`. Diuji di browser 12 Des. |
| 12 | Format tanggal MM/DD vs DD/MM | ✅ | Komponen `DateInput`, selalu DD/MM/YYYY, menggantikan 21 input tanggal bawaan browser. |
| 13 | Setelah Enter kursor ke field paling atas | ✅ | `LineModal`: setelah Enter menyimpan baris & membuka baris baru, fokus ke field pertama. |
| 14 | Hapus pop-up Faktur Tersimpan (pembelian) | ✅ | Diganti notifikasi singkat dengan tombol Lihat Detail. |
| 15 | Saldo awal barang BS | ✅ | Sheet `Stok BS` di template impor (kolom Kode Supplier Asal opsional). Retur BS atas barang sebelum saldo awal: Retur Penjualan **Tanpa Faktur** (sementara) — harga pokok = harga pokok terakhir produk, barang masuk Bad Stock, dipotongkan ke faktur terbuka atau Tunai. Dimatikan MASTER di Pengaturan (`allow_pre_opening_sales_return`) begitu stok lama habis. Migration `1785080602992`. |
| 16 | Faktur tgl 5 dipotong retur dari faktur tgl 4 | ✅ | Retur Penjualan field **Dipotongkan ke Faktur** (default faktur asal; boleh faktur terbuka lain milik pelanggan yang sama). HPP tetap dari faktur asal. Nota faktur mencetak `POTONGAN RETUR … / SISA TAGIHAN`. Faktur yang sudah dipotong retur lain / dikompensasi tidak bisa di-VOID/direvisi sebelum dokumen itu di-VOID. |
