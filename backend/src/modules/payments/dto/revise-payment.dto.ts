import { IsOptional, IsString } from 'class-validator';
import { ConfirmPaymentDto } from './confirm-payment.dto';

// Revisi-di-tempat batch pembayaran (pola §2.16a). Mewarisi SELURUH
// validasi confirm; invoiceType WAJIB sama dengan batch asli (dicek di
// service).
export class RevisePaymentDto extends ConfirmPaymentDto {
  // Wajib hanya kalau batch sudah PRINTED (alasan UNLOCK_PRINT intent EDIT).
  @IsOptional()
  @IsString()
  reason?: string;
}
