import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { watch } from 'vue'
import {
  acceptHMRUpdate,
  createPinia,
  defineStore,
  setActivePinia,
  type Pinia,
} from '../src'

function createHotMock(pinia?: Pinia): any {
  return {
    data: pinia ? { pinia } : {},
    invalidate: vi.fn(),
  }
}

describe('acceptHMRUpdate with multiple stores', () => {
  let pinia: Pinia

  beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('hot updates every named store exported by the module from one registration', () => {
    const useA = defineStore('a', {
      state: () => ({ n: 0 }),
      actions: {
        inc() {
          this.n += 1
        },
      },
    })
    const useB = defineStore('b', {
      state: () => ({ label: 'old' }),
    })

    const storeA: any = useA()
    const storeB: any = useB()
    storeA.inc()
    expect(storeA.n).toBe(1)

    const hot = createHotMock(pinia)
    const accept = acceptHMRUpdate(useA, hot)

    // the updated module re-exports both stores with new definitions
    const newUseA = defineStore('a', {
      state: () => ({ n: 0, added: 'a-new' }),
      actions: {
        inc() {
          this.n += 1
        },
        dec() {
          this.n -= 1
        },
      },
    })
    const newUseB = defineStore('b', {
      state: () => ({ label: 'new', extra: true }),
    })

    accept({ useA: newUseA, useB: newUseB })

    expect(hot.invalidate).not.toHaveBeenCalled()

    // existing state is preserved while new state/actions are applied
    expect(storeA.n).toBe(1)
    expect(storeA.added).toBe('a-new')
    expect(typeof storeA.dec).toBe('function')
    storeA.dec()
    expect(storeA.n).toBe(0)

    expect(storeB.label).toBe('old')
    expect(storeB.extra).toBe(true)
  })

  it('hot updates a default exported store', () => {
    const useDefault = defineStore('default-store', {
      state: () => ({ count: 0 }),
      actions: {
        bump() {
          this.count += 1
        },
      },
    })
    const store: any = useDefault()
    store.bump()

    const hot = createHotMock(pinia)
    const accept = acceptHMRUpdate(useDefault, hot)

    const newUseDefault = defineStore('default-store', {
      state: () => ({ count: 0, flag: 'yes' }),
      actions: {
        bump() {
          this.count += 10
        },
      },
    })

    accept({ default: newUseDefault })

    expect(hot.invalidate).not.toHaveBeenCalled()
    expect(store.count).toBe(1)
    expect(store.flag).toBe('yes')
    store.bump()
    expect(store.count).toBe(11)
  })

  it('updates each store once when several registrations receive the same module', () => {
    const useA = defineStore('multi-a', {
      state: () => ({ n: 0 }),
      actions: {
        inc() {
          this.n++
        },
      },
    })
    const useB = defineStore('multi-b', {
      state: () => ({ m: 0 }),
      actions: {
        inc() {
          this.m++
        },
      },
    })

    const storeA: any = useA()
    const storeB: any = useB()

    const spyA = vi.fn()
    watch(() => storeA.n, spyA, { flush: 'sync' })

    const hot = createHotMock(pinia)
    const acceptA = acceptHMRUpdate(useA, hot)
    const acceptB = acceptHMRUpdate(useB, hot)

    const newUseA = defineStore('multi-a', {
      state: () => ({ n: 0, aNew: true }),
      actions: {
        inc() {
          this.n += 2
        },
      },
    })
    const newUseB = defineStore('multi-b', {
      state: () => ({ m: 0, bNew: true }),
      actions: {
        inc() {
          this.m += 2
        },
      },
    })
    const newModule = { useA: newUseA, useB: newUseB }

    // Vite invokes every registered callback for the same updated module
    expect(() => {
      acceptA(newModule)
      acceptB(newModule)
    }).not.toThrow()

    expect(hot.invalidate).not.toHaveBeenCalled()
    expect(storeA.aNew).toBe(true)
    expect(storeB.bNew).toBe(true)
    // the repeated applications must not spuriously trigger watchers
    expect(spyA).toHaveBeenCalledTimes(0)

    storeA.inc()
    storeB.inc()
    expect(storeA.n).toBe(2)
    expect(storeB.m).toBe(2)
    expect(spyA).toHaveBeenCalledTimes(1)
  })

  it('keeps state reactivity after repeated multi-store updates', () => {
    const useA = defineStore('react-a', {
      state: () => ({ n: 0 }),
    })
    const storeA: any = useA()

    const spy = vi.fn()
    watch(() => storeA.n, spy, { flush: 'sync' })

    const hot = createHotMock(pinia)
    const accept = acceptHMRUpdate(useA, hot)

    accept({
      useA: defineStore('react-a', { state: () => ({ n: 0, extra: 1 }) }),
      useB: defineStore('react-b', { state: () => ({ x: 0 }) }),
    })

    expect(spy).toHaveBeenCalledTimes(0)
    storeA.n++
    expect(spy).toHaveBeenCalledTimes(1)
    expect(storeA.extra).toBe(1)
  })

  it('does not reload when a newly added unused store appears in the module', () => {
    const useA = defineStore('keep-a', { state: () => ({ n: 0 }) })
    useA()

    const hot = createHotMock(pinia)
    const accept = acceptHMRUpdate(useA, hot)

    accept({
      useA: defineStore('keep-a', { state: () => ({ n: 0 }) }),
      // brand new store that has never been instantiated
      useC: defineStore('keep-c', { state: () => ({ c: true }) }),
    })

    expect(hot.invalidate).not.toHaveBeenCalled()
  })

  it('forces a reload and reports PINIA_R1005 when the registered store id changes', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const useA = defineStore('old-id', { state: () => ({ n: 0 }) })
    useA()

    const hot = createHotMock(pinia)
    const accept = acceptHMRUpdate(useA, hot)

    accept({
      useA: defineStore('new-id', { state: () => ({ n: 0 }) }),
    })

    expect(hot.invalidate).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalled()
    const warning = String(
      warnSpy.mock.calls
        .flat()
        .find((arg) => String(arg).includes('PINIA_R1005'))
    )
    expect(warning).toContain('PINIA_R1005')
    expect(warning).toContain('The store id changed from "old-id" to "new-id"')

    warnSpy.mockRestore()
  })

  it('updates sibling stores before reloading when one store id changes', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const useA = defineStore('rename-a', { state: () => ({ n: 0 }) })
    const useB = defineStore('stable-b', { state: () => ({ m: 0 }) })
    const storeB: any = useB()

    const hot = createHotMock(pinia)
    // the automatic plugin would register one handler per store; here a
    // single registration for A receives the whole updated module
    const acceptA = acceptHMRUpdate(useA, hot)
    const acceptB = acceptHMRUpdate(useB, hot)

    acceptA({
      useA: defineStore('renamed-a', { state: () => ({ n: 0 }) }),
      useB: defineStore('stable-b', { state: () => ({ m: 0, added: 'yes' }) }),
    })

    // A's id change still triggers the full reload diagnostic
    expect(hot.invalidate).toHaveBeenCalledTimes(1)
    // the sibling B was updated in place before the reload was requested
    expect(storeB.added).toBe('yes')

    acceptB({
      useA: defineStore('renamed-a', { state: () => ({ n: 0 }) }),
      useB: defineStore('stable-b', { state: () => ({ m: 0, added: 'yes' }) }),
    })
    // B's own registration keeps its id: no additional reload
    expect(hot.invalidate).toHaveBeenCalledTimes(1)
  })

  it('falls back to the pinia stored on the initial definition', () => {
    const useA = defineStore('fallback-a', { state: () => ({ n: 0 }) })
    const storeA: any = useA(pinia)

    // no pinia in hot.data: the definition keeps a reference to its pinia
    const hot: any = { data: {}, invalidate: vi.fn() }
    const accept = acceptHMRUpdate(useA, hot)

    accept({
      useA: defineStore('fallback-a', {
        state: () => ({ n: 0, ok: true }),
      }),
    })

    expect(hot.invalidate).not.toHaveBeenCalled()
    expect(storeA.ok).toBe(true)
    expect(hot.data.pinia).toBe(pinia)
  })

  it('works with a hot mock that does not provide data', () => {
    const useA = defineStore('no-data-a', { state: () => ({ n: 0 }) })
    const storeA: any = useA()

    const hot: any = { invalidate: vi.fn() }
    const accept = acceptHMRUpdate(useA, hot)

    accept({
      useA: defineStore('no-data-a', { state: () => ({ n: 0, ok: true }) }),
    })

    expect(hot.invalidate).not.toHaveBeenCalled()
    expect(storeA.ok).toBe(true)
    expect(hot.data.pinia).toBe(pinia)
  })

  it('does nothing when no pinia is available', () => {
    const useA = defineStore('orphan-a', { state: () => ({ n: 0 }) })
    const hot = { data: {}, invalidate: vi.fn() }

    const accept = acceptHMRUpdate(useA, hot)
    expect(() =>
      accept({ useA: defineStore('orphan-a', { state: () => ({ n: 1 }) }) })
    ).not.toThrow()
    expect(hot.invalidate).not.toHaveBeenCalled()
  })
})
