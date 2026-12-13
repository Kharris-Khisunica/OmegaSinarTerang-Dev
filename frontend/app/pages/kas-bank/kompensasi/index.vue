<script setup lang="ts">
import type { Column } from '~/types/data-table'
import type { SelectOption } from '~/types/crud-form'
import type { CustomerLookup } from '~/composables/useSalesInvoiceLookups'
import type { SupplierLookup } from '~/composables/usePurchaseInvoiceLookups'

// Kompensasi Hutang-Piutang (dokumen `KP`, 12 Des 2026 — feedback testing
// 10 Des #5, belum dikonfirmasi ulang ke klien). Barter: toko membeli 100 jt
// dari Bapak A (Faktur Pembelian), Bapak A membeli 70 jt (Faktur Penjualan)
// -> 70 jt dikompensasi di sini, sisa hutang 30 jt dibayar lewat Pengeluaran
// Kas biasa. Jurnal: Hutang Usaha (D) / Piutang (K). Master pelanggan &
// supplier terpisah, jadi Bapak A dipilih dua kali (sebagai pelanggan DAN
// sebagai supplier).
definePageMeta({ title: 'Kompensasi Hutang-Piutang', roles: ['MASTER', 'OPERATOR'] })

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
interface OpenInvoiceApiRow {
  invoiceId: string
  invoiceNumber: string
  invoiceDate: string
  totalAmount: number
  outstanding: number
}
interface PickRow extends Record<string, unknown> {
  invoiceId: string
  invoiceNumber: string
  invoiceDate: string
  totalAmount: number
  outstanding: number
  checked: boolean
  amount: number | undefined
}
type Side = 'SALES' | 'PURCHASE'

const api = useApi()
const toast = useToast()
const { format: rupiah } = useRupiah()
const { loadCustomerMap } = useSalesInvoiceLookups()
const { loadSupplierMap } = usePurchaseInvoiceLookups()

function ddmmyyyy(value: string | null | undefined): string {
  return formatDate(value).split('/').join('-')
}
function todayIso(): string {
  return new Date().toISOString().slice(0, 10)
}
function cents(v: number | undefined): number {
  return Math.round((v ?? 0) * 100)
}

// ---- Data pendukung ---------------------------------------------------------
const customerMap = ref<Map<string, CustomerLookup>>(new Map())
const supplierMap = ref<Map<string, SupplierLookup>>(new Map())
const loadError = ref('')

onMounted(async () => {
  try {
    const [customers, suppliers] = await Promise.all([loadCustomerMap(), loadSupplierMap()])
    customerMap.value = customers
    supplierMap.value = suppliers
  } catch (err) {
    loadError.value = getErrorMessage(err, 'Gagal memuat data pelanggan/supplier.')
  }
})

const customerOptions = computed<SelectOption[]>(() =>
  [...customerMap.value.values()].filter(c => c.isActive).map(c => ({ label: `${c.code} - ${c.name}`, value: c.id })))
const supplierOptions = computed<SelectOption[]>(() =>
  [...supplierMap.value.values()].map(s => ({ label: `${s.displayCode} - ${s.name}`, value: s.id })))

// ---- Daftar -----------------------------------------------------------------
const table = ref()
const selectedRow = ref<CompensationRow | null>(null)

const columns: Column<CompensationRow>[] = [
  { key: 'compensationNumber', label: 'No. Bukti', mono: true },
  { key: 'compensationDate', label: 'Tanggal', format: v => ddmmyyyy(v as string) },
  { key: 'customerName', label: 'Pelanggan' },
  { key: 'supplierName', label: 'Supplier' },
  { key: 'amount', label: 'Nilai Kompensasi', align: 'right', format: v => rupiah(v as number, { bare: true }) },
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
const entriDirty = ref(false)
const compensationDate = ref(todayIso())
const customerId = ref<string | undefined>(undefined)
const supplierId = ref<string | undefined>(undefined)
const notes = ref('')
const salesRows = ref<PickRow[]>([])
const purchaseRows = ref<PickRow[]>([])
const loadingSales = ref(false)
const loadingPurchase = ref(false)
const submitting = ref(false)
const bannerError = ref('')

function openEntri() {
  compensationDate.value = todayIso()
  customerId.value = undefined
  supplierId.value = undefined
  notes.value = ''
  salesRows.value = []
  purchaseRows.value = []
  bannerError.value = ''
  entriDirty.value = false
  entriOpen.value = true
}

async function loadOpenInvoices(side: Side, partyId: string | undefined) {
  const target = side === 'SALES' ? salesRows : purchaseRows
  const loading = side === 'SALES' ? loadingSales : loadingPurchase
  target.value = []
  if (!partyId) return
  loading.value = true
  try {
    const res = await api.get<{ invoices: OpenInvoiceApiRow[] }>('/payments/open-invoices', {
      invoiceType: side, partyId, limit: 200
    })
    target.value = res.invoices.map(inv => ({ ...inv, checked: false, amount: undefined }))
  } catch (err) {
    bannerError.value = getErrorMessage(err, 'Gagal memuat faktur terbuka.')
  } finally {
    loading.value = false
  }
}
watch(customerId, (id) => {
  entriDirty.value = true
  loadOpenInvoices('SALES', id)
})
watch(supplierId, (id) => {
  entriDirty.value = true
  loadOpenInvoices('PURCHASE', id)
})

function toggleRow(row: PickRow, checked: boolean) {
  row.checked = checked
  row.amount = checked ? row.outstanding : undefined
  entriDirty.value = true
}

const salesTotal = computed(() => salesRows.value.filter(r => r.checked).reduce((s, r) => s + cents(r.amount), 0) / 100)
const purchaseTotal = computed(() => purchaseRows.value.filter(r => r.checked).reduce((s, r) => s + cents(r.amount), 0) / 100)
const balanced = computed(() => salesTotal.value > 0 && cents(salesTotal.value) === cents(purchaseTotal.value))

// Sisi yang lebih besar dipangkas FIFO (faktur tertua dulu tetap penuh)
// sampai sama dengan sisi yang lebih kecil — kasus baku 100 jt vs 70 jt
// jadi 70 jt / 70 jt, sisa 30 jt tetap jadi hutang.
function balanceAutomatically() {
  const target = Math.min(cents(salesTotal.value), cents(purchaseTotal.value))
  if (target <= 0) {
    bannerError.value = 'Centang minimal satu faktur penjualan dan satu faktur pembelian dulu.'
    return
  }
  for (const rows of [salesRows.value, purchaseRows.value]) {
    let remaining = target
    for (const row of rows.filter(r => r.checked)) {
      const take = Math.min(cents(row.outstanding), remaining)
      row.amount = take / 100
      remaining -= take
      if (take === 0) row.checked = false
    }
  }
  bannerError.value = ''
}

function rowError(row: PickRow): string | null {
  if (!row.checked) return null
  if (!(cents(row.amount) > 0)) return 'Nilai wajib > 0'
  if (cents(row.amount) > cents(row.outstanding)) return 'Melebihi sisa'
  return null
}

function validate(): string | null {
  if (!compensationDate.value) return 'Tanggal wajib diisi.'
  if (!customerId.value) return 'Pilih pihak sebagai pelanggan.'
  if (!supplierId.value) return 'Pilih pihak sebagai supplier.'
  const checkedSales = salesRows.value.filter(r => r.checked)
  const checkedPurchase = purchaseRows.value.filter(r => r.checked)
  if (checkedSales.length === 0) return 'Centang minimal satu faktur penjualan (piutang).'
  if (checkedPurchase.length === 0) return 'Centang minimal satu faktur pembelian (hutang).'
  for (const row of [...checkedSales, ...checkedPurchase]) {
    const e = rowError(row)
    if (e) return `${row.invoiceNumber}: ${e}.`
  }
  if (!balanced.value) {
    return `Total piutang (${rupiah(salesTotal.value)}) harus sama dengan total hutang (${rupiah(purchaseTotal.value)}). Klik "Seimbangkan Otomatis".`
  }
  return null
}

async function submit() {
  const err = validate()
  if (err) {
    bannerError.value = err
    return
  }
  bannerError.value = ''
  submitting.value = true
  try {
    const lines = [
      ...salesRows.value.filter(r => r.checked).map(r => ({ invoiceType: 'SALES', invoiceId: r.invoiceId, amount: r.amount })),
      ...purchaseRows.value.filter(r => r.checked).map(r => ({ invoiceType: 'PURCHASE', invoiceId: r.invoiceId, amount: r.amount }))
    ]
    const result = await api.post<{ compensation: { id: string, compensationNumber: string } }>('/compensations', {
      compensationDate: compensationDate.value,
      customerId: customerId.value,
      supplierId: supplierId.value,
      notes: notes.value || undefined,
      lines
    })
    entriOpen.value = false
    table.value?.reload()
    const id = result.compensation.id
    toast.add({
      title: `${result.compensation.compensationNumber} tersimpan`,
      description: `Nilai kompensasi ${rupiah(salesTotal.value)}.`,
      color: 'success',
      actions: [{ label: 'Lihat Detail', onClick: () => { navigateTo(`/kas-bank/kompensasi/${id}`) } }]
    })
  } catch (err2) {
    bannerError.value = getErrorMessage(err2, 'Gagal menyimpan kompensasi.')
  } finally {
    submitting.value = false
  }
}

const pickColumns: Column<PickRow>[] = [
  { key: 'checked', label: '', slot: 'checkedCell', width: '2.5rem' },
  { key: 'invoiceNumber', label: 'No. Faktur', mono: true },
  { key: 'invoiceDate', label: 'Tanggal', format: v => ddmmyyyy(v as string) },
  { key: 'totalAmount', label: 'Total', align: 'right', format: v => rupiah(v as number, { bare: true }) },
  { key: 'outstanding', label: 'Sisa', align: 'right', format: v => rupiah(v as number, { bare: true }) },
  { key: 'amount', label: 'Dikompensasi', slot: 'amountCell', width: '11rem' }
]
</script>

<template>
  <div class="p-4 flex flex-col gap-4">
    <PageHeader />

    <UAlert
      v-if="loadError"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-triangle"
      :title="loadError"
    />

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
            @click="openEntri"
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

    <UModal
      v-model:open="entriOpen"
      title="Kompensasi Hutang-Piutang"
      description="Saling hapus hutang toko ke pihak ini dengan piutang pihak ini ke toko. Jual-belinya tetap dicatat lewat Faktur Penjualan & Faktur Pembelian biasa."
      :ui="{ content: 'sm:max-w-[min(1200px,95vw)]' }"
      :dismissible="!entriDirty"
    >
      <template #body>
        <div class="flex flex-col gap-4">
          <UAlert
            v-if="bannerError"
            color="error"
            variant="subtle"
            icon="i-lucide-alert-triangle"
            :title="bannerError"
            :close="{ icon: 'i-lucide-x', color: 'neutral', variant: 'link' }"
            @update:open="bannerError = ''"
          />

          <div class="grid grid-cols-3 gap-x-4 gap-y-1.5">
            <UFormField label="Tanggal">
              <DateInput
                v-model="compensationDate"
                class="w-full"
              />
            </UFormField>
            <UFormField
              label="Sebagai Pelanggan (piutang)"
              required
            >
              <UInputMenu
                v-model="customerId"
                value-key="value"
                :items="customerOptions"
                placeholder="Pilih pelanggan..."
                class="w-full"
              />
            </UFormField>
            <UFormField
              label="Sebagai Supplier (hutang)"
              required
            >
              <UInputMenu
                v-model="supplierId"
                value-key="value"
                :items="supplierOptions"
                placeholder="Pilih supplier..."
                class="w-full"
              />
            </UFormField>
            <UFormField
              label="Keterangan"
              class="col-span-3"
            >
              <UInput
                v-model="notes"
                placeholder="opsional, mis. barter minyak 100 karton"
                class="w-full"
              />
            </UFormField>
          </div>

          <div class="grid grid-cols-2 gap-4">
            <div
              v-for="side in (['SALES', 'PURCHASE'] as const)"
              :key="side"
              class="flex flex-col gap-2"
            >
              <span class="text-sm font-medium">
                {{ side === 'SALES' ? 'Faktur Penjualan terbuka (piutang pihak ini)' : 'Faktur Pembelian terbuka (hutang toko)' }}
              </span>
              <UEmpty
                v-if="!(side === 'SALES' ? customerId : supplierId)"
                icon="i-lucide-search"
                :title="side === 'SALES' ? 'Pilih pelanggan dulu' : 'Pilih supplier dulu'"
              />
              <USkeleton
                v-else-if="side === 'SALES' ? loadingSales : loadingPurchase"
                class="h-24 w-full"
              />
              <DataTable
                v-else
                :rows="(side === 'SALES' ? salesRows : purchaseRows) as unknown as Record<string, unknown>[]"
                :columns="pickColumns as Column<Record<string, unknown>>[]"
                dense
                zebra
                :searchable="false"
                empty-text="< Tidak ada faktur terbuka >"
              >
                <template #checkedCell="{ row }">
                  <UCheckbox
                    :model-value="(row as unknown as PickRow).checked"
                    @update:model-value="(v: boolean | 'indeterminate') => toggleRow(row as unknown as PickRow, v === true)"
                  />
                </template>
                <template #amountCell="{ row }">
                  <template v-if="(row as unknown as PickRow).checked">
                    <MoneyInput
                      v-model="(row as unknown as PickRow).amount"
                      placeholder="0"
                      :min="0"
                      @update:model-value="entriDirty = true"
                    />
                    <p
                      v-if="rowError(row as unknown as PickRow)"
                      class="text-xs text-error mt-1"
                    >
                      {{ rowError(row as unknown as PickRow) }}
                    </p>
                  </template>
                  <span
                    v-else
                    class="text-muted"
                  >-</span>
                </template>
              </DataTable>
            </div>
          </div>

          <div class="flex items-center justify-between gap-4 rounded-md border border-default px-3 py-2">
            <div class="flex gap-6 text-sm">
              <span>Piutang dikompensasi: <b class="tabular-nums">{{ rupiah(salesTotal, { bare: true }) }}</b></span>
              <span>Hutang dikompensasi: <b class="tabular-nums">{{ rupiah(purchaseTotal, { bare: true }) }}</b></span>
              <UBadge
                :color="balanced ? 'success' : 'warning'"
                variant="subtle"
              >
                {{ balanced ? 'Seimbang' : 'Belum seimbang' }}
              </UBadge>
            </div>
            <UButton
              icon="i-lucide-scale"
              color="neutral"
              variant="subtle"
              size="sm"
              @click="balanceAutomatically"
            >
              Seimbangkan Otomatis
            </UButton>
          </div>
          <p class="text-xs text-muted">
            Sisa hutang setelah kompensasi dibayar lewat Pengeluaran Kas; sisa piutang ditagih lewat Penerimaan Kas seperti biasa.
          </p>
        </div>
      </template>
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton
            color="neutral"
            variant="ghost"
            @click="entriOpen = false"
          >
            Batal
          </UButton>
          <UButton
            icon="i-lucide-save"
            :loading="submitting"
            :disabled="submitting"
            @click="submit"
          >
            Simpan
          </UButton>
        </div>
      </template>
    </UModal>
  </div>
</template>
