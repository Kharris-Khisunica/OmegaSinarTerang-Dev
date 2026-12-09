import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsOptional,
  IsUUID,
  ValidateNested,
} from 'class-validator';
import { CreateOperationalExpenseBatchLineDto } from './create-operational-expense-batch.dto';

// PATCH /operational-expenses/:id — edit SATU bukti sekaligus (tanggal, akun
// kas, baris lama diubah, baris baru ditambah), selama review_status belum
// DISETUJUI (CLAUDE.md §3 "Biaya Operasional"). Baris lama dirujuk lewat
// `id`; baris tanpa `id` = baris baru. SEMUA baris aktif wajib dikirim —
// menghapus baris tetap lewat VOID per baris (§2.13), bukan lewat edit.
export class UpdateOperationalExpenseDocumentLineDto extends CreateOperationalExpenseBatchLineDto {
  @IsOptional()
  @IsUUID()
  id?: string;
}

export class UpdateOperationalExpenseDocumentDto {
  @IsDateString()
  expenseDate: string;

  @IsUUID()
  cashAccountId: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => UpdateOperationalExpenseDocumentLineDto)
  lines: UpdateOperationalExpenseDocumentLineDto[];
}
