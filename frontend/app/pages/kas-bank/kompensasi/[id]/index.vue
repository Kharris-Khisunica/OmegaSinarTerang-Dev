<script setup lang="ts">
import type { Column } from '~/types/data-table'
import type { BarterReviseSource } from '~/components/BarterFormModal.vue'

// Detail Barter Barang (KP, 12 Des 2026). "Ubah" = revisi-di-tempat
// (<BarterFormModal>, 31 Des 2026) dalam jendela backdate; sesudah itu
// koreksi lewat VOID + entri baru.
// VOID: dua gerbang, pola Retur Penjualan (UNLOCK_PRINT kalau PRINTED +
// VOID_DOCUMENT untuk OPERATOR, composables/useDualGateVoid.ts).
definePageMeta({ title: 'Barter Barang', roles: ['MASTER', 'OPERATOR'] })

type PostingStatus = 'POSTED' | 'VOIDED'
type PrintStatus = 'NOT_PRINTED' | 'PRINTED' | 'PRINT_CANCELLED'
interface CompensationLine extends Record<string, unknown> {
  id: string
  invoiceType: 'SALES' | 'PURCHASE'
  invoiceId: string
  invoiceNumber: string
  invoiceDate: string
  invoiceTotal: number
  amount: number
  outstandingExcludingThis: number
}
interface CompensationDetail {
  id: string
  compensationNumber: string
  compensationDate: string
  customerId: string
  supplierId: string
  revisionNumber: number
  customerName: string
  supplierName: string
  amount: number
  notes: string | null
  postingStatus: PostingStatus
  printStatus: PrintStatus
  printCount: number
  voidReasonCode: string | null
  voidReasonNote: string | null
  createdByName: string | null
  lines: CompensationLine[]
}

const route = useRoute()
const api = useApi()
const { performDualGateVoid } = useDualGateVoid()
const { format: rupiah } = useRupiah()

const id = route.params.id as string
const doc = ref<CompensationDetail | null>(null)
const loading = ref(true)
const loadError = ref('')

async function load() {
  doc.value = await api.get<CompensationDetail>(`/compensations/${id}`)
}
onMounted(async () => {
  try {
    await load()
  } catch (err) {
    loadError.value = getErrorMessage(err, 'Gagal memuat barter barang.')
  } finally {
    loading.value = false
  }
})

const lineColumns: Column<CompensationLine>[] = [
  { key: 'invoiceType', label: 'Jenis', format: v => (v === 'SALES' ? 'Piutang (Faktur Penjualan)' : 'Hutang (Faktur Pembelian)') },
  { key: 'invoiceNumber', label: 'No. Faktur', mono: true },
  { key: 'invoiceDate', label: 'Tanggal', format: v => formatDate(v as string) },
  { key: 'invoiceTotal', label: 'Total Faktur', align: 'right', format: v => rupiah(v as number, { bare: true }) },
  { key: 'amount', label: 'Dibarter', align: 'right', format: v => rupiah(v as number, { bare: true }) }
]

function handlePrint() {
  navigateTo(`/kas-bank/kompensasi/${id}/cetak`)
}

// --- Ubah (revisi-di-tempat) ---------------------------------------------
const editOpen = ref(false)
const editSource = ref<BarterReviseSource>()

function openEdit(reason = '') {
  if (!doc.value) return
  editSource.value = { ...doc.value, reason }
  editOpen.value = true
}

// --- VOID ------------------------------------------------------------------
const voidOpen = ref(false)
const voidReasonCode = ref('')
const voidReasonNote = ref('')
const voidSubmitting = ref(false)
const voidError = ref('')

function openVoidModal(prefillReason = '') {
  voidReasonCode.value = ''
  voidReasonNote.value = prefillReason
  voidError.value = ''
  voidOpen.value = true
}
function handleUnlockPrint(payload: { intent: 'EDIT' | 'VOID', reason: string }) {
  if (payload.intent === 'VOID') openVoidModal(payload.reason)
  else openEdit(payload.reason)
}
function callVoid(headers?: Record<string, string>) {
  return api.post(
    `/compensations/${id}/void`,
    { reasonCode: voidReasonCode.value, reasonNote: voidReasonNote.value },
    headers
  )
}
async function submitVoid() {
  if (!voidReasonCode.value.trim() || !voidReasonNote.value.trim()) {
    voidError.value = 'Kode alasan dan catatan alasan wajib diisi.'
    return
  }
  voidError.value = ''
  voidSubmitting.value = true
  voidOpen.value = false
  try {
    await performDualGateVoid(doc.value?.printStatus === 'PRINTED', callVoid)
    await load()
  } catch (err) {
    voidOpen.value = true
    if (err instanceof StepUpCancelledError) {
      voidError.value = 'Persetujuan dibatalkan — barter belum dibatalkan.'
      return
    }
    voidError.value = getErrorMessage(err, 'Gagal membatalkan barter barang.')
  } finally {
    voidSubmitting.value = false
  }
}
</script>

<template>
  <div class="p-4 flex flex-col gap-4 max-w-4xl">
    <PageHeader>
      <UButton
        color="neutral"
        variant="ghost"
        icon="i-lucide-arrow-left"
        to="/kas-bank/kompensasi"
      >
        Keluar
      </UButton>
    </PageHeader>

    <USkeleton
      v-if="loading"
      class="h-40 w-full"
    />
    <UEmpty
      v-else-if="loadError"
      icon="i-lucide-alert-triangle"
      title="Gagal memuat detail"
      :description="loadError"
    />

    <div
      v-else-if="doc"
      class="flex flex-col gap-4"
    >
      <UAlert
        v-if="doc.postingStatus === 'VOIDED'"
        color="error"
        variant="subtle"
        icon="i-lucide-ban"
        title="Barter barang ini sudah VOID"
        :description="`${doc.voidReasonCode ?? ''} — ${doc.voidReasonNote ?? ''}`"
      />

      <div class="flex items-center justify-between gap-2">
        <h2 class="text-lg font-semibold font-mono">
          {{ doc.compensationNumber }}
        </h2>
        <DocumentActions
          :posting-status="doc.postingStatus"
          :print-status="doc.printStatus"
          @print="handlePrint"
          @edit="openEdit()"
          @void="openVoidModal()"
          @unlock-print="handleUnlockPrint"
        />
      </div>

      <DocumentStatusBadges
        :posting-status="doc.postingStatus"
        :print-status="doc.printStatus"
      />

      <div class="text-sm text-muted">
        {{ formatDate(doc.compensationDate) }} · Pelanggan {{ doc.customerName }} · Supplier {{ doc.supplierName }}
        <template v-if="doc.revisionNumber > 0">
          · Revisi ke-{{ doc.revisionNumber }}
        </template>
        <template v-if="doc.createdByName">
          · Dibuat oleh {{ doc.createdByName }}
        </template>
      </div>
      <div
        v-if="doc.notes"
        class="text-sm"
      >
        {{ doc.notes }}
      </div>

      <DataTable
        :rows="doc.lines as unknown as Record<string, unknown>[]"
        :columns="lineColumns as Column<Record<string, unknown>>[]"
        dense
        zebra
        :searchable="false"
      />

      <InfoStrip
        :items="[
          { label: 'Nilai Barter', value: rupiah(doc.amount) },
          { label: 'Jurnal', value: 'Hutang Usaha (D) / Piutang (K)' }
        ]"
      />
    </div>

    <BarterFormModal
      v-model:open="editOpen"
      :revise="editSource"
      @saved="load"
    />

    <UModal
      v-model:open="voidOpen"
      title="VOID Barter Barang"
      description="Dokumen tidak dihapus — dibatalkan dengan jurnal pembalik bertanggal hari ini; sisa tagihan kedua faktur kembali seperti sebelum barter."
    >
      <template #body>
        <div class="flex flex-col gap-4">
          <UAlert
            v-if="voidError"
            color="error"
            variant="subtle"
            icon="i-lucide-alert-triangle"
            :description="voidError"
          />
          <UFormField
            label="Kode Alasan"
            required
          >
            <UInput
              v-model="voidReasonCode"
              class="w-full"
              placeholder="mis. SALAH_INPUT"
            />
          </UFormField>
          <UFormField
            label="Catatan Alasan"
            required
          >
            <UTextarea
              v-model="voidReasonNote"
              class="w-full"
            />
          </UFormField>
        </div>
      </template>
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton
            color="neutral"
            variant="ghost"
            @click="voidOpen = false"
          >
            Batal
          </UButton>
          <UButton
            color="error"
            :loading="voidSubmitting"
            :disabled="voidSubmitting"
            @click="submitVoid"
          >
            VOID
          </UButton>
        </div>
      </template>
    </UModal>
  </div>
</template>
