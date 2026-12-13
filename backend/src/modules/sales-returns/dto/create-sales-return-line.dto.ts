import { Type } from 'class-transformer';
import { IsNumber, IsOptional, IsPositive, IsUUID, Min } from 'class-validator';

// Retur BERFAKTUR: hanya salesInvoiceLineId + qtyInput — TIDAK ADA unitId
// dengan sengaja, satuan diwariskan dari baris faktur asal (qtyInput dibaca
// dalam satuan YANG SAMA dengan qty_input baris itu), menghindari resolve
// ulang konversi produk yang bisa berbeda dari yang tercatat di faktur
// (CLAUDE.md §3 "Lain-lain").
//
// Retur PRE_OPENING (tanpa faktur, 12 Des 2026): productId + unitId +
// qtyInput + unitPrice (nilai retur per satuan yang disepakati). Kombinasi
// yang benar divalidasi di service sesuai sumber retur.
export class CreateSalesReturnLineDto {
  @IsOptional()
  @IsUUID()
  salesInvoiceLineId?: string;

  @IsOptional()
  @IsUUID()
  productId?: string;

  @IsOptional()
  @IsUUID()
  unitId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  unitPrice?: number;

  // Qty yang diretur — retur berfaktur: dalam satuan baris faktur asal, boleh
  // sebagian (retur parsial diizinkan).
  @Type(() => Number)
  @IsNumber()
  @IsPositive()
  qtyInput: number;
}
