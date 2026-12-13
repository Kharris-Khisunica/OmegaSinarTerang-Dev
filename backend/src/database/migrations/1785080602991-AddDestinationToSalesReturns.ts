import { MigrationInterface, QueryRunner } from 'typeorm';

// Feedback testing 10 Des 2026 #4 (keputusan user 12 Des 2026, opsi A —
// belum dikonfirmasi ulang ke klien): barang diantar 100, diterima toko
// pelanggan hanya 70 -> 30 sisanya dibawa balik dalam keadaan BAIK. Retur
// Penjualan sekarang punya tujuan: BAD_STOCK (default, pola lama — barang
// rusak/retur biasa) atau STORE (barang ditolak saat pengiriman, kembali ke
// stok jual). Baris lama otomatis BAD_STOCK — memang begitu adanya.
export class AddDestinationToSalesReturns1785080602991 implements MigrationInterface {
  name = 'AddDestinationToSalesReturns1785080602991';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE sales_returns
      ADD COLUMN destination VARCHAR(20) NOT NULL DEFAULT 'BAD_STOCK'
      CONSTRAINT sales_returns_destination_check
      CHECK (destination IN ('BAD_STOCK', 'STORE'))
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE sales_returns DROP COLUMN destination`,
    );
  }
}
