import { MigrationInterface, QueryRunner } from 'typeorm';

// Laporan Harian + Tutup Kas Harian (13 Des 2026, keputusan user — belum
// dikonfirmasi ulang ke klien, pola sama Payment §2.12). Template dari
// docs/BUKU NOMOR SALES ORDER 2026.xlsx sheet GT1-GT4.
//
// "Tutup Kas Harian" BUKAN tutup bulan (CLAUDE.md §2.15, tetap pasca-MVP)
// dan TIDAK mengunci tanggal apa pun (PeriodLockValidator tidak disentuh).
// Ia hanya menerbitkan dua Pindah Buku Kas (PB) dalam satu transaction:
//   1. Kas Toko -> Kas Kecil = target saldo Kas Kecil - saldo Kas Kecil
//   2. Kas Toko -> Kas Besar = sisa saldo Kas Toko (UANG SETOR KE BAPAK)
// dan mencatat satu baris per tanggal di tabel ini (satu POSTED per tanggal,
// VOID membatalkan kedua PB lewat VoidEngine).
//
// Akun kas dibaca dari settings (kode akun, bukan UUID, supaya terbaca di
// layar Pengaturan) — tidak di-hardcode di service.
export class CreateDailyCashClosings1785080602995 implements MigrationInterface {
  name = 'CreateDailyCashClosings1785080602995';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TYPE daily_cash_closing_posting_status AS ENUM ('POSTED', 'VOIDED');
    `);
    await queryRunner.query(`
      CREATE TABLE daily_cash_closings (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        closing_date DATE NOT NULL,
        store_cash_balance NUMERIC(16,2) NOT NULL,
        petty_cash_balance NUMERIC(16,2) NOT NULL,
        petty_cash_target NUMERIC(16,2) NOT NULL,
        refill_amount NUMERIC(16,2) NOT NULL,
        deposit_amount NUMERIC(16,2) NOT NULL,
        refill_transfer_id UUID REFERENCES cash_transfers(id),
        deposit_transfer_id UUID REFERENCES cash_transfers(id),
        note TEXT,
        posting_status daily_cash_closing_posting_status NOT NULL DEFAULT 'POSTED',
        void_reason_code VARCHAR(100),
        void_reason_note TEXT,
        voided_by UUID REFERENCES users(id),
        voided_at TIMESTAMPTZ,
        created_by UUID NOT NULL REFERENCES users(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CHECK (refill_amount >= 0),
        CHECK (deposit_amount >= 0),
        CHECK ((refill_amount > 0) = (refill_transfer_id IS NOT NULL)),
        CHECK ((deposit_amount > 0) = (deposit_transfer_id IS NOT NULL))
      );
    `);
    // Satu penutupan aktif per tanggal. VOIDED boleh berulang (riwayat).
    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_daily_cash_closings_active_date
        ON daily_cash_closings (closing_date)
        WHERE posting_status = 'POSTED';
    `);
    await queryRunner.query(`
      CREATE TRIGGER daily_cash_closings_set_updated_at
      BEFORE UPDATE ON daily_cash_closings
      FOR EACH ROW
      EXECUTE FUNCTION set_updated_at();
    `);

    await queryRunner.query(`
      INSERT INTO settings (key, value, value_type) VALUES
      ('petty_cash_target_balance', '1000000', 'NUMBER'),
      ('petty_cash_account_code', '01.110.00001', 'STRING'),
      ('store_cash_account_code', '01.110.00002', 'STRING'),
      ('main_cash_account_code', '01.110.00003', 'STRING')
      ON CONFLICT (key) DO NOTHING;
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const rows = (await queryRunner.query(
      `SELECT COUNT(*)::text AS count FROM daily_cash_closings`,
    )) as { count: string }[];
    if (Number(rows[0].count) > 0) {
      throw new Error(
        'Sudah ada Tutup Kas Harian — migrasi ini tidak bisa dibalik tanpa menghapus data.',
      );
    }
    await queryRunner.query(`
      DELETE FROM settings WHERE key IN (
        'petty_cash_target_balance', 'petty_cash_account_code',
        'store_cash_account_code', 'main_cash_account_code'
      );
    `);
    await queryRunner.query(
      `DROP TRIGGER IF EXISTS daily_cash_closings_set_updated_at ON daily_cash_closings;`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS uq_daily_cash_closings_active_date;`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS daily_cash_closings;`);
    await queryRunner.query(
      `DROP TYPE IF EXISTS daily_cash_closing_posting_status;`,
    );
  }
}
