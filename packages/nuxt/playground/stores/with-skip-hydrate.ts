import { skipHydrate } from 'pinia'

export const useWithSkipHydrateStore = defineStore('with-skip-hydrate', () => {
  const skipped = skipHydrate(
    ref({
      text: 'I should not be serialized or hydrated',
    })
  )

  const nested = reactive({
    skipped: skipHydrate({
      text: 'I should not be serialized or hydrated when nested',
    }),
    kept: 'I should be serialized and hydrated',
  })

  return { skipped, nested }
})
