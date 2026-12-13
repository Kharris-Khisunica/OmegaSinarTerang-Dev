import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AccountResolverService } from '../../core/account-resolver/account-resolver.service';
import { DocumentCounterService } from '../../core/document-counter/document-counter.service';
import { JournalPosterService } from '../../core/journal-poster/journal-poster.service';
import { PrintLockService } from '../../core/print-lock/print-lock.service';
import { ArAccountResolverService } from '../../core/receivables/ar-account-resolver.service';
import { StepUpService } from '../../core/step-up/step-up.service';
import { VoidEngineService } from '../../core/void/void.service';
import { Role } from '../../common/enums/role.enum';
import {
  buildPaginatedResult,
  PaginatedResult,
  resolveSortColumn,
  resolveSortDir,
} from '../../common/pagination';
import { ActionType } from '../authorization-requests/action-type.enum';
import { AuthenticatedUser } from '../auth/types/jwt-payload.interface';
import { Customer } from '../customers/entities/customer.entity';
import { JournalEntry } from '../journal-entries/entities/journal-entry.entity';
import { PaymentInvoiceType } from '../payments/entities/payment.entity';
import { PaymentsService } from '../payments/payments.service';
import { Supplier } from '../suppliers/entities/supplier.entity';
import { CompensationQueryDto } from './dto/compensation-query.dto';
import { CreateCompensationDto } from './dto/create-compensation.dto';
import { VoidCompensationDto } from './dto/void-compensation.dto';
import { CompensationLine } from './entities/compensation-line.entity';
import {
  Compensation,
  CompensationPostingStatus,
  CompensationPrintStatus,
} from './entities/compensation.entity';

const SORTABLE_COLUMNS = [
  'compensationNumber',
  'compensationDate',
  'createdAt',
] as const;
const SORT_COLUMN_SQL: Record<(typeof SORTABLE_COLUMNS)[number], string> = {
  compensationNumber: 'c.compensation_number',
  compensationDate: 'c.compensation_date',
  createdAt: 'c.created_at',
};

export interface CompensationLineRow {
  id: string;
  lineOrder: number;
  invoiceType: PaymentInvoiceType;
  invoiceId: string;
  invoiceNumber: string;
  invoiceDate: string;
  invoiceTotal: number;
  amount: number;
}

export interface CompensationRow {
  id: string;
  compensationNumber: string;
  compensationDate: string;
  customerId: string;
  customerName: string;
  supplierId: string;
  supplierName: string;
  amount: number;
  notes: string | null;
  postingStatus: CompensationPostingStatus;
  printStatus: CompensationPrintStatus;
  printCount: number;
  printedAt: string | null;
  revisionNumber: number;
  voidReasonCode: string | null;
  voidReasonNote: string | null;
  createdAt: string;
  createdByName: string | null;
}

export interface CompensationDetail extends CompensationRow {
  lines: CompensationLineRow[];
}

interface RowSql {
  id: string;
  compensation_number: string;
  compensation_date: string;
  customer_id: string;
  customer_name: string;
  supplier_id: string;
  supplier_name: string;
  amount: string;
  notes: string | null;
  posting_status: CompensationPostingStatus;
  print_status: CompensationPrintStatus;
  print_count: number;
  printed_at: string | null;
  revision_number: number;
  void_reason_code: string | null;
  void_reason_note: string | null;
  created_at: string;
  created_by_name: string | null;
}

export interface CreateCompensationResult {
  compensation: CompensationDetail;
  journalEntry: JournalEntry;
}

/**
 * Kompensasi Hutang-Piutang, dokumen KP (12 Des 2026, feedback testing
 * 10 Des #5 — keputusan user, belum dikonfirmasi ulang ke klien, pola sama
 * Payment §2.12).
 *
 * Kasus lapangan: toko membeli 100 jt dari Bapak A, Bapak A membeli 70 jt
 * dari toko -> toko cukup membayar 30 jt. Jual-beli TETAP dicatat lewat
 * Faktur Pembelian & Faktur Penjualan biasa (stok, FIFO, HPP, PPN masukan
 * tidak tersentuh dokumen ini). Dokumen ini hanya menyaling-hapuskan uang:
 *
 *   Hutang Usaha            (D) amount
 *       Piutang pelanggan       (K) amount   ← customer_id, akun lewat
 *                                              ArAccountResolverService
 *                                              (tempat ke-7 §3 "Pelanggan")
 *
 * Sisa hutang dibayar lewat Pengeluaran Kas biasa; kelebihan piutang
 * ditagih lewat Penerimaan Kas biasa — keduanya membaca sisa faktur dari
 * PaymentsService.getAlreadyReducedCents(), yang ikut menghitung baris KP.
 *
 * Tidak ada revisi-di-tempat: salah input = VOID (jurnal pembalik
 * bertanggal hari ini, §2.2) + dokumen baru. Ikut kunci cetak §2.16.
 * Backdate divalidasi JournalPosterService (PeriodLockValidator, 2 hari).
 */
@Injectable()
export class CompensationsService {
  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly accountResolverService: AccountResolverService,
    private readonly arAccountResolverService: ArAccountResolverService,
    private readonly documentCounterService: DocumentCounterService,
    private readonly journalPosterService: JournalPosterService,
    private readonly paymentsService: PaymentsService,
    private readonly printLockService: PrintLockService,
    private readonly stepUpService: StepUpService,
    private readonly voidEngineService: VoidEngineService,
  ) {}

  async create(
    dto: CreateCompensationDto,
    user: AuthenticatedUser,
  ): Promise<CreateCompensationResult> {
    const salesLines = dto.lines.filter(
      (l) => l.invoiceType === PaymentInvoiceType.SALES,
    );
    const purchaseLines = dto.lines.filter(
      (l) => l.invoiceType === PaymentInvoiceType.PURCHASE,
    );
    if (salesLines.length === 0 || purchaseLines.length === 0) {
      throw new BadRequestException(
        'Kompensasi wajib memuat minimal satu faktur penjualan dan satu faktur pembelian.',
      );
    }
    const seen = new Set<string>();
    for (const line of dto.lines) {
      const key = `${line.invoiceType}:${line.invoiceId}`;
      if (seen.has(key)) {
        throw new BadRequestException(
          'Faktur yang sama tidak boleh muncul dua kali dalam satu kompensasi.',
        );
      }
      seen.add(key);
    }
    const salesCents = salesLines.reduce((s, l) => s + toCents(l.amount), 0);
    const purchaseCents = purchaseLines.reduce(
      (s, l) => s + toCents(l.amount),
      0,
    );
    if (salesCents !== purchaseCents) {
      throw new BadRequestException(
        `Total piutang yang dikompensasi (Rp ${fromCents(salesCents).toLocaleString('id-ID')}) harus sama dengan total hutang yang dikompensasi (Rp ${fromCents(purchaseCents).toLocaleString('id-ID')}).`,
      );
    }
    const compensationDate = parseDateOnly(dto.compensationDate);

    const compensationId = await this.dataSource.transaction(
      async (manager) => {
        const customer = await manager.findOne(Customer, {
          where: { id: dto.customerId },
        });
        if (!customer) {
          throw new BadRequestException('Pelanggan tidak ditemukan.');
        }
        const supplier = await manager.findOne(Supplier, {
          where: { id: dto.supplierId },
        });
        if (!supplier) {
          throw new BadRequestException('Supplier tidak ditemukan.');
        }

        // Validasi pemilik faktur + sisa tagihan TERKUNCI (FOR UPDATE di
        // dalam lockInvoiceAndGetOutstandingCents) — pola Payment confirm().
        for (const line of dto.lines) {
          const isSales = line.invoiceType === PaymentInvoiceType.SALES;
          const ownerRows: { party_id: string; invoice_number: string }[] =
            await manager.query(
              isSales
                ? `SELECT customer_id AS party_id, invoice_number FROM sales_invoices WHERE id = $1`
                : `SELECT supplier_id AS party_id, invoice_number FROM purchase_invoices WHERE id = $1`,
              [line.invoiceId],
            );
          if (ownerRows.length === 0) {
            throw new BadRequestException('Faktur tidak ditemukan.');
          }
          const { party_id: partyId, invoice_number: invoiceNumber } =
            ownerRows[0];
          if (isSales && partyId !== customer.id) {
            throw new BadRequestException(
              `Faktur penjualan ${invoiceNumber} bukan milik pelanggan ${customer.name}.`,
            );
          }
          if (!isSales && partyId !== supplier.id) {
            throw new BadRequestException(
              `Faktur pembelian ${invoiceNumber} bukan milik supplier ${supplier.name}.`,
            );
          }
          const { outstandingCents } =
            await this.paymentsService.lockInvoiceAndGetOutstandingCents(
              line.invoiceType,
              line.invoiceId,
              manager,
            );
          if (toCents(line.amount) > outstandingCents) {
            throw new BadRequestException(
              `Nilai kompensasi faktur ${invoiceNumber} melebihi sisa tagihannya (sisa Rp ${fromCents(Math.max(outstandingCents, 0)).toLocaleString('id-ID')}).`,
            );
          }
        }

        const compensationNumber =
          await this.documentCounterService.getNextNumber(
            'COMPENSATION',
            compensationDate,
            manager,
          );
        const amount = fromCents(salesCents);
        const saved = await manager.save(
          Compensation,
          manager.create(Compensation, {
            compensationNumber,
            compensationDate: dto.compensationDate,
            customerId: customer.id,
            supplierId: supplier.id,
            amount: amount.toFixed(2),
            notes: dto.notes ?? null,
            createdBy: user.sub,
          }),
        );
        // Urutan baris: penjualan dulu, lalu pembelian — urutan tampil di
        // layar & cetak.
        const ordered = [...salesLines, ...purchaseLines];
        await manager.save(
          CompensationLine,
          ordered.map((line, i) =>
            manager.create(CompensationLine, {
              compensationId: saved.id,
              lineOrder: i + 1,
              invoiceType: line.invoiceType,
              invoiceId: line.invoiceId,
              amount: line.amount.toFixed(2),
            }),
          ),
        );

        const apAccountId =
          await this.accountResolverService.resolveSingleActive(
            'is_payable_account = true',
            'Hutang Usaha',
            manager,
          );
        const arAccountId = await this.arAccountResolverService.resolve(
          customer,
          manager,
        );
        const description = `Kompensasi ${compensationNumber} — ${supplier.name} / ${customer.name}${dto.notes ? ` — ${dto.notes}` : ''}`;
        await this.journalPosterService.post(
          {
            entryDate: compensationDate,
            description,
            sourceType: 'COMPENSATION',
            sourceId: saved.id,
            createdBy: user.sub,
            lines: [
              {
                accountId: apAccountId,
                debit: amount,
                credit: 0,
                description: `Hutang ke ${supplier.name} dikompensasi ${compensationNumber}`,
              },
              {
                accountId: arAccountId,
                debit: 0,
                credit: amount,
                description: `Piutang ${customer.name} dikompensasi ${compensationNumber}`,
                customerId: customer.id,
              },
            ],
          },
          manager,
        );
        return saved.id;
      },
    );

    const journalEntry = await this.dataSource.manager.findOneOrFail(
      JournalEntry,
      { where: { sourceType: 'COMPENSATION', sourceId: compensationId } },
    );
    return { compensation: await this.findOne(compensationId), journalEntry };
  }

  async registerPrint(id: string): Promise<CompensationDetail> {
    await this.printLockService.registerPrint({
      table: 'compensations',
      sourceType: 'COMPENSATION',
      documentId: id,
    });
    return this.findOne(id);
  }

  /**
   * VOID — dua gerbang independen, pola PERSIS SalesReturnsService.voidReturn():
   * UNLOCK_PRINT intent VOID (x-authorization-request-id, kalau PRINTED) +
   * VOID_DOCUMENT (x-void-authorization-request-id, OPERATOR). Jurnal
   * pembalik bertanggal hari ini (VoidEngineService). Begitu VOIDED, baris
   * KP otomatis keluar dari getAlreadyReducedCents() — sisa kedua faktur
   * kembali seperti sebelum kompensasi.
   */
  async voidCompensation(
    id: string,
    dto: VoidCompensationDto,
    user: AuthenticatedUser,
    authorizationRequestId: string | undefined,
    voidAuthorizationRequestId?: string,
  ): Promise<CompensationDetail> {
    const existing = await this.findOne(id);
    const unlockReason = dto.unlockReason ?? dto.reasonNote;

    await this.printLockService.preflight({
      table: 'compensations',
      sourceType: 'COMPENSATION',
      documentId: id,
      documentLabel: existing.compensationNumber,
      intent: 'VOID',
      reason: unlockReason,
      user,
      authorizationRequestId,
    });

    const needsVoidApproval = user.role === Role.OPERATOR;
    const voidPayload = { sourceType: 'COMPENSATION', sourceId: id };
    const voidContextSummary = `VOID Kompensasi ${existing.compensationNumber} — ${existing.supplierName} / ${existing.customerName} Rp ${existing.amount.toLocaleString('id-ID')}: ${dto.reasonNote}`;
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
        table: 'compensations',
        sourceType: 'COMPENSATION',
        documentId: id,
        documentLabel: existing.compensationNumber,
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
        sourceType: 'COMPENSATION',
        sourceId: id,
        reasonCode: dto.reasonCode,
        reasonNote: dto.reasonNote,
        userId: user.sub,
        manager,
      });
    });

    return this.findOne(id);
  }

  async findAll(
    query: CompensationQueryDto,
  ): Promise<PaginatedResult<CompensationRow>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const sortColumn = resolveSortColumn(
      query.sortBy,
      SORTABLE_COLUMNS,
      'compensationDate',
    );
    const sortDir = resolveSortDir(query.sortDir);

    const params: unknown[] = [];
    const where: string[] = [];
    if (query.search) {
      params.push(`%${query.search}%`);
      const p = `$${params.length}`;
      where.push(
        `(c.compensation_number ILIKE ${p} OR cu.name ILIKE ${p} OR s.name ILIKE ${p})`,
      );
    }
    if (query.dateFrom) {
      params.push(query.dateFrom);
      where.push(`c.compensation_date >= $${params.length}`);
    }
    if (query.dateTo) {
      params.push(query.dateTo);
      where.push(`c.compensation_date <= $${params.length}`);
    }
    if (query.customerId) {
      params.push(query.customerId);
      where.push(`c.customer_id = $${params.length}`);
    }
    if (query.supplierId) {
      params.push(query.supplierId);
      where.push(`c.supplier_id = $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const countRows: { count: number }[] = await this.dataSource.query(
      `SELECT COUNT(*)::int AS count FROM compensations c
       JOIN customers cu ON cu.id = c.customer_id
       JOIN suppliers s ON s.id = c.supplier_id ${whereSql}`,
      params,
    );
    params.push(limit, (page - 1) * limit);
    const rows: RowSql[] = await this.dataSource.query(
      `${SELECT_ROW_SQL} ${whereSql}
       ORDER BY ${SORT_COLUMN_SQL[sortColumn as (typeof SORTABLE_COLUMNS)[number]]} ${sortDir}, c.compensation_number ${sortDir}
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return buildPaginatedResult(
      rows.map(mapRow),
      Number(countRows[0]?.count ?? 0),
      page,
      limit,
    );
  }

  async findOne(id: string): Promise<CompensationDetail> {
    const rows: RowSql[] = await this.dataSource.query(
      `${SELECT_ROW_SQL} WHERE c.id = $1`,
      [id],
    );
    if (rows.length === 0) {
      throw new BadRequestException('Kompensasi tidak ditemukan.');
    }
    const lineRows: {
      id: string;
      line_order: number;
      invoice_type: PaymentInvoiceType;
      invoice_id: string;
      invoice_number: string;
      invoice_date: string;
      invoice_total: string;
      amount: string;
    }[] = await this.dataSource.query(
      `SELECT cl.id, cl.line_order, cl.invoice_type, cl.invoice_id, cl.amount,
              COALESCE(si.invoice_number, pi.invoice_number) AS invoice_number,
              COALESCE(si.invoice_date, pi.receipt_date)::text AS invoice_date,
              COALESCE(si.total_amount, pi.total_amount) AS invoice_total
         FROM compensation_lines cl
         LEFT JOIN sales_invoices si
           ON cl.invoice_type = 'SALES' AND si.id = cl.invoice_id
         LEFT JOIN purchase_invoices pi
           ON cl.invoice_type = 'PURCHASE' AND pi.id = cl.invoice_id
        WHERE cl.compensation_id = $1
        ORDER BY cl.line_order`,
      [id],
    );
    return {
      ...mapRow(rows[0]),
      lines: lineRows.map((r) => ({
        id: r.id,
        lineOrder: r.line_order,
        invoiceType: r.invoice_type,
        invoiceId: r.invoice_id,
        invoiceNumber: r.invoice_number,
        invoiceDate: r.invoice_date,
        invoiceTotal: Number(r.invoice_total),
        amount: Number(r.amount),
      })),
    };
  }
}

// `compensation_date::text` — hindari pergeseran timezone kolom DATE.
const SELECT_ROW_SQL = `
  SELECT c.id, c.compensation_number, c.compensation_date::text AS compensation_date,
         c.customer_id, cu.name AS customer_name,
         c.supplier_id, s.name AS supplier_name,
         c.amount, c.notes, c.posting_status, c.print_status, c.print_count,
         c.printed_at, c.revision_number, c.void_reason_code, c.void_reason_note,
         c.created_at, u.full_name AS created_by_name
  FROM compensations c
  JOIN customers cu ON cu.id = c.customer_id
  JOIN suppliers s ON s.id = c.supplier_id
  LEFT JOIN users u ON u.id = c.created_by
`;

function mapRow(r: RowSql): CompensationRow {
  return {
    id: r.id,
    compensationNumber: r.compensation_number,
    compensationDate: r.compensation_date,
    customerId: r.customer_id,
    customerName: r.customer_name,
    supplierId: r.supplier_id,
    supplierName: r.supplier_name,
    amount: Number(r.amount),
    notes: r.notes,
    postingStatus: r.posting_status,
    printStatus: r.print_status,
    printCount: r.print_count,
    printedAt: r.printed_at,
    revisionNumber: r.revision_number,
    voidReasonCode: r.void_reason_code,
    voidReasonNote: r.void_reason_note,
    createdAt: r.created_at,
    createdByName: r.created_by_name,
  };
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
