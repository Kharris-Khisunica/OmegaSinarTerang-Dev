import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseInterceptors,
} from '@nestjs/common';
import { Request } from 'express';
import { Role } from '../../common/enums/role.enum';
import { ExportInterceptor } from '../../core/export/export.interceptor';
import { Audit } from '../audit/decorators/audit.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { AuthenticatedUser } from '../auth/types/jwt-payload.interface';
import { DailyCashClosingsService } from './daily-cash-closings.service';
import { DailyReportService } from './daily-report.service';
import { CloseDailyCashDto } from './dto/close-daily-cash.dto';
import { DailyReportQueryDto } from './dto/daily-report-query.dto';
import { VoidDailyCashClosingDto } from './dto/void-daily-cash-closing.dto';

interface RequestWithUser extends Request {
  user: AuthenticatedUser;
}

// Laporan Harian (template GT1-GT4, 13 Des 2026). GET terbuka SEMUA role
// (keputusan user, sama dengan laporan lain §5 — tanpa @Roles). Tutup Kas &
// pembatalannya MASTER+OPERATOR, sama dengan hak tulis Pindah Buku Kas;
// SUPERVISOR hanya melihat lalu me-review kedua PB setelah-fakta.
@Controller('daily-report')
export class DailyReportController {
  constructor(
    private readonly dailyReportService: DailyReportService,
    private readonly dailyCashClosingsService: DailyCashClosingsService,
  ) {}

  @Get()
  @UseInterceptors(ExportInterceptor)
  getReport(@Query() query: DailyReportQueryDto) {
    return this.dailyReportService.getReport(query.date.slice(0, 10));
  }

  @Roles(Role.MASTER, Role.OPERATOR)
  @Audit('CREATE', 'daily_cash_closings')
  @Post('close')
  close(@Body() dto: CloseDailyCashDto, @Req() req: RequestWithUser) {
    return this.dailyCashClosingsService.close(dto, req.user);
  }

  // x-void-authorization-request-id -> VOID_DOCUMENT (§2.13, hanya OPERATOR),
  // pola sama POST /cash-transfers/:id/void.
  @Roles(Role.MASTER, Role.OPERATOR)
  @Audit('VOID', 'daily_cash_closings')
  @Post('closings/:id/void')
  voidClosing(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidDailyCashClosingDto,
    @Req() req: RequestWithUser,
  ) {
    const header = req.headers['x-void-authorization-request-id'];
    const voidAuthorizationRequestId = Array.isArray(header)
      ? header[0]
      : header;
    return this.dailyCashClosingsService.voidClosing(
      id,
      dto,
      req.user,
      voidAuthorizationRequestId,
    );
  }
}
