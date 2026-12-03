import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, defineStore, MutationType, setActivePinia } from '../src'

describe('Shared $subscribe deep watchers', () => {
  // Every full deep traversal reads this counting getter exactly once, so
  // `deepReads` measures how many times the state tree was walked.
  let deepReads = 0

  const useCountingStore = defineStore('sharing-count', {
    state: () => ({
      n: 0,
      tree: {
        get leaf() {
          deepReads += 1
          return 'leaf'
        },
      },
    }),
  })

  beforeEach(() => {
    setActivePinia(createPinia())
    deepReads = 0
  })

  it('walks the state tree only once for several same-flush subscribers', () => {
    const store = useCountingStore()
    const spies = [vi.fn(), vi.fn(), vi.fn()]
    spies.forEach((spy) => store.$subscribe(spy, { flush: 'sync' }))

    // the initial watcher run already traversed the tree once
    deepReads = 0

    store.n = 1

    // a single shared deep watcher performed one traversal for all 3 callbacks.
    // Assert the counter BEFORE any deep-equality matcher: comparing the
    // reactive state with `toHaveBeenCalledWith` would itself walk the tree.
    expect(deepReads).toBe(1)
    for (const spy of spies) {
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          storeId: 'sharing-count',
          type: MutationType.direct,
        }),
        expect.any(Object)
      )
      // the state handed to every callback is the store state itself
      expect(spy.mock.calls[0][1]).toBe(store.$state)
    }

    store.n = 2
    expect(deepReads).toBe(2)
    spies.forEach((spy) => expect(spy).toHaveBeenCalledTimes(2))
  })

  it('reuses one watcher per flush timing', async () => {
    const store = useCountingStore()
    const syncSpies = [vi.fn(), vi.fn()]
    const preSpies = [vi.fn(), vi.fn()]
    const postSpies = [vi.fn(), vi.fn()]
    syncSpies.forEach((spy) => store.$subscribe(spy, { flush: 'sync' }))
    preSpies.forEach((spy) => store.$subscribe(spy, { flush: 'pre' }))
    postSpies.forEach((spy) => store.$subscribe(spy, { flush: 'post' }))

    deepReads = 0
    store.n = 1

    // only the sync group runs synchronously
    expect(deepReads).toBe(1)
    expect(syncSpies.every((spy) => spy.mock.calls.length === 1)).toBe(true)
    expect(preSpies.every((spy) => spy.mock.calls.length === 0)).toBe(true)
    expect(postSpies.every((spy) => spy.mock.calls.length === 0)).toBe(true)

    await nextTick()

    // the pre and post groups each perform their own shared traversal
    expect(deepReads).toBe(3)
    for (const spy of [...syncSpies, ...preSpies, ...postSpies]) {
      expect(spy).toHaveBeenCalledTimes(1)
    }
  })

  it('fans direct events out in subscription order within a group', () => {
    const store = useCountingStore()
    const order: number[] = []
    store.$subscribe(() => order.push(1), { flush: 'sync' })
    store.$subscribe(() => order.push(2), { flush: 'sync' })
    store.$subscribe(() => order.push(3), { flush: 'sync' })

    store.n = 1

    expect(order).toEqual([1, 2, 3])
  })

  it('dispatches patch events in global subscription order across flush groups', () => {
    const store = useCountingStore()
    const order: string[] = []
    const patch = { n: 7 }
    const cbSync1 = vi.fn()
    const cbPre = vi.fn()
    const cbSync2 = vi.fn()

    store.$subscribe(
      (mutation) => {
        order.push(`sync1:${mutation.type}`)
        cbSync1(mutation, store.$state)
      },
      { flush: 'sync' }
    )
    store.$subscribe(
      (mutation) => {
        order.push(`pre:${mutation.type}`)
        cbPre(mutation, store.$state)
      },
      { flush: 'pre' }
    )
    store.$subscribe(
      (mutation) => {
        order.push(`sync2:${mutation.type}`)
        cbSync2(mutation, store.$state)
      },
      { flush: 'sync' }
    )

    store.$patch(patch)

    // patches go through the store-wide subscription set, preserving the
    // registration order regardless of each callback's flush option
    expect(order).toEqual([
      'sync1:patch object',
      'pre:patch object',
      'sync2:patch object',
    ])
    for (const cb of [cbSync1, cbPre, cbSync2]) {
      expect(cb).toHaveBeenCalledTimes(1)
      expect(cb.mock.calls[0][0]).toMatchObject({
        storeId: 'sharing-count',
        type: MutationType.patchObject,
        payload: patch,
      })
    }
  })

  it('releases the shared watcher when the last subscriber unsubscribes', () => {
    const store = useCountingStore()
    const spy1 = vi.fn()
    const spy2 = vi.fn()
    const off1 = store.$subscribe(spy1, { flush: 'sync' })
    const off2 = store.$subscribe(spy2, { flush: 'sync' })

    deepReads = 0
    store.n = 1
    expect(deepReads).toBe(1)
    expect(spy1).toHaveBeenCalledTimes(1)
    expect(spy2).toHaveBeenCalledTimes(1)

    // removing one subscriber keeps the shared watcher alive for the other
    off1()
    store.n = 2
    expect(deepReads).toBe(2)
    expect(spy1).toHaveBeenCalledTimes(1)
    expect(spy2).toHaveBeenCalledTimes(2)

    // removing the last subscriber stops the shared watcher entirely
    off2()
    store.n = 3
    expect(deepReads).toBe(2)
    expect(spy2).toHaveBeenCalledTimes(2)

    // repeated unsubscribe is a no-op
    expect(() => off2()).not.toThrow()
    store.n = 4
    expect(deepReads).toBe(2)
  })

  it('unmounting a component removes only its subscriptions from the shared group', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)

    const spyA = vi.fn()
    const spyB = vi.fn()
    const wrapper = mount(
      {
        setup() {
          const store = useCountingStore()
          store.$subscribe(spyA, { flush: 'sync' })
          store.$subscribe(spyB, { flush: 'sync' })
        },
        template: `<p/>`,
      },
      { global: { plugins: [pinia] } }
    )

    const store = useCountingStore()
    const spyExternal = vi.fn()
    const offExternal = store.$subscribe(spyExternal, { flush: 'sync' })

    deepReads = 0
    store.n = 1

    // the two component subscriptions and the external one share a watcher
    expect(deepReads).toBe(1)
    expect(spyA).toHaveBeenCalledTimes(1)
    expect(spyB).toHaveBeenCalledTimes(1)
    expect(spyExternal).toHaveBeenCalledTimes(1)

    wrapper.unmount()
    await nextTick()

    store.n = 2
    expect(spyA).toHaveBeenCalledTimes(1)
    expect(spyB).toHaveBeenCalledTimes(1)
    expect(spyExternal).toHaveBeenCalledTimes(2)
    // the shared watcher stays alive because the external subscriber remains
    expect(deepReads).toBe(2)

    offExternal()
    store.n = 3
    expect(deepReads).toBe(2)
  })

  it('keeps multiple shared subscriptions working after an HMR store replacement', () => {
    const store = useCountingStore()
    const spy1 = vi.fn()
    const spy2 = vi.fn()
    store.$subscribe(spy1, { flush: 'sync' })
    store.$subscribe(spy2, { flush: 'sync' })

    // simulate an HMR update with a new options definition for the same id
    defineStore('sharing-count', {
      state: () => ({
        n: 0,
        added: 'hmr',
      }),
    })(null, store as any)

    store.n = 1
    expect(spy1).toHaveBeenCalledTimes(1)
    expect(spy2).toHaveBeenCalledTimes(1)
    expect(spy1.mock.calls[0][0]).toMatchObject({
      storeId: 'sharing-count',
      type: MutationType.direct,
    })

    store.$patch({ n: 2 })
    expect(spy1).toHaveBeenCalledTimes(2)
    expect(spy2).toHaveBeenCalledTimes(2)
    expect(spy1.mock.calls[1][0]).toMatchObject({
      storeId: 'sharing-count',
      type: MutationType.patchObject,
      payload: { n: 2 },
    })
  })

  it('handles immediate subscriptions per subscriber', () => {
    const store = useCountingStore()
    const laterSpy = vi.fn()
    store.$subscribe(laterSpy, { flush: 'sync' })

    const immediateSpy = vi.fn()
    store.$subscribe(immediateSpy, { flush: 'sync', immediate: true })

    // the immediate callback runs once at subscription time...
    expect(immediateSpy).toHaveBeenCalledTimes(1)
    expect(immediateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: 'sharing-count',
        type: MutationType.direct,
      }),
      store.$state
    )
    // ...and joining with `immediate` does not replay the event to the
    // existing members of the shared group
    expect(laterSpy).toHaveBeenCalledTimes(0)

    store.n = 1
    expect(immediateSpy).toHaveBeenCalledTimes(2)
    expect(laterSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps non-deep subscriptions in a separate watcher group', () => {
    const store = useCountingStore()
    const deepSpy = vi.fn()
    const shallowSpy = vi.fn()
    store.$subscribe(deepSpy, { flush: 'sync' })
    store.$subscribe(shallowSpy, { flush: 'sync', deep: false })

    deepReads = 0
    store.n = 1

    // only the deep group traverses the tree; the shallow watcher does not
    // track nested state keys
    expect(deepReads).toBe(1)
    expect(deepSpy).toHaveBeenCalledTimes(1)
    expect(shallowSpy).toHaveBeenCalledTimes(0)

    // patch events still reach every subscription regardless of `deep`
    store.$patch({ n: 2 })
    expect(deepSpy).toHaveBeenCalledTimes(2)
    expect(shallowSpy).toHaveBeenCalledTimes(1)
    expect(shallowSpy.mock.calls[0][0]).toMatchObject({
      type: MutationType.patchObject,
      payload: { n: 2 },
    })
  })
})
