import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  ValidateNested,
} from 'class-validator';
import {
  SalesReturnDestination,
  SalesReturnSettlementType,
} from '../entities/sales-return.entity';
import { CreateSalesReturnLineDto } from './create-sales-return-line.dto';

export class CreateSalesReturnDto {
  // WAJIB menunjuk faktur asal (CLAUDE.md §3 "Lain-lain") — KECUALI retur
  // sementara PRE_OPENING (barang terjual sebelum saldo awal, 12 Des 2026):
  // kosongkan salesInvoiceId dan isi customerId. Mode itu ditolak service
  // kalau settings.allow_pre_opening_sales_return = false.
  @IsOptional()
  @IsUUID()
  salesInvoiceId?: string;

  // Hanya untuk retur PRE_OPENING (tanpa faktur). Retur berfaktur mengambil
  // pelanggan dari faktur asal.
  @IsOptional()
  @IsUUID()
  customerId?: string;

  // REDUCE_INVOICE: faktur yang sisa tagihannya dipotong (12 Des 2026) —
  // faktur POSTED milik pelanggan yang sama. Kosong = faktur asal (wajib
  // diisi untuk retur PRE_OPENING). Harus kosong untuk CASH.
  @IsOptional()
  @IsUUID()
  appliedInvoiceId?: string;

  @IsDateString()
  returnDate: string;

  @IsEnum(SalesReturnSettlementType)
  settlementType: SalesReturnSettlementType;

  // Feedback testing 10 Des 2026 #4 — kosong = BAD_STOCK (pola lama). STORE
  // hanya untuk barang yang ditolak saat pengiriman dan kembali dalam
  // keadaan baik. Saat revisi, kosong = tujuan yang tersimpan.
  @IsOptional()
  @IsEnum(SalesReturnDestination)
  destination?: SalesReturnDestination;

  // WAJIB kalau settlementType=CASH, WAJIB kosong kalau REDUCE_INVOICE —
  // divalidasi di service (pola sama PurchaseReturnsService).
  @IsOptional()
  @IsUUID()
  cashAccountId?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CreateSalesReturnLineDto)
  lines: CreateSalesReturnLineDto[];
}
