import { IsDateString } from 'class-validator';

// GET /reports/balance-sheet?asOf=YYYY-MM-DD (feedback testing 10 Des 2026 #10).
export class BalanceSheetQueryDto {
  @IsDateString()
  asOf: string;
}
