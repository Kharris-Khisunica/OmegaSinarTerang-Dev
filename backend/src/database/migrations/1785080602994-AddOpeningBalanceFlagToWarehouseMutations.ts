import { MigrationInterface, QueryRunner } from 'typeorm';

// Saldo awal barang titipan "gudang kedua" (feedback testing 10 Des #11,
// keputusan user 12 Des 2026 — belum dikonfirmasi ulang ke klien): barang
// yang SUDAH dibeli & dibayar pelanggan SEBELUM saldo awal tapi masih
// disimpan di toko. Tidak punya faktur di sistem, jadi mutasi titipannya
// (TITIPAN_PELANGGAN, tanpa stok/jurnal — CLAUDE.md §3 "Gudang") dibuat dari
// sheet "Titipan" impor Saldo Awal dengan sales_invoice_id NULL dan penanda
// ini, bertanggal settings.opening_balance_date.
export class AddOpeningBalanceFlagToWarehouseMutations1785080602994 implements MigrationInterface {
  name = 'AddOpeningBalanceFlagToWarehouseMutations1785080602994';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE warehouse_mutations
        ADD COLUMN is_opening_balance BOOLEAN NOT NULL DEFAULT false
    `);
    await queryRunner.query(`
      ALTER TABLE warehouse_mutations
        ADD CONSTRAINT warehouse_mutations_opening_titipan_check CHECK (
          NOT is_opening_balance
          OR (mutation_type = 'TITIPAN_PELANGGAN' AND sales_invoice_id IS NULL)
        )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const rows = (await queryRunner.query(
      `SELECT COUNT(*)::text AS count FROM warehouse_mutations WHERE is_opening_balance`,
    )) as { count: string }[];
    if (Number(rows[0].count) > 0) {
      throw new Error(
        'Ada mutasi titipan saldo awal — migrasi ini tidak bisa dibalik tanpa menghapus data.',
      );
    }
    await queryRunner.query(
      `ALTER TABLE warehouse_mutations DROP CONSTRAINT warehouse_mutations_opening_titipan_check`,
    );
    await queryRunner.query(
      `ALTER TABLE warehouse_mutations DROP COLUMN is_opening_balance`,
    );
  }
}
