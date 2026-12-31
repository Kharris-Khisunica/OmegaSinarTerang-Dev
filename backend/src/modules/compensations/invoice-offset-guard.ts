import { BadRequestException } from '@nestjs/common';
import { EntityManager } from 'typeorm';

/**
 * Dipanggil hook VOID Faktur Penjualan & Faktur Pembelian (12 Des 2026):
 * faktur yang sisa tagihannya sudah dikurangi dokumen LAIN yang masih
 * POSTED tidak boleh di-VOID — kalau boleh, Kompensasi/retur itu tetap
 * mengurangi piutang/hutang pihak tsb tanpa faktur lawannya, dan saldo
 * pelanggan/supplier bocor tanpa error apa pun.
 *  - Kompensasi Hutang-Piutang (KP) yang menunjuk faktur ini.
 *  - (SALES) Retur Penjualan yang DIPOTONGKAN ke faktur ini padahal faktur
 *    asalnya faktur lain / tanpa faktur. Retur yang faktur asalnya faktur
 *    ini sendiri tidak dihitung di sini (perilaku lama tidak diubah).
 *  - (PURCHASE) Retur Pembelian yang dipotongkan ke faktur ini.
 */
export async function assertInvoiceNotOffset(
  invoiceType: 'SALES' | 'PURCHASE',
  invoiceId: string,
  manager: EntityManager,
): Promise<void> {
  const comp: { compensation_number: string }[] = await manager.query(
    `SELECT c.compensation_number
       FROM compensation_lines cl
       JOIN compensations c ON c.id = cl.compensation_id
      WHERE cl.invoice_type = $1 AND cl.invoice_id = $2
        AND c.posting_status = 'POSTED'
      LIMIT 1`,
    [invoiceType, invoiceId],
  );
  if (comp.length > 0) {
    throw new BadRequestException(
      `Faktur ini sudah dikompensasikan lewat ${comp[0].compensation_number}. VOID Kompensasi itu dulu.`,
    );
  }
  if (invoiceType === 'SALES') {
    const ret: { return_number: string }[] = await manager.query(
      `SELECT return_number FROM sales_returns
        WHERE applied_invoice_id = $1
          AND sales_invoice_id IS DISTINCT FROM $1
          AND posting_status = 'POSTED'
        LIMIT 1`,
      [invoiceId],
    );
    if (ret.length > 0) {
      throw new BadRequestException(
        `Sisa tagihan faktur ini sudah dipotong Retur Penjualan ${ret[0].return_number}. VOID retur itu dulu.`,
      );
    }
    return;
  }
  const ret: { return_number: string }[] = await manager.query(
    `SELECT return_number FROM purchase_returns
      WHERE applied_invoice_id = $1 AND posting_status = 'POSTED'
      LIMIT 1`,
    [invoiceId],
  );
  if (ret.length > 0) {
    throw new BadRequestException(
      `Sisa tagihan faktur ini sudah dipotong Retur Pembelian ${ret[0].return_number}. VOID retur itu dulu.`,
    );
  }
}
