import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { Role } from '../../common/enums/role.enum';
import { Brand } from '../../modules/brands/entities/brand.entity';
import { ProductUnitConversion } from '../../modules/products/entities/product-unit-conversion.entity';
import { Product } from '../../modules/products/entities/product.entity';
import { ProductsService } from '../../modules/products/products.service';
import { Supplier } from '../../modules/suppliers/entities/supplier.entity';
import { User } from '../../modules/users/entities/user.entity';
import {
  Warehouse,
  WarehouseType,
} from '../../modules/warehouses/entities/warehouse.entity';
import { StockCostConsumption } from '../../modules/stock/entities/stock-cost-consumption.entity';
import { StockCostLot } from '../../modules/stock/entities/stock-cost-lot.entity';
import {
  StockMovement,
  StockMovementType,
} from '../../modules/stock/entities/stock-movement.entity';
import { StockRecorderService } from './stock-recorder.service';

/**
 * Integration test terhadap Postgres asli (pola sama dengan
 * journal-poster.service.spec.ts) — ProductsService dikonstruksi manual
 * lewat repository dari DataSource yang sama (bypass Nest DI, tapi
 * constructor-nya persis yang dipakai produksi) supaya StockRecorderService
 * bisa memanggil lockCode() sungguhan tanpa perlu bootstrap seluruh app Nest.
 */
describe('StockRecorderService', () => {
  let dataSource: DataSource;
  let service: StockRecorderService;
  let productsService: ProductsService;

  let userId: string;
  let brandId: string;
  let supplierId: string;
  let storeWarehouseId: string;
  let badStockWarehouseId: string;

  const createdProductIds: string[] = [];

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
        Supplier,
        Warehouse,
        StockMovement,
        StockCostLot,
        StockCostConsumption,
      ],
    });
    await dataSource.initialize();

    productsService = new ProductsService(
      dataSource.getRepository(Product),
      dataSource.getRepository(Brand),
      dataSource,
    );
    service = new StockRecorderService(dataSource, productsService);

    const usersRepo = dataSource.getRepository(User);
    const passwordHash = await bcrypt.hash('test-password', 4);
    const user = await usersRepo.save(
      usersRepo.create({
        username: `test_stock_recorder_${Date.now()}`,
        passwordHash,
        fullName: 'Test Stock Recorder',
        role: Role.MASTER,
        isActive: true,
      }),
    );
    userId = user.id;

    const brandsRepo = dataSource.getRepository(Brand);
    const brand = await brandsRepo.save(
      brandsRepo.create({
        code: `TSR-${Date.now().toString().slice(-8)}`,
        name: 'Merek Uji StockRecorder',
        isActive: true,
      }),
    );
    brandId = brand.id;

    const suppliersRepo = dataSource.getRepository(Supplier);
    const supplier = await suppliersRepo.save(
      suppliersRepo.create({
        displayCode: `SUP-TSR-${Date.now().toString().slice(-6)}`,
        name: 'Supplier Uji StockRecorder',
        isPkp: false,
        isActive: true,
      }),
    );
    supplierId = supplier.id;

    const warehousesRepo = dataSource.getRepository(Warehouse);
    const storeWarehouse = await warehousesRepo.save(
      warehousesRepo.create({
        name: `Toko Uji StockRecorder ${Date.now()}`,
        warehouseType: WarehouseType.STORE,
        customerId: null,
        isActive: true,
      }),
    );
    storeWarehouseId = storeWarehouse.id;

    const badStockWarehouse = await warehousesRepo.save(
      warehousesRepo.create({
        name: `Bad Stock Uji StockRecorder ${Date.now()}`,
        warehouseType: WarehouseType.BAD_STOCK,
        customerId: null,
        isActive: true,
      }),
    );
    badStockWarehouseId = badStockWarehouse.id;
  });

  afterAll(async () => {
    if (createdProductIds.length > 0) {
      // ON DELETE CASCADE stock_cost_consumptions -> lot & movement ikut bersih.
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
    await dataSource.query('DELETE FROM warehouses WHERE id = ANY($1)', [
      [storeWarehouseId, badStockWarehouseId],
    ]);
    await dataSource.query('DELETE FROM suppliers WHERE id = $1', [supplierId]);
    await dataSource.query('DELETE FROM brands WHERE id = $1', [brandId]);
    await dataSource.query('DELETE FROM users WHERE id = $1', [userId]);
    await dataSource.destroy();
  });

  async function createTestProduct(
    keterangan: string,
    unitConversions: {
      unitName: string;
      qtyInBaseUnit: number;
      level: number;
    }[] = [],
  ): Promise<string> {
    const product = await productsService.create({
      brandId,
      keterangan: `${keterangan} ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      baseUnit: 'PCS',
      unitConversions,
    });
    createdProductIds.push(product.id);
    return product.id;
  }

  it('FIFO: 10@1000 lalu 10@1200, keluar 15 -> totalCost=16000, lot pertama habis, lot kedua sisa 5', async () => {
    const productId = await createTestProduct('Produk FIFO Dasar');

    await dataSource.transaction((manager) =>
      service.recordIn(
        {
          productId,
          warehouseId: storeWarehouseId,
          qtyBaseUnit: 10,
          unitCost: 1000,
          lotDate: new Date('2026-08-01'),
          movementDate: new Date('2026-08-01'),
          movementType: StockMovementType.PURCHASE,
          supplierId,
          sourceType: 'PURCHASE_INVOICE',
          sourceId: null,
          createdBy: userId,
        },
        manager,
      ),
    );
    await dataSource.transaction((manager) =>
      service.recordIn(
        {
          productId,
          warehouseId: storeWarehouseId,
          qtyBaseUnit: 10,
          unitCost: 1200,
          lotDate: new Date('2026-08-03'),
          movementDate: new Date('2026-08-03'),
          movementType: StockMovementType.PURCHASE,
          supplierId,
          sourceType: 'PURCHASE_INVOICE',
          sourceId: null,
          createdBy: userId,
        },
        manager,
      ),
    );

    const result = await dataSource.transaction((manager) =>
      service.recordOut(
        {
          productId,
          warehouseId: storeWarehouseId,
          qtyBaseUnit: 15,
          movementDate: new Date('2026-08-05'),
          movementType: StockMovementType.SALE,
          sourceType: 'SALES_INVOICE',
          sourceId: null,
          createdBy: userId,
        },
        manager,
      ),
    );

    expect(result.totalCost).toBe(16_000);
    expect(result.stockWarning).toBeUndefined();
    expect(result.consumptions).toHaveLength(2);

    const lots: {
      lot_date: string;
      unit_cost: string;
      qty_in: string;
      qty_remaining: string;
    }[] = await dataSource.query(
      `SELECT lot_date, unit_cost, qty_in, qty_remaining FROM stock_cost_lots
       WHERE product_id = $1 ORDER BY lot_date ASC`,
      [productId],
    );
    const consumptions: { qty: string; unit_cost: string; lot_date: string }[] =
      await dataSource.query(
        `SELECT sc.qty, sc.unit_cost, scl.lot_date
       FROM stock_cost_consumptions sc
       JOIN stock_cost_lots scl ON scl.id = sc.lot_id
       WHERE scl.product_id = $1
       ORDER BY scl.lot_date ASC`,
        [productId],
      );

    console.log('--- stock_cost_lots setelah skenario FIFO ---');

    console.log(lots);

    console.log('--- stock_cost_consumptions setelah skenario FIFO ---');

    console.log(consumptions);

    expect(Number(lots[0].qty_remaining)).toBe(0);
    expect(Number(lots[1].qty_remaining)).toBe(5);
  });

  it('keluar melebihi total stok -> berhasil, balance negatif, ada stockWarning', async () => {
    const productId = await createTestProduct('Produk Stok Minus');

    await dataSource.transaction((manager) =>
      service.recordIn(
        {
          productId,
          warehouseId: storeWarehouseId,
          qtyBaseUnit: 5,
          unitCost: 1500,
          lotDate: new Date('2026-08-01'),
          movementDate: new Date('2026-08-01'),
          movementType: StockMovementType.PURCHASE,
          supplierId,
          sourceType: 'PURCHASE_INVOICE',
          sourceId: null,
          createdBy: userId,
        },
        manager,
      ),
    );

    const result = await dataSource.transaction((manager) =>
      service.recordOut(
        {
          productId,
          warehouseId: storeWarehouseId,
          qtyBaseUnit: 20,
          movementDate: new Date('2026-08-02'),
          movementType: StockMovementType.SALE,
          sourceType: 'SALES_INVOICE',
          sourceId: null,
          createdBy: userId,
        },
        manager,
      ),
    );

    // 5 unit dari lot@1500 + 15 unit fallback (getLatestCostBasis = 1500,
    // satu-satunya lot berbayar) = 5*1500 + 15*1500 = 30_000.
    expect(result.totalCost).toBe(30_000);
    expect(result.stockWarning).toMatch(/minus/i);
    expect(result.stockWarning).toContain('15');

    const balance: { qty_base_unit: string }[] = await dataSource.query(
      `SELECT qty_base_unit FROM product_stock_balance WHERE product_id = $1 AND warehouse_id = $2`,
      [productId, storeWarehouseId],
    );
    expect(Number(balance[0].qty_base_unit)).toBe(-15);
  });

  it('transfer 5 unit -> 2 movement, lot tujuan ber-unit_cost identik', async () => {
    const productId = await createTestProduct('Produk Transfer');

    await dataSource.transaction((manager) =>
      service.recordIn(
        {
          productId,
          warehouseId: storeWarehouseId,
          qtyBaseUnit: 10,
          unitCost: 500,
          lotDate: new Date('2026-08-01'),
          movementDate: new Date('2026-08-01'),
          movementType: StockMovementType.PURCHASE,
          supplierId,
          sourceType: 'PURCHASE_INVOICE',
          sourceId: null,
          createdBy: userId,
        },
        manager,
      ),
    );

    const result = await dataSource.transaction((manager) =>
      service.transfer(
        {
          productId,
          fromWarehouseId: storeWarehouseId,
          toWarehouseId: badStockWarehouseId,
          qtyBaseUnit: 5,
          movementDate: new Date('2026-08-02'),
          sourceType: 'WAREHOUSE_MUTATION',
          sourceId: null,
          createdBy: userId,
        },
        manager,
      ),
    );

    expect(result.movementOut.warehouseId).toBe(storeWarehouseId);
    expect(Number(result.movementOut.qtyBaseUnit)).toBe(-5);
    expect(result.movementIn.warehouseId).toBe(badStockWarehouseId);
    expect(Number(result.movementIn.qtyBaseUnit)).toBe(5);

    const destLots: { unit_cost: string; qty_remaining: string }[] =
      await dataSource.query(
        `SELECT unit_cost, qty_remaining FROM stock_cost_lots
       WHERE product_id = $1 AND warehouse_id = $2`,
        [productId, badStockWarehouseId],
      );
    expect(destLots).toHaveLength(1);
    expect(Number(destLots[0].unit_cost)).toBe(500);
    expect(Number(destLots[0].qty_remaining)).toBe(5);

    const sourceBalance: { qty_base_unit: string }[] = await dataSource.query(
      `SELECT qty_base_unit FROM product_stock_balance WHERE product_id = $1 AND warehouse_id = $2`,
      [productId, storeWarehouseId],
    );
    const destBalance: { qty_base_unit: string }[] = await dataSource.query(
      `SELECT qty_base_unit FROM product_stock_balance WHERE product_id = $1 AND warehouse_id = $2`,
      [productId, badStockWarehouseId],
    );
    expect(Number(sourceBalance[0].qty_base_unit)).toBe(5);
    expect(Number(destBalance[0].qty_base_unit)).toBe(5);
  });

  it('2 pengeluaran paralel atas produk sama -> konsumsi lot tidak tumpang tindih', async () => {
    const productId = await createTestProduct('Produk Konsumsi Paralel');

    await dataSource.transaction((manager) =>
      service.recordIn(
        {
          productId,
          warehouseId: storeWarehouseId,
          qtyBaseUnit: 100,
          unitCost: 10,
          lotDate: new Date('2026-08-01'),
          movementDate: new Date('2026-08-01'),
          movementType: StockMovementType.PURCHASE,
          supplierId,
          sourceType: 'PURCHASE_INVOICE',
          sourceId: null,
          createdBy: userId,
        },
        manager,
      ),
    );

    const [resultA, resultB] = await Promise.all([
      dataSource.transaction((manager) =>
        service.recordOut(
          {
            productId,
            warehouseId: storeWarehouseId,
            qtyBaseUnit: 30,
            movementDate: new Date('2026-08-02'),
            movementType: StockMovementType.SALE,
            sourceType: 'SALES_INVOICE',
            sourceId: null,
            createdBy: userId,
          },
          manager,
        ),
      ),
      dataSource.transaction((manager) =>
        service.recordOut(
          {
            productId,
            warehouseId: storeWarehouseId,
            qtyBaseUnit: 30,
            movementDate: new Date('2026-08-02'),
            movementType: StockMovementType.SALE,
            sourceType: 'SALES_INVOICE',
            sourceId: null,
            createdBy: userId,
          },
          manager,
        ),
      ),
    ]);

    // Kedua transaksi lolos dengan cost lot yang sama (10) karena hanya
    // ada 1 lot — row-lock FOR UPDATE menyerialisasi akses, bukan menolak
    // salah satunya.
    expect(resultA.totalCost).toBe(300);
    expect(resultB.totalCost).toBe(300);

    const lot: { qty_remaining: string }[] = await dataSource.query(
      `SELECT qty_remaining FROM stock_cost_lots WHERE product_id = $1`,
      [productId],
    );
    expect(Number(lot[0].qty_remaining)).toBe(40);

    const balance: { qty_base_unit: string }[] = await dataSource.query(
      `SELECT qty_base_unit FROM product_stock_balance WHERE product_id = $1 AND warehouse_id = $2`,
      [productId, storeWarehouseId],
    );
    expect(Number(balance[0].qty_base_unit)).toBe(40);
  });

  it('getLatestCostBasis MELEWATI lot ber-unit_cost 0 (bonus) dan mengembalikan lot berbayar terakhir', async () => {
    const productId = await createTestProduct('Produk Bonus');

    await dataSource.transaction((manager) =>
      service.recordIn(
        {
          productId,
          warehouseId: storeWarehouseId,
          qtyBaseUnit: 10,
          unitCost: 2000,
          lotDate: new Date('2026-08-01'),
          movementDate: new Date('2026-08-01'),
          movementType: StockMovementType.PURCHASE,
          supplierId,
          sourceType: 'PURCHASE_INVOICE',
          sourceId: null,
          createdBy: userId,
        },
        manager,
      ),
    );
    // Lot bonus LEBIH BARU tapi unit_cost=0 — harus dilewati.
    await dataSource.transaction((manager) =>
      service.recordIn(
        {
          productId,
          warehouseId: storeWarehouseId,
          qtyBaseUnit: 5,
          unitCost: 0,
          lotDate: new Date('2026-08-10'),
          movementDate: new Date('2026-08-10'),
          movementType: StockMovementType.PURCHASE,
          supplierId,
          sourceType: 'PURCHASE_INVOICE',
          sourceId: null,
          createdBy: userId,
        },
        manager,
      ),
    );

    const basis = await dataSource.transaction((manager) =>
      service.getLatestCostBasis(productId, manager),
    );
    expect(basis).toBe(2000);
  });

  it.each([
    'VOID_REVERSAL',
    'REVISION_REVERSAL',
    'OPENING_CORRECTION',
  ] as const)(
    'getLatestCostBasis MELEWATI lot yang movement-nya sudah dibalik (%s), walau lot_date-nya lebih baru — hotfix 09 Des 2026',
    async (reversalSourceType) => {
      const productId = await createTestProduct(
        `Produk Dibalik ${reversalSourceType}`,
      );
      const recordIn = (unitCost: number, date: string) =>
        dataSource.transaction((manager) =>
          service.recordIn(
            {
              productId,
              warehouseId: storeWarehouseId,
              qtyBaseUnit: 10,
              unitCost,
              lotDate: new Date(date),
              movementDate: new Date(date),
              movementType: StockMovementType.OPENING,
              sourceType: 'OPENING_BALANCE',
              createdBy: userId,
            },
            manager,
          ),
        );

      // Lot AKTIF yang lebih lama (pengganti hasil tukar/koreksi).
      await recordIn(2906.25, '2026-09-01');
      // Lot LEBIH BARU yang dibalik — dulu mengalahkan lot aktif di atas.
      const reversed = await recordIn(2968.75, '2026-12-08');
      await dataSource.transaction((manager) =>
        service.reverseIn(reversed.id, userId, manager, {
          reversalSourceType,
        }),
      );

      const basis = await dataSource.transaction((manager) =>
        service.getLatestCostBasis(productId, manager),
      );
      expect(basis).toBe(2906.25);
    },
  );

  it('getLatestCostBasis TETAP menghitung lot terbaru yang sudah habis TERJUAL (bukan dibalik)', async () => {
    const productId = await createTestProduct('Produk Habis Terjual');
    for (const [unitCost, date] of [
      [1000, '2026-08-01'],
      [1200, '2026-08-10'],
    ] as const) {
      await dataSource.transaction((manager) =>
        service.recordIn(
          {
            productId,
            warehouseId: storeWarehouseId,
            qtyBaseUnit: 5,
            unitCost,
            lotDate: new Date(date),
            movementDate: new Date(date),
            movementType: StockMovementType.PURCHASE,
            supplierId,
            sourceType: 'PURCHASE_INVOICE',
            sourceId: null,
            createdBy: userId,
          },
          manager,
        ),
      );
    }
    // Habiskan kedua lot lewat penjualan sungguhan (FIFO).
    await dataSource.transaction((manager) =>
      service.recordOut(
        {
          productId,
          warehouseId: storeWarehouseId,
          qtyBaseUnit: 10,
          movementDate: new Date('2026-08-15'),
          movementType: StockMovementType.SALE,
          sourceType: 'SALES_INVOICE',
          sourceId: null,
          createdBy: userId,
        },
        manager,
      ),
    );

    const basis = await dataSource.transaction((manager) =>
      service.getLatestCostBasis(productId, manager),
    );
    expect(basis).toBe(1200);
  });

  describe('E2 — barang masuk menutup stok minus', () => {
    const d = (s: string) => new Date(s);

    function recordIn(
      productId: string,
      qty: number,
      unitCost: number,
      date: string,
      sourceId: string | null = null,
    ) {
      return dataSource.transaction((manager) =>
        service.recordIn(
          {
            productId,
            warehouseId: storeWarehouseId,
            qtyBaseUnit: qty,
            unitCost,
            lotDate: d(date),
            movementDate: d(date),
            movementType: StockMovementType.PURCHASE,
            supplierId,
            sourceType: 'PURCHASE_INVOICE',
            sourceId,
            createdBy: userId,
          },
          manager,
        ),
      );
    }

    function sell(productId: string, qty: number, date: string) {
      return dataSource.transaction((manager) =>
        service.recordOut(
          {
            productId,
            warehouseId: storeWarehouseId,
            qtyBaseUnit: qty,
            movementDate: d(date),
            movementType: StockMovementType.SALE,
            sourceType: 'SALES_INVOICE',
            sourceId: null,
            createdBy: userId,
          },
          manager,
        ),
      );
    }

    /** saldo, Σ sisa lot, Σ kekurangan terbuka, nilai lot. */
    async function state(productId: string) {
      const [row]: {
        balance: string;
        lots: string;
        open: string;
        lot_value: string;
      }[] = await dataSource.query(
        `SELECT
           (SELECT COALESCE(SUM(qty_base_unit),0) FROM product_stock_balance WHERE product_id=$1 AND warehouse_id=$2) AS balance,
           (SELECT COALESCE(SUM(qty_remaining),0) FROM stock_cost_lots WHERE product_id=$1 AND warehouse_id=$2) AS lots,
           (SELECT COALESCE(SUM(qty_open),0) FROM stock_shortfalls WHERE product_id=$1 AND warehouse_id=$2) AS open,
           (SELECT COALESCE(SUM(qty_remaining*unit_cost),0) FROM stock_cost_lots WHERE product_id=$1 AND warehouse_id=$2) AS lot_value`,
        [productId, storeWarehouseId],
      );
      return {
        balance: Number(row.balance),
        lots: Number(row.lots),
        open: Number(row.open),
        lotValue: Number(row.lot_value),
      };
    }

    it('pembelian sesudah stok minus menutup kekurangan dulu; sisa lot = saldo; selisih harga dilaporkan', async () => {
      const productId = await createTestProduct('E2 Netting');
      await recordIn(productId, 5, 1000, '2026-08-01');
      // 5 dari lot @1000 + 15 kekurangan @1000 (harga cadangan).
      await sell(productId, 20, '2026-08-02');
      expect(await state(productId)).toMatchObject({
        balance: -15,
        lots: 0,
        open: 15,
      });

      const movement = await recordIn(productId, 40, 1100, '2026-08-03');
      expect(movement.shortfallSettlement.qty).toBe(15);
      // 15 × (1100 − 1000) = 1500 HPP kurang dicatat.
      expect(movement.shortfallSettlement.costDifference).toBeCloseTo(1500, 4);
      expect(await state(productId)).toMatchObject({
        balance: 25,
        lots: 25,
        open: 0,
        lotValue: 27_500,
      });

      // Penjualan berikutnya memakai sisa yang benar (25), bukan 40.
      const out = await sell(productId, 25, '2026-08-04');
      expect(out.stockWarning).toBeUndefined();
      expect(out.totalCost).toBe(27_500);
    });

    it('pembelian lebih kecil dari kekurangan: tertutup sebagian, sisa kekurangan tetap terbuka', async () => {
      const productId = await createTestProduct('E2 Sebagian');
      await recordIn(productId, 1, 900, '2026-08-01');
      await sell(productId, 11, '2026-08-02'); // kurang 10 @900
      const movement = await recordIn(productId, 4, 800, '2026-08-03');
      expect(movement.shortfallSettlement.qty).toBe(4);
      expect(movement.shortfallSettlement.costDifference).toBeCloseTo(-400, 4);
      expect(await state(productId)).toMatchObject({
        balance: -6,
        lots: 0,
        open: 6,
      });
    });

    it('VOID pembelian penutup -> stok kembali minus; reverseIn tidak menganggapnya "terjual"', async () => {
      const productId = await createTestProduct('E2 Void Masuk');
      await recordIn(productId, 2, 1000, '2026-08-01');
      await sell(productId, 10, '2026-08-02'); // kurang 8
      const sourceId = randomUUID();
      const movement = await recordIn(
        productId,
        10,
        1200,
        '2026-08-03',
        sourceId,
      );
      expect(await state(productId)).toMatchObject({
        balance: 2,
        lots: 2,
        open: 0,
      });

      await dataSource.transaction(async (manager) => {
        // Revisi/VOID faktur pembelian memeriksa ini dulu — 8 yang menutup
        // stok minus BUKAN barang terjual.
        await service.assertLotsUnconsumed(
          'PURCHASE_INVOICE',
          sourceId,
          manager,
          'sudah terjual',
        );
        await service.reverseIn(movement.id, userId, manager);
      });
      expect(await state(productId)).toMatchObject({
        balance: -8,
        lots: 0,
        open: 8,
      });
    });

    it('VOID pembelian penutup DITOLAK kalau sisa lotnya sudah terjual', async () => {
      const productId = await createTestProduct('E2 Void Terjual');
      await sell(productId, 3, '2026-08-01'); // tanpa lot sama sekali, kurang 3 @0
      const movement = await recordIn(productId, 5, 1000, '2026-08-02');
      expect(movement.shortfallSettlement.costDifference).toBeCloseTo(3000, 4);
      await sell(productId, 1, '2026-08-03');
      await expect(
        dataSource.transaction((manager) =>
          service.reverseIn(movement.id, userId, manager),
        ),
      ).rejects.toThrow(/sudah terjual/);
    });

    it('VOID penjualan yang kekurangannya sudah ditutup -> barang kembali sebagai lot harga cadangan; saldo = lot', async () => {
      const productId = await createTestProduct('E2 Void Jual');
      await recordIn(productId, 2, 1000, '2026-08-01');
      const out = await sell(productId, 6, '2026-08-02'); // 2 lot + kurang 4 @1000
      await recordIn(productId, 10, 1300, '2026-08-03'); // tutup 4, sisa 6
      await dataSource.transaction((manager) =>
        service.reverseOut(out.movement.id, userId, manager),
      );
      // 6 (sisa lot @1300) + 2 (lot @1000 pulih) + 4 (lot pulih @1000 cadangan)
      expect(await state(productId)).toMatchObject({
        balance: 12,
        lots: 12,
        open: 0,
        lotValue: 6 * 1300 + 6 * 1000,
      });
    });

    it('VOID penjualan yang kekurangannya masih terbuka -> kekurangan ditutup, tidak ada lot hantu', async () => {
      const productId = await createTestProduct('E2 Void Jual Terbuka');
      await recordIn(productId, 1, 1000, '2026-08-01');
      const out = await sell(productId, 5, '2026-08-02'); // kurang 4
      await dataSource.transaction((manager) =>
        service.reverseOut(out.movement.id, userId, manager),
      );
      expect(await state(productId)).toMatchObject({
        balance: 1,
        lots: 1,
        open: 0,
      });
      const movement = await recordIn(productId, 3, 1000, '2026-08-03');
      expect(movement.shortfallSettlement.qty).toBe(0);
    });
  });

  it('formatQtyBreakdown(255, 1 DUS = 20 PCS) -> "12 DUS 15 PCS"', async () => {
    const productId = await createTestProduct('Produk Breakdown', [
      { unitName: 'DUS', qtyInBaseUnit: 20, level: 1 },
    ]);

    const breakdown = await dataSource.transaction((manager) =>
      service.formatQtyBreakdown(255, productId, manager),
    );
    expect(breakdown).toBe('12 DUS 15 PCS');
  });
});
