import type { Ref } from 'vue'

/**
 * Konfirmasi sebelum keluar dari <UModal> entri/ubah yang isinya belum
 * disimpan (31 Des 2026) — padanan pengaman <DocumentModal> untuk modal polos
 * (Penerimaan/Pengeluaran Kas, Barter Barang). Mencakup tombol X, klik di luar
 * modal, Esc, pindah halaman, dan menutup/memuat ulang tab.
 *
 * Pasang sebagai `:open="open" @update:open="onOpenChange"` — JANGAN
 * `v-model:open`, karena itu menutup modal sebelum sempat bertanya. Menutup
 * SETELAH simpan berhasil cukup `open.value = false`.
 */
export function useUnsavedGuard(open: Ref<boolean>, dirty: Ref<boolean>) {
  function canLeave(): boolean {
    return !open.value || !dirty.value
      || window.confirm('Ada perubahan yang belum disimpan. Keluar dan buang perubahan?')
  }
  function onOpenChange(value: boolean) {
    if (value) {
      open.value = true
    } else if (canLeave()) {
      open.value = false
    }
  }

  function onBeforeUnload(e: BeforeUnloadEvent) {
    if (!open.value || !dirty.value) return
    e.preventDefault()
    e.returnValue = ''
  }
  onMounted(() => window.addEventListener('beforeunload', onBeforeUnload))
  onUnmounted(() => window.removeEventListener('beforeunload', onBeforeUnload))
  onBeforeRouteLeave(() => canLeave())

  return { onOpenChange }
}
