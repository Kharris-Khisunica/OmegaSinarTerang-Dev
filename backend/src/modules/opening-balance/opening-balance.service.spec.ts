import { BadRequestException } from '@nestjs/common';
import { WarehouseMutation } from '../warehouse-mutations/entities/warehouse-mutation.entity';
import { WarehouseMutationLine } from '../warehouse-mutations/entities/warehouse-mutation-line.entity';
import * as bcrypt from 'bcrypt';
import { DataSource } from 'typeorm';
import { Role } from '../../common/enums/role.enum';
import { AccountResolverService } from '../../core/account-resolver/account-resolver.service';
import { DocumentCounterService } from '../../core/document-counter/document-counter.service';
import { JournalPosterService } from '../../core/journal-poster/journal-poster.service';
import { PeriodLockValidatorService } from '../../core/period-lock/period-lock-validator.service';
import { ArAccountResolverService } from '../../core/receivables/ar-account-resolver.service';
import { StockRecorderService } from '../../core/stock-recorder/stock-recorder.service';
import { Brand } from '../brands/entities/brand.entity';
import { ChartOfAccount } from '../chart-of-accounts/entities/chart-of-account.entity';
import { Customer } from '../customers/entities/customer.entity';
import { JournalEntryLine } from '../journal-entries/entities/journal-entry-line.entity';
import { JournalEntry } from '../journal-entries/entities/journal-entry.entity';
import { ProductUnitConversion } from '../products/entities/product-unit-conversion.entity';
import { Product } from '../products/entities/product.entity';
import { ProductsService } from '../products/products.service';
import { StockCostConsumption } from '../stock/entities/stock-cost-consumption.entity';
import { StockCostLot } from '../stock/entities/stock-cost-lot.entity';
import { StockMovement } from '../stock/entities/stock-movement.entity';
import { Supplier } from '../suppliers/entities/supplier.entity';
import { User } from '../users/entities/user.entity';
import {
  Warehouse,
  WarehouseType,
} from '../warehouses/entities/warehouse.entity';
import { SubmitOpeningBalanceDto } from './dto/submit-opening-balance.dto';
import { OpeningBalanceService } from './opening-balance.service';

/**
 * Integration test terhadap Postgres asli, pola sama five-invariants.spec.ts
 * — semua service dikonstruksi manual lewat `new` (bypass Nest DI).
 */
describe('OpeningBalanceService', () => {
  let dataSource: DataSource;
  let productsService: ProductsService;
  let service: OpeningBalanceService;

  let userId: string;
  let brandId: string;
  let customerId: string;
  let supplierId: string;
  let storeWarehouseId: string;
  let persediaanAccountId: string; // 01.130.00001

  const openingDateString = '2026-09-01';
  let originalOpeningBalanceDate: string | null;

  const createdProductIds: string[] = [];
  const createdEntryIds: string[] = [];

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
        Brand,
        Product,
        ProductUnitConversion,
        Customer,
        Supplier,
        Warehouse,
        ChartOfAccount,
        JournalEntry,
        JournalEntryLine,
        StockMovement,
        StockCostLot,
        StockCostConsumption,
        WarehouseMutation,
        WarehouseMutationLine,
      ],
    });
    await dataSource.initialize();

    productsService = new ProductsService(
      dataSource.getRepository(Product),
      dataSource.getRepository(Brand),
      dataSource,
    );
    const stockRecorderService = new StockRecorderService(
      dataSource,
      productsService,
    );
    const journalPosterService = new JournalPosterService(
      new DocumentCounterService(),
      new PeriodLockValidatorService(),
    );
    const arAccountResolverService = new ArAccountResolverService(dataSource);
    const periodLockValidatorService = new PeriodLockValidatorService();
    const accountResolverService = new AccountResolverService(dataSource);

    service = new OpeningBalanceService(
      dataSource,
      stockRecorderService,
      journalPosterService,
      arAccountResolverService,
      periodLockValidatorService,
      accountResolverService,
      new DocumentCounterService(),
    );

    const settingRows: { value: string }[] = await dataSource.query(
      `SELECT value FROM settings WHERE key = 'opening_balance_date'`,
    );
    originalOpeningBalanceDate = settingRows[0]?.value ?? null;
    await dataSource.query(
      `UPDATE settings SET value = $1 WHERE key = 'opening_balance_date'`,
      [openingDateString],
    );

    const usersRepo = dataSource.getRepository(User);
    const passwordHash = await bcrypt.hash('test-password', 4);
    const user = await usersRepo.save(
      usersRepo.create({
        username: `test_opening_balance_${Date.now()}`,
        passwordHash,
        fullName: 'Test Opening Balance',
        role: Role.MASTER,
        isActive: true,
      }),
    );
    userId = user.id;

    const brandsRepo = dataSource.getRepository(Brand);
    const brand = await brandsRepo.save(
      brandsRepo.create({
        code: `TOB-${Date.now().toString().slice(-8)}`,
        name: 'Merek Uji Saldo Awal',
        isActive: true,
      }),
    );
    brandId = brand.id;

    const customersRepo = dataSource.getRepository(Customer);
    const customer = await customersRepo.save(
      customersRepo.create({
        code: `CUST-TOB-${Date.now().toString().slice(-6)}`,
        name: 'Pelanggan Uji Saldo Awal',
        isPkp: false,
        isActive: true,
      }),
    );
    customerId = customer.id;

    const suppliersRepo = dataSource.getRepository(Supplier);
    const supplier = await suppliersRepo.save(
      suppliersRepo.create({
        displayCode: `SUP-TOB-${Date.now().toString().slice(-6)}`,
        name: 'Supplier Uji Saldo Awal',
        isPkp: false,
        isActive: true,
      }),
    );
    supplierId = supplier.id;

    const warehousesRepo = dataSource.getRepository(Warehouse);
    const storeWarehouse = await warehousesRepo.save(
      warehousesRepo.create({
        name: `Toko Uji Saldo Awal ${Date.now()}`,
        warehouseType: WarehouseType.STORE,
        customerId: null,
        isActive: true,
      }),
    );
    storeWarehouseId = storeWarehouse.id;

    const accountsRepo = dataSource.getRepository(ChartOfAccount);
    persediaanAccountId = (
      await accountsRepo.findOneOrFail({ where: { code: '01.130.00001' } })
    ).id;
  });

  afterAll(async () => {
    if (originalOpeningBalanceDate) {
      await dataSource.query(
        `UPDATE settings SET value = $1 WHERE key = 'opening_balance_date'`,
        [originalOpeningBalanceDate],
      );
    }
    await dataSource.query(
      `DELETE FROM warehouse_mutations
        WHERE to_warehouse_id IN (SELECT id FROM warehouses WHERE customer_id = $1)`,
      [customerId],
    );
    if (createdEntryIds.length > 0) {
      await dataSource.query(`DELETE FROM journal_entries WHERE id = ANY($1)`, [
        createdEntryIds,
      ]);
    }
    if (createdProductIds.length > 0) {
      await dataSource.query(
        `DELETE FROM stock_cost_lots WHERE product_id = ANY($1)`,
        [createdProductIds],
      );
      await dataSource.query(
        `DELETE FROM stock_movements WHERE product_id = ANY($1)`,
        [createdProductIds],
      );
      await dataSource.query(
        `DELETE FROM product_stock_balance WHERE product_id = ANY($1)`,
        [createdProductIds],
      );
      await dataSource.query(`DELETE FROM products WHERE id = ANY($1)`, [
        createdProductIds,
      ]);
    }
    await dataSource.query('DELETE FROM warehouses WHERE customer_id = $1', [
      customerId,
    ]);
    await dataSource.query('DELETE FROM warehouses WHERE id = $1', [
      storeWarehouseId,
    ]);
    await dataSource.query('DELETE FROM customers WHERE id = $1', [customerId]);
    await dataSource.query('DELETE FROM suppliers WHERE id = $1', [supplierId]);
    await dataSource.query('DELETE FROM brands WHERE id = $1', [brandId]);
    await dataSource.query('DELETE FROM users WHERE id = $1', [userId]);
    await dataSource.destroy();
  });

  async function createTestProduct(keterangan: string): Promise<string> {
    const product = await productsService.create({
      brandId,
      keterangan: `${keterangan} ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      baseUnit: 'PCS',
      unitConversions: [{ unitName: 'DUS', qtyInBaseUnit: 12, level: 1 }],
    });
    createdProductIds.push(product.id);
    return product.id;
  }

  it('3 produk -> 3 lot DAN 1 jurnal pembuka bernilai PERSIS sama (dibuktikan lewat query SQL, bukan hitung manual)', async () => {
    const productIds = await Promise.all([
      createTestProduct('Produk Saldo Awal A'),
      createTestProduct('Produk Saldo Awal B'),
      createTestProduct('Produk Saldo Awal C'),
    ]);

    const dto: SubmitOpeningBalanceDto = {
      stockLines: [
        {
          productId: productIds[0],
          warehouseId: storeWarehouseId,
          qtyBaseUnit: 100,
          unitCost: 5_000,
        },
        {
          productId: productIds[1],
          warehouseId: storeWarehouseId,
          qtyBaseUnit: 50,
          unitCost: 12_000,
        },
        {
          productId: productIds[2],
          warehouseId: storeWarehouseId,
          qtyBaseUnit: 20,
          unitCost: 25_000,
        },
      ],
    };

    const result = await service.submit(dto, userId);
    createdEntryIds.push(result.journalEntry!.id);

    expect(result.stockMovements).toHaveLength(3);

    const lotRows: { total: string }[] = await dataSource.query(
      `SELECT SUM(qty_remaining * unit_cost) AS total FROM stock_cost_lots WHERE product_id = ANY($1)`,
      [productIds],
    );
    const lotTotal = Number(lotRows[0].total);

    const ledgerRows: { total: string }[] = await dataSource.query(
      `SELECT SUM(debit_amount) AS total FROM journal_entry_lines
       WHERE journal_entry_id = $1 AND account_id = $2`,
      [result.journalEntry!.id, persediaanAccountId],
    );
    const ledgerTotal = Number(ledgerRows[0].total);

    expect(lotTotal).toBeGreaterThan(0);
    expect(ledgerTotal).toBe(lotTotal);

    const balanceRows: { total_debit: string; total_credit: string }[] =
      await dataSource.query(
        `SELECT SUM(debit_amount) AS total_debit, SUM(credit_amount) AS total_credit
         FROM journal_entry_lines WHERE journal_entry_id = $1`,
        [result.journalEntry!.id],
      );
    expect(Number(balanceRows[0].total_debit)).toBe(
      Number(balanceRows[0].total_credit),
    );
  });

  it('stok + piutang + hutang dalam 1 submit -> baris Modal jadi plug otomatis, tetap balance', async () => {
    const productId = await createTestProduct('Produk Saldo Awal Gabungan');

    const dto: SubmitOpeningBalanceDto = {
      stockLines: [
        {
          productId,
          warehouseId: storeWarehouseId,
          qtyBaseUnit: 10,
          unitCost: 1_000,
        }, // 10,000
      ],
      receivableLines: [{ customerId, amount: 5_000 }],
      payableLines: [{ supplierId, amount: 3_000 }],
    };

    const result = await service.submit(dto, userId);
    createdEntryIds.push(result.journalEntry!.id);

    // Total Debit = 10.000 (Persediaan) + 5.000 (Piutang) = 15.000
    // Total Kredit = 3.000 (Hutang) + 12.000 (plug Modal) = 15.000
    expect(result.journalEntry!.lines).toHaveLength(4);

    const balanceRows: { total_debit: string; total_credit: string }[] =
      await dataSource.query(
        `SELECT SUM(debit_amount) AS total_debit, SUM(credit_amount) AS total_credit
         FROM journal_entry_lines WHERE journal_entry_id = $1`,
        [result.journalEntry!.id],
      );
    expect(Number(balanceRows[0].total_debit)).toBe(15_000);
    expect(Number(balanceRows[0].total_credit)).toBe(15_000);
  });

  it('submit tanpa baris sama sekali -> BadRequestException', async () => {
    await expect(service.submit({}, userId)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('receivableLines dengan customerId tidak ditemukan -> BadRequestException', async () => {
    await expect(
      service.submit(
        {
          receivableLines: [
            {
              customerId: '00000000-0000-0000-0000-000000000000',
              amount: 1000,
            },
          ],
        },
        userId,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('titipanLines saja -> mutasi titipan saldo awal tanpa faktur, tanpa jurnal & tanpa stok', async () => {
    const productId = await createTestProduct('Titipan');
    const result = await service.submit(
      {
        titipanLines: [{ customerId, productId, qtyBaseUnit: 24 }],
      },
      userId,
    );
    expect(result.journalEntry).toBeNull();
    expect(result.stockMovements).toHaveLength(0);
    expect(result.titipanMutationNumbers).toHaveLength(1);

    const rows: {
      mutation_date: string;
      is_opening_balance: boolean;
      sales_invoice_id: string | null;
      qty_base_unit: string;
      warehouse_type: string;
    }[] = await dataSource.query(
      `SELECT to_char(wm.mutation_date, 'YYYY-MM-DD') AS mutation_date,
              wm.is_opening_balance, wm.sales_invoice_id, wml.qty_base_unit,
              w.warehouse_type
         FROM warehouse_mutations wm
         JOIN warehouse_mutation_lines wml ON wml.mutation_id = wm.id
         JOIN warehouses w ON w.id = wm.to_warehouse_id
        WHERE wm.mutation_number = $1`,
      [result.titipanMutationNumbers[0]],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].mutation_date).toBe(openingDateString);
    expect(rows[0].is_opening_balance).toBe(true);
    expect(rows[0].sales_invoice_id).toBeNull();
    expect(Number(rows[0].qty_base_unit)).toBe(24);
    expect(rows[0].warehouse_type).toBe('TITIPAN_PELANGGAN');

    const movements: { count: string }[] = await dataSource.query(
      `SELECT COUNT(*)::text AS count FROM stock_movements WHERE product_id = $1`,
      [productId],
    );
    expect(Number(movements[0].count)).toBe(0);
  });

  it('saldo awal kas: input pertama & koreksi hanya menjurnal selisih, bertanggal saldo awal, balance', async () => {
    const before = await service.getOpeningCash();
    expect(before.openingDate).toBe(openingDateString);
    const [a, b] = before.accounts;
    const amountOf = (r: { accounts: { id: string; amount: number }[] }) =>
      r.accounts.find((x) => x.id === a.id)!.amount;
    const track = async (entryNumber: string) => {
      const rows: { id: string; d: string }[] = await dataSource.query(
        `SELECT id, entry_date::text AS d FROM journal_entries WHERE entry_number = $1`,
        [entryNumber],
      );
      createdEntryIds.push(rows[0].id);
      expect(rows[0].d).toBe(openingDateString);
      const lines: { account_id: string; d: number; k: number }[] =
        await dataSource.query(
          `SELECT account_id, debit_amount::float AS d, credit_amount::float AS k
             FROM journal_entry_lines WHERE journal_entry_id = $1 ORDER BY line_order`,
          [rows[0].id],
        );
      return lines;
    };

    const first = await service.setOpeningCash(
      {
        lines: [
          { accountId: a.id, amount: a.amount + 5_000_000 },
          { accountId: b.id, amount: b.amount },
        ],
      },
      userId,
    );
    const firstLines = await track(first.entryNumber);
    expect(amountOf(first)).toBe(a.amount + 5_000_000);
    // Akun yang tidak berubah tidak ikut dijurnal: kas + Modal saja.
    expect(firstLines).toHaveLength(2);
    expect(firstLines[0]).toMatchObject({ account_id: a.id, d: 5_000_000 });
    expect(firstLines[1].k).toBe(5_000_000);

    // Koreksi turun 2 jt -> kredit kas, debit Modal.
    const second = await service.setOpeningCash(
      { lines: [{ accountId: a.id, amount: a.amount + 3_000_000 }] },
      userId,
    );
    const secondLines = await track(second.entryNumber);
    expect(amountOf(second)).toBe(a.amount + 3_000_000);
    expect(secondLines[0]).toMatchObject({ account_id: a.id, k: 2_000_000 });
    expect(secondLines[1].d).toBe(2_000_000);

    // Nilai yang sama (klik ganda) -> ditolak, tidak ada jurnal baru.
    await expect(
      service.setOpeningCash(
        { lines: [{ accountId: a.id, amount: a.amount + 3_000_000 }] },
        userId,
      ),
    ).rejects.toThrow('Tidak ada saldo awal');
  });

  it('saldo awal kas: akun bukan kas atau akun dobel -> ditolak', async () => {
    await expect(
      service.setOpeningCash(
        { lines: [{ accountId: persediaanAccountId, amount: 1_000 }] },
        userId,
      ),
    ).rejects.toThrow('akun kas/bank yang aktif');
    const [a] = (await service.getOpeningCash()).accounts;
    await expect(
      service.setOpeningCash(
        {
          lines: [
            { accountId: a.id, amount: 1 },
            { accountId: a.id, amount: 2 },
          ],
        },
        userId,
      ),
    ).rejects.toThrow('tidak boleh diisi dua kali');
  });

  it('GET verify() -> difference 0 setelah semua submit di atas', async () => {
    const result = await service.verify();
    expect(result.difference).toBe(0);
  });
});
