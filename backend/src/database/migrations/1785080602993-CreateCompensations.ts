import { MigrationInterface, QueryRunner } from 'typeorm';

// Kompensasi Hutang-Piutang, dokumen KP (keputusan user 12 Des 2026 —
// feedback testing 10 Des #5, belum dikonfirmasi ulang ke klien).
//
// Kasus barter: toko membeli 100 jt dari Bapak A (hutang), Bapak A membeli
// 70 jt dari toko (piutang) -> 70 jt saling dikompensasikan, toko cukup
// membayar sisa 30 jt lewat Pengeluaran Kas. Jual-beli tetap dicatat lewat
// Faktur Pembelian & Faktur Penjualan biasa (stok/FIFO/HPP tidak tersentuh);
// dokumen ini HANYA mengurus uangnya:
//   Hutang Usaha (D) amount / Piutang pelanggan (K) amount
// Baris = faktur penjualan & faktur pembelian yang dikompensasikan;
// Σ baris SALES = Σ baris PURCHASE = amount (divalidasi service).
// Ikut kunci cetak §2.16 (kolom print_* sama dokumen lain), VOID lewat
// VoidEngineService (jurnal pembalik bertanggal hari ini).
export class CreateCompensations1785080602993 implements MigrationInterface {
  name = 'CreateCompensations1785080602993';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE compensations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        compensation_number VARCHAR(50) NOT NULL UNIQUE,
        compensation_date DATE NOT NULL,
        customer_id UUID NOT NULL REFERENCES customers(id),
        supplier_id UUID NOT NULL REFERENCES suppliers(id),
        amount NUMERIC(16,2) NOT NULL CHECK (amount > 0),
        notes TEXT,
        posting_status VARCHAR(20) NOT NULL DEFAULT 'POSTED'
          CHECK (posting_status IN ('POSTED', 'VOIDED')),
        print_status VARCHAR(20) NOT NULL DEFAULT 'NOT_PRINTED'
          CHECK (print_status IN ('NOT_PRINTED', 'PRINTED', 'PRINT_CANCELLED')),
        print_count INTEGER NOT NULL DEFAULT 0,
        printed_at TIMESTAMPTZ,
        revision_number INTEGER NOT NULL DEFAULT 0,
        void_reason_code VARCHAR(100),
        void_reason_note TEXT,
        created_by UUID NOT NULL REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE TRIGGER compensations_set_updated_at
      BEFORE UPDATE ON compensations
      FOR EACH ROW
      EXECUTE FUNCTION set_updated_at()
    `);
    await queryRunner.query(`
      CREATE TABLE compensation_lines (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        compensation_id UUID NOT NULL REFERENCES compensations(id),
        line_order INTEGER NOT NULL,
        invoice_type payment_invoice_type NOT NULL,
        invoice_id UUID NOT NULL,
        amount NUMERIC(16,2) NOT NULL CHECK (amount > 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(
      `CREATE INDEX idx_compensation_lines_invoice ON compensation_lines (invoice_type, invoice_id)`,
    );
    await queryRunner.query(
      `CREATE INDEX idx_compensation_lines_compensation ON compensation_lines (compensation_id)`,
    );
    await queryRunner.query(
      `CREATE INDEX idx_compensations_date ON compensations (compensation_date)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE compensation_lines`);
    await queryRunner.query(
      `DROP TRIGGER IF EXISTS compensations_set_updated_at ON compensations`,
    );
    await queryRunner.query(`DROP TABLE compensations`);
    await queryRunner.query(
      `DELETE FROM document_counters WHERE doc_type = 'COMPENSATION'`,
    );
  }
}
