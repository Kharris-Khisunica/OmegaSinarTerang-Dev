import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { DataSource, EntityManager } from 'typeorm';
import { AppModule } from '../app.module';
import { AccountResolverService } from '../core/account-resolver/account-resolver.service';
import { PostJournalLineDto } from '../core/journal-poster/dto/post-journal.dto';
import { JournalPosterService } from '../core/journal-poster/journal-poster.service';
import { PeriodLockValidatorService } from '../core/period-lock/period-lock-validator.service';
import { StockRecorderService } from '../core/stock-recorder/stock-recorder.service';
import { StockMovementType } from '../modules/stock/entities/stock-movement.entity';

/**
 * Pembatalan SATU input Saldo Awal yang dobel (hotfix 08 Des 2026).
 *
 * Saldo Awal tidak punya nomor dokumen sendiri — jurnal & stock_movements-nya
 * ditulis dengan source_type='OPENING_BALANCE' dan source_id=NULL, jadi
 * VoidEngineService (yang mencari lewat source_id) tidak bisa memilih input
 * mana yang dibatalkan. Script ini memilih lewat jurnalnya (entry_number), lalu
 * menemukan stock_movements pasangannya lewat created_at yang IDENTIK —
 * keduanya ditulis di satu DB transaction (OpeningBalanceService.submit), dan
 * created_at = DEFAULT now() = waktu mulai transaction.
 *
 * Tidak ada hard-delete (CLAUDE.md §2.1). Pembalikan lewat jalur resmi:
 *   - jurnal pembalik via JournalPosterService.post() (isReversal +
 *     reversedEntryId, bertanggal HARI INI — §2.2, sama seperti VOID biasa)
 *   - stok via StockRecorderService.reverseIn() — gagal kalau lot sudah
 *     terjual sebagian; seluruh transaction rollback.
 *   - jejak di audit_logs (action VOID_OPENING_BALANCE).
 *
 * Pemakaian (di container backend):
 *   node dist/scripts/void-opening-balance.js list
 *   node dist/scripts/void-opening-balance.js void <entry_number> --user <username_master> --reason "<alasan>"            (dry-run)
 *   node dist/scripts/void-opening-balance.js void <entry_number> --user <username_master> --reason "<alasan>" --execute  (eksekusi)
 *   node dist/scripts/void-opening-balance.js void SEMUA --user <username_master> --reason "<alasan>" [--execute]   (semua saldo awal aktif)
 *
 * Koreksi SATU barang (hotfix 09 Des 2026, lihat correctProduct()):
 *   node dist/scripts/void-opening-balance.js koreksi <kode_produk> --lot 39@206500 --lot 789@257000 --user <username_master> --reason "<alasan>" [--execute]
 */

interface EntryRow {
  id: string;
  entry_number: string;
  entry_date: string;
  created_at: Date;
  description: string | null;
  total_debit: string;
  line_count: string;
  reversed_by: string | null;
}

interface MovementRow {
  id: string;
  product_id: string;
  product_name: string | null;
  warehouse_id: string;
  qty_base_unit: string;
  unit_cost: string;
  qty_in: string | null;
  qty_remaining: string | null;
  already_reversed: boolean;
}

interface LineRow {
  account_code: string;
  account_name: string;
  debit_amount: string;
  credit_amount: string;
  description: string | null;
  customer_id: string | null;
  is_inventory_account: boolean;
}

const REASON_CODE = 'DUPLIKAT_SALDO_AWAL';
const CORRECTION_DESCRIPTION_PREFIX = 'Koreksi Saldo Awal';

function parseArgs(argv: string[]): {
  command: string | undefined;
  target: string | undefined;
  user: string | undefined;
  reason: string | undefined;
  execute: boolean;
  lots: string[];
  unit: string | undefined;
  oldValue: string | undefined;
} {
  const [command, target, ...rest] = argv;
  let user: string | undefined;
  let reason: string | undefined;
  let execute = false;
  const lots: string[] = [];
  let unit: string | undefined;
  let oldValue: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--user') user = rest[++i];
    else if (rest[i] === '--reason') reason = rest[++i];
    else if (rest[i] === '--execute') execute = true;
    else if (rest[i] === '--lot') lots.push(rest[++i]);
    else if (rest[i] === '--satuan') unit = rest[++i];
    else if (rest[i] === '--nilai-lama') oldValue = rest[++i];
  }
  return { command, target, user, reason, execute, lots, unit, oldValue };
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

const rp = (v: string | number): string =>
  Number(v).toLocaleString('id-ID', { minimumFractionDigits: 2 });

async function loadEntries(manager: EntityManager): Promise<EntryRow[]> {
  return manager.query(
    `SELECT je.id, je.entry_number, je.entry_date::text AS entry_date,
            je.created_at, je.description,
            (SELECT COALESCE(SUM(l.debit_amount), 0) FROM journal_entry_lines l
              WHERE l.journal_entry_id = je.id) AS total_debit,
            (SELECT COUNT(*) FROM journal_entry_lines l
              WHERE l.journal_entry_id = je.id) AS line_count,
            (SELECT r.entry_number FROM journal_entries r
              WHERE r.reversed_entry_id = je.id) AS reversed_by
       FROM journal_entries je
      WHERE je.source_type = 'OPENING_BALANCE' AND je.is_reversal = false
      ORDER BY je.created_at`,
  );
}

// created_at dibandingkan DI SQL (subquery), bukan lewat parameter Date JS —
// Date JS hanya presisi milidetik, timestamptz Postgres mikrodetik.
async function loadMovements(
  entryId: string,
  manager: EntityManager,
): Promise<MovementRow[]> {
  return manager.query(
    `SELECT sm.id, sm.product_id, p.display_name AS product_name,
            sm.warehouse_id, sm.qty_base_unit, sm.unit_cost,
            lot.qty_in, lot.qty_remaining,
            EXISTS (SELECT 1 FROM stock_movements r
                     WHERE r.source_type IN ('VOID_REVERSAL', 'OPENING_CORRECTION')
                       AND r.source_id = sm.id) AS already_reversed
       FROM stock_movements sm
       LEFT JOIN products p ON p.id = sm.product_id
       LEFT JOIN stock_cost_lots lot ON lot.movement_id = sm.id
      WHERE sm.source_type = 'OPENING_BALANCE'
        AND sm.created_at =
            (SELECT je.created_at FROM journal_entries je WHERE je.id = $1)
      ORDER BY p.display_name`,
    [entryId],
  );
}

async function loadLines(
  entryId: string,
  manager: EntityManager,
): Promise<LineRow[]> {
  return manager.query(
    `SELECT coa.code AS account_code, coa.name AS account_name,
            l.debit_amount, l.credit_amount, l.description, l.customer_id,
            coa.is_inventory_account
       FROM journal_entry_lines l
       JOIN chart_of_accounts coa ON coa.id = l.account_id
      WHERE l.journal_entry_id = $1
      ORDER BY l.line_order`,
    [entryId],
  );
}

async function list(dataSource: DataSource): Promise<void> {
  const entries = await loadEntries(dataSource.manager);
  if (entries.length === 0) {
    console.log('Tidak ada jurnal Saldo Awal.');
    return;
  }
  console.log('Jurnal Saldo Awal (urut waktu input):\n');
  for (const e of entries) {
    const movements = await loadMovements(e.id, dataSource.manager);
    const consumed = movements.filter(
      (m) => m.qty_in !== null && Number(m.qty_in) !== Number(m.qty_remaining),
    ).length;
    console.log(
      `${e.entry_number}  diinput ${e.created_at.toISOString()}  ` +
        `total debit Rp ${rp(e.total_debit)}  ${e.line_count} baris jurnal  ` +
        `${movements.length} baris stok` +
        (consumed > 0 && !e.reversed_by
          ? `  [${consumed} lot SUDAH TERPAKAI]`
          : '') +
        (e.reversed_by ? `  [SUDAH DIBATALKAN oleh ${e.reversed_by}]` : ''),
    );
  }
}

async function voidEntry(
  dataSource: DataSource,
  journalPoster: JournalPosterService,
  stockRecorder: StockRecorderService,
  args: ReturnType<typeof parseArgs>,
): Promise<void> {
  const { target, user, reason, execute } = args;
  if (!target || !user || !reason || reason.trim().length < 10) {
    throw new Error(
      'Pemakaian: void <entry_number|SEMUA> --user <username_master> --reason "<alasan, min. 10 karakter>" [--execute]',
    );
  }

  await dataSource.transaction(async (manager) => {
    const userId = await resolveMasterUser(user, manager);

    const active = (await loadEntries(manager)).filter((e) => !e.reversed_by);
    let targets: EntryRow[];
    if (target === 'SEMUA') {
      // Batalkan SEMUA saldo awal aktif — satu transaction, semua atau tidak
      // sama sekali.
      targets = active;
      if (targets.length === 0) {
        throw new Error('Tidak ada Saldo Awal aktif untuk dibatalkan.');
      }
    } else {
      const entry = (await loadEntries(manager)).find(
        (e) => e.entry_number === target || e.id === target,
      );
      if (!entry) {
        throw new Error(`Jurnal Saldo Awal "${target}" tidak ditemukan.`);
      }
      if (entry.reversed_by) {
        throw new Error(
          `${entry.entry_number} sudah dibatalkan oleh ${entry.reversed_by}.`,
        );
      }
      if (active.length < 2) {
        throw new Error(
          'Ini satu-satunya Saldo Awal yang masih aktif. Untuk membatalkannya juga, pakai: void SEMUA. Dibatalkan.',
        );
      }
      targets = [entry];
    }

    // Validasi + tampilkan SEMUA target dulu, baru eksekusi — dry-run
    // memperlihatkan semua masalah sekaligus.
    const plans: { entry: EntryRow; movements: MovementRow[] }[] = [];
    for (const entry of targets) {
      // Kunci baris jurnal asli — dua eksekusi bersamaan tidak bisa sama-sama lolos.
      await manager.query(
        `SELECT id FROM journal_entries WHERE id = $1 FOR UPDATE`,
        [entry.id],
      );
      const lines = await loadLines(entry.id, manager);
      const movements = await loadMovements(entry.id, manager);

      // Jurnal hasil `koreksi` (ada baris KREDIT Persediaan) tidak bisa
      // dibalik utuh di sini: membalik semua barisnya akan mendebit lagi
      // nilai lot lama tanpa memulihkan lot itu.
      if (
        lines.some((l) => l.is_inventory_account && Number(l.credit_amount) > 0)
      ) {
        throw new Error(
          `${entry.entry_number} adalah jurnal koreksi saldo awal — tidak bisa dibatalkan lewat "void". Hubungi developer.`,
        );
      }

      // Sanity: nilai stok pasangan (created_at sama) WAJIB sama persis dengan
      // baris Persediaan jurnal ini. Kalau tidak, pencocokan created_at keliru
      // — lebih baik berhenti daripada membalik stok milik input lain.
      const stockValueCents = Math.round(
        movements.reduce(
          (s, m) => s + Number(m.qty_base_unit) * Number(m.unit_cost),
          0,
        ) * 100,
      );
      const inventoryDebitCents = Math.round(
        lines
          .filter((l) => l.is_inventory_account)
          .reduce((s, l) => s + Number(l.debit_amount), 0) * 100,
      );
      if (stockValueCents !== inventoryDebitCents) {
        throw new Error(
          `${entry.entry_number}: nilai stok (Rp ${rp(stockValueCents / 100)}) tidak cocok dengan debit Persediaan jurnal (Rp ${rp(inventoryDebitCents / 100)}). Dibatalkan — hubungi developer.`,
        );
      }
      for (const m of movements) {
        if (m.already_reversed) {
          throw new Error(`Movement stok ${m.id} sudah pernah dibalik.`);
        }
        if (m.qty_in === null || Number(m.qty_in) !== Number(m.qty_remaining)) {
          throw new Error(
            `${entry.entry_number}: stok "${m.product_name ?? m.product_id}" sudah terpakai (sisa lot ${m.qty_remaining ?? '-'} dari ${m.qty_in ?? '-'}). Tidak bisa dibatalkan bersih — hubungi developer.`,
          );
        }
      }

      console.log(`\nAKAN DIBATALKAN: ${entry.entry_number}`);
      console.log(`  diinput  : ${entry.created_at.toISOString()}`);
      console.log(`  tanggal  : ${entry.entry_date}`);
      console.log(`  pembalik : bertanggal HARI INI\n`);
      console.log('  Jurnal yang dibalik (D/K ditukar):');
      for (const l of lines) {
        console.log(
          `    ${l.account_code} ${l.account_name.padEnd(32)} D ${rp(l.debit_amount).padStart(18)}  K ${rp(l.credit_amount).padStart(18)}  ${l.description ?? ''}`,
        );
      }
      console.log(`\n  Stok yang dikeluarkan (${movements.length} baris):`);
      for (const m of movements) {
        console.log(
          `    ${(m.product_name ?? m.product_id).padEnd(40)} qty ${Number(m.qty_base_unit)} @ ${rp(m.unit_cost)}`,
        );
      }
      plans.push({ entry, movements });
    }

    if (!execute) {
      console.log(
        `\nDRY-RUN (${plans.length} saldo awal) — tidak ada yang diubah. Tambahkan --execute untuk menjalankan.`,
      );
      throw new DryRunRollback();
    }

    for (const { entry, movements } of plans) {
      const rawLines: {
        account_id: string;
        debit_amount: string;
        credit_amount: string;
        description: string | null;
        customer_id: string | null;
      }[] = await manager.query(
        `SELECT account_id, debit_amount, credit_amount, description, customer_id
           FROM journal_entry_lines WHERE journal_entry_id = $1
          ORDER BY line_order`,
        [entry.id],
      );
      const reversalEntry = await journalPoster.post(
        {
          entryDate: new Date(),
          description: reason,
          sourceType: 'VOID_REVERSAL',
          sourceId: entry.id,
          createdBy: userId,
          isReversal: true,
          reversedEntryId: entry.id,
          voidReasonCode: REASON_CODE,
          voidReasonNote: reason,
          // Pola VoidEngineService: D<->K ditukar, customerId ikut (Hari 18).
          lines: rawLines.map((l) => ({
            accountId: l.account_id,
            debit: Number(l.credit_amount),
            credit: Number(l.debit_amount),
            description: l.description ?? undefined,
            customerId: l.customer_id ?? undefined,
          })),
        },
        manager,
      );

      for (const m of movements) {
        await stockRecorder.reverseIn(m.id, userId, manager);
      }

      await manager.query(
        `INSERT INTO audit_logs (user_id, action, entity, entity_id, before_data, after_data)
         VALUES ($1, 'VOID_OPENING_BALANCE', 'opening_balance', $2, $3, $4)`,
        [
          userId,
          entry.id,
          JSON.stringify({
            entryNumber: entry.entry_number,
            createdAt: entry.created_at,
            movementIds: movements.map((m) => m.id),
          }),
          JSON.stringify({
            reversalEntryId: reversalEntry.id,
            reversalEntryNumber: reversalEntry.entryNumber,
            reasonCode: REASON_CODE,
            reason,
          }),
        ],
      );

      console.log(
        `\n${entry.entry_number} dibatalkan: jurnal pembalik ${reversalEntry.entryNumber}, ${movements.length} baris stok dibalik.`,
      );
    }

    console.log(`\nSELESAI. ${plans.length} saldo awal dibatalkan.`);
  });
}

/**
 * Koreksi SATU barang di Saldo Awal (hotfix 09 Des 2026): lot saldo awal
 * barang itu dibalik, lalu dibentuk ulang menjadi satu atau lebih lot baru
 * (mis. harga berubah: 39 @206.500 + 789 @257.000 menggantikan 828 @257.000).
 *
 * SEMUANYA bertanggal settings.opening_balance_date, BUKAN hari ini —
 * keputusan user 09 Des 2026, pengecualian tertulis terhadap §2.2 (pola sama
 * revisi K2): ini koreksi saldo awal itu sendiri, jadi kartu stok & buku besar
 * Persediaan harus benar sejak hari pertama, bukan dobel sampai hari koreksi.
 *
 * Satu jurnal (source_type OPENING_BALANCE, tanggal saldo awal):
 *   Persediaan (K) nilai lot lama
 *   Persediaan (D) nilai lot baru
 *   Modal penyeimbang (D/K) selisihnya
 * Lot baru urut sesuai urutan --lot (yang pertama dijual lebih dulu, FIFO).
 * Total qty lot baru WAJIB sama dengan qty lot lama. Lot lama WAJIB belum
 * terpakai (reverseIn menolak kalau sudah terjual).
 */
async function correctProduct(
  dataSource: DataSource,
  journalPoster: JournalPosterService,
  stockRecorder: StockRecorderService,
  periodLock: PeriodLockValidatorService,
  accountResolver: AccountResolverService,
  args: ReturnType<typeof parseArgs>,
): Promise<void> {
  const {
    target: productCode,
    user,
    reason,
    execute,
    lots,
    unit,
    oldValue,
  } = args;
  if (
    !productCode ||
    !user ||
    !reason ||
    reason.trim().length < 10 ||
    lots.length === 0
  ) {
    throw new Error(
      'Pemakaian: koreksi <kode_produk> --lot <qty>@<harga> [--lot <qty>@<harga> ...] [--satuan <nama>] [--nilai-lama <rupiah>] --user <username_master> --reason "<alasan, min. 10 karakter>" [--execute]',
    );
  }

  await dataSource.transaction(async (manager) => {
    const userId = await resolveMasterUser(user, manager);

    const settingRows: { value: string }[] = await manager.query(
      `SELECT value FROM settings WHERE key = 'opening_balance_date'`,
    );
    if (!settingRows[0]?.value) {
      throw new Error('settings.opening_balance_date belum diisi.');
    }
    const [y, mo, d] = settingRows[0].value.split('-').map(Number);
    const openingDate = new Date(Date.UTC(y, mo - 1, d));
    await periodLock.assertOpeningBalanceDate(openingDate, manager);

    const products: {
      id: string;
      code: string;
      display_name: string;
      base_unit: string;
    }[] = await manager.query(
      `SELECT id, code, display_name, base_unit FROM products WHERE code = $1`,
      [productCode],
    );
    const product = products[0];
    if (!product) throw new Error(`Produk "${productCode}" tidak ditemukan.`);

    const conversions: { unit_name: string; qty_in_base_unit: string }[] =
      await manager.query(
        `SELECT unit_name, qty_in_base_unit FROM product_unit_conversions WHERE product_id = $1`,
        [product.id],
      );
    const units = [
      { name: product.base_unit, factor: 1 },
      ...conversions.map((c) => ({
        name: c.unit_name,
        factor: Number(c.qty_in_base_unit),
      })),
    ].sort((a, b) => b.factor - a.factor);
    // Default satuan terbesar — sama dengan import Excel saldo awal.
    const chosenUnit = unit
      ? units.find(
          (u) => u.name.trim().toLowerCase() === unit.trim().toLowerCase(),
        )
      : units[0];
    if (!chosenUnit) {
      throw new Error(
        `Satuan "${unit}" tidak dikenal (pilihan: ${units.map((u) => u.name).join(', ')}).`,
      );
    }

    // Lot saldo awal AKTIF barang ini (belum pernah dibalik).
    const oldMovements: (MovementRow & { lot_id: string | null })[] =
      await manager.query(
        `SELECT sm.id, sm.product_id, p.display_name AS product_name,
                sm.warehouse_id, sm.qty_base_unit, sm.unit_cost,
                lot.id AS lot_id, lot.qty_in, lot.qty_remaining,
                false AS already_reversed
           FROM stock_movements sm
           JOIN products p ON p.id = sm.product_id
           LEFT JOIN stock_cost_lots lot ON lot.movement_id = sm.id
          WHERE sm.source_type = 'OPENING_BALANCE'
            AND sm.product_id = $1
            AND sm.qty_base_unit > 0
            AND NOT EXISTS (SELECT 1 FROM stock_movements r
                             WHERE r.source_id = sm.id
                               AND r.source_type IN ('VOID_REVERSAL', 'OPENING_CORRECTION'))
          ORDER BY sm.created_at
          FOR UPDATE OF sm`,
        [product.id],
      );
    if (oldMovements.length === 0) {
      throw new Error(
        `Produk ${productCode} tidak punya lot saldo awal aktif.`,
      );
    }
    if (oldMovements.length > 1) {
      throw new Error(
        `Produk ${productCode} punya ${oldMovements.length} lot saldo awal aktif — mode koreksi hanya mendukung satu. Hubungi developer.`,
      );
    }
    const old = oldMovements[0];
    if (
      old.qty_in === null ||
      Number(old.qty_in) !== Number(old.qty_remaining)
    ) {
      throw new Error(
        `Lot saldo awal ${productCode} sudah terpakai (sisa ${old.qty_remaining ?? '-'} dari ${old.qty_in ?? '-'}). Tidak bisa dikoreksi — hubungi developer.`,
      );
    }

    // Nilai jurnal lot lama = qty × harga yang DIKETIK dulu (lineValue), bukan
    // qty_base × unit_cost (membawa sisa pembulatan 4 desimal). Harga ketik
    // direkonstruksi dari unit_cost × isi satuan, dibulatkan ke rupiah.
    const oldQtyBase = Number(old.qty_base_unit);
    const oldQtyInUnit = oldQtyBase / chosenUnit.factor;
    let oldValueCents: number;
    if (oldValue !== undefined) {
      oldValueCents = Math.round(Number(oldValue) * 100);
      if (!Number.isFinite(oldValueCents) || oldValueCents <= 0) {
        throw new Error(`--nilai-lama "${oldValue}" tidak valid.`);
      }
    } else {
      if (Math.abs(oldQtyInUnit - Math.round(oldQtyInUnit)) > 1e-6) {
        throw new Error(
          `Qty lot lama (${oldQtyBase} ${product.base_unit}) bukan kelipatan ${chosenUnit.name} — isi --nilai-lama <rupiah> sesuai nilai baris Excel lama.`,
        );
      }
      const oldPrice = Math.round(Number(old.unit_cost) * chosenUnit.factor);
      oldValueCents = Math.round(Math.round(oldQtyInUnit) * oldPrice * 100);
    }
    const derivedOldCents = Math.round(
      oldQtyBase * Number(old.unit_cost) * 100,
    );
    const toleranceCents = Math.round((oldQtyBase * 0.0001 + 0.01) * 100) + 1;
    if (Math.abs(oldValueCents - derivedOldCents) > toleranceCents) {
      throw new Error(
        `Nilai lot lama Rp ${rp(oldValueCents / 100)} tidak cocok dengan qty × harga pokok lot (Rp ${rp(derivedOldCents / 100)}). Periksa --nilai-lama.`,
      );
    }

    const newLots = lots.map((spec) => {
      const m = /^\s*([\d.]+)\s*@\s*([\d.]+)\s*$/.exec(spec);
      if (!m) {
        throw new Error(
          `--lot "${spec}" tidak valid. Format: <qty>@<harga>, mis. 39@206500 (tanpa titik ribuan).`,
        );
      }
      const qty = Number(m[1]);
      const price = Number(m[2]);
      if (!(qty > 0) || !(price >= 0)) {
        throw new Error(`--lot "${spec}": qty harus > 0 dan harga ≥ 0.`);
      }
      return {
        qty,
        price,
        qtyBaseUnit: round4(qty * chosenUnit.factor),
        unitCost: round4(price / chosenUnit.factor),
        valueCents: Math.round(qty * price * 100),
      };
    });
    const newQtyBase = round4(newLots.reduce((s, l) => s + l.qtyBaseUnit, 0));
    if (Math.abs(newQtyBase - oldQtyBase) > 1e-4) {
      throw new Error(
        `Total qty lot baru (${newQtyBase} ${product.base_unit}) tidak sama dengan qty lot lama (${oldQtyBase} ${product.base_unit}). Mode koreksi hanya memecah/mengganti harga, bukan mengubah qty.`,
      );
    }
    const newValueCents = newLots.reduce((s, l) => s + l.valueCents, 0);
    const diffCents = newValueCents - oldValueCents;

    const inventoryAccountId = await accountResolver.resolveSingleActive(
      'is_inventory_account = true',
      'Persediaan',
      manager,
    );
    const equityAccountId = await accountResolver.resolveSingleActive(
      'is_opening_balance_equity_account = true',
      'Modal (penyeimbang saldo awal)',
      manager,
    );

    console.log(
      `\nKOREKSI SALDO AWAL: ${product.display_name} (${product.code})`,
    );
    console.log(`  tanggal  : ${settingRows[0].value} (tanggal saldo awal)`);
    console.log(
      `  satuan   : ${chosenUnit.name} (isi ${chosenUnit.factor} ${product.base_unit})\n`,
    );
    console.log(
      `  Lot LAMA dibalik : ${oldQtyInUnit} ${chosenUnit.name} @ ${rp(Number(old.unit_cost) * chosenUnit.factor)}  = Rp ${rp(oldValueCents / 100)}`,
    );
    console.log('  Lot BARU (urutan FIFO, atas dijual dulu):');
    newLots.forEach((l, i) =>
      console.log(
        `    ${i + 1}. ${l.qty} ${chosenUnit.name} @ ${rp(l.price)}  = Rp ${rp(l.valueCents / 100)}`,
      ),
    );
    console.log(`  Total lot baru   : Rp ${rp(newValueCents / 100)}`);
    console.log(
      `  Selisih ke Modal : Rp ${rp(Math.abs(diffCents) / 100)} ${diffCents < 0 ? '(Modal DEBIT / berkurang)' : diffCents > 0 ? '(Modal KREDIT / bertambah)' : '(nol)'}`,
    );

    if (!execute) {
      console.log(
        '\nDRY-RUN — tidak ada yang diubah. Tambahkan --execute untuk menjalankan.',
      );
      throw new DryRunRollback();
    }

    await stockRecorder.reverseIn(old.id, userId, manager, {
      movementDate: openingDate,
      reversalSourceType: 'OPENING_CORRECTION',
    });

    const newMovementIds: string[] = [];
    for (const l of newLots) {
      const movement = await stockRecorder.recordIn(
        {
          productId: product.id,
          warehouseId: old.warehouse_id,
          qtyBaseUnit: l.qtyBaseUnit,
          unitCost: l.unitCost,
          lotDate: openingDate,
          movementDate: openingDate,
          movementType: StockMovementType.OPENING,
          sourceType: 'OPENING_BALANCE',
          createdBy: userId,
        },
        manager,
      );
      newMovementIds.push(movement.id);
    }

    const journalLines: PostJournalLineDto[] = [
      {
        accountId: inventoryAccountId,
        debit: newValueCents / 100,
        credit: 0,
        description: `Saldo awal persediaan ${product.code} (koreksi)`,
      },
      {
        accountId: inventoryAccountId,
        debit: 0,
        credit: oldValueCents / 100,
        description: `Pembalik saldo awal persediaan ${product.code}`,
      },
    ];
    if (diffCents !== 0) {
      journalLines.push({
        accountId: equityAccountId,
        debit: diffCents < 0 ? Math.abs(diffCents) / 100 : 0,
        credit: diffCents > 0 ? diffCents / 100 : 0,
        description: 'Saldo awal — penyeimbang Modal (koreksi)',
      });
    }
    const entry = await journalPoster.post(
      {
        entryDate: openingDate,
        description: `${CORRECTION_DESCRIPTION_PREFIX} ${product.code}: ${reason}`,
        sourceType: 'OPENING_BALANCE',
        sourceId: null,
        createdBy: userId,
        lines: journalLines,
      },
      manager,
    );

    await manager.query(
      `INSERT INTO audit_logs (user_id, action, entity, entity_id, before_data, after_data)
       VALUES ($1, 'CORRECT_OPENING_BALANCE', 'opening_balance', $2, $3, $4)`,
      [
        userId,
        old.id,
        JSON.stringify({
          productCode: product.code,
          movementId: old.id,
          qtyBaseUnit: oldQtyBase,
          unitCost: old.unit_cost,
          value: oldValueCents / 100,
        }),
        JSON.stringify({
          journalEntryId: entry.id,
          journalEntryNumber: entry.entryNumber,
          movementIds: newMovementIds,
          lots: newLots.map((l) => ({
            qty: l.qty,
            unit: chosenUnit.name,
            price: l.price,
          })),
          reason,
        }),
      ],
    );

    console.log(
      `\nSELESAI. Jurnal koreksi ${entry.entryNumber}, lot lama dibalik, ${newLots.length} lot baru dibuat.`,
    );
  });
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

class DryRunRollback extends Error {}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (
    args.command !== 'list' &&
    args.command !== 'void' &&
    args.command !== 'koreksi'
  ) {
    console.log(
      'Pemakaian:\n  list\n  void <entry_number|SEMUA> --user <username_master> --reason "<alasan>" [--execute]\n  koreksi <kode_produk> --lot <qty>@<harga> [--lot ...] [--satuan <nama>] [--nilai-lama <rupiah>] --user <username_master> --reason "<alasan>" [--execute]',
    );
    process.exitCode = 1;
    return;
  }

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  try {
    const dataSource = app.get(DataSource);
    if (args.command === 'list') {
      await list(dataSource);
    } else if (args.command === 'koreksi') {
      await correctProduct(
        dataSource,
        app.get(JournalPosterService),
        app.get(StockRecorderService),
        app.get(PeriodLockValidatorService),
        app.get(AccountResolverService),
        args,
      );
    } else {
      await voidEntry(
        dataSource,
        app.get(JournalPosterService),
        app.get(StockRecorderService),
        args,
      );
    }
  } catch (err) {
    if (!(err instanceof DryRunRollback)) {
      console.error(`\nGAGAL: ${(err as Error).message}`);
      console.error('Tidak ada perubahan yang tersimpan (rollback).');
      process.exitCode = 1;
    }
  } finally {
    await app.close();
  }
}

void main();
