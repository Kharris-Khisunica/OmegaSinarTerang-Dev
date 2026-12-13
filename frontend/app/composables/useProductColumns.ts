import type { Column } from '~/types/data-table'

export interface ProductRow extends Record<string, unknown> {
  id: string
  code: string
  displayName: string
  baseUnit: string
  isBkp: boolean
  isActive: boolean
  unitConversions: { unitName: string, level: number, qtyInBaseUnit?: string }[]
  /** Hanya ada untuk MASTER/SUPERVISOR (includeCost, feedback 10 Des #7). Per satuan dasar. */
  latestUnitCost?: number
}

/**
 * Harga pokok terakhir (lot terbaru ber-harga > 0, definisi sama batas
 * jual-rugi §2.17) ditampilkan per SATUAN TERBESAR — 99% transaksi klien
 * memakai satuan terbesar. Hanya untuk MASTER/SUPERVISOR (feedback 10 Des #7).
 */
export function productCostColumn(): Column<ProductRow> {
  const { format: rupiah } = useRupiah()
  return {
    key: 'latestUnitCost',
    label: 'Harga Pokok',
    align: 'right',
    format: (v, row) => {
      const cost = v as number | undefined
      if (!cost) return '-'
      const largest = [...(row.unitConversions ?? [])]
        .filter(u => Number(u.qtyInBaseUnit) > 0)
        .sort((a, b) => Number(b.qtyInBaseUnit) - Number(a.qtyInBaseUnit))[0]
      if (!largest) return `${rupiah(cost, { bare: true })} / ${row.baseUnit}`
      return `${rupiah(Math.round(cost * Number(largest.qtyInBaseUnit) * 100) / 100, { bare: true })} / ${largest.unitName}`
    }
  }
}

export function useProductColumns(): Column<ProductRow>[] {
  return [
    { key: 'code', label: 'Kode', width: '120px', mono: true },
    { key: 'displayName', label: 'Nama Produk' },
    { key: 'baseUnit', label: 'Satuan Dasar', width: '140px' },
    {
      key: 'unitConversions',
      label: 'Konversi',
      format: (v) => {
        const rows = v as { unitName: string, level: number }[] | undefined
        if (!rows || !rows.length) return '-'
        // Terbesar ke terkecil (level tinggi = besar), konsisten dengan urutan input di form.
        return [...rows].sort((a, b) => b.level - a.level).map(r => r.unitName).join(', ')
      }
    },
    { key: 'isBkp', label: 'BKP', align: 'center', format: v => (v ? 'Ya' : '-') },
    { key: 'isActive', label: 'Status', align: 'center', format: v => (v ? 'Aktif' : 'Nonaktif') }
  ]
}

/**
 * Kolom + query daftar Master Produk (index/create/edit memakai yang sama).
 * Feedback testing 10 Des 2026 #7: kolom Harga Pokok & includeCost HANYA
 * untuk MASTER/SUPERVISOR — backend juga mengabaikan includeCost untuk
 * OPERATOR, jadi ini bukan satu-satunya penjaga.
 */
export function useProductListConfig() {
  const { activeRole } = useAuthUser()
  const canViewCost = computed(() => activeRole.value === 'MASTER' || activeRole.value === 'SUPERVISOR')
  const baseColumns = useProductColumns()
  const costColumn = productCostColumn()
  const columns = computed<Column<ProductRow>[]>(() => {
    if (!canViewCost.value) return baseColumns
    const i = baseColumns.findIndex(c => c.key === 'unitConversions')
    return [...baseColumns.slice(0, i + 1), costColumn, ...baseColumns.slice(i + 1)]
  })
  const staticQuery = computed(() => (canViewCost.value ? { includeCost: true } : undefined))
  return { columns, staticQuery }
}
