import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { ExportColumn } from '../../core/export/export.types';

/**
 * Laporan Harian (13 Des 2026, keputusan user — belum dikonfirmasi ulang ke
 * klien, pola sama Payment §2.12). Bentuknya diturunkan dari sheet GT1-GT4
 * `docs/BUKU NOMOR SALES ORDER 2026.xlsx`:
 *
 *   PENJUALAN per salesman (+)
 *   RETUR PENJUALAN (−)
 *   PIUTANG — sisa faktur hari ini (−)
 *   PELUNASAN NON-TUNAI faktur hari ini (−)   ← template "PNASAN VIA TF"
 *   PELUNASAN TUNAI piutang lama (+)          ← template "PNASAN CASH"
 *   = TOTAL PENERIMAAN
 *   BIAYA (−) · HUTANG SUPPLIER (−) · MUTASI KAS LAIN (±)
 *   = UANG SETOR KE BAPAK
 *
 * Rumus "versi benar" (keputusan user 13 Des): pelunasan non-tunai atas
 * faktur LAMA hanya informasi, TIDAK dikurangkan (template Excel ikut
 * mengurangkannya — itu membuat setoran terlalu kecil). "Tunai" = Kas Toko +
 * Kas Kecil (kas di tangan); Kas Besar & semua bank = non-tunai.
 *
 * Buku besar tetap sumber kebenaran: baris PENYESUAIAN menyerap selisih
 * antara rincian dokumen dan pergerakan jurnal kas di tangan (VOID/revisi/
 * edit dokumen tanggal lain), sehingga UANG SETOR SELALU sama dengan
 * pergerakan bersih Kas Toko + Kas Kecil hari itu menurut jurnal.
 *
 * Baca-saja (CLAUDE.md §0) — tidak ada yang ditulis di sini. Penulisan
 * (Tutup Kas Harian) ada di DailyCashClosingsService, yang memakai
 * computeClosingBasis() di bawah supaya angka layar = angka PB.
 */

export type DailyReportRowType =
  'header' | 'item' | 'info' | 'subtotal' | 'total' | 'note';

export interface DailyReportRow extends Record<string, unknown> {
  section: string;
  label: string;
  detail: string | null;
  amount: number | null;
  total: number | null;
  rowType: DailyReportRowType;
}

export interface CashAccountRef {
  id: string;
  code: string;
  name: string;
}

export interface ClosingBasis {
  storeCash: CashAccountRef;
  pettyCash: CashAccountRef;
  mainCash: CashAccountRef;
  pettyCashTarget: number;
  storeOpening: number;
  pettyOpening: number;
  storeMovement: number;
  pettyMovement: number;
  storeBalance: number;
  pettyBalance: number;
  refillAmount: number;
  depositAmount: number;
  blockReason: string | null;
}

export interface DailyClosingInfo {
  id: string;
  createdAt: string;
  createdByName: string | null;
  refillAmount: number;
  depositAmount: number;
  refillTransferNumber: string | null;
  depositTransferNumber: string | null;
  note: string | null;
}

export interface DailyReportSummary {
  date: string;
  basis: ClosingBasis;
  closing: DailyClosingInfo | null;
  changedAfterClosing: boolean;
  voidedClosingCount: number;
}

export interface DailyReportResponse {
  rows: DailyReportRow[];
  columns: ExportColumn[];
  meta: { title: string; subtitle: string };
  summary: DailyReportSummary;
}

const COLUMNS: ExportColumn[] = [
  { key: 'section', label: 'Bagian', width: 24, format: 'text' },
  { key: 'label', label: 'Keterangan', width: 34, format: 'text' },
  { key: 'detail', label: 'Rincian', width: 30, format: 'text' },
  { key: 'amount', label: 'Jumlah', width: 18, format: 'currency' },
  { key: 'total', label: 'Total', width: 18, format: 'currency' },
];

// source_type jurnal yang SUDAH dirinci per dokumen di bagian atas laporan.
// Jurnal kas di tangan dengan source_type lain tampil di MUTASI KAS LAIN.
const COVERED_SOURCE_TYPES = [
  'PAYMENT',
  'SALES_RETURN',
  'OPERATIONAL_EXPENSE',
  'OPERATIONAL_EXPENSE_EDIT_REVERSAL',
  'OPENING_AR_PAYMENT',
  // Saldo awal kas bukan mutasi hari itu — masuk saldo pembuka (lihat
  // computeClosingBasis()).
  'OPENING_BALANCE',
];

type Runner = DataSource | EntityManager;

interface Item {
  label: string;
  detail: string | null;
  cents: number;
}

@Injectable()
export class DailyReportService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async getReport(date: string): Promise<DailyReportResponse> {
    const runner = this.dataSource;
    const accounts = await this.resolveAccounts(runner);
    const handIds = [accounts.storeCash.id, accounts.pettyCash.id];
    const excluded = await this.loadExcludedJournalIds(date, runner);

    // ---- 1. PENJUALAN per salesman --------------------------------------
    const sales = await this.items(
      runner,
      `SELECT sm.name AS label, NULL AS detail, SUM(si.total_amount) AS amount
         FROM sales_invoices si
         JOIN salesmen sm ON sm.id = si.salesman_id
        WHERE si.invoice_date = $1 AND si.posting_status = 'POSTED'
        GROUP BY sm.id, sm.name
        ORDER BY sm.name`,
      [date],
    );

    // ---- 2. RETUR PENJUALAN ---------------------------------------------
    // (a) potong tagihan atas faktur HARI INI (mengurangi yang mesti dibayar)
    // (b) retur tunai yang dibayar dari kas di tangan (uang keluar)
    const returns = [
      ...(await this.items(
        runner,
        `SELECT c.name AS label,
                sr.return_number || ' (potong faktur ' || si.invoice_number || ')' AS detail,
                sr.total_amount AS amount
           FROM sales_returns sr
           JOIN sales_invoices si ON si.id = COALESCE(sr.applied_invoice_id, sr.sales_invoice_id)
           JOIN customers c ON c.id = sr.customer_id
          WHERE sr.posting_status = 'POSTED'
            AND sr.settlement_type = 'REDUCE_INVOICE'
            AND sr.return_date <= $1
            AND si.invoice_date = $1 AND si.posting_status = 'POSTED'
          ORDER BY sr.return_number`,
        [date],
      )),
      ...(await this.items(
        runner,
        `SELECT c.name AS label, sr.return_number || ' (tunai)' AS detail,
                sr.total_amount AS amount
           FROM sales_returns sr
           JOIN customers c ON c.id = sr.customer_id
          WHERE sr.posting_status = 'POSTED'
            AND sr.settlement_type = 'CASH'
            AND sr.return_date = $1
            AND sr.cash_account_id = ANY($2::uuid[])
          ORDER BY sr.return_number`,
        [date, handIds],
      )),
    ];

    // ---- 3. PIUTANG: sisa faktur hari ini per akhir hari ----------------
    const receivables = await this.items(
      runner,
      `WITH inv AS (
         SELECT si.id, si.invoice_number, si.total_amount, c.name AS customer
           FROM sales_invoices si
           JOIN customers c ON c.id = si.customer_id
          WHERE si.invoice_date = $1 AND si.posting_status = 'POSTED'
       ),
       paid AS (
         SELECT p.invoice_id, SUM(p.allocated_amount) AS amt
           FROM payments p
           JOIN payment_batches pb ON pb.id = p.payment_batch_id
          WHERE p.invoice_type = 'SALES' AND pb.posting_status = 'POSTED'
            AND pb.payment_date <= $1
          GROUP BY p.invoice_id
       ),
       ret AS (
         SELECT COALESCE(applied_invoice_id, sales_invoice_id) AS invoice_id,
                SUM(total_amount) AS amt
           FROM sales_returns
          WHERE posting_status = 'POSTED' AND settlement_type = 'REDUCE_INVOICE'
            AND return_date <= $1
          GROUP BY 1
       ),
       comp AS (
         SELECT cl.invoice_id, SUM(cl.amount) AS amt
           FROM compensation_lines cl
           JOIN compensations co ON co.id = cl.compensation_id
          WHERE cl.invoice_type = 'SALES' AND co.posting_status = 'POSTED'
            AND co.compensation_date <= $1
          GROUP BY cl.invoice_id
       )
       SELECT inv.customer AS label, inv.invoice_number AS detail,
              inv.total_amount - COALESCE(paid.amt, 0) - COALESCE(ret.amt, 0)
                - COALESCE(comp.amt, 0) AS amount
         FROM inv
         LEFT JOIN paid ON paid.invoice_id = inv.id
         LEFT JOIN ret ON ret.invoice_id = inv.id
         LEFT JOIN comp ON comp.invoice_id = inv.id
        WHERE inv.total_amount - COALESCE(paid.amt, 0) - COALESCE(ret.amt, 0)
                - COALESCE(comp.amt, 0) <> 0
        ORDER BY inv.invoice_number`,
      [date],
    );

    // ---- 4. PELUNASAN NON-TUNAI faktur hari ini -------------------------
    // + selisih pembayaran (faktur dinyatakan lunas) + kompensasi hari ini,
    // supaya Penjualan − Retur − Piutang − bagian ini = tunai faktur hari ini.
    const todayNonCash = [
      ...(await this.items(
        runner,
        `SELECT c.name AS label, si.invoice_number || ' — ' || coa.name AS detail,
                SUM(pm.amount) AS amount
           FROM payment_methods pm
           JOIN payments p ON p.id = pm.payment_id
           JOIN payment_batches pb ON pb.id = p.payment_batch_id
           JOIN sales_invoices si ON si.id = p.invoice_id
           JOIN customers c ON c.id = si.customer_id
           JOIN chart_of_accounts coa ON coa.id = pm.cash_account_id
          WHERE p.invoice_type = 'SALES' AND pb.posting_status = 'POSTED'
            AND pb.payment_date <= $1
            AND si.invoice_date = $1 AND si.posting_status = 'POSTED'
            AND NOT (pm.cash_account_id = ANY($2::uuid[]))
          GROUP BY c.name, si.invoice_number, coa.name
          ORDER BY si.invoice_number`,
        [date, handIds],
      )),
      ...(await this.items(
        runner,
        `SELECT c.name AS label, si.invoice_number || ' — selisih pembayaran' AS detail,
                SUM(p.discrepancy_amount) AS amount
           FROM payments p
           JOIN payment_batches pb ON pb.id = p.payment_batch_id
           JOIN sales_invoices si ON si.id = p.invoice_id
           JOIN customers c ON c.id = si.customer_id
          WHERE p.invoice_type = 'SALES' AND pb.posting_status = 'POSTED'
            AND pb.payment_date <= $1
            AND si.invoice_date = $1 AND si.posting_status = 'POSTED'
            AND p.discrepancy_amount <> 0
          GROUP BY c.name, si.invoice_number
          ORDER BY si.invoice_number`,
        [date],
      )),
      ...(await this.items(
        runner,
        `SELECT c.name AS label,
                si.invoice_number || ' — barter barang ' || co.compensation_number AS detail,
                SUM(cl.amount) AS amount
           FROM compensation_lines cl
           JOIN compensations co ON co.id = cl.compensation_id
           JOIN sales_invoices si ON si.id = cl.invoice_id
           JOIN customers c ON c.id = si.customer_id
          WHERE cl.invoice_type = 'SALES' AND co.posting_status = 'POSTED'
            AND co.compensation_date <= $1
            AND si.invoice_date = $1 AND si.posting_status = 'POSTED'
          GROUP BY c.name, si.invoice_number, co.compensation_number
          ORDER BY si.invoice_number`,
        [date],
      )),
    ];

    // ---- 5. PELUNASAN TUNAI piutang lama --------------------------------
    const oldCash = [
      ...(await this.items(
        runner,
        `SELECT c.name AS label, si.invoice_number || ' — ' || coa.name AS detail,
                SUM(pm.amount) AS amount
           FROM payment_methods pm
           JOIN payments p ON p.id = pm.payment_id
           JOIN payment_batches pb ON pb.id = p.payment_batch_id
           JOIN sales_invoices si ON si.id = p.invoice_id
           JOIN customers c ON c.id = si.customer_id
           JOIN chart_of_accounts coa ON coa.id = pm.cash_account_id
          WHERE p.invoice_type = 'SALES' AND pb.posting_status = 'POSTED'
            AND pb.payment_date = $1
            AND si.invoice_date < $1
            AND pm.cash_account_id = ANY($2::uuid[])
          GROUP BY c.name, si.invoice_number, coa.name
          ORDER BY si.invoice_number`,
        [date, handIds],
      )),
      // Pelunasan piutang saldo awal (script lunasi-piutang, tanpa faktur).
      ...(await this.items(
        runner,
        `SELECT COALESCE(c.name, '-') AS label, 'Piutang saldo awal' AS detail,
                SUM(jel.debit_amount - jel.credit_amount) AS amount
           FROM journal_entries je
           JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
           LEFT JOIN journal_entry_lines arl ON arl.journal_entry_id = je.id
                 AND arl.customer_id IS NOT NULL
           LEFT JOIN customers c ON c.id = arl.customer_id
          WHERE je.source_type = 'OPENING_AR_PAYMENT'
            AND je.entry_date = $1
            AND jel.account_id = ANY($2::uuid[])
            AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversed_entry_id = je.id)
          GROUP BY c.name
          ORDER BY c.name`,
        [date, handIds],
      )),
    ];

    // Informasi saja (keputusan user: TIDAK dikurangkan dari setoran).
    const oldNonCash = await this.items(
      runner,
      `SELECT c.name AS label, si.invoice_number || ' — ' || coa.name AS detail,
              SUM(pm.amount) AS amount
         FROM payment_methods pm
         JOIN payments p ON p.id = pm.payment_id
         JOIN payment_batches pb ON pb.id = p.payment_batch_id
         JOIN sales_invoices si ON si.id = p.invoice_id
         JOIN customers c ON c.id = si.customer_id
         JOIN chart_of_accounts coa ON coa.id = pm.cash_account_id
        WHERE p.invoice_type = 'SALES' AND pb.posting_status = 'POSTED'
          AND pb.payment_date = $1
          AND si.invoice_date < $1
          AND NOT (pm.cash_account_id = ANY($2::uuid[]))
        GROUP BY c.name, si.invoice_number, coa.name
        ORDER BY si.invoice_number`,
      [date, handIds],
    );

    // ---- 6. BIAYA dari kas di tangan -------------------------------------
    const expenses = await this.items(
      runner,
      `SELECT coa.name AS label,
              NULLIF(concat_ws(' · ', v.name, w.name, oel.description), '') AS detail,
              oel.amount AS amount
         FROM operational_expense_lines oel
         JOIN operational_expense_documents oed ON oed.id = oel.document_id
         JOIN chart_of_accounts coa ON coa.id = oel.expense_account_id
         LEFT JOIN vehicles v ON v.id = oel.vehicle_id
         LEFT JOIN workers w ON w.id = oel.worker_id
        WHERE oed.expense_date = $1
          AND oel.posting_status = 'POSTED'
          AND oed.cash_account_id = ANY($2::uuid[])
        ORDER BY oed.document_number, oel.line_order`,
      [date, handIds],
    );

    // ---- 7. HUTANG SUPPLIER dibayar dari kas di tangan --------------------
    const supplierPayments = await this.items(
      runner,
      `SELECT s.name AS label, pi.invoice_number || ' — ' || coa.name AS detail,
              SUM(pm.amount) AS amount
         FROM payment_methods pm
         JOIN payments p ON p.id = pm.payment_id
         JOIN payment_batches pb ON pb.id = p.payment_batch_id
         JOIN purchase_invoices pi ON pi.id = p.invoice_id
         JOIN suppliers s ON s.id = pi.supplier_id
         JOIN chart_of_accounts coa ON coa.id = pm.cash_account_id
        WHERE p.invoice_type = 'PURCHASE' AND pb.posting_status = 'POSTED'
          AND pb.payment_date = $1
          AND pm.cash_account_id = ANY($2::uuid[])
        GROUP BY s.name, pi.invoice_number, coa.name
        ORDER BY pi.invoice_number`,
      [date, handIds],
    );

    // ---- 8. MUTASI KAS LAIN (jurnal kas di tangan di luar rincian) -------
    // Pindah Buku antara Kas Toko <-> Kas Kecil bernilai bersih 0 di sini
    // (dua akun dijumlah), jadi otomatis tidak tampil.
    const otherMovements = await this.items(
      runner,
      `SELECT je.description AS label, je.entry_number AS detail,
              SUM(jel.debit_amount - jel.credit_amount) AS amount
         FROM journal_entries je
         JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
        WHERE je.entry_date = $1
          AND jel.account_id = ANY($2::uuid[])
          AND je.is_reversal = false
          AND NOT (je.source_type = ANY($3::text[]))
          AND NOT (je.id = ANY($4::uuid[]))
        GROUP BY je.id, je.description, je.entry_number
       HAVING SUM(jel.debit_amount - jel.credit_amount) <> 0
        ORDER BY je.entry_number`,
      [date, handIds, COVERED_SOURCE_TYPES, excluded.forDate],
    );

    const basis = await this.computeClosingBasis(date, runner, {
      accounts,
      excluded,
    });

    const sum = (list: Item[]) => list.reduce((s, i) => s + i.cents, 0);
    const salesC = sum(sales);
    const returnsC = sum(returns);
    const receivablesC = sum(receivables);
    const todayNonCashC = sum(todayNonCash);
    const oldCashC = sum(oldCash);
    const receiptsC =
      salesC - returnsC - receivablesC - todayNonCashC + oldCashC;
    const expensesC = sum(expenses);
    const supplierC = sum(supplierPayments);
    const otherC = sum(otherMovements);
    const movementC = toCents(basis.storeMovement + basis.pettyMovement);
    const adjustmentC =
      movementC - (receiptsC - expensesC - supplierC + otherC);
    const carryC = toCents(
      basis.storeOpening + basis.pettyOpening - basis.pettyCashTarget,
    );
    const pettyExcessC = Math.max(
      0,
      toCents(basis.pettyBalance - basis.pettyCashTarget),
    );

    const rows: DailyReportRow[] = [];
    const section = (
      title: string,
      list: Item[],
      totalLabel: string,
      emptyText = 'Tidak ada',
    ) => {
      rows.push(row(title, '', null, null, null, 'header'));
      if (list.length === 0) {
        rows.push(row('', emptyText, null, null, null, 'note'));
      }
      for (const i of list) {
        rows.push(row('', i.label, i.detail, fromCents(i.cents), null, 'item'));
      }
      rows.push(
        row('', totalLabel, null, null, fromCents(sum(list)), 'subtotal'),
      );
    };

    section('PENJUALAN (+)', sales, 'Jumlah Penjualan');
    section('RETUR PENJUALAN (−)', returns, 'Jumlah Retur');
    section(
      'PIUTANG — sisa faktur hari ini (−)',
      receivables,
      'Jumlah Piutang',
    );
    section(
      'PELUNASAN NON-TUNAI faktur hari ini (−)',
      todayNonCash,
      'Jumlah Non-Tunai',
    );
    section(
      'PELUNASAN TUNAI piutang lama (+)',
      oldCash,
      'Jumlah Pelunasan Tunai',
    );
    if (oldNonCash.length > 0) {
      rows.push(
        row(
          'INFO: pelunasan non-tunai piutang lama',
          '',
          null,
          null,
          null,
          'header',
        ),
      );
      for (const i of oldNonCash) {
        rows.push(row('', i.label, i.detail, fromCents(i.cents), null, 'info'));
      }
      rows.push(
        row(
          '',
          'Tidak dihitung ke setoran (uang tidak lewat kas toko)',
          null,
          null,
          fromCents(sum(oldNonCash)),
          'info',
        ),
      );
    }
    rows.push(
      row('TOTAL PENERIMAAN', '', null, null, fromCents(receiptsC), 'total'),
    );

    section('BIAYA (−)', expenses, 'Jumlah Biaya');
    section('HUTANG SUPPLIER (−)', supplierPayments, 'Jumlah Hutang Supplier');
    section(
      'MUTASI KAS LAIN (±)',
      otherMovements,
      'Jumlah Mutasi Lain',
      'Tidak ada (Pelunasan Kasbon, Retur Pembelian tunai, Pindah Buku manual, dll.)',
    );
    if (adjustmentC !== 0) {
      rows.push(
        row(
          'PENYESUAIAN (±)',
          'VOID / revisi / edit dokumen bertanggal lain yang menyentuh kas hari ini',
          null,
          null,
          fromCents(adjustmentC),
          'subtotal',
        ),
      );
    }
    rows.push(
      row(
        'UANG SETOR KE BAPAK',
        'Pergerakan bersih Kas Toko + Kas Kecil hari ini',
        null,
        null,
        fromCents(movementC),
        'total',
      ),
    );

    // ---- Tutup kas: dari pergerakan hari ini ke angka PB ----------------
    rows.push(row('TUTUP KAS HARIAN', '', null, null, null, 'header'));
    if (carryC !== 0) {
      rows.push(
        row(
          '',
          'Sisa kas di tangan dari hari sebelumnya (di atas target Kas Kecil)',
          `${basis.storeCash.name} ${rupiahText(basis.storeOpening)} · ${basis.pettyCash.name} ${rupiahText(basis.pettyOpening)}`,
          fromCents(carryC),
          null,
          'item',
        ),
      );
    }
    if (pettyExcessC > 0) {
      rows.push(
        row(
          '',
          `${basis.pettyCash.name} di atas target (tetap di ${basis.pettyCash.name})`,
          null,
          -fromCents(pettyExcessC),
          null,
          'item',
        ),
      );
    }
    rows.push(
      row(
        '',
        `Isi ulang ${basis.pettyCash.name} (${basis.storeCash.name} → ${basis.pettyCash.name})`,
        `target ${rupiahText(basis.pettyCashTarget)}, saldo ${rupiahText(basis.pettyBalance)}`,
        basis.refillAmount,
        null,
        'item',
      ),
    );
    rows.push(
      row(
        '',
        `Setoran (${basis.storeCash.name} → ${basis.mainCash.name})`,
        null,
        null,
        basis.depositAmount,
        'total',
      ),
    );

    // ---- Ringkasan pembelian (kaki template) -----------------------------
    const purchase = await this.purchaseFooter(date, runner);
    rows.push(row('RINGKASAN PEMBELIAN', '', null, null, null, 'header'));
    rows.push(row('', 'Pembelian', null, purchase.purchases, null, 'item'));
    rows.push(row('', 'Retur Pembelian', null, purchase.returns, null, 'item'));
    for (const p of purchase.paymentsByAccount) {
      rows.push(
        row(
          '',
          `Bayar hutang — ${p.label}`,
          null,
          fromCents(p.cents),
          null,
          'item',
        ),
      );
    }
    rows.push(
      row(
        '',
        'A/P (sisa pembelian hari ini)',
        null,
        purchase.payable,
        null,
        'item',
      ),
    );

    const closingState = await this.loadClosingState(date, runner);
    const changedAfterClosing =
      closingState.closing !== null &&
      (toCents(closingState.closing.refillAmount) !==
        toCents(basis.refillAmount) ||
        toCents(closingState.closing.depositAmount) !==
          toCents(basis.depositAmount));

    return {
      rows,
      columns: COLUMNS,
      meta: { title: 'Laporan Harian', subtitle: `Tanggal ${date}` },
      summary: {
        date,
        basis,
        closing: closingState.closing,
        changedAfterClosing,
        voidedClosingCount: closingState.voidedCount,
      },
    };
  }

  /**
   * Dasar hitung Tutup Kas Harian. Saldo kas di tangan per AKHIR tanggal
   * `date`, TANPA PB milik penutupan tanggal itu sendiri (supaya angka yang
   * tampil setelah ditutup tetap bisa dibandingkan dengan yang disetor), dan
   * tanpa PB (beserta pembaliknya) dari penutupan yang sudah di-VOID —
   * pasangan asli+pembalik itu bernilai nol, mengabaikannya membuat angka
   * hari pembalikan tidak berisik.
   *
   *   isi ulang = max(0, target − saldo Kas Kecil)
   *   setoran   = saldo Kas Toko − isi ulang
   */
  async computeClosingBasis(
    date: string,
    runner: Runner = this.dataSource,
    preload?: {
      accounts: Awaited<ReturnType<DailyReportService['resolveAccounts']>>;
      excluded: { forDate: string[]; everywhere: string[] };
    },
  ): Promise<ClosingBasis> {
    const accounts = preload?.accounts ?? (await this.resolveAccounts(runner));
    const excluded =
      preload?.excluded ?? (await this.loadExcludedJournalIds(date, runner));
    const ids = [accounts.storeCash.id, accounts.pettyCash.id];

    const rows: {
      account_id: string;
      opening: string | null;
      movement: string | null;
    }[] = await runner.query(
      `SELECT jel.account_id,
              SUM(CASE WHEN (je.entry_date < $2
                               OR je.source_type = 'OPENING_BALANCE')
                         AND NOT (je.id = ANY($3::uuid[]))
                       THEN jel.debit_amount - jel.credit_amount ELSE 0 END) AS opening,
              SUM(CASE WHEN je.entry_date = $2
                         AND je.source_type <> 'OPENING_BALANCE'
                         AND NOT (je.id = ANY($4::uuid[]))
                       THEN jel.debit_amount - jel.credit_amount ELSE 0 END) AS movement
         FROM journal_entry_lines jel
         JOIN journal_entries je ON je.id = jel.journal_entry_id
        WHERE jel.account_id = ANY($1::uuid[]) AND je.entry_date <= $2
        GROUP BY jel.account_id`,
      [ids, date, excluded.everywhere, excluded.forDate],
    );
    const get = (id: string) => {
      const r = rows.find((x) => x.account_id === id);
      return {
        opening: toCents(Number(r?.opening ?? 0)),
        movement: toCents(Number(r?.movement ?? 0)),
      };
    };
    const store = get(accounts.storeCash.id);
    const petty = get(accounts.pettyCash.id);
    const storeBalanceC = store.opening + store.movement;
    const pettyBalanceC = petty.opening + petty.movement;
    const targetC = toCents(accounts.pettyCashTarget);
    const refillC = Math.max(0, targetC - pettyBalanceC);
    const depositC = storeBalanceC - refillC;

    let blockReason: string | null = null;
    if (depositC < 0) {
      blockReason = `Saldo ${accounts.storeCash.name} (${rupiahText(fromCents(storeBalanceC))}) tidak cukup untuk isi ulang ${accounts.pettyCash.name} sebesar ${rupiahText(fromCents(refillC))}. Periksa transaksi hari ini sebelum tutup kas.`;
    } else if (refillC === 0 && depositC === 0) {
      blockReason = `Tidak ada yang perlu dipindahkan: ${accounts.storeCash.name} kosong dan ${accounts.pettyCash.name} sudah mencapai target.`;
    }

    return {
      storeCash: accounts.storeCash,
      pettyCash: accounts.pettyCash,
      mainCash: accounts.mainCash,
      pettyCashTarget: accounts.pettyCashTarget,
      storeOpening: fromCents(store.opening),
      pettyOpening: fromCents(petty.opening),
      storeMovement: fromCents(store.movement),
      pettyMovement: fromCents(petty.movement),
      storeBalance: fromCents(storeBalanceC),
      pettyBalance: fromCents(pettyBalanceC),
      refillAmount: fromCents(refillC),
      depositAmount: fromCents(depositC),
      blockReason,
    };
  }

  /**
   * Akun kas dari settings (kode akun, bukan UUID) — tidak di-hardcode.
   * Wajib akun kas aktif; kalau salah setel, laporan menolak dengan pesan
   * yang menunjuk ke layar Pengaturan, bukan diam-diam memakai akun lain.
   */
  async resolveAccounts(runner: Runner = this.dataSource): Promise<{
    storeCash: CashAccountRef;
    pettyCash: CashAccountRef;
    mainCash: CashAccountRef;
    pettyCashTarget: number;
  }> {
    const settings: { key: string; value: string }[] = await runner.query(
      `SELECT key, value FROM settings WHERE key = ANY($1::text[])`,
      [
        [
          'store_cash_account_code',
          'petty_cash_account_code',
          'main_cash_account_code',
          'petty_cash_target_balance',
        ],
      ],
    );
    const setting = (key: string) =>
      settings.find((s) => s.key === key)?.value ?? '';
    const pick = async (key: string, label: string) => {
      const code = setting(key).trim();
      const found: CashAccountRef[] = await runner.query(
        `SELECT id, code, name FROM chart_of_accounts
          WHERE code = $1 AND is_cash_account = true AND is_active = true`,
        [code],
      );
      if (found.length === 0) {
        throw new BadRequestException(
          `Akun ${label} (kode "${code}") tidak ditemukan atau bukan akun kas aktif. MASTER perlu memperbaikinya di Pengaturan.`,
        );
      }
      return found[0];
    };
    const storeCash = await pick('store_cash_account_code', 'Kas Toko');
    const pettyCash = await pick('petty_cash_account_code', 'Kas Kecil');
    const mainCash = await pick('main_cash_account_code', 'Kas Besar');
    if (new Set([storeCash.id, pettyCash.id, mainCash.id]).size !== 3) {
      throw new BadRequestException(
        'Akun Kas Toko, Kas Kecil, dan Kas Besar di Pengaturan wajib tiga akun yang berbeda.',
      );
    }
    const target = Number(setting('petty_cash_target_balance') || 0);
    return {
      storeCash,
      pettyCash,
      mainCash,
      pettyCashTarget: Number.isFinite(target) && target > 0 ? target : 0,
    };
  }

  /**
   * forDate    = jurnal PB penutupan AKTIF tanggal ini + semua `everywhere`
   * everywhere = jurnal PB (asli + pembalik) dari penutupan yang di-VOID
   */
  private async loadExcludedJournalIds(
    date: string,
    runner: Runner,
  ): Promise<{ forDate: string[]; everywhere: string[] }> {
    const rows: { id: string; scope: string }[] = await runner.query(
      `WITH pbs AS (
         SELECT unnest(ARRAY[refill_transfer_id, deposit_transfer_id]) AS pb_id,
                CASE WHEN posting_status = 'VOIDED' THEN 'everywhere'
                     WHEN closing_date = $1 THEN 'forDate'
                     ELSE NULL END AS scope
           FROM daily_cash_closings
       ),
       originals AS (
         SELECT je.id, pbs.scope
           FROM journal_entries je
           JOIN pbs ON pbs.pb_id = je.source_id
          WHERE je.source_type = 'CASH_TRANSFER' AND pbs.scope IS NOT NULL
       )
       SELECT id, scope FROM originals
       UNION ALL
       SELECT r.id, o.scope FROM journal_entries r
         JOIN originals o ON o.id = r.reversed_entry_id
        WHERE o.scope = 'everywhere'`,
      [date],
    );
    const everywhere = rows
      .filter((r) => r.scope === 'everywhere')
      .map((r) => r.id);
    const forDate = [
      ...everywhere,
      ...rows.filter((r) => r.scope === 'forDate').map((r) => r.id),
    ];
    return { forDate, everywhere };
  }

  private async loadClosingState(
    date: string,
    runner: Runner,
  ): Promise<{ closing: DailyClosingInfo | null; voidedCount: number }> {
    const rows: {
      id: string;
      posting_status: string;
      created_at: Date;
      full_name: string | null;
      refill_amount: string;
      deposit_amount: string;
      refill_number: string | null;
      deposit_number: string | null;
      note: string | null;
    }[] = await runner.query(
      `SELECT dcc.id, dcc.posting_status, dcc.created_at, u.full_name,
              dcc.refill_amount, dcc.deposit_amount, dcc.note,
              rt.document_number AS refill_number,
              dt.document_number AS deposit_number
         FROM daily_cash_closings dcc
         LEFT JOIN users u ON u.id = dcc.created_by
         LEFT JOIN cash_transfers rt ON rt.id = dcc.refill_transfer_id
         LEFT JOIN cash_transfers dt ON dt.id = dcc.deposit_transfer_id
        WHERE dcc.closing_date = $1
        ORDER BY dcc.created_at DESC`,
      [date],
    );
    const active = rows.find((r) => r.posting_status === 'POSTED');
    return {
      voidedCount: rows.filter((r) => r.posting_status === 'VOIDED').length,
      closing: active
        ? {
            id: active.id,
            createdAt: new Date(active.created_at).toISOString(),
            createdByName: active.full_name,
            refillAmount: Number(active.refill_amount),
            depositAmount: Number(active.deposit_amount),
            refillTransferNumber: active.refill_number,
            depositTransferNumber: active.deposit_number,
            note: active.note,
          }
        : null,
    };
  }

  private async purchaseFooter(
    date: string,
    runner: Runner,
  ): Promise<{
    purchases: number;
    returns: number;
    payable: number;
    paymentsByAccount: Item[];
  }> {
    const [totals]: {
      purchases: string | null;
      returns: string | null;
      payable: string | null;
    }[] = await runner.query(
      `WITH inv AS (
         SELECT id, total_amount FROM purchase_invoices
          WHERE receipt_date = $1 AND posting_status = 'POSTED'
       ),
       paid AS (
         SELECT p.invoice_id, SUM(p.allocated_amount) AS amt
           FROM payments p
           JOIN payment_batches pb ON pb.id = p.payment_batch_id
          WHERE p.invoice_type = 'PURCHASE' AND pb.posting_status = 'POSTED'
            AND pb.payment_date <= $1
          GROUP BY p.invoice_id
       ),
       comp AS (
         SELECT cl.invoice_id, SUM(cl.amount) AS amt
           FROM compensation_lines cl
           JOIN compensations co ON co.id = cl.compensation_id
          WHERE cl.invoice_type = 'PURCHASE' AND co.posting_status = 'POSTED'
            AND co.compensation_date <= $1
          GROUP BY cl.invoice_id
       ),
       ret AS (
         SELECT applied_invoice_id AS invoice_id,
                SUM(subtotal_agreed_amount) AS amt
           FROM purchase_returns
          WHERE posting_status = 'POSTED' AND settlement_type = 'REDUCE_INVOICE'
            AND return_date <= $1
          GROUP BY 1
       )
       SELECT (SELECT COALESCE(SUM(total_amount), 0) FROM inv) AS purchases,
              (SELECT COALESCE(SUM(subtotal_agreed_amount), 0) FROM purchase_returns
                WHERE return_date = $1 AND posting_status = 'POSTED') AS returns,
              (SELECT COALESCE(SUM(inv.total_amount - COALESCE(paid.amt, 0) - COALESCE(comp.amt, 0)
                                    - COALESCE(ret.amt, 0)), 0)
                 FROM inv LEFT JOIN paid ON paid.invoice_id = inv.id
                 LEFT JOIN comp ON comp.invoice_id = inv.id
                 LEFT JOIN ret ON ret.invoice_id = inv.id) AS payable`,
      [date],
    );
    const paymentsByAccount = await this.items(
      runner,
      `SELECT coa.name AS label, NULL AS detail, SUM(pm.amount) AS amount
         FROM payment_methods pm
         JOIN payments p ON p.id = pm.payment_id
         JOIN payment_batches pb ON pb.id = p.payment_batch_id
         JOIN chart_of_accounts coa ON coa.id = pm.cash_account_id
        WHERE p.invoice_type = 'PURCHASE' AND pb.posting_status = 'POSTED'
          AND pb.payment_date = $1
        GROUP BY coa.code, coa.name
        ORDER BY coa.code`,
      [date],
    );
    return {
      purchases: Number(totals?.purchases ?? 0),
      returns: Number(totals?.returns ?? 0),
      payable: Number(totals?.payable ?? 0),
      paymentsByAccount,
    };
  }

  private async items(
    runner: Runner,
    sql: string,
    params: unknown[],
  ): Promise<Item[]> {
    const rows: {
      label: string | null;
      detail: string | null;
      amount: string | null;
    }[] = await runner.query(sql, params);
    return rows.map((r) => ({
      label: r.label ?? '-',
      detail: r.detail,
      cents: toCents(Number(r.amount ?? 0)),
    }));
  }
}

function row(
  section: string,
  label: string,
  detail: string | null,
  amount: number | null,
  total: number | null,
  rowType: DailyReportRowType,
): DailyReportRow {
  return { section, label, detail, amount, total, rowType };
}

function toCents(value: number): number {
  return Math.round(value * 100);
}

function fromCents(cents: number): number {
  return cents / 100;
}

function rupiahText(value: number): string {
  return `Rp ${new Intl.NumberFormat('id-ID').format(value)}`;
}
