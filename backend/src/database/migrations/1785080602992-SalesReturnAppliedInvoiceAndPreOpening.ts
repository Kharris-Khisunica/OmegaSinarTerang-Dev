import { MigrationInterface, QueryRunner } from 'typeorm';

// Keputusan user 12 Des 2026 (feedback testing 10 Des, belum dikonfirmasi
// ulang ke klien):
//
// 1. "Dipotongkan ke faktur" — retur REDUCE_INVOICE boleh mengurangi sisa
//    tagihan faktur LAIN milik pelanggan yang sama (faktur tgl 5 dipotong
//    retur barang dari faktur tgl 4). applied_invoice_id NULL = faktur asal
//    (perilaku lama). Jurnal tidak berubah (Piutang K per pelanggan).
//
// 2. Retur TANPA faktur (source_kind = 'PRE_OPENING') — sementara, untuk
//    barang BS yang terjual SEBELUM saldo awal (tidak punya faktur di
//    sistem). Digerbangi settings.allow_pre_opening_sales_return yang
//    dimatikan MASTER begitu stok lama habis. Baris retur jenis ini tidak
//    menunjuk baris faktur; satuannya disimpan di unit_id.
export class SalesReturnAppliedInvoiceAndPreOpening1785080602992 implements MigrationInterface {
  name = 'SalesReturnAppliedInvoiceAndPreOpening1785080602992';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE sales_returns
        ADD COLUMN applied_invoice_id UUID REFERENCES sales_invoices(id),
        ADD COLUMN source_kind VARCHAR(20) NOT NULL DEFAULT 'INVOICE'
          CONSTRAINT sales_returns_source_kind_check
          CHECK (source_kind IN ('INVOICE', 'PRE_OPENING')),
        ALTER COLUMN sales_invoice_id DROP NOT NULL
    `);
    await queryRunner.query(`
      ALTER TABLE sales_returns
        ADD CONSTRAINT sales_returns_source_invoice_check CHECK (
          (source_kind = 'INVOICE' AND sales_invoice_id IS NOT NULL)
          OR (source_kind = 'PRE_OPENING' AND sales_invoice_id IS NULL)
        )
    `);
    await queryRunner.query(
      `CREATE INDEX idx_sales_returns_applied_invoice ON sales_returns (applied_invoice_id)`,
    );
    await queryRunner.query(`
      ALTER TABLE sales_return_lines
        ALTER COLUMN sales_invoice_line_id DROP NOT NULL,
        ADD COLUMN unit_id UUID REFERENCES units(id)
    `);
    await queryRunner.query(`
      INSERT INTO settings (key, value, value_type) VALUES
      ('allow_pre_opening_sales_return', 'true', 'BOOLEAN')
      ON CONFLICT (key) DO NOTHING
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const rows = (await queryRunner.query(
      `SELECT COUNT(*)::text AS count FROM sales_returns WHERE source_kind = 'PRE_OPENING'`,
    )) as { count: string }[];
    if (Number(rows[0].count) > 0) {
      throw new Error(
        'Ada Retur Penjualan tanpa faktur (PRE_OPENING) — migrasi ini tidak bisa dibalik tanpa menghapus data.',
      );
    }
    await queryRunner.query(
      `DELETE FROM settings WHERE key = 'allow_pre_opening_sales_return'`,
    );
    await queryRunner.query(`
      ALTER TABLE sales_return_lines
        DROP COLUMN unit_id,
        ALTER COLUMN sales_invoice_line_id SET NOT NULL
    `);
    await queryRunner.query(`DROP INDEX idx_sales_returns_applied_invoice`);
    await queryRunner.query(`
      ALTER TABLE sales_returns
        DROP CONSTRAINT sales_returns_source_invoice_check,
        DROP COLUMN source_kind,
        DROP COLUMN applied_invoice_id,
        ALTER COLUMN sales_invoice_id SET NOT NULL
    `);
  }
}
