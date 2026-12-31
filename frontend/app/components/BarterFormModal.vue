<script setup lang="ts">
import type { Column } from '~/types/data-table'
import type { SelectOption } from '~/types/crud-form'
import type { CustomerLookup } from '~/composables/useSalesInvoiceLookups'
import type { SupplierLookup } from '~/composables/usePurchaseInvoiceLookups'

/**
 * Form Barter Barang (dokumen `KP`) — dipakai Entri (daftar) dan Ubah (detail,
 * PATCH /compensations/:id/revise, pola §2.16a) lewat prop `revise`.
 */
export interface BarterReviseSource {
  id: string
  compensationNumber: string
  compensationDate: string
  customerId: string
  supplierId: string
  notes: string | null
  /** Alasan Batal Cetak, kalau dokumen sudah dicetak. */
  reason?: string
  lines: {
    invoiceType: 'SALES' | 'PURCHASE'
    invoiceId: string
    invoiceNumber: string
    invoiceDate: string
    invoiceTotal: number
    amount: number
    outstandingExcludingThis: number
  }[]
}

const props = defineProps<{ revise?: BarterReviseSource }>()
const open = defineModel<boolean>('open', { required: true })
const emit = defineEmits<{
  saved: [saved: { id: string, compensationNumber: string, amount: number }]
}>()

interface SavedCompensation { id: string, compensationNumber: string }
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
const { withStepUp } = useStepUp()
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

// ---- Isi form ---------------------------------------------------------------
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

// Nomor urut muat per sisi -- jawaban lama yang datang belakangan (pihak
// diganti cepat) tidak boleh menimpa daftar pihak yang baru.
const loadSeq: Record<Side, number> = { SALES: 0, PURCHASE: 0 }

async function loadOpenInvoices(side: Side, partyId: string | undefined) {
  const target = side === 'SALES' ? salesRows : purchaseRows
  const loading = side === 'SALES' ? loadingSales : loadingPurchase
  const seq = ++loadSeq[side]
  target.value = []
  if (!partyId) {
    loading.value = false
    return
  }
  loading.value = true
  try {
    const res = await api.get<{ invoices: OpenInvoiceApiRow[] }>('/payments/open-invoices', {
      invoiceType: side, partyId
    })
    if (seq !== loadSeq[side]) return
    // Mode ubah: faktur yang dipakai barter ini tampil tercentang dengan sisa
    // SEANDAINYA barter ini tidak ada, termasuk yang sudah lunas olehnya (tidak
    // ada lagi di daftar faktur terbuka).
    const originalPartyId = side === 'SALES' ? props.revise?.customerId : props.revise?.supplierId
    const originals: PickRow[] = partyId === originalPartyId
      ? (props.revise?.lines ?? []).filter(l => l.invoiceType === side).map(l => ({
          invoiceId: l.invoiceId,
          invoiceNumber: l.invoiceNumber,
          invoiceDate: l.invoiceDate,
          totalAmount: l.invoiceTotal,
          outstanding: l.outstandingExcludingThis,
          checked: true,
          amount: l.amount
        }))
      : []
    const originalIds = new Set(originals.map(r => r.invoiceId))
    target.value = [
      ...originals,
      ...res.invoices
        .filter(inv => !originalIds.has(inv.invoiceId))
        .map(inv => ({ ...inv, checked: false, amount: undefined }))
    ].sort((a, b) => a.invoiceDate.localeCompare(b.invoiceDate) || a.invoiceNumber.localeCompare(b.invoiceNumber))
  } catch (err) {
    if (seq === loadSeq[side]) bannerError.value = getErrorMessage(err, 'Gagal memuat faktur terbuka.')
  } finally {
    if (seq === loadSeq[side]) loading.value = false
  }
}

// Diisi ulang setiap modal dibuka. Faktur dimuat dari sini dan dari pilihan
// operator (onPartyChange), bukan lewat watch pihak -- pihak yang sama pada
// pembukaan kedua tidak akan memicu watch.
const openedDate = ref('')
async function resetForm() {
  const source = props.revise
  compensationDate.value = source?.compensationDate ?? todayIso()
  customerId.value = source?.customerId
  supplierId.value = source?.supplierId
  notes.value = source?.notes ?? ''
  bannerError.value = ''
  openedDate.value = compensationDate.value
  await Promise.all([
    loadOpenInvoices('SALES', customerId.value),
    loadOpenInvoices('PURCHASE', supplierId.value)
  ])
}
watch(open, (isOpen) => {
  if (isOpen) void resetForm()
})

function onPartyChange(side: Side) {
  void loadOpenInvoices(side, side === 'SALES' ? customerId.value : supplierId.value)
}

function toggleRow(row: PickRow, checked: boolean) {
  row.checked = checked
  row.amount = checked ? row.outstanding : undefined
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

function linesToSubmit() {
  return [
    ...salesRows.value.filter(r => r.checked).map(r => ({ invoiceType: 'SALES', invoiceId: r.invoiceId, amount: r.amount })),
    ...purchaseRows.value.filter(r => r.checked).map(r => ({ invoiceType: 'PURCHASE', invoiceId: r.invoiceId, amount: r.amount }))
  ]
}

// Isi awal dihitung dari sumbernya, bukan difoto sesudah faktur selesai dimuat
// -- ketikan operator selama pemuatan tetap terhitung sebagai perubahan.
type SnapshotLine = { invoiceId: string, amount: number | undefined }
function snapshotOf(date: string, customer: string | undefined, supplier: string | undefined, note: string, lines: SnapshotLine[]): string {
  return JSON.stringify([date, customer ?? '', supplier ?? '', note.trim(), lines.map(l => `${l.invoiceId}:${cents(l.amount)}`).sort()])
}
// Selama satu sisi masih dimuat, baris sisi itu dianggap sama dengan aslinya.
const dirty = computed(() => {
  const source = props.revise
  const originalLines = source?.lines ?? []
  const current: SnapshotLine[] = [
    ...(loadingSales.value ? originalLines.filter(l => l.invoiceType === 'SALES') : salesRows.value.filter(r => r.checked)),
    ...(loadingPurchase.value ? originalLines.filter(l => l.invoiceType === 'PURCHASE') : purchaseRows.value.filter(r => r.checked))
  ]
  return snapshotOf(compensationDate.value, customerId.value, supplierId.value, notes.value, current)
    !== snapshotOf(openedDate.value, source?.customerId, source?.supplierId, source?.notes ?? '', originalLines)
})
const { onOpenChange } = useUnsavedGuard(open, dirty)

async function submit() {
  const err = validate()
  if (err) {
    bannerError.value = err
    return
  }
  bannerError.value = ''
  submitting.value = true
  const body = {
    compensationDate: compensationDate.value,
    customerId: customerId.value,
    supplierId: supplierId.value,
    notes: notes.value.trim() || undefined,
    lines: linesToSubmit()
  }
  const amount = salesTotal.value
  try {
    const revise = props.revise
    const saved = revise
      ? await withStepUp(headers => api.patch<SavedCompensation>(
          `/compensations/${revise.id}/revise`,
          { ...body, reason: revise.reason || undefined },
          headers
        ))
      : (await api.post<{ compensation: SavedCompensation }>('/compensations', body)).compensation
    open.value = false
    emit('saved', { id: saved.id, compensationNumber: saved.compensationNumber, amount })
  } catch (err2) {
    if (err2 instanceof StepUpCancelledError) return
    bannerError.value = getErrorMessage(err2, 'Gagal menyimpan barter barang.')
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
  { key: 'amount', label: 'Dibarter', slot: 'amountCell', width: '11rem' }
]
</script>

<template>
  <UModal
    :open="open"
    :title="revise ? `Ubah Barter Barang ${revise.compensationNumber}` : 'Barter Barang'"
    :description="revise ? 'Nomor bukti tetap. Jurnal lama dibalik lalu diposting ulang sesuai isi baru.' : 'Saling hapus hutang toko ke pihak ini dengan piutang pihak ini ke toko. Jual-belinya tetap dicatat lewat Faktur Penjualan & Faktur Pembelian biasa.'"
    :ui="{ content: 'sm:max-w-[min(1500px,95vw)]' }"
    @update:open="onOpenChange"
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

        <UAlert
          v-if="loadError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-triangle"
          :title="loadError"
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
              @update:model-value="onPartyChange('SALES')"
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
              @update:model-value="onPartyChange('PURCHASE')"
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

        <div class="grid grid-cols-1 2xl:grid-cols-2 gap-4">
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
                    class="min-w-36"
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
            <span>Piutang dibarter: <b class="tabular-nums">{{ rupiah(salesTotal, { bare: true }) }}</b></span>
            <span>Hutang dibarter: <b class="tabular-nums">{{ rupiah(purchaseTotal, { bare: true }) }}</b></span>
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
          Sisa hutang setelah barter dibayar lewat Pengeluaran Kas; sisa piutang ditagih lewat Penerimaan Kas seperti biasa.
        </p>
      </div>
    </template>
    <template #footer>
      <div class="flex justify-end gap-2 w-full">
        <UButton
          color="neutral"
          variant="ghost"
          @click="onOpenChange(false)"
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
</template>
