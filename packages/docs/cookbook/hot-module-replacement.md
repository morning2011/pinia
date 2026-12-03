# HMR (Hot Module Replacement)

<!-- <RuleKitLink /> -->

Pinia supports Hot Module replacement so you can edit your stores and interact with them directly in your app without reloading the page, allowing you to keep the existing state, add, or even remove state, actions, and getters.

At the moment, only [Vite](https://vite.dev/guide/api-hmr.html#hmr-api) is officially supported but any bundler implementing the `import.meta.hot` spec should work (e.g. [webpack](https://webpack.js.org/api/module-variables/#importmetawebpackhot) seems to use `import.meta.webpackHot` instead of `import.meta.hot`).
You need to add this snippet of code next to any store declaration. Let's say you have three stores: `auth.js`, `cart.js`, and `chat.js`, you will have to add (and adapt) this after the creation of the _store definition_:

```js
// auth.js
import { defineStore, acceptHMRUpdate } from 'pinia'

export const useAuth = defineStore('auth', {
  // options...
})

// make sure to pass the right store definition, `useAuth` in this case.
if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useAuth, import.meta.hot))
}
```

## Multiple stores in one module

A single module can export several store definitions (multiple named
`defineStore()` calls, and even an inline `export default defineStore(...)`).
The accept handler is module-wide: when the module is updated, every store
exported by the new module that is already in use is hot-updated in place, so
a single `acceptHMRUpdate()` registration covers all of them:

```js
// stores/shop.js
import { defineStore, acceptHMRUpdate } from 'pinia'

export const useCart = defineStore('cart', { /* ... */ })
export const useCheckout = defineStore('checkout', { /* ... */ })

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useCart, import.meta.hot))
}
```

Registering `acceptHMRUpdate()` once per store (as the automatic registration
does) is also supported: all the callbacks receive the same updated module and
each store is updated independently.

If you change the `id` of a store, Pinia cannot migrate the existing store
instance to the new id in place: it reports the `PINIA_R1005` diagnostic and
calls `import.meta.hot.invalidate()`, which performs a full page reload. This
only happens for the store whose id actually changed; sibling stores keep
hot-updating without a reload.

## Automatic HMR registration with Nuxt

When using [`@pinia/nuxt`](https://pinia.vuejs.org/ssr/nuxt.html), HMR
registration is injected automatically in development for every
`defineStore()` found in files inside your `rootDir` — including modules that
declare several stores, an inline `export default defineStore(...)`, and stores
using Nuxt's auto-imported `defineStore` (no explicit import from `pinia`).
You only need the manual snippet above if a file already contains an explicit
`acceptHMRUpdate()` registration, in which case the automatic plugin leaves it
untouched.
