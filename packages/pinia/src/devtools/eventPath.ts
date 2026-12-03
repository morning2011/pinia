import type { DebuggerEvent } from 'vue'
import { isRef, toRaw } from 'vue'
import type { StateTree } from '../types'

/**
 * A path segment is an object key (string), an array index (number), a symbol
 * or a collection key/value of any other type (e.g. a `Map` key object or a
 * `Set` element).
 */
export type PathSegment = unknown

/**
 * One state change normalized from a Vue {@link DebuggerEvent}, annotated with
 * the full path it occupies inside the store state tree.
 */
export interface TimelineChange {
  /**
   * Full path from the store state root to the changed location. Object and
   * string keys are joined with dots, array indices and non-identifier keys
   * use bracket notation, e.g. `user.addr.city`, `list[0].tag` or
   * `map["k1"]`.
   */
  path: string
  /**
   * The segments of {@link TimelineChange.path}, without the final reactive
   * key appended for ref mutations (whose Vue event key is always `'value'`).
   */
  segments: PathSegment[]
  /** Vue's reactivity trigger operation: `set`, `add`, `delete` or `clear`. */
  type: DebuggerEvent['type']
  /**
   * The key reported by Vue's trigger: a property name, an array index, a
   * `Map` key or a `Set` value. It is `undefined` for `clear` events.
   */
  key: PropertyKey | undefined
  oldValue: unknown
  newValue: unknown
}

/**
 * Maps every reactive target that can appear as `DebuggerEvent.target` to the
 * path segments leading to it inside the state tree. The index is built with a
 * single traversal so resolving a batch of events costs O(state size + events)
 * instead of re-walking the tree for every event.
 */
type TargetPathIndex = Map<object, PathSegment[]>

const IDENTIFIER_KEY_RE = /^[A-Za-z_$][\w$]*$/

/**
 * Renders a single key as it would appear at the end of a path.
 */
function renderPathKey(key: unknown): string {
  if (typeof key === 'number') {
    return `[${key}]`
  }
  if (typeof key === 'string') {
    // Vue reports array indices as numeric strings (e.g. `"0"`).
    if (/^\d+$/.test(key)) {
      return `[${key}]`
    }
    if (IDENTIFIER_KEY_RE.test(key)) {
      return `.${key}`
    }
    return `[${JSON.stringify(key)}]`
  }
  if (typeof key === 'symbol') {
    return `[${key.toString()}]`
  }
  // Non-primitive collection keys (objects used as Map keys, ...).
  try {
    return `[${JSON.stringify(key)}]`
  } catch {
    return `[${String(key)}]`
  }
}

/**
 * Joins path segments and an optional final event key into a display path.
 */
export function joinPath(segments: PathSegment[], leafKey?: unknown): string {
  let path = ''
  for (const segment of segments) {
    if (typeof segment === 'number' || typeof segment === 'string') {
      if (typeof segment === 'string' && IDENTIFIER_KEY_RE.test(segment)) {
        path += path ? `.${segment}` : segment
      } else {
        path += renderPathKey(segment)
      }
    } else {
      path += renderPathKey(segment)
    }
  }
  if (leafKey !== undefined) {
    path += renderPathKey(leafKey)
  }
  return path.replace(/^\./, '')
}

function isPlainContainer(
  value: unknown
): value is Record<PropertyKey, unknown> {
  if (value === null || typeof value !== 'object') {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Traverses the store state tree once and records the path of every object,
 * array, `Map`, `Set` and ref that can be the `target` of a debugger event.
 *
 * The traversal only reads the raw tree (via {@link toRaw}) so it never tracks
 * reactivity and never triggers getters through proxies. Cycles are handled
 * with a `WeakSet`.
 */
export function createStatePathIndex(state: unknown): TargetPathIndex {
  const index: TargetPathIndex = new Map()
  const visited = new WeakSet<object>()

  const walk = (node: unknown, segments: PathSegment[]): void => {
    if (
      node === null ||
      (typeof node !== 'object' && typeof node !== 'function')
    ) {
      return
    }
    const raw = toRaw(node as object)
    if (visited.has(raw)) {
      return
    }
    visited.add(raw)
    // The raw target is what Vue puts on `DebuggerEvent.target`.
    index.set(raw, segments)

    // Setup stores transfer top-level refs into the state tree. A ref mutation
    // emits `target` being the ref itself with `key: 'value'`; descend into its
    // value so nested targets inside the ref are indexed too.
    if (isRef(raw)) {
      walk(raw.value, segments)
      return
    }

    if (raw instanceof Map) {
      raw.forEach((value, key) => {
        walk(value, [...segments, key])
      })
      return
    }

    if (raw instanceof Set) {
      raw.forEach((value) => {
        walk(value, [...segments, value])
      })
      return
    }

    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i++) {
        walk(raw[i], [...segments, i])
      }
      return
    }

    // Only enumerate plain objects. Class instances and other exotic objects
    // are still registered as targets above (so mutations directly on them
    // resolve), but walking their keys could invoke user getters.
    if (isPlainContainer(raw)) {
      for (const key of Object.keys(raw)) {
        walk((raw as Record<string, unknown>)[key], [...segments, key])
      }
    }
  }

  walk(state, [])
  return index
}

/**
 * Resolves the full state-tree path of a single debugger event using an index
 * built with {@link createStatePathIndex}.
 */
export function resolveEventPath(
  event: DebuggerEvent,
  index: TargetPathIndex
): TimelineChange {
  // Vue reports the raw target; normalize anyway in case a proxy leaks through.
  const target = event.target
    ? (toRaw(event.target as object) as object)
    : undefined
  const containerSegments = target ? index.get(target) : undefined

  let segments: PathSegment[]
  if (containerSegments) {
    segments = containerSegments.slice()
    // RefImpl mutations report the synthetic key `'value'`; the ref itself is
    // already located at the state property path.
    if (isRef(target) && event.key === 'value') {
      return {
        path: joinPath(segments),
        segments,
        type: event.type,
        key: event.key,
        oldValue: event.oldValue,
        newValue: event.newValue,
      }
    }
  } else {
    // The target is not reachable from the current state tree (e.g. it was
    // removed/cleared later in the same patch batch, or it lives outside the
    // store). Fall back to the event key so the timeline still shows the
    // changed property instead of crashing or duplicating the key.
    segments = []
    const path = event.key !== undefined ? joinPath(segments, event.key) : ''
    return {
      path,
      segments,
      type: event.type,
      key: event.key,
      oldValue: event.oldValue,
      newValue: event.newValue,
    }
  }

  const path = joinPath(segments, event.key)

  return {
    path,
    segments,
    type: event.type,
    key: event.key,
    oldValue: event.oldValue,
    newValue: event.newValue,
  }
}

/**
 * Builds a target index from a state root and resolves a single event against
 * it. Convenience wrapper for one-off resolution; for a batch of events use
 * {@link createStatePathIndex} once and {@link resolveEventPath} per event.
 */
export function getEventPath(
  event: DebuggerEvent,
  state?: StateTree | unknown
): TimelineChange {
  return resolveEventPath(event, createStatePathIndex(state))
}

/**
 * Normalizes a single debugger event or an array of them (the two shapes
 * Pinia delivers to `$subscribe`) into path-annotated changes. The state tree
 * is traversed at most once per call.
 */
export function formatTimelineChanges(
  events: DebuggerEvent[] | DebuggerEvent | undefined,
  state?: StateTree | unknown
): TimelineChange[] {
  if (!events) return []
  const list = Array.isArray(events) ? events : [events]
  const index = createStatePathIndex(state)
  return list.map((event) => resolveEventPath(event, index))
}
