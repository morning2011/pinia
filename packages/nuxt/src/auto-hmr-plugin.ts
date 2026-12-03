import type { VitePlugin } from '@nuxt/schema'

/**
 * The synthetic binding used when a module uses an inline
 * `export default defineStore(...)`. The default export expression is
 * rewritten into a named constant so it can be passed to
 * `acceptHMRUpdate()`, and the default export is restored afterwards.
 */
const DEFAULT_STORE_BINDING = '__piniaDefaultStore'

interface StoreRegistration {
  /** Name of the in-scope store definition binding. */
  name: string
}

interface SourceEdit {
  start: number
  end: number
  replacement: string
}

/**
 * Unwraps TypeScript expression wrappers (`as`, `satisfies`, `!`) so a
 * `defineStore()` call wrapped in one of them is still detected.
 */
function unwrapTypeExpression(node: any): any {
  while (
    node &&
    (node.type === 'TSAsExpression' ||
      node.type === 'TSSatisfiesExpression' ||
      node.type === 'TSNonNullExpression')
  ) {
    node = node.expression
  }
  return node
}

/**
 * Returns true when `node` is a direct `defineStore(...)` call. The
 * identifier name is matched rather than the imported binding so stores
 * relying on Nuxt/Vite auto-imports (where `defineStore` is not imported)
 * are handled exactly like explicitly imported ones.
 */
function isDefineStoreCall(node: any): boolean {
  const call = unwrapTypeExpression(node)
  return (
    call?.type === 'CallExpression' &&
    call.callee?.type === 'Identifier' &&
    call.callee.name === 'defineStore'
  )
}

/**
 * Collects every identifier bound at the top level of the module. Used to
 * pick a synthetic name for an inline default store that cannot collide
 * with an existing binding.
 */
function collectTopLevelBindingNames(ast: any): Set<string> {
  const names = new Set<string>()

  const visitPattern = (pattern: any) => {
    if (!pattern) return
    if (pattern.type === 'Identifier') {
      names.add(pattern.name)
    } else if (pattern.type === 'ObjectPattern') {
      for (const property of pattern.properties) {
        if (property.type === 'Property') {
          visitPattern(property.value)
        } else if (property.type === 'RestElement') {
          visitPattern(property.argument)
        }
      }
    } else if (pattern.type === 'ArrayPattern') {
      for (const element of pattern.elements) visitPattern(element)
    } else if (pattern.type === 'AssignmentPattern') {
      visitPattern(pattern.left)
    }
  }

  for (const node of ast.body ?? []) {
    if (node.type === 'VariableDeclaration') {
      for (const declaration of node.declarations) {
        visitPattern(declaration.id)
      }
    } else if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'ClassDeclaration'
    ) {
      if (node.id?.type === 'Identifier') names.add(node.id.name)
    } else if (node.type === 'ImportDeclaration') {
      for (const specifier of node.specifiers ?? []) {
        if (specifier.local?.type === 'Identifier')
          names.add(specifier.local.name)
      }
    } else if (
      node.type === 'ExportNamedDeclaration' &&
      node.declaration?.type === 'VariableDeclaration'
    ) {
      for (const declaration of node.declaration.declarations) {
        visitPattern(declaration.id)
      }
    } else if (
      node.type === 'ExportNamedDeclaration' &&
      (node.declaration?.type === 'FunctionDeclaration' ||
        node.declaration?.type === 'ClassDeclaration') &&
      node.declaration.id?.type === 'Identifier'
    ) {
      names.add(node.declaration.id.name)
    }
  }

  return names
}

/**
 * Finds every store definition declared in a module and returns the names of
 * the bindings that should be registered for HMR, in source order.
 *
 * Handles:
 * - `const useA = defineStore(...)` and `export const useA = ...`
 * - several declarators in one statement (`const useA = ..., useB = ...`)
 * - several separate store declarations in the same module
 * - inline `export default defineStore(...)` (rewritten to a named binding)
 * - `export default useCounter` where `useCounter` is a local store
 * - auto-imported `defineStore` (no import statement in the source)
 *
 * Destructured declarations (`const { useCounter } = defineStore(...)`) are
 * ignored, matching the manual registration requirement.
 */
function findStoreRegistrations(
  code: string,
  ast: any
): {
  registrations: StoreRegistration[]
  edits: SourceEdit[]
  defaultBinding?: string
} {
  const registrations: StoreRegistration[] = []
  const edits: SourceEdit[] = []
  const knownNames = new Set<string>()
  const topLevelNames = collectTopLevelBindingNames(ast)

  const addRegistration = (name: string) => {
    if (!knownNames.has(name)) {
      knownNames.add(name)
      registrations.push({ name })
    }
  }

  let defaultBinding: string | undefined

  const collectFromVariableDeclaration = (declaration: any) => {
    for (const declarator of declaration.declarations ?? []) {
      // only direct identifier bindings can be referenced in the injected
      // HMR code; destructured stores keep the explicit registration path
      if (
        declarator.id?.type === 'Identifier' &&
        isDefineStoreCall(declarator.init)
      ) {
        addRegistration(declarator.id.name)
      }
    }
  }

  for (const node of ast.body ?? []) {
    if (node.type === 'VariableDeclaration') {
      collectFromVariableDeclaration(node)
    } else if (node.type === 'ExportNamedDeclaration') {
      if (node.declaration?.type === 'VariableDeclaration') {
        collectFromVariableDeclaration(node.declaration)
      }
      // `export { useA, useB }` re-exports bindings already collected from the
      // top-level variable declarations above.
    } else if (node.type === 'ExportDefaultDeclaration') {
      const declaration = unwrapTypeExpression(node.declaration)

      if (isDefineStoreCall(declaration)) {
        // Inline default store: rewrite `export default` into a named
        // constant so the definition can be registered, then restore the
        // default export in the generated footer.
        let binding = DEFAULT_STORE_BINDING
        let suffix = 2
        while (topLevelNames.has(binding) || knownNames.has(binding)) {
          binding = `${DEFAULT_STORE_BINDING}${suffix++}`
        }
        defaultBinding = binding
        topLevelNames.add(binding)
        addRegistration(binding)

        const keywordEnd = node.start + 'export default'.length
        if (code.slice(node.start, keywordEnd) === 'export default') {
          edits.push({
            start: node.start,
            end: keywordEnd,
            replacement: `const ${binding} =`,
          })
        }
      } else if (
        node.declaration?.type === 'Identifier' &&
        knownNames.has(node.declaration.name)
      ) {
        // `export default useCounter` pointing at a local store declaration:
        // it is already registered under its own binding name.
        addRegistration(node.declaration.name)
      }
    }
  }

  return { registrations, edits, defaultBinding }
}

export function autoRegisterHMRPlugin(rootDir: string) {
  return {
    name: 'pinia:auto-hmr-registration',

    transform(code, id) {
      if (id.startsWith('\x00')) return
      if (!id.startsWith(rootDir)) return
      if (!code.includes('defineStore') || code.includes('acceptHMRUpdate')) {
        return
      }

      // Parse TypeScript store files with the TS parser while keeping the
      // default JS behavior for plain `.js` sources and the unit-test harness.
      const filePath = id.split('?')[0]
      const lang = /\.[cm]?tsx?$/.test(filePath) ? 'ts' : 'js'
      const ast = this.parse(code, { lang })

      const { registrations, edits, defaultBinding } = findStoreRegistrations(
        code,
        ast
      )

      if (registrations.length === 0) {
        return
      }

      // apply source rewrites (inline default export), rightmost first
      let transformedCode = code
      for (const edit of edits.sort((a, b) => b.start - a.start)) {
        transformedCode =
          transformedCode.slice(0, edit.start) +
          edit.replacement +
          transformedCode.slice(edit.end)
      }

      const footerLines: string[] = []
      if (defaultBinding) {
        footerLines.push(`export default ${defaultBinding};`)
      }
      footerLines.push('if (import.meta.hot) {')
      for (const { name } of registrations) {
        footerLines.push(
          `  import.meta.hot.accept(acceptHMRUpdate(${name}, import.meta.hot))`
        )
      }
      footerLines.push('}')

      // append HMR code
      return {
        code: [
          `import { acceptHMRUpdate } from 'pinia'`,
          transformedCode.replace(/\s*$/, ''),
          footerLines.join('\n'),
        ].join('\n'),
      }
    },
  } satisfies VitePlugin
}
