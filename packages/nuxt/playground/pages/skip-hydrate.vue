<script lang="ts" setup>
const store = useWithSkipHydrateStore()
const skipHydrateState = computed(() => {
  return store.skipped?.text === 'I should not be serialized or hydrated'
    ? 'skipHydrate-wrapped state is correct'
    : 'skipHydrate-wrapped state is incorrect'
})
const nestedSkipHydrateState = computed(() => {
  return store.nested.skipped?.text ===
    'I should not be serialized or hydrated when nested' &&
    store.nested.kept === 'I should be serialized and hydrated'
    ? 'nested skipHydrate-wrapped state is correct'
    : 'nested skipHydrate-wrapped state is incorrect'
})
</script>

<template>
  <h2>skipHydrate() test</h2>
  <p>{{ skipHydrateState }}</p>
  <p>{{ nestedSkipHydrateState }}</p>
</template>
