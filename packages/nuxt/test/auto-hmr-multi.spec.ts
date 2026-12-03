import { describe, expect, it } from 'vitest'
import { parseAst } from 'vite'
import { autoRegisterHMRPlugin } from '../src/auto-hmr-plugin'

function transform(code: string, id = '/app/stores/multi.js') {
  const plugin = autoRegisterHMRPlugin('/app')
  return plugin.transform.call(
    { parse: parseAst } as ThisParameterType<typeof plugin.transform>,
    code,
    id
  )
}

function transformCode(code: string, id = '/app/stores/multi.js'): string {
  const result = transform(code, id)
  expect(result).not.toBeUndefined()
  const out = typeof result === 'string' ? result : result?.code
  expect(typeof out).toBe('string')
  // the generated code must always be parsable (use the same language as id)
  const lang: 'js' | 'ts' = /\.[cm]?tsx?$/.test(id.split('?')[0]) ? 'ts' : 'js'
  expect(() => parseAst(out!, { lang })).not.toThrow()
  return out!
}

describe('automatic store HMR with multiple stores', () => {
  it('registers every separate store declaration in one module', () => {
    const code = [
      'const useAuth = defineStore("auth", {})',
      'const useCart = defineStore("cart", {})',
      'const useChat = defineStore("chat", {})',
    ].join('\n')

    const out = transformCode(code)

    expect(out).toContain("import { acceptHMRUpdate } from 'pinia'")
    expect(out).toContain(
      'import.meta.hot.accept(acceptHMRUpdate(useAuth, import.meta.hot))'
    )
    expect(out).toContain(
      'import.meta.hot.accept(acceptHMRUpdate(useCart, import.meta.hot))'
    )
    expect(out).toContain(
      'import.meta.hot.accept(acceptHMRUpdate(useChat, import.meta.hot))'
    )
    // all registrations share a single hot block
    expect(out.match(/if \(import\.meta\.hot\) \{/g)).toHaveLength(1)
  })

  it('registers every declarator of a single variable statement', () => {
    const code =
      'export const useA = defineStore("a", {}), useB = defineStore("b", {})'

    const out = transformCode(code)

    expect(out).toContain(
      'import.meta.hot.accept(acceptHMRUpdate(useA, import.meta.hot))'
    )
    expect(out).toContain(
      'import.meta.hot.accept(acceptHMRUpdate(useB, import.meta.hot))'
    )
    // the original declaration is preserved
    expect(out).toContain(code)
  })

  it('registers named and inline default stores together', () => {
    const code = [
      'import { defineStore } from "pinia"',
      'export const useNamed = defineStore("named", {})',
      'export default defineStore("default-id", {})',
    ].join('\n')

    const out = transformCode(code)

    expect(out).toContain(
      'import.meta.hot.accept(acceptHMRUpdate(useNamed, import.meta.hot))'
    )
    // the inline default export is rewritten to a named binding and registered
    expect(out).toMatch(
      /const __piniaDefaultStore = defineStore\("default-id", \{\}\)/
    )
    expect(out).toContain('export default __piniaDefaultStore;')
    expect(out).toContain(
      'import.meta.hot.accept(acceptHMRUpdate(__piniaDefaultStore, import.meta.hot))'
    )
    // the default export is still present (now via the generated footer)
    expect(out).toMatch(/export default __piniaDefaultStore;/)
  })

  it('registers a module that only has an inline default store', () => {
    const code =
      'export default defineStore("only-default", { state: () => ({}) })'

    const out = transformCode(code)

    expect(out).toContain(
      'const __piniaDefaultStore = defineStore("only-default"'
    )
    expect(out).toContain('export default __piniaDefaultStore;')
    expect(out).toContain(
      'import.meta.hot.accept(acceptHMRUpdate(__piniaDefaultStore, import.meta.hot))'
    )
    // no `export default defineStore(...)` expression remains unbound
    expect(out).not.toContain('export default defineStore')
  })

  it('does not duplicate registration for `export default useCounter`', () => {
    const code = [
      'const useCounter = defineStore("counter", {})',
      'export default useCounter',
    ].join('\n')

    const out = transformCode(code)

    expect(out).toContain(
      'import.meta.hot.accept(acceptHMRUpdate(useCounter, import.meta.hot))'
    )
    expect(out).not.toContain('__piniaDefaultStore')
    expect(
      out.match(
        /import\.meta\.hot\.accept\(acceptHMRUpdate\(useCounter, import\.meta\.hot\)\)/g
      )
    ).toHaveLength(1)
  })

  it('supports auto-imported defineStore without an import statement', () => {
    // Nuxt auto-imports defineStore from the pinia runtime composables, so the
    // source never imports it explicitly.
    const code = [
      'const useAutoA = defineStore("auto-a", {})',
      'export const useAutoB = defineStore("auto-b", {})',
      'export default defineStore("auto-default", {})',
    ].join('\n')

    const out = transformCode(code)

    expect(out).toContain(
      'import.meta.hot.accept(acceptHMRUpdate(useAutoA, import.meta.hot))'
    )
    expect(out).toContain(
      'import.meta.hot.accept(acceptHMRUpdate(useAutoB, import.meta.hot))'
    )
    expect(out).toContain(
      'import.meta.hot.accept(acceptHMRUpdate(__piniaDefaultStore, import.meta.hot))'
    )
    // the plugin still adds the acceptHMRUpdate import itself
    expect(out).toContain("import { acceptHMRUpdate } from 'pinia'")
  })

  it('keeps the synthetic default name unique when it is already used', () => {
    const code = [
      'const __piniaDefaultStore = defineStore("taken", {})',
      'export default defineStore("fresh", {})',
    ].join('\n')

    const out = transformCode(code)

    expect(out).toContain(
      'const __piniaDefaultStore2 = defineStore("fresh", {})'
    )
    expect(out).toContain('export default __piniaDefaultStore2;')
    expect(out).toContain(
      'acceptHMRUpdate(__piniaDefaultStore2, import.meta.hot)'
    )
    // the user's own store keeps its registration too
    expect(out).toContain(
      'acceptHMRUpdate(__piniaDefaultStore, import.meta.hot)'
    )
  })

  it('ignores non-store and destructured declarations in a mixed module', () => {
    const code = [
      'export const helper = (x) => x + 1',
      'const { useDestructured } = defineStore("destructured", {})',
      'const useReal = defineStore("real", {})',
    ].join('\n')

    const out = transformCode(code)

    expect(out).toContain(
      'import.meta.hot.accept(acceptHMRUpdate(useReal, import.meta.hot))'
    )
    // the destructured store is not registered (its declaration is kept)
    expect(out).not.toContain('acceptHMRUpdate(useDestructured')
    expect(out).toContain('const { useDestructured } = defineStore')
  })

  it('leaves files with explicit HMR registration untouched', () => {
    const code = [
      'import { acceptHMRUpdate, defineStore } from "pinia"',
      'const useA = defineStore("a", {})',
      'const useB = defineStore("b", {})',
      'if (import.meta.hot) {',
      '  import.meta.hot.accept(acceptHMRUpdate(useA, import.meta.hot))',
      '}',
    ].join('\n')

    expect(transform(code)).toBeUndefined()
  })

  it('parses TypeScript store files with type annotations', () => {
    const code = [
      'const useTsA = defineStore("ts-a", {',
      '  state: () => ({ n: 0 as number }),',
      '})',
      'export default defineStore("ts-default", {})',
    ].join('\n')

    const out = transformCode(code, '/app/stores/multi.ts')

    expect(out).toContain(
      'import.meta.hot.accept(acceptHMRUpdate(useTsA, import.meta.hot))'
    )
    expect(out).toContain(
      'import.meta.hot.accept(acceptHMRUpdate(__piniaDefaultStore, import.meta.hot))'
    )
    expect(out).toContain(
      'const __piniaDefaultStore = defineStore("ts-default"'
    )
  })

  it('only transforms files inside the app root', () => {
    const code = 'const useA = defineStore("a", {})'
    expect(transform(code, '/other/stores/a.js')).toBeUndefined()
    expect(transform(code, '\x00virtual:pinia')).toBeUndefined()
  })
})
