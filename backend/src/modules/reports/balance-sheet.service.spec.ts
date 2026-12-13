import { DataSource } from 'typeorm';
import { BalanceSheetService } from './balance-sheet.service';

/**
 * Integration test (read-only) terhadap Postgres asli — Neraca hanya
 * membaca jurnal tersimpan, jadi yang diuji adalah invarian penyusunannya
 * terhadap data apa pun yang ada di omega_dev:
 *  - Aset = Kewajiban + Ekuitas (+ laba belum ditutup) — selalu, karena
 *    setiap jurnal balance (JournalPoster §2.6).
 *  - Total per bagian = jumlah baris akunnya.
 *  - Sebelum jurnal pertama, semuanya nol.
 */
describe('BalanceSheetService', () => {
  let dataSource: DataSource;
  let service: BalanceSheetService;

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USERNAME ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'omega_dev',
    });
    await dataSource.initialize();
    service = new BalanceSheetService(dataSource);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  // Selisih Neraca = Σ(debit − kredit) SEMUA jurnal s.d. tanggal itu. Lewat
  // JournalPoster nilainya selalu 0; omega_dev bisa berisi fixture spec lain
  // yang menulis jurnal satu sisi langsung via SQL, jadi pembandingnya
  // dihitung dari DB, bukan konstanta 0.
  it('selisih Aset − (Kewajiban + Ekuitas) = ketidakseimbangan jurnal di DB (0 untuk jurnal lewat JournalPoster)', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const result = await service.getBalanceSheet(today);
    const rows: { cents: string | null }[] = await dataSource.query(
      `SELECT SUM(ROUND((jel.debit_amount - jel.credit_amount) * 100))::bigint::text AS cents
         FROM journal_entry_lines jel
         JOIN journal_entries je ON je.id = jel.journal_entry_id
        WHERE je.entry_date <= $1`,
      [today],
    );
    expect(Math.round(result.summary.difference * 100)).toBe(
      Number(rows[0].cents ?? 0),
    );
  });

  it('total tiap bagian = jumlah baris akunnya', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const { rows, summary } = await service.getBalanceSheet(today);
    const sectionSum = (from: string, to: string): number => {
      const start = rows.findIndex(
        (r) => r.rowType === 'SECTION' && r.accountName === from,
      );
      const end = rows.findIndex(
        (r) => r.rowType === 'TOTAL' && r.accountName === to,
      );
      return rows
        .slice(start, end)
        .filter((r) => r.rowType === 'ACCOUNT')
        .reduce((s, r) => s + Math.round((r.amount ?? 0) * 100), 0);
    };
    expect(sectionSum('ASET', 'TOTAL ASET')).toBe(
      Math.round(summary.totalAssets * 100),
    );
    expect(sectionSum('KEWAJIBAN', 'TOTAL KEWAJIBAN')).toBe(
      Math.round(summary.totalLiabilities * 100),
    );
    expect(sectionSum('EKUITAS', 'TOTAL EKUITAS')).toBe(
      Math.round(summary.totalEquity * 100),
    );
  });

  it('sebelum jurnal pertama -> semua nol, tanpa baris akun bersaldo', async () => {
    const result = await service.getBalanceSheet('1990-01-01');
    expect(result.summary.totalAssets).toBe(0);
    expect(result.summary.totalLiabilitiesAndEquity).toBe(0);
    expect(
      result.rows.filter((r) => r.rowType === 'ACCOUNT' && r.accountId),
    ).toHaveLength(0);
  });
});
