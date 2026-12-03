import type { Pinia } from './rootStore'
import { diagnostics } from './diagnostics'

/**
 * Dev-only registry of the store definitions that have already instantiated a
 * store on each Pinia instance. It detects two different `defineStore()`
 * definitions colliding on the same id: the second `useStore()` call silently
 * reuses the instance created by the first one, which is almost always a
 * packaging or copy-paste mistake.
 *
 * Everything in this module is dev-only and dropped from production builds:
 * callers are wrapped in `if (__DEV__)` blocks, so the registry and its maps
 * are tree-shaken together with the diagnostic catalog.
 *
 * @internal
 */

interface StoreDefinitionRecord {
  /**
   * Identity of the definition: the setup function for setup stores or the
   * options object for option stores.
   */
  identity: object
  /**
   * Full `file:line:column` location of the `useStore()` call that first
   * instantiated the store. A module re-evaluated in place hits the exact
   * same location; genuinely different definitions don't. Surfaced in the
   * diagnostic so both conflicting definitions can be located. Empty when
   * stack traces are unavailable.
   */
  location: string
}

/**
 * Per-Pinia registry. Keyed by Pinia instance with a WeakMap instead of a
 * property on the Pinia object so SSR per-request instances stay isolated and
 * can be garbage collected on their own.
 */
const registries = new WeakMap<Pinia, Map<string, StoreDefinitionRecord>>()

/**
 * Frames that never belong to the user's `useStore()` call: Pinia itself,
 * test runners and bundler runtimes. The first frame outside this list is the
 * call site, regardless of how many indirections (HMR wrappers, auto-import
 * shims) sit in between.
 */
const internalFramePatterns = [
  /[/\\]node_modules[/\\].*pinia[/\\]/,
  /[/\\]packages[/\\]pinia[/\\]src[/\\]/,
  /[/\\]node_modules[/\\](?:vitest|@vitest|vite|vue)[/\\]/,
]

function extractLocation(frame: string): string | undefined {
  // Chrome / Node: "    at func (file:line:col)" or "    at file:line:col"
  const parenthesized = frame.match(/\(([^()]+:\d+:\d+)\)\s*$/)
  if (parenthesized) return parenthesized[1]
  const bare = frame.match(/at\s+([^\s()]+:\d+:\d+)\s*$/)
  return bare?.[1]
}

/**
 * Captures the `file:line:column` of the user's `useStore()` call. Must be
 * invoked synchronously from the store creation path so the user's frame is
 * still on the stack. Returns an empty string on engines without usable stack
 * traces.
 *
 * @internal
 */
export function captureStoreCallLocation(): string {
  const { stack } = new Error()
  /* istanbul ignore if */
  if (!stack) return ''

  for (const frame of stack.split('\n').slice(1)) {
    const location = extractLocation(frame)
    if (
      location &&
      !internalFramePatterns.some((pattern) => pattern.test(location))
    ) {
      return location
    }
  }

  /* istanbul ignore next */
  return ''
}

/**
 * Registers the definition behind a store id before its store is created and
 * reports a collision when a different definition already created a store with
 * the same id on the same Pinia instance.
 *
 * Reporting is skipped when:
 * - the exact same definition is reusing its own store (normal caching),
 * - the defining module was re-evaluated: a fresh definition identity
 *   instantiates the store from the exact same `file:line:column` call site
 *   as the registered one (Nuxt multi-layer imports, duplicated Pinia copies,
 *   symlinked packages).
 *
 * HMR temp stores never reach this function: they use a `__hot:` id and HMR
 * calls pass a `hot` argument that bypasses the check at the call site.
 * Testing Pinia instances are skipped by the caller through `pinia._testing`.
 *
 * @param pinia - Pinia instance the store is created on
 * @param id - id of the store being created
 * @param identity - setup function (setup stores) or options object (option stores)
 * @param location - `file:line:column` of the user's `useStore()` call
 *
 * @internal
 */
export function checkDuplicateStoreDefinition(
  pinia: Pinia,
  id: string,
  identity: object,
  location: string
): void {
  let definitions = registries.get(pinia)
  if (!definitions) {
    definitions = new Map()
    registries.set(pinia, definitions)
  }

  const existing = definitions.get(id)
  if (!existing) {
    // first store created with this id on this pinia
    definitions.set(id, { identity, location })
    return
  }

  // the exact same definition is reusing its own store: expected behavior
  if (existing.identity === identity) return

  // The same module was evaluated more than once in place (Nuxt layers,
  // duplicated bundles): a fresh identity hits the exact same call site.
  if (location && location === existing.location) {
    // remember the newest identity so later reuses hit the fast path above
    existing.identity = identity
    return
  }

  // On engines without usable stack traces we cannot tell a re-evaluation
  // apart from a real conflict. Stay silent rather than emit false positives.
  /* istanbul ignore next */
  if (!location) return

  const sources = [existing.location, location].filter(Boolean)
  diagnostics.PINIA_R1009({ id, sources }, { method: 'warn' })
}
