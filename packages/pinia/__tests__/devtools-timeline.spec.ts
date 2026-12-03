import { describe, it, expect } from 'vitest'
import { createApp, ref, reactive, nextTick } from 'vue'
import { createPinia, defineStore, MutationType } from '../src'
import { formatEventData } from '../src/devtools/formatting'
import {
  createStatePathIndex,
  formatTimelineChanges,
  getEventPath,
  joinPath,
  resolveEventPath,
} from '../src/devtools/eventPath'
import type { DebuggerEvent } from 'vue'

/**
 * Creates a pinia installed on a dummy app (so plugins are flushed) and a
 * synchronous subscriber that records every subscription mutation.
 */
function setupPiniaWithCapture() {
  const pinia = createPinia()
  const app = createApp({ render: () => null })
  app.use(pinia)

  const mutations: Array<{
    type: string
    events: DebuggerEvent[] | DebuggerEvent | undefined
    state: any
  }> = []

  pinia.use(({ store }) => {
    store.$subscribe(
      (mutation, state) => {
        mutations.push({
          type: mutation.type,
          events: mutation.events,
          state,
        })
      },
      { flush: 'sync' }
    )
  })

  return { pinia, mutations }
}

function patchCapture(
  mutations: ReturnType<typeof setupPiniaWithCapture>['mutations']
) {
  return mutations.find((m) => m.type === MutationType.patchFunction)!
}

describe('devtools timeline event paths', () => {
  it('resolves full paths for nested objects and never collides on leaf keys', () => {
    const { pinia, mutations } = setupPiniaWithCapture()
    const useStore = defineStore('paths-objects', {
      state: () => ({
        a: { name: 'a1' },
        b: { name: 'b1' },
        user: {
          addr: { city: 'Paris' } as { city: string; zip?: string },
        },
      }),
    })
    const store = useStore(pinia)

    store.$patch((state) => {
      state.a.name = 'a2'
      state.b.name = 'b2'
      state.user.addr.city = 'London'
      state.user.addr.zip = '75000'
    })

    const patch = patchCapture(mutations)
    const data = formatEventData(patch.events, patch.state)

    expect(data.changes).toHaveLength(4)
    expect(data.keys).toEqual([
      'a.name',
      'b.name',
      'user.addr.city',
      'user.addr.zip',
    ])

    const byPath = Object.fromEntries(
      data.changes.map((change: any) => [change.path, change])
    )
    expect(byPath['a.name']).toMatchObject({
      type: 'set',
      key: 'name',
      oldValue: 'a1',
      newValue: 'a2',
    })
    expect(byPath['b.name']).toMatchObject({
      type: 'set',
      oldValue: 'b1',
      newValue: 'b2',
    })
    expect(byPath['user.addr.city']).toMatchObject({
      type: 'set',
      oldValue: 'Paris',
      newValue: 'London',
    })
    expect(byPath['user.addr.zip']).toMatchObject({
      type: 'add',
      newValue: '75000',
    })

    // The aggregated maps are keyed by the FULL path, so same-named leaf keys
    // no longer overwrite each other.
    expect(data.oldValue['a.name']).toBe('a1')
    expect(data.newValue['a.name']).toBe('a2')
    expect(data.oldValue['b.name']).toBe('b1')
    expect(data.newValue['b.name']).toBe('b2')
  })

  it('resolves paths for arrays, Sets and Maps including add/delete/clear', () => {
    const { pinia, mutations } = setupPiniaWithCapture()
    const useStore = defineStore('paths-collections', {
      state: () => ({
        list: [{ tag: 'first' }],
        tags: new Set(['s1']),
        meta: new Map<string, { v: number }>([['k1', { v: 1 }]]),
      }),
    })
    const store = useStore(pinia)

    store.$patch((state) => {
      state.list[0].tag = 'updated'
      state.list.push({ tag: 'second' })
      state.tags.add('s2')
      state.tags.delete('s1')
      state.meta.set('k2', { v: 2 })
      state.meta.get('k1')!.v = 42
      state.tags.clear()
    })

    const patch = patchCapture(mutations)
    const data = formatEventData(patch.events, patch.state)
    const changes = data.changes as Array<{
      path: string
      type: string
      oldValue?: unknown
      newValue?: unknown
    }>
    const paths = changes.map((change) => change.path)

    expect(paths).toContain('list[0].tag')
    expect(paths).toContain('list[1]')
    expect(paths).toContain('tags.s2')
    expect(paths).toContain('tags.s1')
    expect(paths).toContain('meta.k2')
    expect(paths).toContain('meta.k1.v')
    expect(paths).toContain('tags')

    const byPath = Object.fromEntries(
      changes.map((change) => [change.path, change])
    )
    expect(byPath['list[0].tag']).toMatchObject({
      type: 'set',
      newValue: 'updated',
    })
    expect(byPath['list[1]']).toMatchObject({
      type: 'add',
      newValue: { tag: 'second' },
    })
    expect(byPath['tags.s2']).toMatchObject({ type: 'add', newValue: 's2' })
    expect(byPath['tags.s1']).toMatchObject({ type: 'delete' })
    expect(byPath['meta.k2']).toMatchObject({ type: 'add', newValue: { v: 2 } })
    expect(byPath['meta.k1.v']).toMatchObject({
      type: 'set',
      oldValue: 1,
      newValue: 42,
    })
    expect(byPath['tags']).toMatchObject({ type: 'clear' })

    // Collection entries stay distinguishable through their full path.
    expect(data.newValue['tags.s2']).toBe('s2')
    expect(data.newValue['meta.k2']).toEqual({ v: 2 })
    expect(data.oldValue['meta.k1.v']).toBe(1)
  })

  it('formats a single direct event with its complete path (both formats)', async () => {
    const { pinia, mutations } = setupPiniaWithCapture()
    const useStore = defineStore('paths-direct', {
      state: () => ({
        count: 0,
        nested: { label: 'old' },
      }),
    })
    const store = useStore(pinia)

    store.count = 3
    store.nested.label = 'new'
    await nextTick()

    const direct = mutations.filter((m) => m.type === MutationType.direct)
    // Two synchronous direct triggers, each delivered as its own event.
    expect(direct.length).toBeGreaterThanOrEqual(2)

    const nestedMutation = direct.find((m) =>
      Array.isArray(m.events)
        ? false
        : (m.events as DebuggerEvent).key === 'label'
    )!
    const single = formatEventData(nestedMutation.events, nestedMutation.state)

    // Single-event legacy representation, now carrying the full path.
    expect(single.key._custom.display).toBe('nested.label')
    expect(single.operation._custom.display).toBe('set')
    expect(single.oldValue).toBe('old')
    expect(single.newValue).toBe('new')
    expect(single.changes[0].path).toBe('nested.label')

    // The same formatter accepts an array (patch) and undefined.
    expect(formatEventData(undefined)).toEqual({})
    expect(
      formatEventData(
        [nestedMutation.events as DebuggerEvent],
        nestedMutation.state
      ).changes[0].path
    ).toBe('nested.label')
  })

  it('does not append the synthetic ref "value" key for setup-store refs', () => {
    const { pinia, mutations } = setupPiniaWithCapture()
    const useStore = defineStore('paths-setup', () => {
      const count = ref(0)
      const info = reactive({ name: 'ada', deep: { n: 1 } })
      const items = ref([{ x: 1 }])
      return { count, info, items }
    })
    const store = useStore(pinia)

    store.count = 7
    store.info.name = 'grace'
    store.info.deep.n = 2
    store.items[0].x = 3

    const direct = mutations.filter((m) => m.type === MutationType.direct)
    const paths = direct.map((m) =>
      formatTimelineChanges(m.events, m.state).map((c) => c.path)
    )
    const flat = paths.flat()

    expect(flat).toContain('count')
    expect(flat).not.toContain('count.value')
    expect(flat).toContain('info.name')
    expect(flat).toContain('info.deep.n')
    expect(flat).toContain('items[0].x')
  })

  it('falls back to the event key when the target is absent from the state tree', () => {
    const state = { known: { value: 1 } }
    const knownTarget = (state as any).known
    const knownEvent = {
      type: 'set',
      target: knownTarget,
      key: 'value',
      oldValue: 1,
      newValue: 2,
      effect: {} as any,
    } as DebuggerEvent

    const change = getEventPath(knownEvent, state)
    expect(change.path).toBe('known.value')

    const orphanEvent = {
      type: 'add',
      target: {},
      key: 'orphan',
      newValue: 'x',
      effect: {} as any,
    } as DebuggerEvent
    const orphan = getEventPath(orphanEvent, state)
    expect(orphan.path).toBe('orphan')

    // Without a state tree at all, resolution still works via the event key.
    const noState = formatTimelineChanges(orphanEvent)
    expect(noState[0].path).toBe('orphan')

    // A clear event on an unknown target yields an empty path without throwing.
    const clearEvent = {
      type: 'clear',
      target: new Set(),
      key: undefined,
      effect: {} as any,
    } as DebuggerEvent
    expect(() => formatTimelineChanges(clearEvent, state)).not.toThrow()
  })

  it('joins path segments with dot and bracket notation', () => {
    expect(joinPath(['user', 'addr'], 'city')).toBe('user.addr.city')
    expect(joinPath(['list'], '0')).toBe('list[0]')
    expect(joinPath([], 'count')).toBe('count')
    expect(joinPath(['list', 0], 'tag')).toBe('list[0].tag')
    expect(joinPath(['map'], 'k-1')).toBe('map["k-1"]')
    expect(joinPath(['tags'], 'x')).toBe('tags.x')
  })

  it('handles circular state trees without infinite recursion', () => {
    const circular: any = { name: 'cycle' }
    circular.self = circular
    const index = createStatePathIndex(circular)
    const event = {
      type: 'set',
      target: circular,
      key: 'name',
      oldValue: 'cycle',
      newValue: 'cycle2',
      effect: {} as any,
    } as DebuggerEvent
    const change = resolveEventPath(event, index)
    expect(change.path).toBe('name')
  })
})
