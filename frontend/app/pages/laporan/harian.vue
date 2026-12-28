<script setup lang="ts">
import type { Column } from '~/types/data-table'

// Laporan Harian (13 Des 2026, keputusan user -- belum dikonfirmasi ulang ke
// klien). Bentuk dari sheet GT1-GT4 `docs/BUKU NOMOR SALES ORDER 2026.xlsx`:
// Penjualan per salesman -> Retur -> Piutang -> Pelunasan non-tunai ->
// Pelunasan tunai -> Biaya -> Hutang Supplier -> UANG SETOR KE BAPAK.
// BE GET /daily-report?date= -- terbuka SEMUA role.
//
// Sekaligus TUTUP KAS HARIAN: Kas Toko -> Kas Kecil (isi ulang sampai target)
// dan sisa Kas Toko -> Kas Besar, dua Pindah Buku Kas dalam satu transaksi.
// Tombolnya hanya MASTER/OPERATOR (hak tulis Pindah Buku Kas); SUPERVISOR
// melihat saja. Nominal TIDAK dikirim dari layar -- dihitung ulang server.
// Tutup kas TIDAK mengunci tanggal; transaksi susulan ditandai di panel.
definePageMeta({ title: 'Laporan Harian' })

type RowType = 'header' | 'item' | 'info' | 'subtotal' | 'total' | 'note'

interface DailyRow extends Record<string, unknown> {
  section: string
  label: string
  detail: string | null
  amount: number | null
  total: number | null
  rowType: RowType
}

interface CashAccountRef { id: string, code: string, name: string }

interface DailySummary {
  date: string
  basis: {
    storeCash: CashAccountRef
    pettyCash: CashAccountRef
    mainCash: CashAccountRef
    pettyCashTarget: number
    storeBalance: number
    pettyBalance: number
    refillAmount: number
    depositAmount: number
    blockReason: string | null
  }
  closing: {
    id: string
    createdAt: string
    createdByName: string | null
    refillAmount: number
    depositAmount: number
    refillTransferNumber: string | null
    depositTransferNumber: string | null
    note: string | null
  } | null
  changedAfterClosing: boolean
  voidedClosingCount: number
}

interface DailyResponse {
  rows: DailyRow[]
  summary: DailySummary
}

function todayIsoLocal(): string {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${dd}`
}

const api = useApi()
const toast = useToast()
const { format: rupiah } = useRupiah()
const { withStepUp } = useStepUp()
const { activeRole } = useAuthUser()
const canClose = computed(() => activeRole.value === 'MASTER' || activeRole.value === 'OPERATOR')

const date = ref(todayIsoLocal())
const rows = ref<DailyRow[]>([])
const summary = ref<DailySummary | null>(null)
const status = ref<'idle' | 'pending' | 'success' | 'error'>('idle')
const errorMessage = ref('')

async function load() {
  if (!date.value) return
  status.value = 'pending'
  errorMessage.value = ''
  try {
    const res = await api.get<DailyResponse>('/daily-report', { date: date.value })
    rows.value = res.rows
    summary.value = res.summary
    status.value = 'success'
  } catch (err) {
    rows.value = []
    summary.value = null
    status.value = 'error'
    errorMessage.value = getErrorMessage(err, 'Gagal memuat laporan.')
  }
}

watch(date, load, { immediate: true })

const money = (v: unknown) => (v === null || v === undefined ? '' : rupiah(v as number, { bare: true }))

const columns: Column<DailyRow>[] = [
  { key: 'section', label: 'Bagian' },
  { key: 'label', label: 'Keterangan' },
  { key: 'detail', label: 'Rincian', format: v => (v as string | null) ?? '' },
  { key: 'amount', label: 'Jumlah', align: 'right', format: money },
  { key: 'total', label: 'Total', align: 'right', format: money }
]

function rowClass(row: DailyRow): string {
  switch (row.rowType) {
    case 'header': return 'font-semibold bg-elevated/60'
    case 'subtotal': return 'font-medium'
    case 'total': return 'font-bold border-t-2 border-default bg-primary/5'
    case 'info': return 'text-muted italic'
    case 'note': return 'text-muted'
    default: return ''
  }
}

const fileNamePrefix = computed(() => `laporan-harian-${date.value}`)

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' })
}

// ---- Tutup Kas Harian -------------------------------------------------
const closeOpen = ref(false)
const closeNote = ref('')
const closeSubmitting = ref(false)
const closeError = ref('')

function openClose() {
  closeNote.value = ''
  closeError.value = ''
  closeOpen.value = true
}

async function submitClose() {
  if (closeSubmitting.value) return
  closeSubmitting.value = true
  closeError.value = ''
  try {
    await api.post('/daily-report/close', {
      closingDate: date.value,
      ...(closeNote.value.trim() ? { note: closeNote.value.trim() } : {})
    })
    closeOpen.value = false
    toast.add({ title: 'Kas harian ditutup', description: 'Dua Pindah Buku Kas sudah diterbitkan.', color: 'success' })
    await load()
  } catch (err) {
    closeError.value = getErrorMessage(err, 'Gagal menutup kas harian.')
  } finally {
    closeSubmitting.value = false
  }
}

// ---- Batalkan Tutup Kas (VOID kedua PB) --------------------------------
const voidOpen = ref(false)
const voidReasonCode = ref('')
const voidReasonNote = ref('')
const voidSubmitting = ref(false)
const voidError = ref('')

function openVoid() {
  voidReasonCode.value = ''
  voidReasonNote.value = ''
  voidError.value = ''
  voidOpen.value = true
}

async function submitVoid() {
  if (voidSubmitting.value || !summary.value?.closing) return
  if (!voidReasonCode.value.trim() || !voidReasonNote.value.trim()) {
    voidError.value = 'Kode alasan dan catatan alasan wajib diisi.'
    return
  }
  voidSubmitting.value = true
  voidError.value = ''
  const closingId = summary.value.closing.id
  try {
    // Endpoint memakai header x-void-authorization-request-id (pola sama
    // POST /cash-transfers/:id/void) -- dipetakan dari header generik.
    await withStepUp(headers =>
      api.post(`/daily-report/closings/${closingId}/void`, {
        reasonCode: voidReasonCode.value,
        reasonNote: voidReasonNote.value
      }, headers ? { 'x-void-authorization-request-id': headers['x-authorization-request-id'] as string } : undefined)
    )
    voidOpen.value = false
    toast.add({ title: 'Tutup Kas dibatalkan', color: 'success' })
    await load()
  } catch (err) {
    if (err instanceof StepUpCancelledError) return
    voidError.value = getErrorMessage(err, 'Gagal membatalkan Tutup Kas.')
  } finally {
    voidSubmitting.value = false
  }
}
</script>

<template>
  <div class="p-4 flex flex-col gap-4">
    <PageHeader description="Rekap harian penjualan, pelunasan, biaya, dan hutang supplier sampai UANG SETOR KE BAPAK -- sekaligus Tutup Kas Harian (Kas Toko ke Kas Besar, isi ulang Kas Kecil).">
      <ExportButton
        v-if="rows.length > 0"
        endpoint="/daily-report"
        :file-name-prefix="fileNamePrefix"
        :filters="() => ({ date })"
      />
    </PageHeader>

    <div class="flex flex-wrap items-end gap-3">
      <UFormField label="Tanggal">
        <DateInput
          v-model="date"
          class="w-40"
        />
      </UFormField>
    </div>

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
      title="Gagal memuat laporan"
      :description="errorMessage"
      :actions="[{ label: 'Coba lagi', onClick: load }]"
    />
    <template v-else-if="summary">
      <UCard>
        <div class="flex flex-wrap items-start justify-between gap-4">
          <div class="flex flex-col gap-1">
            <div class="flex items-center gap-2">
              <span class="font-semibold">Tutup Kas Harian</span>
              <UBadge
                v-if="summary.closing"
                color="success"
                variant="subtle"
              >
                Sudah ditutup
              </UBadge>
              <UBadge
                v-else
                color="neutral"
                variant="subtle"
              >
                Belum ditutup
              </UBadge>
            </div>
            <div
              v-if="summary.closing"
              class="text-sm text-muted"
            >
              {{ summary.closing.createdByName ?? '-' }} · {{ formatDateTime(summary.closing.createdAt) }}
              <span v-if="summary.closing.note"> · {{ summary.closing.note }}</span>
            </div>
            <dl class="grid grid-cols-[auto_auto] gap-x-6 gap-y-1 text-sm mt-1">
              <dt class="text-muted">
                Isi ulang {{ summary.basis.pettyCash.name }} (target {{ rupiah(summary.basis.pettyCashTarget) }})
              </dt>
              <dd class="text-right font-mono">
                {{ rupiah(summary.closing ? summary.closing.refillAmount : summary.basis.refillAmount) }}
                <span
                  v-if="summary.closing?.refillTransferNumber"
                  class="text-muted"
                > · {{ summary.closing.refillTransferNumber }}</span>
              </dd>
              <dt class="text-muted">
                Setoran {{ summary.basis.storeCash.name }} → {{ summary.basis.mainCash.name }}
              </dt>
              <dd class="text-right font-mono font-semibold">
                {{ rupiah(summary.closing ? summary.closing.depositAmount : summary.basis.depositAmount) }}
                <span
                  v-if="summary.closing?.depositTransferNumber"
                  class="text-muted font-normal"
                > · {{ summary.closing.depositTransferNumber }}</span>
              </dd>
            </dl>
          </div>
          <div
            v-if="canClose"
            class="flex gap-2"
          >
            <UButton
              v-if="!summary.closing"
              icon="i-lucide-lock"
              :disabled="!!summary.basis.blockReason"
              @click="openClose"
            >
              Tutup Kas Harian
            </UButton>
            <UButton
              v-else
              icon="i-lucide-undo-2"
              color="error"
              variant="outline"
              @click="openVoid"
            >
              Batalkan Tutup Kas
            </UButton>
          </div>
        </div>
        <UAlert
          v-if="summary.closing && summary.changedAfterClosing"
          class="mt-3"
          color="warning"
          variant="subtle"
          icon="i-lucide-alert-triangle"
          title="Ada transaksi setelah tutup kas"
          :description="`Hitungan sekarang: isi ulang ${rupiah(summary.basis.refillAmount)}, setoran ${rupiah(summary.basis.depositAmount)}. Batalkan Tutup Kas lalu tutup ulang supaya Pindah Buku Kas sesuai.`"
        />
        <UAlert
          v-else-if="!summary.closing && summary.basis.blockReason"
          class="mt-3"
          color="neutral"
          variant="subtle"
          icon="i-lucide-info"
          :description="summary.basis.blockReason"
        />
      </UCard>

      <DataTable
        :rows="rows"
        :columns="columns"
        dense
        :searchable="false"
        :sortable="false"
        empty-text="< Tidak Ada Data Untuk Ditampilkan >"
        :row-class="rowClass"
      />
    </template>

    <!-- Konfirmasi Tutup Kas -->
    <UModal
      v-model:open="closeOpen"
      title="Tutup Kas Harian"
      :description="`Tanggal ${formatDate(date)}. Dua Pindah Buku Kas akan diterbitkan; nominal dihitung ulang dari buku besar saat disimpan.`"
    >
      <template #body>
        <div
          v-if="summary"
          class="flex flex-col gap-4"
        >
          <UAlert
            v-if="closeError"
            color="error"
            variant="subtle"
            icon="i-lucide-alert-triangle"
            :description="closeError"
          />
          <dl class="grid grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-sm">
            <dt>{{ summary.basis.storeCash.name }} → {{ summary.basis.pettyCash.name }}</dt>
            <dd class="text-right font-mono">
              {{ rupiah(summary.basis.refillAmount) }}
            </dd>
            <dt>{{ summary.basis.storeCash.name }} → {{ summary.basis.mainCash.name }}</dt>
            <dd class="text-right font-mono font-semibold">
              {{ rupiah(summary.basis.depositAmount) }}
            </dd>
          </dl>
          <UFormField label="Catatan (opsional)">
            <UInput
              v-model="closeNote"
              class="w-full"
              placeholder="mis. disetor oleh ..."
            />
          </UFormField>
        </div>
      </template>
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton
            color="neutral"
            variant="ghost"
            @click="closeOpen = false"
          >
            Batal
          </UButton>
          <UButton
            :loading="closeSubmitting"
            :disabled="closeSubmitting"
            @click="submitClose"
          >
            Tutup Kas
          </UButton>
        </div>
      </template>
    </UModal>

    <!-- Batalkan Tutup Kas -->
    <UModal
      v-model:open="voidOpen"
      title="Batalkan Tutup Kas Harian"
      description="Kedua Pindah Buku Kas di-VOID dengan jurnal pembalik bertanggal hari ini. Sesudahnya kas tanggal ini bisa ditutup ulang."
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
              placeholder="mis. TRANSAKSI_SUSULAN"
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
            Batalkan Tutup Kas
          </UButton>
        </div>
      </template>
    </UModal>
  </div>
</template>
