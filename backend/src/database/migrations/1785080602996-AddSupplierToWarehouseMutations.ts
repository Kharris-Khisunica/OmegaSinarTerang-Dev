import { MigrationInterface, QueryRunner } from 'typeorm';

// Input Barang Rusak (keputusan user 14 Des 2026, belum dikonfirmasi ulang ke
// klien): mutasi STORE -> BAD_STOCK boleh menyebut supplier asal barang. Stok
// saldo awal (sheet "Stok") tidak punya supplier, sehingga tanpa ini barang
// rusak dari stok lama tidak pernah muncul di Retur Pembelian. Lot BS hasil
// mutasi ber-supplier diberi supplier ini (lihat StockRecorderService.transfer).
// Kolom ini hanya jejak dokumen — sumber kebenaran tetap
// stock_cost_lots.supplier_id.
export class AddSupplierToWarehouseMutations1785080602996 implements MigrationInterface {
  name = 'AddSupplierToWarehouseMutations1785080602996';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE warehouse_mutations
        ADD COLUMN supplier_id UUID NULL REFERENCES suppliers(id)
    `);
    await queryRunner.query(`
      ALTER TABLE warehouse_mutations
        ADD CONSTRAINT warehouse_mutations_supplier_transfer_check CHECK (
          supplier_id IS NULL OR mutation_type = 'TRANSFER'
        )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const rows = (await queryRunner.query(
      `SELECT COUNT(*)::text AS count FROM warehouse_mutations WHERE supplier_id IS NOT NULL`,
    )) as { count: string }[];
    if (Number(rows[0].count) > 0) {
      throw new Error(
        'Ada mutasi barang rusak ber-supplier — migrasi ini tidak bisa dibalik tanpa kehilangan data.',
      );
    }
    await queryRunner.query(
      `ALTER TABLE warehouse_mutations DROP CONSTRAINT warehouse_mutations_supplier_transfer_check`,
    );
    await queryRunner.query(
      `ALTER TABLE warehouse_mutations DROP COLUMN supplier_id`,
    );
  }
}
