import {
  watch,
  computed,
  inject,
  hasInjectionContext,
  getCurrentInstance,
  reactive,
  DebuggerEvent,
  WatchOptions,
  WatchStopHandle,
  UnwrapRef,
  markRaw,
  isRef,
  isShallow,
  isReactive,
  effectScope,
  EffectScope,
  ComputedRef,
  toRaw,
  toRef,
  toRefs,
  Ref,
  ref,
  nextTick,
  triggerRef,
} from 'vue'
import {
  StateTree,
  SubscriptionCallback,
  _DeepPartial,
  isPlainObject,
  Store,
  _Method,
  DefineStoreOptions,
  StoreDefinition,
  _GettersTree,
  MutationType,
  StoreOnActionListener,
  _ActionsTree,
  SubscriptionCallbackMutation,
  DefineSetupStoreOptions,
  DefineStoreOptionsInPlugin,
  StoreGeneric,
  _StoreWithGetters,
  _StoreWithGetters_Readonly,
  _StoreWithGetters_Writable,
  _ExtractActionsFromSetupStore,
  _ExtractGettersFromSetupStore,
  _ExtractStateFromSetupStore,
  _StoreWithState,
} from './types'
import { setActivePinia, piniaSymbol, Pinia, activePinia } from './rootStore'
import { IS_CLIENT } from './env'
import { patchObject } from './hmr'
import { addSubscription, triggerSubscriptions, noop } from './subscriptions'
import { diagnostics } from './diagnostics'

const fallbackRunWithContext = (fn: () => unknown) => fn()

type _SetType<AT> = AT extends Set<infer T> ? T : never

/**
 * Marks a function as an action for `$onAction`
 * @internal
 */
const ACTION_MARKER = Symbol()
/**
 * Action name symbol. Allows to add a name to an action after defining it
 * @internal
 */
const ACTION_NAME = Symbol()
/**
 * Function type extended with action markers
 * @internal
 */
interface MarkedAction<Fn extends _Method = _Method> {
  (...args: Parameters<Fn>): ReturnType<Fn>
  [ACTION_MARKER]: boolean
  [ACTION_NAME]: string
}

/**
 * Flush timing of a `$subscribe()` subscription, normalized to the three
 * schedulers supported by Vue's `watch()`. `undefined` and `'pre'` both use
 * Vue's default pre-flush scheduler.
 * @internal
 */
type SubscriptionFlush = 'pre' | 'post' | 'sync'

/**
 * A shared deep watcher serving all `$subscribe()` callbacks that share the
 * same store, flush timing and deep traversal depth. The watcher walks the
 * state tree once per refresh and fans the resulting direct mutation out to
 * every callback in `callbacks`, instead of each subscription running its own
 * deep traversal.
 * @internal
 */
interface SubscriptionWatcherGroup<S extends StateTree = StateTree> {
  flush: SubscriptionFlush
  /** Stops the shared `watch()` effect. */
  stop: WatchStopHandle
  /** Callbacks subscribed with the same watcher configuration, in subscription order. */
  callbacks: Set<SubscriptionCallback<S>>
  /** User-provided dev-only `onTrigger` hooks, preserved per subscription. */
  triggerHooks: Set<(event: DebuggerEvent) => void>
  /** User-provided dev-only `onTrack` hooks, preserved per subscription. */
  trackHooks: Set<(event: DebuggerEvent) => void>
}

function mergeReactiveObjects<
  T extends Record<any, unknown> | Map<unknown, unknown> | Set<unknown>,
>(target: T, patchToApply: _DeepPartial<T>): T {
  // Handle Map instances
  if (target instanceof Map && patchToApply instanceof Map) {
    patchToApply.forEach((value, key) => target.set(key, value))
  } else if (target instanceof Set && patchToApply instanceof Set) {
    // Handle Set instances
    patchToApply.forEach(target.add, target)
  }

  // no need to go through symbols because they cannot be serialized anyway
  for (const key in patchToApply) {
    if (!Object.hasOwn(patchToApply, key)) continue
    const subPatch = patchToApply[key]
    const targetValue = target[key]
    if (
      isPlainObject(targetValue) &&
      isPlainObject(subPatch) &&
      Object.hasOwn(target, key) &&
      !isRef(subPatch) &&
      !isReactive(subPatch)
    ) {
      // NOTE: here I wanted to warn about inconsistent types but it's not possible because in setup stores one might
      // start the value of a property as a certain type e.g. a Map, and then for some reason, during SSR, change that
      // to `undefined`. When trying to hydrate, we want to override the Map with `undefined`.
      target[key] = mergeReactiveObjects(targetValue, subPatch)
      const targetRef = toRaw(target)[key]
      if (isRef(targetRef) && isShallow(targetRef)) triggerRef(targetRef)
    } else {
      // @ts-expect-error: subPatch is a valid value
      target[key] = subPatch
    }
  }

  return target
}

const skipHydrateSymbol = __DEV__
  ? Symbol('pinia:skipHydration')
  : /* istanbul ignore next */ Symbol()

/**
 * Tells Pinia to skip the hydration process of a given object. This is useful in setup stores (only) when you return a
 * stateful object in the store but it isn't really state. e.g. returning a router instance in a setup store.
 *
 * @param obj - target object
 * @returns obj
 */
export function skipHydrate<T = any>(obj: T): T {
  return Object.defineProperty(obj, skipHydrateSymbol, {})
}

/**
 * Returns whether a value should be hydrated
 *
 * @param obj - target variable
 * @returns true if `obj` should be hydrated
 */
export function shouldHydrate(obj: any) {
  return (
    !obj || typeof obj !== 'object' || !Object.hasOwn(obj, skipHydrateSymbol)
  )
}

const { assign } = Object

function isComputed<T>(value: ComputedRef<T> | unknown): value is ComputedRef<T>
function isComputed(o: any): o is ComputedRef {
  return !!(isRef(o) && (o as any).effect)
}

function createOptionsStore<
  Id extends string,
  S extends StateTree,
  G extends _GettersTree<S>,
  A extends _ActionsTree,
>(
  id: Id,
  options: DefineStoreOptions<Id, S, G, A>,
  pinia: Pinia,
  hot?: boolean
): Store<Id, S, G, A> {
  const { state, actions, getters } = options

  const initialState: StateTree | undefined = pinia.state.value[id]

  let store: Store<Id, S, G, A>

  function setup() {
    if (!initialState && (!__DEV__ || !hot)) {
      /* istanbul ignore if */
      pinia.state.value[id] = state ? state() : {}
    }

    // avoid creating a state in pinia.state.value
    const localState =
      __DEV__ && hot
        ? // use ref() to unwrap refs inside state TODO: check if this is still necessary
          toRefs(ref(state ? state() : {}).value)
        : toRefs(pinia.state.value[id])

    return assign(
      localState,
      actions,
      Object.keys(getters || {}).reduce(
        (computedGetters, name) => {
          if (__DEV__ && name in localState) {
            diagnostics.PINIA_R1002({ name, id })
          }

          computedGetters[name] = markRaw(
            computed(() => {
              setActivePinia(pinia)
              // it was created just before
              const store = pinia._s.get(id)!

              // allow cross using stores

              // @ts-expect-error
              // return getters![name].call(context, context)
              // TODO: avoid reading the getter while assigning with a global variable
              return getters![name].call(store, store)
            })
          )
          return computedGetters
        },
        {} as Record<string, ComputedRef>
      )
    )
  }

  store = createSetupStore(id, setup, options, pinia, hot, true)

  return store as any
}

function createSetupStore<
  Id extends string,
  SS extends Record<any, unknown>,
  S extends StateTree,
  G extends Record<string, _Method>,
  A extends _ActionsTree,
>(
  $id: Id,
  setup: (helpers: SetupStoreHelpers) => SS,
  options:
    | DefineSetupStoreOptions<Id, S, G, A>
    | DefineStoreOptions<Id, S, G, A> = {},
  pinia: Pinia,
  hot?: boolean,
  isOptionsStore?: boolean
): Store<Id, S, G, A> {
  let scope!: EffectScope

  const optionsForPlugin: DefineStoreOptionsInPlugin<Id, S, G, A> = assign(
    { actions: {} as A },
    options
  )

  /* istanbul ignore if */
  if (__DEV__ && !pinia._e.active) {
    throw new Error('Pinia destroyed')
  }

  // internal state
  let isListening: boolean // set to true at the end
  let isSyncListening: boolean // set to true at the end
  let subscriptions: Set<SubscriptionCallback<S>> = new Set()
  let actionSubscriptions: Set<StoreOnActionListener<Id, S, G, A>> = new Set()
  let debuggerEvents: DebuggerEvent[] | DebuggerEvent

  /**
   * Shared deep watchers for `$subscribe()`, keyed by flush timing and deep
   * traversal depth. Subscriptions with the same key reuse one watcher, so
   * N subscribers cause a single deep traversal of the state tree per
   * refresh rather than N.
   */
  const subscriptionWatchers = new Map<string, SubscriptionWatcherGroup<S>>()

  const initialState = pinia.state.value[$id] as UnwrapRef<S> | undefined

  // avoid setting the state for option stores if it is set
  // by the setup
  if (!isOptionsStore && !initialState && (!__DEV__ || !hot)) {
    /* istanbul ignore if */
    pinia.state.value[$id] = {}
  }

  const hotState = /*#__PURE__*/ ref({} as S)

  // avoid triggering too many listeners
  // https://github.com/vuejs/pinia/issues/1129
  let activeListener: symbol | undefined
  function $patch(stateMutation: (state: UnwrapRef<S>) => void): void
  function $patch(partialState: _DeepPartial<UnwrapRef<S>>): void
  function $patch(
    partialStateOrMutator:
      | _DeepPartial<UnwrapRef<S>>
      | ((state: UnwrapRef<S>) => void)
  ): void {
    let subscriptionMutation: SubscriptionCallbackMutation<S>
    isListening = isSyncListening = false
    // reset the debugger events since patches are sync
    /* istanbul ignore else */
    if (__DEV__) {
      debuggerEvents = []
    }
    if (typeof partialStateOrMutator === 'function') {
      partialStateOrMutator(pinia.state.value[$id] as UnwrapRef<S>)
      subscriptionMutation = {
        type: MutationType.patchFunction,
        storeId: $id,
        events: debuggerEvents as DebuggerEvent[],
      }
    } else {
      mergeReactiveObjects(pinia.state.value[$id], partialStateOrMutator)
      subscriptionMutation = {
        type: MutationType.patchObject,
        payload: partialStateOrMutator,
        storeId: $id,
        events: debuggerEvents as DebuggerEvent[],
      }
    }
    const myListenerId = (activeListener = Symbol())
    nextTick().then(() => {
      if (activeListener === myListenerId) {
        isListening = true
      }
    })
    isSyncListening = true
    // because we paused the watcher, we need to manually call the subscriptions
    triggerSubscriptions(
      subscriptions,
      subscriptionMutation,
      pinia.state.value[$id] as UnwrapRef<S>
    )
  }

  const $reset = isOptionsStore
    ? function $reset(this: _StoreWithState<Id, S, G, A>) {
        const { state } = options as DefineStoreOptions<Id, S, G, A>
        const newState: _DeepPartial<UnwrapRef<S>> = state ? state() : {}
        // we use a patch to group all changes into one single subscription
        this.$patch(($state) => {
          // @ts-expect-error: FIXME: shouldn't error?
          assign($state, newState)
        })
      }
    : /* istanbul ignore next */
      __DEV__
      ? () => {
          throw new Error(
            `🍍: Store "${$id}" is built using the setup syntax and does not implement $reset().`
          )
        }
      : noop

  function $dispose() {
    // stop the shared subscription watchers before the scope so their
    // effects are cleaned up deterministically
    subscriptionWatchers.forEach((group) => group.stop())
    subscriptionWatchers.clear()
    scope.stop()
    subscriptions.clear()
    actionSubscriptions.clear()
    if (__DEV__) {
      const registeredStore = pinia._s.get($id)
      // the store may have been replaced by a new one with the same id
      if (registeredStore && registeredStore !== store) {
        diagnostics.PINIA_R1008({ id: $id })
      }
    }
    pinia._s.delete($id)
  }

  /**
   * Collects the debugger events of a state mutation into the store-level
   * `debuggerEvents` used by the patch subscriptions. This is the shared
   * counterpart of the `onTrigger` option previously attached to every
   * `$subscribe()` watcher.
   */
  function onSubscriptionTrigger(event: DebuggerEvent) {
    /* istanbul ignore else */
    if (__DEV__) {
      /* istanbul ignore else */
      if (isListening) {
        debuggerEvents = event
        // avoid triggering this while the store is being built and the state is being set in pinia
      } else if (isListening === false && !store._hotUpdating) {
        // let patch send all the events together later
        /* istanbul ignore else */
        if (Array.isArray(debuggerEvents)) {
          debuggerEvents.push(event)
        } else {
          console.error(
            '🍍 debuggerEvents should be an array. This is most likely an internal Pinia bug.'
          )
        }
      }
    }
  }

  /**
   * Builds the direct-mutation context and fans it out to every callback in
   * a shared watcher group. The listening guard is evaluated once per group
   * because `isListening`/`isSyncListening` are store-level flags shared by
   * all subscriptions.
   */
  function emitSubscriptionGroup(
    group: SubscriptionWatcherGroup<S>,
    state: UnwrapRef<S>
  ) {
    if (group.flush === 'sync' ? isSyncListening : isListening) {
      const mutation: SubscriptionCallbackMutation<S> = {
        storeId: $id,
        type: MutationType.direct,
        events: debuggerEvents as DebuggerEvent,
      }
      // iterate a snapshot? No: callbacks can unsubscribe themselves
      // (see the `subscribe once with patch` test); the Set iterator is
      // live and deletion of the current entry is safe.
      group.callbacks.forEach((callback) => {
        callback(mutation, state)
      })
    }
  }

  /**
   * Creates the single deep watcher shared by all `$subscribe()` calls with
   * the same flush timing and deep traversal depth.
   */
  function createSubscriptionWatcherGroup(
    flush: SubscriptionFlush,
    deep: boolean | number | undefined
  ): SubscriptionWatcherGroup<S> {
    const group: SubscriptionWatcherGroup<S> = {
      flush,
      stop: noop as WatchStopHandle,
      callbacks: new Set<SubscriptionCallback<S>>(),
      triggerHooks: new Set<(event: DebuggerEvent) => void>(),
      trackHooks: new Set<(event: DebuggerEvent) => void>(),
    }

    // The effective `deep` value is computed in `$subscribe` with the same
    // precedence as the old `assign({}, $subscribeOptions, options)` merge:
    // `true` by default, forwarded as-is when the option is provided (an
    // explicit `false`/depth number/`undefined` keeps Vue's own semantics).
    const watchOptions: WatchOptions = { deep, flush }

    /* istanbul ignore else */
    if (__DEV__) {
      watchOptions.onTrigger = (event) => {
        onSubscriptionTrigger(event)
        group.triggerHooks.forEach((hook) => hook(event))
      }
      watchOptions.onTrack = (event) => {
        group.trackHooks.forEach((hook) => hook(event))
      }
    }

    group.stop = scope.run(() =>
      watch(
        () => pinia.state.value[$id] as UnwrapRef<S>,
        (state) => {
          emitSubscriptionGroup(group, state)
        },
        watchOptions
      )
    )!

    return group
  }

  /**
   * Reproduces the immediate first run of a per-subscription `watch()` with
   * `immediate: true`. The shared watcher itself never runs immediately
   * because it serves a group whose members may join at different times.
   */
  function invokeImmediateSubscription(
    callback: SubscriptionCallback<S>,
    flush: SubscriptionFlush,
    state: UnwrapRef<S>
  ) {
    if (flush === 'sync' ? isSyncListening : isListening) {
      callback(
        {
          storeId: $id,
          type: MutationType.direct,
          events: debuggerEvents as DebuggerEvent,
        },
        state
      )
    }
  }

  /**
   * Helper that wraps function so it can be tracked with $onAction
   * @param fn - action to wrap
   * @param name - name of the action
   */
  const action = <Fn extends _Method>(fn: Fn, name: string = ''): Fn => {
    if (ACTION_MARKER in fn) {
      // we ensure the name is set from the returned function
      ;(fn as unknown as MarkedAction<Fn>)[ACTION_NAME] = name
      return fn
    }

    const wrappedAction = function (this: any) {
      setActivePinia(pinia)
      const args = Array.from(arguments)

      const afterCallbackSet: Set<(resolvedReturn: any) => any> = new Set()
      const onErrorCallbackSet: Set<(error: unknown) => unknown> = new Set()
      function after(callback: _SetType<typeof afterCallbackSet>) {
        afterCallbackSet.add(callback)
      }
      function onError(callback: _SetType<typeof onErrorCallbackSet>) {
        onErrorCallbackSet.add(callback)
      }

      // @ts-expect-error
      triggerSubscriptions(actionSubscriptions, {
        args,
        name: wrappedAction[ACTION_NAME],
        store,
        after,
        onError,
      })

      let ret: unknown
      try {
        ret = fn.apply(this && this.$id === $id ? this : store, args)
        // handle sync errors
      } catch (error) {
        triggerSubscriptions(onErrorCallbackSet, error)
        throw error
      }

      if (ret instanceof Promise) {
        return ret
          .then((value) => {
            triggerSubscriptions(afterCallbackSet, value)
            return value
          })
          .catch((error) => {
            triggerSubscriptions(onErrorCallbackSet, error)
            return Promise.reject(error)
          })
      }

      // trigger after callbacks
      triggerSubscriptions(afterCallbackSet, ret)
      return ret
    } as MarkedAction<Fn>

    wrappedAction[ACTION_MARKER] = true
    wrappedAction[ACTION_NAME] = name // will be set later

    // @ts-expect-error: we are intentionally limiting the returned type to just Fn
    // because all the added properties are internals that are exposed through `$onAction()` only
    return wrappedAction
  }

  const _hmrPayload = /*#__PURE__*/ markRaw({
    actions: {} as Record<string, any>,
    getters: {} as Record<string, Ref>,
    state: [] as string[],
    stateKeys: {} as Record<string, string[]>,
    hotState,
  })

  const partialStore = {
    _p: pinia,
    // _s: scope,
    $id,
    $onAction: addSubscription.bind(null, actionSubscriptions),
    $patch,
    $reset,
    $subscribe(callback, options = {}) {
      // avoid setting up multiple watchers for the same callback
      // https://github.com/vuejs/pinia/issues/3143
      if (subscriptions.has(callback)) {
        if (__DEV__) {
          diagnostics.PINIA_R1007({ id: $id })
        }
        return noop
      }

      // Normalize the watcher configuration that affects traversal and
      // scheduling. Subscriptions sharing the same store, flush timing and
      // deep depth reuse one shared deep watcher.
      const flush: SubscriptionFlush =
        options.flush === 'sync'
          ? 'sync'
          : options.flush === 'post'
            ? 'post'
            : 'pre'
      const deep: boolean | number | undefined =
        'deep' in options ? options.deep : true
      const groupKey = `${flush}:${String(deep)}`

      let group = subscriptionWatchers.get(groupKey)
      if (!group) {
        group = createSubscriptionWatcherGroup(flush, deep)
        subscriptionWatchers.set(groupKey, group)
      }
      const watcherGroup = group

      watcherGroup.callbacks.add(callback)
      /* istanbul ignore else */
      if (__DEV__) {
        if (options.onTrigger) {
          watcherGroup.triggerHooks.add(options.onTrigger)
        }
        if (options.onTrack) {
          watcherGroup.trackHooks.add(options.onTrack)
        }
      }

      const removeSubscription = addSubscription(
        subscriptions,
        callback,
        options.detached,
        () => {
          watcherGroup.callbacks.delete(callback)
          /* istanbul ignore else */
          if (__DEV__) {
            if (options.onTrigger) {
              watcherGroup.triggerHooks.delete(options.onTrigger)
            }
            if (options.onTrack) {
              watcherGroup.trackHooks.delete(options.onTrack)
            }
          }
          // release the shared watcher once the last subscriber leaves so
          // unmount/unsubscribe fully unbind the listening work
          if (watcherGroup.callbacks.size === 0) {
            watcherGroup.stop()
            subscriptionWatchers.delete(groupKey)
          }
        }
      )

      // `immediate` is resolved per subscriber: the shared watcher is created
      // once for the group and its first run only collects dependencies.
      if (options.immediate) {
        invokeImmediateSubscription(
          callback,
          flush,
          pinia.state.value[$id] as UnwrapRef<S>
        )
      }

      return removeSubscription
    },
    $dispose,
  } as _StoreWithState<Id, S, G, A>

  const store: Store<Id, S, G, A> = reactive(
    __DEV__ || (__USE_DEVTOOLS__ && IS_CLIENT)
      ? assign(
          {
            _hmrPayload,
            _customProperties: markRaw(new Set<string>()), // devtools custom properties
          },
          partialStore
          // must be added later
          // setupStore
        )
      : partialStore
  ) as unknown as Store<Id, S, G, A>

  // store the partial store now so the setup of stores can instantiate each other before they are finished without
  // creating infinite loops.
  pinia._s.set($id, store as Store)

  const runWithContext =
    (pinia._a && pinia._a.runWithContext) || fallbackRunWithContext

  // TODO: idea create skipSerialize that marks properties as non serializable and they are skipped
  const setupStore = runWithContext(() =>
    pinia._e.run(() => (scope = effectScope()).run(() => setup({ action }))!)
  )!

  // overwrite existing actions to support $onAction
  for (const key in setupStore) {
    const prop = setupStore[key]

    if ((isRef(prop) && !isComputed(prop)) || isReactive(prop)) {
      // mark it as a piece of state to be serialized
      if (__DEV__ && hot) {
        hotState.value[key] = toRef(setupStore, key)
        // createOptionStore directly sets the state in pinia.state.value so we
        // can just skip that
      } else if (!isOptionsStore) {
        // in setup stores we must hydrate the state and sync pinia state tree with the refs the user just created
        if (initialState && shouldHydrate(prop)) {
          if (isRef(prop)) {
            prop.value = initialState[key as keyof UnwrapRef<S>]
          } else {
            // clear keyed collections to avoid merging during hydration any
            // default values done here rather than mergeReactiveObjects to
            // keep `$patch` merging behavior
            if (prop instanceof Set || prop instanceof Map) {
              prop.clear()
            } else if (Array.isArray(prop)) {
              prop.length = 0
            }
            // probably a reactive object, lets recursively assign.
            // @ts-expect-error: prop is unknown
            mergeReactiveObjects(prop, initialState[key])
          }
        }
        // transfer the ref to the pinia state to keep everything in sync
        pinia.state.value[$id][key] = prop
      }

      /* istanbul ignore else */
      if (__DEV__) {
        _hmrPayload.state.push(key)
        const stateValue = isRef(prop) ? prop.value : prop
        // track plain object keys unless a shallow ref keeps its value as-is
        if (isPlainObject(stateValue) && !(isRef(prop) && isShallow(prop))) {
          _hmrPayload.stateKeys[key] = Object.keys(stateValue)
        }
      }
      // action
    } else if (typeof prop === 'function') {
      const actionValue = __DEV__ && hot ? prop : action(prop as _Method, key)
      // this a hot module replacement store because the hotUpdate method needs
      // to do it with the right context
      // @ts-expect-error
      setupStore[key] = actionValue

      /* istanbul ignore else */
      if (__DEV__) {
        _hmrPayload.actions[key] = prop
      }

      // list actions so they can be used in plugins
      // @ts-expect-error
      optionsForPlugin.actions[key] = prop
    } else if (__DEV__) {
      // add getters for devtools
      if (isComputed(prop)) {
        _hmrPayload.getters[key] = isOptionsStore
          ? // @ts-expect-error
            options.getters[key]
          : prop
        if (IS_CLIENT) {
          const getters: string[] =
            (setupStore._getters as string[]) ||
            // @ts-expect-error: same
            ((setupStore._getters = markRaw([])) as string[])
          getters.push(key)
        }
      }
    }
  }

  // add the state, getters, and action properties
  /* istanbul ignore if */
  assign(store, setupStore)
  // allows retrieving reactive objects with `storeToRefs()`. Must be called after assigning to the reactive object.
  // Make `storeToRefs()` work with `reactive()` #799
  assign(toRaw(store), setupStore)

  // use this instead of a computed with setter to be able to create it anywhere
  // without linking the computed lifespan to wherever the store is first
  // created.
  Object.defineProperty(store, '$state', {
    get: () => (__DEV__ && hot ? hotState.value : pinia.state.value[$id]),
    set: (state) => {
      /* istanbul ignore if */
      if (__DEV__ && hot) {
        throw new Error('cannot set hotState')
      }
      $patch(($state) => {
        // @ts-expect-error: FIXME: shouldn't error?
        assign($state, state)
      })
    },
  })

  // add the hotUpdate before plugins to allow them to override it
  /* istanbul ignore else */
  if (__DEV__) {
    store._hotUpdate = markRaw((newStore) => {
      store._hotUpdating = true

      // remove deleted getters and actions first so a key that becomes
      // another kind of property isn't deleted after being set below
      Object.keys(store._hmrPayload.getters).forEach((key) => {
        if (!(key in newStore._hmrPayload.getters)) {
          // @ts-expect-error: noop if doesn't exist
          delete store[key]
        }
      })

      Object.keys(store._hmrPayload.actions).forEach((key) => {
        if (!(key in newStore._hmrPayload.actions)) {
          // @ts-expect-error: noop if doesn't exist
          delete store[key]
        }
      })

      newStore._hmrPayload.state.forEach((stateKey) => {
        if (stateKey in store.$state) {
          const newStateTarget = newStore.$state[stateKey]
          const oldStateSource = store.$state[stateKey as keyof UnwrapRef<S>]
          const newStoreProperty = toRaw(newStore)[stateKey]
          // shallow refs use the new definition as-is
          if (!(isRef(newStoreProperty) && isShallow(newStoreProperty))) {
            if (
              Object.hasOwn(newStore._hmrPayload.stateKeys, stateKey) &&
              typeof newStateTarget === 'object' &&
              isPlainObject(newStateTarget) &&
              isPlainObject(oldStateSource)
            ) {
              if (isShallow(newStoreProperty)) {
                // keep values that were updated
                for (const key in oldStateSource) {
                  if (
                    Object.hasOwn(oldStateSource, key) &&
                    key in newStateTarget
                  ) {
                    newStateTarget[key] = oldStateSource[key]
                  }
                }
                triggerRef(newStoreProperty)
              } else {
                patchObject(newStateTarget, oldStateSource)
              }

              const oldStateKeys = store._hmrPayload.stateKeys[stateKey]
              if (oldStateKeys) {
                for (const key in oldStateSource) {
                  if (
                    Object.hasOwn(oldStateSource, key) &&
                    !oldStateKeys.includes(key)
                  ) {
                    newStateTarget[key] = oldStateSource[key]
                  }
                }
              }
              // ensure reactivity
              if (isShallow(newStoreProperty)) {
                triggerRef(newStoreProperty)
              }
            } else {
              // transfer the ref
              newStore.$state[stateKey] = oldStateSource
            }
          }
        }
        // patch direct access properties to allow store.stateProperty to work as
        // store.$state.stateProperty
        // @ts-expect-error: any type
        store[stateKey] = toRef(newStore.$state, stateKey)
      })

      // remove deleted state properties
      Object.keys(store.$state).forEach((stateKey) => {
        if (!(stateKey in newStore.$state)) {
          // @ts-expect-error: noop if doesn't exist
          delete store[stateKey]
        }
      })

      // avoid devtools logging this as a mutation
      isListening = false
      isSyncListening = false
      pinia.state.value[$id] = toRef(newStore._hmrPayload, 'hotState')
      isSyncListening = true
      nextTick().then(() => {
        isListening = true
      })

      for (const actionName in newStore._hmrPayload.actions) {
        const actionFn: _Method = newStore[actionName]

        // @ts-expect-error: actionName is a string
        store[actionName] =
          //
          action(actionFn, actionName)
      }

      // TODO: does this work in both setup and option store?
      for (const getterName in newStore._hmrPayload.getters) {
        const getter: _Method = newStore._hmrPayload.getters[getterName]
        const getterValue = isOptionsStore
          ? // special handling of options api
            computed(() => {
              setActivePinia(pinia)
              return getter.call(store, store)
            })
          : getter

        // @ts-expect-error: getterName is a string
        store[getterName] =
          //
          getterValue
      }

      // update the values used in devtools and to allow deleting new properties later on
      store._hmrPayload = newStore._hmrPayload
      store._getters = newStore._getters
      store._hotUpdating = false
    })
  }

  if (__USE_DEVTOOLS__ && IS_CLIENT) {
    const nonEnumerable = {
      writable: true,
      configurable: true,
      // avoid warning on devtools trying to display this property
      enumerable: false,
    }

    // avoid listing internal properties in devtools
    ;(['_p', '_hmrPayload', '_getters', '_customProperties'] as const).forEach(
      (p) => {
        Object.defineProperty(
          store,
          p,
          assign({ value: store[p] }, nonEnumerable)
        )
      }
    )
  }

  // apply all plugins
  pinia._p.forEach((extender) => {
    const extensions = scope.run(() =>
      extender({
        store: store as Store,
        app: pinia._a,
        pinia,
        options: optionsForPlugin,
      })
    )!

    /* istanbul ignore else */
    if (__USE_DEVTOOLS__ && IS_CLIENT) {
      Object.keys(extensions || {}).forEach((key) =>
        store._customProperties.add(key)
      )
    }

    // Check properties that are not properly configured. We check the values
    // as the plugin returned them: once assigned to the store, a `reactive()`
    // value is unwrapped and indistinguishable from a plain object.
    if (__DEV__) {
      for (const key in extensions) {
        const value = (extensions as any)[key]
        // `null` is included (typeof null === 'object'). refs, reactive objects,
        // primitives, functions and markRaw() values are skipped.
        if (
          typeof value === 'object' &&
          !isRef(value) &&
          !isReactive(value) &&
          !value?.__v_skip
        ) {
          diagnostics.PINIA_R1006({ key, id: $id })
        }
      }
    }

    assign(store, extensions)
  })

  if (
    __DEV__ &&
    store.$state &&
    typeof store.$state === 'object' &&
    typeof store.$state.constructor === 'function' &&
    !store.$state.constructor.toString().includes('[native code]')
  ) {
    diagnostics.PINIA_R1003({ id: store.$id })
  }

  // only apply hydrate to option stores with an initial state in pinia
  if (
    initialState &&
    isOptionsStore &&
    (options as DefineStoreOptions<Id, S, G, A>).hydrate
  ) {
    ;(options as DefineStoreOptions<Id, S, G, A>).hydrate!(
      store.$state,
      initialState
    )
  }

  isListening = true
  isSyncListening = true
  return store
}

/**
 * Extract the actions of a store type. Works with both a Setup Store or an
 * Options Store.
 */
export type StoreActions<SS> =
  SS extends Store<string, StateTree, _GettersTree<StateTree>, infer A>
    ? A
    : _ExtractActionsFromSetupStore<SS>

/**
 * Extract the getters of a store type. Works with both a Setup Store or an
 * Options Store.
 */
export type StoreGetters<SS> =
  SS extends Store<string, StateTree, infer G, _ActionsTree>
    ? _StoreWithGetters<G>
    : _ExtractGettersFromSetupStore<SS>

/**
 * Extract the state of a store type. Works with both a Setup Store or an
 * Options Store. Note this unwraps refs.
 */
export type StoreState<SS> =
  SS extends Store<string, infer S, _GettersTree<StateTree>, _ActionsTree>
    ? UnwrapRef<S>
    : _ExtractStateFromSetupStore<SS>

export interface SetupStoreHelpers {
  /**
   * Helper that wraps function so it can be tracked with $onAction when the
   * action is called **within the store**. This helper is rarely needed in
   * applications. It's intended for advanced use cases like Pinia Colada.
   *
   * @param fn - action to wrap
   * @param name - name of the action. Will be picked up by the store at creation
   */
  action: <Fn extends _Method>(fn: Fn, name?: string) => Fn
}

/**
 * Creates a `useStore` function that retrieves the store instance
 *
 * @param id - id of the store (must be unique)
 * @param options - options to define the store
 */
export function defineStore<
  Id extends string,
  S extends StateTree = {},
  G extends _GettersTree<S> = {},
  // cannot extends ActionsTree because we loose the typings
  A /* extends ActionsTree */ = {},
>(
  id: Id,
  options: Omit<DefineStoreOptions<Id, S, G, A>, 'id'>
): StoreDefinition<Id, S, G, A>

/**
 * Creates a `useStore` function that retrieves the store instance
 *
 * @param id - id of the store (must be unique)
 * @param storeSetup - function that defines the store
 * @param options - extra options
 */
export function defineStore<Id extends string, SS>(
  id: Id,
  storeSetup: (helpers: SetupStoreHelpers) => SS,
  options?: DefineSetupStoreOptions<
    Id,
    _ExtractStateFromSetupStore<SS>,
    _ExtractGettersFromSetupStore<SS>,
    _ExtractActionsFromSetupStore<SS>
  >
): SetupStoreDefinition<Id, SS>

// allows unused stores to be tree shaken
/*! #__NO_SIDE_EFFECTS__ */
export function defineStore(
  // TODO: add proper types from above
  id: any,
  setup?: any,
  setupOptions?: any
): StoreDefinition {
  let options:
    | DefineStoreOptions<
        string,
        StateTree,
        _GettersTree<StateTree>,
        _ActionsTree
      >
    | DefineSetupStoreOptions<
        string,
        StateTree,
        _GettersTree<StateTree>,
        _ActionsTree
      >

  const isSetupStore = typeof setup === 'function'
  // the option store setup will contain the actual options in this case
  options = isSetupStore ? setupOptions : setup

  function useStore(pinia?: Pinia | null, hot?: StoreGeneric): StoreGeneric {
    const hasContext = hasInjectionContext()
    pinia =
      // in test mode, ignore the argument provided as we can always retrieve a
      // pinia instance with getActivePinia()
      (__TEST__ && activePinia && activePinia._testing ? null : pinia) ||
      (hasContext ? inject(piniaSymbol, null) : null)
    if (pinia) setActivePinia(pinia)

    if (__DEV__ && !activePinia) {
      throw new Error(
        `[🍍]: "getActivePinia()" was called but there was no active Pinia. Are you trying to use a store before calling "app.use(pinia)"?\n` +
          `See https://pinia.vuejs.org/core-concepts/outside-component-usage.html for help.\n` +
          `This will fail in production.`
      )
    }

    pinia = activePinia!

    if (!pinia._s.has(id)) {
      // creating the store registers it in `pinia._s`
      if (isSetupStore) {
        createSetupStore(id, setup, options, pinia)
      } else {
        createOptionsStore(id, options as any, pinia)
      }

      /* istanbul ignore else */
      if (__DEV__) {
        // @ts-expect-error: not the right inferred type
        useStore._pinia = pinia
      }
    }

    const store: StoreGeneric = pinia._s.get(id)!

    if (__DEV__ && hot) {
      const hotId = '__hot:' + id
      const newStore = isSetupStore
        ? createSetupStore(hotId, setup, options, pinia, true)
        : createOptionsStore(hotId, assign({}, options) as any, pinia, true)

      hot._hotUpdate(newStore)

      // cleanup the state properties and the store from the cache
      delete pinia.state.value[hotId]
      pinia._s.delete(hotId)
    }

    if (__DEV__ && IS_CLIENT) {
      const currentInstance = getCurrentInstance()
      // save stores in instances to access them devtools
      if (
        currentInstance &&
        currentInstance.proxy &&
        // avoid adding stores that are just built for hot module replacement
        !hot
      ) {
        const vm = currentInstance.proxy
        const cache = '_pStores' in vm ? vm._pStores! : (vm._pStores = {})
        cache[id] = store
      }
    }

    // StoreGeneric cannot be casted towards Store
    return store as any
  }

  useStore.$id = id

  return useStore
}

/**
 * Return type of `defineStore()` with a setup function.
 * - `Id` is a string literal of the store's name
 * - `SS` is the return type of the setup function
 * @see {@link StoreDefinition}
 */
export interface SetupStoreDefinition<
  Id extends string,
  SS,
> extends StoreDefinition<
  Id,
  _ExtractStateFromSetupStore<SS>,
  _ExtractGettersFromSetupStore<SS>,
  _ExtractActionsFromSetupStore<SS>
> {}
