# Hydration 与 Setup Store 内 Watch 的时序问题分析与修复方案

> 分析对象：`task/112` 分支基线提交 `f9b05de`（`docs(testing): preserve getter types in mockedStore (#3234)`），
> 该提交的 `packages/pinia/src/store.ts` 与上游 `vuejs/pinia` 的 `v4` 分支 HEAD（2026-12-03）**逐字节一致**；
> `packages/pinia/package.json` 版本为 `4.1.0`，`peerDependencies.vue` 为 `^3.5.11`，本地实际运行 Vue `3.5.41`。
>
> 文中 `store.ts:行号` 若未特别说明，均指基线 `f9b05de` 的行号；修复后工作区的行号会标注「工作区」。
> 修复已在当前工作区实现并通过验证（改动文件见文末「落地状态」），本文同时是该修复的设计说明与证据清单。

---

## 1. 结论（TL;DR）

1. **时序事实**：Setup Store 的创建过程中，用户 `setup()` 先执行——其中的 `watch()` / `watchEffect()` 监听此时已经注册并订阅了 setup 内创建的 ref/reactive；Pinia **之后**才在属性遍历循环里把 `pinia.state.value[id]` 中的服务端状态写回这些 ref/reactive（`store.ts:512-514` 运行 setup，`store.ts:526-547` 执行注水写入）。
2. **误报机制**：注水写入对这些“刚注册”的 watcher 而言就是一次普通响应式变更：
   - `flush: 'sync'` 的 watch 会在注水写入的**同一同步调用栈**内立即回调；
   - 默认 `flush: 'pre'` 的 watch 作业被 Vue 调度器排队，在 `createSetupStore` 返回后的微任务中回调，参数为 `(服务端值, setup 默认值)`（例如 `(42, 0)`）；
   - `watchEffect` 会先以默认值立即执行一次，再以注水值重跑一次（`[0] → [42]`）。
   于是注水被用户侧监听误判成“用户修改”，触发持久化、跨 store 同步、埋点等副作用，且 `oldValue` 是 setup 默认值而非服务端值。
3. **Pinia 自带闸门管不到用户 watch**：`isListening / isSyncListening` 只被 Pinia 自己的 `$subscribe` watcher 回调读取（`store.ts:470`），在 store 创建结束时才置 `true`（`store.ts:825-826`）；用户在 setup 里调用的是 Vue 的 `watch`，Pinia 没有任何包裹或闸门。
4. **约束**：修复必须同时保住三条既有语义——`skipHydrate()` 标记对象完全不被写入（`store.ts:119-144, 528`）；Map/Set/Array 注水前先 `clear()/length=0` 再合并的“替换而非并集”语义（`store.ts:532-543`，#3162/#3179/#3198 确立）；选项式 store 通过 `toRefs(pinia.state.value[id])` 直接采纳状态树、根本不走 setup-store 注水分支（`store.ts:177-181, 526`），以及选项式 `hydrate` 钩子（`store.ts:813-823`）。
5. **修复方案（已实现并验证）**：在 setup 返回后、属性遍历循环前，把**当前 store effect scope 内所有带 scheduler 的 ReactiveEffect**（即 `watch`/`watchEffect` 效果）的 `scheduler` 临时替换为 no-op，循环结束后在 `finally` 中恢复。注水期间的通知因此被直接丢弃（不会排队、不会回调），循环结束后所有真实用户变更照常触发。写入逻辑、`skipHydrate` 闸门、清空/合并逻辑、选项式路径全部原样保留。
6. **残留与未覆盖**：由于注水对应的 watch 作业被整体丢弃，watcher 内部记录的 `oldValue` 基线不会推进——注水后**第一次真实变更**的回调里 `oldValue` 仍是 setup 默认值（实测注水到 `42` 后首次置 `10`，回调收到 `(10, 0)`，第二次起链式正确 `(11, 10)`）。此外未做真实 Nuxt/浏览器端到端验证、未开启 `__USE_DEVTOOLS__` 验证、未覆盖 Vue 版本矩阵；该改动改变了上游当前“注水也会触发 watch”的既定行为（维护者在 vuejs/pinia#2859 中明确认为该触发“for correctness”），合入上游需要设计/评审（见第 7、9 节）。

---

## 2. 复现：实际代码与运行证据

### 2.1 最小复现（与 Nuxt 客户端插件同一顺序）

在 `useStore()` 之前预置 `pinia.state.value.main`，等价于 Nuxt 插件 `packages/nuxt/src/runtime/plugin.ts:13-15` 在 app 挂载前执行的 `pinia.state.value = nuxtApp.payload.pinia`：

```ts
const pinia = createPinia()
setActivePinia(pinia)
pinia.state.value.main = { count: 42, name: 'server' }   // 服务端 payload

const preSpy = vi.fn()
const syncSpy = vi.fn()
const effectCalls: number[] = []

const useMain = defineStore('main', () => {
  const count = ref(0)                                   // setup 默认值
  const name = ref('default')
  watch(count, (n, o) => preSpy(n, o))                   // 默认 flush:'pre'
  watch(count, (n, o) => syncSpy(n, o), { flush: 'sync' })
  watchEffect(() => effectCalls.push(count.value))
  return { count, name }
})

const store = useMain()                                  // 时序发生点
```

在**未修改的基线 `store.ts`** 上实测（临时复现 spec，运行后已删除；结论由保留的回归测试 `packages/pinia/__tests__/hydration-watch-order.spec.ts` 固化）：

```text
sync calls immediately after useStore: [ [ 42, 0 ] ]      // sync watch 同步误报
pre calls before nextTick: 0
pre calls after flush: [ [ 42, 0 ] ]                       // pre watch 微任务后误报
effect calls: [ [ 0 ], [ 42 ] ]                           // watchEffect 先默认后注水
```

即：监听先注册、服务端状态后写入，写入被三类监听全部观测到，且旧值是 setup 默认值 `0`。

### 2.2 回归测试的对照实验

新增 `packages/pinia/__tests__/hydration-watch-order.spec.ts`（6 个用例）：

| 用例 | 断言要点 | 基线 `f9b05de` | 工作区修复 |
|---|---|---|---|
| `does not notify setup watchers when server state is hydrated` | sync/pre/watchEffect 注水期均不触发；`double` 计算属性仍得到 `84`；真实 `store.count = 10` 后三类监听均触发 | **失败**：`expected "vi.fn()" to not be called at all, but actually been called 1 times`（sync 用例先炸） | ✅ 6/6 通过 |
| `silences multi-source watchers across several hydrated keys` | 跨 `a/b` 两个键的 getter watch 注水期不触发，真实变更后触发且参数正确 | **失败**（同上） | ✅ |
| `keeps skipHydrate properties untouched and their watchers reactive` | 标记的 Map 保持空默认；注水不触发；真实 `set` 触发 | 通过（语义本就独立） | ✅ |
| `preserves clear-and-replace semantics for collections during hydration` | Set/Map/Array/嵌套集合全部“替换”为服务端值 | 通过 | ✅ |
| `does not change option store hydration (state tree adoption)` | 选项式 store 直接得到 `42/'server'`，写回状态树 | 通过 | ✅ |
| `still delivers $subscribe mutations after store creation` | 创建后注册的 `$subscribe` 不收注水事件、真实 `n=2` 收到 `direct` | 通过 | ✅ |

对照方法：`git stash push -- packages/pinia/src/store.ts` 后跑该 spec，恰好前 2 个时序用例失败、后 4 个语义用例通过；`git stash pop` 恢复修复后 6/6 通过。这证明：(a) 测试确实捕获该时序缺陷；(b) 三条受保护语义在基线与修复下行为一致。

### 2.3 真实 SSR → 客户端注水链路（临时 E2E，已删除）

用 `@vue/server-renderer` 的 `renderToString` 渲染含该 store 的 SSR 应用，得到 `<div><span id="count">1</span><button id="inc">+</button></div>`；构造 plain payload `{ e2e: { count: 1 } }`；新建 client pinia 并执行 `clientPinia.state.value = payload`（逐字对应 Nuxt 插件），在 happy-dom 中用 Vue 的 `hydrate(app, container)` 注水。修复后实测（控制台日志与断言）：

```text
client spy calls after hydration: []
```

随后 `useClient(clientPinia).inc()` 并冲刷微任务，测试断言 `clientSpy` 被调用恰好 1 次且首个参数为 `2`（该 watch 与 6.2 同一机制，第二个参数 old 为 setup 默认值 `0`）。另一个 `createApp().mount()` + 真实按钮 `click()` 变体同样“注水期 0 调用、点击后回调首参 `2` 且 DOM 文本变 `2`”；该 mount 变体在基线上失败（注水即误报）。happy-dom 下 `hydrate` 对服务端按钮的事件接线有一条 `Invalid HostVNode type` 的脚手架告警，因此交互段改用直接驱动 store 与独立 mount 用例验证；这不影响 Pinia 调用链结论。

---

## 3. 时序在调用链中的影响（逐跳分析）

### 3.1 状态从哪里进入

- **Nuxt（生产 SSR 场景）**：服务端在 `app:rendered` 钩子把状态树挂到 payload：`nuxtApp.payload.pinia = toRaw(nuxtApp.$pinia).state.value`（`packages/nuxt/src/runtime/plugin.ts:25-30`）；客户端 Pinia 插件在 `setup(nuxtApp)` 中、任何组件 setup 建 store 之前执行 `pinia.state.value = nuxtApp.payload.pinia`（`packages/nuxt/src/runtime/plugin.ts:13-15`）。
- **纯 SSR/测试场景**：调用方在 `useStore()` 前直接写 `pinia.state.value[id]`（如 `__tests__/ssr.spec.ts:88-96`、`__tests__/state.spec.ts:209-218`）。
- `createPinia()` 中 `state` 是一个 `ref<Record<string, StateTree>>({})`（`createPinia.ts:14-16, 53`）；整体替换 `.value` 后，新的 plain payload 会被 ref 包成深层 reactive 树。

### 3.2 Store 创建调用链（Setup Store）

```text
defineStore(id, setup)  -> 返回 useStore
  └─ useStore(pinia?)                         store.ts:930
       ├─ 解析/setActivePinia                  store.ts:931-947
       ├─ pinia._s.has(id)? 否
       └─ createSetupStore(id, setup, options, pinia)   store.ts:951-952
            ├─ initialState = pinia.state.value[$id]    store.ts:275   ← 服务端状态在这里被读到
            ├─ 构造 partialStore（含 $subscribe 的 deep watch 闸门）
            │     watch(() => pinia.state.value[$id], cb, { deep:true, ... })
            │       回调内: if (flush==='sync' ? isSyncListening : isListening) cb(...)
            │                                          store.ts:466-483（闸门在 470）
            ├─ pinia._s.set($id, store)                 store.ts:506   ← 半成 store 已可被重入获取
            ├─ scope = effectScope()
            ├─ setupStore = scope.run(() => setup({ action }))
            │                                          store.ts:512-514 ★监听注册点
            │     └─ 用户 setup 内: const count = ref(0)
            │                 watch(count, cb)         ← Vue 创建 ReactiveEffect，
            │                                            并以 count=0 建立 oldValue 基线
            │                 watchEffect(...)
            ├─ for (key in setupStore) {                store.ts:517   ★注水写入点
            │     if (state/ref/reactive && !isOptionsStore) {
            │        if (initialState && shouldHydrate(prop)) {
            │          ref:   prop.value = initialState[key]            store.ts:529-530
            │          reactive: clear/length=0 + mergeReactiveObjects  store.ts:531-543
            │        }
            │        pinia.state.value[$id][key] = prop                 store.ts:546
            │     }
            │  }
            ├─ assign(store, setupStore)                store.ts:594   ← setup 返回的属性此刻才挂到 store
            ├─ 应用 plugins                              store.ts:764-801
            ├─ 选项式 hydrate 钩子（仅 isOptionsStore）   store.ts:813-823
            └─ isListening = isSyncListening = true      store.ts:825-826
```

选项式 store 的链路不同：`createOptionsStore` 先定义自己的 `setup()`（`store.ts:170-211`），在其中当 `initialState` 存在时**不调用** `state()` 工厂（`store.ts:171` 的 `!initialState` 条件），而是 `toRefs(pinia.state.value[id])`（`store.ts:177-181`）直接把 payload 状态树的每个键变成 ref；随后同样走 `createSetupStore(..., isOptionsStore=true)`（`store.ts:213`），而注水写入块被 `else if (!isOptionsStore)`（`store.ts:526`）跳过。

### 3.3 写入如何抵达监听（Vue 3.5.41 源码级确认）

- `watch(ref, cb)` 非 immediate 时，建 watch 阶段执行一次 `oldValue = effect.run()` 建立基线（`@vue/reactivity/dist/reactivity.cjs.js:1961-1966`），所以基线是 setup 默认值 `0`。
- 状态写入触发 `ReactiveEffect.trigger()`（同文件 `292-300`）：有 `scheduler` 就调用 scheduler。watch 效果的 scheduler：
  - `flush: 'sync'`：`effect.scheduler === job`（`reactivity.cjs.js:1943-1944`，runtime-core 仅为 pre/post 包 scheduler，`runtime-core.cjs.js:891-905`），故回调在写入栈内同步执行；
  - 默认 `flush: 'pre'`：scheduler 把 `job` 交 `queueJob`，微任务 flush 时才 `effect.run()` 取新值并比较、调用用户回调（`reactivity.cjs.js:1908-1935`），此时 `oldValue` 仍为 `0`，于是回调收到 `(42, 0)`；
  - `watchEffect`（无 cb）：注册时以 `job(true)` 立即跑一次（默认值），之后变更走队列重跑（`reactivity.cjs.js:1936-1938, 1967-1969`）。
- 对 reactive 集合的 `clear()` / `length = 0` / `mergeReactiveObjects` 内的逐键赋值，每一次都会触发对应依赖；`mergeReactiveObjects` 对“目标是 shallow ref”的情况还会显式 `triggerRef(targetRef)`（`store.ts:108-109`），这些同样落在注水窗口内。

### 3.4 对调用链与上层行为的具体影响

1. **误报为用户修改**：setup 内 watch 的回调无法区分“Pinia 注水”与“用户/动作改状态”。典型受害面：
   - 基于 setup 内 `watch` 实现的持久化（写 localStorage/cookie/请求后端）在首屏用服务端值重放一次；
   - 跨 store 同步、派生写入、埋点/审计把注水当成一次变更上报；
   - 依赖 `(newVal, oldVal)` 做差异判断的逻辑拿到错误旧值（默认值而非服务端值）。
2. **sync watch 的重入窗口更危险**：`flush:'sync'` 回调在 `store.ts:530/542` 的写入栈内执行，此时 `assign(store, setupStore)`（`store.ts:594`）尚未发生、plugins 未运行、`isListening` 仍为 `undefined`。若回调通过 `useStore(id)` 重入，拿到的是 `store.ts:506` 已注册的**半成 store**（有 `$patch/$subscribe`，但 setup 返回的 action/state 尚未 assign 上去；不过用户持有的原始 ref 已存活且可写）。
3. **Pinia 自有 `$subscribe` 在常规路径不受此时序影响**（需要精确区分）：
   - 用户在 `useStore()` 返回后才调用 `$subscribe`（最常见），watcher 在注水完成后才创建，天然收不到注水；
   - 插件在 `store.ts:764-801` 期间调用 `$subscribe`，也晚于注水循环；且其回调还有 `isListening` 闸门（`store.ts:470`），注水期间该标志为 falsy；
   - `$patch` 主动把 `isListening/isSyncListening` 置 false 并在 nextTick 后恢复（`store.ts:297-325`），配合 `triggerSubscriptions` 手动派发，是另一套“补丁分组”机制，与本问题无关。
   因此本问题的边界是**用户/第三方在 setup 函数体内直接创建的 Vue watcher**（以及同样这么做的库），不是 `$subscribe` 订阅体系。回归用例 6 锁定了这一点。
4. **上游态度与背景**：该现象对应 `vuejs/pinia#2859`（2024-12-16，标题 `` `watch` on object triggered on page load during SSR ``，复现条件正是“watch 写在 store 内、SSR=true”）。维护者 posva 当日关闭并回复：*“This happens due to hydration setting the `user` and is needed for correctness. You could skip it in multiple ways: `skipHydrate()` the `user`; skip the watch code until hydration is complete.”* 截至本次分析，上游 `v4` HEAD（即本基线）**没有**核心修复；而近期 #3162（Set/Map 替换而非并集）、#3179/#3198（数组注水替换/截断）刚刚把“清空后替换”的语义固化进测试（`state.spec.ts:318-379`），这正是本修复必须绕开而不能破坏的部分。

---

## 4. 修复必须保持的三条语义（代码锚点）

### 4.1 `skipHydrate`：标记即不注水

- 标记符号与 API：`skipHydrate(obj)` 用 `Object.defineProperty` 在对象上定义不可枚举的 `skipHydrateSymbol`（`store.ts:119-132`）；`shouldHydrate(obj)` 对含该自有符号的对象返回 `false`（`store.ts:140-144`）。
- 注水闸门：`if (initialState && shouldHydrate(prop))`（`store.ts:528`）——标记属性连写入都不发生，保留 setup 默认值（测试 `state.spec.ts:549-600`：标记的 Map/Set/Array 注水后仍为空）。
- Nuxt 序列化侧配套：`packages/nuxt/src/runtime/payload-plugin.ts:13-20` 为 `skipHydrate` 注册 payload reducer（`!shouldHydrate(data) && 1`）与 reviver（还原为 `undefined`），使标记对象不进 payload。
- 自定义 ref 场景：`state.spec.ts:495-518` 断言 `skipHydrate(useCustomRef())` 注水后值为 `0`、自定义 setter 调用次数为 `0`。

### 4.2 清空 + 合并：服务端状态权威替换默认集合

- 对非 ref 的 reactive 状态，先处理键集合默认值再递归合并（`store.ts:531-543`）：

  ```ts
  if (prop instanceof Set || prop instanceof Map) {
    prop.clear()                 // 清掉 setup 默认条目
  } else if (Array.isArray(prop)) {
    prop.length = 0             // 截断默认数组
  }
  mergeReactiveObjects(prop, initialState[key])  // 再按服务端值合并
  ```

- `mergeReactiveObjects`（`store.ts:81-117`）对 Map/Set 直接 `set/add`，对嵌套 plain object 递归，对 shallow ref 目标显式 `triggerRef`；注释（`store.ts:104-106`）说明为何不能因类型不一致而跳过赋值（SSR 期间 Map 可能被改成 `undefined`）。
- 锁定测试：`state.spec.ts:297-316`（setup 的 Set/Map ref 与 reactive）、`318-336`（非空 Set/Map “replaces (does not union)”）、`338-356`（数组截断）、`358-379`（嵌套集合）。

### 4.3 选项式 Store：采纳状态树 + 自定义 hydrate 钩子

- `createOptionsStore.setup` 在有 `initialState` 时跳过 `state()` 工厂（`store.ts:171-174`），用 `toRefs(pinia.state.value[id])` 作为本地状态（`store.ts:177-181`），再 `assign(localState, actions, getters...)`（`store.ts:183-210`）。因此选项式 store 的“注水”发生在 setup 之前的状态树就位 + `toRefs` 绑定，**没有**“先建 watch 再写默认 ref”的窗口。
- 选项式专用 `hydrate?(storeState, initialState)` 钩子在所有插件之后调用（`store.ts:813-823`），用于自定义 ref 等高级注水（测试 `state.spec.ts:455-493`：钩子里替换 customRef，断言 setter 在前 4 次业务操作前调用 0 次）。

---

## 5. 修复方案（已在工作区实现）

### 5.1 思路：给注水属性循环加一个“通知静音窗口”

问题的本质是“注水写入触发了 setup 内已注册的 watcher”。在不重排用户 setup（也无法拦截用户从 `vue` 导入的 `watch`）的前提下，最小且精确的切入点是：**在注水写入发生的同步窗口内，让 store scope 中 watcher 效果的调度器变为 no-op，窗口结束即恢复**。这样注水产生的通知在 Vue 效果调度层被丢弃（不排队、不回调），而响应式值本身的写入、依赖收集、computed 失效全部照常。

### 5.2 具体改动（`packages/pinia/src/store.ts`）

**(a) 新增模块级助手（工作区 `store.ts:148-197`）：**

```ts
/** 注水窗口内临时替换 watcher effect 的 scheduler：丢弃本次通知而非排队作业 */
const noopWatcherScheduler = () => {}

/**
 * 静音某个 store effect scope 内的 watcher 效果（同步窗口）。
 * 仅处理“已有 scheduler”的 ReactiveEffect，即 watch/watchEffect；
 * Vue 3.5 的 computed 是独立订阅者、不在 EffectScope.effects 中，不受影响。
 * 返回恢复函数，必须在 finally 中调用。
 * @internal
 */
function muteScopeWatchers(scope: EffectScope): () => void {
  // effects 是 EffectScope 的运行时内部字段（公开 d.ts 未声明）
  const effects = (scope as unknown as { effects: ReactiveEffect[] }).effects
  const muted: Array<{ effect: ReactiveEffect; scheduler: EffectScheduler }> = []
  for (const effect of effects) {
    if (effect.scheduler) {
      muted.push({ effect, scheduler: effect.scheduler })
      effect.scheduler = noopWatcherScheduler
    }
  }
  return () => {
    for (const { effect, scheduler } of muted) {
      effect.scheduler = scheduler
    }
  }
}
```

并在 `vue` 的类型导入中加入 `ReactiveEffect`、`EffectScheduler`（二者均由 `vue` → `@vue/runtime-core` → `@vue/reactivity` 再导出，`tsc` 与构建均通过）。

**(b) 在 `createSetupStore` 中包裹属性循环（工作区 `store.ts:568-654`）：**

```ts
const setupStore = runWithContext(() =>
  pinia._e.run(() => (scope = effectScope()).run(() => setup({ action }))!)
)!

// 注水写在 setup 运行之后；临时静音本 scope 的 watcher 调度器，
// 使服务端状态写入不被 setup 内 watch/watchEffect 当作用户修改派发。
const restoreScopeWatchers = muteScopeWatchers(scope)
try {
  // overwrite existing actions to support $onAction
  for (const key in setupStore) {
    /* ……原有循环体一字未改…… */
  }
} finally {
  restoreScopeWatchers()
}

// add the state, getters, and action properties
assign(store, setupStore)
```

逻辑改动只有“一个助手 + 安装/恢复 + try/finally”；`git diff --stat` 中 128 增 64 删的较大数字主要是 oxfmt 把循环体整体缩进一层所致，可用 `git diff -w packages/pinia/src/store.ts` 查看无空白差异的真实逻辑改动。

### 5.3 为什么这个切入点精确且安全

- **命中的恰好是用户 watcher**：`EffectScope.effects` 登记构造时处于该 scope 活跃期的所有 `ReactiveEffect`（Vue 源码 `reactivity.cjs.js:225-231`）。在 setup 刚返回、循环尚未开始时，该数组里只有 setup 执行期间创建的 `watch`/`watchEffect` 效果（以及用户罕见地直接 `new ReactiveEffect`/`effect()` 的效果——对无 scheduler 的裸 effect 我们不动）。Pinia 自己的 `$subscribe` watcher 要么在创建后由用户注册、要么在插件阶段（循环之后）注册，都不在窗口内。
- **scheduler 替换即可丢通知**：`ReactiveEffect.trigger()` 对有 scheduler 的效果只调用 `this.scheduler()`（`reactivity.cjs.js:292-300`）。窗口内换成 no-op，pre watch 不会 `queueJob`、sync watch 不会执行 job，因而没有任何用户回调；`finally` 恢复原 scheduler 后，`store.count = 10` 等真实变更走原路径，回归用例 1/2/6 验证。
- **computed 不受影响**：Vue 3.5 的 `computed()` 返回 `ComputedRefImpl`，它自身就是订阅者（构造里 `this.effect = this`，不再 `new ReactiveEffect`，见 `reactivity.cjs.js:1683-1756`），不进入 `EffectScope.effects`；其失效靠 dep 版本与 `refreshComputed/isDirty`（`reactivity.cjs.js:391-437`）。测试中注水后立即断言 `store.double === 84`（`count=42`），证明 getter 从注水值正确重算而非返回默认缓存。这也是本方案依赖 Pinia v4 的 `vue ^3.5.11` 下限的原因（3.5 的响应式重写已落地）。
- **三条语义逐条保持**：
  - `skipHydrate`：`shouldHydrate` 闸门与“不写入”逻辑未动；静音只影响“确实发生的写入”的派发，标记属性本就无注水写入（回归用例 3 + 既有 `state.spec.ts` skipHydrate 全组通过）。
  - 清空/替换：`clear()`、`length = 0`、`mergeReactiveObjects`、`triggerRef` 调用全部原样保留且仍同步执行，只是其触发的 watcher 派发被抑制；集合值断言（回归用例 4 + 既有 6 个集合注水用例）全绿。
  - 选项式 store：选项式 setup 不创建用户 watch，静音列表为空；其状态采纳走 `toRefs(pinia.state.value[id])`、注水块被 `!isOptionsStore` 跳过；选项式 `hydrate` 钩子在恢复之后执行。回归用例 5、`ssr.spec.ts`、`state.spec.ts` 自定义 ref 组、`@pinia/nuxt` 全部测试通过。

### 5.4 为什么不用 Vue 原生的 `scope.pause()/resume()`

Vue 3.5 的 `EffectScope.pause()` 会给每个效果置 `PAUSED` 标志（`reactivity.cjs.js:55-69, 233-235`）；暂停期间 `effect.trigger()` 不执行 scheduler，而是把效果加入模块私有的 `pausedQueueEffects` WeakSet（`reactivity.cjs.js:292-294, 200`）；`resume()` 时对被挂起的效果调用 `this.trigger()` **重新派发**（`reactivity.cjs.js:236-244`）。也就是说 pause/resume 是“合并并延迟到 resume 后触发一次”，并非丢弃——若用它包裹注水，watcher 仍会在 `resume()` 后收到 `(42, 0)`，缺陷依旧。直接改 `effect.flags` 再手工清标志则依赖 Vue 内部位定义且无法清理私有 WeakSet，比“替换公开字段 `effect.scheduler`”更脆弱。`scheduler` 是 `ReactiveEffect` 上的公开可写字段（`reactivity.d.ts:299`），类型为 `EffectScheduler`。

### 5.5 备选方案与取舍

| 方案 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| **A. 本方案：窗口内静音 scope watcher scheduler（已实现）** | 见 5.2 | Pinia 核心一处改动；对用户代码透明；不破坏三条语义；同步、确定性、可 try/finally | 注水 watch 作业被丢弃，watcher 的 `oldValue` 基线不推进（见 6.2 残留）；使用了 `scope.effects` 运行时内部字段的类型断言 |
| B. 文档/用户侧规避（上游 #2859 现状） | `skipHydrate()` 标记；或 `let ready=false`，watch 回调内 `if (!ready) return`，注水后再置 ready | 零核心风险；用户守卫模式下 watch 作业仍运行、`oldValue` 基线正常推进 | 把问题推给每个用户/每个持久化库；容易漏；Nuxt 等框架集成无法统一受益 |
| C. 新增 store 选项/ Pinia 生命周期信号 | 例如 `defineStore(id, setup, { hydrationWatch: 'silent' | 'default' })` 或暴露 `onHydrated`/注水 epoch，让 watch 可选择静音或基线对齐 | 不改变默认行为，可渐进；可顺带解决 oldValue 基线 | API 设计与文档成本；需要上游接受；本次任务范围内未实现 |
| D. 推动 Vue 提供“静默写入/静默 watch”能力 | 如 ref 静默 set 或 watch 的 hydration 上下文 | 最彻底，能同时保证基线 | 跨项目协调，周期长；Pinia 无法单独落地 |

若要做到“既不回调注水、又让 `oldValue` 基线等于注水值”，在不拦截用户 watch 作业的前提下，Pinia 侧没有公开 API 可以回写 watch 闭包内的 `oldValue`（它在 `reactivity.watch` 的 `job` 闭包里，`reactivity.cjs.js:1907,1927`）；用户守卫方案（B）之所以基线正确，正是因为作业照常运行并执行了 `oldValue = newValue`（在调用 cb 之前）。这是本方案已知的语义权衡。

---

## 6. 验证证据与残留行为

### 6.1 已执行的验证（本工作区，2026-12-03）

依赖通过预热的 pnpm store 安装：`pnpm install --frozen-lockfile --prefer-offline --ignore-scripts`（3.9s）。

| 验证 | 命令 | 结果 |
|---|---|---|
| 新增回归 spec | `pnpm exec vitest run packages/pinia/__tests__/hydration-watch-order.spec.ts --coverage.enabled=false` | **6 passed**；vitest 内置 typecheck `Type Errors no errors` |
| 回归有效性对照 | `git stash push -- packages/pinia/src/store.ts` 后跑同一 spec | 2 个时序用例如期失败（`called 1 times`），4 个语义用例通过；恢复后全绿 |
| Pinia 全量测试 | `pnpm exec vitest run --project pinia --coverage.enabled=false` | **30 files / 249 passed / 3 skipped / 2 todo**，Type Errors 无，无 unhandled error |
| 类型检查 | `pnpm run test:types`（`tsc --build ./tsconfig.json`） | 通过（初次曾报 `Property 'effects' does not exist on type 'EffectScope'`，已用局部内部类型断言修复） |
| Pinia 构建 | `pnpm run -C packages/pinia build`（tsdown） | 成功，产出 `dist/pinia.js` 与 `dist/pinia.d.ts`（54.67 kB / d.ts 36.93 kB） |
| 类型测试 | `pnpm run -C packages/pinia test:dts` | 通过 |
| 产物导入测试 | `pnpm run -C packages/pinia test:dist`（`node ./__tests__/dist-import.mjs`，针对含修复的 dist） | 通过（exit 0） |
| Testing 包 | `pnpm exec vitest run --project @pinia/testing` | 4 files / **53 passed** |
| Nuxt 包 | `pnpm run -C packages/nuxt dev:prepare` 后 `vitest run --project @pinia/nuxt` | 3 files / **10 passed** |
| 格式 | `pnpm exec oxfmt --check packages/pinia/src/store.ts packages/pinia/__tests__/hydration-watch-order.spec.ts` | `All matched files use the correct format` |
| 全工作区 vitest（Nuxt prepare 之后，最终状态） | `pnpm exec vitest run --coverage.enabled=false` | **37 files 全部通过 / 312 passed / 3 skipped / 2 todo**，Type Errors 无（= pinia 249 + testing 53 + nuxt 10） |
| 端到端取证 | 临时 SSR `renderToString` + payload + client `hydrate`/mount（happy-dom），跑完已删除 | 修复后注水期 spy 为 `[]`、`inc()`/点击后触发；mount 变体在基线上失败 |

说明：首次全工作区运行（尚未 `dev:prepare`）时 3 个 `@pinia/nuxt` 套件因 `packages/nuxt/playground/.nuxt/tsconfig.json` 不存在而**加载失败**（`TSCONFIG_ERROR ... Tsconfig not found`），当时已运行的 34 个文件 302 个测试全部通过（即 pinia 249 + testing 53）；这是未生成 Nuxt 类型产物的环境准备问题，与本次改动无关。执行 `pnpm run -C packages/nuxt dev:prepare`（`nuxt-module-build build --stub . && nuxi prepare playground`）后，Nuxt 项目 3 文件 10 测试通过，全量复跑得到上表 37 文件 312 通过的干净结果。

### 6.2 已实测的残留语义：首次真实变更的 `oldValue`

用临时特性测试（已删除）在修复后刻画：注水 `count: 42`（setup 默认 `0`）且监听被静音，随后：

```text
store.count = 10  -> sync watch 回调参数: [10, 0]   // old 仍是 setup 默认值
await nextTick()  -> pre  watch 回调参数: [10, 0]
store.count = 11  -> sync: [11, 10]；pre（flush 后）: [11, 10]  // 后续链式正确
```

即：**“注水误报”被消除，但注水值没有成为 watch 基线**；依赖首次回调 `oldValue` 的差异逻辑可能看到默认值。这是 scheduler 丢弃方案的固有代价（见 5.5），文档化在此而非隐藏。

---

## 7. 方案尚未覆盖的证据 / 未验证项

按“结论需要什么证据、当前缺什么”显式列出：

1. **上游接受度与默认行为变更**：修复目前只是 `task/112` 工作区中**未提交**的改动（`packages/pinia/src/store.ts` + 新测试），没有 commit、没有 PR。上游 v4 HEAD 仍为旧时序，且维护者在 #2859 的官方立场是“注水触发 watch 是正确性所需”。因此本方案是否应以默认行为落地、还是做成 opt-in 选项（5.5-C），**没有上游决策证据**；若直接改默认，可能被依赖“注水即同步一次”的少数用户/插件视为行为变更。
2. **真实 Nuxt + 浏览器链路**：未运行 `nuxi build playground` / `nuxi dev` 与真实浏览器验证；`packages/nuxt` 仅跑了 10 个单元/集成测试。Nuxt payload 经 devalue 的真实序列化/复活（含 `skipHydrate` reducer/reviver、Map/Set、ref）在真实页面中的表现，只通过代码追踪 + happy-dom 近似 E2E 取证，**没有真实浏览器证据**。
3. **生态插件兼容性普查**：未核查 `pinia-plugin-persistedstate` 等流行持久化插件究竟基于 `$subscribe`（不受本改动影响）还是 setup 内 `watch`（行为会按本方案改变：不再收到注水回调——通常正是期望）。本仓库内 `packages/` 下没有此类插件。
4. **Devtools 构建路径**：vitest 配置把 `__USE_DEVTOOLS__` 定义为 `'false'`（`vitest.config.ts`），故 `createPinia()` 中的 `devtoolsPlugin` 与 `registerPiniaDevtools`（`createPinia.ts:58-60, 31-33`）、`$subscribeOptions.onTrigger` 的 debugger 事件分支（`store.ts:249-267`）在测试中未运行。静音窗口在插件应用之前结束，理论上无交互，但**未在 devtools 开启的构建下运行验证**。
5. **Vue 版本矩阵**：只在 Vue `3.5.41` 上验证；peer 范围是 `^3.5.11`。助手通过 `scope.effects` 运行时内部字段 + 类型断言工作，该字段自 EffectScope 引入即存在且 3.5 系列 d.ts 未公开，但未在最低版本 `3.5.11` 或未来 Vue 3.6/4 上验证；若未来重构 EffectScope/ReactiveEffect 调度路径，需重新评估。
6. **真实 SSR 组件上下文的服务端 watch 语义**：现有 `ssr.spec.ts`（node 环境）、`state.spec.ts`、`hmr.spec.ts` 全过，覆盖了服务端渲染/注水主路径；但 Vue 在 SSR 组件 setup 上下文里对非 immediate 的 pre watch 有短路（`runtime-core.cjs.js:876-888` 返回 noop handle），本修复没有新增专门的“SSR 服务端 setup watch”断言；服务端是否受静音窗口影响未单独刻画（窗口仅在存在 `initialState` 的注水循环中有实际写入，服务端每请求新 pinia 通常无预置 initialState）。
7. **HMR 路径**：`hot=true` 的 store 重建复用同一个被包裹的循环，`hmr.spec.ts`（约 22 KB，含大量热更新断言）在 pinia 项目全量运行中通过；但静音与 `store._hotUpdate` 中 `isListening=false` + 替换 `pinia.state.value[$id]`（`store.ts:619-740` 基线）的交互没有专门用例。
8. **完整根流水线与覆盖率**：未执行根 `pnpm test`（它还包含递归 `dev:prepare`、`test:vitest` 带 coverage、`build`、`test:dts`、`test:dist` 全链）与 docs/playground/online-playground/size-check 构建；本报告逐项运行了其中与本改动直接相关的所有环节，但 coverage 阈值与文档站构建未验证。
9. **`oldValue` 基线残留未解决**（见 6.2）：方案消除了误报，但没有让 watch 基线对齐注水值；若需求方要求“回调零误报 **且** 首次真实变更 old 值为服务端值”，需要采用 5.5-C/D 的更强方案，目前**没有实现或验证**该增强。

---

## 8. 调用链相关代码索引（基线 `f9b05de`）

| 关注点 | 位置 |
|---|---|
| `skipHydrate` / `shouldHydrate` | `packages/pinia/src/store.ts:119-144` |
| 集合/对象递归合并与 shallow ref 触发 | `packages/pinia/src/store.ts:81-117` |
| 选项式 store setup（`toRefs(state)` 采纳） | `packages/pinia/src/store.ts:153-216`（关键 `170-211`） |
| `$subscribe` watcher 与 `isListening` 闸门 | `packages/pinia/src/store.ts:246-247, 270-271, 450-486`（闸门 `470`） |
| `$patch` 暂停/恢复监听与手动派发 | `packages/pinia/src/store.ts:289-332` |
| 读取 `initialState` | `packages/pinia/src/store.ts:275` |
| 半成 store 注册（重入点） | `packages/pinia/src/store.ts:506` |
| **运行用户 setup（监听注册）** | `packages/pinia/src/store.ts:508-514` |
| **属性循环与注水写入（时序核心）** | `packages/pinia/src/store.ts:517-590`（注水 `526-547`） |
| setup 属性挂到 store | `packages/pinia/src/store.ts:594-597` |
| 插件应用 | `packages/pinia/src/store.ts:763-801` |
| 选项式 `hydrate` 钩子 | `packages/pinia/src/store.ts:813-823` |
| 监听标志置真（创建结束） | `packages/pinia/src/store.ts:825-826` |
| `defineStore`/`useStore` 建店分发 | `packages/pinia/src/store.ts:906-1001`（`949-955`） |
| Pinia root state（`ref({})`） | `packages/pinia/src/createPinia.ts:10-16, 53` |
| Nuxt 客户端注入 payload / 服务端收集 | `packages/nuxt/src/runtime/plugin.ts:13-15, 25-30` |
| Nuxt `skipHydrate` payload 编解码 | `packages/nuxt/src/runtime/payload-plugin.ts:13-20` |
| 注水/集合/skipHydrate 既有测试 | `packages/pinia/__tests__/state.spec.ts:206-600`；`ssr.spec.ts:72-275` |
| 相关上游 issue | vuejs/pinia#2859（已关闭，维护者定性为预期行为 + 用户侧规避）；PR #3162/#3179/#3198（清空替换语义） |

---

## 9. 落地状态与建议的后续动作

**当前工作区已落地（未提交）：**

- 修改 `packages/pinia/src/store.ts`：新增 `muteScopeWatchers` 助手与 `ReactiveEffect/EffectScheduler` 类型导入；用 `try/finally` 把 setup 属性循环包在注水静音窗口内（逻辑改动见 5.2，格式化导致的缩进 diff 可用 `git diff -w` 审阅）。
- 新增 `packages/pinia/__tests__/hydration-watch-order.spec.ts`：6 个回归用例，覆盖静音、多源 watch、`skipHydrate`、集合替换、选项式、`$subscribe`。
- 验证结果见第 6 节：pinia / testing / nuxt 三套 vitest 项目、`tsc --build`、`test:dts`、构建、`test:dist`、oxfmt 全部通过。

**建议的后续（按优先级）：**

1. 与任务需求方确认修复取向：默认静音（本方案，行为变更但直接消除误报）还是提供 `hydration` 选项/信号（5.5-C，兼容性更稳）；若要合入上游，应附 issue 复现与本报告的对照证据，并在 PR 描述中说明 `oldValue` 基线权衡。
2. 补一个真实 Nuxt playground 的浏览器验证（`pnpm -C packages/nuxt dev:build` 或 `nuxi dev` + 浏览器点击/持久化断言），覆盖 devalue payload 与真实水合。
3. 若决定追求基线完全正确，评估“让被静音的 watch 作业仅刷新基线而不调 cb”的可行性——这需要 Vue 侧支持或 Pinia 换用可枚举/可重建 watcher 的方案，工作量明显大于本补丁。
4. 视需要把回归测试中的 old-value 刻画用例（6.2）以注释或断言形式固化，防止未来静音机制变更时行为漂移。

---

*本文所有运行结果均来自本仓库工作区（Node v24.23.0 / pnpm 12.11.2 / vitest 4.1.11 / Vue 3.5.41 / happy-dom 20.11.6）；上游代码与 issue 信息通过 GitHub API 于 2026-12-03 读取。*
