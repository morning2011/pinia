import { MutationType, StoreGeneric } from '../types'
import { DebuggerEvent } from 'vue'
import { Pinia } from '../rootStore'
import { isPinia, isWritableComputed } from './utils'
import { formatTimelineChanges } from './eventPath'

// types from devtools-api
interface StateBase {
  key: string
  value: any
  editable?: boolean
  objectType?: 'ref' | 'reactive' | 'computed' | 'other'
  raw?: string
}
interface ComponentStateBase extends StateBase {
  type: string
}
type ComponentBuiltinCustomStateTypes =
  | 'function'
  | 'map'
  | 'set'
  | 'reference'
  | 'component'
  | 'component-definition'
  | 'router'
  | 'store'
interface CustomState {
  _custom: {
    type: ComponentBuiltinCustomStateTypes | string
    objectType?: string
    display?: string
    tooltip?: string
    value?: any
    abstract?: boolean
    file?: string
    uid?: number
    readOnly?: boolean
    /** Configure immediate child fields */
    fields?: {
      abstract?: boolean
    }
    id?: any
    actions?: {
      icon: string
      tooltip?: string
      action: () => void | Promise<void>
    }[]
    /** internal */
    _reviveId?: number
  }
}
interface ComponentPropState extends ComponentStateBase {
  meta?: {
    type: string
    required: boolean
    /** Vue 1 only */
    mode?: 'default' | 'sync' | 'once'
  }
}
type ComponentState =
  | ComponentStateBase
  | ComponentPropState
  | ComponentCustomState
interface ComponentCustomState extends ComponentStateBase {
  value: CustomState
}

interface InspectorNodeTag {
  label: string
  textColor: number
  backgroundColor: number
  tooltip?: string
}
interface CustomInspectorNode {
  id: string
  label: string
  children?: CustomInspectorNode[]
  tags?: InspectorNodeTag[]
  name?: string
  file?: string
}

interface CustomInspectorState {
  [key: string]: (StateBase | Omit<ComponentState, 'type'>)[]
}

export function formatDisplay(display: string) {
  return {
    _custom: {
      display,
    },
  }
}

export const PINIA_ROOT_LABEL = '🍍 Pinia (root)'
export const PINIA_ROOT_ID = '_root'

export function formatStoreForInspectorTree(
  store: StoreGeneric | Pinia
): CustomInspectorNode {
  return isPinia(store)
    ? {
        id: PINIA_ROOT_ID,
        label: PINIA_ROOT_LABEL,
      }
    : {
        id: store.$id,
        label: store.$id,
      }
}

export function formatStoreForInspectorState(
  store: StoreGeneric | Pinia
): CustomInspectorState {
  if (isPinia(store)) {
    const storeNames = Array.from(store._s.keys())
    const storeMap = store._s
    const state: CustomInspectorState = {
      state: storeNames.map((storeId) => ({
        editable: true,
        key: storeId,
        value: store.state.value[storeId],
      })),
      getters: storeNames
        .filter((id) => storeMap.get(id)!._getters)
        .map((id) => {
          const store = storeMap.get(id)!

          return {
            editable: false,
            key: id,
            value: store._getters!.reduce(
              (getters, key) => {
                getters[key] = store[key]
                return getters
              },
              {} as Record<string, any>
            ),
          }
        }),
    }

    return state
  }

  const state: CustomInspectorState | ComponentCustomState = {
    state: Object.keys(store.$state).map((key) => ({
      editable: true,
      key,
      value: store.$state[key],
    })),
  }

  // avoid adding empty getters
  if (store._getters && store._getters.length) {
    state.getters = store._getters.map((getterName) => ({
      editable: isWritableComputed(store, getterName),
      key: getterName,
      value: store[getterName],
    }))
  }

  if (store._customProperties.size) {
    state.customProperties = Array.from(store._customProperties).map((key) => ({
      editable: true,
      key,
      value: store[key],
    }))
  }

  return state
}

/**
 * Formats the debugger events collected for a timeline entry.
 *
 * Every event is resolved against the store state tree (`state`) so the change
 * carries its **full path** (e.g. `user.addr.city` or `list[0].tag`) instead of
 * only the leaf key. This keeps nested objects and collections from overwriting
 * each other in the aggregated `oldValue`/`newValue` maps.
 *
 * Both shapes Pinia delivers are supported: a single {@link DebuggerEvent} for
 * direct state mutations and an array of events for `$patch` calls.
 *
 * @param events - one debugger event or a batch of them
 * @param state - the store state tree the events were triggered against
 */
export function formatEventData(
  events: DebuggerEvent[] | DebuggerEvent | undefined,
  state?: unknown
): Record<string, any> {
  if (!events) return {}

  const changes = formatTimelineChanges(events, state)
  const isSingleEvent = !Array.isArray(events)

  const data: Record<string, any> = {
    // Path-annotated, one entry per event: the accurate add/delete/set result
    // shown by the timeline.
    changes,
    // Aggregated views keyed by the full path. Previously these were keyed by
    // the raw leaf `event.key`, so nested properties sharing a name (e.g.
    // `a.name` and `b.name`) overwrote each other.
    keys: changes.map((change) => change.path),
    operations: changes.map((change) => String(change.type)),
    oldValue: {} as Record<string, any>,
    newValue: {} as Record<string, any>,
  }

  for (const change of changes) {
    data.oldValue[change.path] = change.oldValue
    data.newValue[change.path] = change.newValue
  }

  if (isSingleEvent && changes.length === 1) {
    const change = changes[0]
    // Keep the compact single-event representation used by the timeline
    // inspector, but report the complete path instead of the leaf key.
    data.operation = formatDisplay(String(change.type))
    data.key = formatDisplay(change.path)
    data.oldValue = change.oldValue
    data.newValue = change.newValue
  }

  return data
}

export function formatMutationType(type: MutationType): string {
  switch (type) {
    case MutationType.direct:
      return 'mutation'
    case MutationType.patchFunction:
      return '$patch'
    case MutationType.patchObject:
      return '$patch'
    default:
      return 'unknown'
  }
}
