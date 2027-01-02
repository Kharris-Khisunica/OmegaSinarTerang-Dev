import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Min,
  ValidateNested,
} from 'class-validator';

export class OpeningStockLineDto {
  @IsUUID()
  productId: string;

  @IsUUID()
  warehouseId: string;

  @Type(() => Number)
  @IsNumber()
  @IsPositive()
  qtyBaseUnit: number;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  unitCost: number;

  /**
   * Nilai rupiah PERSIS baris ini (qty × harga yang diketik, sebelum
   * dikonversi ke satuan dasar) — dipakai untuk jurnal Persediaan supaya
   * total cocok dengan Excel (hotfix 08 Des 2026). Opsional: kalau kosong,
   * nilai = qtyBaseUnit × unitCost.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  lineValue?: number;

  /**
   * Supplier asal lot (feedback testing 10 Des 2026 #15) — dipakai untuk
   * saldo awal Bad Stock supaya barangnya bisa diretur ke supplier
   * (Retur Pembelian memfilter stock_cost_lots.supplier_id).
   */
  @IsOptional()
  @IsUUID()
  supplierId?: string;
}

export class OpeningReceivableLineDto {
  @IsUUID()
  customerId: string;

  @Type(() => Number)
  @IsNumber()
  @IsPositive()
  amount: number;

  @IsOptional()
  @IsString()
  description?: string;
}

export class OpeningPayableLineDto {
  @IsUUID()
  supplierId: string;

  @Type(() => Number)
  @IsNumber()
  @IsPositive()
  amount: number;

  @IsOptional()
  @IsString()
  description?: string;
}

// TIDAK ADA field tanggal di sini dengan sengaja — tanggal saldo awal
// SELALU dari settings.opening_balance_date (CLAUDE.md §3), tidak boleh
// dikirim client. Ini yang membuat pengecualian tanggal (PeriodLockValidator
// §2.9) tetap "satu, bernama", bukan celah untuk tanggal bebas.
// Titipan saldo awal (12 Des 2026, feedback testing #11) — barang yang sudah
// dibeli & dibayar pelanggan SEBELUM saldo awal, masih disimpan di toko.
// Tidak ada stok/lot/jurnal (barangnya bukan milik toko, CLAUDE.md §3
// "Gudang"); hanya mutasi TITIPAN_PELANGGAN bertanda is_opening_balance.
export class OpeningTitipanLineDto {
  @IsUUID()
  customerId: string;

  @IsUUID()
  productId: string;

  @Type(() => Number)
  @IsNumber()
  @IsPositive()
  qtyBaseUnit: number;
}

/** Saldo awal satu akun kas/bank — nilai AKHIR yang diinginkan, bukan tambahan. */
export class OpeningCashLineDto {
  @IsUUID()
  accountId: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0, { message: 'Saldo awal kas/bank tidak boleh minus.' })
  amount: number;
}

export class SetOpeningCashDto {
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => OpeningCashLineDto)
  lines: OpeningCashLineDto[];
}

export class SubmitOpeningBalanceDto {
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OpeningTitipanLineDto)
  titipanLines?: OpeningTitipanLineDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OpeningStockLineDto)
  stockLines?: OpeningStockLineDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OpeningReceivableLineDto)
  receivableLines?: OpeningReceivableLineDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OpeningPayableLineDto)
  payableLines?: OpeningPayableLineDto[];

  // Validasi "minimal salah satu array tidak kosong" dilakukan di service
  // (butuh melihat ketiga field sekaligus, class-validator per-field saja
  // tidak cukup ekspresif untuk itu tanpa custom decorator).
}
