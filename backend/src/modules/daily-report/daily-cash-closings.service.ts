import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { StepUpService } from '../../core/step-up/step-up.service';
import { VoidEngineService } from '../../core/void/void.service';
import { Role } from '../../common/enums/role.enum';
import { ActionType } from '../authorization-requests/action-type.enum';
import { AuthenticatedUser } from '../auth/types/jwt-payload.interface';
import { CashTransfersService } from '../cash-transfers/cash-transfers.service';
import { DailyReportService } from './daily-report.service';
import { CloseDailyCashDto } from './dto/close-daily-cash.dto';
import { VoidDailyCashClosingDto } from './dto/void-daily-cash-closing.dto';
import {
  DailyCashClosing,
  DailyCashClosingPostingStatus,
} from './entities/daily-cash-closing.entity';

/**
 * Tutup Kas Harian (13 Des 2026, keputusan user — belum dikonfirmasi ulang
 * ke klien). Menerbitkan dua Pindah Buku Kas dalam SATU transaction:
 *   1. Kas Toko -> Kas Kecil  (isi ulang sampai target)
 *   2. Kas Toko -> Kas Besar  (sisa = UANG SETOR KE BAPAK)
 *
 * TIDAK mengunci tanggal (keputusan user): transaksi yang masuk setelah
 * ditutup membuat Laporan Harian menandai "berubah setelah tutup kas"; jalan
 * keluarnya batalkan lalu tutup ulang. BUKAN tutup bulan §2.15.
 *
 * Nominal dihitung ulang di server di dalam transaction (tidak dipercaya
 * dari FE). Advisory lock menyerialkan dua klik bersamaan; partial unique
 * index (satu POSTED per tanggal) adalah pengaman terakhirnya.
 */
@Injectable()
export class DailyCashClosingsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly dailyReportService: DailyReportService,
    private readonly cashTransfersService: CashTransfersService,
    private readonly voidEngineService: VoidEngineService,
    private readonly stepUpService: StepUpService,
  ) {}

  async close(
    dto: CloseDailyCashDto,
    user: AuthenticatedUser,
  ): Promise<DailyCashClosing> {
    const closingDate = dto.closingDate.slice(0, 10);
    const note = dto.note?.trim() || null;

    return this.dataSource.transaction(async (manager) => {
      await manager.query(
        `SELECT pg_advisory_xact_lock(hashtext('daily_cash_closing'))`,
      );
      const existing = await manager.findOne(DailyCashClosing, {
        where: {
          closingDate,
          postingStatus: DailyCashClosingPostingStatus.POSTED,
        },
      });
      if (existing) {
        throw new ConflictException(
          `Kas tanggal ${closingDate} sudah ditutup. Batalkan Tutup Kas dulu kalau ingin menutup ulang.`,
        );
      }

      const basis = await this.dailyReportService.computeClosingBasis(
        closingDate,
        manager,
      );
      if (basis.blockReason) {
        throw new BadRequestException(basis.blockReason);
      }

      const suffix = note ? ` — ${note}` : '';
      let refillTransferId: string | null = null;
      let depositTransferId: string | null = null;
      if (basis.refillAmount > 0) {
        const { cashTransfer } =
          await this.cashTransfersService.createWithinTransaction(
            {
              transferDate: closingDate,
              fromCashAccountId: basis.storeCash.id,
              toCashAccountId: basis.pettyCash.id,
              amount: basis.refillAmount,
              note: `Tutup Kas Harian ${closingDate}: isi ulang ${basis.pettyCash.name}${suffix}`,
            },
            user,
            manager,
          );
        refillTransferId = cashTransfer.id;
      }
      if (basis.depositAmount > 0) {
        const { cashTransfer } =
          await this.cashTransfersService.createWithinTransaction(
            {
              transferDate: closingDate,
              fromCashAccountId: basis.storeCash.id,
              toCashAccountId: basis.mainCash.id,
              amount: basis.depositAmount,
              note: `Tutup Kas Harian ${closingDate}: setoran ke ${basis.mainCash.name}${suffix}`,
            },
            user,
            manager,
          );
        depositTransferId = cashTransfer.id;
      }

      return manager.save(
        DailyCashClosing,
        manager.create(DailyCashClosing, {
          closingDate,
          storeCashBalance: basis.storeBalance.toFixed(2),
          pettyCashBalance: basis.pettyBalance.toFixed(2),
          pettyCashTarget: basis.pettyCashTarget.toFixed(2),
          refillAmount: basis.refillAmount.toFixed(2),
          depositAmount: basis.depositAmount.toFixed(2),
          refillTransferId,
          depositTransferId,
          note,
          createdBy: user.sub,
        }),
      );
    });
  }

  /**
   * Membatalkan penutupan = VOID kedua PB-nya (jurnal pembalik bertanggal
   * hari ini, §2.2) lewat VoidEngineService. Operator wajib VOID_DOCUMENT
   * (§2.13), pola sama CashTransfersService.voidTransfer(). Status
   * penutupan diubah LEBIH DULU supaya CashTransferVoidHook (yang menolak
   * VOID PB milik penutupan aktif) meloloskan jalur ini.
   */
  async voidClosing(
    id: string,
    dto: VoidDailyCashClosingDto,
    user: AuthenticatedUser,
    voidAuthorizationRequestId: string | undefined,
  ): Promise<DailyCashClosing> {
    const closing = await this.dataSource
      .getRepository(DailyCashClosing)
      .findOne({ where: { id } });
    if (!closing) {
      throw new NotFoundException('Tutup Kas Harian tidak ditemukan.');
    }
    if (closing.postingStatus !== DailyCashClosingPostingStatus.POSTED) {
      throw new BadRequestException('Tutup Kas Harian ini sudah dibatalkan.');
    }

    const needsVoidApproval = user.role === Role.OPERATOR;
    const payload = { sourceType: 'DAILY_CASH_CLOSING', sourceId: id };
    const contextSummary = `Batalkan Tutup Kas Harian ${closing.closingDate} (isi ulang Kas Kecil Rp ${formatNumber(closing.refillAmount)}, setoran Rp ${formatNumber(closing.depositAmount)}): ${dto.reasonNote}`;

    if (needsVoidApproval && !voidAuthorizationRequestId) {
      await this.stepUpService.requireApproval({
        user,
        actionType: ActionType.VOID_DOCUMENT,
        payload,
        contextSummary,
      });
    }

    await this.dataSource.transaction(async (manager) => {
      if (needsVoidApproval) {
        await this.stepUpService.requireApproval({
          user,
          actionType: ActionType.VOID_DOCUMENT,
          payload,
          contextSummary,
          authorizationRequestId: voidAuthorizationRequestId,
          manager,
        });
      }

      const updated = await manager.update(
        DailyCashClosing,
        { id, postingStatus: DailyCashClosingPostingStatus.POSTED },
        {
          postingStatus: DailyCashClosingPostingStatus.VOIDED,
          voidReasonCode: dto.reasonCode,
          voidReasonNote: dto.reasonNote,
          voidedBy: user.sub,
          voidedAt: new Date(),
        },
      );
      if (!updated.affected) {
        throw new BadRequestException('Tutup Kas Harian ini sudah dibatalkan.');
      }

      for (const transferId of [
        closing.refillTransferId,
        closing.depositTransferId,
      ]) {
        if (!transferId) continue;
        await this.voidEngineService.voidDocument({
          sourceType: 'CASH_TRANSFER',
          sourceId: transferId,
          reasonCode: dto.reasonCode,
          reasonNote: `Batal Tutup Kas Harian ${closing.closingDate}: ${dto.reasonNote}`,
          userId: user.sub,
          manager,
        });
      }
    });

    return this.dataSource
      .getRepository(DailyCashClosing)
      .findOneOrFail({ where: { id } });
  }
}

function formatNumber(value: string): string {
  return new Intl.NumberFormat('id-ID').format(Number(value));
}
