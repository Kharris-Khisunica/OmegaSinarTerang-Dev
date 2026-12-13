import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  ExportColumn,
  ExportableResponse,
} from '../../core/export/export.types';

export type BalanceSheetRowType =
  'SECTION' | 'GROUP' | 'ACCOUNT' | 'SUBTOTAL' | 'TOTAL';

export interface BalanceSheetRow extends Record<string, unknown> {
  rowType: BalanceSheetRowType;
  accountId: string | null;
  accountCode: string | null;
  accountName: string;
  /** Saldo di posisi normal bagiannya: Aset = D−K, Kewajiban/Ekuitas = K−D. */
  amount: number | null;
}

export interface BalanceSheetSummary {
  asOf: string;
  totalAssets: number;
  totalLiabilities: number;
  totalEquity: number;
  currentEarnings: number;
  totalLiabilitiesAndEquity: number;
  /** Total Aset − (Kewajiban + Ekuitas). Selalu 0 kalau semua jurnal balance. */
  difference: number;
}

export type BalanceSheetResponse = ExportableResponse<BalanceSheetRow> & {
  summary: BalanceSheetSummary;
};

interface AccountBalanceSql {
  account_id: string;
  account_code: string;
  account_name: string;
  account_type: 'ASSET' | 'LIABILITY' | 'EQUITY';
  account_subtype: string | null;
  balance_cents: string;
}

const ASSET_GROUPS: { subtype: string | null; label: string }[] = [
  { subtype: 'CURRENT_ASSET', label: 'Aset Lancar' },
  { subtype: 'FIXED_ASSET', label: 'Aset Tetap' },
  { subtype: 'ACCUMULATED_DEPRECIATION', label: 'Akumulasi Penyusutan' },
  { subtype: 'NON_OPERATING_ASSET', label: 'Aset Lain-lain' },
];
const LIABILITY_GROUPS: { subtype: string | null; label: string }[] = [
  { subtype: 'CURRENT_LIABILITY', label: 'Kewajiban Lancar' },
  { subtype: 'LONG_TERM_LIABILITY', label: 'Kewajiban Jangka Panjang' },
  { subtype: 'NON_OPERATING_LIABILITY', label: 'Kewajiban Lain-lain' },
];
const EQUITY_GROUPS: { subtype: string | null; label: string }[] = [
  { subtype: 'EQUITY', label: 'Modal' },
  { subtype: 'CONTRA_EQUITY', label: 'Prive / Pengurang Modal' },
];

/**
 * Laporan Neraca (feedback testing 10 Des 2026 #10, keputusan user 12 Des
 * 2026 — belum dikonfirmasi ulang ke klien).
 *
 * MURNI MEMBACA jurnal tersimpan (CLAUDE.md §0: yang hanya membaca boleh
 * dibangun kapan saja) — tidak menulis apa pun dan TIDAK bergantung pada
 * tutup bulan (§2.15, masih pasca-MVP & PR terbuka "jurnal sungguhan vs
 * konstruksi tampilan"). Karena belum ada jurnal penutup, saldo akun
 * laba-rugi (INCOME/EXPENSE) kumulatif sampai tanggal neraca ditampilkan
 * sebagai SATU baris "Laba (Rugi) Belum Ditutup" di bagian Ekuitas — cara
 * standar menyusun neraca dari buku besar yang belum di-closing. Begitu
 * closing dibangun, baris itu otomatis tinggal laba bulan berjalan, tanpa
 * perlu mengubah laporan ini.
 *
 * Jurnal VOID tidak disaring: pembaliknya adalah jurnal tersendiri (§2.1),
 * jadi asli + pembalik sudah saling meniadakan pada tanggal pembalik.
 * Akun bersaldo nol tidak ditampilkan.
 */
@Injectable()
export class BalanceSheetService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async getBalanceSheet(asOf: string): Promise<BalanceSheetResponse> {
    // Sen (BIGINT) di SQL supaya penjumlahan ribuan baris tidak membawa
    // galat float — NUMERIC(16,2) × 100 selalu bulat (§2.14).
    const accounts: AccountBalanceSql[] = await this.dataSource.query(
      `SELECT coa.id AS account_id, coa.code AS account_code, coa.name AS account_name,
              coa.account_type, coa.account_subtype::text AS account_subtype,
              SUM(ROUND((jel.debit_amount - jel.credit_amount) * 100))::bigint::text AS balance_cents
         FROM journal_entry_lines jel
         JOIN journal_entries je ON je.id = jel.journal_entry_id
         JOIN chart_of_accounts coa ON coa.id = jel.account_id
        WHERE je.entry_date <= $1
          AND coa.account_type IN ('ASSET', 'LIABILITY', 'EQUITY')
        GROUP BY coa.id, coa.code, coa.name, coa.account_type, coa.account_subtype
        ORDER BY coa.code ASC`,
      [asOf],
    );
    const earningsRows: { cents: string | null }[] =
      await this.dataSource.query(
        `SELECT SUM(ROUND((jel.credit_amount - jel.debit_amount) * 100))::bigint::text AS cents
         FROM journal_entry_lines jel
         JOIN journal_entries je ON je.id = jel.journal_entry_id
         JOIN chart_of_accounts coa ON coa.id = jel.account_id
        WHERE je.entry_date <= $1
          AND coa.account_type IN ('INCOME', 'EXPENSE')`,
        [asOf],
      );
    const currentEarningsCents = Number(earningsRows[0]?.cents ?? 0);

    const rows: BalanceSheetRow[] = [];
    const header = (rowType: BalanceSheetRowType, name: string) =>
      rows.push({
        rowType,
        accountId: null,
        accountCode: null,
        accountName: name,
        amount: null,
      });
    const total = (rowType: BalanceSheetRowType, name: string, cents: number) =>
      rows.push({
        rowType,
        accountId: null,
        accountCode: null,
        accountName: name,
        amount: fromCents(cents),
      });

    const section = (
      type: AccountBalanceSql['account_type'],
      groups: { subtype: string | null; label: string }[],
      sign: 1 | -1,
    ): number => {
      const inSection = accounts
        .filter((a) => a.account_type === type)
        .map((a) => ({ ...a, cents: sign * Number(a.balance_cents) }))
        .filter((a) => a.cents !== 0);
      const known = new Set(groups.map((g) => g.subtype));
      const allGroups = [...groups, { subtype: '__OTHER__', label: 'Lainnya' }];
      let sectionCents = 0;
      for (const group of allGroups) {
        const members = inSection.filter((a) =>
          group.subtype === '__OTHER__'
            ? !known.has(a.account_subtype)
            : a.account_subtype === group.subtype,
        );
        if (members.length === 0) continue;
        header('GROUP', group.label);
        let groupCents = 0;
        for (const a of members) {
          rows.push({
            rowType: 'ACCOUNT',
            accountId: a.account_id,
            accountCode: a.account_code,
            accountName: a.account_name,
            amount: fromCents(a.cents),
          });
          groupCents += a.cents;
        }
        total('SUBTOTAL', `Jumlah ${group.label}`, groupCents);
        sectionCents += groupCents;
      }
      return sectionCents;
    };

    header('SECTION', 'ASET');
    const assetCents = section('ASSET', ASSET_GROUPS, 1);
    total('TOTAL', 'TOTAL ASET', assetCents);

    header('SECTION', 'KEWAJIBAN');
    const liabilityCents = section('LIABILITY', LIABILITY_GROUPS, -1);
    total('TOTAL', 'TOTAL KEWAJIBAN', liabilityCents);

    header('SECTION', 'EKUITAS');
    const equityAccountsCents = section('EQUITY', EQUITY_GROUPS, -1);
    header('GROUP', 'Laba (Rugi)');
    rows.push({
      rowType: 'ACCOUNT',
      accountId: null,
      accountCode: null,
      accountName: 'Laba (Rugi) Belum Ditutup',
      amount: fromCents(currentEarningsCents),
    });
    total('SUBTOTAL', 'Jumlah Laba (Rugi)', currentEarningsCents);
    const equityCents = equityAccountsCents + currentEarningsCents;
    total('TOTAL', 'TOTAL EKUITAS', equityCents);

    const liabilitiesAndEquityCents = liabilityCents + equityCents;
    total('TOTAL', 'TOTAL KEWAJIBAN + EKUITAS', liabilitiesAndEquityCents);

    return {
      rows,
      columns: buildColumns(),
      meta: {
        title: 'Neraca',
        subtitle: `Per ${formatDdMmYyyy(asOf)}`,
      },
      summary: {
        asOf,
        totalAssets: fromCents(assetCents),
        totalLiabilities: fromCents(liabilityCents),
        totalEquity: fromCents(equityCents),
        currentEarnings: fromCents(currentEarningsCents),
        totalLiabilitiesAndEquity: fromCents(liabilitiesAndEquityCents),
        difference: fromCents(assetCents - liabilitiesAndEquityCents),
      },
    };
  }
}

function buildColumns(): ExportColumn[] {
  return [
    { key: 'accountCode', label: 'Kode', width: 16, format: 'text' },
    { key: 'accountName', label: 'Nama Akun', width: 44, format: 'text' },
    { key: 'amount', label: 'Saldo', width: 20, format: 'currency' },
  ];
}

function fromCents(cents: number): number {
  return cents / 100;
}

function formatDdMmYyyy(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}
