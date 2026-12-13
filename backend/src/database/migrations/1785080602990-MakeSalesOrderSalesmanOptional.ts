import { MigrationInterface, QueryRunner } from 'typeorm';

// Feedback testing 10 Des 2026 #1 (keputusan user 12 Des 2026, belum
// dikonfirmasi ulang ke klien): salesman (PJ) di Sales Order jadi OPSIONAL.
// Faktur PENGIRIMAN dari SO yang PUNYA salesman tetap terkunci ikut SO
// (CLAUDE.md §3 Salesman, koreksi 02 Okt 2026); SO TANPA salesman -> salesman
// faktur diisi manual seperti saluran TOKO. FK tetap ada.
export class MakeSalesOrderSalesmanOptional1785080602990 implements MigrationInterface {
  name = 'MakeSalesOrderSalesmanOptional1785080602990';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE sales_orders ALTER COLUMN salesman_id DROP NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const rows = (await queryRunner.query(
      `SELECT COUNT(*)::text AS count FROM sales_orders WHERE salesman_id IS NULL`,
    )) as { count: string }[];
    if (Number(rows[0].count) > 0) {
      throw new Error(
        'Ada Sales Order tanpa salesman — isi salesman-nya dulu sebelum ' +
          'mengembalikan kolom sales_orders.salesman_id menjadi NOT NULL.',
      );
    }
    await queryRunner.query(
      `ALTER TABLE sales_orders ALTER COLUMN salesman_id SET NOT NULL`,
    );
  }
}
