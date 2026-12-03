import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, defineStore, setActivePinia, skipHydrate } from '../src'
import { ref, reactive, watch, watchEffect, computed, nextTick } from 'vue'

/**
 * Regression coverage for hydration/watch ordering:
 *
 * In setup stores the setup function runs first (registering `watch()` /
 * `watchEffect()` listeners) and Pinia writes the server state into the
 * returned refs/reactive objects afterwards. Those hydration writes must not
 * be dispatched to the setup-registered watchers as if they were user
 * mutations, while `skipHydrate()`, the clear-and-replace collection semantics
 * and option stores keep working.
 */
describe('hydration watch order', () => {
  beforeEach(() => {
    setActivePinia(undefined)
  })

  it('does not notify setup watchers when server state is hydrated', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    pinia.state.value.main = { count: 42, name: 'server' }

    const preSpy = vi.fn()
    const syncSpy = vi.fn()
    const effectSpy = vi.fn()

    const useMain = defineStore('main', () => {
      const count = ref(0)
      const name = ref('default')
      const double = computed(() => count.value * 2)

      watch(count, (value, old) => preSpy(value, old))
      watch(count, (value, old) => syncSpy(value, old), { flush: 'sync' })
      watchEffect(() => effectSpy(count.value))

      return { count, name, double }
    })

    const store = useMain()

    // Hydrated values are applied synchronously and correct.
    expect(store.count).toBe(42)
    expect(store.name).toBe('server')
    // Computed invalidation is not muted: the getter recomputes from the
    // hydrated ref instead of returning the default-based cached value.
    expect(store.double).toBe(84)

    // Neither sync nor pre-flush watchers observe the hydration write.
    expect(syncSpy).not.toHaveBeenCalled()
    expect(preSpy).not.toHaveBeenCalled()
    // watchEffect only ran its immediate invocation with the setup default.
    expect(effectSpy.mock.calls.map((call) => call[0])).toEqual([0])

    // Let the pre-flush scheduler queue drain (and any microtasks settle).
    await nextTick()
    await Promise.resolve()
    await nextTick()

    expect(syncSpy).not.toHaveBeenCalled()
    expect(preSpy).not.toHaveBeenCalled()
    expect(effectSpy.mock.calls.map((call) => call[0])).toEqual([0])

    // A genuine user mutation still reaches every listener.
    store.count = 10
    expect(syncSpy).toHaveBeenCalledTimes(1)
    expect(syncSpy.mock.calls[0][0]).toBe(10)

    await nextTick()
    expect(preSpy).toHaveBeenCalledTimes(1)
    expect(preSpy.mock.calls[0][0]).toBe(10)
    expect(effectSpy.mock.calls.map((call) => call[0])).toEqual([0, 10])
  })

  it('silences multi-source watchers across several hydrated keys', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    pinia.state.value.multi = { a: 1, b: 2 }

    const spy = vi.fn()
    const useMulti = defineStore('multi', () => {
      const a = ref(0)
      const b = ref(0)
      watch(
        () => [a.value, b.value],
        (values) => spy(values)
      )
      return { a, b }
    })

    const store = useMulti()
    await nextTick()
    expect(spy).not.toHaveBeenCalled()

    store.a = 5
    await nextTick()
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0]).toEqual([5, 2])
  })

  it('keeps skipHydrate properties untouched and their watchers reactive', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    pinia.state.value.sk = { items: new Map([['a', 1]]) }

    const watchSpy = vi.fn()
    const useSk = defineStore('sk', () => {
      const items = skipHydrate(reactive(new Map<string, number>()))
      watch(
        () => [...items.entries()],
        () => watchSpy([...items.entries()]),
        { deep: true }
      )
      return { items }
    })

    const store = useSk()
    // skipHydrate: the server Map is not written into the local default Map.
    expect(store.items.size).toBe(0)
    await nextTick()
    expect(watchSpy).not.toHaveBeenCalled()

    store.items.set('b', 2)
    await nextTick()
    expect(watchSpy).toHaveBeenCalledTimes(1)
    expect(watchSpy.mock.calls[0][0]).toEqual([['b', 2]])
  })

  it('preserves clear-and-replace semantics for collections during hydration', () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    pinia.state.value.coll = {
      set: new Set(['a']),
      map: new Map([['y', 2]]),
      list: ['x'],
      nested: {
        set: new Set(['a']),
        map: new Map([['y', 2]]),
      },
    }

    const useColl = defineStore('coll', () => {
      const set = reactive(new Set(['default']))
      const map = reactive(new Map([['x', 1]]))
      const list = reactive(['a', 'b', 'c'])
      const nested = reactive({
        set: new Set(['default']),
        map: new Map([['x', 1]]),
      })
      return { set, map, list, nested }
    })

    const store = useColl()

    // Server state is authoritative: defaults are cleared, not unioned.
    expect([...store.set.values()]).toEqual(['a'])
    expect([...store.map.entries()]).toEqual([['y', 2]])
    expect([...store.list]).toEqual(['x'])
    expect([...store.nested.set.values()]).toEqual(['a'])
    expect([...store.nested.map.entries()]).toEqual([['y', 2]])
  })

  it('does not change option store hydration (state tree adoption)', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    pinia.state.value.opt = { count: 42, name: 'server' }

    const useOpt = defineStore('opt', {
      state: () => ({ count: 0, name: 'default' }),
    })

    const store = useOpt()
    // The option store adopts `pinia.state.value.opt` via toRefs instead of
    // writing into freshly created defaults.
    expect(store.count).toBe(42)
    expect(store.name).toBe('server')
    expect(store.$state).toEqual({ count: 42, name: 'server' })

    store.count = 7
    await nextTick()
    expect(store.count).toBe(7)
    expect(pinia.state.value.opt.count).toBe(7)
  })

  it('still delivers $subscribe mutations after store creation', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    pinia.state.value.sub = { n: 1 }

    const subDefault = vi.fn()
    const subSync = vi.fn()

    const useSub = defineStore('sub', () => {
      const n = ref(0)
      return { n }
    })

    const store = useSub()
    store.$subscribe((mutation, state) => subDefault(mutation.type, state.n))
    store.$subscribe((mutation, state) => subSync(mutation.type, state.n), {
      flush: 'sync',
    })

    await nextTick()
    expect(subDefault).not.toHaveBeenCalled()
    expect(subSync).not.toHaveBeenCalled()

    store.n = 2
    expect(subSync).toHaveBeenCalledTimes(1)
    expect(subSync.mock.calls[0][0]).toBe('direct')
    await nextTick()
    expect(subDefault).toHaveBeenCalledTimes(1)
    expect(subDefault.mock.calls[0][1]).toBe(2)
  })
})
