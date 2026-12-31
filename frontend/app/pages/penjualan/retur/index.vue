<script setup lang="ts">
import type { Column, FilterDef } from '~/types/data-table'
import type { SelectOption } from '~/types/crud-form'
import type { CustomerLookup, ProductLookup, UnitLookup } from '~/composables/useSalesInvoiceLookups'
import type { ReturnableInvoice } from '~/composables/useSalesReturnLookups'

// Dipakai baik sebagai rute /penjualan/retur (daftar) MAUPUN diimpor oleh
// create.vue (initial-open="entri") -- pola sama pembelian/retur/index.vue.
//
// GET/POST /sales-returns sejak Hari 23 (BE 26 Agu). BEDA dari Retur
// Pembelian: baris tidak berasal dari daftar Bad Stock tersaring per
// supplier, tapi dari BARIS FAKTUR PENJUALAN ASAL yang dicari dulu (CLAUDE.md
// §3 "Lain-lain": "Retur penjualan wajib menunjuk faktur asal").
definePageMeta({ title: 'Retur Penjualan', roles: ['MASTER', 'OPERATOR'] })

const props = defineProps<{
  initialOpen?: 'entri'
}>()

type SettlementType = 'REDUCE_INVOICE' | 'CASH'
// Feedback testing 10 Des 2026 #4: STORE = barang ditolak saat pengiriman
// (diantar 100, diterima 70) kembali ke stok jual; BAD_STOCK = retur biasa.
type Destination = 'BAD_STOCK' | 'STORE'
const DESTINATION_LABEL: Record<string, string> = { BAD_STOCK: 'Bad Stock', STORE: 'Stok Toko' }
// 12 Des 2026: PRE_OPENING = retur SEMENTARA tanpa faktur untuk barang yang
// terjual sebelum saldo awal (MASTER mematikannya di Pengaturan begitu stok
// lama habis — GET /sales-returns/config).
type SourceKind = 'INVOICE' | 'PRE_OPENING'
interface PreLine {
  key: number
  productId: string | undefined
  unitId: string | undefined
  qtyInput: number | undefined
  unitPrice: number | undefined
}
interface OpenInvoiceRow {
  invoiceId: string
  invoiceNumber: string
  invoiceDate: string
  outstanding: number
}
const QTY_EPSILON = 1e-6

interface ReturnRow extends Record<string, unknown> {
  id: string
  returnNumber: string
  customerId: string
  returnDate: string
  settlementType: SettlementType
  destination: Destination
  totalAmount: string
  postingStatus: 'POSTED' | 'VOIDED'
  printStatus: 'NOT_PRINTED' | 'PRINTED' | 'PRINT_CANCELLED'
  createdAt: string
}
interface InvoicePickRow extends Record<string, unknown> {
  id: string
  invoiceNumber: string
  customerId: string
  invoiceDate: string
  totalAmount: string
  postingStatus: 'POSTED' | 'VOIDED'
}
interface CandidateRow extends Record<string, unknown> {
  lineId: string
  productId: string
  unitId: string
  qtyInputOriginal: number
  alreadyReturnedQtyInput: number
  remainingQtyInput: number
  unitCostFifo: number
  netAmount: number
  checked: boolean
  qtyReturn: number | undefined
}
interface SavedLine {
  id: string
  productId: string
  qtyInput: string
  dppAmount: string
  costAmount: string
}
interface CreateResult {
  salesReturn: {
    id: string
    returnNumber: string
    destination: Destination
    dppAmount: string
    outputVatAmount: string
    totalAmount: string
    costBasisAmount: string
  }
  lines: SavedLine[]
}

const api = useApi()
const router = useRouter()
const route = useRoute()
const { user } = useAuth()
const { format: rupiah } = useRupiah()
const { format: qtyFmt } = useQty()
const { loadCustomerMap, loadProductMap, loadUnitMap } = useSalesInvoiceLookups()
const { loadCashAccountOptions, loadReturnableInvoice } = useSalesReturnLookups()
const { withStepUp } = useStepUp()

const operatorName = computed(() => user.value?.fullName ?? '')

// dd-MM-yyyy (PANDUAN_UI.md §10) -- pola sama modul retur lain.
function ddmmyyyy(value: string | null | undefined): string {
  return formatDate(value).split('/').join('-')
}
function ddmmyyyyHm(value: string | null | undefined): string {
  if (!value) return ''
  const d = new Date(value)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${ddmmyyyy(value.slice(0, 10))} ( ${hh}:${mm} )`
}
function todayIso(): string {
  return new Date().toISOString().slice(0, 10)
}

const customerMap = ref<Map<string, CustomerLookup>>(new Map())
const productMap = ref<Map<string, ProductLookup>>(new Map())
const unitMap = ref<Map<string, UnitLookup>>(new Map())
const cashAccountOptions = ref<SelectOption[]>([])
const loadingOptions = ref(true)

async function loadAllOptions() {
  loadingOptions.value = true
  try {
    const [customers, products, units, cashAccounts] = await Promise.all([
      loadCustomerMap(), loadProductMap(), loadUnitMap(), loadCashAccountOptions()
    ])
    customerMap.value = customers
    productMap.value = products
    unitMap.value = units
    cashAccountOptions.value = cashAccounts.map(a => ({ label: `${a.code} - ${a.name}`, value: a.id }))
  } finally {
    loadingOptions.value = false
  }
}

function customerLabel(id: string): string {
  const c = customerMap.value.get(id)
  return c ? `${c.code} - ${c.name}` : '-'
}
function productLabel(id: string): string {
  const p = productMap.value.get(id)
  return p ? `${p.displayName} (${p.code})` : id
}
function unitLabel(id: string): string {
  return unitMap.value.get(id)?.name ?? '-'
}

// ---- Bagian A: daftar (PANDUAN_UI.md §5) -----------------------------------
const table = ref()
const selectedRow = ref<ReturnRow | null>(null)

const SETTLEMENT_LABEL: Record<string, string> = {
  REDUCE_INVOICE: 'Kurangi Piutang',
  CASH: 'Tunai'
}

const columns: Column<ReturnRow>[] = [
  { key: 'returnNumber', label: 'No. Retur', mono: true },
  { key: 'customerId', label: 'Pelanggan', format: v => customerLabel(v as string) },
  { key: 'returnDate', label: 'Tanggal', format: v => ddmmyyyy(v as string) },
  { key: 'settlementType', label: 'Penyelesaian', slot: 'settlementType' },
  { key: 'destination', label: 'Tujuan', format: v => DESTINATION_LABEL[v as string] ?? (v as string) },
  { key: 'totalAmount', label: 'Nilai Retur', align: 'right', format: v => rupiah(Number(v), { bare: true }) },
  { key: 'postingStatus', label: 'Status', align: 'center', slot: 'postingStatus' },
  { key: 'printStatus', label: 'P', align: 'center', slot: 'printCheck' },
  { key: 'createdAt', label: 'Waktu', format: v => ddmmyyyyHm(v as string) }
]

const filters: FilterDef[] = [
  {
    key: 'settlementType',
    label: 'Penyelesaian',
    type: 'select',
    options: [
      { label: 'Kurangi Piutang', value: 'REDUCE_INVOICE' },
      { label: 'Tunai', value: 'CASH' }
    ]
  }
]

function onRowClick(row: ReturnRow) {
  selectedRow.value = row
}
function goToDetailSelected() {
  if (selectedRow.value) navigateTo(`/penjualan/retur/${selectedRow.value.id}`)
}

// ---- Bagian B: entri via DocumentModal (PANDUAN_UI.md §6) ------------------
// Baris TIDAK lewat <LineModal> generik -- ini daftar BARIS FAKTUR ASAL
// tersaring per faktur yang dicari dulu (LookupField, §8.3), dengan
// checkbox+qty per baris. Pola gerbang sama N1 Retur Pembelian, hanya
// sumbernya faktur, bukan supplier.
const entriOpen = ref(false)
// Mode Ubah = revisi-di-tempat (need_fixing.md #19, §2.16a) — dibuka dari
// halaman detail lewat ?revise=<id>[&reason=...] (reason = alasan Batal
// Cetak kalau retur sudah PRINTED). Faktur asal DIKUNCI (backend menolak
// ganti faktur); retur ini sendiri tidak dihitung "sudah diretur".
const formMode = ref<'entri' | 'ubah'>('entri')
const revisingReturnId = ref<string | null>(null)
const revisingReturnNumber = ref('')
const reviseReason = ref('')
let pendingReviseLines: { salesInvoiceLineId: string, qtyInput: number }[] | null = null

const lookupFieldRef = ref<{ setDisplay: (code: string, name: string) => void } | null>(null)
const invoiceId = ref<string | null>(null)
const invoiceDetail = ref<ReturnableInvoice | null>(null)
const loadingInvoice = ref(false)
const invoiceError = ref('')
const returnDate = ref(todayIso())
const settlementType = ref<SettlementType | null>(null)
const destination = ref<Destination>('BAD_STOCK')
const cashAccountId = ref<string | undefined>(undefined)
const notes = ref('')
const candidates = ref<CandidateRow[]>([])

// ---- Retur tanpa faktur + "Dipotongkan ke faktur" (12 Des 2026) ---------
// State dideklarasikan SEBELUM draftData: entriSnapshot di bawah langsung
// membaca draftData.value saat setup (TDZ kalau ref-nya dideklarasikan sesudahnya).
const allowPreOpening = ref(false)
const sourceKind = ref<SourceKind>('INVOICE')
const preCustomerId = ref<string | undefined>(undefined)
let preLineSeq = 0
function newPreLine(): PreLine {
  preLineSeq += 1
  return { key: preLineSeq, productId: undefined, unitId: undefined, qtyInput: undefined, unitPrice: undefined }
}
const preLines = ref<PreLine[]>([newPreLine()])
// '' = faktur asal (default). Nuxt UI USelect tidak menerima nilai null.
const appliedInvoiceId = ref('')

const draftKey = 'md-draft:sales-return:create'
const draftData = computed(() => ({
  invoiceId: invoiceId.value,
  returnDate: returnDate.value,
  settlementType: settlementType.value,
  destination: destination.value,
  cashAccountId: cashAccountId.value,
  notes: notes.value,
  sourceKind: sourceKind.value,
  preCustomerId: preCustomerId.value,
  preLines: preLines.value,
  appliedInvoiceId: appliedInvoiceId.value
}))
let entriSnapshot = JSON.stringify(draftData.value)
const entriDirty = computed(() => JSON.stringify(draftData.value) !== entriSnapshot)

function resetEntriForm() {
  invoiceId.value = null
  invoiceDetail.value = null
  invoiceError.value = ''
  returnDate.value = todayIso()
  settlementType.value = null
  destination.value = 'BAD_STOCK'
  cashAccountId.value = undefined
  notes.value = ''
  candidates.value = []
  sourceKind.value = 'INVOICE'
  preCustomerId.value = undefined
  preLines.value = [newPreLine()]
  appliedInvoiceId.value = ''
  pendingAppliedLabel.value = ''
  entriSnapshot = JSON.stringify(draftData.value)
}

const documentModalRef = ref<{ clearDraft: () => void, forceClose: () => void } | null>(null)

function openEntri() {
  formMode.value = 'entri'
  revisingReturnId.value = null
  pendingReviseLines = null
  resetEntriForm()
  entriOpen.value = true
}

interface ReturnForRevise {
  id: string
  returnNumber: string
  salesInvoiceId: string
  returnDate: string
  settlementType: SettlementType
  destination: Destination
  cashAccountId: string | null
  notes: string | null
  postingStatus: 'POSTED' | 'VOIDED'
  sourceKind: SourceKind
  appliedInvoiceId: string | null
  appliedInvoiceNumber: string | null
  lines: { salesInvoiceLineId: string, qtyInput: string }[]
}
async function openRevise(returnId: string, reason: string) {
  resetEntriForm()
  try {
    const ret = await api.get<ReturnForRevise>(`/sales-returns/${returnId}`)
    if (ret.postingStatus === 'VOIDED') {
      bannerError.value = 'Retur ini sudah VOID, tidak bisa diubah.'
      return
    }
    if (ret.sourceKind === 'PRE_OPENING') {
      bannerError.value = 'Retur tanpa faktur tidak bisa diubah — VOID lalu buat retur baru.'
      return
    }
    formMode.value = 'ubah'
    revisingReturnId.value = ret.id
    revisingReturnNumber.value = ret.returnNumber
    reviseReason.value = reason
    returnDate.value = ret.returnDate.slice(0, 10)
    settlementType.value = ret.settlementType
    destination.value = ret.destination ?? 'BAD_STOCK'
    cashAccountId.value = ret.cashAccountId ?? undefined
    notes.value = ret.notes ?? ''
    appliedInvoiceId.value = ret.appliedInvoiceId && ret.appliedInvoiceId !== ret.salesInvoiceId ? ret.appliedInvoiceId : ''
    pendingAppliedLabel.value = ret.appliedInvoiceNumber ?? ''
    pendingReviseLines = ret.lines.map(l => ({ salesInvoiceLineId: l.salesInvoiceLineId, qtyInput: Number(l.qtyInput) }))
    invoiceId.value = ret.salesInvoiceId
    entriSnapshot = JSON.stringify(draftData.value)
    entriOpen.value = true
  } catch (err) {
    bannerError.value = getErrorMessage(err, 'Gagal memuat retur untuk diubah.')
  }
}
function restoreDraft(d: unknown) {
  const draft = d as typeof draftData.value
  invoiceId.value = draft.invoiceId
  returnDate.value = draft.returnDate
  settlementType.value = draft.settlementType
  destination.value = draft.destination ?? 'BAD_STOCK'
  cashAccountId.value = draft.cashAccountId
  notes.value = draft.notes
  sourceKind.value = draft.sourceKind ?? 'INVOICE'
  preCustomerId.value = draft.preCustomerId
  preLines.value = draft.preLines?.length ? draft.preLines : [newPreLine()]
  preLineSeq = Math.max(preLineSeq, ...preLines.value.map(l => l.key))
  appliedInvoiceId.value = draft.appliedInvoiceId ?? ''
}
function closeEntri() {
  entriOpen.value = false
  if (formMode.value === 'ubah' && revisingReturnId.value) {
    navigateTo(`/penjualan/retur/${revisingReturnId.value}`)
    return
  }
  if (route.path !== '/penjualan/retur' || route.query.revise) router.replace('/penjualan/retur')
}

function setSettlementType(type: SettlementType) {
  settlementType.value = type
  if (type !== 'CASH') cashAccountId.value = undefined
}

// N1: baris KOSONG sampai faktur asal dipilih -- fetch di-gate lewat
// watch(invoiceId), TIDAK PERNAH dari daftar lengkap yang difilter
// client-side (pola sama gerbang supplier di Retur Pembelian).
watch(invoiceId, async (id, oldId) => {
  // Ganti faktur asal = pilihan "dipotongkan ke" dikembalikan ke faktur asal
  // (kecuali pemuatan pertama mode Ubah/draft, oldId masih kosong).
  if (oldId) appliedInvoiceId.value = ''
  invoiceDetail.value = null
  invoiceError.value = ''
  candidates.value = []
  if (!id) return
  loadingInvoice.value = true
  try {
    const detail = await loadReturnableInvoice(id, revisingReturnId.value ?? undefined)
    if (detail.postingStatus === 'VOIDED') {
      invoiceError.value = 'Faktur ini sudah dibatalkan (VOID), tidak bisa diretur.'
      return
    }
    invoiceDetail.value = detail
    // Draft yang dipulihkan dari sessionStorage cuma tahu ID (bukan nomor
    // faktur) -- sinkronkan tampilan LookupField sekarang datanya sudah ada.
    // Aman dipanggil juga di alur pick normal (nilai yang ditulis sama).
    lookupFieldRef.value?.setDisplay(detail.invoiceNumber, detail.invoiceNumber)
    candidates.value = detail.lines.map(l => ({
      lineId: l.id,
      productId: l.productId,
      unitId: l.unitId,
      qtyInputOriginal: l.qtyInput,
      alreadyReturnedQtyInput: l.alreadyReturnedQtyInput,
      remainingQtyInput: l.remainingQtyInput,
      unitCostFifo: l.unitCostFifo,
      netAmount: l.netAmount,
      checked: false,
      qtyReturn: undefined
    }))
    // Mode Ubah: centang + isi qty baris retur yang sedang direvisi.
    if (pendingReviseLines) {
      for (const pl of pendingReviseLines) {
        const row = candidates.value.find(c => c.lineId === pl.salesInvoiceLineId)
        if (row) {
          row.checked = true
          row.qtyReturn = pl.qtyInput
        }
      }
      pendingReviseLines = null
    }
  } catch (err) {
    invoiceError.value = getErrorMessage(err, 'Gagal memuat faktur penjualan.')
  } finally {
    loadingInvoice.value = false
  }
})

const invoiceColumns: Column<InvoicePickRow>[] = [
  { key: 'invoiceNumber', label: 'No. Faktur', mono: true },
  { key: 'customerId', label: 'Pelanggan', format: v => customerLabel(v as string) },
  { key: 'invoiceDate', label: 'Tanggal', format: v => ddmmyyyy(v as string) },
  { key: 'totalAmount', label: 'Total', align: 'right', format: v => rupiah(Number(v), { bare: true }) },
  { key: 'postingStatus', label: 'Status', align: 'center', format: v => (v === 'VOIDED' ? 'Dibatalkan' : 'Terposting') }
]

// N2: kalkulasi live ESTIMASI -- port apa adanya dari rumus prorata backend
// (SalesReturnsService.create(), CLAUDE.md §4 "Retur Penjualan") supaya
// operator melihat angka yang mendekati hasil sungguhan SEBELUM submit.
// Rounding presisi sen tetap wewenang backend (angka final selalu dari
// response POST /sales-returns, bukan dari sini).
const checkedRows = computed(() => candidates.value.filter(r => r.checked))
const calc = computed(() => {
  const invoice = invoiceDetail.value
  if (!invoice) return { totalDpp: 0, outputVat: 0, totalAmount: 0, totalCostBasis: 0 }
  const invoiceDiscountRatio = invoice.subtotal > 0 ? invoice.invoiceDiscountAmount / invoice.subtotal : 0
  const totalDppRaw = checkedRows.value.reduce((sum, r) => {
    const ratio = r.qtyInputOriginal > 0 ? (r.qtyReturn ?? 0) / r.qtyInputOriginal : 0
    return sum + ratio * r.netAmount
  }, 0)
  const totalDpp = totalDppRaw * (1 - invoiceDiscountRatio)
  const taxableBase = invoice.subtotal - invoice.invoiceDiscountAmount
  const effectiveVatRate = taxableBase > 0 ? invoice.outputVatAmount / taxableBase : 0
  const outputVat = totalDpp * effectiveVatRate
  const totalCostBasis = checkedRows.value.reduce((sum, r) => sum + (r.qtyReturn ?? 0) * r.unitCostFifo, 0)
  return { totalDpp, outputVat, totalAmount: totalDpp + outputVat, totalCostBasis }
})

function qtyExceedsRemaining(row: CandidateRow): boolean {
  return (row.qtyReturn ?? 0) > row.remainingQtyInput + QTY_EPSILON
}

// Baris tercentang disorot supaya barang yang akan diretur langsung terlihat
// (feedback 31 Des 2026). `!` perlu: zebra odd:bg-* lebih spesifik.
function candidateRowClass(row: Record<string, unknown>): string {
  return (row as unknown as CandidateRow).checked ? 'bg-primary/15!' : ''
}

const candidateColumns: Column<CandidateRow>[] = [
  { key: 'checked', label: '', slot: 'checkedCell', width: '2.5rem' },
  { key: 'productId', label: 'Produk', format: v => productLabel(v as string) },
  { key: 'unitId', label: 'Satuan', format: v => unitLabel(v as string) },
  { key: 'qtyInputOriginal', label: 'Qty Faktur', align: 'right', format: v => qtyFmt(v as number) },
  { key: 'alreadyReturnedQtyInput', label: 'Sudah Diretur', align: 'right', format: v => qtyFmt(v as number) },
  { key: 'remainingQtyInput', label: 'Sisa', align: 'right', format: v => qtyFmt(v as number) },
  { key: 'qtyReturn', label: 'Qty Retur', slot: 'qtyCell' }
]

// ---- Retur tanpa faktur + "Dipotongkan ke faktur" (12 Des 2026) ---------
// (state-nya dideklarasikan di atas draftData — entriSnapshot membacanya saat setup)
const openInvoices = ref<OpenInvoiceRow[]>([])
const loadingOpenInvoices = ref(false)

const customerOptions = computed<SelectOption[]>(() =>
  [...customerMap.value.values()].filter(c => c.isActive).map(c => ({ label: `${c.code} - ${c.name}`, value: c.id })))
const productOptions = computed<SelectOption[]>(() =>
  [...productMap.value.values()].filter(p => p.isActive).map(p => ({ label: `${p.displayName} (${p.code})`, value: p.id })))
function unitOptionsFor(productId: string | undefined): SelectOption[] {
  const product = productId ? productMap.value.get(productId) : undefined
  if (!product) return []
  const names = [product.baseUnit, ...product.unitConversions.map(c => c.unitName)]
    .map(n => n.trim().toLowerCase())
  return [...unitMap.value.values()]
    .filter(u => names.includes(u.name.trim().toLowerCase()))
    .map(u => ({ label: u.name, value: u.id }))
}
function onPreProductChange(line: PreLine) {
  const options = unitOptionsFor(line.productId)
  if (!options.some(o => o.value === line.unitId)) line.unitId = options[0]?.value as string | undefined
}
function addPreLine() {
  preLines.value.push(newPreLine())
}
function removePreLine(key: number) {
  preLines.value = preLines.value.filter(l => l.key !== key)
  if (preLines.value.length === 0) preLines.value.push(newPreLine())
}
const filledPreLines = computed(() => preLines.value.filter(l => l.productId || l.qtyInput || l.unitPrice))
const preTotal = computed(() => filledPreLines.value.reduce((s, l) => s + (l.qtyInput ?? 0) * (l.unitPrice ?? 0), 0))

function setSourceKind(kind: SourceKind) {
  if (sourceKind.value === kind) return
  sourceKind.value = kind
  invoiceId.value = null
  preCustomerId.value = undefined
  preLines.value = [newPreLine()]
  appliedInvoiceId.value = ''
  // Retur tanpa faktur = barang BS lama, selalu masuk Bad Stock.
  if (kind === 'PRE_OPENING') destination.value = 'BAD_STOCK'
}

const effectiveCustomerId = computed(() =>
  sourceKind.value === 'INVOICE' ? invoiceDetail.value?.customerId : preCustomerId.value)

const appliedInvoiceOptions = computed<SelectOption[]>(() => {
  const asalId = sourceKind.value === 'INVOICE' ? invoiceDetail.value?.id : undefined
  const options: SelectOption[] = []
  if (asalId) options.push({ label: `Faktur asal (${invoiceDetail.value?.invoiceNumber})`, value: '' })
  for (const inv of openInvoices.value) {
    if (inv.invoiceId === asalId) continue
    options.push({ label: `${inv.invoiceNumber} · ${ddmmyyyy(inv.invoiceDate)} · sisa ${rupiah(inv.outstanding, { bare: true })}`, value: inv.invoiceId })
  }
  // Mode Ubah: faktur yang sudah dipotong retur ini bisa saja tidak lagi
  // "terbuka" (sisanya habis oleh retur ini sendiri) — tetap tampilkan.
  if (appliedInvoiceId.value && !options.some(o => o.value === appliedInvoiceId.value)) {
    options.push({ label: pendingAppliedLabel.value || appliedInvoiceId.value, value: appliedInvoiceId.value })
  }
  return options
})
const pendingAppliedLabel = ref('')

watch([effectiveCustomerId, settlementType], async ([customerId, type]) => {
  openInvoices.value = []
  if (!customerId || type !== 'REDUCE_INVOICE') return
  loadingOpenInvoices.value = true
  try {
    const res = await api.get<{ invoices: OpenInvoiceRow[] }>('/payments/open-invoices', {
      invoiceType: 'SALES', partyId: customerId
    })
    openInvoices.value = res.invoices
  } catch {
    openInvoices.value = []
  } finally {
    loadingOpenInvoices.value = false
  }
})

// ---- Validasi & submit ------------------------------------------------------
function validate(): string | null {
  if (sourceKind.value === 'PRE_OPENING') return validatePreOpening()
  if (!invoiceId.value || !invoiceDetail.value) return 'Cari dan pilih faktur penjualan asal dulu.'
  if (!returnDate.value) return 'Tanggal retur wajib diisi.'
  if (!settlementType.value) return 'Pilih cara penyelesaian.'
  if (settlementType.value === 'CASH' && !cashAccountId.value) return 'Pilih akun kas/bank.'
  if (checkedRows.value.length === 0) return 'Centang minimal satu baris untuk diretur.'
  for (const [i, row] of checkedRows.value.entries()) {
    if (!((row.qtyReturn ?? 0) > 0)) return `Baris ${i + 1}: qty retur wajib diisi lebih dari 0.`
    if (qtyExceedsRemaining(row)) {
      return `Baris ${i + 1} (${productLabel(row.productId)}): qty retur ${qtyFmt(row.qtyReturn ?? 0)} melebihi sisa qty faktur (${qtyFmt(row.remainingQtyInput)}).`
    }
  }
  return null
}

function validatePreOpening(): string | null {
  if (!preCustomerId.value) return 'Pilih pelanggan.'
  if (!returnDate.value) return 'Tanggal retur wajib diisi.'
  if (!settlementType.value) return 'Pilih cara penyelesaian.'
  if (settlementType.value === 'CASH' && !cashAccountId.value) return 'Pilih akun kas/bank.'
  if (settlementType.value === 'REDUCE_INVOICE' && !appliedInvoiceId.value) {
    return 'Pilih faktur yang dipotong (retur tanpa faktur tidak punya faktur asal), atau pilih Tunai.'
  }
  if (filledPreLines.value.length === 0) return 'Isi minimal satu baris barang.'
  for (const [i, l] of filledPreLines.value.entries()) {
    if (!l.productId) return `Baris ${i + 1}: pilih produk.`
    if (!l.unitId) return `Baris ${i + 1}: pilih satuan.`
    if (!((l.qtyInput ?? 0) > 0)) return `Baris ${i + 1}: qty wajib lebih dari 0.`
    if (l.unitPrice === undefined || l.unitPrice < 0) return `Baris ${i + 1}: isi nilai retur per satuan.`
  }
  return null
}

function buildPayload(): Record<string, unknown> {
  const applied = settlementType.value === 'REDUCE_INVOICE' && appliedInvoiceId.value
    ? appliedInvoiceId.value
    : undefined
  if (sourceKind.value === 'PRE_OPENING') {
    return {
      customerId: preCustomerId.value,
      appliedInvoiceId: applied,
      returnDate: returnDate.value,
      settlementType: settlementType.value,
      destination: 'BAD_STOCK',
      cashAccountId: settlementType.value === 'CASH' ? cashAccountId.value : undefined,
      notes: notes.value || undefined,
      lines: filledPreLines.value.map(l => ({
        productId: l.productId,
        unitId: l.unitId,
        qtyInput: l.qtyInput,
        unitPrice: l.unitPrice
      }))
    }
  }
  return {
    appliedInvoiceId: applied,
    salesInvoiceId: invoiceId.value,
    returnDate: returnDate.value,
    settlementType: settlementType.value,
    destination: destination.value,
    cashAccountId: settlementType.value === 'CASH' ? cashAccountId.value : undefined,
    notes: notes.value || undefined,
    lines: checkedRows.value.map(r => ({
      salesInvoiceLineId: r.lineId,
      qtyInput: r.qtyReturn
    }))
  }
}

const submitting = ref(false)
const bannerError = ref('')
const result = ref<CreateResult | null>(null)
const resultOpen = ref(false)

async function submit() {
  const err = validate()
  if (err) {
    bannerError.value = err
    return
  }
  bannerError.value = ''
  submitting.value = true
  if (formMode.value === 'ubah' && revisingReturnId.value) {
    const id = revisingReturnId.value
    try {
      // Satu gerbang (UNLOCK_PRINT intent EDIT, hanya kalau PRINTED) —
      // withStepUp() generik cukup.
      await withStepUp(headers =>
        api.patch(`/sales-returns/${id}/revise`, { ...buildPayload(), reason: reviseReason.value || undefined }, headers)
      )
      documentModalRef.value?.clearDraft()
      entriOpen.value = false
      await navigateTo(`/penjualan/retur/${id}`)
    } catch (err2) {
      if (err2 instanceof StepUpCancelledError) return
      bannerError.value = getErrorMessage(err2, 'Gagal mengubah retur penjualan.')
    } finally {
      submitting.value = false
    }
    return
  }
  try {
    result.value = await api.post<CreateResult>('/sales-returns', buildPayload())
    documentModalRef.value?.clearDraft()
    entriOpen.value = false
    resultOpen.value = true
    table.value?.reload()
    if (route.path !== '/penjualan/retur') router.replace('/penjualan/retur')
  } catch (err2) {
    bannerError.value = getErrorMessage(err2, 'Gagal membuat retur penjualan.')
  } finally {
    submitting.value = false
  }
}

onMounted(async () => {
  await loadAllOptions()
  try {
    const config = await api.get<{ allowPreOpeningReturn: boolean }>('/sales-returns/config')
    allowPreOpening.value = config.allowPreOpeningReturn
  } catch {
    allowPreOpening.value = false
  }
  if (typeof route.query.revise === 'string') {
    await openRevise(route.query.revise, typeof route.query.reason === 'string' ? route.query.reason : '')
  } else if (props.initialOpen === 'entri') {
    openEntri()
  }
})
</script>

<template>
  <div class="p-4 flex flex-col gap-4">
    <PageHeader />

    <DataTable
      ref="table"
      endpoint="/sales-returns"
      :columns="columns"
      :filters="filters"
      :on-row-click="onRowClick"
      :on-row-dblclick="goToDetailSelected"
      selectable
      dense
      zebra
      search-placeholder="Cari nomor retur..."
      :default-sort="{ key: 'returnDate', dir: 'desc' }"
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
            icon="i-lucide-printer"
            color="neutral"
            variant="subtle"
            :disabled="!selectedRow"
            @click="goToDetailSelected"
          >
            Cetak
          </UButton>
          <UButton
            icon="i-lucide-lock-open"
            color="neutral"
            variant="subtle"
            :disabled="!selectedRow"
            @click="goToDetailSelected"
          >
            Batal Cetak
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
      <template #settlementType="{ value }">
        <UBadge
          :color="value === 'CASH' ? 'info' : 'neutral'"
          variant="subtle"
        >
          {{ SETTLEMENT_LABEL[value as string] ?? value }}
        </UBadge>
      </template>
      <template #postingStatus="{ value }">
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

    <!-- Bagian B: entri (satu lapis modal -- baris via baris faktur asal
         tercentang, bukan LineModal, pola sama N1 Retur Pembelian) -->
    <DocumentModal
      ref="documentModalRef"
      :open="entriOpen"
      :title="formMode === 'ubah' ? `Retur Penjualan ${revisingReturnNumber}` : 'Retur Penjualan'"
      :mode="formMode"
      :operator="operatorName"
      :dirty="entriDirty"
      :saving="submitting"
      :draft-key="formMode === 'ubah' ? undefined : draftKey"
      :draft-data="draftData"
      width="min(1300px, 95vw)"
      @update:open="(v: boolean) => !v && closeEntri()"
      @restore-draft="restoreDraft"
      @save="submit"
    >
      <template #header>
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
          v-if="invoiceError"
          color="error"
          variant="subtle"
          icon="i-lucide-alert-triangle"
          :description="invoiceError"
        />

        <div class="grid grid-cols-2 gap-y-1.5 gap-x-4">
          <UFormField
            v-if="allowPreOpening && formMode === 'entri'"
            label="Sumber Retur"
            class="col-span-2"
          >
            <UFieldGroup>
              <UButton
                :color="sourceKind === 'INVOICE' ? 'primary' : 'neutral'"
                :variant="sourceKind === 'INVOICE' ? 'solid' : 'subtle'"
                @click="setSourceKind('INVOICE')"
              >
                Dari Faktur
              </UButton>
              <UButton
                :color="sourceKind === 'PRE_OPENING' ? 'primary' : 'neutral'"
                :variant="sourceKind === 'PRE_OPENING' ? 'solid' : 'subtle'"
                @click="setSourceKind('PRE_OPENING')"
              >
                Tanpa Faktur (barang sebelum saldo awal)
              </UButton>
            </UFieldGroup>
          </UFormField>

          <UFormField
            v-if="sourceKind === 'PRE_OPENING'"
            label="Pelanggan"
            required
            class="col-span-2"
          >
            <UInputMenu
              v-model="preCustomerId"
              value-key="value"
              :items="customerOptions"
              placeholder="Pilih pelanggan..."
              class="w-full"
            />
          </UFormField>

          <UFormField
            v-if="sourceKind === 'INVOICE'"
            label="Faktur Asal"
            required
            class="col-span-2"
            hint="Ketik nomor faktur lalu Tab, atau klik … untuk mencari."
          >
            <LookupField
              ref="lookupFieldRef"
              v-model="invoiceId"
              endpoint="/sales-invoices"
              :columns="invoiceColumns"
              display-field="invoiceNumber"
              code-field="invoiceNumber"
              placeholder="Cari No. Faktur..."
              search-placeholder="Cari nomor faktur..."
              :disabled="formMode === 'ubah'"
            >
              <template #detail>
                <div
                  v-if="loadingInvoice"
                  class="text-xs text-muted mt-1"
                >
                  Memuat faktur...
                </div>
                <div
                  v-else-if="invoiceDetail"
                  class="text-xs text-muted mt-1"
                >
                  {{ customerLabel(invoiceDetail.customerId) }} · {{ ddmmyyyy(invoiceDetail.invoiceDate) }} · Total {{ rupiah(invoiceDetail.totalAmount, { bare: true }) }}
                </div>
              </template>
            </LookupField>
          </UFormField>

          <UFormField label="Tanggal Retur">
            <DateInput
              v-model="returnDate"
              class="w-full"
            />
          </UFormField>

          <UFormField
            label="Cara Penyelesaian"
            required
          >
            <UFieldGroup>
              <UButton
                :color="settlementType === 'REDUCE_INVOICE' ? 'primary' : 'neutral'"
                :variant="settlementType === 'REDUCE_INVOICE' ? 'solid' : 'subtle'"
                @click="setSettlementType('REDUCE_INVOICE')"
              >
                Kurangi Piutang
              </UButton>
              <UButton
                :color="settlementType === 'CASH' ? 'primary' : 'neutral'"
                :variant="settlementType === 'CASH' ? 'solid' : 'subtle'"
                @click="setSettlementType('CASH')"
              >
                Tunai
              </UButton>
            </UFieldGroup>
          </UFormField>

          <UFormField
            v-if="settlementType === 'REDUCE_INVOICE'"
            label="Dipotongkan ke Faktur"
            :required="sourceKind === 'PRE_OPENING'"
            class="col-span-2"
            hint="Faktur yang sisa tagihannya dikurangi retur ini — boleh faktur lain milik pelanggan yang sama (mis. faktur hari ini dipotong retur barang faktur kemarin)."
          >
            <USelect
              v-model="appliedInvoiceId"
              :items="appliedInvoiceOptions"
              :loading="loadingOpenInvoices"
              :disabled="!effectiveCustomerId"
              :placeholder="effectiveCustomerId ? (sourceKind === 'PRE_OPENING' ? 'Pilih faktur terbuka...' : 'Faktur asal') : 'Pilih faktur/pelanggan dulu'"
              class="w-full"
            />
          </UFormField>

          <UFormField
            v-if="sourceKind === 'INVOICE'"
            label="Tujuan Barang"
            required
            class="col-span-2"
          >
            <UFieldGroup>
              <UButton
                :color="destination === 'BAD_STOCK' ? 'primary' : 'neutral'"
                :variant="destination === 'BAD_STOCK' ? 'solid' : 'subtle'"
                @click="destination = 'BAD_STOCK'"
              >
                Bad Stock (rusak / retur biasa)
              </UButton>
              <UButton
                :color="destination === 'STORE' ? 'primary' : 'neutral'"
                :variant="destination === 'STORE' ? 'solid' : 'subtle'"
                @click="destination = 'STORE'"
              >
                Stok Toko (ditolak saat pengiriman)
              </UButton>
            </UFieldGroup>
          </UFormField>

          <UFormField
            v-if="settlementType === 'CASH'"
            label="Akun Kas/Bank"
            required
          >
            <USelect
              v-model="cashAccountId"
              :items="cashAccountOptions"
              placeholder="Pilih akun kas/bank..."
              class="w-full"
            />
          </UFormField>

          <UFormField
            label="Catatan"
            class="col-span-2"
          >
            <UTextarea
              v-model="notes"
              class="w-full"
            />
          </UFormField>
        </div>

        <UAlert
          v-if="destination === 'BAD_STOCK'"
          color="info"
          variant="subtle"
          icon="i-lucide-warehouse"
          title="Barang masuk Gudang Barang Rusak (Bad Stock)"
          description="Bukan stok jual — jangan dicari di stok toko. Barang otomatis pindah ke Bad Stock dan baru bisa dijual lagi setelah otorisasi supervisor."
        />
        <UAlert
          v-else
          color="warning"
          variant="subtle"
          icon="i-lucide-truck"
          title="Barang kembali ke Stok Toko (bisa dijual lagi)"
          description="Hanya untuk barang yang DITOLAK pelanggan saat pengiriman dan dibawa balik dalam keadaan baik (mis. diantar 100, diterima 70 → retur 30). Barang rusak tetap pilih Bad Stock."
        />
      </template>

      <template #lines>
        <div
          v-if="sourceKind === 'PRE_OPENING'"
          class="flex flex-col gap-2"
        >
          <span class="text-sm font-medium">Barang Diretur (masuk Bad Stock)</span>
          <UAlert
            color="warning"
            variant="subtle"
            icon="i-lucide-history"
            description="Khusus barang yang terjual SEBELUM saldo awal (tidak ada fakturnya di program). Harga pokok diambil otomatis dari harga pokok terakhir produk; nilai retur per satuan diketik sesuai kesepakatan dengan pelanggan."
          />
          <table class="w-full text-sm">
            <thead>
              <tr class="text-left text-muted border-b border-default">
                <th class="py-1 pr-2 font-medium">
                  Produk
                </th>
                <th class="py-1 pr-2 font-medium w-36">
                  Satuan
                </th>
                <th class="py-1 pr-2 font-medium w-32 text-right">
                  Qty
                </th>
                <th class="py-1 pr-2 font-medium w-44 text-right">
                  Nilai Retur / Satuan
                </th>
                <th class="py-1 pr-2 font-medium w-36 text-right">
                  Jumlah
                </th>
                <th class="w-10" />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="line in preLines"
                :key="line.key"
                class="border-b border-default"
              >
                <td class="py-1 pr-2">
                  <UInputMenu
                    v-model="line.productId"
                    value-key="value"
                    :items="productOptions"
                    placeholder="Pilih produk..."
                    class="w-full"
                    @update:model-value="onPreProductChange(line)"
                  />
                </td>
                <td class="py-1 pr-2">
                  <USelect
                    v-model="line.unitId"
                    :items="unitOptionsFor(line.productId)"
                    placeholder="Satuan"
                    class="w-full"
                  />
                </td>
                <td class="py-1 pr-2">
                  <QtyInput
                    v-model="line.qtyInput"
                    placeholder="0"
                    :min="0"
                  />
                </td>
                <td class="py-1 pr-2">
                  <MoneyInput
                    v-model="line.unitPrice"
                    placeholder="0"
                  />
                </td>
                <td class="py-1 pr-2 text-right tabular-nums">
                  {{ rupiah((line.qtyInput ?? 0) * (line.unitPrice ?? 0), { bare: true }) }}
                </td>
                <td class="py-1">
                  <UButton
                    icon="i-lucide-trash-2"
                    color="neutral"
                    variant="ghost"
                    size="xs"
                    aria-label="Hapus baris"
                    @click="removePreLine(line.key)"
                  />
                </td>
              </tr>
            </tbody>
          </table>
          <div>
            <UButton
              icon="i-lucide-plus"
              color="neutral"
              variant="subtle"
              size="sm"
              @click="addPreLine"
            >
              Tambah Baris
            </UButton>
          </div>
        </div>
        <div
          v-else
          class="flex flex-col gap-2"
        >
          <span class="text-sm font-medium">Baris Faktur Asal</span>

          <UEmpty
            v-if="!invoiceId"
            icon="i-lucide-search"
            title="Cari faktur asal dulu"
            description="Baris produk yang bisa diretur muncul setelah faktur asal dipilih."
          />
          <div
            v-else-if="loadingInvoice"
            class="flex flex-col gap-2"
          >
            <USkeleton
              v-for="i in 3"
              :key="i"
              class="h-10 w-full"
            />
          </div>
          <UEmpty
            v-else-if="invoiceDetail && candidates.every(c => c.remainingQtyInput <= 0)"
            icon="i-lucide-check-circle-2"
            title="Sudah diretur penuh"
            description="Seluruh baris faktur ini sudah diretur sepenuhnya."
          />

          <DataTable
            v-else-if="invoiceDetail"
            :rows="candidates as unknown as Record<string, unknown>[]"
            :columns="candidateColumns as Column<Record<string, unknown>>[]"
            :row-class="candidateRowClass"
            dense
            zebra
            :searchable="false"
            :empty-text="'< Tidak Ada Baris Untuk Ditampilkan >'"
          >
            <template #checkedCell="{ row }">
              <UCheckbox
                v-model="(row as unknown as CandidateRow).checked"
                :disabled="(row as unknown as CandidateRow).remainingQtyInput <= 0"
                size="xl"
                :ui="(row as unknown as CandidateRow).remainingQtyInput > 0 ? { base: 'ring-2 ring-primary' } : {}"
              />
            </template>
            <template #qtyCell="{ row }">
              <template v-if="(row as unknown as CandidateRow).checked">
                <QtyInput
                  v-model="(row as unknown as CandidateRow).qtyReturn"
                  placeholder="0"
                  :min="0"
                  class="w-28"
                />
                <p
                  v-if="qtyExceedsRemaining(row as unknown as CandidateRow)"
                  class="text-xs text-error mt-1"
                >
                  Melebihi sisa qty faktur
                </p>
              </template>
              <span
                v-else-if="(row as unknown as CandidateRow).remainingQtyInput <= 0"
                class="text-xs text-muted"
              >Sudah diretur penuh</span>
              <span
                v-else
                class="text-muted"
              >-</span>
            </template>
          </DataTable>
        </div>
      </template>

      <template #totals>
        <TotalsBar
          v-if="sourceKind === 'PRE_OPENING'"
          :items="[
            { label: 'Item', value: String(filledPreLines.length) },
            { label: 'Qty', value: qtyFmt(filledPreLines.reduce((s, l) => s + (l.qtyInput ?? 0), 0)) },
            { label: 'Total Nilai Retur', value: rupiah(preTotal, { bare: true }), emphasize: true }
          ]"
        />
        <TotalsBar
          v-else
          :items="[
            { label: 'Item', value: String(checkedRows.length) },
            { label: 'Qty', value: qtyFmt(checkedRows.reduce((s, r) => s + (r.qtyReturn ?? 0), 0)) },
            { label: 'DPP (Estimasi)', value: rupiah(calc.totalDpp, { bare: true }) },
            { label: 'PPN Keluaran (Estimasi)', value: rupiah(calc.outputVat, { bare: true }) },
            { label: 'Harga Pokok (Estimasi)', value: rupiah(calc.totalCostBasis, { bare: true }) },
            { label: 'Total (Estimasi)', value: rupiah(calc.totalAmount, { bare: true }), emphasize: true }
          ]"
        />
      </template>
    </DocumentModal>

    <!-- Ringkasan hasil setelah submit sukses -->
    <UModal
      v-model:open="resultOpen"
      title="Retur Tersimpan"
    >
      <template #body>
        <div
          v-if="result"
          class="flex flex-col gap-4"
        >
          <UAlert
            color="success"
            variant="subtle"
            icon="i-lucide-check-circle-2"
            :title="`Retur ${result.salesReturn.returnNumber} tersimpan`"
            :description="`Total ${rupiah(Number(result.salesReturn.totalAmount))} · Harga pokok ${rupiah(Number(result.salesReturn.costBasisAmount))} · ${result.salesReturn.destination === 'STORE' ? 'Barang sudah kembali ke Stok Toko' : 'Barang sudah masuk Gudang Barang Rusak (Bad Stock)'}`"
          />
          <DataTable
            :rows="result.lines as unknown as Record<string, unknown>[]"
            :columns="[
              { key: 'productId', label: 'Produk', format: (v: unknown) => productLabel(v as string) },
              { key: 'qtyInput', label: 'Qty', format: (v: unknown) => qtyFmt(Number(v)) },
              { key: 'dppAmount', label: 'DPP', align: 'right', format: (v: unknown) => rupiah(Number(v), { bare: true }) },
              { key: 'costAmount', label: 'Harga Pokok', align: 'right', format: (v: unknown) => rupiah(Number(v), { bare: true }) }
            ]"
            dense
            zebra
            :searchable="false"
          />
        </div>
      </template>
      <template #footer>
        <div class="flex items-center gap-2 w-full justify-end">
          <UButton
            v-if="result"
            :to="`/penjualan/retur/${result.salesReturn.id}/cetak`"
            target="_blank"
            icon="i-lucide-printer"
            color="neutral"
            variant="subtle"
          >
            Cetak Nota
          </UButton>
          <UButton
            color="neutral"
            variant="ghost"
            @click="resultOpen = false"
          >
            Keluar
          </UButton>
        </div>
      </template>
    </UModal>
  </div>
</template>
