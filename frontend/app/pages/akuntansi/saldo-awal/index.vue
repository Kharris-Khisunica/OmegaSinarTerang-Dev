<script setup lang="ts">
// Halaman Saldo Awal (Hari 12) — tabel input manual lewat repeater
// <CrudFormPage> (stok, + piutang & hutang sejak need_fixing.md #21), plus
// IMPOR EXCEL (#21, opsi 4b): template usulan developer (belum keputusan
// klien), unggah -> backend mengurai jadi PRATINJAU (POST
// /opening-balance/import, tidak memposting) -> tombol Posting mengirim ke
// POST /opening-balance yang SAMA dengan form manual (satu alur, CLAUDE.md §3).
// Halaman Jurnal Manual tetap ditunda ke pasca-MVP (CLAUDE.md §0).
import type { Column } from '~/types/data-table'

definePageMeta({ title: 'Saldo Awal', roles: ['MASTER'] })

const api = useApi()
const toast = useToast()
const { schema, transformOut } = useOpeningBalanceSchema()
const { format: formatRupiah } = useRupiah()
const { format: qtyFmt } = useQty()

interface VerifyResult {
  lotValue: number
  ledgerValue: number
  difference: number
  roundingTolerance: number
}

// Selisih <= batas pembulatan = sisa round4(harga ÷ isi) per satuan dasar,
// bukan masalah data (jurnal Persediaan memakai nilai rupiah persis Excel).
const verifyStatus = computed(() => {
  const v = verifyResult.value
  if (!v) return null
  if (v.difference === 0) return 'ok'
  return Math.abs(v.difference) <= v.roundingTolerance ? 'rounding' : 'mismatch'
})

const verifyResult = ref<VerifyResult | null>(null)
const verifyError = ref('')

async function refreshVerify() {
  try {
    verifyResult.value = await api.get<VerifyResult>('/opening-balance/verify')
    verifyError.value = ''
  } catch (err) {
    verifyError.value = getErrorMessage(err, 'Gagal memuat verifikasi saldo awal.')
  }
}

onMounted(refreshVerify)

// ---- Impor Excel -----------------------------------------------------------
interface ImportedStockLine extends Record<string, unknown> {
  row: number
  productId: string
  productLabel: string
  qty: number
  unitName: string
  qtyBaseUnit: number
  unitCostInput: number
  unitCost: number
  lineValue: number
  // Feedback testing 10 Des 2026 #15: sheet "Stok BS" -> BAD_STOCK.
  warehouseType: 'STORE' | 'BAD_STOCK'
  supplierId: string | null
  supplierLabel: string | null
}
interface ImportedPartyLine extends Record<string, unknown> {
  row: number
  partyId: string
  partyLabel: string
  amount: number
  description?: string
}
// Feedback testing 10 Des 2026 #11: barang titipan "gudang kedua" yang sudah
// dibeli sebelum saldo awal — tanpa nilai, tanpa stok/jurnal.
interface ImportedTitipanLine extends Record<string, unknown> {
  row: number
  customerId: string
  customerLabel: string
  productId: string
  productLabel: string
  qty: number
  unitName: string
  qtyBaseUnit: number
}
interface ImportError extends Record<string, unknown> {
  sheet: string
  row: number
  message: string
}
interface ImportResult {
  stockLines: ImportedStockLine[]
  receivableLines: ImportedPartyLine[]
  payableLines: ImportedPartyLine[]
  titipanLines: ImportedTitipanLine[]
  errors: ImportError[]
}
interface WarehouseOption { id: string, warehouseType: string, isDefault: boolean }

const fileInput = ref<HTMLInputElement | null>(null)
const importing = ref(false)
const posting = ref(false)
const importError = ref('')
const preview = ref<ImportResult | null>(null)

async function downloadTemplate() {
  try {
    const blob = await api.getBlob('/opening-balance/template')
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'template-saldo-awal.xlsx'
    a.click()
    URL.revokeObjectURL(url)
  } catch (err) {
    importError.value = getErrorMessage(err, 'Gagal mengunduh template.')
  }
}

async function onFileChosen(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  importError.value = ''
  preview.value = null
  importing.value = true
  try {
    const body = new FormData()
    body.append('file', file)
    preview.value = await api.post<ImportResult>('/opening-balance/import', body)
  } catch (err) {
    importError.value = getErrorMessage(err, 'Gagal membaca file Excel.')
  } finally {
    importing.value = false
  }
}

const storeLines = computed(() => preview.value?.stockLines.filter(l => l.warehouseType !== 'BAD_STOCK') ?? [])
const badStockLines = computed(() => preview.value?.stockLines.filter(l => l.warehouseType === 'BAD_STOCK') ?? [])

const previewTotals = computed(() => {
  const p = preview.value
  if (!p) return null
  return {
    stock: storeLines.value.reduce((s, l) => s + l.lineValue, 0),
    badStock: badStockLines.value.reduce((s, l) => s + l.lineValue, 0),
    receivable: p.receivableLines.reduce((s, l) => s + l.amount, 0),
    payable: p.payableLines.reduce((s, l) => s + l.amount, 0)
  }
})

async function postImport() {
  const p = preview.value
  if (!p || p.errors.length > 0) return
  if (!window.confirm('Posting saldo awal dari file ini? Jurnal & lot pembuka akan dibuat.')) return
  posting.value = true
  importError.value = ''
  try {
    const warehouseIdByType: Record<string, string> = {}
    if (p.stockLines.length > 0) {
      const res = await api.get<{ data: WarehouseOption[] }>('/warehouses', { limit: 100 })
      for (const type of new Set(p.stockLines.map(l => l.warehouseType))) {
        const id = (res.data.find(w => w.warehouseType === type && w.isDefault)
          ?? res.data.find(w => w.warehouseType === type))?.id
        if (!id) throw new Error(`Gudang ${type === 'BAD_STOCK' ? 'Bad Stock' : 'STORE'} default belum ditemukan.`)
        warehouseIdByType[type] = id
      }
    }
    await api.post('/opening-balance', {
      stockLines: p.stockLines.map(l => ({
        productId: l.productId,
        warehouseId: warehouseIdByType[l.warehouseType],
        qtyBaseUnit: l.qtyBaseUnit,
        unitCost: l.unitCost,
        lineValue: l.lineValue,
        supplierId: l.supplierId ?? undefined
      })),
      receivableLines: p.receivableLines.map(l => ({ customerId: l.partyId, amount: l.amount, description: l.description })),
      payableLines: p.payableLines.map(l => ({ supplierId: l.partyId, amount: l.amount, description: l.description })),
      titipanLines: (p.titipanLines ?? []).map(l => ({ customerId: l.customerId, productId: l.productId, qtyBaseUnit: l.qtyBaseUnit }))
    })
    toast.add({ title: 'Saldo awal dari Excel terposting', color: 'success' })
    preview.value = null
    await refreshVerify()
  } catch (err) {
    importError.value = getErrorMessage(err, 'Gagal memposting saldo awal.')
  } finally {
    posting.value = false
  }
}

const stockColumns: Column<ImportedStockLine>[] = [
  { key: 'row', label: 'Baris', width: '60px' },
  { key: 'productLabel', label: 'Produk' },
  { key: 'qty', label: 'Qty', align: 'right', format: (_v, r) => `${qtyFmt(r.qty)} ${r.unitName}` },
  { key: 'unitCostInput', label: 'Harga Pokok / Satuan', align: 'right', format: v => formatRupiah(v as number, { bare: true }) },
  { key: 'qtyBaseUnit', label: 'Nilai', align: 'right', format: (_v, r) => formatRupiah(r.lineValue, { bare: true }) }
]
const badStockColumns: Column<ImportedStockLine>[] = [
  ...stockColumns,
  { key: 'supplierLabel', label: 'Supplier Asal', format: v => (v as string | null) ?? '— (tidak bisa diretur ke supplier)' }
]
const partyColumns: Column<ImportedPartyLine>[] = [
  { key: 'row', label: 'Baris', width: '60px' },
  { key: 'partyLabel', label: 'Pihak' },
  { key: 'amount', label: 'Nominal', align: 'right', format: v => formatRupiah(v as number, { bare: true }) },
  { key: 'description', label: 'Keterangan', format: v => (v as string | undefined) ?? '' }
]
const titipanColumns: Column<ImportedTitipanLine>[] = [
  { key: 'row', label: 'Baris', width: '60px' },
  { key: 'customerLabel', label: 'Pelanggan' },
  { key: 'productLabel', label: 'Produk' },
  { key: 'qty', label: 'Qty', align: 'right', format: (_v, r) => `${qtyFmt(r.qty)} ${r.unitName}` }
]
const errorColumns: Column<ImportError>[] = [
  { key: 'sheet', label: 'Sheet', width: '100px' },
  { key: 'row', label: 'Baris', width: '60px' },
  { key: 'message', label: 'Masalah' }
]
</script>

<template>
  <div class="p-4 flex flex-col gap-4">
    <UAlert
      v-if="verifyError"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-triangle"
      title="Verifikasi gagal dimuat"
      :description="verifyError"
    />
    <UAlert
      v-else-if="verifyResult"
      :color="verifyStatus === 'mismatch' ? 'warning' : 'success'"
      variant="subtle"
      :icon="verifyStatus === 'mismatch' ? 'i-lucide-alert-triangle' : 'i-lucide-check-circle-2'"
      :title="verifyStatus === 'ok'
        ? 'Saldo awal seimbang'
        : verifyStatus === 'rounding'
          ? `Saldo awal seimbang (sisa pembulatan harga pokok ${formatRupiah(verifyResult.difference)})`
          : `Selisih saldo awal: ${formatRupiah(verifyResult.difference)}`"
      :description="`Nilai lot pembuka ${formatRupiah(verifyResult.lotValue)} vs saldo akun Persediaan ${formatRupiah(verifyResult.ledgerValue)} (sumber: source_type = OPENING_BALANCE).`"
    />

    <OpeningCashCard />

    <UPageCard
      title="Impor dari Excel"
      description="Unduh template, isi sheet Stok / Stok BS / Piutang / Hutang / Titipan, lalu unggah. File hanya dibaca sebagai pratinjau — posting terjadi setelah tombol Posting ditekan."
    >
      <div class="flex flex-col gap-3">
        <div class="flex items-center gap-2 flex-wrap">
          <UButton
            icon="i-lucide-download"
            color="neutral"
            variant="subtle"
            @click="downloadTemplate"
          >
            Unduh Template
          </UButton>
          <UButton
            icon="i-lucide-upload"
            :loading="importing"
            @click="fileInput?.click()"
          >
            Unggah File Excel
          </UButton>
          <input
            ref="fileInput"
            type="file"
            accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            class="hidden"
            @change="onFileChosen"
          >
        </div>

        <UAlert
          v-if="importError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-triangle"
          :title="importError"
        />

        <template v-if="preview">
          <UAlert
            v-if="preview.errors.length > 0"
            color="error"
            variant="subtle"
            icon="i-lucide-alert-triangle"
            :title="`${preview.errors.length} baris bermasalah — perbaiki file lalu unggah ulang. Posting dinonaktifkan.`"
          />
          <DataTable
            v-if="preview.errors.length > 0"
            :rows="preview.errors"
            :columns="errorColumns as Column<Record<string, unknown>>[]"
            dense
            zebra
            :searchable="false"
          />

          <h3 class="text-sm font-semibold">
            Stok Toko ({{ storeLines.length }} baris · {{ formatRupiah(previewTotals!.stock) }})
          </h3>
          <DataTable
            :rows="storeLines"
            :columns="stockColumns as Column<Record<string, unknown>>[]"
            dense
            zebra
            :searchable="false"
            empty-text="< Tidak ada baris stok >"
          />
          <h3 class="text-sm font-semibold">
            Stok Bad Stock ({{ badStockLines.length }} baris · {{ formatRupiah(previewTotals!.badStock) }})
          </h3>
          <DataTable
            :rows="badStockLines"
            :columns="badStockColumns as Column<Record<string, unknown>>[]"
            dense
            zebra
            :searchable="false"
            empty-text="< Tidak ada baris Bad Stock >"
          />
          <h3 class="text-sm font-semibold">
            Piutang ({{ preview.receivableLines.length }} baris · {{ formatRupiah(previewTotals!.receivable) }})
          </h3>
          <DataTable
            :rows="preview.receivableLines"
            :columns="partyColumns as Column<Record<string, unknown>>[]"
            dense
            zebra
            :searchable="false"
            empty-text="< Tidak ada baris piutang >"
          />
          <h3 class="text-sm font-semibold">
            Hutang ({{ preview.payableLines.length }} baris · {{ formatRupiah(previewTotals!.payable) }})
          </h3>
          <DataTable
            :rows="preview.payableLines"
            :columns="partyColumns as Column<Record<string, unknown>>[]"
            dense
            zebra
            :searchable="false"
            empty-text="< Tidak ada baris hutang >"
          />
          <h3 class="text-sm font-semibold">
            Titipan Pelanggan ({{ preview.titipanLines?.length ?? 0 }} baris · tanpa nilai, bukan stok toko)
          </h3>
          <DataTable
            :rows="preview.titipanLines ?? []"
            :columns="titipanColumns as Column<Record<string, unknown>>[]"
            dense
            zebra
            :searchable="false"
            empty-text="< Tidak ada baris titipan >"
          />

          <div class="flex items-center gap-2">
            <UButton
              icon="i-lucide-check"
              :loading="posting"
              :disabled="posting || preview.errors.length > 0"
              @click="postImport"
            >
              Posting Saldo Awal dari File
            </UButton>
            <UButton
              color="neutral"
              variant="ghost"
              @click="preview = null"
            >
              Batalkan Pratinjau
            </UButton>
          </div>
        </template>
      </div>
    </UPageCard>

    <CrudFormPage
      title="Saldo Awal"
      endpoint="/opening-balance"
      :schema="schema"
      back-to="/"
      :transform-out="transformOut"
      hide-save-and-new
      :on-success="refreshVerify"
    />
  </div>
</template>
