<script setup lang="ts">
/**
 * Saldo awal kas & bank (31 Des 2026) — bagian layar Saldo Awal, MASTER saja.
 * Yang diketik = saldo AKHIR yang diinginkan per akun; backend menjurnal
 * selisihnya dari saldo awal yang berlaku, jadi mengubah angka di sini adalah
 * cara mengoreksinya.
 */
interface CashAccount { id: string, code: string, name: string, amount: number }
interface OpeningCash { openingDate: string | null, accounts: CashAccount[] }

const api = useApi()
const toast = useToast()
const { format: rupiah } = useRupiah()

const data = ref<OpeningCash | null>(null)
const amounts = ref<Record<string, number | undefined>>({})
const error = ref('')
const saving = ref(false)

function apply(res: OpeningCash) {
  data.value = res
  amounts.value = Object.fromEntries(res.accounts.map(a => [a.id, a.amount || undefined]))
}

async function load() {
  error.value = ''
  try {
    apply(await api.get<OpeningCash>('/opening-balance/cash'))
  } catch (err) {
    error.value = getErrorMessage(err, 'Gagal memuat saldo awal kas & bank.')
  }
}
onMounted(load)

const accounts = computed(() => data.value?.accounts ?? [])
const changed = computed(() => accounts.value.filter(a => (amounts.value[a.id] ?? 0) !== a.amount))
const total = computed(() => accounts.value.reduce((s, a) => s + (amounts.value[a.id] ?? 0), 0))
const dateLabel = computed(() => data.value?.openingDate?.split('-').reverse().join('/') ?? '')

useUnsavedGuard(ref(true), computed(() => changed.value.length > 0))

async function save() {
  if (saving.value || changed.value.length === 0) return
  const detail = changed.value
    .map(a => `${a.name}: ${rupiah(a.amount)} → ${rupiah(amounts.value[a.id] ?? 0)}`)
    .join('\n')
  if (!window.confirm(`Simpan saldo awal per ${dateLabel.value}?\n\n${detail}`)) return
  saving.value = true
  error.value = ''
  try {
    const res = await api.post<OpeningCash & { entryNumber: string }>('/opening-balance/cash', {
      lines: changed.value.map(a => ({ accountId: a.id, amount: amounts.value[a.id] ?? 0 }))
    })
    apply(res)
    toast.add({ title: 'Saldo awal kas & bank tersimpan', description: `Jurnal ${res.entryNumber}`, color: 'success' })
  } catch (err) {
    error.value = getErrorMessage(err, 'Gagal menyimpan saldo awal kas & bank.')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UPageCard
    title="Kas & Bank"
    :description="data?.openingDate
      ? `Isi uang yang ada di tiap kas dan bank per ${dateLabel}, sebelum transaksi pertama hari itu. Kalau salah, ganti angkanya lalu simpan lagi.`
      : 'Isi uang yang ada di tiap kas dan bank sebelum transaksi pertama.'"
  >
    <div class="flex flex-col gap-3">
      <UAlert
        v-if="error"
        color="error"
        variant="subtle"
        icon="i-lucide-alert-triangle"
        :title="error"
      />
      <UAlert
        v-if="data && !data.openingDate"
        color="warning"
        variant="subtle"
        icon="i-lucide-alert-triangle"
        title="Tanggal saldo awal belum diatur di Pengaturan."
      />
      <form
        v-if="accounts.length > 0"
        class="flex flex-col gap-2 max-w-xl"
        @submit.prevent="save"
      >
        <label
          v-for="account in accounts"
          :key="account.id"
          class="grid grid-cols-[1fr_14rem] items-center gap-3 text-sm"
        >
          <span>
            <span class="font-mono text-muted">{{ account.code }}</span>
            {{ account.name }}
          </span>
          <MoneyInput
            v-model="amounts[account.id]"
            :min="0"
            placeholder="0"
            class="w-full"
          />
        </label>
        <div class="grid grid-cols-[1fr_14rem] items-center gap-3 border-t border-default pt-2 font-semibold">
          <span>Total</span>
          <span class="font-mono px-2.5">{{ rupiah(total) }}</span>
        </div>
        <div>
          <UButton
            type="submit"
            icon="i-lucide-check"
            :loading="saving"
            :disabled="saving || changed.length === 0 || !data?.openingDate"
          >
            Simpan Saldo Awal Kas & Bank
          </UButton>
        </div>
      </form>
    </div>
  </UPageCard>
</template>
