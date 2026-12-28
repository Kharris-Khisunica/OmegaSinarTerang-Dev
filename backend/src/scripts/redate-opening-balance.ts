import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { DataSource, EntityManager } from 'typeorm';
import { AppModule } from '../app.module';

/**
 * D3 — pindah tanggal Saldo Awal (keputusan user 28 Des 2026: saldo awal
 * bertanggal 1 Desember 2026, menggantikan campuran 1 Sep / 8 Des).
 *
 * Masalah yang dibereskan: jurnal & lot saldo awal aktif bertanggal 8 Des
 * (diinput ulang hari itu), padahal transaksi dimigrasikan mulai 1 Des. Lot
 * pembelian bertanggal 1–7 Des jadi lebih tua dari stok saldo awal: FIFO
 * menjual barang pembelian dulu dan batas jual-rugi (§2.17) memakai harga
 * saldo awal sebagai "lot terbaru" — sumber peringatan palsu (Sunsilk dkk).
 *
 * Yang dipindah ke --tanggal (hanya yang MASIH AKTIF / belum dibalik):
 *   - journal_entries source_type OPENING_BALANCE yang belum di-VOID
 *     (termasuk jurnal koreksi/tukar saldo awal),
 *   - stock_movements saldo awal (movement_type opening) yang belum dibalik,
 *     beserta lot-nya (stock_cost_lots.lot_date),
 *   - mutasi titipan saldo awal (warehouse_mutations.is_opening_balance) POSTED,
 *   - settings.opening_balance_date.
 * Yang TIDAK disentuh: input saldo awal yang sudah dibatalkan beserta
 * pembaliknya (tetap di tanggal aslinya, angkanya saling menghapus),
 * pelunasan piutang saldo awal (OPENING_AR_PAYMENT — transaksi biasa), dan
 * dokumen lain bertanggal sebelum --tanggal (dilaporkan, diputuskan terpisah).
 *
 * Ini pengecualian tertulis ketiga terhadap §2.2 (pola sama `koreksi` saldo
 * awal): tanggal dokumen diubah langsung, karena yang dikoreksi adalah
 * tanggal saldo awal itu sendiri, bukan transaksi. Satu transaction, tanpa
 * hard-delete, jejak di audit_logs (REDATE_OPENING_BALANCE) memuat setiap id
 * beserta tanggal lamanya — bisa dikembalikan dari situ.
 *
 * Pemakaian:
 *   npx ts-node -r tsconfig-paths/register src/scripts/redate-opening-balance.ts --tanggal 2026-12-01 --user <username_master> --reason "<alasan>"            (dry-run)
 *   npx ts-node -r tsconfig-paths/register src/scripts/redate-opening-balance.ts --tanggal 2026-12-01 --user <username_master> --reason "<alasan>" --execute  (eksekusi)
 */

class DryRunRollback extends Error {}

function parseArgs(argv: string[]): {
  date?: string;
  user?: string;
  reason?: string;
  execute: boolean;
} {
  const out: {
    date?: string;
    user?: string;
    reason?: string;
    execute: boolean;
  } = { execute: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--tanggal') out.date = argv[++i];
    else if (argv[i] === '--user') out.user = argv[++i];
    else if (argv[i] === '--reason') out.reason = argv[++i];
    else if (argv[i] === '--execute') out.execute = true;
  }
  return out;
}

async function resolveMasterUser(
  user: string,
  manager: EntityManager,
): Promise<string> {
  const users: { id: string; role: string; is_active: boolean }[] =
    await manager.query(
      `SELECT id, role, is_active FROM users WHERE username = $1`,
      [user],
    );
  if (!users[0] || users[0].role !== 'MASTER' || !users[0].is_active) {
    throw new Error(`User "${user}" tidak ada / bukan MASTER aktif.`);
  }
  return users[0].id;
}

async function run(
  dataSource: DataSource,
  args: ReturnType<typeof parseArgs>,
): Promise<void> {
  if (
    !args.date ||
    !/^\d{4}-\d{2}-\d{2}$/.test(args.date) ||
    !args.user ||
    !args.reason ||
    args.reason.trim().length < 10
  ) {
    console.log(
      'Pemakaian: redate-opening-balance --tanggal <YYYY-MM-DD> --user <username_master> --reason "<alasan, min. 10 karakter>" [--execute]',
    );
    process.exitCode = 1;
    return;
  }
  const newDate = args.date;
  const reason = args.reason.trim();

  await dataSource
    .transaction(async (manager) => {
      const userId = await resolveMasterUser(args.user as string, manager);

      const setting: { value: string }[] = await manager.query(
        `SELECT value FROM settings WHERE key = 'opening_balance_date'`,
      );
      const oldSetting = setting[0]?.value ?? null;

      const entries: {
        id: string;
        entry_number: string;
        entry_date: string;
        description: string | null;
      }[] = await manager.query(
        `SELECT je.id, je.entry_number, je.entry_date::text AS entry_date, je.description
             FROM journal_entries je
            WHERE je.source_type = 'OPENING_BALANCE'
              AND je.is_reversal = false
              AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversed_entry_id = je.id)
            ORDER BY je.created_at FOR UPDATE`,
      );
      const movements: { id: string; movement_date: string }[] =
        await manager.query(
          `SELECT m.id, m.movement_date::text AS movement_date
             FROM stock_movements m
            WHERE m.source_type = 'OPENING_BALANCE' AND m.movement_type = 'opening'
              AND NOT EXISTS (
                SELECT 1 FROM stock_movements r
                 WHERE r.movement_type = 'adjustment' AND r.source_id = m.id)
            FOR UPDATE`,
        );
      const movementIds = movements.map((m) => m.id);
      const lots: { id: string; lot_date: string; qty_remaining: string }[] =
        movementIds.length === 0
          ? []
          : await manager.query(
              `SELECT id, lot_date::text AS lot_date, qty_remaining FROM stock_cost_lots
                WHERE movement_id = ANY($1) FOR UPDATE`,
              [movementIds],
            );
      const titipan: {
        id: string;
        mutation_number: string;
        mutation_date: string;
      }[] = await manager.query(
        `SELECT id, mutation_number, mutation_date::text AS mutation_date
             FROM warehouse_mutations
            WHERE is_opening_balance = true AND posting_status = 'POSTED'
            FOR UPDATE`,
      );
      const earlier: { kind: string; number: string; doc_date: string }[] =
        await manager.query(
          `SELECT 'Faktur Penjualan' AS kind, invoice_number AS number, invoice_date::text AS doc_date
             FROM sales_invoices WHERE invoice_date < $1 AND posting_status = 'POSTED'
           UNION ALL
           SELECT 'Faktur Pembelian', invoice_number, receipt_date::text
             FROM purchase_invoices WHERE receipt_date < $1 AND posting_status = 'POSTED'
           UNION ALL
           SELECT 'Mutasi Gudang', mutation_number, mutation_date::text
             FROM warehouse_mutations
            WHERE mutation_date < $1 AND posting_status = 'POSTED' AND is_opening_balance = false
           ORDER BY 3, 2`,
          [newDate],
        );

      const countBy = (dates: string[]) =>
        [
          ...dates.reduce(
            (m, d) => m.set(d, (m.get(d) ?? 0) + 1),
            new Map<string, number>(),
          ),
        ]
          .map(([d, n]) => `${d} ×${n}`)
          .join(', ') || '-';

      console.log(`\nPINDAH TANGGAL SALDO AWAL -> ${newDate}`);
      console.log(
        `  settings.opening_balance_date : ${oldSetting ?? '(kosong)'} -> ${newDate}`,
      );
      console.log(`  Jurnal saldo awal aktif       : ${entries.length}`);
      for (const e of entries) {
        console.log(
          `    ${e.entry_number}  ${e.entry_date} -> ${newDate}  ${(e.description ?? '').slice(0, 60)}`,
        );
      }
      console.log(
        `  Movement stok saldo awal aktif: ${movements.length} (${countBy(movements.map((m) => m.movement_date))})`,
      );
      console.log(
        `  Lot saldo awal                : ${lots.length} (${countBy(lots.map((l) => l.lot_date))}), sisa qty ${lots.reduce((s, l) => s + Number(l.qty_remaining), 0)}`,
      );
      console.log(`  Mutasi titipan saldo awal     : ${titipan.length}`);
      if (earlier.length > 0) {
        console.log(
          `\n  PERHATIAN — dokumen bertanggal sebelum ${newDate} (TIDAK diubah, perlu keputusan terpisah):`,
        );
        for (const d of earlier)
          console.log(`    ${d.kind.padEnd(17)} ${d.number}  ${d.doc_date}`);
      }

      if (!args.execute) {
        console.log(
          '\nDRY-RUN — tidak ada yang diubah. Tambahkan --execute untuk menjalankan.',
        );
        throw new DryRunRollback();
      }

      if (entries.length > 0) {
        await manager.query(
          `UPDATE journal_entries SET entry_date = $1 WHERE id = ANY($2)`,
          [newDate, entries.map((e) => e.id)],
        );
      }
      if (movementIds.length > 0) {
        await manager.query(
          `UPDATE stock_movements SET movement_date = $1 WHERE id = ANY($2)`,
          [newDate, movementIds],
        );
      }
      if (lots.length > 0) {
        await manager.query(
          `UPDATE stock_cost_lots SET lot_date = $1 WHERE id = ANY($2)`,
          [newDate, lots.map((l) => l.id)],
        );
      }
      if (titipan.length > 0) {
        await manager.query(
          `UPDATE warehouse_mutations SET mutation_date = $1 WHERE id = ANY($2)`,
          [newDate, titipan.map((t) => t.id)],
        );
      }
      await manager.query(
        `UPDATE settings SET value = $1 WHERE key = 'opening_balance_date'`,
        [newDate],
      );

      await manager.query(
        `INSERT INTO audit_logs (user_id, action, entity, entity_id, before_data, after_data)
         VALUES ($1, 'REDATE_OPENING_BALANCE', 'opening_balance', NULL, $2, $3)`,
        [
          userId,
          JSON.stringify({
            openingBalanceDate: oldSetting,
            journalEntries: entries.map((e) => ({
              id: e.id,
              number: e.entry_number,
              date: e.entry_date,
            })),
            movements,
            lots: lots.map((l) => ({ id: l.id, date: l.lot_date })),
            titipan: titipan.map((t) => ({
              id: t.id,
              number: t.mutation_number,
              date: t.mutation_date,
            })),
          }),
          JSON.stringify({ openingBalanceDate: newDate, reason }),
        ],
      );
      console.log(`\nSelesai. Saldo awal sekarang bertanggal ${newDate}.`);
    })
    .catch((err: unknown) => {
      if (!(err instanceof DryRunRollback)) throw err;
    });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  try {
    await run(app.get(DataSource), args);
  } finally {
    await app.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
