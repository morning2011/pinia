import { describe, it, expect, beforeEach } from 'vitest'
import { createPinia, defineStore, setActivePinia } from '../src'
import { mockWarn } from './vitest-mock-warn'
import {
  captureStoreCallLocation,
  checkDuplicateStoreDefinition,
} from '../src/storeDefinitions'

describe('duplicate store definition diagnostic (PINIA_R1009)', () => {
  mockWarn()

  beforeEach(() => {
    setActivePinia(createPinia())
  })

  // The registry functions carry the actual detection logic and are tested
  // directly. The useStore() integration is additionally guarded by
  // `!__TEST__`, so end-to-end emission is covered here through the registry.

  it('warns when two different setup definitions collide on the same id', () => {
    const pinia = createPinia()
    const location = captureStoreCallLocation()
    const otherLocation = location.replace(/:\d+:\d+$/, ':42:1')

    checkDuplicateStoreDefinition(pinia, 'dup', () => ({ n: 1 }), location)
    checkDuplicateStoreDefinition(pinia, 'dup', () => ({ n: 2 }), otherLocation)

    expect('PINIA_R1009').toHaveBeenWarnedTimes(1)
    expect('dup').toHaveBeenWarned()
  })

  it('warns when two different option definitions collide on the same id', () => {
    const pinia = createPinia()
    const location = captureStoreCallLocation()
    const otherLocation = location.replace(/:\d+:\d+$/, ':43:1')

    checkDuplicateStoreDefinition(
      pinia,
      'dup-opt',
      { state: () => ({ n: 1 }) },
      location
    )
    checkDuplicateStoreDefinition(
      pinia,
      'dup-opt',
      { state: () => ({ n: 2 }) },
      otherLocation
    )

    expect('PINIA_R1009').toHaveBeenWarnedTimes(1)
  })

  it('warns when a setup definition and an option definition collide', () => {
    const pinia = createPinia()
    const location = captureStoreCallLocation()
    const otherLocation = location.replace(/:\d+:\d+$/, ':44:1')

    checkDuplicateStoreDefinition(
      pinia,
      'mixed',
      { state: () => ({ n: 1 }) },
      location
    )
    checkDuplicateStoreDefinition(
      pinia,
      'mixed',
      () => ({ n: 2 }),
      otherLocation
    )

    expect('PINIA_R1009').toHaveBeenWarnedTimes(1)
  })

  it('includes both conflicting call sites in the diagnostic sources', () => {
    const pinia = createPinia()
    const location = captureStoreCallLocation()
    const otherLocation = location.replace(/:\d+:\d+$/, ':45:1')

    checkDuplicateStoreDefinition(pinia, 'with-sources', () => ({}), location)
    checkDuplicateStoreDefinition(
      pinia,
      'with-sources',
      () => ({}),
      otherLocation
    )

    expect('PINIA_R1009').toHaveBeenWarned()
    expect(location).toHaveBeenWarned()
    expect(otherLocation).toHaveBeenWarned()
    expect('sources:').toHaveBeenWarned()
  })

  it('does not warn when the same definition is reused', () => {
    const pinia = createPinia()
    const location = captureStoreCallLocation()
    const setup = () => ({ n: 1 })

    checkDuplicateStoreDefinition(pinia, 'reused', setup, location)
    checkDuplicateStoreDefinition(pinia, 'reused', setup, location)
    checkDuplicateStoreDefinition(pinia, 'reused', setup, location)

    expect('PINIA_R1009').not.toHaveBeenWarned()
  })

  it('does not warn when the same definition is used on a fresh Pinia instance', () => {
    const piniaA = createPinia()
    const piniaB = createPinia()
    const location = captureStoreCallLocation()
    const setup = () => ({ n: 1 })

    checkDuplicateStoreDefinition(piniaA, 'across-pinia', setup, location)
    checkDuplicateStoreDefinition(piniaB, 'across-pinia', setup, location)

    expect('PINIA_R1009').not.toHaveBeenWarned()
  })

  it('keeps separate registries per Pinia instance (SSR per-request isolation)', () => {
    const piniaA = createPinia()
    const piniaB = createPinia()
    const location = captureStoreCallLocation()
    const otherLocation = location.replace(/:\d+:\d+$/, ':46:1')

    // different definitions on different pinias never meet
    checkDuplicateStoreDefinition(piniaA, 'per-request', () => ({}), location)
    checkDuplicateStoreDefinition(
      piniaB,
      'per-request',
      () => ({}),
      otherLocation
    )
    expect('PINIA_R1009').not.toHaveBeenWarned()

    // the same pair on one pinia does collide
    checkDuplicateStoreDefinition(
      piniaA,
      'per-request',
      () => ({}),
      otherLocation
    )
    expect('PINIA_R1009').toHaveBeenWarnedTimes(1)
  })

  it('does not warn when a re-evaluated module hits the same call site', () => {
    const pinia = createPinia()
    const location = captureStoreCallLocation()
    const settledIdentity = () => ({ n: 3 })

    // a re-evaluated module produces fresh definition identities but its
    // useStore() call keeps the exact same file:line:column location
    checkDuplicateStoreDefinition(pinia, 're-evaluated', () => ({}), location)
    checkDuplicateStoreDefinition(pinia, 're-evaluated', () => ({}), location)
    checkDuplicateStoreDefinition(
      pinia,
      're-evaluated',
      settledIdentity,
      location
    )
    expect('PINIA_R1009').not.toHaveBeenWarned()

    // once the module settled, its newest identity can be reused normally
    checkDuplicateStoreDefinition(
      pinia,
      're-evaluated',
      settledIdentity,
      location
    )
    expect('PINIA_R1009').not.toHaveBeenWarned()
  })

  it('warns every time a different definition hits a different call site', () => {
    const pinia = createPinia()
    const location = captureStoreCallLocation()

    checkDuplicateStoreDefinition(pinia, 'noisy', () => ({}), location)
    checkDuplicateStoreDefinition(
      pinia,
      'noisy',
      () => ({}),
      location.replace(/:\d+:\d+$/, ':47:1')
    )
    checkDuplicateStoreDefinition(
      pinia,
      'noisy',
      () => ({}),
      location.replace(/:\d+:\d+$/, ':48:1')
    )

    expect('PINIA_R1009').toHaveBeenWarnedTimes(2)
  })

  it('stays silent when stack traces are unavailable', () => {
    const pinia = createPinia()

    // captureStoreCallLocation() returns an empty string on engines without
    // usable stack traces; the registry must then never report a conflict
    checkDuplicateStoreDefinition(pinia, 'no-stack-a', () => ({}), '')
    checkDuplicateStoreDefinition(pinia, 'no-stack-a', () => ({}), '')

    expect('PINIA_R1009').not.toHaveBeenWarned()
  })

  it('captures the user call location rather than internal frames', () => {
    const location = captureStoreCallLocation()

    expect(location).toContain('storeDefinitions.spec.ts')
    expect(location).toMatch(/:\d+:\d+$/)
  })

  it('stays silent through useStore() in test runs (testing integration guard)', () => {
    const useFirst = defineStore('guarded', () => ({ n: 1 }))
    const useSecond = defineStore('guarded', () => ({ n: 2 }))

    useFirst()
    useSecond()

    expect('PINIA_R1009').not.toHaveBeenWarned()
  })

  it('does not warn on testing pinia instances', () => {
    const pinia = createPinia()
    pinia._testing = true
    setActivePinia(pinia)

    const useFirst = defineStore('testing', () => ({ n: 1 }))
    const useSecond = defineStore('testing', () => ({ n: 2 }))

    useFirst()
    useSecond()

    expect('PINIA_R1009').not.toHaveBeenWarned()
  })

  it('does not warn for HMR temp stores with a __hot: id', () => {
    const useStore = defineStore('hmr-target', () => ({ n: 1 }))
    const store = useStore()

    // simulates acceptHMRUpdate(): the hot replacement store is created with
    // the __hot: prefix and the existing store is passed as the hot argument
    const useHot = defineStore('__hot:hmr-target', () => ({ n: 2 }))
    useHot(null, store)

    expect('PINIA_R1009').not.toHaveBeenWarned()
  })
})
