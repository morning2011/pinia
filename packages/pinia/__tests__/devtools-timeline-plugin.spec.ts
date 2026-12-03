import { describe, it, expect, vi } from 'vitest'

// Shared mock so it survives `vi.resetModules()` between harness loads.
const devtoolsApiMock = vi.hoisted(() => ({
  setupDevtoolsPlugin: vi.fn(),
}))

// The devtools API is mocked so the plugin's setup callback and every
// `addTimelineEvent` call can be captured without a real DevTools client.
vi.mock('@vue/devtools-api', () => ({
  setupDevtoolsPlugin: devtoolsApiMock.setupDevtoolsPlugin,
}))

interface CapturedTimelineEvent {
  layerId: string
  event: {
    title: string
    subtitle?: string
    data: Record<string, any>
    groupId?: number
  }
}

/**
 * Loads a fresh module graph (the global setup preloads `../src`) with the
 * mocked devtools API, installs the real `devtoolsPlugin` on a pinia and
 * returns a fake DevTools API that records timeline events.
 */
async function loadDevtoolsHarness() {
  devtoolsApiMock.setupDevtoolsPlugin.mockClear()
  vi.resetModules()
  const { createApp } = await import('vue')
  const { createPinia, defineStore } = await import('../src')
  const { devtoolsPlugin } = await import('../src/devtools')

  const pinia = createPinia()
  const app = createApp({ render: () => null })
  app.use(pinia)
  pinia.use(devtoolsPlugin)

  const timelineEvents: CapturedTimelineEvent[] = []
  const api: any = {
    now: () => 1_000,
    addTimelineLayer: vi.fn(),
    addInspector: vi.fn(),
    on: {
      inspectComponent: vi.fn(),
      getInspectorTree: vi.fn(),
      getInspectorState: vi.fn(),
      editInspectorState: vi.fn(),
      editComponentState: vi.fn(),
    },
    addTimelineEvent: (payload: CapturedTimelineEvent) =>
      timelineEvents.push(payload),
    notifyComponentUpdate: vi.fn(),
    sendInspectorTree: vi.fn(),
    sendInspectorState: vi.fn(),
    getSettings: () => ({ logStoreChanges: false }),
  }

  return {
    pinia,
    defineStore,
    timelineEvents,
    runSetup: () => {
      for (const [, setupFn] of devtoolsApiMock.setupDevtoolsPlugin.mock
        .calls) {
        ;(setupFn as (api: any) => void)(api)
      }
    },
  }
}

describe('devtools plugin timeline paths', () => {
  it('reports full paths for patch events without overwriting nested keys', async () => {
    const harness = await loadDevtoolsHarness()
    const { pinia, defineStore, timelineEvents, runSetup } = harness

    const useStore = defineStore('timeline-patch', {
      state: () => ({
        a: { name: 'a1' },
        b: { name: 'b1' },
        user: { addr: { city: 'Paris' } },
        list: [{ tag: 'first' }],
        tags: new Set(['s1']),
        meta: new Map<string, { v: number }>([['k1', { v: 1 }]]),
      }),
    })
    const store = useStore(pinia)
    runSetup()

    store.$patch((state) => {
      state.a.name = 'a2'
      state.b.name = 'b2'
      state.user.addr.city = 'London'
      state.list[0].tag = 'updated'
      state.list.push({ tag: 'second' })
      state.tags.add('s2')
      state.tags.delete('s1')
      state.meta.set('k2', { v: 2 })
      state.meta.get('k1')!.v = 42
    })

    const patchEvent = timelineEvents.find((e) => e.event.title === '$patch')!
    expect(patchEvent).toBeDefined()
    expect(patchEvent.layerId).toBe('pinia:mutations')

    const { data } = patchEvent.event
    expect(data.store._custom.display).toBe('timeline-patch')

    // Every change carries its complete path in the state tree.
    expect(data.keys).toEqual([
      'a.name',
      'b.name',
      'user.addr.city',
      'list[0].tag',
      'list[1]',
      'tags.s2',
      'tags.s1',
      'meta.k2',
      'meta.k1.v',
    ])

    const changesByPath = Object.fromEntries(
      data.changes.map((change: any) => [change.path, change])
    )
    expect(changesByPath['a.name']).toMatchObject({
      type: 'set',
      oldValue: 'a1',
      newValue: 'a2',
    })
    // The colliding leaf key `name` under `b` is recorded independently.
    expect(changesByPath['b.name']).toMatchObject({
      type: 'set',
      oldValue: 'b1',
      newValue: 'b2',
    })
    expect(changesByPath['user.addr.city']).toMatchObject({
      type: 'set',
      oldValue: 'Paris',
      newValue: 'London',
    })
    expect(changesByPath['list[1]']).toMatchObject({
      type: 'add',
      newValue: { tag: 'second' },
    })
    expect(changesByPath['tags.s2']).toMatchObject({
      type: 'add',
      newValue: 's2',
    })
    expect(changesByPath['tags.s1']).toMatchObject({ type: 'delete' })
    expect(changesByPath['meta.k1.v']).toMatchObject({
      type: 'set',
      oldValue: 1,
      newValue: 42,
    })

    // The path-keyed value maps do not overwrite each other.
    expect(data.newValue['a.name']).toBe('a2')
    expect(data.newValue['b.name']).toBe('b2')
    expect(data.oldValue['meta.k1.v']).toBe(1)

    // The raw events are still attached for the inspector's raw view.
    expect(data['rawEvent(s)']._custom.value).toBeDefined()
  })

  it('reports the full path for a direct mutation (single event format)', async () => {
    const harness = await loadDevtoolsHarness()
    const { pinia, defineStore, timelineEvents, runSetup } = harness

    const useStore = defineStore('timeline-direct', {
      state: () => ({
        count: 0,
        nested: { label: 'old' },
      }),
    })
    const store = useStore(pinia)
    runSetup()

    store.nested.label = 'new'

    const directEvent = timelineEvents.find(
      (e) => e.event.title === 'mutation'
    )!
    expect(directEvent).toBeDefined()

    const { data } = directEvent.event
    // The compact single-event representation now uses the complete path.
    expect(data.key._custom.display).toBe('nested.label')
    expect(data.operation._custom.display).toBe('set')
    expect(data.oldValue).toBe('old')
    expect(data.newValue).toBe('new')
    expect(data.changes[0].path).toBe('nested.label')
  })
})
