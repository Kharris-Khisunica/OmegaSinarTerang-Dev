<script setup lang="ts">
import type { Column } from '~/types/data-table'

// Neraca (feedback testing 10 Des 2026 #10, keputusan user 12 Des 2026 --
// belum dikonfirmasi ulang ke klien). BE GET /reports/balance-sheet?asOf=.
// Murni membaca jurnal (CLAUDE.md §0); TIDAK menunggu tutup bulan (§2.15,
// pasca-MVP) -- saldo laba-rugi yang belum ditutup tampil sebagai satu baris
// "Laba (Rugi) Belum Ditutup" di Ekuitas. MASTER+SUPERVISOR (pola Jurnal).
definePageMeta({ title: 'Neraca', roles: ['MASTER', 'SUPERVISOR'] })

type RowType = 'SECTION' | 'GROUP' | 'ACCOUNT' | 'SUBTOTAL' | 'TOTAL'
interface BalanceSheetRow extends Record<string, unknown> {
  rowType: RowType
  accountId: string | null
  accountCode: string | null
  accountName: string
  amount: number | null
}
interface BalanceSheetSummary {
  asOf: string
  totalAssets: number
  totalLiabilities: number
  totalEquity: number
  currentEarnings: number
  totalLiabilitiesAndEquity: number
  difference: number
}
interface BalanceSheetResponse {
  rows: BalanceSheetRow[]
  summary: BalanceSheetSummary
}

const api = useApi()
const { format: rupiah } = useRupiah()

const asOf = ref(new Date().toISOString().slice(0, 10))
const rows = ref<BalanceSheetRow[]>([])
const summary = ref<BalanceSheetSummary | null>(null)
const status = ref<'idle' | 'pending' | 'success' | 'error'>('idle')
const errorMessage = ref('')

async function load() {
  if (!asOf.value) return
  status.value = 'pending'
  errorMessage.value = ''
  try {
    const res = await api.get<BalanceSheetResponse>('/reports/balance-sheet', { asOf: asOf.value })
    rows.value = res.rows
    summary.value = res.summary
    status.value = 'success'
  } catch (err) {
    rows.value = []
    summary.value = null
    status.value = 'error'
    errorMessage.value = getErrorMessage(err, 'Gagal memuat neraca.')
  }
}

watch(asOf, load, { immediate: true })

const columns: Column<BalanceSheetRow>[] = [
  { key: 'accountCode', label: 'Kode', mono: true, width: '140px', format: v => (v as string | null) ?? '' },
  { key: 'accountName', label: 'Nama Akun', slot: 'accountName' },
  { key: 'amount', label: 'Saldo', align: 'right', format: v => (v === null ? '' : rupiah(v as number, { bare: true })) }
]

function rowClass(row: BalanceSheetRow): string {
  switch (row.rowType) {
    case 'SECTION': return 'font-bold bg-elevated/60'
    case 'GROUP': return 'font-semibold'
    case 'SUBTOTAL': return 'font-semibold border-t border-default'
    case 'TOTAL': return 'font-bold border-t-2 border-default bg-elevated/40'
    default: return ''
  }
}

const fileNamePrefix = computed(() => `neraca-${asOf.value}`)
</script>

<template>
  <div class="p-4 flex flex-col gap-4">
    <PageHeader description="Posisi aset, kewajiban, dan ekuitas per tanggal, disusun langsung dari jurnal. Laba-rugi yang belum ditutup tampil sebagai satu baris di Ekuitas.">
      <ExportButton
        v-if="rows.length > 0"
        endpoint="/reports/balance-sheet"
        :file-name-prefix="fileNamePrefix"
        :filters="() => ({ asOf })"
      />
    </PageHeader>

    <UFormField label="Per Tanggal">
      <DateInput
        v-model="asOf"
        class="w-44"
      />
    </UFormField>

    <UAlert
      v-if="summary && summary.difference !== 0"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-triangle"
      title="Neraca tidak seimbang"
      :description="`Selisih Aset − (Kewajiban + Ekuitas) = ${rupiah(summary.difference)}. Ada jurnal yang tidak balance — hubungi developer.`"
    />

    <div
      v-if="status === 'pending'"
      class="flex flex-col gap-2"
    >
      <USkeleton
        v-for="i in 8"
        :key="i"
        class="h-8 w-full"
      />
    </div>
    <UEmpty
      v-else-if="status === 'error'"
      icon="i-lucide-alert-triangle"
      title="Gagal memuat neraca"
      :description="errorMessage"
      :actions="[{ label: 'Coba lagi', onClick: load }]"
    />
    <DataTable
      v-else
      :rows="rows"
      :columns="columns"
      dense
      :searchable="false"
      empty-text="Belum ada jurnal sampai tanggal ini."
      :row-class="rowClass"
    >
      <template #accountName="{ row }">
        <span :class="row.rowType === 'ACCOUNT' ? 'pl-6' : row.rowType === 'GROUP' || row.rowType === 'SUBTOTAL' ? 'pl-3' : ''">
          {{ row.accountName }}
        </span>
      </template>
    </DataTable>
  </div>
</template>
