import { MigrationInterface, QueryRunner } from 'typeorm';

// 9 Des 2026 (keputusan user, belum dikonfirmasi ulang ke klien) — diskon
// FAKTUR dalam rupiah dihidupkan lagi di Faktur Penjualan, untuk potongan
// harga atas faktur tanpa barang kembali (mis. kompensasi barang kemasan
// lama). Diskon BARIS dan diskon faktur PERSEN tetap di-drop (paket R5,
// FP3). Jurnalnya kembali memakai metode bruto: Diskon Penjualan (D), jadi
// akun ini wajib aktif lagi (dinonaktifkan migration 1785080602966).
export class ReactivateSalesDiscountAccount1785080602989 implements MigrationInterface {
  name = 'ReactivateSalesDiscountAccount1785080602989';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE chart_of_accounts SET is_active = true WHERE code = '04.110.00003';`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE chart_of_accounts SET is_active = false WHERE code = '04.110.00003';`,
    );
  }
}
