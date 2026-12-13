import { Injectable, OnModuleInit } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { VoidHook } from '../../core/void/void-hook.interface';
import { VoidEngineService } from '../../core/void/void.service';
import { assertInvoiceNotOffset } from '../compensations/invoice-offset-guard';
import { SalesOrdersService } from '../sales-orders/sales-orders.service';
import {
  SalesInvoice,
  SalesInvoicePostingStatus,
} from './entities/sales-invoice.entity';

/**
 * Self-registers ke VoidEngineService, pola sama PurchaseInvoiceVoidHook.
 * checkVoidable() SENGAJA no-op (pola sama OperationalExpenseVoidHook) —
 * faktur penjualan HANYA mengonsumsi lot lewat StockRecorderService.recordOut()
 * (stock_cost_consumptions), tidak pernah membuat baris stock_cost_lots sendiri
 * seperti faktur pembelian. assertLotsUnconsumed('SALES_INVOICE', ...) akan
 * SELALU lolos vacuous karena tidak ada lot ber-source_type SALES_INVOICE —
 * memanggilnya di sini hanya akan menyesatkan pembaca berikutnya seolah ada
 * gerbang sungguhan. Reversal stok sudah generik lewat
 * StockRecorderService.reverseOut() (dipanggil VoidEngineService), tidak ada
 * kode reversal baru di sini.
 */
@Injectable()
export class SalesInvoiceVoidHook implements VoidHook, OnModuleInit {
  constructor(
    private readonly voidEngineService: VoidEngineService,
    private readonly salesOrdersService: SalesOrdersService,
  ) {}

  onModuleInit(): void {
    this.voidEngineService.registerHook('SALES_INVOICE', this);
  }

  async checkVoidable(sourceId: string, manager: EntityManager): Promise<void> {
    // Faktur yang sudah dikompensasi / dipotong retur faktur lain (12 Des
    // 2026) — lihat invoice-offset-guard.ts.
    await assertInvoiceNotOffset('SALES', sourceId, manager);
  }

  async markVoided(
    sourceId: string,
    reasonCode: string,
    reasonNote: string,
    _userId: string,
    manager: EntityManager,
  ): Promise<void> {
    await manager.update(SalesInvoice, sourceId, {
      postingStatus: SalesInvoicePostingStatus.VOIDED,
      voidReasonCode: reasonCode,
      voidReasonNote: reasonNote,
    });

    // Hotfix 09 Des 2026: SO yang dikonversi faktur ini kembali OPEN, supaya
    // bisa dijadikan faktur baru (jalan keluar VOID + faktur baru) atau
    // dibatalkan. Tanpa ini SO tertahan CONVERTED selamanya.
    const invoice = await manager.findOne(SalesInvoice, {
      where: { id: sourceId },
      select: { id: true, salesOrderId: true },
    });
    if (invoice?.salesOrderId) {
      await this.salesOrdersService.reopen(invoice.salesOrderId, manager);
    }
  }
}
