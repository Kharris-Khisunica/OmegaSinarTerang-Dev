import * as bcrypt from 'bcrypt';
import { DataSource } from 'typeorm';
import { Role } from '../../common/enums/role.enum';
import { SalesChannel } from '../../common/enums/sales-channel.enum';
import { AccountResolverService } from '../../core/account-resolver/account-resolver.service';
import { DocumentCounterService } from '../../core/document-counter/document-counter.service';
import { DocumentReviseService } from '../../core/document-revise/document-revise.service';
import { JournalPosterService } from '../../core/journal-poster/journal-poster.service';
import { PeriodLockValidatorService } from '../../core/period-lock/period-lock-validator.service';
import { PrintLockService } from '../../core/print-lock/print-lock.service';
import { ArAccountResolverService } from '../../core/receivables/ar-account-resolver.service';
import { StepUpService } from '../../core/step-up/step-up.service';
import { StockRecorderService } from '../../core/stock-recorder/stock-recorder.service';
import { VoidEngineService } from '../../core/void/void.service';
import { AuthorizationRequestsService } from '../authorization-requests/authorization-requests.service';
import { AuthorizationRequest } from '../authorization-requests/entities/authorization-request.entity';
import { AuthenticatedUser } from '../auth/types/jwt-payload.interface';
import { Brand } from '../brands/entities/brand.entity';
import { ChartOfAccount } from '../chart-of-accounts/entities/chart-of-account.entity';
import { Customer } from '../customers/entities/customer.entity';
import { JournalEntryLine } from '../journal-entries/entities/journal-entry-line.entity';
import { JournalEntry } from '../journal-entries/entities/journal-entry.entity';
import { PaymentInvoiceType } from '../payments/entities/payment.entity';
import { PaymentsService } from '../payments/payments.service';
import { ProductUnitConversion } from '../products/entities/product-unit-conversion.entity';
import { Product } from '../products/entities/product.entity';
import { ProductsService } from '../products/products.service';
import { PurchaseInvoice } from '../purchase-invoices/entities/purchase-invoice.entity';
import { PurchaseInvoiceLine } from '../purchase-invoices/entities/purchase-invoice-line.entity';
import { SalesInvoiceLine } from '../sales-invoices/entities/sales-invoice-line.entity';
import {
  SalesInvoice,
  SalesInvoicePostingStatus,
  SalesInvoicePrintStatus,
  SalesInvoiceReviewStatus,
} from '../sales-invoices/entities/sales-invoice.entity';
import { Salesman } from '../salesmen/entities/salesman.entity';
import { StockMovement } from '../stock/entities/stock-movement.entity';
import { Supplier } from '../suppliers/entities/supplier.entity';
import { User } from '../users/entities/user.entity';
import { CompensationVoidHook } from './compensation-void.hook';
import { CompensationsService } from './compensations.service';
import { CompensationLine } from './entities/compensation-line.entity';
import {
  Compensation,
  CompensationPostingStatus,
} from './entities/compensation.entity';
import { assertInvoiceNotOffset } from './invoice-offset-guard';

/**
 * Integration test Kompensasi Hutang-Piutang (KP, 12 Des 2026) terhadap
 * Postgres asli — pola payments.service.spec.ts: faktur di-seed langsung
 * lewat repository (KP hanya membaca header faktur).
 *
 * Kasus baku klien: toko membeli 100 jt dari Bapak A, Bapak A membeli 70 jt
 * -> 70 jt dikompensasi, sisa hutang 30 jt.
 */
describe('CompensationsService', () => {
  let dataSource: DataSource;
  let service: CompensationsService;
  let paymentsService: PaymentsService;
  let masterUserId: string;
  let masterUser: AuthenticatedUser;

  const createdCustomerIds: string[] = [];
  const createdSupplierIds: string[] = [];
  const createdSalesmanIds: string[] = [];
  const createdSalesInvoiceIds: string[] = [];
  const createdPurchaseInvoiceIds: string[] = [];
  const createdCompensationIds: string[] = [];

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
        Customer,
        Supplier,
        Salesman,
        ChartOfAccount,
        SalesInvoice,
        SalesInvoiceLine,
        PurchaseInvoice,
        PurchaseInvoiceLine,
        JournalEntry,
        JournalEntryLine,
        AuthorizationRequest,
        StockMovement,
        Brand,
        Product,
        ProductUnitConversion,
        Compensation,
        CompensationLine,
      ],
    });
    await dataSource.initialize();

    const accountResolverService = new AccountResolverService(dataSource);
    const documentCounterService = new DocumentCounterService();
    const periodLockValidatorService = new PeriodLockValidatorService();
    const journalPosterService = new JournalPosterService(
      documentCounterService,
      periodLockValidatorService,
    );
    const arAccountResolverService = new ArAccountResolverService(dataSource);
    const authorizationRequestsService = new AuthorizationRequestsService(
      dataSource.getRepository(AuthorizationRequest),
    );
    const stepUpService = new StepUpService(authorizationRequestsService);
    const productsService = new ProductsService(
      dataSource.getRepository(Product),
      dataSource.getRepository(Brand),
      dataSource,
    );
    const stockRecorderService = new StockRecorderService(
      dataSource,
      productsService,
    );
    const voidEngineService = new VoidEngineService(
      journalPosterService,
      stockRecorderService,
    );
    new CompensationVoidHook(voidEngineService).onModuleInit();
    const printLockService = new PrintLockService(dataSource, stepUpService);
    paymentsService = new PaymentsService(
      dataSource,
      accountResolverService,
      documentCounterService,
      journalPosterService,
      arAccountResolverService,
      stepUpService,
      voidEngineService,
      printLockService,
      new DocumentReviseService(
        journalPosterService,
        stockRecorderService,
        periodLockValidatorService,
      ),
    );
    service = new CompensationsService(
      dataSource,
      accountResolverService,
      arAccountResolverService,
      documentCounterService,
      new DocumentReviseService(
        journalPosterService,
        stockRecorderService,
        periodLockValidatorService,
      ),
      journalPosterService,
      paymentsService,
      printLockService,
      stepUpService,
      voidEngineService,
    );

    const suffix = Date.now();
    const usersRepo = dataSource.getRepository(User);
    const master = await usersRepo.save(
      usersRepo.create({
        username: `test_kp_master_${suffix}`,
        passwordHash: await bcrypt.hash('test-password', 4),
        fullName: 'Test Kompensasi Master',
        role: Role.MASTER,
        isActive: true,
      }),
    );
    masterUserId = master.id;
    masterUser = {
      sub: masterUserId,
      username: master.username,
      role: Role.MASTER,
    };
  });

  afterAll(async () => {
    await dataSource.query(
      'DELETE FROM authorization_requests WHERE requester_id = $1',
      [masterUserId],
    );
    if (createdCompensationIds.length > 0) {
      const entrySql = `SELECT id FROM journal_entries
         WHERE (source_type = 'COMPENSATION' AND source_id = ANY($1))
            OR (source_type IN ('VOID_REVERSAL', 'REVISION_REVERSAL') AND reversed_entry_id IN (
                  SELECT id FROM journal_entries WHERE source_type = 'COMPENSATION' AND source_id = ANY($1)))`;
      await dataSource.query(
        `DELETE FROM journal_entry_lines WHERE journal_entry_id IN (${entrySql})`,
        [createdCompensationIds],
      );
      await dataSource.query(
        `DELETE FROM journal_entries WHERE source_type IN ('VOID_REVERSAL', 'REVISION_REVERSAL') AND reversed_entry_id IN (
           SELECT id FROM journal_entries WHERE source_type = 'COMPENSATION' AND source_id = ANY($1))`,
        [createdCompensationIds],
      );
      await dataSource.query(
        `DELETE FROM journal_entries WHERE source_type = 'COMPENSATION' AND source_id = ANY($1)`,
        [createdCompensationIds],
      );
      await dataSource.query(
        `DELETE FROM compensation_lines WHERE compensation_id = ANY($1)`,
        [createdCompensationIds],
      );
      await dataSource.query(`DELETE FROM compensations WHERE id = ANY($1)`, [
        createdCompensationIds,
      ]);
    }
    await dataSource.query(`DELETE FROM sales_invoices WHERE id = ANY($1)`, [
      createdSalesInvoiceIds,
    ]);
    await dataSource.query(`DELETE FROM purchase_invoices WHERE id = ANY($1)`, [
      createdPurchaseInvoiceIds,
    ]);
    await dataSource.query(`DELETE FROM customers WHERE id = ANY($1)`, [
      createdCustomerIds,
    ]);
    await dataSource.query(`DELETE FROM suppliers WHERE id = ANY($1)`, [
      createdSupplierIds,
    ]);
    await dataSource.query(`DELETE FROM salesmen WHERE id = ANY($1)`, [
      createdSalesmanIds,
    ]);
    await dataSource.query('DELETE FROM audit_logs WHERE user_id = $1', [
      masterUserId,
    ]);
    await dataSource.query('DELETE FROM users WHERE id = $1', [masterUserId]);
    await dataSource.destroy();
  });

  function todayIso(): string {
    return new Date().toISOString().slice(0, 10);
  }

  function rand(): string {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  }

  /** Pihak X: satu pelanggan + satu supplier (master terpisah). */
  async function createParty(): Promise<{
    customerId: string;
    supplierId: string;
    salesmanId: string;
  }> {
    const suffix = rand();
    const customer = await dataSource.getRepository(Customer).save(
      dataSource.getRepository(Customer).create({
        code: `CUST-KP-${suffix}`,
        name: `Bapak A Uji KP ${suffix}`,
        isPkp: false,
        isActive: true,
      }),
    );
    createdCustomerIds.push(customer.id);
    const supplier = await dataSource.getRepository(Supplier).save(
      dataSource.getRepository(Supplier).create({
        displayCode: `SUP-KP-${suffix}`,
        name: `Bapak A Uji KP ${suffix}`,
        isPkp: false,
        isActive: true,
      }),
    );
    createdSupplierIds.push(supplier.id);
    const salesman = await dataSource.getRepository(Salesman).save(
      dataSource.getRepository(Salesman).create({
        code: `SLM-KP-${suffix}`,
        name: `Salesman KP ${suffix}`,
        isActive: true,
      }),
    );
    createdSalesmanIds.push(salesman.id);
    return {
      customerId: customer.id,
      supplierId: supplier.id,
      salesmanId: salesman.id,
    };
  }

  async function seedSalesInvoice(
    customerId: string,
    salesmanId: string,
    total: number,
  ): Promise<string> {
    const repo = dataSource.getRepository(SalesInvoice);
    const date = todayIso();
    const invoice = await repo.save(
      repo.create({
        invoiceNumber: `JL/TKP-${rand()}`,
        invoiceDate: date,
        customerId,
        salesChannel: SalesChannel.TOKO,
        salesOrderId: null,
        salesmanId,
        termDays: 0,
        dueDate: date,
        subtotal: total.toFixed(2),
        lineDiscountTotal: '0.00',
        invoiceDiscountAmount: '0.00',
        invoiceDiscountPercent: null,
        outputVatAmount: '0.00',
        totalAmount: total.toFixed(2),
        postingStatus: SalesInvoicePostingStatus.POSTED,
        printStatus: SalesInvoicePrintStatus.NOT_PRINTED,
        reviewStatus: SalesInvoiceReviewStatus.BELUM_DICEK,
        createdBy: masterUserId,
      }),
    );
    createdSalesInvoiceIds.push(invoice.id);
    return invoice.id;
  }

  async function seedPurchaseInvoice(
    supplierId: string,
    total: number,
  ): Promise<string> {
    const repo = dataSource.getRepository(PurchaseInvoice);
    const date = todayIso();
    const invoice = await repo.save(
      repo.create({
        invoiceNumber: `B1/TKP-${rand()}`,
        supplierId,
        supplierInvoiceNo: null,
        receiptDate: date,
        supplierInvoiceDate: date,
        dueDate: date,
        termDays: 0,
        subtotal: total.toFixed(2),
        totalAmount: total.toFixed(2),
        createdBy: masterUserId,
      }),
    );
    createdPurchaseInvoiceIds.push(invoice.id);
    return invoice.id;
  }

  async function reducedCents(
    type: PaymentInvoiceType,
    id: string,
  ): Promise<number> {
    return (
      (await paymentsService.getAlreadyReducedCents(type, [id])).get(id) ?? 0
    );
  }

  it('kasus baku: beli 100 jt, Bapak A beli 70 jt -> 70 jt dikompensasi, sisa hutang 30 jt; jurnal Hutang D / Piutang K ber-customerId', async () => {
    const { customerId, supplierId, salesmanId } = await createParty();
    const salesId = await seedSalesInvoice(customerId, salesmanId, 70_000_000);
    const purchaseId = await seedPurchaseInvoice(supplierId, 100_000_000);

    const result = await service.create(
      {
        compensationDate: todayIso(),
        customerId,
        supplierId,
        lines: [
          {
            invoiceType: PaymentInvoiceType.SALES,
            invoiceId: salesId,
            amount: 70_000_000,
          },
          {
            invoiceType: PaymentInvoiceType.PURCHASE,
            invoiceId: purchaseId,
            amount: 70_000_000,
          },
        ],
      },
      masterUser,
    );
    createdCompensationIds.push(result.compensation.id);
    expect(result.compensation.compensationNumber).toMatch(/^KP\//);
    expect(result.compensation.amount).toBe(70_000_000);
    expect(result.compensation.lines).toHaveLength(2);

    const lines: {
      debit_amount: string;
      credit_amount: string;
      customer_id: string | null;
      is_payable_account: boolean;
      is_receivable_account: boolean;
    }[] = await dataSource.query(
      `SELECT l.debit_amount, l.credit_amount, l.customer_id,
              coa.is_payable_account, coa.is_receivable_account
         FROM journal_entry_lines l
         JOIN chart_of_accounts coa ON coa.id = l.account_id
        WHERE l.journal_entry_id = $1`,
      [result.journalEntry.id],
    );
    expect(lines).toHaveLength(2);
    const ap = lines.find((l) => l.is_payable_account)!;
    const ar = lines.find((l) => l.is_receivable_account)!;
    expect(Number(ap.debit_amount)).toBe(70_000_000);
    expect(Number(ar.credit_amount)).toBe(70_000_000);
    expect(ar.customer_id).toBe(customerId);

    expect(await reducedCents(PaymentInvoiceType.SALES, salesId)).toBe(
      7_000_000_000,
    );
    expect(await reducedCents(PaymentInvoiceType.PURCHASE, purchaseId)).toBe(
      7_000_000_000,
    );
    const open = await paymentsService.findOpenInvoicesList({
      invoiceType: PaymentInvoiceType.PURCHASE,
      partyId: supplierId,
    });
    const row = open.invoices.find((r) => r.invoiceId === purchaseId);
    expect(row?.outstanding).toBe(30_000_000);

    // Faktur yang sudah dikompensasi tidak boleh di-VOID/direvisi.
    await expect(
      assertInvoiceNotOffset('PURCHASE', purchaseId, dataSource.manager),
    ).rejects.toThrow('sudah dibarter');

    // VOID -> sisa kedua faktur kembali, jurnal pembalik ada.
    const voided = await service.voidCompensation(
      result.compensation.id,
      { reasonCode: 'SALAH_INPUT', reasonNote: 'uji VOID kompensasi' },
      masterUser,
      undefined,
    );
    expect(voided.postingStatus).toBe(CompensationPostingStatus.VOIDED);
    expect(await reducedCents(PaymentInvoiceType.SALES, salesId)).toBe(0);
    expect(await reducedCents(PaymentInvoiceType.PURCHASE, purchaseId)).toBe(0);
    const reversal: { count: number }[] = await dataSource.query(
      `SELECT COUNT(*)::int AS count FROM journal_entries
        WHERE source_type = 'VOID_REVERSAL' AND reversed_entry_id = $1`,
      [result.journalEntry.id],
    );
    expect(reversal[0].count).toBe(1);
    await expect(
      assertInvoiceNotOffset('PURCHASE', purchaseId, dataSource.manager),
    ).resolves.toBeUndefined();
  });

  describe('revisi-di-tempat', () => {
    async function seedBarter() {
      const party = await createParty();
      const salesId = await seedSalesInvoice(
        party.customerId,
        party.salesmanId,
        70_000_000,
      );
      const purchaseId = await seedPurchaseInvoice(
        party.supplierId,
        100_000_000,
      );
      const body = (amount: number) => ({
        compensationDate: todayIso(),
        customerId: party.customerId,
        supplierId: party.supplierId,
        lines: [
          {
            invoiceType: PaymentInvoiceType.SALES,
            invoiceId: salesId,
            amount,
          },
          {
            invoiceType: PaymentInvoiceType.PURCHASE,
            invoiceId: purchaseId,
            amount,
          },
        ],
      });
      const created = await service.create(body(50_000_000), masterUser);
      createdCompensationIds.push(created.compensation.id);
      return { ...party, salesId, purchaseId, body, created };
    }

    /** Saldo bersih per akun dari SEMUA jurnal dokumen ini (termasuk pembalik). */
    async function netByAccount(id: string) {
      const rows: { ap: string; ar: string; entries: number }[] =
        await dataSource.query(
          `WITH own AS (
             SELECT id FROM journal_entries
              WHERE source_type = 'COMPENSATION' AND source_id = $1),
           entries AS (
             SELECT id FROM own
             UNION SELECT id FROM journal_entries WHERE reversed_entry_id IN (SELECT id FROM own))
           SELECT SUM(l.debit_amount - l.credit_amount) FILTER (WHERE coa.is_payable_account) AS ap,
                  SUM(l.debit_amount - l.credit_amount) FILTER (WHERE coa.is_receivable_account) AS ar,
                  COUNT(DISTINCT l.journal_entry_id)::int AS entries
             FROM journal_entry_lines l
             JOIN chart_of_accounts coa ON coa.id = l.account_id
            WHERE l.journal_entry_id IN (SELECT id FROM entries)`,
          [id],
        );
      return {
        ap: Number(rows[0].ap),
        ar: Number(rows[0].ar),
        entries: rows[0].entries,
      };
    }

    it('nilai naik 50 -> 70 jt: nomor tetap, sisa faktur & jurnal bersih ikut nilai baru, lalu VOID mengembalikan semuanya', async () => {
      const { salesId, purchaseId, body, created } = await seedBarter();
      const id = created.compensation.id;
      expect(
        created.compensation.lines.map((l) => l.outstandingExcludingThis),
      ).toEqual([70_000_000, 100_000_000]);

      const revised = await service.reviseCompensation(
        id,
        { ...body(70_000_000), notes: 'koreksi nilai' },
        masterUser,
        undefined,
      );
      expect(revised.compensationNumber).toBe(
        created.compensation.compensationNumber,
      );
      expect(revised.amount).toBe(70_000_000);
      expect(revised.revisionNumber).toBe(1);
      expect(revised.lines).toHaveLength(2);
      expect(await reducedCents(PaymentInvoiceType.SALES, salesId)).toBe(
        7_000_000_000,
      );
      expect(await reducedCents(PaymentInvoiceType.PURCHASE, purchaseId)).toBe(
        7_000_000_000,
      );
      expect(await netByAccount(id)).toEqual({
        ap: 70_000_000,
        ar: -70_000_000,
        entries: 3,
      });

      await service.voidCompensation(
        id,
        { reasonCode: 'SALAH_INPUT', reasonNote: 'uji VOID sesudah revisi' },
        masterUser,
        undefined,
      );
      expect(await netByAccount(id)).toEqual({ ap: 0, ar: 0, entries: 4 });
      await expect(
        service.reviseCompensation(id, body(10_000_000), masterUser, undefined),
      ).rejects.toThrow('sudah VOID');
    });

    it('melebihi sisa faktur -> ditolak dan dokumen lama utuh (rollback)', async () => {
      const { salesId, body, created } = await seedBarter();
      const id = created.compensation.id;
      await expect(
        service.reviseCompensation(id, body(70_000_001), masterUser, undefined),
      ).rejects.toThrow('melebihi sisa tagihannya');
      const after = await service.findOne(id);
      expect(after.amount).toBe(50_000_000);
      expect(after.revisionNumber).toBe(0);
      expect(after.lines).toHaveLength(2);
      expect(await reducedCents(PaymentInvoiceType.SALES, salesId)).toBe(
        5_000_000_000,
      );
      expect((await netByAccount(id)).entries).toBe(1);
    });

    it('sudah dicetak: OPERATOR diminta persetujuan (412), MASTER langsung jalan dan nomor revisi naik sekali', async () => {
      const { body, created } = await seedBarter();
      const id = created.compensation.id;
      await service.registerPrint(id);
      await expect(
        service.reviseCompensation(
          id,
          { ...body(60_000_000), reason: 'salah nilai' },
          { ...masterUser, role: Role.OPERATOR },
          undefined,
        ),
      ).rejects.toMatchObject({ status: 412 });
      expect((await service.findOne(id)).amount).toBe(50_000_000);

      const revised = await service.reviseCompensation(
        id,
        { ...body(60_000_000), reason: 'salah nilai' },
        masterUser,
        undefined,
      );
      expect(revised.amount).toBe(60_000_000);
      expect(revised.revisionNumber).toBe(1);
    });
  });

  it('validasi: Σ piutang ≠ Σ hutang, melebihi sisa faktur, faktur bukan milik pihak tsb, satu sisi saja -> ditolak', async () => {
    const { customerId, supplierId, salesmanId } = await createParty();
    const other = await createParty();
    const salesId = await seedSalesInvoice(customerId, salesmanId, 5_000_000);
    const purchaseId = await seedPurchaseInvoice(supplierId, 8_000_000);
    const otherSalesId = await seedSalesInvoice(
      other.customerId,
      other.salesmanId,
      5_000_000,
    );
    const base = {
      compensationDate: todayIso(),
      customerId,
      supplierId,
    };

    await expect(
      service.create(
        {
          ...base,
          lines: [
            {
              invoiceType: PaymentInvoiceType.SALES,
              invoiceId: salesId,
              amount: 5_000_000,
            },
            {
              invoiceType: PaymentInvoiceType.PURCHASE,
              invoiceId: purchaseId,
              amount: 4_000_000,
            },
          ],
        },
        masterUser,
      ),
    ).rejects.toThrow('harus sama');

    await expect(
      service.create(
        {
          ...base,
          lines: [
            {
              invoiceType: PaymentInvoiceType.SALES,
              invoiceId: salesId,
              amount: 6_000_000,
            },
            {
              invoiceType: PaymentInvoiceType.PURCHASE,
              invoiceId: purchaseId,
              amount: 6_000_000,
            },
          ],
        },
        masterUser,
      ),
    ).rejects.toThrow('melebihi sisa tagihannya');

    await expect(
      service.create(
        {
          ...base,
          lines: [
            {
              invoiceType: PaymentInvoiceType.SALES,
              invoiceId: otherSalesId,
              amount: 1_000_000,
            },
            {
              invoiceType: PaymentInvoiceType.PURCHASE,
              invoiceId: purchaseId,
              amount: 1_000_000,
            },
          ],
        },
        masterUser,
      ),
    ).rejects.toThrow('bukan milik pelanggan');

    await expect(
      service.create(
        {
          ...base,
          lines: [
            {
              invoiceType: PaymentInvoiceType.PURCHASE,
              invoiceId: purchaseId,
              amount: 1_000_000,
            },
            {
              invoiceType: PaymentInvoiceType.PURCHASE,
              invoiceId: purchaseId,
              amount: 1_000_000,
            },
          ],
        },
        masterUser,
      ),
    ).rejects.toThrow('minimal satu faktur penjualan');

    // Tidak ada nomor KP yang bocor dari percobaan gagal (rollback).
    const rows: { count: number }[] = await dataSource.query(
      `SELECT COUNT(*)::int AS count FROM compensations WHERE customer_id = $1`,
      [customerId],
    );
    expect(rows[0].count).toBe(0);
  });
});
