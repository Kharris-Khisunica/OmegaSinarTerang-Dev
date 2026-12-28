import { EntityManager } from 'typeorm';
import { AccountResolverService } from '../account-resolver/account-resolver.service';
import { PostJournalLineDto } from '../journal-poster/dto/post-journal.dto';

/**
 * E2 (keputusan user 28 Des 2026): baris jurnal penyesuaian saat barang
 * masuk menutup stok minus. Penjualan saat stok minus dulu mencatat HPP
 * memakai harga cadangan (getLatestCostBasis); harga pokok sebenarnya baru
 * diketahui saat barang masuk. Selisihnya dibebankan/dikembalikan ke HPP di
 * jurnal dokumen masuk itu sendiri (bertanggal dokumen masuk), supaya:
 *   - buku besar Persediaan tetap = nilai lot,
 *   - VOID/revisi dokumen masuk ikut membalik penyesuaian ini otomatis
 *     (satu journal entry).
 *
 * costDifference > 0: HPP dulu kurang dicatat -> HPP (D) / Persediaan (K).
 * costDifference < 0: HPP dulu lebih dicatat -> Persediaan (D) / HPP (K).
 * Satu fungsi bersama untuk SEMUA pemanggil recordIn() yang memposting
 * jurnal — jangan menulis ulang rumus ini di modul.
 */
export async function buildShortfallAdjustmentLines(
  costDifference: number,
  accountResolver: AccountResolverService,
  manager: EntityManager,
  documentLabel: string,
): Promise<PostJournalLineDto[]> {
  const cents = Math.round(costDifference * 100);
  if (cents === 0) return [];
  const inventoryAccountId = await accountResolver.resolveSingleActive(
    'is_inventory_account = true',
    'Persediaan',
    manager,
  );
  const cogsAccountId = await accountResolver.resolveSingleActive(
    'is_cogs_account = true',
    'Harga Pokok Penjualan',
    manager,
  );
  const amount = Math.abs(cents) / 100;
  const description = `Penyesuaian HPP penutupan stok minus — ${documentLabel}`;
  const debitAccount = cents > 0 ? cogsAccountId : inventoryAccountId;
  const creditAccount = cents > 0 ? inventoryAccountId : cogsAccountId;
  return [
    { accountId: debitAccount, debit: amount, credit: 0, description },
    { accountId: creditAccount, debit: 0, credit: amount, description },
  ];
}

/** Jumlahkan costDifference beberapa recordIn() dalam satu dokumen. */
export function sumShortfallCostDifference(
  movements: { shortfallSettlement?: { costDifference: number } }[],
): number {
  return movements.reduce(
    (sum, m) => sum + (m.shortfallSettlement?.costDifference ?? 0),
    0,
  );
}
