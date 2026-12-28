import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { DataSource, EntityManager } from 'typeorm';
import { AppModule } from '../app.module';
import { AccountResolverService } from '../core/account-resolver/account-resolver.service';
import { PostJournalLineDto } from '../core/journal-poster/dto/post-journal.dto';
import { JournalPosterService } from '../core/journal-poster/journal-poster.service';
import { REVERSAL_SOURCE_TYPES } from '../core/stock-recorder/reversal-source-types';

/**
 * E2 backfill (keputusan user 28 Des 2026, belum dikonfirmasi ulang ke klien).
 *
 * Sebelum migration CreateStockShortfalls, penjualan saat stok minus hanya
 * mengurangi product_stock_balance; barang yang masuk sesudahnya tercatat
 * penuh sebagai lot. Akibatnya Σ lot.qty_remaining > saldo di produk yang
 * pernah minus, dan penjualan berikutnya memakai lot "hantu".
 *
 * Script ini, dalam SATU transaction:
 *   1. merekonstruksi kekurangan historis — setiap movement keluar yang
 *      belum dibalik: |qty| − Σ konsumsi lot = kekurangan, harga cadangannya
 *      = (|qty| × unit_cost movement − Σ nilai konsumsi) ÷ kekurangan;
 *   2. menutup kekurangan itu dengan lot yang masih bersisa (FIFO lot_date,
 *      seq; kekurangan tertua dulu) — persis yang dilakukan recordIn() baru;
 *   3. memposting SATU jurnal penyesuaian HPP/Persediaan bertanggal HARI INI
 *      (§2.2), satu pasang baris per produk: Σ qty × (harga lot − harga
 *      cadangan). Jurnal dibalik lewat VOID biasa tidak ada — salah jalan =
 *      restore backup, karena itu dry-run dulu;
 *   4. memeriksa saldo = Σ lot − Σ kekurangan terbuka untuk SETIAP
 *      produk+gudang; satu saja tidak cocok -> rollback;
 *   5. mencatat audit_logs (SETTLE_STOCK_SHORTFALLS).
 *
 * Tidak ada hard-delete. Aman dijalankan ulang: kekurangan yang sudah
 * tercatat (out_movement_id unik) dilewati.
 *
 * Pemakaian:
 *   npx ts-node -r tsconfig-paths/register src/scripts/settle-stock-shortfalls.ts --user <username_master> --reason "<alasan>"            (dry-run)
 *   npx ts-node -r tsconfig-paths/register src/scripts/settle-stock-shortfalls.ts --user <username_master> --reason "<alasan>" --execute  (eksekusi)
 *   node dist/scripts/settle-stock-shortfalls.js ...                                                                                     (produksi)
 */

class DryRunRollback extends Error {}

interface ProductSummary {
  productId: string;
  code: string;
  name: string;
  warehouse: string;
  historicalQty: number;
  settledQty: number;
  openQty: number;
  costDifference: number;
}

const QTY_EPS = 0.00005;
const round4 = (v: number): number => Math.round(v * 10000) / 10000;
const rp = (v: number): string =>
  v.toLocaleString('id-ID', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

function parseArgs(argv: string[]): {
  user?: string;
  reason?: string;
  execute: boolean;
  excludeCodes: string[];
} {
  let user: string | undefined;
  let reason: string | undefined;
  let execute = false;
  const excludeCodes: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--user') user = argv[++i];
    else if (argv[i] === '--reason') reason = argv[++i];
    else if (argv[i] === '--execute') execute = true;
    else if (argv[i] === '--kecuali') excludeCodes.push(argv[++i]);
  }
  return { user, reason, execute, excludeCodes };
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

/** Langkah 1: kekurangan historis yang belum tercatat di stock_shortfalls. */
async function insertHistoricalShortfalls(
  manager: EntityManager,
  excludeProductIds: string[],
): Promise<number> {
  const rows: { id: string }[] = await manager.query(
    `WITH outm AS (
       SELECT m.id, m.product_id, m.warehouse_id, m.movement_date,
              -m.qty_base_unit AS qty, m.unit_cost,
              COALESCE((SELECT SUM(c.qty) FROM stock_cost_consumptions c WHERE c.movement_id = m.id), 0) AS cq,
              COALESCE((SELECT SUM(c.qty * c.unit_cost) FROM stock_cost_consumptions c WHERE c.movement_id = m.id), 0) AS cv
         FROM stock_movements m
        WHERE m.qty_base_unit < 0
          AND m.source_type <> ALL($1)
          AND m.product_id <> ALL($2::uuid[])
          AND NOT EXISTS (
            SELECT 1 FROM stock_movements r
             WHERE r.movement_type = 'adjustment' AND r.source_id = m.id)
          AND NOT EXISTS (
            SELECT 1 FROM stock_shortfalls s WHERE s.out_movement_id = m.id)
     )
     INSERT INTO stock_shortfalls
       (product_id, warehouse_id, out_movement_id, shortfall_date, qty, qty_open, fallback_unit_cost)
     SELECT product_id, warehouse_id, id, movement_date,
            ROUND(qty - cq, 4), ROUND(qty - cq, 4),
            GREATEST(ROUND((qty * unit_cost - cv) / (qty - cq), 4), 0)
       FROM outm
      WHERE qty - cq > ${QTY_EPS}
     RETURNING id`,
    [REVERSAL_SOURCE_TYPES, excludeProductIds],
  );
  return rows.length;
}

/** Langkah 2: tutup kekurangan terbuka dengan lot yang masih bersisa. */
async function settleWithExistingLots(
  manager: EntityManager,
): Promise<Map<string, ProductSummary>> {
  const summary = new Map<string, ProductSummary>();
  const groups: {
    product_id: string;
    warehouse_id: string;
    code: string;
    name: string;
    warehouse: string;
    historical: string;
  }[] = await manager.query(
    `SELECT s.product_id, s.warehouse_id, p.code, p.display_name AS name,
            w.name AS warehouse, SUM(s.qty_open) AS historical
       FROM stock_shortfalls s
       JOIN products p ON p.id = s.product_id
       JOIN warehouses w ON w.id = s.warehouse_id
      WHERE s.qty_open > 0
      GROUP BY s.product_id, s.warehouse_id, p.code, p.display_name, w.name
      ORDER BY p.code, w.name`,
  );

  for (const g of groups) {
    const key = `${g.product_id}|${g.warehouse_id}`;
    const item: ProductSummary = {
      productId: g.product_id,
      code: g.code,
      name: g.name,
      warehouse: g.warehouse,
      historicalQty: Number(g.historical),
      settledQty: 0,
      openQty: Number(g.historical),
      costDifference: 0,
    };
    summary.set(key, item);

    const shortfalls: {
      id: string;
      qty_open: string;
      fallback_unit_cost: string;
    }[] = await manager.query(
      `SELECT id, qty_open, fallback_unit_cost FROM stock_shortfalls
          WHERE product_id = $1 AND warehouse_id = $2 AND qty_open > 0
          ORDER BY shortfall_date ASC, seq ASC
          FOR UPDATE`,
      [g.product_id, g.warehouse_id],
    );
    const lots: {
      id: string;
      qty_remaining: string;
      unit_cost: string;
      movement_id: string | null;
    }[] = await manager.query(
      `SELECT id, qty_remaining, unit_cost, movement_id FROM stock_cost_lots
        WHERE product_id = $1 AND warehouse_id = $2 AND qty_remaining > 0
        ORDER BY lot_date ASC, seq ASC
        FOR UPDATE`,
      [g.product_id, g.warehouse_id],
    );

    let li = 0;
    let lotLeft = lots[0] ? Number(lots[0].qty_remaining) : 0;
    for (const sf of shortfalls) {
      let need = Number(sf.qty_open);
      const fallback = Number(sf.fallback_unit_cost);
      while (need > QTY_EPS && li < lots.length) {
        const lot = lots[li];
        const take = round4(Math.min(need, lotLeft));
        if (take > QTY_EPS) {
          await manager.query(
            `INSERT INTO stock_shortfall_settlements
               (shortfall_id, lot_id, in_movement_id, qty, lot_unit_cost, fallback_unit_cost, source_note)
             VALUES ($1, $2, $3, $4, $5, $6, 'BACKFILL')`,
            [
              sf.id,
              lot.id,
              lot.movement_id,
              take.toFixed(4),
              Number(lot.unit_cost).toFixed(4),
              fallback.toFixed(4),
            ],
          );
          await manager.query(
            `UPDATE stock_shortfalls SET qty_open = qty_open - $1 WHERE id = $2`,
            [take.toFixed(4), sf.id],
          );
          await manager.query(
            `UPDATE stock_cost_lots SET qty_remaining = qty_remaining - $1 WHERE id = $2`,
            [take.toFixed(4), lot.id],
          );
          need = round4(need - take);
          lotLeft = round4(lotLeft - take);
          item.settledQty = round4(item.settledQty + take);
          item.openQty = round4(item.openQty - take);
          item.costDifference += take * (Number(lot.unit_cost) - fallback);
        }
        if (lotLeft <= QTY_EPS) {
          li++;
          lotLeft = lots[li] ? Number(lots[li].qty_remaining) : 0;
        }
      }
    }
  }
  return summary;
}

/** Langkah 4: saldo = Σ lot − Σ kekurangan terbuka, semua produk+gudang. */
async function findMismatches(
  manager: EntityManager,
  excludeProductIds: string[] = [],
): Promise<
  {
    code: string;
    warehouse: string;
    balance: string;
    lots: string;
    open: string;
  }[]
> {
  return manager.query(
    `WITH keys AS (
       SELECT product_id, warehouse_id FROM product_stock_balance
       UNION SELECT product_id, warehouse_id FROM stock_cost_lots WHERE qty_remaining <> 0
       UNION SELECT product_id, warehouse_id FROM stock_shortfalls WHERE qty_open <> 0
     ), t AS (
       SELECT k.product_id, k.warehouse_id,
              COALESCE((SELECT SUM(qty_base_unit) FROM product_stock_balance b
                         WHERE b.product_id = k.product_id AND b.warehouse_id = k.warehouse_id), 0) AS balance,
              COALESCE((SELECT SUM(qty_remaining) FROM stock_cost_lots l
                         WHERE l.product_id = k.product_id AND l.warehouse_id = k.warehouse_id), 0) AS lots,
              COALESCE((SELECT SUM(qty_open) FROM stock_shortfalls s
                         WHERE s.product_id = k.product_id AND s.warehouse_id = k.warehouse_id), 0) AS open
         FROM keys k
     )
     SELECT p.code, w.name AS warehouse, t.balance, t.lots, t.open
       FROM t JOIN products p ON p.id = t.product_id JOIN warehouses w ON w.id = t.warehouse_id
      WHERE ABS(t.lots - t.open - t.balance) > ${QTY_EPS}
        AND t.product_id <> ALL($1::uuid[])
      ORDER BY p.code`,
    [excludeProductIds],
  );
}

async function run(
  dataSource: DataSource,
  journalPoster: JournalPosterService,
  accountResolver: AccountResolverService,
  args: ReturnType<typeof parseArgs>,
): Promise<void> {
  if (!args.user || !args.reason || args.reason.trim().length < 10) {
    console.log(
      'Pemakaian: settle-stock-shortfalls --user <username_master> --reason "<alasan, min. 10 karakter>" [--kecuali <kode_produk> ...] [--execute]',
    );
    process.exitCode = 1;
    return;
  }
  const reason = args.reason.trim();

  await dataSource
    .transaction(async (manager) => {
      const userId = await resolveMasterUser(args.user as string, manager);

      // --kecuali: produk yang datanya masih menunggu koreksi lain (mis.
      // Royco, isi per dus berubah 576 -> 720, D1). Kekurangannya TIDAK
      // dicatat sekarang — recordIn() untuk produk itu belum menutup apa pun
      // sampai script ini dijalankan lagi tanpa --kecuali untuknya.
      const excluded: { id: string; code: string }[] =
        args.excludeCodes.length === 0
          ? []
          : await manager.query(
              `SELECT id, code FROM products WHERE code = ANY($1)`,
              [args.excludeCodes],
            );
      const missing = args.excludeCodes.filter(
        (c) => !excluded.some((p) => p.code === c),
      );
      if (missing.length > 0) {
        throw new Error(
          `Kode produk --kecuali tidak ditemukan: ${missing.join(', ')}`,
        );
      }
      const excludeIds = excluded.map((p) => p.id);

      const before = await findMismatches(manager);
      const inserted = await insertHistoricalShortfalls(manager, excludeIds);
      const summary = await settleWithExistingLots(manager);
      const items = [...summary.values()];

      console.log(
        `\nKekurangan stok historis baru dicatat : ${inserted} movement`,
      );
      console.log(`Produk+gudang tidak cocok sebelum      : ${before.length}`);
      console.log(
        '\n  Kode        Gudang                 Kurang      Ditutup     Sisa minus   Selisih HPP (Rp)',
      );
      let totalDiff = 0;
      for (const it of items) {
        totalDiff += it.costDifference;
        console.log(
          `  ${it.code.padEnd(11)} ${it.warehouse.slice(0, 20).padEnd(20)} ${String(it.historicalQty).padStart(10)} ${String(it.settledQty).padStart(11)} ${String(it.openQty).padStart(12)} ${rp(it.costDifference).padStart(18)}  ${it.name}`,
        );
      }
      console.log(
        `\n  Total selisih HPP (+ = HPP dulu kurang dicatat): Rp ${rp(totalDiff)}`,
      );

      // Jurnal: satu pasang per produk (bertanda sendiri), bertanggal hari ini.
      const lines: PostJournalLineDto[] = [];
      const inventoryAccountId = await accountResolver.resolveSingleActive(
        'is_inventory_account = true',
        'Persediaan',
        manager,
      );
      const cogsAccountId = await accountResolver.resolveSingleActive(
        'is_cogs_account = true',
        'Harga Pokok Penjualan',
        manager,
      );
      for (const it of items) {
        const cents = Math.round(it.costDifference * 100);
        if (cents === 0) continue;
        const amount = Math.abs(cents) / 100;
        const description = `Penyesuaian HPP penutupan stok minus (backfill) — ${it.code} ${it.warehouse}`;
        const debit = cents > 0 ? cogsAccountId : inventoryAccountId;
        const credit = cents > 0 ? inventoryAccountId : cogsAccountId;
        lines.push(
          { accountId: debit, debit: amount, credit: 0, description },
          { accountId: credit, debit: 0, credit: amount, description },
        );
      }

      const after = await findMismatches(manager, excludeIds);
      if (excluded.length > 0) {
        console.log(
          `\nDitahan (--kecuali, tidak dicatat & tidak diperiksa): ${excluded.map((p) => p.code).join(', ')}`,
        );
      }
      if (after.length > 0) {
        console.log(
          '\nMASIH TIDAK COCOK sesudah backfill (saldo ≠ Σ lot − Σ kekurangan):',
        );
        for (const m of after) {
          console.log(
            `  ${m.code} ${m.warehouse}: saldo ${Number(m.balance)}, lot ${Number(m.lots)}, kurang terbuka ${Number(m.open)}`,
          );
        }
        throw new Error(
          'Invarian stok tidak terpenuhi — tidak ada yang diubah.',
        );
      }
      console.log(
        '\nInvarian saldo = Σ lot − Σ kekurangan terbuka: COCOK untuk semua produk+gudang.',
      );
      console.log(
        `Jurnal penyesuaian: ${lines.length / 2} pasang baris, bertanggal HARI INI.`,
      );

      if (!args.execute) {
        console.log(
          '\nDRY-RUN — tidak ada yang diubah. Tambahkan --execute untuk menjalankan.',
        );
        throw new DryRunRollback();
      }

      let entryNumber: string | null = null;
      let entryId: string | null = null;
      if (lines.length > 0) {
        const entry = await journalPoster.post(
          {
            entryDate: new Date(),
            description: `Penyesuaian HPP penutupan stok minus (backfill E2) — ${reason}`,
            sourceType: 'SHORTFALL_SETTLEMENT',
            sourceId: null,
            createdBy: userId,
            lines,
          },
          manager,
        );
        entryNumber = entry.entryNumber;
        entryId = entry.id;
      }

      await manager.query(
        `INSERT INTO audit_logs (user_id, action, entity, entity_id, before_data, after_data)
         VALUES ($1, 'SETTLE_STOCK_SHORTFALLS', 'stock_shortfalls', $2, $3, $4)`,
        [
          userId,
          entryId,
          JSON.stringify({ mismatchedBefore: before }),
          JSON.stringify({
            reason,
            excludedProducts: excluded.map((p) => p.code),
            insertedShortfalls: inserted,
            journalEntryNumber: entryNumber,
            products: items,
          }),
        ],
      );
      console.log(
        `\nSelesai. Jurnal ${entryNumber ?? '(tidak ada, selisih nol)'}.`,
      );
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
    await run(
      app.get(DataSource),
      app.get(JournalPosterService),
      app.get(AccountResolverService),
      args,
    );
  } finally {
    await app.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
