import { MigrationInterface, QueryRunner } from 'typeorm';

// Retur Pembelian "Kurangi Hutang" memotong SATU faktur pembelian pilihan
// operator (keputusan user 31 Des 2026, pola sama sales_returns
// .applied_invoice_id). Sebelumnya jurnal mengurangi Hutang Usaha tapi sisa
// faktur & Laporan Hutang tidak ikut turun. NULL = CASH atau retur lama.
export class AddAppliedInvoiceToPurchaseReturns1785080602998 implements MigrationInterface {
  name = 'AddAppliedInvoiceToPurchaseReturns1785080602998';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE purchase_returns
        ADD COLUMN applied_invoice_id UUID REFERENCES purchase_invoices(id),
        ADD CONSTRAINT purchase_returns_applied_invoice_check
          CHECK (applied_invoice_id IS NULL OR settlement_type = 'REDUCE_INVOICE')
    `);
    await queryRunner.query(
      `CREATE INDEX idx_purchase_returns_applied_invoice ON purchase_returns (applied_invoice_id)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX idx_purchase_returns_applied_invoice`);
    await queryRunner.query(`
      ALTER TABLE purchase_returns
        DROP CONSTRAINT purchase_returns_applied_invoice_check,
        DROP COLUMN applied_invoice_id
    `);
  }
}
