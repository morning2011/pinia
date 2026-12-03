import { beforeEach, describe, it, expect, vi } from 'vitest'
import { createPinia, defineStore, MutationType, setActivePinia } from '../src'
import { mount } from '@vue/test-utils'
import { nextTick, ref } from 'vue'
import { mockWarn } from './vitest-mock-warn'

describe('Subscriptions', () => {
  mockWarn()

  const useOptionsStore = defineStore('main', {
    state: () => ({
      user: 'Eduardo',
    }),
  })

  const useSetupStore = defineStore('main', () => {
    return {
      user: ref('Eduardo'),
    }
  })

  const useNestedOptionsStore = defineStore('nested-options', {
    state: () => ({ a: 0, b: 0, c: 0 }),
  })

  const useNestedSetupStore = defineStore('nested-setup', () => {
    return {
      a: ref(0),
      b: ref(0),
      c: ref(0),
    }
  })

  beforeEach(() => {
    setActivePinia(createPinia())
  })

  describe.each([
    { useStore: useOptionsStore, name: 'Options Stores' },
    { useStore: useSetupStore, name: 'Setup Stores' },
  ])('with: $name', ({ useStore }) => {
    it('fires callback changed through $state', () => {
      const store = useStore()
      const spy = vi.fn()
      store.$subscribe(spy, { flush: 'sync' })
      store.$state.user = 'Cleiton'
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          storeId: 'main',
          type: MutationType.direct,
        }),
        store.$state
      )
    })

    it('fires callback when changed through store', async () => {
      const store = useStore()
      const spy = vi.fn()
      store.$subscribe(spy)
      expect(spy).toHaveBeenCalledTimes(0)
      store.user = 'Cleiton'
      await nextTick()
      expect(spy).toHaveBeenCalledTimes(1)
    })

    it('subscribe to changes done via patch', () => {
      const store = useStore()
      const spy = vi.fn()
      store.$subscribe(spy, { flush: 'sync' })

      const patch = { user: 'Cleiton' }
      store.$patch(patch)

      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: patch,
          storeId: 'main',
          type: MutationType.patchObject,
        }),
        store.$state
      )
    })

    it('groups nested $patch calls inside a patch callback into one notification', () => {
      const store = useStore()
      const spy = vi.fn()
      store.$subscribe(spy, { flush: 'sync' })

      store.$patch((state) => {
        state.user = 'outer-before'
        store.$patch({ user: 'nested-object' })
        store.$patch((innerState) => {
          innerState.user = 'nested-function'
        })
        state.user = 'outer-after'
      })

      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          storeId: 'main',
          type: MutationType.patchFunction,
        }),
        store.$state
      )
      // every synchronous write, including the ones done by nested patches,
      // is preserved in the outer mutation's event list
      expect(spy.mock.calls[0][0].events).toHaveLength(4)
      expect(store.user).toBe('outer-after')
    })

    it('notifies a direct mutation made in the same tick after a nested patch', () => {
      const store = useStore()
      const syncSpy = vi.fn()
      store.$subscribe(syncSpy, { flush: 'sync' })

      store.$patch((state) => {
        state.user = 'patched'
        store.$patch({ user: 'nested' })
      })
      // rule from #992: a direct mutation right after a patch is still notified
      // by synchronous subscribers in the same tick
      store.user = 'direct-after'

      expect(syncSpy).toHaveBeenCalledTimes(2)
      expect(syncSpy.mock.calls[0][0]).toMatchObject({
        type: MutationType.patchFunction,
      })
      expect(syncSpy.mock.calls[1][0]).toMatchObject({
        type: MutationType.direct,
      })
      expect(store.user).toBe('direct-after')
    })

    it('keeps the default flush timing for nested patches', async () => {
      const store = useStore()
      const spy = vi.fn()
      store.$subscribe(spy)

      store.$patch((state) => {
        state.user = 'outer'
        store.$patch({ user: 'nested' })
      })

      // patches are dispatched synchronously to every subscription regardless
      // of its flush option
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0][0]).toMatchObject({
        type: MutationType.patchFunction,
      })

      await nextTick()
      // the watcher events queued while the patch paused the listeners must not
      // be delivered again as direct mutations
      expect(spy).toHaveBeenCalledTimes(1)
    })

    const flushOptions = ['post', 'pre', 'sync'] as const

    flushOptions.forEach((flush) => {
      it('calls once inside components with flush ' + flush, async () => {
        const pinia = createPinia()
        setActivePinia(pinia)
        const spy1 = vi.fn()

        mount(
          {
            setup() {
              const s1 = useStore()
              s1.$subscribe(spy1, { flush })
            },
            template: `<p/>`,
          },
          { global: { plugins: [pinia] } }
        )

        const s1 = useStore()

        expect(spy1).toHaveBeenCalledTimes(0)

        s1.user = 'Edu'
        await nextTick()
        await nextTick()
        expect(spy1).toHaveBeenCalledTimes(1)

        s1.$patch({ user: 'a' })
        await nextTick()
        await nextTick()
        expect(spy1).toHaveBeenCalledTimes(2)

        s1.$patch((state) => {
          state.user = 'other'
        })
        await nextTick()
        await nextTick()
        expect(spy1).toHaveBeenCalledTimes(3)
      })
    })

    it('works with multiple different flush', async () => {
      const spyPre = vi.fn()
      const spyPost = vi.fn()
      const spySync = vi.fn()

      const s1 = useStore()
      s1.$subscribe(spyPre, { flush: 'pre' })
      s1.$subscribe(spyPost, { flush: 'post' })
      s1.$subscribe(spySync, { flush: 'sync' })

      expect(spyPre).toHaveBeenCalledTimes(0)
      expect(spyPost).toHaveBeenCalledTimes(0)
      expect(spySync).toHaveBeenCalledTimes(0)

      s1.user = 'Edu'
      expect(spyPre).toHaveBeenCalledTimes(0)
      expect(spyPost).toHaveBeenCalledTimes(0)
      expect(spySync).toHaveBeenCalledTimes(1)
      await nextTick()
      expect(spyPre).toHaveBeenCalledTimes(1)
      expect(spyPost).toHaveBeenCalledTimes(1)
      expect(spySync).toHaveBeenCalledTimes(1)

      s1.$patch({ user: 'a' })
      // patch still triggers all subscriptions immediately
      expect(spyPre).toHaveBeenCalledTimes(2)
      expect(spyPost).toHaveBeenCalledTimes(2)
      expect(spySync).toHaveBeenCalledTimes(2)
      await nextTick()
      expect(spyPre).toHaveBeenCalledTimes(2)
      expect(spyPost).toHaveBeenCalledTimes(2)
      expect(spySync).toHaveBeenCalledTimes(2)

      s1.$patch((state) => {
        state.user = 'other'
      })
      expect(spyPre).toHaveBeenCalledTimes(3)
      expect(spyPost).toHaveBeenCalledTimes(3)
      expect(spySync).toHaveBeenCalledTimes(3)
      await nextTick()
      expect(spyPre).toHaveBeenCalledTimes(3)
      expect(spyPost).toHaveBeenCalledTimes(3)
      expect(spySync).toHaveBeenCalledTimes(3)
    })

    it('works with multiple different flush and multiple state changes', async () => {
      const spyPre = vi.fn()
      const spyPost = vi.fn()
      const spySync = vi.fn()

      const s1 = useStore()
      s1.$subscribe(spyPre, { flush: 'pre' })
      s1.$subscribe(spyPost, { flush: 'post' })
      s1.$subscribe(spySync, { flush: 'sync' })

      s1.user = 'Edu'
      expect(spyPre).toHaveBeenCalledTimes(0)
      expect(spyPost).toHaveBeenCalledTimes(0)
      expect(spySync).toHaveBeenCalledTimes(1)
      s1.$patch({ user: 'a' })
      expect(spyPre).toHaveBeenCalledTimes(1)
      expect(spyPost).toHaveBeenCalledTimes(1)
      expect(spySync).toHaveBeenCalledTimes(2)
      await nextTick()
      expect(spyPre).toHaveBeenCalledTimes(1)
      expect(spyPost).toHaveBeenCalledTimes(1)
      expect(spySync).toHaveBeenCalledTimes(2)
    })

    it('unsubscribes callback when unsubscribe is called', () => {
      const spy = vi.fn()
      const store = useStore()
      const unsubscribe = store.$subscribe(spy, { flush: 'sync' })
      unsubscribe()
      store.$state.user = 'Cleiton'
      expect(spy).not.toHaveBeenCalled()
    })

    it('listeners are not affected when unsubscribe is called multiple times', () => {
      const func1 = vi.fn()
      const func2 = vi.fn()
      const store = useStore()
      const unsubscribe1 = store.$subscribe(func1, { flush: 'sync' })
      store.$subscribe(func2, { flush: 'sync' })
      unsubscribe1()
      unsubscribe1()
      store.$state.user = 'Cleiton'
      expect(func1).not.toHaveBeenCalled()
      expect(func2).toHaveBeenCalledTimes(1)
    })

    describe('multiple', () => {
      it('triggers subscribe only once', async () => {
        const s1 = useStore()
        const s2 = useStore()

        const spy1 = vi.fn()
        const spy2 = vi.fn()

        s1.$subscribe(spy1, { flush: 'sync' })
        s2.$subscribe(spy2, { flush: 'sync' })

        expect(spy1).toHaveBeenCalledTimes(0)
        expect(spy2).toHaveBeenCalledTimes(0)

        s1.user = 'Edu'

        expect(spy1).toHaveBeenCalledTimes(1)
        expect(spy2).toHaveBeenCalledTimes(1)
      })

      it('triggers pre subscriptions only once on $patch', async () => {
        const s1 = useStore()
        const spy1 = vi.fn()

        s1.$subscribe(spy1, { flush: 'pre' })

        // First mutation: works as expected
        s1.$patch({ user: 'Edu' })
        // anything else than awaiting a non promise or Promise.resolve() works
        await false
        // await Promise.resolve(false)
        // adding an extra await works
        // await false
        // adding any other delay also works
        // await delay(20)
        // await nextTick()
        expect(spy1).toHaveBeenCalledTimes(1)
        expect(spy1).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: MutationType.direct }),
          s1.$state
        )

        s1.$patch({ user: 'Myk' })
        await nextTick()

        expect(spy1).toHaveBeenCalledTimes(2)
        expect(spy1).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: MutationType.direct }),
          s1.$state
        )
      })

      it('removes on unmount', async () => {
        const pinia = createPinia()
        setActivePinia(pinia)
        const spy1 = vi.fn()
        const spy2 = vi.fn()

        const wrapper = mount(
          {
            setup() {
              const s1 = useStore()
              s1.$subscribe(spy1, { flush: 'sync' })
            },
            template: `<p/>`,
          },
          { global: { plugins: [pinia] } }
        )

        const s1 = useStore()
        const s2 = useStore()

        s2.$subscribe(spy2, { flush: 'sync' })

        expect(spy1).toHaveBeenCalledTimes(0)
        expect(spy2).toHaveBeenCalledTimes(0)

        s1.user = 'Edu'
        expect(spy1).toHaveBeenCalledTimes(1)
        expect(spy2).toHaveBeenCalledTimes(1)

        s1.$patch({ user: 'a' })
        expect(spy1).toHaveBeenCalledTimes(2)
        expect(spy2).toHaveBeenCalledTimes(2)

        s1.$patch((state) => {
          state.user = 'other'
        })
        expect(spy1).toHaveBeenCalledTimes(3)
        expect(spy2).toHaveBeenCalledTimes(3)

        wrapper.unmount()
        await nextTick()

        s1.$patch({ user: 'b' })
        expect(spy1).toHaveBeenCalledTimes(3)
        expect(spy2).toHaveBeenCalledTimes(4)
        s1.$patch((state) => {
          state.user = 'c'
        })
        expect(spy1).toHaveBeenCalledTimes(3)
        expect(spy2).toHaveBeenCalledTimes(5)
        s1.user = 'd'
        expect(spy1).toHaveBeenCalledTimes(3)
        expect(spy2).toHaveBeenCalledTimes(6)
      })
    })

    it('subscribe is post by default', async () => {
      const spy = vi.fn()
      const store = useStore()
      store.$subscribe(spy)
      store.$state.user = 'Cleiton'
      expect(spy).toHaveBeenCalledTimes(0)
      await nextTick()
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          storeId: 'main',
          type: MutationType.direct,
        }),
        store.$state
      )
    })

    it('subscribe once with patch', () => {
      const spy1 = vi.fn()
      const spy2 = vi.fn()
      const store = useStore()
      function once() {
        const unsubscribe = store.$subscribe(
          () => {
            spy1()
            unsubscribe()
          },
          { flush: 'sync' }
        )
      }
      once()
      store.$subscribe(spy2, { flush: 'sync' })
      expect(spy1).toHaveBeenCalledTimes(0)
      expect(spy2).toHaveBeenCalledTimes(0)
      store.$patch((state) => {
        state.user = 'a'
      })
      expect(spy1).toHaveBeenCalledTimes(1)
      expect(spy2).toHaveBeenCalledTimes(1)
      store.$patch((state) => {
        state.user = 'b'
      })
      expect(spy1).toHaveBeenCalledTimes(1)
      expect(spy2).toHaveBeenCalledTimes(2)
    })

    // https://github.com/vuejs/pinia/issues/992
    it('triggers sync subscription when state is synchronously mutated after patch', async () => {
      const store = useStore()
      const syncSpy = vi.fn()
      const preSpy = vi.fn()
      const postSpy = vi.fn()
      store.$subscribe(syncSpy, { flush: 'sync' })
      store.$subscribe(preSpy, { flush: 'pre' })
      store.$subscribe(postSpy, { flush: 'post' })

      store.$patch({ user: 'Edu' })
      store.user = 'a'
      expect(syncSpy).toHaveBeenCalledTimes(2)

      // FIXME: ideally, these should be 2 but we cannot use
      // a sync flush within the store's $subscribe method
      // https://github.com/vuejs/pinia/issues/610
      await nextTick()
      expect(preSpy).toHaveBeenCalledTimes(1)
      expect(postSpy).toHaveBeenCalledTimes(1)
    })

    it('ignores a callback subscribed twice and warns', () => {
      const spy = vi.fn()
      const store = useStore()
      const unsub1 = store.$subscribe(spy, { flush: 'sync' })
      const unsub2 = store.$subscribe(spy, { flush: 'sync' })

      expect('passed to "$subscribe()"').toHaveBeenWarnedTimes(1)

      store.$state.user = 'once'
      expect(spy).toHaveBeenCalledTimes(1)

      store.$patch({ user: 'twice' })
      expect(spy).toHaveBeenCalledTimes(2)

      // the second call returned a noop, so it does not unsubscribe anything
      unsub2()
      store.$state.user = 'after-unsub2'
      expect(spy).toHaveBeenCalledTimes(3)

      // unsubscribing the original removes the single subscription
      unsub1()
      store.$state.user = 'after-unsub1'
      expect(spy).toHaveBeenCalledTimes(3)
    })
  })

  describe('nested $patch coalescing', () => {
    describe.each([
      { useStore: useNestedOptionsStore, name: 'Options Stores' },
      { useStore: useNestedSetupStore, name: 'Setup Stores' },
    ])('with: $name', ({ useStore }) => {
      it('keeps the outer object semantics when a nested patch runs from a getter', () => {
        const store = useStore()
        const spy = vi.fn()
        store.$subscribe(spy, { flush: 'sync' })

        store.$patch({
          a: 1,
          get b() {
            // a nested patch triggered while applying the outer object patch
            store.$patch((state) => {
              state.c = 3
            })
            return 2
          },
        })

        expect(spy).toHaveBeenCalledTimes(1)
        expect(spy).toHaveBeenCalledWith(
          expect.objectContaining({
            type: MutationType.patchObject,
            payload: expect.objectContaining({ a: 1, b: 2 }),
          }),
          store.$state
        )
        // outer write + nested write + getter key write, all in one event list
        expect(spy.mock.calls[0][0].events).toHaveLength(3)
        expect(store.$state).toMatchObject({ a: 1, b: 2, c: 3 })
      })

      it('coalesces deeply nested patches', () => {
        const store = useStore()
        const spy = vi.fn()
        store.$subscribe(spy, { flush: 'sync' })

        store.$patch((state) => {
          state.a = 1
          store.$patch({ b: 2 })
          store.$patch((innerState) => {
            innerState.c = 3
            // triple nesting: a patch started from inside another nested
            // patch's callback is still folded into the outermost patch
            store.$patch({ a: 10 })
          })
        })

        expect(spy).toHaveBeenCalledTimes(1)
        expect(spy.mock.calls[0][0].type).toBe(MutationType.patchFunction)
        expect(spy.mock.calls[0][0].events).toHaveLength(4)
        expect(store.$state).toMatchObject({ a: 10, b: 2, c: 3 })
      })

      it('releases the nesting guard after a caught nested error and keeps coalescing', () => {
        const store = useStore()
        const spy = vi.fn()
        store.$subscribe(spy, { flush: 'sync' })
        const error = new Error('nested failure')

        let caught: unknown
        try {
          store.$patch((state) => {
            state.a = 1
            try {
              store.$patch(
                (_state: { a: number; b: number; c: number }): void => {
                  throw error
                }
              )
            } catch (innerError) {
              caught = innerError
            }
            state.b = 2
          })
        } catch (outerError) {
          caught = outerError
        }

        expect(caught).toBe(error)
        expect(spy).toHaveBeenCalledTimes(1)
        expect(spy.mock.calls[0][0]).toMatchObject({
          type: MutationType.patchFunction,
        })
        expect(store.$state).toMatchObject({ a: 1, b: 2 })

        // the guard was released: an unrelated later patch notifies on its own
        store.$patch({ c: 3 })
        expect(spy).toHaveBeenCalledTimes(2)
        expect(spy.mock.calls[1][0]).toMatchObject({
          type: MutationType.patchObject,
        })
      })

      it('releases the nesting guard when a nested error escapes the outer patch', () => {
        const store = useStore()
        const spy = vi.fn()
        store.$subscribe(spy, { flush: 'sync' })
        const error = new Error('escaping nested failure')

        let caught: unknown
        try {
          store.$patch((state) => {
            state.a = 1
            store.$patch(
              (_state: { a: number; b: number; c: number }): void => {
                throw error
              }
            )
          })
        } catch (thrown) {
          caught = thrown
        }

        expect(caught).toBe(error)
        // a failing outer patch keeps the existing behavior of not notifying
        expect(spy).not.toHaveBeenCalled()
        // changes applied before the failure remain
        expect(store.a).toBe(1)

        // the nesting guard is released so later patches work normally
        store.$patch({ b: 2 })
        expect(spy).toHaveBeenCalledTimes(1)
        expect(spy.mock.calls[0][0]).toMatchObject({
          type: MutationType.patchObject,
        })
      })

      it('does not coalesce a patch started from a subscription callback', () => {
        const store = useStore()
        const spy = vi.fn()
        let reacted = false
        store.$subscribe(
          (mutation) => {
            spy(mutation)
            if (!reacted && mutation.type === MutationType.patchObject) {
              reacted = true
              store.$patch({ c: 3 })
            }
          },
          { flush: 'sync' }
        )

        store.$patch({ a: 1 })

        // the subscription-triggered patch is an independent outer patch
        expect(spy).toHaveBeenCalledTimes(2)
        expect(spy.mock.calls[0][0]).toMatchObject({
          type: MutationType.patchObject,
          payload: { a: 1 },
        })
        expect(spy.mock.calls[1][0]).toMatchObject({
          type: MutationType.patchObject,
          payload: { c: 3 },
        })
        expect(store.$state).toMatchObject({ a: 1, c: 3 })
      })
    })
  })
})
