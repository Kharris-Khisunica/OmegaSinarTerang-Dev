// Daftar source_type movement PEMBALIK — lihat komentar di
// stock-recorder.service.ts. File tanpa import sengaja: dipakai juga oleh
// ProductsService (harga pokok di Master Produk, feedback 10 Des #7), yang
// sendiri di-inject ke StockRecorderService.
export const REVERSAL_SOURCE_TYPES = [
  'VOID_REVERSAL',
  'REVISION_REVERSAL',
  'OPENING_CORRECTION',
] as const;
export type ReversalSourceType = (typeof REVERSAL_SOURCE_TYPES)[number];
