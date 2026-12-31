<script setup lang="ts">
// Nota Barter Barang (KP, 12 Des 2026) — tidak ada referensi
// sistem lama; struktur diturunkan dari nota Retur Penjualan (PANDUAN_UI.md
// §13.1/§13.3): A5 landscape, dua per A4 portrait, kepala toko dari
// settings, kaki GRAND TOTAL + baris audit cetak. Ikut kunci cetak §2.16.
definePageMeta({ layout: 'print', roles: ['MASTER', 'OPERATOR'] })

interface CompensationLine {
  id: string
  invoiceType: 'SALES' | 'PURCHASE'
  invoiceNumber: string
  invoiceDate: string
  invoiceTotal: number
  amount: number
}
interface CompensationDetail {
  compensationNumber: string
  compensationDate: string
  customerName: string
  supplierName: string
  amount: number
  notes: string | null
  postingStatus: 'POSTED' | 'VOIDED'
  revisionNumber: number
  lines: CompensationLine[]
}
interface Setting { key: string, value: string }

const route = useRoute()
const router = useRouter()
const api = useApi()
const { user } = useAuth()
const { format: rupiah } = useRupiah()

const doc = ref<CompensationDetail | null>(null)
const store = ref<Record<string, string>>({})
const printedAt = ref('')
const loading = ref(true)
const loadError = ref('')
const printError = ref('')
const printing = ref(false)

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des']
function ddMonShortyyyy(value: string | null | undefined): string {
  if (!value) return ''
  const [y, m, d] = value.slice(0, 10).split('-').map(Number)
  if (!y || !m || !d) return ''
  return `${String(d).padStart(2, '0')}-${MONTHS_SHORT[m - 1]}-${y}`
}

async function loadAll() {
  doc.value = await api.get<CompensationDetail>(`/compensations/${route.params.id}`)
  // GET /settings MASTER-only — Operator gagal senyap (header toko kosong),
  // pola sama nota lain.
  try {
    const settings = await api.get<Setting[]>('/settings')
    store.value = Object.fromEntries(settings.map(s => [s.key, s.value]))
  } catch {
    store.value = {}
  }
}
onMounted(async () => {
  try {
    await loadAll()
  } catch (err) {
    loadError.value = getErrorMessage(err, 'Gagal memuat data barter barang.')
  } finally {
    loading.value = false
  }
})

const salesLines = computed(() => doc.value?.lines.filter(l => l.invoiceType === 'SALES') ?? [])
const purchaseLines = computed(() => doc.value?.lines.filter(l => l.invoiceType === 'PURCHASE') ?? [])

async function triggerPrint() {
  printError.value = ''
  printing.value = true
  try {
    await api.post(`/compensations/${route.params.id}/print`)
    await loadAll()
    printedAt.value = new Date().toLocaleString('id-ID')
    window.print()
  } catch (err) {
    printError.value = getErrorMessage(err, 'Gagal mendaftarkan cetak.')
  } finally {
    printing.value = false
  }
}
</script>

<template>
  <div class="p-4">
    <div class="print:hidden flex items-center gap-2 mb-4">
      <UButton
        icon="i-lucide-printer"
        :loading="printing"
        :disabled="loading || !!loadError"
        @click="triggerPrint"
      >
        Cetak
      </UButton>
      <UButton
        color="neutral"
        variant="ghost"
        icon="i-lucide-arrow-left"
        @click="router.back()"
      >
        Keluar
      </UButton>
      <span
        v-if="printError"
        class="text-sm text-red-600"
      >{{ printError }}</span>
    </div>

    <p
      v-if="loading"
      class="print:hidden text-sm text-muted"
    >
      Memuat...
    </p>
    <p
      v-else-if="loadError"
      class="print:hidden text-sm text-error"
    >
      {{ loadError }}
    </p>

    <div
      v-else-if="doc"
      class="mx-auto"
      style="width: 210mm"
    >
      <div
        v-for="copy in 2"
        :key="copy"
        class="relative p-6 flex flex-col gap-1 text-sm overflow-hidden"
        style="height: 148.5mm"
        :class="{ 'border-t border-dashed border-neutral-400': copy === 2 }"
      >
        <div
          v-if="doc.postingStatus === 'VOIDED'"
          class="absolute inset-0 flex items-center justify-center pointer-events-none"
        >
          <span
            class="text-red-600 font-black opacity-30"
            style="font-size: 90px; transform: rotate(-25deg); border: 6px solid currentColor; padding: 0 24px; letter-spacing: 8px"
          >VOID</span>
        </div>

        <div class="flex items-start justify-between">
          <div>
            <div class="font-bold text-base">
              BARTER BARANG
            </div>
            <div v-if="store.store_name">
              {{ store.store_name }}
            </div>
            <div v-if="store.store_phone">
              ( {{ store.store_phone }} )
            </div>
          </div>
          <div class="text-right">
            <div>{{ store.store_city ? `${store.store_city}, ` : '' }}{{ ddMonShortyyyy(doc.compensationDate) }}</div>
            <div>
              NO. NOTA : {{ doc.compensationNumber }}
              <span v-if="doc.revisionNumber > 0">( Revisi ke-{{ doc.revisionNumber }} )</span>
            </div>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-x-4">
          <div>PELANGGAN : <b>{{ doc.customerName }}</b></div>
          <div>SUPPLIER : <b>{{ doc.supplierName }}</b></div>
        </div>

        <div class="grid grid-cols-2 gap-x-4 mt-1">
          <table
            v-for="group in [
              { title: 'PIUTANG (FAKTUR PENJUALAN)', lines: salesLines },
              { title: 'HUTANG (FAKTUR PEMBELIAN)', lines: purchaseLines }
            ]"
            :key="group.title"
            class="w-full border-collapse self-start"
          >
            <thead>
              <tr class="border-y border-neutral-400">
                <th
                  class="text-left py-1"
                  colspan="2"
                >
                  {{ group.title }}
                </th>
                <th class="text-right py-1">
                  NILAI
                </th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="line in group.lines"
                :key="line.id"
                class="border-b border-neutral-200"
              >
                <td class="py-1 font-mono">
                  {{ line.invoiceNumber }}
                </td>
                <td class="py-1">
                  {{ ddMonShortyyyy(line.invoiceDate) }}
                </td>
                <td class="py-1 text-right">
                  {{ rupiah(line.amount, { bare: true }) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div
          v-if="doc.notes"
          class="mt-1"
        >
          KETERANGAN : {{ doc.notes }}
        </div>

        <div class="mt-auto flex items-end justify-between">
          <div class="flex gap-12">
            <div>
              <div>Dibuat Oleh,</div>
              <div class="mt-8">
                ____________
              </div>
            </div>
            <div>
              <div>Disetujui Pihak,</div>
              <div class="mt-8">
                ____________
              </div>
            </div>
          </div>
          <div class="text-right">
            <div>
              NILAI BARTER :
              <span class="font-bold underline decoration-double ml-2">{{ rupiah(doc.amount, { bare: true }) }}</span>
            </div>
            <div class="text-xs text-neutral-500">
              CETAK : {{ user?.fullName ?? '-' }} - {{ printedAt || new Date().toLocaleString('id-ID') }}
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
