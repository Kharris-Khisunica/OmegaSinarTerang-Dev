<script setup lang="ts">
import type { Column } from '~/types/data-table'

// Barter Barang, dulu "Kompensasi Hutang-Piutang" (dokumen `KP`, 12 Des 2026 — feedback testing
// 10 Des #5, belum dikonfirmasi ulang ke klien). Barter: toko membeli 100 jt
// dari Bapak A (Faktur Pembelian), Bapak A membeli 70 jt (Faktur Penjualan)
// -> 70 jt dibarter di sini, sisa hutang 30 jt dibayar lewat Pengeluaran
// Kas biasa. Jurnal: Hutang Usaha (D) / Piutang (K). Master pelanggan &
// supplier terpisah, jadi Bapak A dipilih dua kali (sebagai pelanggan DAN
// sebagai supplier).
definePageMeta({ title: 'Barter Barang', roles: ['MASTER', 'OPERATOR'] })

interface CompensationRow extends Record<string, unknown> {
  id: string
  compensationNumber: string
  compensationDate: string
  customerName: string
  supplierName: string
  amount: number
  postingStatus: 'POSTED' | 'VOIDED'
  printStatus: 'NOT_PRINTED' | 'PRINTED' | 'PRINT_CANCELLED'
}

const toast = useToast()
const { format: rupiah } = useRupiah()

function ddmmyyyy(value: string | null | undefined): string {
  return formatDate(value).split('/').join('-')
}
// ---- Daftar -----------------------------------------------------------------
const table = ref()
const selectedRow = ref<CompensationRow | null>(null)

const columns: Column<CompensationRow>[] = [
  { key: 'compensationNumber', label: 'No. Bukti', mono: true },
  { key: 'compensationDate', label: 'Tanggal', format: v => ddmmyyyy(v as string) },
  { key: 'customerName', label: 'Pelanggan' },
  { key: 'supplierName', label: 'Supplier' },
  { key: 'amount', label: 'Nilai Barter', align: 'right', format: v => rupiah(v as number, { bare: true }) },
  { key: 'postingStatus', label: 'Status', align: 'center', slot: 'statusBadge' },
  { key: 'printStatus', label: 'P', align: 'center', slot: 'printCheck' }
]

function onRowClick(row: CompensationRow) {
  selectedRow.value = row
}
function goToDetailSelected() {
  if (selectedRow.value) navigateTo(`/kas-bank/kompensasi/${selectedRow.value.id}`)
}

// ---- Entri ------------------------------------------------------------------
const entriOpen = ref(false)

function onSaved(saved: { id: string, compensationNumber: string, amount: number }) {
  table.value?.reload()
  toast.add({
    title: `${saved.compensationNumber} tersimpan`,
    description: `Nilai barter ${rupiah(saved.amount)}.`,
    color: 'success',
    actions: [{ label: 'Lihat Detail', onClick: () => { navigateTo(`/kas-bank/kompensasi/${saved.id}`) } }]
  })
}
</script>

<template>
  <div class="p-4 flex flex-col gap-4">
    <PageHeader />

    <DataTable
      ref="table"
      endpoint="/compensations"
      :columns="columns"
      :on-row-click="onRowClick"
      :on-row-dblclick="goToDetailSelected"
      selectable
      dense
      zebra
      search-placeholder="Cari nomor bukti, pelanggan, atau supplier..."
      :default-sort="{ key: 'compensationNumber', dir: 'desc' }"
    >
      <template #toolbar>
        <div class="flex items-center gap-1">
          <UButton
            icon="i-lucide-plus"
            @click="entriOpen = true"
          >
            Entri
          </UButton>
          <UButton
            icon="i-lucide-refresh-cw"
            color="neutral"
            variant="ghost"
            @click="table?.reload()"
          >
            Refresh
          </UButton>
          <UButton
            icon="i-lucide-eye"
            color="neutral"
            variant="ghost"
            :disabled="!selectedRow"
            @click="goToDetailSelected"
          >
            View Detail
          </UButton>
        </div>
      </template>
      <template #statusBadge="{ value }">
        <UBadge
          :color="value === 'VOIDED' ? 'error' : 'success'"
          variant="subtle"
        >
          {{ value === 'VOIDED' ? 'Dibatalkan' : 'Terposting' }}
        </UBadge>
      </template>
      <template #printCheck="{ value }">
        <UCheckbox
          :model-value="value === 'PRINTED' || value === 'PRINT_CANCELLED'"
          disabled
        />
      </template>
    </DataTable>

    <BarterFormModal
      v-model:open="entriOpen"
      @saved="onSaved"
    />
  </div>
</template>
