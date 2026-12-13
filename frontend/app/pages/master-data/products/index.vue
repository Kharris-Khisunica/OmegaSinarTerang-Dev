<script setup lang="ts">
definePageMeta({ title: 'Produk' })

const schema = useProductSchema()

// Harga pokok hanya untuk MASTER/SUPERVISOR (feedback 10 Des #7).
const { columns, staticQuery } = useProductListConfig()
</script>

<template>
  <div class="p-4 flex flex-col gap-4">
    <PageHeader />

    <MasterDataCrudPage
      title="Produk"
      endpoint="/products"
      list-to="/master-data/products"
      :columns="columns"
      :static-query="staticQuery"
      :schema="schema"
      :transform-in="productTransformIn"
      :transform-out="productTransformOut"
      search-placeholder="Cari kode atau nama produk..."
      :default-sort="{ key: 'code', dir: 'asc' }"
      entity-label-singular="produk ini"
    />
  </div>
</template>
