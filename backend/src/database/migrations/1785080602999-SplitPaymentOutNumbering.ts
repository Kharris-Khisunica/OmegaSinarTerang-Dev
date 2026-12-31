import { MigrationInterface, QueryRunner } from 'typeorm';

// Pengeluaran Kas memakai deret nomor sendiri `PH/...` (keputusan user 31 Des
// 2026); Penerimaan Kas tetap `PAY/...`. Entri Pengeluaran Kas yang terlanjur
// bernomor PAY diberi nomor PH menurut urutan nomor lamanya. Nomor PAY yang
// ditinggalkan TIDAK dipakai ulang: jejaknya di audit_logs (RENUMBER) dibaca
// Laporan Kontinuitas supaya tidak terbaca sebagai nomor hilang.
export class SplitPaymentOutNumbering1785080602999 implements MigrationInterface {
  name = 'SplitPaymentOutNumbering1785080602999';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const rows = (await queryRunner.query(`
        SELECT pb.id, pb.batch_number
          FROM payment_batches pb
         WHERE pb.batch_number ~ '^PAY/.+-[0-9]{8}$'
           AND EXISTS (SELECT 1 FROM payments p
                        WHERE p.payment_batch_id = pb.id
                          AND p.invoice_type = 'PURCHASE')
         ORDER BY RIGHT(pb.batch_number, 8)
      `)) as { id: string; batch_number: string }[];
    for (const row of rows) {
      const period = row.batch_number.slice(-8, -4);
      const counter = (await queryRunner.query(
        `INSERT INTO document_counters (doc_type, period, last_number)
         VALUES ('PAYMENT_OUT', $1, 1)
         ON CONFLICT (doc_type, period)
         DO UPDATE SET last_number = document_counters.last_number + 1
         RETURNING last_number`,
        [period],
      )) as { last_number: number }[];
      const seq = String(counter[0].last_number).padStart(4, '0');
      const newNumber = `PH/${row.batch_number.slice(4, -4)}${seq}`;
      await this.rename(queryRunner, row.id, row.batch_number, newNumber);
      await queryRunner.query(
        `INSERT INTO audit_logs (action, entity, entity_id, before_data, after_data)
         VALUES ('RENUMBER', 'payment_batches', $1,
                 jsonb_build_object('documentNumber', $2::text),
                 jsonb_build_object('documentNumber', $3::text))`,
        [row.id, row.batch_number, newNumber],
      );
    }
  }

  // Dokumen yang memang lahir bernomor PH dibiarkan (nomornya tetap sah).
  public async down(queryRunner: QueryRunner): Promise<void> {
    const rows = (await queryRunner.query(`
        SELECT entity_id, before_data->>'documentNumber' AS old,
               after_data->>'documentNumber' AS new
          FROM audit_logs
         WHERE action = 'RENUMBER' AND entity = 'payment_batches'
      `)) as { entity_id: string; old: string; new: string }[];
    for (const row of rows) {
      await this.rename(queryRunner, row.entity_id, row.new, row.old);
    }
    await queryRunner.query(
      `DELETE FROM audit_logs WHERE action = 'RENUMBER' AND entity = 'payment_batches'`,
    );
    await queryRunner.query(`
      DELETE FROM document_counters dc
       WHERE dc.doc_type = 'PAYMENT_OUT'
         AND NOT EXISTS (SELECT 1 FROM payment_batches pb
                          WHERE pb.batch_number LIKE 'PH/%-' || dc.period || '____')
    `);
  }

  /** Nomor + teks keterangan jurnalnya (termasuk pembalik). Nominal tidak disentuh. */
  private async rename(
    queryRunner: QueryRunner,
    batchId: string,
    from: string,
    to: string,
  ): Promise<void> {
    await queryRunner.query(
      `UPDATE payment_batches SET batch_number = $2 WHERE id = $1`,
      [batchId, to],
    );
    const entries = `
      SELECT id FROM journal_entries
       WHERE source_type = 'PAYMENT' AND source_id = $1
      UNION
      SELECT r.id FROM journal_entries r
        JOIN journal_entries o ON o.id = r.reversed_entry_id
       WHERE o.source_type = 'PAYMENT' AND o.source_id = $1`;
    await queryRunner.query(
      `UPDATE journal_entries SET description = replace(description, $2, $3)
        WHERE id IN (${entries}) AND strpos(description, $2) > 0`,
      [batchId, from, to],
    );
    await queryRunner.query(
      `UPDATE journal_entry_lines SET description = replace(description, $2, $3)
        WHERE journal_entry_id IN (${entries}) AND strpos(description, $2) > 0`,
      [batchId, from, to],
    );
  }
}
