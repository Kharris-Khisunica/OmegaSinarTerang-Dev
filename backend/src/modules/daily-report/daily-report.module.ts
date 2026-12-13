import { Module } from '@nestjs/common';
import { ExportModule } from '../../core/export/export.module';
import { StepUpModule } from '../../core/step-up/step-up.module';
import { VoidModule } from '../../core/void/void.module';
import { CashTransfersModule } from '../cash-transfers/cash-transfers.module';
import { DailyCashClosingsService } from './daily-cash-closings.service';
import { DailyReportController } from './daily-report.controller';
import { DailyReportService } from './daily-report.service';

// Laporan Harian + Tutup Kas Harian (13 Des 2026). Modul terpisah dari
// ReportsModule karena punya jalur TULIS (dua PB lewat CashTransfersService)
// — ReportsModule tetap murni baca.
@Module({
  imports: [ExportModule, StepUpModule, VoidModule, CashTransfersModule],
  controllers: [DailyReportController],
  providers: [DailyReportService, DailyCashClosingsService],
})
export class DailyReportModule {}
