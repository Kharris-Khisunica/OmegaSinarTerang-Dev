import { BadRequestException, ConflictException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AccountResolverService } from '../../core/account-resolver/account-resolver.service';
import { DocumentCounterService } from '../../core/document-counter/document-counter.service';
import { JournalPosterService } from '../../core/journal-poster/journal-poster.service';
import { PeriodLockValidatorService } from '../../core/period-lock/period-lock-validator.service';
import { StepUpService } from '../../core/step-up/step-up.service';
import { StockRecorderService } from '../../core/stock-recorder/stock-recorder.service';
import { VoidEngineService } from '../../core/void/void.service';
import { Role } from '../../common/enums/role.enum';
import { AuthorizationRequestsService } from '../authorization-requests/authorization-requests.service';
import { AuthorizationRequest } from '../authorization-requests/entities/authorization-request.entity';
import { AuthenticatedUser } from '../auth/types/jwt-payload.interface';
import { Brand } from '../brands/entities/brand.entity';
import { CashTransferVoidHook } from '../cash-transfers/cash-transfer-void.hook';
import { CashTransfersService } from '../cash-transfers/cash-transfers.service';
import { CashTransfer } from '../cash-transfers/entities/cash-transfer.entity';
import { ChartOfAccount } from '../chart-of-accounts/entities/chart-of-account.entity';
import { JournalEntryLine } from '../journal-entries/entities/journal-entry-line.entity';
import { JournalEntry } from '../journal-entries/entities/journal-entry.entity';
import { ProductUnitConversion } from '../products/entities/product-unit-conversion.entity';
import { Product } from '../products/entities/product.entity';
import { ProductsService } from '../products/products.service';
import { User } from '../users/entities/user.entity';
import { DailyCashClosingsService } from './daily-cash-closings.service';
import { DailyReportService } from './daily-report.service';
import {
  DailyCashClosing,
  DailyCashClosingPostingStatus,
} from './entities/daily-cash-closing.entity';

/**
 * Integration test Tutup Kas Harian terhadap Postgres asli. Settings akun
 * kas dialihkan SEMENTARA ke akun uji (dipulihkan di afterAll) supaya data
 * dev yang sudah ada di Kas Toko/Kas Kecil asli tidak mempengaruhi angka.
 * Fixture pergerakan kas lewat jurnal MANUAL langsung (tampil di MUTASI KAS
 * LAIN) — rincian per dokumen (penjualan, pembayaran, biaya) tidak diuji di
 * sini; yang diuji adalah rumus tutup kas + jalur tulis/VOID-nya.
 */
describe('DailyCashClosingsService', () => {
  let dataSource: DataSource;
  let reportService: DailyReportService;
  let closingsService: DailyCashClosingsService;
  let cashTransfersService: CashTransfersService;
  let master: AuthenticatedUser;

  const today = localIsoDate(0);
  const yesterday = localIsoDate(-1);
  const accountIds: string[] = [];
  const manualEntryIds: string[] = [];
  const settingKeys = [
    'store_cash_account_code',
    'petty_cash_account_code',
    'main_cash_account_code',
    'petty_cash_target_balance',
  ];
  let originalSettings: { key: string; value: string }[] = [];
  let storeId: string;
  let pettyId: string;

  function localIsoDate(offsetDays: number): string {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${m}-${dd}`;
  }

  async function manualMovement(
    entryDate: string,
    accountId: string,
    amount: number,
  ): Promise<void> {
    const rows: { id: string }[] = await dataSource.query(
      `INSERT INTO journal_entries (entry_number, entry_date, source_type, description, created_by)
       VALUES ($1, $2, 'MANUAL', 'Uji Tutup Kas', $3) RETURNING id`,
      [
        `JEDCC${String(Date.now()).slice(-8)}${Math.random().toString(36).slice(2, 6)}`,
        entryDate,
        master.sub,
      ],
    );
    manualEntryIds.push(rows[0].id);
    await dataSource.query(
      `INSERT INTO journal_entry_lines
         (journal_entry_id, account_id, debit_amount, credit_amount, line_order)
       VALUES ($1, $2, $3, $4, 1)`,
      [rows[0].id, accountId, Math.max(amount, 0), Math.max(-amount, 0)],
    );
  }

  async function ledgerBalance(accountId: string): Promise<number> {
    const rows: { b: string | null }[] = await dataSource.query(
      `SELECT SUM(debit_amount - credit_amount) AS b FROM journal_entry_lines WHERE account_id = $1`,
      [accountId],
    );
    return Number(rows[0].b ?? 0);
  }

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USERNAME ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'omega_dev',
      entities: [
        User,
        ChartOfAccount,
        JournalEntry,
        JournalEntryLine,
        AuthorizationRequest,
        CashTransfer,
        DailyCashClosing,
        Brand,
        Product,
        ProductUnitConversion,
      ],
    });
    await dataSource.initialize();

    const documentCounterService = new DocumentCounterService();
    const journalPosterService = new JournalPosterService(
      documentCounterService,
      new PeriodLockValidatorService(),
    );
    const stepUpService = new StepUpService(
      new AuthorizationRequestsService(
        dataSource.getRepository(AuthorizationRequest),
      ),
    );
    const voidEngineService = new VoidEngineService(
      journalPosterService,
      new StockRecorderService(
        dataSource,
        new ProductsService(
          dataSource.getRepository(Product),
          dataSource.getRepository(Brand),
          dataSource,
        ),
      ),
    );
    new CashTransferVoidHook(voidEngineService).onModuleInit();
    cashTransfersService = new CashTransfersService(
      dataSource,
      new AccountResolverService(dataSource),
      documentCounterService,
      journalPosterService,
      voidEngineService,
      stepUpService,
    );
    reportService = new DailyReportService(dataSource);
    closingsService = new DailyCashClosingsService(
      dataSource,
      reportService,
      cashTransfersService,
      voidEngineService,
      stepUpService,
    );

    const stamp = Date.now();
    const userRows: { id: string }[] = await dataSource.query(
      `INSERT INTO users (username, password_hash, full_name, role)
       VALUES ($1, 'x', 'Uji Tutup Kas', 'MASTER') RETURNING id`,
      [`test_daily_closing_${stamp}`],
    );
    master = {
      sub: userRows[0].id,
      username: `test_daily_closing_${stamp}`,
      role: Role.MASTER,
    };

    const codeBase = String(stamp).slice(-8);
    const codes: Record<string, string> = {};
    for (const [key, prefix, name] of [
      ['store_cash_account_code', 'TKT', 'Kas Toko Uji'],
      ['petty_cash_account_code', 'TKK', 'Kas Kecil Uji'],
      ['main_cash_account_code', 'TKB', 'Kas Besar Uji'],
    ] as const) {
      const code = `${prefix}${codeBase}`;
      const rows: { id: string }[] = await dataSource.query(
        `INSERT INTO chart_of_accounts
           (code, name, account_type, is_active, normal_balance, account_subtype, is_postable, is_cash_account)
         VALUES ($1, $2, 'ASSET', true, 'DEBIT', 'CURRENT_ASSET', true, true)
         RETURNING id`,
        [code, name],
      );
      accountIds.push(rows[0].id);
      codes[key] = code;
    }
    [storeId, pettyId] = accountIds;

    originalSettings = await dataSource.query(
      `SELECT key, value FROM settings WHERE key = ANY($1::text[])`,
      [settingKeys],
    );
    for (const [key, value] of Object.entries({
      ...codes,
      petty_cash_target_balance: '1000000',
    })) {
      await dataSource.query(`UPDATE settings SET value = $2 WHERE key = $1`, [
        key,
        value,
      ]);
    }

    // Kemarin: Kas Kecil 200rb, Kas Toko 50rb (tidak ditutup).
    await manualMovement(yesterday, pettyId, 200_000);
    await manualMovement(yesterday, storeId, 50_000);
    // Hari ini: Kas Toko +5jt, Kas Kecil −150rb.
    await manualMovement(today, storeId, 5_000_000);
    await manualMovement(today, pettyId, -150_000);
  });

  afterAll(async () => {
    const closingRows: {
      refill_transfer_id: string | null;
      deposit_transfer_id: string | null;
    }[] = await dataSource.query(
      `SELECT refill_transfer_id, deposit_transfer_id FROM daily_cash_closings WHERE created_by = $1`,
      [master.sub],
    );
    const transferIds = closingRows
      .flatMap((r) => [r.refill_transfer_id, r.deposit_transfer_id])
      .filter((id): id is string => !!id);
    await dataSource.query(
      `DELETE FROM daily_cash_closings WHERE created_by = $1`,
      [master.sub],
    );
    const entrySql = `SELECT id FROM journal_entries
       WHERE (source_type = 'CASH_TRANSFER' AND source_id = ANY($1))
          OR reversed_entry_id IN (SELECT id FROM journal_entries
               WHERE source_type = 'CASH_TRANSFER' AND source_id = ANY($1))`;
    const entries: { id: string }[] = await dataSource.query(entrySql, [
      transferIds,
    ]);
    const allEntryIds = [...entries.map((e) => e.id), ...manualEntryIds];
    await dataSource.query(
      `DELETE FROM journal_entry_lines WHERE journal_entry_id = ANY($1)`,
      [allEntryIds],
    );
    await dataSource.query(
      `DELETE FROM journal_entries WHERE id = ANY($1) AND reversed_entry_id IS NOT NULL`,
      [allEntryIds],
    );
    await dataSource.query(`DELETE FROM journal_entries WHERE id = ANY($1)`, [
      allEntryIds,
    ]);
    await dataSource.query(`DELETE FROM cash_transfers WHERE id = ANY($1)`, [
      transferIds,
    ]);
    await dataSource.query(`DELETE FROM chart_of_accounts WHERE id = ANY($1)`, [
      accountIds,
    ]);
    for (const s of originalSettings) {
      await dataSource.query(`UPDATE settings SET value = $2 WHERE key = $1`, [
        s.key,
        s.value,
      ]);
    }
    await dataSource
      .query(`DELETE FROM audit_logs WHERE user_id = $1`, [master.sub])
      .catch(() => undefined);
    await dataSource.query(`DELETE FROM users WHERE id = $1`, [master.sub]);
    await dataSource.destroy();
  });

  it('menghitung isi ulang Kas Kecil sampai target dan sisa Kas Toko sebagai setoran', async () => {
    const report = await reportService.getReport(today);
    const basis = report.summary.basis;
    expect(basis.pettyBalance).toBe(50_000);
    expect(basis.storeBalance).toBe(5_050_000);
    expect(basis.refillAmount).toBe(950_000);
    expect(basis.depositAmount).toBe(4_100_000);
    expect(basis.blockReason).toBeNull();

    const setor = report.rows.find((r) => r.section === 'UANG SETOR KE BAPAK');
    expect(setor?.total).toBe(4_850_000);
    // Jurnal MANUAL tampil di MUTASI KAS LAIN, tanpa baris PENYESUAIAN.
    expect(report.rows.some((r) => r.section === 'PENYESUAIAN (±)')).toBe(
      false,
    );
    expect(report.summary.closing).toBeNull();
  });

  it('menerbitkan dua PB, menolak tutup ganda, dan mengosongkan Kas Toko', async () => {
    const closing = await closingsService.close({ closingDate: today }, master);
    expect(Number(closing.refillAmount)).toBe(950_000);
    expect(Number(closing.depositAmount)).toBe(4_100_000);
    expect(closing.refillTransferId).not.toBeNull();
    expect(closing.depositTransferId).not.toBeNull();

    expect(await ledgerBalance(storeId)).toBe(0);
    expect(await ledgerBalance(pettyId)).toBe(1_000_000);

    const after = await reportService.getReport(today);
    expect(after.summary.closing?.id).toBe(closing.id);
    expect(after.summary.changedAfterClosing).toBe(false);
    // Dasar hitung tidak ikut menghitung PB penutupannya sendiri.
    expect(after.summary.basis.depositAmount).toBe(4_100_000);

    await expect(
      closingsService.close({ closingDate: today }, master),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('menolak VOID PB milik penutupan aktif dari layar Pindah Buku', async () => {
    const [active]: { deposit_transfer_id: string }[] = await dataSource.query(
      `SELECT deposit_transfer_id FROM daily_cash_closings
        WHERE created_by = $1 AND posting_status = 'POSTED'`,
      [master.sub],
    );
    await expect(
      cashTransfersService.voidTransfer(
        active.deposit_transfer_id,
        { reasonCode: 'UJI', reasonNote: 'uji' },
        master,
        undefined,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('menandai berubah setelah tutup kas, lalu batal + tutup ulang memakai angka baru', async () => {
    await manualMovement(today, storeId, 10_000);
    const changed = await reportService.getReport(today);
    expect(changed.summary.changedAfterClosing).toBe(true);
    expect(changed.summary.basis.depositAmount).toBe(4_110_000);

    const closingId = changed.summary.closing!.id;
    const voided = await closingsService.voidClosing(
      closingId,
      { reasonCode: 'UJI', reasonNote: 'ada transaksi susulan' },
      master,
      undefined,
    );
    expect(voided.postingStatus).toBe(DailyCashClosingPostingStatus.VOIDED);
    const pbStatus: { posting_status: string }[] = await dataSource.query(
      `SELECT posting_status FROM cash_transfers WHERE id = ANY($1)`,
      [[voided.refillTransferId, voided.depositTransferId]],
    );
    expect(pbStatus.every((p) => p.posting_status === 'VOIDED')).toBe(true);

    const reopened = await reportService.getReport(today);
    expect(reopened.summary.closing).toBeNull();
    expect(reopened.summary.voidedClosingCount).toBe(1);
    expect(reopened.summary.basis.depositAmount).toBe(4_110_000);
    expect(reopened.rows.some((r) => r.section === 'PENYESUAIAN (±)')).toBe(
      false,
    );

    const second = await closingsService.close({ closingDate: today }, master);
    expect(Number(second.depositAmount)).toBe(4_110_000);
    expect(await ledgerBalance(storeId)).toBe(0);
    expect(await ledgerBalance(pettyId)).toBe(1_000_000);
  });
});
