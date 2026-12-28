import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { DataSource, EntityManager } from 'typeorm';
import { AppModule } from '../app.module';
import { AccountResolverService } from '../core/account-resolver/account-resolver.service';
import { PostJournalLineDto } from '../core/journal-poster/dto/post-journal.dto';
import { JournalPosterService } from '../core/journal-poster/journal-poster.service';
import { PeriodLockValidatorService } from '../core/period-lock/period-lock-validator.service';
import { ArAccountResolverService } from '../core/receivables/ar-account-resolver.service';
import {
  REVERSAL_SOURCE_TYPES,
  StockRecorderService,
} from '../core/stock-recorder/stock-recorder.service';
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
 *
 * Tukar qty+harga saldo awal DUA barang (hotfix 09 Des 2026, lihat swapProducts()):
 *   node dist/scripts/void-opening-balance.js tukar <kode_produk_A> <kode_produk_B> --user <username_master> --reason "<alasan>" [--execute]
 *
 * Pelunasan PIUTANG saldo awal (hotfix 09 Des 2026, lihat payOpeningReceivables()):
 *   node dist/scripts/void-opening-balance.js lunasi-piutang --kas <kode_akun_kas> --tanggal <YYYY-MM-DD> (--semua | --pelanggan <kode>[=<nominal>] ...) --user <username_master> --reason "<alasan>" [--execute]
 *   node dist/scripts/void-opening-balance.js batal-lunasi <entry_number> --user <username_master> --reason "<alasan>" [--execute]
 *   node dist/scripts/void-opening-balance.js batal-titipan <nomor_mutasi_GD> --user <username_master> --reason "<alasan>" [--execute]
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
const SWAP_DESCRIPTION_PREFIX = 'Tukar Saldo Awal';
const OPENING_AR_PAYMENT_SOURCE = 'OPENING_AR_PAYMENT';
const OPENING_AR_PAYMENT_VOID_REASON = 'BATAL_PELUNASAN_SALDO_AWAL';

function parseArgs(argv: string[]): {
  command: string | undefined;
  target: string | undefined;
  target2: string | undefined;
  user: string | undefined;
  reason: string | undefined;
  execute: boolean;
  lots: string[];
  unit: string | undefined;
  oldValue: string | undefined;
  cashCode: string | undefined;
  date: string | undefined;
  customers: string[];
  all: boolean;
} {
  const [command, ...afterCommand] = argv;
  const hasTarget =
    afterCommand.length > 0 && !afterCommand[0].startsWith('--');
  const target = hasTarget ? afterCommand[0] : undefined;
  const rest = hasTarget ? afterCommand.slice(1) : afterCommand;
  let user: string | undefined;
  let reason: string | undefined;
  let execute = false;
  const lots: string[] = [];
  let unit: string | undefined;
  let oldValue: string | undefined;
  let cashCode: string | undefined;
  let date: string | undefined;
  const customers: string[] = [];
  let all = false;
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--')) positional.push(rest[i]);
    else if (rest[i] === '--user') user = rest[++i];
    else if (rest[i] === '--reason') reason = rest[++i];
    else if (rest[i] === '--execute') execute = true;
    else if (rest[i] === '--lot') lots.push(rest[++i]);
    else if (rest[i] === '--satuan') unit = rest[++i];
    else if (rest[i] === '--nilai-lama') oldValue = rest[++i];
    else if (rest[i] === '--kas') cashCode = rest[++i];
    else if (rest[i] === '--tanggal') date = rest[++i];
    else if (rest[i] === '--pelanggan') customers.push(rest[++i]);
    else if (rest[i] === '--semua') all = true;
  }
  return {
    command,
    target,
    target2: positional[0],
    user,
    reason,
    execute,
    lots,
    unit,
    oldValue,
    cashCode,
    date,
    customers,
    all,
  };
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
                     WHERE r.source_type = ANY($2)
                       AND r.source_id = sm.id) AS already_reversed
       FROM stock_movements sm
       LEFT JOIN products p ON p.id = sm.product_id
       LEFT JOIN stock_cost_lots lot ON lot.movement_id = sm.id
      WHERE sm.source_type = 'OPENING_BALANCE'
        AND sm.created_at =
            (SELECT je.created_at FROM journal_entries je WHERE je.id = $1)
      ORDER BY p.display_name`,
    [entryId, REVERSAL_SOURCE_TYPES],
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

      // Piutang saldo awal yang sudah dilunasi (lunasi-piutang) tidak boleh
      // ikut dibalik — saldo piutang pelanggan itu akan jadi minus.
      const receivables = await loadOpeningReceivables(manager);
      for (const l of lines) {
        if (!l.customer_id || Number(l.debit_amount) <= 0) continue;
        const r = receivables.get(l.customer_id);
        const debitCents = Math.round(Number(l.debit_amount) * 100);
        if (!r || r.outstandingCents < debitCents) {
          throw new Error(
            `${entry.entry_number}: piutang saldo awal pelanggan ${r ? `${r.code} ${r.name}` : l.customer_id} sudah (sebagian) dilunasi. Batalkan pelunasannya dulu lewat "batal-lunasi".`,
          );
        }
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

// --- Koreksi / tukar per barang (hotfix 09 Des 2026) -------------------------
//
// SEMUANYA bertanggal settings.opening_balance_date, BUKAN hari ini —
// keputusan user 09 Des 2026, pengecualian tertulis terhadap §2.2 (pola sama
// revisi K2): ini koreksi saldo awal itu sendiri, jadi kartu stok & buku besar
// Persediaan harus benar sejak hari pertama, bukan dobel sampai hari koreksi.
// Lot lama WAJIB belum terpakai (reverseIn juga menolak kalau sudah terjual).

interface ProductWithUnit {
  id: string;
  code: string;
  display_name: string;
  base_unit: string;
  unit: { name: string; factor: number };
}

type OpeningLotRow = MovementRow & { lot_id: string | null };

/** Lot lama yang sudah direkonstruksi ke angka yang DIKETIK di Excel. */
interface OldLot {
  row: OpeningLotRow;
  qtyBase: number;
  qtyInUnit: number;
  price: number;
  valueCents: number;
}

interface NewLot {
  qty: number;
  price: number;
  qtyBaseUnit: number;
  unitCost: number;
  valueCents: number;
}

async function resolveOpeningDate(
  periodLock: PeriodLockValidatorService,
  manager: EntityManager,
): Promise<{ date: Date; label: string }> {
  const rows: { value: string }[] = await manager.query(
    `SELECT value FROM settings WHERE key = 'opening_balance_date'`,
  );
  if (!rows[0]?.value) {
    throw new Error('settings.opening_balance_date belum diisi.');
  }
  const [y, mo, d] = rows[0].value.split('-').map(Number);
  const date = new Date(Date.UTC(y, mo - 1, d));
  await periodLock.assertOpeningBalanceDate(date, manager);
  return { date, label: rows[0].value };
}

// Default satuan terbesar — sama dengan import Excel saldo awal.
async function loadProductWithUnit(
  code: string,
  unitName: string | undefined,
  manager: EntityManager,
): Promise<ProductWithUnit> {
  const products: Omit<ProductWithUnit, 'unit'>[] = await manager.query(
    `SELECT id, code, display_name, base_unit FROM products WHERE code = $1`,
    [code],
  );
  const product = products[0];
  if (!product) throw new Error(`Produk "${code}" tidak ditemukan.`);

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
  const unit = unitName
    ? units.find(
        (u) => u.name.trim().toLowerCase() === unitName.trim().toLowerCase(),
      )
    : units[0];
  if (!unit) {
    throw new Error(
      `Satuan "${unitName}" tidak dikenal untuk ${code} (pilihan: ${units.map((u) => u.name).join(', ')}).`,
    );
  }
  return { ...product, unit };
}

/**
 * Tepat SATU lot saldo awal aktif (belum dibalik) dan belum terpakai, lalu
 * direkonstruksi ke angka yang diketik: nilai jurnal = qty × harga ketik
 * (lineValue), BUKAN qty_base × unit_cost yang membawa sisa pembulatan 4
 * desimal. Harga ketik = unit_cost × isi satuan, dibulatkan ke rupiah.
 */
async function loadOldLot(
  product: ProductWithUnit,
  oldValueOverride: string | undefined,
  manager: EntityManager,
): Promise<OldLot> {
  const rows: OpeningLotRow[] = await manager.query(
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
                           AND r.source_type = ANY($2))
      ORDER BY sm.created_at
      FOR UPDATE OF sm`,
    [product.id, REVERSAL_SOURCE_TYPES],
  );
  if (rows.length === 0) {
    throw new Error(`Produk ${product.code} tidak punya lot saldo awal aktif.`);
  }
  if (rows.length > 1) {
    throw new Error(
      `Produk ${product.code} punya ${rows.length} lot saldo awal aktif — harus tepat satu. Hubungi developer.`,
    );
  }
  const row = rows[0];
  if (row.qty_in === null || Number(row.qty_in) !== Number(row.qty_remaining)) {
    throw new Error(
      `Lot saldo awal ${product.code} sudah terpakai (sisa ${row.qty_remaining ?? '-'} dari ${row.qty_in ?? '-'}). Tidak bisa dikoreksi — hubungi developer.`,
    );
  }

  const qtyBase = Number(row.qty_base_unit);
  const qtyInUnit = qtyBase / product.unit.factor;
  const price = Math.round(Number(row.unit_cost) * product.unit.factor);
  let valueCents: number;
  if (oldValueOverride !== undefined) {
    valueCents = Math.round(Number(oldValueOverride) * 100);
    if (!Number.isFinite(valueCents) || valueCents <= 0) {
      throw new Error(`--nilai-lama "${oldValueOverride}" tidak valid.`);
    }
  } else {
    if (Math.abs(qtyInUnit - Math.round(qtyInUnit)) > 1e-6) {
      throw new Error(
        `Qty lot lama ${product.code} (${qtyBase} ${product.base_unit}) bukan kelipatan ${product.unit.name}` +
          ` — untuk "koreksi" isi --nilai-lama <rupiah> sesuai nilai baris Excel lama.`,
      );
    }
    valueCents = Math.round(Math.round(qtyInUnit) * price * 100);
  }
  const derivedCents = Math.round(qtyBase * Number(row.unit_cost) * 100);
  const toleranceCents = Math.round((qtyBase * 0.0001 + 0.01) * 100) + 1;
  if (Math.abs(valueCents - derivedCents) > toleranceCents) {
    throw new Error(
      `Nilai lot lama ${product.code} Rp ${rp(valueCents / 100)} tidak cocok dengan qty × harga pokok lot (Rp ${rp(derivedCents / 100)}). Periksa --nilai-lama.`,
    );
  }
  return { row, qtyBase, qtyInUnit, price, valueCents };
}

function buildNewLot(
  qty: number,
  price: number,
  unit: { factor: number },
): NewLot {
  return {
    qty,
    price,
    qtyBaseUnit: round4(qty * unit.factor),
    unitCost: round4(price / unit.factor),
    valueCents: Math.round(qty * price * 100),
  };
}

async function recordNewLots(
  stockRecorder: StockRecorderService,
  product: ProductWithUnit,
  warehouseId: string,
  lots: NewLot[],
  openingDate: Date,
  userId: string,
  manager: EntityManager,
): Promise<string[]> {
  const ids: string[] = [];
  for (const l of lots) {
    const movement = await stockRecorder.recordIn(
      {
        productId: product.id,
        warehouseId,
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
    // E2: koreksi hanya untuk lot yang belum terpakai sama sekali, jadi di
    // gudang ini tidak mungkin ada stok minus yang terbuka (barang masuk
    // selalu menutupnya). Kalau tetap terjadi, jurnal koreksi di bawah tidak
    // memuat penyesuaian HPP-nya — tolak, jangan diam-diam.
    if (movement.shortfallSettlement.qty > 0) {
      throw new Error(
        `Lot baru ${product.code} menutup stok minus ${movement.shortfallSettlement.qty} ${product.base_unit} — koreksi saldo awal tidak bisa dipakai di sini, hubungi developer.`,
      );
    }
    ids.push(movement.id);
  }
  return ids;
}

function equityPlugLine(
  equityAccountId: string,
  diffCents: number,
  label: string,
): PostJournalLineDto[] {
  if (diffCents === 0) return [];
  return [
    {
      accountId: equityAccountId,
      debit: diffCents < 0 ? Math.abs(diffCents) / 100 : 0,
      credit: diffCents > 0 ? diffCents / 100 : 0,
      description: `Saldo awal — penyeimbang Modal (${label})`,
    },
  ];
}

function printJournalPreview(
  lines: PostJournalLineDto[],
  accountNames: Map<string, string>,
): void {
  console.log('\n  Jurnal (tanggal saldo awal):');
  for (const l of lines) {
    console.log(
      `    ${(accountNames.get(l.accountId) ?? l.accountId).padEnd(36)} D ${rp(l.debit).padStart(18)}  K ${rp(l.credit).padStart(18)}  ${l.description ?? ''}`,
    );
  }
}

async function loadAccounts(
  accountResolver: AccountResolverService,
  manager: EntityManager,
): Promise<{
  inventoryAccountId: string;
  equityAccountId: string;
  names: Map<string, string>;
}> {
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
  const rows: { id: string; code: string; name: string }[] =
    await manager.query(
      `SELECT id, code, name FROM chart_of_accounts WHERE id = ANY($1)`,
      [[inventoryAccountId, equityAccountId]],
    );
  const names = new Map(rows.map((r) => [r.id, `${r.code} ${r.name}`]));
  return { inventoryAccountId, equityAccountId, names };
}

function assertReason(reason: string | undefined, usage: string): string {
  if (!reason || reason.trim().length < 10) throw new Error(usage);
  return reason;
}

/**
 * koreksi: lot saldo awal SATU barang dibalik lalu dibentuk ulang menjadi
 * satu atau lebih lot baru (mis. harga berubah: 39 @206.500 + 789 @257.000
 * menggantikan 828 @257.000). Lot baru urut sesuai urutan --lot (yang pertama
 * dijual lebih dulu, FIFO). Total qty lot baru WAJIB sama dengan qty lama.
 *
 * Jurnal: Persediaan (D) nilai baru / Persediaan (K) nilai lama / Modal selisih.
 */
async function correctProduct(
  dataSource: DataSource,
  journalPoster: JournalPosterService,
  stockRecorder: StockRecorderService,
  periodLock: PeriodLockValidatorService,
  accountResolver: AccountResolverService,
  args: ReturnType<typeof parseArgs>,
): Promise<void> {
  const usage =
    'Pemakaian: koreksi <kode_produk> --lot <qty>@<harga> [--lot <qty>@<harga> ...] [--satuan <nama>] [--nilai-lama <rupiah>] --user <username_master> --reason "<alasan, min. 10 karakter>" [--execute]';
  const { target: productCode, user, execute, lots, unit, oldValue } = args;
  if (!productCode || !user || lots.length === 0) throw new Error(usage);
  const reason = assertReason(args.reason, usage);

  await dataSource.transaction(async (manager) => {
    const userId = await resolveMasterUser(user, manager);
    const opening = await resolveOpeningDate(periodLock, manager);
    const product = await loadProductWithUnit(productCode, unit, manager);
    const old = await loadOldLot(product, oldValue, manager);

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
      return buildNewLot(qty, price, product.unit);
    });
    const newQtyBase = round4(newLots.reduce((s, l) => s + l.qtyBaseUnit, 0));
    if (Math.abs(newQtyBase - old.qtyBase) > 1e-4) {
      throw new Error(
        `Total qty lot baru (${newQtyBase} ${product.base_unit}) tidak sama dengan qty lot lama (${old.qtyBase} ${product.base_unit}). Mode koreksi hanya memecah/mengganti harga, bukan mengubah qty.`,
      );
    }
    const newValueCents = newLots.reduce((s, l) => s + l.valueCents, 0);
    const diffCents = newValueCents - old.valueCents;

    const accounts = await loadAccounts(accountResolver, manager);
    const journalLines: PostJournalLineDto[] = [
      {
        accountId: accounts.inventoryAccountId,
        debit: newValueCents / 100,
        credit: 0,
        description: `Saldo awal persediaan ${product.code} (koreksi)`,
      },
      {
        accountId: accounts.inventoryAccountId,
        debit: 0,
        credit: old.valueCents / 100,
        description: `Pembalik saldo awal persediaan ${product.code}`,
      },
      ...equityPlugLine(accounts.equityAccountId, diffCents, 'koreksi'),
    ];

    const u = product.unit.name;
    console.log(
      `\nKOREKSI SALDO AWAL: ${product.display_name} (${product.code})`,
    );
    console.log(`  tanggal  : ${opening.label} (tanggal saldo awal)`);
    console.log(
      `  satuan   : ${u} (isi ${product.unit.factor} ${product.base_unit})\n`,
    );
    console.log(
      `  Lot LAMA dibalik : ${old.qtyInUnit} ${u} @ ${rp(old.price)}  = Rp ${rp(old.valueCents / 100)}`,
    );
    console.log('  Lot BARU (urutan FIFO, atas dijual dulu):');
    newLots.forEach((l, i) =>
      console.log(
        `    ${i + 1}. ${l.qty} ${u} @ ${rp(l.price)}  = Rp ${rp(l.valueCents / 100)}`,
      ),
    );
    console.log(`  Total lot baru   : Rp ${rp(newValueCents / 100)}`);
    console.log(
      `  Selisih ke Modal : Rp ${rp(Math.abs(diffCents) / 100)} ${diffCents < 0 ? '(Modal DEBIT / berkurang)' : diffCents > 0 ? '(Modal KREDIT / bertambah)' : '(nol)'}`,
    );
    printJournalPreview(journalLines, accounts.names);

    if (!execute) {
      console.log(
        '\nDRY-RUN — tidak ada yang diubah. Tambahkan --execute untuk menjalankan.',
      );
      throw new DryRunRollback();
    }

    await stockRecorder.reverseIn(old.row.id, userId, manager, {
      movementDate: opening.date,
      reversalSourceType: 'OPENING_CORRECTION',
    });
    const newMovementIds = await recordNewLots(
      stockRecorder,
      product,
      old.row.warehouse_id,
      newLots,
      opening.date,
      userId,
      manager,
    );

    const entry = await journalPoster.post(
      {
        entryDate: opening.date,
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
        old.row.id,
        JSON.stringify({
          productCode: product.code,
          movementId: old.row.id,
          qtyBaseUnit: old.qtyBase,
          unitCost: old.row.unit_cost,
          value: old.valueCents / 100,
        }),
        JSON.stringify({
          journalEntryId: entry.id,
          journalEntryNumber: entry.entryNumber,
          movementIds: newMovementIds,
          lots: newLots.map((l) => ({ qty: l.qty, unit: u, price: l.price })),
          reason,
        }),
      ],
    );

    console.log(
      `\nSELESAI. Jurnal koreksi ${entry.entryNumber}, lot lama dibalik, ${newLots.length} lot baru dibuat.`,
    );
  });
}

/**
 * tukar: qty & harga saldo awal dua barang tertukar saat input (mis. baris
 * Excel salah kode). Lot lama A dan B dibalik, lalu A menerima qty + harga B
 * dan B menerima milik A — dalam satuan terbesar masing-masing (angka yang
 * diketik di Excel), tanggal saldo awal yang sama.
 *
 * Jurnal: Persediaan (K) nilai lama A + B / Persediaan (D) nilai baru A + B,
 * selisih bersih (seharusnya nol karena nilainya hanya bertukar tempat) ke
 * Modal. Gudang tiap barang tetap gudang lot lamanya.
 */
async function swapProducts(
  dataSource: DataSource,
  journalPoster: JournalPosterService,
  stockRecorder: StockRecorderService,
  periodLock: PeriodLockValidatorService,
  accountResolver: AccountResolverService,
  args: ReturnType<typeof parseArgs>,
): Promise<void> {
  const usage =
    'Pemakaian: tukar <kode_produk_A> <kode_produk_B> --user <username_master> --reason "<alasan, min. 10 karakter>" [--execute]';
  const { target: codeA, target2: codeB, user, execute } = args;
  if (!codeA || !codeB || !user) throw new Error(usage);
  const reason = assertReason(args.reason, usage);
  if (codeA === codeB) {
    throw new Error('Kode produk A dan B tidak boleh sama.');
  }

  await dataSource.transaction(async (manager) => {
    const userId = await resolveMasterUser(user, manager);
    const opening = await resolveOpeningDate(periodLock, manager);

    // Kunci lot berurutan kode — dua eksekusi bersamaan tidak saling deadlock.
    const [firstCode, secondCode] = [codeA, codeB].sort();
    const loaded = new Map<string, { product: ProductWithUnit; old: OldLot }>();
    for (const code of [firstCode, secondCode]) {
      const product = await loadProductWithUnit(code, undefined, manager);
      loaded.set(code, {
        product,
        old: await loadOldLot(product, undefined, manager),
      });
    }
    const a = loaded.get(codeA)!;
    const b = loaded.get(codeB)!;

    const newA = buildNewLot(b.old.qtyInUnit, b.old.price, a.product.unit);
    const newB = buildNewLot(a.old.qtyInUnit, a.old.price, b.product.unit);
    const oldTotalCents = a.old.valueCents + b.old.valueCents;
    const newTotalCents = newA.valueCents + newB.valueCents;
    const diffCents = newTotalCents - oldTotalCents;

    const accounts = await loadAccounts(accountResolver, manager);
    const journalLines: PostJournalLineDto[] = [
      {
        accountId: accounts.inventoryAccountId,
        debit: 0,
        credit: a.old.valueCents / 100,
        description: `Pembalik saldo awal persediaan ${a.product.code}`,
      },
      {
        accountId: accounts.inventoryAccountId,
        debit: 0,
        credit: b.old.valueCents / 100,
        description: `Pembalik saldo awal persediaan ${b.product.code}`,
      },
      {
        accountId: accounts.inventoryAccountId,
        debit: newA.valueCents / 100,
        credit: 0,
        description: `Saldo awal persediaan ${a.product.code} (tukar)`,
      },
      {
        accountId: accounts.inventoryAccountId,
        debit: newB.valueCents / 100,
        credit: 0,
        description: `Saldo awal persediaan ${b.product.code} (tukar)`,
      },
      ...equityPlugLine(accounts.equityAccountId, diffCents, 'tukar'),
    ];

    const describe = (
      p: ProductWithUnit,
      qty: number,
      price: number,
      valueCents: number,
    ) =>
      `${String(qty).padStart(8)} ${p.unit.name.padEnd(6)} @ ${rp(price).padStart(14)} = Rp ${rp(valueCents / 100).padStart(18)}`;
    console.log('\nTUKAR SALDO AWAL');
    console.log(`  tanggal : ${opening.label} (tanggal saldo awal)\n`);
    for (const [label, x, after] of [
      ['A', a, newA],
      ['B', b, newB],
    ] as const) {
      console.log(
        `  ${label}. ${x.product.display_name} (${x.product.code}) — isi ${x.product.unit.factor} ${x.product.base_unit}/${x.product.unit.name}`,
      );
      console.log(
        `     SEBELUM : ${describe(x.product, x.old.qtyInUnit, x.old.price, x.old.valueCents)}`,
      );
      console.log(
        `     SESUDAH : ${describe(x.product, after.qty, after.price, after.valueCents)}`,
      );
    }
    console.log(
      `\n  Total persediaan: sebelum Rp ${rp(oldTotalCents / 100)}, sesudah Rp ${rp(newTotalCents / 100)}` +
        (diffCents === 0
          ? ' (selisih nol, tanpa baris Modal)'
          : ` — selisih Rp ${rp(Math.abs(diffCents) / 100)} ke Modal (${diffCents < 0 ? 'DEBIT' : 'KREDIT'})`),
    );
    printJournalPreview(journalLines, accounts.names);

    if (!execute) {
      console.log(
        '\nDRY-RUN — tidak ada yang diubah. Tambahkan --execute untuk menjalankan.',
      );
      throw new DryRunRollback();
    }

    for (const x of [a, b]) {
      await stockRecorder.reverseIn(x.old.row.id, userId, manager, {
        movementDate: opening.date,
        reversalSourceType: 'OPENING_CORRECTION',
      });
    }
    const [newAIds, newBIds] = [
      await recordNewLots(
        stockRecorder,
        a.product,
        a.old.row.warehouse_id,
        [newA],
        opening.date,
        userId,
        manager,
      ),
      await recordNewLots(
        stockRecorder,
        b.product,
        b.old.row.warehouse_id,
        [newB],
        opening.date,
        userId,
        manager,
      ),
    ];

    const entry = await journalPoster.post(
      {
        entryDate: opening.date,
        description: `${SWAP_DESCRIPTION_PREFIX} ${a.product.code} ↔ ${b.product.code}: ${reason}`,
        sourceType: 'OPENING_BALANCE',
        sourceId: null,
        createdBy: userId,
        lines: journalLines,
      },
      manager,
    );

    const snapshot = (p: ProductWithUnit, l: NewLot | OldLot) => ({
      productCode: p.code,
      qty: 'qtyInUnit' in l ? l.qtyInUnit : l.qty,
      unit: p.unit.name,
      price: l.price,
      value: l.valueCents / 100,
    });
    await manager.query(
      `INSERT INTO audit_logs (user_id, action, entity, entity_id, before_data, after_data)
       VALUES ($1, 'SWAP_OPENING_BALANCE', 'opening_balance', $2, $3, $4)`,
      [
        userId,
        a.old.row.id,
        JSON.stringify({
          movementIds: [a.old.row.id, b.old.row.id],
          lots: [snapshot(a.product, a.old), snapshot(b.product, b.old)],
        }),
        JSON.stringify({
          journalEntryId: entry.id,
          journalEntryNumber: entry.entryNumber,
          movementIds: [...newAIds, ...newBIds],
          lots: [snapshot(a.product, newA), snapshot(b.product, newB)],
          reason,
        }),
      ],
    );

    console.log(
      `\nSELESAI. Jurnal tukar ${entry.entryNumber}, 2 lot lama dibalik, 2 lot baru dibuat.`,
    );
  });
}

interface OpeningReceivable {
  customerId: string;
  code: string;
  name: string;
  arAccountId: string | null;
  accountId: string;
  outstandingCents: number;
}

/**
 * Sisa piutang SALDO AWAL per pelanggan — HANYA dari jurnal saldo awal
 * (OPENING_BALANCE), pelunasannya (OPENING_AR_PAYMENT), dan pembalik
 * keduanya. Pembayaran faktur biasa (PAYMENT) sengaja tidak ikut: itu
 * melunasi faktur, bukan saldo awal.
 */
async function loadOpeningReceivables(
  manager: EntityManager,
): Promise<Map<string, OpeningReceivable>> {
  const rows: {
    customer_id: string;
    code: string;
    name: string;
    ar_account_id: string | null;
    account_id: string;
    outstanding: string;
  }[] = await manager.query(
    `WITH src AS (
       SELECT id FROM journal_entries
        WHERE source_type IN ('OPENING_BALANCE', $1)
     ), scope AS (
       SELECT id FROM src
       UNION
       SELECT r.id FROM journal_entries r
        WHERE r.reversed_entry_id IN (SELECT id FROM src)
     )
     SELECT jel.customer_id, c.code, c.name, c.ar_account_id, jel.account_id,
            SUM(jel.debit_amount - jel.credit_amount) AS outstanding
       FROM journal_entry_lines jel
       JOIN chart_of_accounts coa
         ON coa.id = jel.account_id AND coa.is_receivable_account = true
       JOIN customers c ON c.id = jel.customer_id
      WHERE jel.journal_entry_id IN (SELECT id FROM scope)
      GROUP BY jel.customer_id, c.code, c.name, c.ar_account_id, jel.account_id
     HAVING SUM(jel.debit_amount - jel.credit_amount) <> 0
      ORDER BY c.code`,
    [OPENING_AR_PAYMENT_SOURCE],
  );
  const result = new Map<string, OpeningReceivable>();
  for (const r of rows) {
    if (result.has(r.customer_id)) {
      throw new Error(
        `Piutang saldo awal pelanggan ${r.code} ${r.name} tersebar di lebih dari satu akun piutang — hubungi developer.`,
      );
    }
    result.set(r.customer_id, {
      customerId: r.customer_id,
      code: r.code,
      name: r.name,
      arAccountId: r.ar_account_id,
      accountId: r.account_id,
      outstandingCents: Math.round(Number(r.outstanding) * 100),
    });
  }
  return result;
}

function parseIsoDate(value: string | undefined, usage: string): Date {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(usage);
  const [y, mo, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) {
    throw new Error(`Tanggal "${value}" tidak valid.`);
  }
  return date;
}

/**
 * lunasi-piutang: penerimaan kas atas piutang SALDO AWAL (tidak punya
 * faktur, jadi tidak bisa lewat layar Penerimaan Kas). Satu jurnal per
 * pelanggan — Kas (D) / Piutang pelanggan (K), customer_id ikut — bertanggal
 * --tanggal. Tanggal divalidasi PeriodLockValidator seperti transaksi biasa
 * (bukan pengecualian saldo awal), jadi backdate_max_days harus cukup.
 * Default melunasi seluruh sisa; `--pelanggan KODE=nominal` untuk sebagian.
 */
async function payOpeningReceivables(
  dataSource: DataSource,
  journalPoster: JournalPosterService,
  arResolver: ArAccountResolverService,
  args: ReturnType<typeof parseArgs>,
): Promise<void> {
  const usage =
    'Pemakaian: lunasi-piutang --kas <kode_akun_kas> --tanggal <YYYY-MM-DD> (--semua | --pelanggan <kode>[=<nominal>] ...) --user <username_master> --reason "<alasan, min. 10 karakter>" [--execute]';
  const { user, execute, cashCode, all, customers } = args;
  if (!user || !cashCode || all === customers.length > 0) {
    throw new Error(usage);
  }
  const reason = assertReason(args.reason, usage);
  const date = parseIsoDate(args.date, usage);

  await dataSource.transaction(async (manager) => {
    // Dua eksekusi bersamaan tidak bisa sama-sama melunasi sisa yang sama.
    await manager.query(
      `SELECT pg_advisory_xact_lock(hashtext('opening-ar-payment'))`,
    );
    const userId = await resolveMasterUser(user, manager);

    const openingRows: { value: string }[] = await manager.query(
      `SELECT value FROM settings WHERE key = 'opening_balance_date'`,
    );
    const openingDate = openingRows[0]?.value;
    if (!openingDate)
      throw new Error('settings.opening_balance_date belum diisi.');
    if (args.date! <= openingDate) {
      throw new Error(
        `Tanggal pelunasan harus SESUDAH tanggal saldo awal (${openingDate}).`,
      );
    }

    const cashRows: { id: string; code: string; name: string }[] =
      await manager.query(
        `SELECT id, code, name FROM chart_of_accounts
          WHERE code = $1 AND is_cash_account = true AND is_active = true`,
        [cashCode],
      );
    if (!cashRows[0]) {
      throw new Error(
        `Akun kas/bank aktif dengan kode "${cashCode}" tidak ada.`,
      );
    }
    const cash = cashRows[0];

    const receivables = await loadOpeningReceivables(manager);
    const byCode = new Map([...receivables.values()].map((r) => [r.code, r]));

    const plans: { r: OpeningReceivable; payCents: number }[] = [];
    if (all) {
      for (const r of receivables.values()) {
        if (r.outstandingCents > 0)
          plans.push({ r, payCents: r.outstandingCents });
      }
    } else {
      for (const spec of customers) {
        const [code, nominal] = spec.split('=');
        const r = byCode.get(code);
        if (!r || r.outstandingCents <= 0) {
          throw new Error(
            `Pelanggan "${code}" tidak punya sisa piutang saldo awal.`,
          );
        }
        if (plans.some((p) => p.r.code === code)) {
          throw new Error(`Pelanggan "${code}" disebut lebih dari sekali.`);
        }
        let payCents = r.outstandingCents;
        if (nominal !== undefined) {
          if (!/^\d+(\.\d{1,2})?$/.test(nominal)) {
            throw new Error(
              `Nominal "${nominal}" untuk ${code} tidak valid — tulis tanpa titik ribuan, mis. 1500000.`,
            );
          }
          payCents = Math.round(Number(nominal) * 100);
          if (payCents <= 0 || payCents > r.outstandingCents) {
            throw new Error(
              `Nominal ${code} harus > 0 dan tidak melebihi sisa Rp ${rp(r.outstandingCents / 100)}.`,
            );
          }
        }
        plans.push({ r, payCents });
      }
    }
    if (plans.length === 0) {
      throw new Error(
        'Tidak ada piutang saldo awal yang tersisa untuk dilunasi.',
      );
    }

    // Akun piutang lewat fungsi bersama (CLAUDE.md §3) — wajib sama dengan
    // akun yang didebit saldo awal, kalau tidak saldonya terbelah.
    for (const { r } of plans) {
      const resolved = await arResolver.resolve(
        { arAccountId: r.arAccountId },
        manager,
      );
      if (resolved !== r.accountId) {
        throw new Error(
          `Akun piutang pelanggan ${r.code} sekarang berbeda dari akun saldo awalnya — hubungi developer.`,
        );
      }
    }

    console.log('PELUNASAN PIUTANG SALDO AWAL');
    console.log(`  tanggal : ${args.date}`);
    console.log(`  kas     : ${cash.code} ${cash.name}\n`);
    console.log(
      `  ${'Kode'.padEnd(12)} ${'Pelanggan'.padEnd(32)} ${'Sisa'.padStart(18)} ${'Dilunasi'.padStart(18)} ${'Sisa sesudah'.padStart(18)}`,
    );
    let totalCents = 0;
    for (const { r, payCents } of plans) {
      totalCents += payCents;
      console.log(
        `  ${r.code.padEnd(12)} ${r.name.slice(0, 32).padEnd(32)} ${rp(r.outstandingCents / 100).padStart(18)} ${rp(payCents / 100).padStart(18)} ${rp((r.outstandingCents - payCents) / 100).padStart(18)}`,
      );
    }
    console.log(
      `\n  ${plans.length} pelanggan, total Rp ${rp(totalCents / 100)} — ${plans.length} jurnal: ${cash.code} (D) / Piutang pelanggan (K).`,
    );

    if (!execute) {
      console.log(
        '\nDRY-RUN — tidak ada yang diubah. Tambahkan --execute untuk menjalankan.',
      );
      throw new DryRunRollback();
    }

    const entryNumbers: string[] = [];
    for (const { r, payCents } of plans) {
      const amount = payCents / 100;
      const description = `Pelunasan piutang saldo awal ${r.code} ${r.name}`;
      const entry = await journalPoster.post(
        {
          entryDate: date,
          description,
          sourceType: OPENING_AR_PAYMENT_SOURCE,
          sourceId: null,
          createdBy: userId,
          lines: [
            { accountId: cash.id, debit: amount, credit: 0, description },
            {
              accountId: r.accountId,
              debit: 0,
              credit: amount,
              description,
              customerId: r.customerId,
            },
          ],
        },
        manager,
      );
      entryNumbers.push(entry.entryNumber);
      await manager.query(
        `INSERT INTO audit_logs (user_id, action, entity, entity_id, before_data, after_data)
         VALUES ($1, 'PAY_OPENING_RECEIVABLE', 'journal_entries', $2, $3, $4)`,
        [
          userId,
          entry.id,
          JSON.stringify({
            customerCode: r.code,
            outstanding: r.outstandingCents / 100,
          }),
          JSON.stringify({
            journalEntryNumber: entry.entryNumber,
            entryDate: args.date,
            cashAccount: cash.code,
            amount,
            reason,
          }),
        ],
      );
      console.log(`  ${entry.entryNumber}  ${r.code}  Rp ${rp(amount)}`);
    }
    console.log(`\nSELESAI. ${entryNumbers.length} jurnal pelunasan dibuat.`);
  });
}

/**
 * batal-lunasi: membalik SATU jurnal pelunasan piutang saldo awal (salah
 * akun kas/nominal/pelanggan). Pola VOID biasa: jurnal pembalik bertanggal
 * HARI INI (§2.2). Sesudahnya lunasi-piutang bisa dijalankan ulang.
 */
async function voidOpeningReceivablePayment(
  dataSource: DataSource,
  journalPoster: JournalPosterService,
  args: ReturnType<typeof parseArgs>,
): Promise<void> {
  const usage =
    'Pemakaian: batal-lunasi <entry_number> --user <username_master> --reason "<alasan, min. 10 karakter>" [--execute]';
  const { target, user, execute } = args;
  if (!target || !user) throw new Error(usage);
  const reason = assertReason(args.reason, usage);

  await dataSource.transaction(async (manager) => {
    const userId = await resolveMasterUser(user, manager);
    const entries: {
      id: string;
      entry_number: string;
      entry_date: string;
      source_type: string;
      reversed_by: string | null;
    }[] = await manager.query(
      `SELECT je.id, je.entry_number, je.entry_date::text AS entry_date, je.source_type,
              (SELECT r.entry_number FROM journal_entries r
                WHERE r.reversed_entry_id = je.id) AS reversed_by
         FROM journal_entries je
        WHERE je.entry_number = $1
        FOR UPDATE`,
      [target],
    );
    const entry = entries[0];
    if (!entry || entry.source_type !== OPENING_AR_PAYMENT_SOURCE) {
      throw new Error(`"${target}" bukan jurnal pelunasan piutang saldo awal.`);
    }
    if (entry.reversed_by) {
      throw new Error(
        `${entry.entry_number} sudah dibatalkan oleh ${entry.reversed_by}.`,
      );
    }
    const lines = await loadLines(entry.id, manager);
    console.log(
      `AKAN DIBATALKAN: ${entry.entry_number} (tanggal ${entry.entry_date})`,
    );
    console.log('  pembalik bertanggal HARI INI, D/K ditukar:');
    for (const l of lines) {
      console.log(
        `    ${l.account_code} ${l.account_name.padEnd(32)} D ${rp(l.debit_amount).padStart(18)}  K ${rp(l.credit_amount).padStart(18)}  ${l.description ?? ''}`,
      );
    }
    if (!execute) {
      console.log(
        '\nDRY-RUN — tidak ada yang diubah. Tambahkan --execute untuk menjalankan.',
      );
      throw new DryRunRollback();
    }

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
    const reversal = await journalPoster.post(
      {
        entryDate: new Date(),
        description: reason,
        sourceType: 'VOID_REVERSAL',
        sourceId: entry.id,
        createdBy: userId,
        isReversal: true,
        reversedEntryId: entry.id,
        voidReasonCode: OPENING_AR_PAYMENT_VOID_REASON,
        voidReasonNote: reason,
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
    await manager.query(
      `INSERT INTO audit_logs (user_id, action, entity, entity_id, before_data, after_data)
       VALUES ($1, 'VOID_OPENING_RECEIVABLE_PAYMENT', 'journal_entries', $2, $3, $4)`,
      [
        userId,
        entry.id,
        JSON.stringify({ journalEntryNumber: entry.entry_number }),
        JSON.stringify({ reversalEntryNumber: reversal.entryNumber, reason }),
      ],
    );
    console.log(
      `\nSELESAI. ${entry.entry_number} dibalik oleh ${reversal.entryNumber}.`,
    );
  });
}

/**
 * batal-titipan: membatalkan SATU mutasi titipan saldo awal (sheet "Titipan"
 * impor Saldo Awal, 12 Des 2026, feedback testing #11) yang salah input.
 * Mutasi titipan tidak punya stok/lot/jurnal (CLAUDE.md §3 "Gudang"), jadi
 * pembatalannya cukup posting_status -> VOIDED + alasan (tidak ada yang
 * perlu dibalik) — dokumen tetap ada, nomor GD tidak hilang (§2.4). Hanya
 * untuk mutasi is_opening_balance; mutasi titipan biasa tidak disentuh.
 * Sesudahnya titipan yang benar bisa diimpor ulang lewat sheet "Titipan".
 */
async function voidOpeningTitipan(
  dataSource: DataSource,
  args: ReturnType<typeof parseArgs>,
): Promise<void> {
  const usage =
    'Pemakaian: batal-titipan <nomor_mutasi_GD> --user <username_master> --reason "<alasan, min. 10 karakter>" [--execute]';
  const { target, user, execute } = args;
  if (!target || !user) throw new Error(usage);
  const reason = assertReason(args.reason, usage);

  await dataSource.transaction(async (manager) => {
    const userId = await resolveMasterUser(user, manager);
    const rows: {
      id: string;
      mutation_number: string;
      mutation_date: string;
      is_opening_balance: boolean;
      posting_status: string;
      customer_name: string | null;
    }[] = await manager.query(
      `SELECT wm.id, wm.mutation_number, wm.mutation_date::text AS mutation_date,
              wm.is_opening_balance, wm.posting_status::text AS posting_status,
              c.name AS customer_name
         FROM warehouse_mutations wm
         JOIN warehouses w ON w.id = wm.to_warehouse_id
         LEFT JOIN customers c ON c.id = w.customer_id
        WHERE wm.mutation_number = $1
        FOR UPDATE OF wm`,
      [target],
    );
    const mutation = rows[0];
    if (!mutation || !mutation.is_opening_balance) {
      throw new Error(`"${target}" bukan mutasi titipan saldo awal.`);
    }
    if (mutation.posting_status === 'VOIDED') {
      throw new Error(`${mutation.mutation_number} sudah dibatalkan.`);
    }
    const lines: { product_name: string; qty_base_unit: string }[] =
      await manager.query(
        `SELECT p.display_name AS product_name, wml.qty_base_unit
           FROM warehouse_mutation_lines wml
           JOIN products p ON p.id = wml.product_id
          WHERE wml.mutation_id = $1
          ORDER BY wml.line_order`,
        [mutation.id],
      );
    console.log(
      `AKAN DIBATALKAN: ${mutation.mutation_number} (tanggal ${mutation.mutation_date}, titipan ${mutation.customer_name ?? '-'})`,
    );
    for (const l of lines) {
      console.log(
        `    ${l.product_name.padEnd(48)} ${Number(l.qty_base_unit)} (satuan dasar)`,
      );
    }
    console.log('  tanpa stok/jurnal — hanya status jadi VOIDED.');
    if (!execute) {
      console.log(
        '\nDRY-RUN — tidak ada yang diubah. Tambahkan --execute untuk menjalankan.',
      );
      throw new DryRunRollback();
    }
    await manager.query(
      `UPDATE warehouse_mutations
          SET posting_status = 'VOIDED', void_reason_code = 'SALAH_INPUT_SALDO_AWAL',
              void_reason_note = $2, updated_at = now()
        WHERE id = $1`,
      [mutation.id, reason],
    );
    await manager.query(
      `INSERT INTO audit_logs (user_id, action, entity, entity_id, before_data, after_data)
       VALUES ($1, 'VOID_OPENING_TITIPAN', 'warehouse_mutations', $2, $3, $4)`,
      [
        userId,
        mutation.id,
        JSON.stringify({ postingStatus: 'POSTED' }),
        JSON.stringify({ postingStatus: 'VOIDED', reason }),
      ],
    );
    console.log(`\nSELESAI. ${mutation.mutation_number} dibatalkan (VOIDED).`);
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
    args.command !== 'koreksi' &&
    args.command !== 'tukar' &&
    args.command !== 'lunasi-piutang' &&
    args.command !== 'batal-lunasi' &&
    args.command !== 'batal-titipan'
  ) {
    console.log(
      'Pemakaian:\n  list\n  void <entry_number|SEMUA> --user <username_master> --reason "<alasan>" [--execute]\n  koreksi <kode_produk> --lot <qty>@<harga> [--lot ...] [--satuan <nama>] [--nilai-lama <rupiah>] --user <username_master> --reason "<alasan>" [--execute]\n  tukar <kode_produk_A> <kode_produk_B> --user <username_master> --reason "<alasan>" [--execute]\n  lunasi-piutang --kas <kode_akun_kas> --tanggal <YYYY-MM-DD> (--semua | --pelanggan <kode>[=<nominal>] ...) --user <username_master> --reason "<alasan>" [--execute]\n  batal-lunasi <entry_number> --user <username_master> --reason "<alasan>" [--execute]\n  batal-titipan <nomor_mutasi_GD> --user <username_master> --reason "<alasan>" [--execute]',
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
    } else if (args.command === 'lunasi-piutang') {
      await payOpeningReceivables(
        dataSource,
        app.get(JournalPosterService),
        app.get(ArAccountResolverService),
        args,
      );
    } else if (args.command === 'batal-titipan') {
      await voidOpeningTitipan(dataSource, args);
    } else if (args.command === 'batal-lunasi') {
      await voidOpeningReceivablePayment(
        dataSource,
        app.get(JournalPosterService),
        args,
      );
    } else if (args.command === 'tukar') {
      await swapProducts(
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
