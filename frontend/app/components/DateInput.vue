<script setup lang="ts">
/**
 * Input tanggal yang SELALU tampil DD/MM/YYYY (feedback testing 10 Des 2026 #12).
 *
 * `<input type="date">` bawaan browser mengikuti bahasa OS/browser — di satu
 * laptop MM/DD/YYYY, di laptop lain DD/MM/YYYY, sehingga operator salah baca
 * tanggal. Komponen ini mengetik teks DD/MM/YYYY (garis miring disisipkan
 * otomatis) dan tetap menyimpan nilai `YYYY-MM-DD` — kontrak v-model sama
 * dengan `<UInput type="date">` yang digantikannya, jadi pemanggil tidak
 * perlu berubah. Tombol kalender membuka pemilih tanggal native lewat input
 * tersembunyi (`showPicker()`); format TAMPILAN tetap dari komponen ini.
 */
defineOptions({ inheritAttrs: false })

const props = withDefaults(defineProps<{
  modelValue?: string | null
  placeholder?: string
  disabled?: boolean
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl'
}>(), {
  modelValue: '',
  placeholder: 'DD/MM/YYYY',
  disabled: false,
  size: undefined
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
  'change': [value: string]
}>()

const attrs = useAttrs()

function isoToDisplay(iso: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '')
  return m ? `${m[3]}/${m[2]}/${m[1]}` : ''
}

/** DD/MM/YYYY lengkap & tanggal kalender valid -> YYYY-MM-DD, selain itu null. */
function displayToIso(display: string): string | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(display)
  if (!m) return null
  const d = Number(m[1])
  const mo = Number(m[2])
  const y = Number(m[3])
  const dt = new Date(Date.UTC(y, mo - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null
  return `${m[3]}-${m[2]}-${m[1]}`
}

/** Ambil digit saja (maks 8) lalu sisipkan garis miring: 1012 -> 10/12. */
function maskDigits(raw: string): string {
  const digits = raw.replace(/\D/g, '').slice(0, 8)
  if (digits.length <= 2) return digits
  if (digits.length <= 4) return `${digits.slice(0, 2)}/${digits.slice(2)}`
  return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`
}

const display = ref(isoToDisplay(props.modelValue))
let lastEmitted = props.modelValue ?? ''

watch(() => props.modelValue, (v) => {
  if ((v ?? '') !== lastEmitted) {
    lastEmitted = v ?? ''
    display.value = isoToDisplay(v)
  }
})

function commit(iso: string) {
  if (iso === lastEmitted) return
  lastEmitted = iso
  emit('update:modelValue', iso)
  emit('change', iso)
}

function onInput(raw: string | number | boolean) {
  const masked = maskDigits(String(raw ?? ''))
  display.value = masked
  if (masked === '') {
    commit('')
    return
  }
  const iso = displayToIso(masked)
  if (iso) commit(iso)
}

const invalid = computed(() => display.value !== '' && displayToIso(display.value) === null)

function onBlur() {
  // Tanggal setengah jadi/tidak valid -> kembalikan ke nilai terakhir yang sah,
  // supaya layar tidak pernah menampilkan sesuatu yang bukan nilai model.
  if (invalid.value) display.value = isoToDisplay(lastEmitted)
}

const picker = ref<HTMLInputElement | null>(null)
function openPicker() {
  const el = picker.value
  if (!el || props.disabled) return
  el.value = lastEmitted
  try {
    el.showPicker()
  } catch {
    el.focus()
  }
}
function onPicked(e: Event) {
  const iso = (e.target as HTMLInputElement).value
  display.value = isoToDisplay(iso)
  commit(iso)
}
</script>

<template>
  <div
    class="relative"
    :class="attrs.class"
  >
    <UInput
      :model-value="display"
      :placeholder="placeholder"
      :disabled="disabled"
      :size="size"
      :color="invalid ? 'error' : undefined"
      :highlight="invalid"
      inputmode="numeric"
      maxlength="10"
      class="w-full"
      :ui="{ trailing: 'pe-1' }"
      @update:model-value="onInput"
      @blur="onBlur"
    >
      <template #trailing>
        <UButton
          icon="i-lucide-calendar"
          color="neutral"
          variant="link"
          size="xs"
          :disabled="disabled"
          tabindex="-1"
          aria-label="Pilih tanggal"
          @click="openPicker"
        />
      </template>
    </UInput>
    <input
      ref="picker"
      type="date"
      tabindex="-1"
      aria-hidden="true"
      class="pointer-events-none absolute bottom-0 left-0 h-0 w-0 opacity-0"
      @change="onPicked"
    >
  </div>
</template>
