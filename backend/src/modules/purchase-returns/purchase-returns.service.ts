import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { AccountResolverService } from '../../core/account-resolver/account-resolver.service';
import { DocumentCounterService } from '../../core/document-counter/document-counter.service';
import { PostJournalLineDto } from '../../core/journal-poster/dto/post-journal.dto';
import { JournalPosterService } from '../../core/journal-poster/journal-poster.service';
import { PrintLockService } from '../../core/print-lock/print-lock.service';
import {
  ApplyChangesResult,
  DocumentReviseService,
} from '../../core/document-revise/document-revise.service';
import { StepUpService } from '../../core/step-up/step-up.service';
import { VoidEngineService } from '../../core/void/void.service';
import { Role } from '../../common/enums/role.enum';
import { ActionType } from '../authorization-requests/action-type.enum';
import { StockRecorderService } from '../../core/stock-recorder/stock-recorder.service';
import {
  buildPaginatedResult,
  PaginatedResult,
  resolveSortColumn,
  resolveSortDir,
} from '../../common/pagination';
import { AuthenticatedUser } from '../auth/types/jwt-payload.interface';
import { JournalEntry } from '../journal-entries/entities/journal-entry.entity';
import { PaymentInvoiceType } from '../payments/entities/payment.entity';
import { PaymentsService } from '../payments/payments.service';
import { Product } from '../products/entities/product.entity';
import { Supplier } from '../suppliers/entities/supplier.entity';
import { StockMovementType } from '../stock/entities/stock-movement.entity';
import {
  Warehouse,
  WarehouseType,
} from '../warehouses/entities/warehouse.entity';
import { CreatePurchaseReturnDto } from './dto/create-purchase-return.dto';
import { CreatePurchaseReturnLineDto } from './dto/create-purchase-return-line.dto';
import { PurchaseReturnQueryDto } from './dto/purchase-return-query.dto';
import { RevisePurchaseReturnDto } from './dto/revise-purchase-return.dto';
import { VoidPurchaseReturnDto } from './dto/void-purchase-return.dto';
import { PurchaseReturnLine } from './entities/purchase-return-line.entity';
import {
  PurchaseReturn,
  PurchaseReturnPostingStatus,
  PurchaseReturnPrintStatus,
  PurchaseReturnSettlementType,
  PurchaseReturnUnitMode,
} from './entities/purchase-return.entity';

const SORTABLE_COLUMNS = ['returnNumber', 'returnDate', 'createdAt'] as const;

export interface CreatePurchaseReturnResult {
  purchaseReturn: PurchaseReturn;
  lines: PurchaseReturnLine[];
  journalEntry: JournalEntry;
}

export type PurchaseReturnDetail = PurchaseReturn & {
  /** Faktur yang sisa tagihannya dipotong (REDUCE_INVOICE). */
  appliedInvoiceNumber: string | null;
};

export interface BadStockLotRow {
  productId: string;
  displayName: string;
  qtyAvailable: number;
  fifoNextUnitCost: number;
}

interface LineContext {
  dto: CreatePurchaseReturnLineDto;
  product: Product;
  qtyBaseUnit: number;
}

/**
 * Retur Pembelian (CLAUDE.md §3 "Bad stock" + §4 "Retur Pembelian", Hari 16)
 * — SELALU dari gudang BAD_STOCK, alur WAJIB pilih supplier dulu (lihat
 * findBadStockLots()), nilai retur DINEGOSIASIKAN (bisa beda dari harga
 * pokok FIFO). Orkestrasi satu dataSource.transaction() persis
 * PurchaseInvoicesService.create() — StockRecorderService (FIFO scoped ke
 * supplier terpilih, stok minus TIDAK diizinkan untuk retur — beda dari
 * penjualan), AccountResolverService (akun tanpa hardcode kode), dan
 * JournalPosterService.
 *
 * PR terbuka #2 (KONTEKS_REVISI §4.2): lot dari retur pelanggan (Hari 20+)
 * akan punya stock_cost_lots.supplier_id = NULL. findBadStockLots() memfilter
 * `supplier_id = :supplierId` — NULL tidak pernah match kesetaraan, jadi lot
 * ber-supplier NULL TIDAK PERNAH muncul di daftar manapun sampai klien
 * menjawab boleh/tidak diretur ke sembarang supplier. TODO eksplisit, bukan
 * ditebak.
 *
 * TIDAK memanggil PeriodLockValidatorService secara eksplisit — pola sama
 * PurchaseInvoicesService: backdate SUDAH divalidasi lewat
 * JournalPosterService.post() (memanggil periodLockValidatorService.validate()
 * di dalamnya untuk semua sourceType selain OPENING_BALANCE). Memanggilnya
 * lagi di sini akan redundan. Beda dengan WarehouseMutationsService yang
 * WAJIB memanggilnya eksplisit karena cabang titipan & transfer sama-sama
 * TIDAK PERNAH memanggil JournalPosterService (tanpa jurnal).
 */
@Injectable()
export class PurchaseReturnsService {
  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    @InjectRepository(PurchaseReturn)
    private readonly purchaseReturnsRepository: Repository<PurchaseReturn>,
    @InjectRepository(Warehouse)
    private readonly warehousesRepository: Repository<Warehouse>,
    private readonly documentCounterService: DocumentCounterService,
    private readonly stockRecorderService: StockRecorderService,
    private readonly journalPosterService: JournalPosterService,
    private readonly accountResolverService: AccountResolverService,
    private readonly printLockService: PrintLockService,
    private readonly voidEngineService: VoidEngineService,
    private readonly stepUpService: StepUpService,
    private readonly documentReviseService: DocumentReviseService,
    private readonly paymentsService: PaymentsService,
  ) {}

  async create(
    dto: CreatePurchaseReturnDto,
    user: AuthenticatedUser,
  ): Promise<CreatePurchaseReturnResult> {
    this.validateSettlement(dto);
    const returnDate = parseDateOnly(dto.returnDate);

    return this.dataSource.transaction(async (manager) => {
      const supplier = await manager.findOne(Supplier, {
        where: { id: dto.supplierId },
      });
      if (!supplier) {
        throw new BadRequestException(
          `Supplier ${dto.supplierId} tidak ditemukan.`,
        );
      }

      const badStockWarehouse = await this.resolveBadStockWarehouse(manager);
      const lineContexts = await this.resolveLineContexts(
        dto.lines,
        dto.unitMode,
        manager,
      );

      if (dto.settlementType === PurchaseReturnSettlementType.CASH) {
        await this.accountResolverService.assertAccountHasFlag(
          dto.cashAccountId!,
          'is_cash_account',
          'Kas/Bank',
          manager,
        );
      }
      await this.assertAppliedInvoice(dto, manager);

      const returnNumber = await this.documentCounterService.getNextNumber(
        'PURCHASE_RETURN',
        returnDate,
        manager,
      );

      const purchaseReturn = await manager.save(
        PurchaseReturn,
        manager.create(PurchaseReturn, {
          returnNumber,
          supplierId: supplier.id,
          returnDate: toDateOnlyString(returnDate),
          unitMode: dto.unitMode,
          settlementType: dto.settlementType,
          cashAccountId: dto.cashAccountId ?? null,
          appliedInvoiceId: dto.appliedInvoiceId ?? null,
          subtotalAgreedAmount: '0.00',
          totalCostBasis: '0.00',
          differenceAmount: '0.00',
          postingStatus: PurchaseReturnPostingStatus.POSTED,
          printStatus: PurchaseReturnPrintStatus.NOT_PRINTED,
          notes: dto.notes ?? null,
          createdBy: user.sub,
        }),
      );

      const { savedLines, journalLines } = await this.postLinesAndBuildJournal({
        purchaseReturnId: purchaseReturn.id,
        returnNumber,
        returnDate,
        dto,
        lineContexts,
        badStockWarehouseId: badStockWarehouse.id,
        userId: user.sub,
        manager,
      });

      const journalEntry = await this.journalPosterService.post(
        {
          entryDate: returnDate,
          description: `Retur Pembelian ${returnNumber}`,
          sourceType: 'PURCHASE_RETURN',
          sourceId: purchaseReturn.id,
          createdBy: user.sub,
          lines: journalLines,
        },
        manager,
      );

      const finalReturn = await manager.findOne(PurchaseReturn, {
        where: { id: purchaseReturn.id },
      });

      return {
        purchaseReturn: finalReturn!,
        lines: savedLines,
        journalEntry,
      };
    });
  }

  /**
   * Inti posting retur pembelian — dipakai create() DAN reviseReturn()
   * (need_fixing.md #19). recordOut FIFO dari BAD_STOCK (scoped supplier,
   * stok minus ditolak), baris, total header, dan MENGEMBALIKAN baris jurnal
   * (tidak memposting) supaya revisi bisa lewat DocumentReviseService.
   */
  private async postLinesAndBuildJournal(params: {
    purchaseReturnId: string;
    returnNumber: string;
    returnDate: Date;
    dto: CreatePurchaseReturnDto;
    lineContexts: LineContext[];
    badStockWarehouseId: string;
    userId: string;
    manager: EntityManager;
  }): Promise<{
    savedLines: PurchaseReturnLine[];
    journalLines: PostJournalLineDto[];
  }> {
    const {
      purchaseReturnId,
      returnNumber,
      returnDate,
      dto,
      lineContexts,
      badStockWarehouseId,
      userId,
      manager,
    } = params;
    const savedLines: PurchaseReturnLine[] = [];
    let totalAgreedCents = 0;
    let totalCostBasisCents = 0;

    for (let i = 0; i < lineContexts.length; i++) {
      const ctx = lineContexts[i];

      // Stok minus TIDAK diizinkan untuk retur pembelian (beda dari §2.8
      // yang berlaku untuk penjualan) — barang yang diretur wajib benar-
      // benar ada di BAD_STOCK milik supplier ini.
      const recordOutResult = await this.stockRecorderService.recordOut(
        {
          productId: ctx.product.id,
          warehouseId: badStockWarehouseId,
          qtyBaseUnit: ctx.qtyBaseUnit,
          movementDate: returnDate,
          movementType: StockMovementType.RETURN_OUT,
          sourceType: 'PURCHASE_RETURN',
          sourceId: purchaseReturnId,
          createdBy: userId,
          supplierId: dto.supplierId,
          disallowNegativeStock: true,
        },
        manager,
      );

      // agreedAmount (total baris) menang atas harga satuan x qty kalau
      // diisi — nilai yang benar-benar disepakati dengan supplier.
      const agreedAmountCents =
        ctx.dto.agreedAmount !== undefined && ctx.dto.agreedAmount !== null
          ? toCents(ctx.dto.agreedAmount)
          : toCents(ctx.dto.qtyInput * ctx.dto.agreedUnitPrice);
      const agreedUnitPrice =
        ctx.dto.agreedAmount !== undefined && ctx.dto.agreedAmount !== null
          ? fromCents(agreedAmountCents) / ctx.dto.qtyInput
          : ctx.dto.agreedUnitPrice;
      const costBasisCents = toCents(recordOutResult.totalCost);
      totalAgreedCents += agreedAmountCents;
      totalCostBasisCents += costBasisCents;

      const line = await manager.save(
        PurchaseReturnLine,
        manager.create(PurchaseReturnLine, {
          purchaseReturnId: purchaseReturnId,
          lineOrder: i + 1,
          productId: ctx.product.id,
          qtyInput: ctx.dto.qtyInput.toFixed(4),
          qtyBaseUnit: ctx.qtyBaseUnit.toFixed(4),
          agreedUnitPrice: agreedUnitPrice.toFixed(2),
          agreedAmount: fromCents(agreedAmountCents).toFixed(2),
          costBasisUnitCost: (
            recordOutResult.totalCost / ctx.qtyBaseUnit
          ).toFixed(4),
          costBasisAmount: fromCents(costBasisCents).toFixed(2),
          stockMovementId: recordOutResult.movement.id,
        }),
      );
      savedLines.push(line);
    }

    if (dto.appliedInvoiceId) {
      await this.assertWithinAppliedOutstanding(
        purchaseReturnId,
        dto.appliedInvoiceId,
        totalAgreedCents,
        manager,
      );
    }

    const diffCents = totalAgreedCents - totalCostBasisCents;

    await manager.update(PurchaseReturn, purchaseReturnId, {
      subtotalAgreedAmount: fromCents(totalAgreedCents).toFixed(2),
      totalCostBasis: fromCents(totalCostBasisCents).toFixed(2),
      differenceAmount: fromCents(diffCents).toFixed(2),
    });

    // --- Jurnal: Hutang/Kas (D) / Persediaan (K) / [Selisih Retur (K/D)] -
    const inventoryAccountId =
      await this.accountResolverService.resolveSingleActive(
        'is_inventory_account = true',
        'Persediaan',
        manager,
      );
    const debitAccountId =
      dto.settlementType === PurchaseReturnSettlementType.CASH
        ? dto.cashAccountId!
        : await this.accountResolverService.resolveSingleActive(
            'is_payable_account = true',
            'Hutang Usaha',
            manager,
          );

    const journalLines: PostJournalLineDto[] = [
      {
        accountId: debitAccountId,
        debit: fromCents(totalAgreedCents),
        credit: 0,
        description: `Retur Pembelian ${returnNumber}`,
      },
      {
        accountId: inventoryAccountId,
        debit: 0,
        credit: fromCents(totalCostBasisCents),
        description: `Persediaan dari retur pembelian ${returnNumber}`,
      },
    ];

    if (diffCents !== 0) {
      const diffAccountId =
        await this.accountResolverService.resolveSingleActive(
          'is_purchase_return_diff_account = true',
          'Selisih Retur Pembelian',
          manager,
        );
      journalLines.push({
        accountId: diffAccountId,
        debit: diffCents < 0 ? fromCents(-diffCents) : 0,
        credit: diffCents > 0 ? fromCents(diffCents) : 0,
        description: `Selisih retur pembelian ${returnNumber}`,
      });
    }

    return { savedLines, journalLines };
  }

  async findAll(
    query: PurchaseReturnQueryDto,
  ): Promise<PaginatedResult<PurchaseReturn>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const sortColumn = resolveSortColumn(
      query.sortBy,
      SORTABLE_COLUMNS,
      'returnDate',
    );
    const sortDir = resolveSortDir(query.sortDir);

    const qb = this.purchaseReturnsRepository.createQueryBuilder('ret');
    if (query.search) {
      qb.andWhere('ret.returnNumber ILIKE :search', {
        search: `%${query.search}%`,
      });
    }
    if (query.supplierId) {
      qb.andWhere('ret.supplierId = :supplierId', {
        supplierId: query.supplierId,
      });
    }

    qb.orderBy(`ret.${sortColumn}`, sortDir)
      .skip((page - 1) * limit)
      .take(limit);

    const [data, total] = await qb.getManyAndCount();
    return buildPaginatedResult(data, total, page, limit);
  }

  async findOne(id: string): Promise<PurchaseReturnDetail> {
    const purchaseReturn = await this.purchaseReturnsRepository.findOne({
      where: { id },
      relations: { lines: true },
    });
    if (!purchaseReturn) {
      throw new BadRequestException('Retur pembelian tidak ditemukan.');
    }
    return Object.assign(purchaseReturn, {
      appliedInvoiceNumber: purchaseReturn.appliedInvoiceId
        ? await this.readInvoiceNumber(
            purchaseReturn.appliedInvoiceId,
            this.dataSource.manager,
          )
        : null,
    });
  }

  /**
   * VOID Retur Pembelian (need_fixing.md #19) — dua gerbang independen
   * persis Faktur Penjualan (UNLOCK_PRINT kalau PRINTED + VOID_DOCUMENT
   * OPERATOR). Jurnal dibalik bertanggal hari ini; barang dikembalikan ke
   * lot BAD_STOCK asal (reverseOut).
   */
  async voidReturn(
    id: string,
    dto: VoidPurchaseReturnDto,
    user: AuthenticatedUser,
    authorizationRequestId: string | undefined,
    voidAuthorizationRequestId?: string,
  ): Promise<PurchaseReturn> {
    const existing = await this.findOne(id);
    const unlockReason = dto.unlockReason ?? dto.reasonNote;

    await this.printLockService.preflight({
      table: 'purchase_returns',
      sourceType: 'PURCHASE_RETURN',
      documentId: id,
      documentLabel: existing.returnNumber,
      intent: 'VOID',
      reason: unlockReason,
      user,
      authorizationRequestId,
    });

    const needsVoidApproval = user.role === Role.OPERATOR;
    const voidPayload = { sourceType: 'PURCHASE_RETURN', sourceId: id };
    const voidContextSummary = `VOID retur pembelian ${existing.returnNumber}: ${dto.reasonNote}`;
    if (needsVoidApproval && !voidAuthorizationRequestId) {
      await this.stepUpService.requireApproval({
        user,
        actionType: ActionType.VOID_DOCUMENT,
        payload: voidPayload,
        contextSummary: voidContextSummary,
      });
    }

    await this.dataSource.transaction(async (manager) => {
      await this.printLockService.consume({
        table: 'purchase_returns',
        sourceType: 'PURCHASE_RETURN',
        documentId: id,
        documentLabel: existing.returnNumber,
        intent: 'VOID',
        reason: unlockReason,
        user,
        authorizationRequestId,
        manager,
      });
      if (needsVoidApproval) {
        await this.stepUpService.requireApproval({
          user,
          actionType: ActionType.VOID_DOCUMENT,
          payload: voidPayload,
          contextSummary: voidContextSummary,
          authorizationRequestId: voidAuthorizationRequestId,
          manager,
        });
      }
      await this.voidEngineService.voidDocument({
        sourceType: 'PURCHASE_RETURN',
        sourceId: id,
        reasonCode: dto.reasonCode,
        reasonNote: dto.reasonNote,
        userId: user.sub,
        manager,
      });
    });

    return this.findOne(id);
  }

  /**
   * Revisi-di-tempat Retur Pembelian (need_fixing.md #19, pola §2.16a).
   * Supplier TIDAK bisa diganti (FIFO BAD_STOCK di-scope per supplier —
   * retur ke supplier lain = dokumen lain: VOID + retur baru). Baris, qty,
   * satuan, nilai, tanggal, penyelesaian boleh dikoreksi.
   */
  async reviseReturn(
    id: string,
    dto: RevisePurchaseReturnDto,
    user: AuthenticatedUser,
    authorizationRequestId: string | undefined,
  ): Promise<PurchaseReturn> {
    const existing = await this.findOne(id);
    if (existing.postingStatus === PurchaseReturnPostingStatus.VOIDED) {
      throw new BadRequestException(
        'Retur ini sudah VOID, tidak bisa direvisi.',
      );
    }
    if (dto.supplierId !== existing.supplierId) {
      throw new BadRequestException(
        'Supplier retur tidak bisa diganti — VOID retur ini lalu buat retur baru ke supplier yang benar.',
      );
    }
    this.validateSettlement(dto);

    await this.printLockService.preflight({
      table: 'purchase_returns',
      sourceType: 'PURCHASE_RETURN',
      documentId: id,
      documentLabel: existing.returnNumber,
      intent: 'EDIT',
      reason: dto.reason,
      user,
      authorizationRequestId,
    });

    await this.dataSource.transaction(async (manager) => {
      await this.printLockService.consume({
        table: 'purchase_returns',
        sourceType: 'PURCHASE_RETURN',
        documentId: id,
        documentLabel: existing.returnNumber,
        intent: 'EDIT',
        reason: dto.reason,
        user,
        authorizationRequestId,
        manager,
      });
      const wasPrinted =
        existing.printStatus === PurchaseReturnPrintStatus.PRINTED;

      const badStockWarehouse = await this.resolveBadStockWarehouse(manager);
      const lineContexts = await this.resolveLineContexts(
        dto.lines,
        dto.unitMode,
        manager,
      );
      if (dto.settlementType === PurchaseReturnSettlementType.CASH) {
        await this.accountResolverService.assertAccountHasFlag(
          dto.cashAccountId!,
          'is_cash_account',
          'Kas/Bank',
          manager,
        );
      }
      await this.assertAppliedInvoice(dto, manager);
      const newReturnDate = parseDateOnly(dto.returnDate);

      await this.documentReviseService.revise({
        sourceType: 'PURCHASE_RETURN',
        sourceId: id,
        originalDate: parseDateOnly(existing.returnDate),
        userId: user.sub,
        manager,
        reversalDescription: `Pembalik revisi retur pembelian ${existing.returnNumber}`,
        applyChanges: async (m): Promise<ApplyChangesResult> => {
          await m.update(PurchaseReturn, id, {
            returnDate: toDateOnlyString(newReturnDate),
            unitMode: dto.unitMode,
            settlementType: dto.settlementType,
            cashAccountId: dto.cashAccountId ?? null,
            appliedInvoiceId: dto.appliedInvoiceId ?? null,
            notes: dto.notes ?? null,
          });
          await m.delete(PurchaseReturnLine, { purchaseReturnId: id });
          const { journalLines } = await this.postLinesAndBuildJournal({
            purchaseReturnId: id,
            returnNumber: existing.returnNumber,
            returnDate: newReturnDate,
            dto,
            lineContexts,
            badStockWarehouseId: badStockWarehouse.id,
            userId: user.sub,
            manager: m,
          });
          return {
            repostDate: newReturnDate,
            journalDescription: `Retur Pembelian ${existing.returnNumber} (revisi)`,
            journalLines,
          };
        },
      });

      if (!wasPrinted) {
        await manager.increment(PurchaseReturn, { id }, 'revisionNumber', 1);
      }
    });

    return this.findOne(id);
  }

  /**
   * Cetak ulang identik — bebas, tanpa izin (CLAUDE.md §2.16). print_count
   * masuk audit_logs lewat @Audit('PRINT', ...) di controller.
   */
  async registerPrint(id: string): Promise<PurchaseReturn> {
    await this.printLockService.registerPrint({
      table: 'purchase_returns',
      sourceType: 'PURCHASE_RETURN',
      documentId: id,
    });
    return this.findOne(id);
  }

  /**
   * Alur WAJIB "pilih supplier dulu" (CLAUDE.md §3 "Bad stock") — daftar BS
   * disaring ke produk yang pernah dibeli dari supplier itu, TIDAK menunjuk
   * faktur pembelian asal.
   *
   * `fifoNextUnitCost` = unit_cost lot TERTUA (lot_date ASC) per produk —
   * BUKAN rata-rata — karena itulah harga pokok yang akan sungguh terpakai
   * untuk unit PERTAMA yang diretur (StockRecorderService.recordOut()
   * mengonsumsi FIFO urut lot_date tertua, sama seperti di seluruh
   * codebase ini). Ini murni REFERENSI untuk operator saat menegosiasikan
   * `agreedUnitPrice` (CLAUDE.md §4 "Retur Pembelian") — nilai retur
   * sungguhan boleh beda, itu justru yang membentuk `Selisih Retur
   * Pembelian`. Kalau qty yang diretur melebihi qty lot tertua itu,
   * `costBasisAmount` final (dihitung di create()) akan mencampur lot
   * berikutnya dan bisa beda dari referensi ini — disengaja, bukan bug.
   */
  async findBadStockLots(supplierId: string): Promise<BadStockLotRow[]> {
    const badStockWarehouse = await this.resolveBadStockWarehouse();
    const rows: {
      product_id: string;
      qty_available: string;
      fifo_next_unit_cost: string;
    }[] = await this.dataSource.query(
      `SELECT product_id,
              SUM(qty_remaining) AS qty_available,
              (array_agg(unit_cost ORDER BY lot_date ASC, seq ASC))[1] AS fifo_next_unit_cost
       FROM stock_cost_lots
       WHERE warehouse_id = $1 AND supplier_id = $2 AND qty_remaining > 0
       GROUP BY product_id`,
      [badStockWarehouse.id, supplierId],
    );
    if (rows.length === 0) {
      return [];
    }
    const products = await this.dataSource.manager.find(Product, {
      where: rows.map((row) => ({ id: row.product_id })),
    });
    const productById = new Map(products.map((p) => [p.id, p]));
    return rows.map((row) => ({
      productId: row.product_id,
      displayName:
        productById.get(row.product_id)?.displayName ?? row.product_id,
      qtyAvailable: Number(row.qty_available),
      fifoNextUnitCost: Number(row.fifo_next_unit_cost),
    }));
  }

  // --- Helper --------------------------------------------------------------

  private validateSettlement(dto: CreatePurchaseReturnDto): void {
    const isCash = dto.settlementType === PurchaseReturnSettlementType.CASH;
    if (isCash && !dto.cashAccountId) {
      throw new BadRequestException(
        'cashAccountId wajib diisi untuk settlementType CASH.',
      );
    }
    if (!isCash && dto.cashAccountId) {
      throw new BadRequestException(
        'cashAccountId wajib kosong untuk settlementType REDUCE_INVOICE.',
      );
    }
    if (isCash && dto.appliedInvoiceId) {
      throw new BadRequestException(
        'Faktur yang dipotong wajib kosong untuk penyelesaian Tunai.',
      );
    }
    if (!isCash && !dto.appliedInvoiceId) {
      throw new BadRequestException(
        'Pilih faktur pembelian yang dipotong ("Dipotongkan ke Faktur"), atau pilih penyelesaian Tunai.',
      );
    }
  }

  /** Faktur yang dipotong wajib masih berlaku dan milik supplier yang sama. */
  private async assertAppliedInvoice(
    dto: CreatePurchaseReturnDto,
    manager: EntityManager,
  ): Promise<void> {
    if (!dto.appliedInvoiceId) return;
    const rows: { supplier_id: string; posting_status: string }[] =
      await manager.query(
        `SELECT supplier_id, posting_status FROM purchase_invoices WHERE id = $1`,
        [dto.appliedInvoiceId],
      );
    if (rows.length === 0) {
      throw new BadRequestException('Faktur yang dipotong tidak ditemukan.');
    }
    if (rows[0].posting_status !== 'POSTED') {
      throw new BadRequestException('Faktur yang dipotong sudah VOID.');
    }
    if (rows[0].supplier_id !== dto.supplierId) {
      throw new BadRequestException(
        'Faktur yang dipotong harus milik supplier yang sama dengan retur ini.',
      );
    }
  }

  /**
   * Nilai retur tidak boleh melebihi sisa tagihan faktur yang dipotong —
   * "sisa faktur" dari PaymentsService (satu logika semua modul, terkunci
   * FOR UPDATE). Saat revisi, header masih memuat total LAMA dan sudah
   * menunjuk faktur ini, jadi nilainya sendiri ditambahkan kembali.
   */
  private async assertWithinAppliedOutstanding(
    purchaseReturnId: string,
    appliedInvoiceId: string,
    totalAgreedCents: number,
    manager: EntityManager,
  ): Promise<void> {
    const { outstandingCents } =
      await this.paymentsService.lockInvoiceAndGetOutstandingCents(
        PaymentInvoiceType.PURCHASE,
        appliedInvoiceId,
        manager,
      );
    const ownRows: { subtotal_agreed_amount: string }[] = await manager.query(
      `SELECT subtotal_agreed_amount FROM purchase_returns WHERE id = $1`,
      [purchaseReturnId],
    );
    const availableCents =
      outstandingCents +
      toCents(Number(ownRows[0]?.subtotal_agreed_amount ?? 0));
    if (totalAgreedCents > availableCents) {
      const invoiceNumber = await this.readInvoiceNumber(
        appliedInvoiceId,
        manager,
      );
      throw new BadRequestException(
        `Nilai retur Rp ${fromCents(totalAgreedCents).toLocaleString('id-ID')} melebihi sisa tagihan faktur ${invoiceNumber ?? ''} (sisa Rp ${fromCents(Math.max(availableCents, 0)).toLocaleString('id-ID')}). Pilih faktur lain, atau selesaikan Tunai.`,
      );
    }
  }

  private async readInvoiceNumber(
    invoiceId: string,
    manager: EntityManager,
  ): Promise<string | null> {
    const rows: { invoice_number: string }[] = await manager.query(
      `SELECT invoice_number FROM purchase_invoices WHERE id = $1`,
      [invoiceId],
    );
    return rows[0]?.invoice_number ?? null;
  }

  private async resolveLineContexts(
    lines: CreatePurchaseReturnLineDto[],
    unitMode: PurchaseReturnUnitMode,
    manager: EntityManager,
  ): Promise<LineContext[]> {
    const contexts: LineContext[] = [];
    for (const lineDto of lines) {
      const product = await manager.findOne(Product, {
        where: { id: lineDto.productId },
        relations: { unitConversions: true },
      });
      if (!product) {
        throw new BadRequestException(
          `Produk ${lineDto.productId} tidak ditemukan.`,
        );
      }
      const qtyBaseUnit = this.resolveQtyBaseUnit(
        product,
        unitMode,
        lineDto.qtyInput,
      );
      contexts.push({ dto: lineDto, product, qtyBaseUnit });
    }
    return contexts;
  }

  /**
   * unitMode dikunci di header (keputusan desain #1, CLAUDE.md §3) — tidak
   * ada unitId per baris. KECIL = base unit langsung. BESAR = satuan besar
   * produk, WAJIB tepat satu baris terdaftar di product_unit_conversions
   * (pola sama AccountResolverService.resolveSingleActive's "count harus
   * tepat 1") — TIDAK PERNAH diam-diam pakai yang pertama kalau ada lebih
   * dari satu, konsisten resolveConversionFactor() di
   * purchase-invoices.service.ts yang juga menolak eksplisit alih-alih
   * menebak.
   */
  private resolveQtyBaseUnit(
    product: Product,
    unitMode: PurchaseReturnUnitMode,
    qtyInput: number,
  ): number {
    if (unitMode === PurchaseReturnUnitMode.KECIL) {
      return roundTo(qtyInput, 4);
    }
    const conversions = product.unitConversions ?? [];
    if (conversions.length === 0) {
      throw new BadRequestException(
        `Produk ${product.displayName} tidak punya satuan besar terdaftar — pakai mode KECIL untuk produk ini.`,
      );
    }
    if (conversions.length > 1) {
      throw new BadRequestException(
        `Produk ${product.displayName} punya lebih dari satu satuan besar terdaftar — data tidak sesuai konvensi 1 produk 1 satuan besar, periksa master produk.`,
      );
    }
    return roundTo(qtyInput * Number(conversions[0].qtyInBaseUnit), 4);
  }

  // Retur pembelian selalu dari BAD_STOCK (CLAUDE.md §3 "Bad stock") — pola
  // resolve sama resolveStoreWarehouse() di purchase-invoices.service.ts.
  private async resolveBadStockWarehouse(
    manager?: EntityManager,
  ): Promise<Warehouse> {
    const runner = manager
      ? manager.getRepository(Warehouse)
      : this.warehousesRepository;
    const defaultBadStock = await runner.findOne({
      where: {
        warehouseType: WarehouseType.BAD_STOCK,
        isDefault: true,
        isActive: true,
      },
    });
    if (defaultBadStock) {
      return defaultBadStock;
    }
    const anyBadStock = await runner.findOne({
      where: { warehouseType: WarehouseType.BAD_STOCK, isActive: true },
    });
    if (!anyBadStock) {
      throw new BadRequestException(
        'Gudang BAD_STOCK aktif tidak ditemukan — periksa data gudang sebelum membuat retur pembelian.',
      );
    }
    return anyBadStock;
  }
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function toCents(value: number): number {
  return Math.round(value * 100);
}

function fromCents(cents: number): number {
  return cents / 100;
}

function parseDateOnly(value: string): Date {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

function toDateOnlyString(date: Date): string {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}
