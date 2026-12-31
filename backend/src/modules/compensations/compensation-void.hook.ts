import { Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { VoidHook } from '../../core/void/void-hook.interface';
import { VoidEngineService } from '../../core/void/void.service';
import {
  Compensation,
  CompensationPostingStatus,
} from './entities/compensation.entity';

/**
 * Self-registers ke VoidEngineService (pola KasbonRepaymentVoidHook).
 * Tidak ada stok — hanya jurnal. Sesudah VOIDED, baris KP keluar dari
 * PaymentsService.getAlreadyReducedCents() sehingga sisa kedua faktur
 * kembali. Kalau sementara itu sisa faktur sudah dilunasi pembayaran lain,
 * faktur itu tampil lebih-bayar — sama seperti VOID retur REDUCE_INVOICE.
 */
@Injectable()
export class CompensationVoidHook implements VoidHook, OnModuleInit {
  constructor(private readonly voidEngineService: VoidEngineService) {}

  onModuleInit(): void {
    this.voidEngineService.registerHook('COMPENSATION', this);
  }

  async checkVoidable(sourceId: string, manager: EntityManager): Promise<void> {
    const row = await manager.findOne(Compensation, {
      where: { id: sourceId },
    });
    if (!row) {
      throw new NotFoundException('Barter barang tidak ditemukan.');
    }
  }

  async markVoided(
    sourceId: string,
    reasonCode: string,
    reasonNote: string,
    _userId: string,
    manager: EntityManager,
  ): Promise<void> {
    await manager.update(Compensation, sourceId, {
      postingStatus: CompensationPostingStatus.VOIDED,
      voidReasonCode: reasonCode,
      voidReasonNote: reasonNote,
    });
  }
}
