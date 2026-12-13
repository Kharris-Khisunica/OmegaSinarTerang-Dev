import { IsDateString, IsOptional, IsString } from 'class-validator';

// Tutup Kas Harian — nominal TIDAK dikirim FE: dihitung ulang di server
// dari buku besar di dalam transaction (DailyReportService
// .computeClosingBasis), supaya layar yang basi tidak bisa memindahkan
// angka yang salah.
export class CloseDailyCashDto {
  @IsDateString()
  closingDate: string;

  @IsOptional()
  @IsString()
  note?: string;
}
