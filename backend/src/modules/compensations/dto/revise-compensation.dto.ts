import { IsOptional, IsString } from 'class-validator';
import { CreateCompensationDto } from './create-compensation.dto';

// Revisi-di-tempat Barter Barang (pola RevisePaymentDto) — seluruh validasi
// create diwarisi.
export class ReviseCompensationDto extends CreateCompensationDto {
  // Wajib hanya kalau dokumen sudah PRINTED (alasan UNLOCK_PRINT intent EDIT).
  @IsOptional()
  @IsString()
  reason?: string;
}
