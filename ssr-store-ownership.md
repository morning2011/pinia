# SSR 下 Pinia 状态归属分析：两次 store 读取是否始终属于同一个页面

> 报告文件：`ssr-store-ownership.md`
> 分析对象：本仓库（Pinia monorepo）工作区提交 `990d5a1`；`packages/pinia` 版本 **4.1.0**（`packages/pinia/package.json:3`），`packages/nuxt` 版本 1.0.3；实测依赖 Vue 3.5.41、`@vue/server-renderer` 3.5.41（pnpm lockfile 安装）。
> 验证方式：通读状态查找与渲染集成源码，并用仓库 vitest 配置对 `packages/pinia/src` 做了确定性并发交错复现（结果见第 7 节），另跑通既有 `packages/pinia/__tests__/ssr.spec.ts`（14/14 通过）。

## 场景界定

题设"两个页面请求共用前端渲染进程，每个请求都创建了自己的状态管理实例"对应 **SSR 服务端单个 Node 进程并发处理多个页面请求**的模型：请求 R_A、R_B 各自 `createPinia()` 得到 P_A、P_B（各自独立的 `_s` store 注册表与 `state` 状态树），但 Pinia 的模块级查找全局 `activePinia` 是进程内单例，被所有请求共享。

（若"渲染进程"指浏览器里两个标签页/文档共用的渲染进程，则每个文档拥有独立 JS realm 与独立的 Pinia 单例，跨页面不存在这个全局竞争；本报告的结论与约定针对仓库 SSR 集成所实现的"同进程、每请求一实例"模型——这也正是题目中"请求""渲染开始/结束"所指的路径。浏览器侧的影响见第 9 节。）

业务流程的形态：一段跨组件业务操作先 `useUserStore()` 读取当前用户，`await` 数据返回后再 `usePreferencesStore()` 取购物偏好。团队的问题是：**这两次读取是否始终归属同一个页面（同一个请求的 Pinia 实例）？**

---

## 1. 结论（直接回答）

**不保证。** 在并发交错时序下，第二次读取可能解析到另一个页面的 Pinia 实例，两次读取因此分属两个页面；随后的业务写入会落进另一个请求的状态树，并可能被序列化进对方页面的 payload；在 Nuxt 集成下，若另一页面刚好渲染结束并执行清理，第二次读取还可能直接抛错（dev）或使请求 500（prod）。

机理一句话：Pinia 的查找是 **"Vue 注入上下文优先，进程级模块全局 `activePinia` 兜底"** 的两级结构。

- 第一次读取发生在组件 `setup()` 的**同步调用栈**内，`inject(piniaSymbol)` 能把它精确绑定到本请求的 P_A；
- `await` 之后调用栈脱离 setup/渲染上下文，第二次**无参** `usePreferencesStore()` 没有注入上下文可用，只能读取模块级单变量 `activePinia`；
- 这个全局是**整个进程所有请求共享的"最后写入者"**，会被另一个页面的 `app.use(pinia)`、setup 中的 store 调用、action、getter 以及 Nuxt 的 `app:rendered` 清理钩子反复改写。

仓库自带的诊断 `PINIA_R1004` 已明确承认这一风险（`packages/pinia/src/diagnostics.ts:28-31`）：

> **why:** `Pinia instance not found in context. This falls back to the global activePinia, which exposes you to cross-request pollution on the server.`
> **fix:** `"useStore()" is a composable and follows the same rules: call it at the top of setup() (or another composable), or pass the pinia instance explicitly when used outside of a component.`

第 7 节的实测在本仓库源码上完整观测到：A 的第一次读取 `context=true` 且属主 === P_A；await 后第二次读取 `context=false` 且属主 === **P_B**；A 写入的 preferences 落在 `P_B.state` 中，A、B 两次拿到的是同一个 preferences store 实例。

---

## 2. 状态查找代码走查

### 2.1 进程级全局 `activePinia`

`packages/pinia/src/rootStore.ts:23-36`：

```ts
/**
 * setActivePinia must be called to handle SSR at the top of functions like
 * `fetch`, `setup`, `serverPrefetch` and others
 */
export let activePinia: Pinia | undefined

/**
 * Sets or unsets the active pinia. Used in SSR and internally when calling
 * actions and getters
 */
// @ts-expect-error: cannot constrain the type of the return
export const setActivePinia: _SetActivePinia = (pinia) => (activePinia = pinia)
```

注释把 SSR 正确性寄托在"在 `fetch`/`setup`/`serverPrefetch` 等函数**顶部**调用"——即依赖调用点仍处于能命中注入或刚被设置的位置；Pinia **没有**为每个请求提供独立的全局槽位。

`getActivePinia`（`rootStore.ts:47-58`）：

```ts
export const getActivePinia = __DEV__
  ? (): Pinia | undefined => {
      const pinia = hasInjectionContext() && inject(piniaSymbol)

      if (!pinia && !IS_CLIENT) {
        diagnostics.PINIA_R1004({}, { method: 'error' })
      }

      return pinia || activePinia
    }
  : (): Pinia | undefined =>
      (hasInjectionContext() && inject(piniaSymbol)) || activePinia
```

即：**有注入上下文时取 app provide 的 pinia（每个请求的 app 不同）；否则回退模块全局。** `IS_CLIENT` 只是 `typeof window !== 'undefined'`（`packages/pinia/src/env.ts:1`），服务端为 false，因此 R1004 诊断在服务端触发。

### 2.2 `useStore` 的三级解析顺序

所有 store 读取的最终入口是 `defineStore` 返回的 `useStore`（`packages/pinia/src/store.ts:930-947`）：

```ts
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
    ...
  }
  const store: StoreGeneric = pinia._s.get(id)!
  ...
}
```

解析优先级：

1. **显式传入的 `pinia` 参数**（唯一例外：`createTestingPinia()` 的 `_testing` 活动实例会接管，`store.ts:935`）；
2. 当前 Vue 注入上下文中的 `piniaSymbol`；
3. 模块全局 `activePinia`（第 947 行无条件采用）。

随后 store 从**最终解析出的那个 pinia** 的注册表 `pinia._s: Map<string, StoreGeneric>` 创建/取回（`store.ts:949-964`）。解析选中哪个 pinia，store 就属于哪个页面；之后对 store 的读写、`$patch`、订阅与序列化全部进入那个请求的 `pinia.state.value`。

注意第 937 行的同步副作用：只要第 1/2 级解析到 pinia，就会 `setActivePinia(pinia)` 改写全局。在同一次调用内，set（937 行）与读回（947 行）之间没有 `await`，不存在自竞争；但在并发服务器上，**任何页面的任何一次 store 调用都会把进程全局指针抢过去**。

### 2.3 全局指针的全部写入点（"最后写入者赢"）

| 写入点 | 代码位置 | 时机 |
|---|---|---|
| `install(app)` 内 `setActivePinia(pinia)` | `packages/pinia/src/createPinia.ts:26` | 每个请求 `app.use(pinia)` |
| `useStore` 解析到参数/注入实例后 | `packages/pinia/src/store.ts:937` | 每次 store 查找 |
| 被包装 action 执行的同步瞬间 | `packages/pinia/src/store.ts:379-380` | 每次 action 调用；Promise 续体（`:410-419`）**不重设** |
| Options Store getter computed 求值 | `packages/pinia/src/store.ts:192-205`（关键 `:194`）；HMR 路径 `:725` | getter 被读取时 |
| Nuxt 插件 setup 显式设置 | `packages/nuxt/src/runtime/plugin.ts:11` | 每请求插件执行 |
| Nuxt `app:rendered` 清理 | `packages/nuxt/src/runtime/plugin.ts:29` | 每请求渲染结束，置 `undefined` |
| 用户/测试直接调用 | 导出的 `setActivePinia`（`index.ts:5`） | 任意时刻 |

### 2.4 实例隔离本身是成立的——但被全局兜底绕过

`createPinia()` 每次都新建独立的 `effectScope`、`state = ref({})` 和 `_s = new Map()`（`createPinia.ts:11-53`）；`rootStore.ts:72-73` 的接口注释写明 "Every application must own its own pinia to be able to create stores"。

也就是说，P_A 与 P_B 的状态树和 store 注册表物理隔离，B 的代码不会直接碰到 P_A 的数据。串页只发生在**查找阶段把 `useXStore()` 解析到了错误的实例**：一旦 `pinia = activePinia(P_B)`，拿到的就是 P_B 的 store，后续一切操作都作用于 P_B。

> **版本细节（本仓库 v4.1.0）**：store 实例上不再有公开的 `$pinia` 字段；属主引用是内部字段 `store._p`（`store.ts:443-449` 的 `partialStore = { _p: pinia, $id, $onAction, $patch, $reset, ... }`，类型见 `types.ts` 中 `StoreProperties._p`，标注 `@internal`）。组件代理上的 `this.$pinia` 仍然有效，来自 `app.config.globalProperties.$pinia = pinia`（`createPinia.ts:29`；类型声明 `src/globalExtensions.ts:11-13`；`mapHelpers.ts` 全部以 `useStore(this.$pinia)` 形式使用）。因此约定中应在**请求边界持有 pinia**，而不是从 store 上反取。

---

## 3. 渲染集成代码如何接入

### 3.1 原生 Vue SSR：请求级工厂

仓库 SSR 测试的标准夹具就是"每渲染一个 app 就新建一个 pinia"（`packages/pinia/__tests__/ssr.spec.ts:40-48`）：

```ts
function createMyApp(MyApp: Component = App) {
  const app = createSSRApp(MyApp)
  const pinia = createPinia()
  app.use(pinia)
  return { app, pinia }
}
```

`'keeps apps separated'`（`ssr.spec.ts:50-70`）与 `'can use a different store'`（`:135-157`）证明两个 app/pinia 状态互不串扰，但调度方式是**顺序**的：

```ts
expect(await renderToString(a1)).toMatchInlineSnapshot(...)
expect(await renderToString(a2)).toMatchInlineSnapshot(...)
```

A 完整渲染结束后才开始 B，不存在"A 挂在 await 上、B 插入执行"的交错。**仓库现有 SSR 测试没有覆盖题设的交错时序**，这正是该缺陷没有被测试拦住的原因。

官方文档给出的边界规则：

- `packages/docs/ssr/index.md:12`：只要在 `setup`、getters、actions 的**顶部**调用 `useStore()` 即可 SSR 开箱即用，"pinia knows what application is running inside of `setup`"；
- `packages/docs/ssr/index.md:24-42`（"Using the store outside of `setup()`"）：路由守卫等 setup 之外的位置，必须把安装给 app 的那个 `pinia` 显式传给 `useStore(pinia)`；
- `packages/docs/ssr/index.md:44-52`：Options API 的 `serverPrefetch()` 中使用 `useStore(this.$pinia)`；
- `packages/docs/ssr/index.md:54-64`：`<script setup>` 示例先在 setup 中 `const store = useStore()` 捕获引用，再在 `onServerPrefetch(async () => { await store.fetchData() })` 中使用——安全点正是 **store 引用在 setup 同步段已取得**；
- `packages/docs/core-concepts/outside-component-usage.md:64-67` 对 SSR 的原话："When dealing with Server Side Rendering, you will have to pass the `pinia` instance to `useStore()`. This prevents pinia from sharing global state between different application instances."

### 3.2 Vue 注入上下文的存活窗口（Vue 3.5.41 运行时实测语义）

Pinia 的注入查找依赖 Vue 的当前实例 / 当前 app 上下文：

- `hasInjectionContext()` 实现为 `!!(getCurrentInstance() || currentApp)`，其中 `getCurrentInstance = () => currentInstance || currentRenderingInstance`；
- `currentInstance` 只在 `setup()` **同步执行期间**置位：`setupStatefulComponent` 中 `const reset = setCurrentInstance(instance); const setupResult = callWithErrorHandling(setup, ...); ...; reset();`——setup 函数一旦返回（即使返回 Promise），同步窗口立即结束；
- `currentRenderingInstance` 只在渲染函数 / `renderComponentRoot` 求值期间置位；
- `app.runWithContext(fn)` 靠临时设置 `currentApp` 工作，但其 `finally { currentApp = lastApp }` 在 `fn()` 返回时执行；对 async 函数而言，`fn()` 在第一个 `await` 挂起时就返回 Promise，**所以 `runWithContext` 包不住 await 之后的续体**（第 7 节实验 4 实测 `after await: context=false`）；
- `@vue/server-renderer` 执行 `onServerPrefetch` 的路径是 `Promise.resolve(res).then(() => Promise.all(prefetches.map((p) => p.call(instance.proxy))))`（`@vue/server-renderer@3.5.41/dist/server-renderer.cjs.js:428-435`）：回调运行在微任务链中、调用时未设置当前实例。因此**直接在 `onServerPrefetch` 回调体内、await 之后才第一次 `useStore()` 同样没有注入上下文**——文档要求在 setup 里先捕获 store。

所以：**注入上下文是一个同步调用栈窗口，不跨 `await`、不跨微任务续体、不跨定时器与普通回调。** 题设第二次读取恰好落在窗口之外。

### 3.3 Nuxt 集成：每请求实例 + 结束时清空全局

`packages/nuxt/src/runtime/plugin.ts:6-32`：

```ts
const plugin: Plugin<{ pinia: Pinia }> = defineNuxtPlugin({
  name: 'pinia',
  setup(nuxtApp) {
    const pinia = createPinia()                       // 每个 Nuxt app；SSR 下即每个请求
    nuxtApp.vueApp.use(pinia)
    setActivePinia(pinia)                             // 写进程全局

    if (nuxtApp.payload && nuxtApp.payload.pinia) {
      pinia.state.value = nuxtApp.payload.pinia as any
    }

    return { provide: { pinia } }                     // -> nuxtApp.$pinia / usePinia()
  },
  hooks: {
    'app:rendered'() {
      const nuxtApp = useNuxtApp()
      nuxtApp.payload.pinia = toRaw(nuxtApp.$pinia as Pinia).state.value
      // clear up the reference to pinia on server to avoid holding onto the variable
      setActivePinia(undefined)                       // 请求渲染结束：清空进程全局
    },
  },
})
```

`packages/nuxt/src/runtime/composables.ts:5` 提供 `export const usePinia = () => useNuxtApp().$pinia as Pinia`，并由 `packages/nuxt/src/module.ts:66-71` 加入自动导入；插件在 `module.ts:59-62` 注册。模块还把 runtime 目录加入 `build.transpile`、把 `pinia` 加入 `optimizeDeps.exclude`，注释明确写着 "avoids having multiple copies of pinia"（`module.ts:46-51`）——这保证服务端只有**一个** pinia 模块副本，于是 `activePinia` 模块单例确实被所有请求共享（多副本只会制造多个互不可见的全局，问题形态不同但同样不安全）。

`packages/docs/ssr/nuxt.md:68-82` 同样提醒：在 setup 或 "injection aware context" 之外（导航守卫、其他 store、Nuxt 中间件等）使用 store 时，要把 `pinia` 实例传给 `useStore()`。

---

## 4. 针对题设时序的判定

业务流程的关键形态：

```ts
async function businessOperation() {
  const user = useUserStore()          // 读取①：同步段，位于页面 A 的 setup 调用栈 → 注入 P_A
  const u = await fetchUser()          // 挂起；A 的同步调用栈展开，Vue 上下文失效
  const prefs = usePreferencesStore()  // 读取②：await 续体，无注入上下文 → 全局兜底
  ...
}
```

并发时间线（`▸` 标注进程全局 `activePinia` 的取值；该变量全进程唯一）：

```
请求 A（页面 A）                                  请求 B（另一页面）
───────────────────────────────                  ───────────────────────────────
A setup 同步执行
  useUserStore() 注入 → P_A
  ▸ activePinia = P_A
  业务流程在 await 上挂起 ……
                                                  B 请求开始：createPinia() = P_B
                                                  app.use(P_B) → install
                                                    ▸ activePinia = P_B
                                                      (createPinia.ts:26)
                                                  B setup：useXStore() 注入 → P_B
                                                    ▸ activePinia = P_B
                                                      (store.ts:937)
                                                  B 的 action/getter 执行
                                                    ▸ activePinia = P_B
                                                      (store.ts:380 / :194)
                                                  B 渲染结束（Nuxt app:rendered）
                                                    ▸ activePinia = undefined
                                                      (plugin.ts:29)
A 的数据返回，续体执行读取②
  hasInjectionContext() === false
  usePreferencesStore() 无参数
  → 采用 activePinia：
      · B 尚未结束，或原生 SSR（无清理钩子）：= P_B
          → preferences store 在 P_B._s 中创建/取回 → 静默串页
      · Nuxt 下 B 已结束并清理：              = undefined
          → dev 抛 "no active Pinia"；prod 抛 TypeError → 请求 500
```

因此对团队问题的回答：

1. **两次读取不"始终"属于同一个页面。** 读取①由注入上下文保证属于 A；读取②的归属取决于它执行瞬间进程全局指向谁，而该值由任意并发请求的开始/结束决定，不受 A 控制。
2. **三种结局**（均经第 7 节实验实测）：
   - **静默串页（最危险）**：读取②解析到 P_B。A 的偏好读取/写入作用于 B 的 store；Nuxt 会在 `app:rendered` 把 `P_B.state` 写入 B 的 `payload.pinia`（`plugin.ts:27`），原生 SSR 则由应用自行序列化 `pinia.state.value`（`docs/ssr/index.md:79-85`）。结果是 A 的业务拿到/改写 B 的购物偏好，B 的页面可能渲染 A 的数据——跨请求数据错乱乃至泄露。
   - **全局被清空导致失败**：Nuxt 下另一页面（或时序交错中任何一次 `app:rendered`）把全局置 `undefined`。dev 构建由 `store.ts:939-945` 抛出带指引的错误；生产构建中 `__DEV__` 守卫被编译移除，执行到 `pinia._s.has(id)`（`store.ts:947-949`）对 `undefined` 取 `_s`，抛出 `TypeError: Cannot read properties of undefined (reading '_s')`，在 SSR 请求中表现为渲染失败/500（已用 `__DEV__=false` 等效条件实测）。
   - **碰巧正确**：两请求严格串行，或交错期间没有改写全局，读取②仍落在 P_A。这是调度巧合而非契约；仓库现有分离测试恰好只覆盖串行情形。

---

## 5. 什么情况下仍可依赖请求上下文

可以依赖注入上下文（无参 `useXStore()` 精确命中本请求 pinia）的充要条件，是调用处于 Vue 为当前请求组件维护的**同步上下文窗口**内：

| 调用位置 | 上下文来源 | 跨 `await` 后仍有效？ |
|---|---|---|
| 组件 `setup()` 函数体顶层，及其**同步调用**的 composable / 普通函数 | `currentInstance`（setup 同步执行窗口） | 否，首个 await 挂起即关闭 |
| 渲染函数、`ssrRender`、渲染期间求值的 computed / options getter | `currentRenderingInstance` | 否（getter 求值本身同步；Pinia 还在 getter 内用闭包 pinia 重申全局，`store.ts:194`） |
| setup 中调用的 store action 的**同步前缀** | action 包装器 `setActivePinia(闭包 pinia)`（`store.ts:380`） | 否；Promise 续体不重设 |
| `app.runWithContext(fn)` 的**同步段** | 临时 `currentApp` | 否；async 回调首次 await 时 finally 已恢复（实测 false） |
| `onServerPrefetch` / `serverPrefetch` 回调体 | 无实例上下文（SSR 渲染器在微任务链中 `call(proxy)`） | 否；官方模式是 setup 顶部先捕获 store |
| 路由守卫、Nuxt 中间件、独立服务函数、`.then` 续体、定时器 | 通常无上下文 | 否——必须显式传 pinia |
| 浏览器 SPA 任意位置 | 唯一 pinia 在应用启动时安装一次，全局恒指该实例 | 是，但这是单例架构的结果，不是请求上下文机制 |

---

## 6. 另一页面开始/结束渲染具体改变哪些取值

共享的可变查找状态只有模块级 `activePinia` 指针，以及由它间接决定的 store 解析结果：

| 另一页面 B 的事件 | 代码动作 | `activePinia` | 对 A 挂起续体中无参读取②的影响 |
|---|---|---|---|
| B 请求 `createPinia()` | 新建 P_B（`createPinia.ts:10`） | 不变（构造不写全局） | 无直接影响 |
| B `app.use(P_B)` / Nuxt `vueApp.use(pinia)` | install 内 `setActivePinia(P_B)`（`createPinia.ts:26`；`plugin.ts:10-11`） | P_A → **P_B** | 读取②解析到 P_B |
| B setup 中 `useXStore()` | 注入命中后 `setActivePinia(P_B)`（`store.ts:936-937`） | P_B（重申） | store 在 P_B 注册表创建/取回 |
| B 的 action 调用 / getter 求值 | `setActivePinia(P_B)`（`store.ts:380` / `:194`） | P_B | 同上 |
| B 渲染结束（Nuxt `app:rendered`） | 序列化 `P_B.state` 后 `setActivePinia(undefined)`（`plugin.ts:27-29`） | P_B → **undefined** | dev 抛 no-active-Pinia；prod `TypeError: reading '_s'` → 请求失败 |
| B 渲染结束（原生 SSR，无清理钩子） | 仓库内无重置 | 保持 **P_B**（或最后断言者） | 读取②静默落入 P_B → 串页 |
| A 自己的显式/注入查找 | `useStore(P_A)` 等会 `setActivePinia(P_A)`（`store.ts:937`） | 可能被改回 P_A | 只保护该次调用；A 后续无参查找仍可能再被 B 抢走 |

**不会被另一页面改变的取值**（实例隔离依然成立）：

- P_A 自己的 `_s` 注册表与 `state` 树；
- A 在 await 前已捕获的 store 引用及其方法/状态（对象始终挂在 P_A 上）；
- A 的 app `provide(piniaSymbol)` 中的 P_A、A 组件实例的注入结果；
- 每个请求各自输出的 HTML / payload。

因此故障本质是**查找解析被全局指针带偏**，而非 Pinia 实例间共享了数据；解析一旦选错实例，后续读写全部作用于错误的状态树。

---

## 7. 实测复现（对本仓库源码）

用 vitest（Node 环境、`__DEV__=true`、直接导入 `packages/pinia/src`）构造确定性夹具：两个 SSR app 各持一个 `createPinia()`；页面 setup 同步启动"读 user → 经 deferred gate 挂起 → await 后读 preferences"的流程；用 gate 精确安排 A 挂起期间插入 B 的 `renderToString`，再释放 A。断言全部通过（临时验证文件已删除，结论可按下方片段复现）。实际输出：

```text
--- Scenario 1: unsafe (no pinia arg after await), concurrent interleaving ---
A rendered: <div data-page="A">user-A</div> ; activePinia === piniaA: true
B rendered: <div data-page="B">user-B</div> ; activePinia === piniaB: true
A first read: context=true owner===piniaA: true
A second read after await: context=false
A second read owner === piniaA: false
A second read owner === piniaB: true  <-- cross-page
piniaA has 'preferences' store: false; state: null
piniaB preferences state: {"theme":"prefs-A"}
After B continuation: piniaB preferences.theme = prefs-B
A's captured prefs store is piniaB's: true (same store instance across pages)

--- Scenario 2: page D finishes and runs the Nuxt app:rendered cleanup ---
after D rendered hook: getActivePinia() = undefined
C second read error (dev build): [🍍]: "getActivePinia()" was called but there
  was no active Pinia. Are you trying to use a store before calling "app.use(pinia)"?

--- Scenario 3: convention (capture pinia at entry, pass to every lookup) ---
E second read owner === piniaE: true
F second read owner === piniaF: true
piniaE preferences: {"theme":"prefs-E"}
piniaF preferences: {"theme":"prefs-F"}

--- Scenario 4: app.runWithContext around an async flow ---
inside runWithContext synchronous prefix: context=true; after await: context=false
```

以 `__DEV__=false` 等效生产条件运行"全局已清空后无参查找"，实测：

```text
PROD-LOOKUP-THREW: TypeError: Cannot read properties of undefined (reading '_s')
```

最小复现核心：

```ts
const useUserStore = defineStore('user', { state: () => ({ name: '' }) })
const usePreferencesStore = defineStore('preferences', { state: () => ({ theme: 'default' }) })

async function flowA(gate: Promise<void>, report: any) {
  const user = useUserStore()                    // setup 同步段：注入 → P_A
  report.firstOwner = (user as any)._p
  await gate                                     // 期间插入 B 的渲染（全局→P_B；Nuxt 结束时→undefined）
  report.afterAwaitContext = hasInjectionContext()
  const prefs = usePreferencesStore()             // 无参：全局兜底 → 实测解析到 P_B
  report.secondOwner = (prefs as any)._p
  prefs.theme = 'prefs-A'                        // 写入落在 P_B.state.preferences
}
```

对照实验中把第二次读取改为 `usePreferencesStore(ownerPinia)`（owner 在边界捕获），即使经历 B 的交错与 `setActivePinia(undefined)` 清理，E/F 两条流程的属主仍分别为 P_E/P_F，状态各自正确。

基线验证：`pnpm exec vitest run packages/pinia/__tests__/ssr.spec.ts` → **Test Files 1 passed，Tests 14 passed**（既有 SSR 测试在当前依赖下全绿，但不含交错并发用例）。

---

## 8. 能保证归属的调用约定

### 8.1 主约定：请求边界捕获 pinia，业务链路显式透传，每次查找都带参数

> **任何跨越 `await` 或离开组件同步栈的跨组件/跨层业务操作，都必须接收"本请求的 Pinia 实例"作为显式参数（或绑定该实例的请求上下文对象）；操作内部及其调用的子流程、store action 中，每一次 `useXStore()` 都写成 `useXStore(pinia)`。**

归属由 `useStore` 解析的第一优先级（显式参数，`store.ts:935`）保证，与 `activePinia` 的瞬时值、Vue 上下文是否存在、其他请求如何交错都无关。

题设场景的推荐写法：

```ts
// src/services/account.ts
import type { Pinia } from 'pinia'
import { useUserStore } from '~/stores/user'
import { usePreferencesStore } from '~/stores/preferences'

export async function loadUserAndPreferences(pinia: Pinia) {
  // 读取①：显式归属
  const userStore = useUserStore(pinia)

  // 等待当前用户；无论 await 多久、期间其他请求如何交错
  const user = await fetchCurrentUser()
  userStore.$patch(user)

  // 读取②：同一个 pinia —— 两次读取必然属于同一页面
  const preferencesStore = usePreferencesStore(pinia)
  await preferencesStore.fetchShoppingPreferences()

  return { user: userStore.$state, preferences: preferencesStore.$state }
}
```

调用点在请求边界取得 pinia 并下传：

```ts
// 原生 Vue SSR 请求处理器：每请求一次
const pinia = createPinia()
const app = createSSRApp(App)
app.use(pinia)
await router.push(url)
await loadUserAndPreferences(pinia)   // 同一个请求实例贯穿业务链路
const html = await renderToString(app)
// 序列化 pinia.state.value
```

```vue
<!-- Nuxt：在 setup / 插件 / 中间件边界用 usePinia() 取请求实例 -->
<script setup>
const pinia = usePinia() // useNuxtApp().$pinia（packages/nuxt/src/runtime/composables.ts:5）
const result = await loadUserAndPreferences(pinia)
</script>
```

Options API 组件内可用 `this.$pinia`（组件代理属性，源自 `createPinia.ts:29` 的 globalProperties）。

### 8.2 轻量变体：在第一个 await 之前预取全部 store 引用

不改签名时，把所有 store 查找前移到同步段，之后只使用已捕获引用：

```ts
async function loadUserAndPreferences() {
  const userStore = useUserStore()              // 两次查找都在 setup 同步栈内完成
  const preferencesStore = usePreferencesStore()
  await userStore.fetchCurrentUser()
  await preferencesStore.fetchShoppingPreferences()
}
```

附加条件：(a) 该函数必须从组件 setup 的同步段启动；(b) 被调用的 action/子函数在各自 `await` 之后不得再做无参 `useXStore()`（action 包装器只在调用瞬间重申全局，`store.ts:380`，续体不受保护）。对复杂链路，**8.1 的显式透传是唯一在任意交错时序下可证明成立的约定**；8.2 适合局部可控流程。

### 8.3 明确不可依赖的做法

- ❌ 靠 `getActivePinia()` / 无参 `useXStore()` 跨 `await` 保持归属——进程级最后写入者；
- ❌ 用 `app.runWithContext(async () => { … })` 包裹异步流程——上下文不跨 await（实测）；
- ❌ 在 `onServerPrefetch` 回调体内、await 之后才第一次查找 store；应在 setup 顶部捕获或显式传 pinia；
- ❌ 把 Nuxt 的 `setActivePinia(undefined)` 或任何一次 `setActivePinia` 当作请求隔离机制——它们改的是同一进程变量，清理还可能抹掉并发中另一请求刚设置的指针；
- ❌ 从 `store.$pinia` 反取属主（本仓库 v4 中 store 无此公开字段；内部 `store._p` 属 `@internal`）——pinia 在请求边界持有与传递；
- ❌ 为了"让无参写法在服务端安全"而引入 `AsyncLocalStorage` 后误以为 Pinia 会读取它：Pinia 当前不读 ALS，`als.run(pinia, …)` 不改变 `useStore` 解析，仍需封装查找层或显式传参。官方文档与 R1004 的 fix 指引给出的方向就是显式传 pinia（`diagnostics.ts:30`）。

### 8.4 落地检查清单

1. SSR 入口保证每请求 `createPinia()` 且只安装一次（Nuxt 由模块插件完成，勿在应用层另建共享单例）；
2. 全量梳理"async 函数中 await 之后的 `useXStore()`"与"action 内 await 后的跨 store 查找"，改为显式传 pinia 或提前捕获；
3. 跨组件业务层统一签名 `(pinia: Pinia, …)` 或 `({ pinia })` 请求上下文，由页面/插件/中间件边界注入；
4. 增加并发交错回归测试（两个 deferred gate 交错两个 `renderToString` 或业务流程），断言 A 的第二次查找 `=== P_A`、A 的写入只进入 `P_A.state`（第 7 节夹具可直接产品化）；
5. 把服务端日志中的 `PINIA_R1004` 与 "no active Pinia" 作为约定违规的信号纳入监控/CI。

---

## 9. 采用该约定对浏览器原有用法的影响

**兼容性结论：行为不变，是安全的超集写法。**

浏览器 SPA 中 Pinia 在应用启动时 `createPinia()` 一次、`app.use(pinia)` 一次，整个文档生命周期只有一个 Pinia 实例；客户端路由切换、组件重挂载都不会创建新实例。因此：

- 原有 setup 顶层无参 `useUserStore()` 等写法**继续有效，无需改动**；
- 约定要求的 `useUserStore(pinia)` 在浏览器传入的就是唯一实例，命中同一个 `_s` 缓存 store，与无参调用返回同一对象；
- "await 前捕获 store 引用"本就是浏览器常见模式，语义无变化；
- SSR 状态序列化与客户端 hydration 流程不受影响：服务端仍按请求 pinia 的 `state.value` 输出 payload（Nuxt `plugin.ts:27`；原生方案见 `docs/ssr/index.md:66-106`），客户端仍以单一 pinia 水合。

**工程代价与注意点：**

1. **改动面集中在服务端会执行的异步业务层**：跨组件服务、组合式函数、部分 action 需要增加 pinia 透传参数；纯组件 setup 内的顶层调用不必动。建议把约定范围限定为"跨 await、跨组件边界的业务操作"，避免全量重构。
2. **测试不受损**：`createTestingPinia()` 以 `activePinia._testing` 让 `useStore` 忽略显式参数（`store.ts:935`），传 pinia 不会绕过 mock；多 pinia 实例的测试则需显式传参或正确 `setActivePinia`（仓库 setup 已在每个用例前 `setActivePinia(undefined)`，`packages/pinia/__tests__/vitest-setup.ts`）。
3. **同构代码统一风格**：一份业务代码同时跑浏览器与 SSR 时，显式 pinia 风格两边都安全——浏览器边界传应用单例，Nuxt 边界用 `usePinia()`，原生 SSR 用请求工厂实例。
4. **可观测性提升**：约定覆盖后，服务端不应再出现 R1004 跨请求污染诊断与 no-active-Pinia 抛错；这类问题从"偶发串数据 / 偶发 500"转变为评审与并发测试可拦截的明确约束。
5. **不要把服务端的 per-request 模型误搬到浏览器**：若在浏览器里为每个路由/页面新建 pinia 并透传，会破坏原有全局 store 注册表的跨组件、跨路由缓存与状态共享语义。约定的本质是"把**当前唯一（浏览器）或当前请求（SSR）的那个 pinia** 显式传递"，而不是在浏览器制造多实例。

---

## 10. 依据索引

- 查找与全局：`packages/pinia/src/rootStore.ts:23-58`（`activePinia`、`setActivePinia`、`getActivePinia`、`piniaSymbol`）；`packages/pinia/src/store.ts:930-996`（`useStore` 解析）；`store.ts:192-205`（options getter 重申）；`store.ts:372-419`（action 包装与 Promise 链）；`store.ts:443-449`（`partialStore._p` 属主）。
- 实例创建/安装/销毁：`packages/pinia/src/createPinia.ts:10-79`；诊断目录：`packages/pinia/src/diagnostics.ts:28-31`（PINIA_R1004）。
- SSR 测试与文档：`packages/pinia/__tests__/ssr.spec.ts:40-70, 200-205`；`packages/docs/ssr/index.md:12-106`；`packages/docs/core-concepts/outside-component-usage.md:64-67`；`packages/docs/ssr/nuxt.md:68-82`。
- Nuxt 集成：`packages/nuxt/src/runtime/plugin.ts:6-32`；`packages/nuxt/src/runtime/composables.ts:5`；`packages/nuxt/src/module.ts:46-71`。
- Vue 运行时（node_modules 实测版本）：`@vue/runtime-core@3.5.41` 的 `hasInjectionContext` / `getCurrentInstance` / `setupStatefulComponent` / `app.runWithContext`；`@vue/server-renderer@3.5.41/dist/server-renderer.cjs.js:428-435` 的 prefetch 调度。
