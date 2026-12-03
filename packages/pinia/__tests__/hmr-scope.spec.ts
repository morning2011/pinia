import { beforeEach, describe, it, expect, vi } from 'vitest'
import { computed, createApp, onScopeDispose, ref, watch } from 'vue'
import {
  acceptHMRUpdate,
  createPinia,
  defineStore,
  setActivePinia,
} from '../src'

/**
 * These tests cover the effect-scope ownership of HMR updates: when a store
 * definition is hot-updated, the previous setup definition's scope must end at
 * replacement, the new definition's scope must be owned by the live store and
 * end on `$dispose`, and the temporary `__hot:` store's plugin/store scopes
 * must be released instead of leaking.
 */
describe('HMR scope ownership', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('stops effects created by the previous setup definition after HMR', () => {
    const external = ref(0)
    const events: string[] = []

    const useStore = defineStore('scope-watcher', () => {
      const n = ref(0)
      watch(external, () => events.push('old external'), { flush: 'sync' })
      watch(n, () => events.push('old n'), { flush: 'sync' })
      return { n }
    })
    const store: any = useStore()

    external.value++
    store.n++
    expect(events).toEqual(['old external', 'old n'])

    // simulate a HMR update with a brand new setup definition
    defineStore('scope-watcher', () => {
      const n = ref(0)
      watch(external, () => events.push('new external'), { flush: 'sync' })
      return { n }
    })(null, store)

    events.length = 0
    external.value++
    // only the new definition's watcher is still active
    expect(events).toEqual(['new external'])

    store.n++
    // the old setup's `n` watcher was stopped with the old definition scope
    expect(events).toEqual(['new external'])
  })

  it('runs the previous definition onScopeDispose cleanups at replacement and the new one at dispose', () => {
    const cleanups: string[] = []

    const useStore = defineStore('scope-cleanup', () => {
      onScopeDispose(() => cleanups.push('old definition'))
      const n = ref(0)
      return { n }
    })
    const store: any = useStore()
    expect(cleanups).toEqual([])

    defineStore('scope-cleanup', () => {
      onScopeDispose(() => cleanups.push('new definition'))
      const n = ref(0)
      return { n }
    })(null, store)

    // the old definition scope is ended by the HMR replacement
    expect(cleanups).toEqual(['old definition'])

    store.$dispose()
    // the adopted new definition scope is ended by the store destruction
    expect(cleanups).toEqual(['old definition', 'new definition'])
  })

  it('keeps the new definition effects reactive until the store is disposed', () => {
    const oldEvents: number[] = []
    const newEvents: number[] = []

    const useStore = defineStore('scope-live', () => {
      const n = ref(0)
      watch(n, (value) => oldEvents.push(value), { flush: 'sync' })
      const double = computed(() => n.value * 2)
      return { n, double }
    })
    const store: any = useStore()

    store.n = 1
    expect(oldEvents).toEqual([1])
    expect(store.double).toBe(2)

    defineStore('scope-live', () => {
      const n = ref(0)
      watch(n, (value) => newEvents.push(value), { flush: 'sync' })
      return { n }
    })(null, store)

    // state was preserved (n was 1; the new watcher also observes the
    // preservation write) and the new definition's watcher/getter are live
    expect(store.n).toBe(1)
    newEvents.length = 0
    store.n++
    expect(newEvents).toEqual([2])

    store.$dispose()
    store.n++
    // the adopted definition scope was stopped by $dispose
    expect(newEvents).toEqual([2])
  })

  it('releases the temporary HMR store plugin effects while keeping the live ones', () => {
    const pinia = createPinia()
    const app = createApp({})
    app.use(pinia)
    setActivePinia(pinia)

    const external = ref(0)
    const pluginEvents: string[] = []
    pinia.use(({ store }) => {
      // plugin-created effects run in the store scope and must not survive the
      // temporary `__hot:` store they were created on
      watch(external, () => pluginEvents.push(store.$id), { flush: 'sync' })
    })

    const useStore = defineStore('scope-plugin', () => {
      const n = ref(0)
      return { n }
    })
    const store: any = useStore()

    external.value++
    expect(pluginEvents).toEqual(['scope-plugin'])

    defineStore('scope-plugin', () => {
      const n = ref(0)
      return { n }
    })(null, store)

    pluginEvents.length = 0
    external.value++
    // the `__hot:scope-plugin` plugin watcher was released with the temp store
    expect(pluginEvents).toEqual(['scope-plugin'])

    store.$dispose()
    pluginEvents.length = 0
    external.value++
    // the live store's plugin watcher is stopped by $dispose
    expect(pluginEvents).toEqual([])
  })

  it('rotates definition scopes across repeated HMR updates', () => {
    const external = ref(0)
    const events: string[] = []

    const makeSetup = (tag: string) => () => {
      watch(external, () => events.push(tag), { flush: 'sync' })
      return { n: ref(0) }
    }

    const useStore = defineStore('scope-multi', makeSetup('gen0'))
    const store: any = useStore()

    defineStore('scope-multi', makeSetup('gen1'))(null, store)
    defineStore('scope-multi', makeSetup('gen2'))(null, store)

    events.length = 0
    external.value++
    // both previous generations were ended at their replacement
    expect(events).toEqual(['gen2'])

    store.$dispose()
    events.length = 0
    external.value++
    expect(events).toEqual([])
  })

  it('keeps $subscribe subscriptions across HMR', () => {
    const pinia = createPinia()
    setActivePinia(pinia)

    const useStore = defineStore('scope-subscribe', () => {
      const n = ref(0)
      return { n }
    })
    const store: any = useStore()
    const spy = vi.fn()
    store.$subscribe(spy)

    defineStore('scope-subscribe', () => {
      const n = ref(0)
      return { n }
    })(null, store)

    store.$patch({ n: 1 })
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('keeps $onAction subscriptions across HMR', () => {
    const pinia = createPinia()
    setActivePinia(pinia)

    const setup = () => {
      const n = ref(0)
      function increment() {
        n.value++
      }
      return { n, increment }
    }

    const useStore = defineStore('scope-action', setup)
    const store: any = useStore()
    const spy = vi.fn()
    store.$onAction(spy)

    defineStore('scope-action', setup)(null, store)

    store.increment()
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('transfers scope ownership to the live store and keeps the store scope alive', () => {
    const useStore = defineStore('scope-ownership', () => {
      const n = ref(0)
      return { n }
    })
    const store: any = useStore()

    const oldSetupScope = store._setupScope
    const oldStoreScope = store._scope
    expect(oldSetupScope).toBeTruthy()
    expect(oldStoreScope).toBeTruthy()
    expect(oldSetupScope.active).toBe(true)
    expect(oldStoreScope.active).toBe(true)
    expect(oldSetupScope).not.toBe(oldStoreScope)

    defineStore('scope-ownership', () => {
      const n = ref(0)
      return { n }
    })(null, store)

    // the old definition scope ended at replacement...
    expect(oldSetupScope.active).toBe(false)
    // ...while the store-level scope (subscriptions/plugins) survives
    expect(oldStoreScope.active).toBe(true)
    // and the new definition scope is adopted by the live store
    expect(store._setupScope.active).toBe(true)
    expect(store._setupScope).not.toBe(oldSetupScope)
    expect(store._scope).toBe(oldStoreScope)
  })

  it('works through the acceptHMRUpdate entry point and ends the old scope', () => {
    const pinia = createPinia()
    setActivePinia(pinia)

    const external = ref(0)
    const events: string[] = []

    const initialUseStore = defineStore('accept-id', () => {
      watch(external, () => events.push('old'), { flush: 'sync' })
      return { n: ref(0) }
    })
    const store: any = initialUseStore()

    const hot: { data: Record<string, unknown> } = { data: {} }
    const accept = acceptHMRUpdate(initialUseStore, hot)

    // the re-evaluated module exports the new definition under a new name
    const newUseStore = defineStore('accept-id', () => {
      watch(external, () => events.push('new'), { flush: 'sync' })
      return { n: ref(0) }
    })
    accept({ useAcceptStore: newUseStore })

    // the pinia instance is preserved on the hot data
    expect((hot.data as any).pinia).toBe(pinia)

    events.length = 0
    external.value++
    expect(events).toEqual(['new'])

    store.$dispose()
    events.length = 0
    external.value++
    expect(events).toEqual([])
  })

  it('rotates scopes for Options stores and keeps getters reactive', () => {
    const pinia = createPinia()
    setActivePinia(pinia)

    const useStore = defineStore('options-scope', {
      state: () => ({ n: 0 }),
      getters: {
        double: (state) => state.n * 2,
      },
      actions: {
        increment() {
          this.n++
        },
      },
    })
    const store: any = useStore(pinia)

    const oldSetupScope = store._setupScope
    expect(oldSetupScope.active).toBe(true)
    expect(store.double).toBe(0)

    defineStore('options-scope', {
      state: () => ({ n: 0 }),
      getters: {
        double: (state) => state.n * 2,
        triple: (state) => state.n * 3,
      },
      actions: {
        increment() {
          this.n++
        },
      },
    })(null, store)

    // the old options-definition scope ended and the new one was adopted
    expect(oldSetupScope.active).toBe(false)
    expect(store._setupScope.active).toBe(true)
    expect(store._setupScope).not.toBe(oldSetupScope)

    store.n = 3
    expect(store.double).toBe(6)
    expect(store.triple).toBe(9)

    store.increment()
    expect(store.n).toBe(4)
    expect(store.double).toBe(8)
    expect(store.triple).toBe(12)

    store.$dispose()
    expect(store._setupScope.active).toBe(false)
    expect(store._scope.active).toBe(false)
  })
})
