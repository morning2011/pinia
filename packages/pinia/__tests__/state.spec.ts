import { beforeEach, describe, it, expect, vi, Mock } from 'vitest'
import { createPinia, defineStore, setActivePinia, skipHydrate } from '../src'
import {
  computed,
  nextTick,
  reactive,
  ref,
  shallowRef,
  toRaw,
  watch,
  customRef,
} from 'vue'

describe('State', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  const useStore = defineStore('main', {
    state: () => ({
      name: 'Eduardo',
      counter: 0,
      nested: { n: 0 },
    }),
  })

  it('can directly access state at the store level', () => {
    const store = useStore()
    expect(store.name).toBe('Eduardo')
    store.name = 'Ed'
    expect(store.name).toBe('Ed')
  })

  it('state is reactive', () => {
    const store = useStore()
    const upperCased = computed(() => store.name.toUpperCase())
    expect(upperCased.value).toBe('EDUARDO')
    store.name = 'Ed'
    expect(upperCased.value).toBe('ED')
  })

  it('can be set with patch', () => {
    const pinia = createPinia()
    const store = useStore(pinia)

    store.$patch({ name: 'a' })

    expect(store.name).toBe('a')
    expect(store.$state.name).toBe('a')
    expect(pinia.state.value.main.name).toBe('a')
  })

  it('can be set on store', () => {
    const pinia = createPinia()
    const store = useStore(pinia)

    store.name = 'a'

    expect(store.name).toBe('a')
    expect(store.$state.name).toBe('a')
    expect(pinia.state.value.main.name).toBe('a')
  })

  it('can be set on store.$state', () => {
    const pinia = createPinia()
    const store = useStore(pinia)

    store.$state.name = 'a'

    expect(store.name).toBe('a')
    expect(store.$state.name).toBe('a')
    expect(pinia.state.value.main.name).toBe('a')
  })

  it('can be nested set with patch', () => {
    const pinia = createPinia()
    const store = useStore(pinia)

    store.$patch({ nested: { n: 3 } })

    expect(store.nested.n).toBe(3)
    expect(store.$state.nested.n).toBe(3)
    expect(pinia.state.value.main.nested.n).toBe(3)
  })

  it('can be nested set on store', () => {
    const pinia = createPinia()
    const store = useStore(pinia)

    store.nested.n = 3

    expect(store.nested.n).toBe(3)
    expect(store.$state.nested.n).toBe(3)
    expect(pinia.state.value.main.nested.n).toBe(3)
  })

  it('can be nested set on store.$state', () => {
    const pinia = createPinia()
    const store = useStore(pinia)

    store.$state.nested.n = 3

    expect(store.nested.n).toBe(3)
    expect(store.$state.nested.n).toBe(3)
    expect(pinia.state.value.main.nested.n).toBe(3)
  })

  it('state can be watched', async () => {
    const store = useStore()
    const spy = vi.fn()
    watch(() => store.name, spy)
    expect(spy).not.toHaveBeenCalled()
    store.name = 'Ed'
    await nextTick()
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('state can be watched when a ref is given', async () => {
    const store = useStore()
    const spy = vi.fn()
    watch(() => store.name, spy)
    expect(spy).not.toHaveBeenCalled()
    const nameRef = ref('Ed')
    // @ts-expect-error
    store.$state.name = nameRef
    await nextTick()
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('can be given a ref', () => {
    const pinia = createPinia()
    const store = useStore(pinia)

    // If the ref is directly set to the store, it won't work,
    // it must be set into the `store.$state` so it connects to pinia
    // store.name = ref('Ed')

    // @ts-expect-error
    store.$state.name = ref('Ed')

    expect(store.name).toBe('Ed')
    expect(store.$state.name).toBe('Ed')
    expect(pinia.state.value.main.name).toBe('Ed')

    store.name = 'Other'
    expect(store.name).toBe('Other')
    expect(store.$state.name).toBe('Other')
    expect(pinia.state.value.main.name).toBe('Other')
  })

  it('unwraps refs', () => {
    const name = ref('Eduardo')
    const counter = ref(0)
    const double = computed({
      get: () => counter.value * 2,
      set(val) {
        counter.value = val / 2
      },
    })

    const pinia = createPinia()
    setActivePinia(pinia)
    const useStore = defineStore('main', {
      state: () => ({
        name,
        counter,
        double,
      }),
    })

    const store = useStore()

    expect(store.name).toBe('Eduardo')
    expect(store.$state.name).toBe('Eduardo')
    expect(pinia.state.value.main).toEqual({
      name: 'Eduardo',
      double: 0,
      counter: 0,
    })

    name.value = 'Ed'
    expect(store.name).toBe('Ed')
    expect(store.$state.name).toBe('Ed')
    expect(pinia.state.value.main.name).toBe('Ed')

    store.name = 'Edu'
    expect(store.name).toBe('Edu')

    store.$patch({ counter: 2 })
    expect(store.counter).toBe(2)
    expect(counter.value).toBe(2)
  })

  it('can reset the state', () => {
    const store = useStore()
    store.name = 'Ed'
    store.nested.n++
    store.$reset()
    expect(store.$state).toEqual({
      counter: 0,
      name: 'Eduardo',
      nested: {
        n: 0,
      },
    })
  })

  it('can reset the state of an empty store', () => {
    const store = defineStore('a', {})(createPinia())
    expect(store.$state).toEqual({})
    store.$reset()
    expect(store.$state).toEqual({})
  })

  it('can hydrate refs', () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    pinia.state.value.main = {
      stuff: 1,
      a: 2,
      // nested: { a: 2 },
      state: {
        count: 5,
        a: 2,
        // nested: { a: 2 },
      },
    }

    const stuff = ref(2)
    const useStore = defineStore('main', () => {
      const a = ref(0)
      // const nested = ref({ a })
      const state = reactive({
        a,
        // nested,
        count: 0,
      })
      return {
        stuff,
        a,
        // nested,
        state,
        double: computed(() => stuff.value * 2),
      }
    })

    const store = useStore()

    expect(stuff.value).toBe(1)
    expect(store.$state).toEqual({
      stuff: 1,
      a: 2,
      // nested: { a: 2 },
      state: {
        // nested: { a: 2 },
        count: 5,
        a: 2,
      },
    })
    expect(store.stuff).toBe(1)
    expect(store.double).toBe(2)
    expect(store.a).toBe(2)
    expect(store.state).toEqual({
      // nested: { a: 2 },
      a: 2,
      count: 5,
    })

    store.a = 0
    expect(store.a).toBe(0)
    expect(store.state).toEqual({
      // nested: { a: 0 },
      a: 0,
      count: 5,
    })

    store.stuff = 5
    expect(store.stuff).toBe(5)
    expect(stuff.value).toBe(5)
    expect(store.$state.stuff).toBe(5)
    expect(store.double).toBe(10)

    stuff.value = 15
    expect(store.stuff).toBe(15)
    expect(stuff.value).toBe(15)
    expect(store.$state.stuff).toBe(15)
    expect(store.double).toBe(30)
  })

  it('hydrates Set in option stores', async () => {
    const useStore = defineStore('main', {
      state: () => ({ set: new Set() }),
    })

    const pinia = createPinia()
    pinia.state.value.main = {
      set: new Set([1, 2]),
    }
    setActivePinia(pinia)

    const store = useStore()
    expect(store.set).toBeInstanceOf(Set)
    expect([...store.set.values()]).toEqual([1, 2])
  })

  it('hydrates Set in setup stores', async () => {
    const useStore = defineStore('main', () => {
      const setRef = ref(new Set())
      const setReactive = reactive(new Set())
      return { setRef, setReactive }
    })

    const pinia = createPinia()
    pinia.state.value.main = {
      setRef: new Set([1, 2]),
      setReactive: new Set([3, 4]),
    }
    setActivePinia(pinia)

    const store = useStore()
    expect(store.setRef).toBeInstanceOf(Set)
    expect(store.setReactive).toBeInstanceOf(Set)
    expect([...store.setRef.values()]).toEqual([1, 2])
    expect([...store.setReactive.values()]).toEqual([3, 4])
  })

  it('replaces (does not union) a non-empty reactive Set/Map on hydration', async () => {
    const useStore = defineStore('main', () => {
      const setReactive = reactive(new Set(['default']))
      const mapReactive = reactive(new Map([['x', 1]]))
      return { setReactive, mapReactive }
    })

    const pinia = createPinia()
    pinia.state.value.main = {
      setReactive: new Set(['a']),
      mapReactive: new Map([['y', 2]]),
    }
    setActivePinia(pinia)

    const store = useStore()
    // The server state is authoritative, so the default entries are gone.
    expect([...store.setReactive.values()]).toEqual(['a'])
    expect([...store.mapReactive.entries()]).toEqual([['y', 2]])
  })

  it('truncates a reactive Array on hydration', async () => {
    const useStore = defineStore('main', () => {
      const listReactive = reactive(['a', 'b', 'c'])
      const listRef = ref(['a', 'b', 'c'])
      return { listReactive, listRef }
    })

    const pinia = createPinia()
    pinia.state.value.main = {
      listReactive: ['x'],
      listRef: ['x'],
    }
    setActivePinia(pinia)

    const store = useStore()
    // The server state is authoritative, so the default entries are gone.
    expect([...store.listReactive]).toEqual(['x'])
    expect([...store.listRef]).toEqual(['x'])
  })

  it('replaces (does not union) a Set/Map nested in a reactive object on hydration', async () => {
    const useStore = defineStore('main', () => {
      const nested = reactive({
        set: new Set(['default']),
        map: new Map([['x', 1]]),
      })
      return { nested }
    })

    const pinia = createPinia()
    pinia.state.value.main = {
      nested: {
        set: new Set(['a']),
        map: new Map([['y', 2]]),
      },
    }
    setActivePinia(pinia)

    const store = useStore()
    expect([...store.nested.set.values()]).toEqual(['a'])
    expect([...store.nested.map.entries()]).toEqual([['y', 2]])
  })

  it('hydrates Map in option stores', async () => {
    const useStore = defineStore('main', {
      state: () => ({ map: new Map() }),
    })

    const map = new Map()

    map.set('ssr', 'test')
    map.set('other', 'test2')

    const pinia = createPinia()
    pinia.state.value.main = { map }
    setActivePinia(pinia)

    const store = useStore()
    expect(store.map).toBeInstanceOf(Map)
    expect([...store.map.entries()]).toEqual([
      ['ssr', 'test'],
      ['other', 'test2'],
    ])
  })

  it('hydrates Map in setup stores', async () => {
    const useStore = defineStore('main', () => {
      const mapRef = ref(new Map())
      const mapReactive = reactive(new Map())
      return { mapRef, mapReactive }
    })

    const mapRef = new Map()
    const mapReactive = new Map()

    mapRef.set('ref:ssr', 'test')
    mapRef.set('ref:other', 'test2')
    mapReactive.set('reactive:ssr', 'test')
    mapReactive.set('reactive:other', 'test2')

    const pinia = createPinia()
    pinia.state.value.main = { mapRef, mapReactive }
    setActivePinia(pinia)

    const store = useStore()
    expect(store.mapRef).toBeInstanceOf(Map)
    expect(store.mapReactive).toBeInstanceOf(Map)
    expect([...store.mapRef.entries()]).toEqual([
      ['ref:ssr', 'test'],
      ['ref:other', 'test2'],
    ])
    expect([...store.mapReactive.entries()]).toEqual([
      ['reactive:ssr', 'test'],
      ['reactive:other', 'test2'],
    ])
  })

  describe('reactive collection identity', () => {
    const useSetupStore = defineStore('main', () => {
      const arr = reactive<string[]>([])
      const set = reactive(new Set<string>())
      const map = reactive(new Map<string, number>())
      const refArr = ref<string[]>([])
      const refSet = ref(new Set<string>())
      return { arr, set, map, refArr, refSet }
    })

    const useOptionsStore = defineStore('options', {
      state: () => ({
        arr: [] as string[],
        set: new Set<string>(),
        map: new Map<string, number>(),
        refArr: [] as string[],
      }),
    })

    it('keeps the same collection reference on setup store creation', () => {
      const pinia = createPinia()
      const store = useSetupStore(pinia)

      expect(toRaw(store.arr)).toBe(toRaw(pinia.state.value.main.arr))
      expect(toRaw(store.set)).toBe(toRaw(pinia.state.value.main.set))
      expect(toRaw(store.map)).toBe(toRaw(pinia.state.value.main.map))
      expect(toRaw(store.refArr)).toBe(toRaw(pinia.state.value.main.refArr))
    })

    it('keeps the same collection reference on hydration', () => {
      const pinia = createPinia()
      pinia.state.value.main = {
        arr: ['a', 'b'],
        set: new Set(['x']),
        map: new Map([['k', 1]]),
        refArr: ['r1', 'r2'],
        refSet: new Set(['r3']),
      } as any
      setActivePinia(pinia)

      const store = useSetupStore()

      expect(store.arr).toEqual(['a', 'b'])
      expect(store.set).toEqual(new Set(['x']))
      expect(store.map).toEqual(new Map([['k', 1]]))
      expect(store.refArr).toEqual(['r1', 'r2'])
      expect(store.refSet).toEqual(new Set(['r3']))

      expect(toRaw(store.arr)).toBe(toRaw(pinia.state.value.main.arr))
      expect(toRaw(store.set)).toBe(toRaw(pinia.state.value.main.set))
      expect(toRaw(store.map)).toBe(toRaw(pinia.state.value.main.map))
      expect(toRaw(store.refArr)).toBe(toRaw(pinia.state.value.main.refArr))
      expect(toRaw(store.refSet)).toBe(toRaw(pinia.state.value.main.refSet))
    })

    it('keeps the same collection reference on $patch', () => {
      const pinia = createPinia()
      const store = useSetupStore(pinia)

      store.$patch({
        arr: ['a', 'b'],
        set: new Set(['x']),
        map: new Map([['k', 1]]),
      } as any)

      expect(store.arr).toEqual(['a', 'b'])
      expect(store.set).toEqual(new Set(['x']))
      expect(store.map).toEqual(new Map([['k', 1]]))

      expect(toRaw(store.arr)).toBe(toRaw(pinia.state.value.main.arr))
      expect(toRaw(store.set)).toBe(toRaw(pinia.state.value.main.set))
      expect(toRaw(store.map)).toBe(toRaw(pinia.state.value.main.map))
    })

    it('replaces instead of unioning Set/Map contents on $patch', () => {
      const pinia = createPinia()
      const store = useSetupStore(pinia)

      store.set.add('old')
      store.map.set('old', 0)
      store.arr.push('old')

      store.$patch({
        set: new Set(['new']),
        map: new Map([['new', 1]]),
        arr: ['new'],
      } as any)

      expect([...store.set]).toEqual(['new'])
      expect([...store.map.entries()]).toEqual([['new', 1]])
      expect(store.arr).toEqual(['new'])
    })

    it('keeps the same collection reference on $state replacement', () => {
      const pinia = createPinia()
      const store = useSetupStore(pinia)

      store.$state = {
        arr: ['a'],
        set: new Set(['x']),
        map: new Map([['k', 1]]),
        refArr: ['r'],
        refSet: new Set(['rs']),
      } as any

      expect(toRaw(store.arr)).toBe(toRaw(pinia.state.value.main.arr))
      expect(toRaw(store.set)).toBe(toRaw(pinia.state.value.main.set))
      expect(toRaw(store.map)).toBe(toRaw(pinia.state.value.main.map))
      expect(toRaw(store.refArr)).toBe(toRaw(pinia.state.value.main.refArr))
      expect(toRaw(store.refSet)).toBe(toRaw(pinia.state.value.main.refSet))
    })

    it('still allows replacing the whole array held by a ref', () => {
      const pinia = createPinia()
      const store = useSetupStore(pinia)

      store.refArr = ['whole', 'replacement']
      expect(store.refArr).toEqual(['whole', 'replacement'])
      expect(pinia.state.value.main.refArr).toEqual(['whole', 'replacement'])
      expect(toRaw(store.refArr)).toBe(toRaw(pinia.state.value.main.refArr))

      store.refSet = new Set(['whole'])
      expect(store.refSet).toEqual(new Set(['whole']))
      expect(toRaw(store.refSet)).toBe(toRaw(pinia.state.value.main.refSet))
    })

    it('preserves option store behavior on $patch and $state', () => {
      const pinia = createPinia()
      const store = useOptionsStore(pinia)

      store.$patch({
        arr: ['a'],
        set: new Set(['x']),
        map: new Map([['k', 1]]),
      } as any)

      expect(store.arr).toEqual(['a'])
      expect(toRaw(store.arr)).toBe(toRaw(pinia.state.value.options.arr))
      expect(toRaw(store.set)).toBe(toRaw(pinia.state.value.options.set))
      expect(toRaw(store.map)).toBe(toRaw(pinia.state.value.options.map))

      store.$state = {
        arr: ['b'],
        set: new Set(['y']),
        map: new Map([['j', 2]]),
        refArr: ['z'],
      } as any

      expect(store.arr).toEqual(['b'])
      expect(toRaw(store.arr)).toBe(toRaw(pinia.state.value.options.arr))
      expect(toRaw(store.set)).toBe(toRaw(pinia.state.value.options.set))
      expect(toRaw(store.map)).toBe(toRaw(pinia.state.value.options.map))
    })

    it('keeps the same collection references on option store $reset', () => {
      const pinia = createPinia()
      const store = useOptionsStore(pinia)

      const arrRef = toRaw(store.arr)
      const setRef = toRaw(store.set)
      const mapRef = toRaw(store.map)

      store.arr.push('a')
      store.set.add('x')
      store.map.set('k', 1)

      store.$reset()

      expect(store.arr).toEqual([])
      expect(store.set).toEqual(new Set())
      expect(store.map).toEqual(new Map())
      expect(toRaw(store.arr)).toBe(arrRef)
      expect(toRaw(store.set)).toBe(setRef)
      expect(toRaw(store.map)).toBe(mapRef)
      expect(toRaw(store.arr)).toBe(toRaw(pinia.state.value.options.arr))
      expect(toRaw(store.set)).toBe(toRaw(pinia.state.value.options.set))
      expect(toRaw(store.map)).toBe(toRaw(pinia.state.value.options.map))
    })

    it('falls back to replacement on type mismatches', () => {
      const pinia = createPinia()
      const store = useSetupStore(pinia)

      // a Set patched with an array must not crash and takes the new value
      store.$patch({ set: ['not', 'a', 'set'] } as any)
      expect(Array.isArray(pinia.state.value.main.set)).toBe(true)
      expect(pinia.state.value.main.set).toEqual(['not', 'a', 'set'])

      // a Map patched with a plain object takes the new value
      store.$patch({ map: { k: 1 } } as any)
      expect(pinia.state.value.main.map).toEqual({ k: 1 })

      // patching a collection with undefined overrides it in the root state
      store.$patch({ arr: undefined } as any)
      expect(pinia.state.value.main.arr).toBeUndefined()
    })

    it('triggers shallow refs when patching arrays in place', () => {
      const spy = vi.fn()
      const useShallowStore = defineStore('shallow', () => {
        const items = shallowRef<string[]>([])
        watch(items, spy, { deep: false, flush: 'sync' })
        return { items }
      })

      const pinia = createPinia()
      const store = useShallowStore(pinia)

      store.$patch({ items: ['a', 'b'] } as any)

      expect(store.items).toEqual(['a', 'b'])
      expect(spy).toHaveBeenCalled()
      expect(toRaw(store.items)).toBe(toRaw(pinia.state.value.shallow.items))
    })
  })

  describe('custom refs', () => {
    let spy!: Mock
    function useCustomRef() {
      let value = 0

      return customRef((track, trigger) => {
        spy = vi.fn(function (newValue: number) {
          value = newValue
          trigger()
        })
        return {
          get() {
            track()
            return value
          },
          set: spy as any,
        }
      })
    }

    it('hydrates custom refs options', async () => {
      const pinia = createPinia()
      pinia.state.value.main = { myCustom: 24, other: 'ssr' }

      setActivePinia(pinia)

      const useMainOptions = defineStore('main', {
        state: () => ({ myCustom: useCustomRef(), other: 'start' }),
        hydrate(storeState, initialState) {
          // @ts-expect-error: cannot set as a ref
          storeState.myCustom = useCustomRef()
          // Object.assign(store, initialState)
          // const { myCustom, ...rest } = initialState
          // Object.assign(store, rest)
        },
      })

      const main = useMainOptions()

      // skips the value from hydration
      expect(main.myCustom).toBe(0)
      expect(main.$state.myCustom).toBe(0)
      expect(main.other).toBe('ssr')
      expect(main.$state.other).toBe('ssr')

      expect(spy).toHaveBeenCalledTimes(0)
      main.myCustom++
      main.$state.myCustom++
      main.$patch({ myCustom: 0 })
      main.$patch((state) => {
        state.myCustom++
      })

      expect(main.myCustom).toBe(1)
      expect(main.$state.myCustom).toBe(1)
      expect(main.other).toBe('ssr')
      expect(main.$state.other).toBe('ssr')
      expect(spy).toHaveBeenCalledTimes(4)
    })

    it('hydrates custom refs setup', async () => {
      const pinia = createPinia()
      pinia.state.value.main = { myCustom: 24 }

      setActivePinia(pinia)

      const useMainOptions = defineStore('main', () => ({
        myCustom: skipHydrate(useCustomRef()),
      }))

      const main = useMainOptions()

      // 0 because it skipped hydration
      expect(main.myCustom).toBe(0)
      expect(spy).toHaveBeenCalledTimes(0)
      main.myCustom++
      main.$state.myCustom++
      main.$patch({ myCustom: 0 })
      main.$patch((state) => {
        state.myCustom++
      })
      expect(main.myCustom).toBe(1)
      expect(spy).toHaveBeenCalledTimes(4)
    })

    // TODO: should warn of nested skipHydrate() calls
    it.skip('hydrates custom nested refs setup', async () => {
      const pinia = createPinia()
      pinia.state.value.main = { a: { myCustom: 24 } }

      setActivePinia(pinia)

      const useMainOptions = defineStore('main', () => ({
        a: ref({
          myCustom: skipHydrate(useCustomRef()),
        }),
      }))

      const main = useMainOptions()

      // 0 because it skipped hydration
      expect(main.a.myCustom).toBe(0)
      expect(spy).toHaveBeenCalledTimes(0)
      main.a.myCustom++
      main.$state.a.myCustom++
      main.$patch({ a: { myCustom: 0 } })
      main.$patch((state) => {
        state.a.myCustom++
      })
      expect(main.a.myCustom).toBe(1)
      expect(spy).toHaveBeenCalledTimes(4)
    })
  })

  describe('skipHydrate', () => {
    it('skips hydration on a reactive Map', () => {
      const pinia = createPinia()
      pinia.state.value.main = { items: new Map([['a', 1]]) }

      setActivePinia(pinia)

      const useMain = defineStore('main', () => ({
        items: skipHydrate(reactive(new Map<string, number>())),
      }))

      const main = useMain()

      expect(main.items.size).toBe(0)
      main.items.set('b', 2)
      expect(main.items.get('b')).toBe(2)
    })

    it('skips hydration on a reactive Set', () => {
      const pinia = createPinia()
      pinia.state.value.main = { items: new Set(['a']) }

      setActivePinia(pinia)

      const useMain = defineStore('main', () => ({
        items: skipHydrate(reactive(new Set<string>())),
      }))

      const main = useMain()

      expect(main.items.size).toBe(0)
      main.items.add('b')
      expect(main.items.has('b')).toBe(true)
    })

    it('skips hydration on a reactive array', () => {
      const pinia = createPinia()
      pinia.state.value.main = { items: [1, 2, 3] }

      setActivePinia(pinia)

      const useMain = defineStore('main', () => ({
        items: skipHydrate(reactive([] as number[])),
      }))

      const main = useMain()

      expect(main.items).toEqual([])
      main.items.push(4)
      expect(main.items).toEqual([4])
    })
  })
})
