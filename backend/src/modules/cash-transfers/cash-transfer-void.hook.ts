import {
  BadRequestException,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { VoidHook } from '../../core/void/void-hook.interface';
import { VoidEngineService } from '../../core/void/void.service';
import {
  CashTransfer,
  CashTransferPostingStatus,
} from './entities/cash-transfer.entity';

/**
 * Self-registers ke VoidEngineService (pola sama PaymentBatchVoidHook).
 * checkVoidable() hanya memastikan dokumennya ada — cash_transfers tidak
 * menyentuh stok/lot apa pun, dan tidak ikut kunci cetak §2.16, jadi tidak
 * ada prasyarat modul-spesifik lain untuk diperiksa.
 */
@Injectable()
export class CashTransferVoidHook implements VoidHook, OnModuleInit {
  constructor(private readonly voidEngineService: VoidEngineService) {}

  onModuleInit(): void {
    this.voidEngineService.registerHook('CASH_TRANSFER', this);
  }

  async checkVoidable(sourceId: string, manager: EntityManager): Promise<void> {
    const transfer = await manager.findOne(CashTransfer, {
      where: { id: sourceId },
    });
    if (!transfer) {
      throw new NotFoundException('Pindah Buku Kas tidak ditemukan.');
    }
    // Tutup Kas Harian (13 Des 2026): PB yang diterbitkan penutupan yang
    // masih aktif hanya boleh batal BERSAMA penutupannya (Laporan Harian >
    // Batalkan Tutup Kas) — DailyCashClosingsService.voidClosing() menandai
    // penutupannya VOIDED lebih dulu di transaction yang sama, baru kemudian
    // mem-VOID kedua PB, jadi pemeriksaan ini lolos untuk jalur itu saja.
    const closingRows: { closing_date: string }[] = await manager.query(
      `SELECT to_char(closing_date, 'YYYY-MM-DD') AS closing_date
         FROM daily_cash_closings
        WHERE posting_status = 'POSTED'
          AND (refill_transfer_id = $1 OR deposit_transfer_id = $1)
        LIMIT 1`,
      [sourceId],
    );
    if (closingRows.length > 0) {
      throw new BadRequestException(
        `Pindah Buku Kas ${transfer.documentNumber} diterbitkan oleh Tutup Kas Harian tanggal ${closingRows[0].closing_date}. Batalkan lewat Laporan > Laporan Harian (Batalkan Tutup Kas), bukan dari layar ini.`,
      );
    }
  }

  async markVoided(
    sourceId: string,
    reasonCode: string,
    reasonNote: string,
    _userId: string,
    manager: EntityManager,
  ): Promise<void> {
    await manager.update(CashTransfer, sourceId, {
      postingStatus: CashTransferPostingStatus.VOIDED,
      voidReasonCode: reasonCode,
      voidReasonNote: reasonNote,
    });
  }
}
