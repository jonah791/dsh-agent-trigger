/**
 * Trigger / Thread / Subscription —— 事件驱动层的核心对象（纯层 · 零 IO）。
 *
 * 存在理由（文章《Super-agent 设计探索》§3.1-3.2 的落地）：
 *   本机此前**没有事件层**——每条外部消息都直接进主会话（= Router）的上下文，
 *   于是 Router 既当路由器又当执行者，且**每一个事件都要过一次模型**。
 *   文章要求的是：环境事件先变成 Trigger，走两级过滤，按 Thread 归属路由；
 *   已订阅的 Thread **不经过 Router**，直接进 Worker。
 *
 * 为什么独立成模块（与 manor 的 `envelope.ts` 同一纪律）：
 *   这三个对象是**跨源契约**（telegram / 情报 / 任务板 / 感知圈 / 将来的源），
 *   契约只能有一份真源。写进 `index.ts` 会让「源」与「壳」耦合——加一个源就要改壳。
 *   纯层不碰磁盘、不碰会话，才能被单测钉住。
 */

/** 一个环境事件（Trigger）。 */
export interface Trigger {
  /** 全局唯一 id（`trg-<ts36>-<rand>`；源给了稳定 id 就用源的） */
  id: string
  /** 来源（`telegram` / `intel` / `taskboard` / `pace` / `manual` / 任意字符串） */
  source: string
  /** 事件类型（源自定义：`message` / `alert` / `task` / `tick`） */
  kind: string
  /** 归属 Thread（由 source + 话题键推导，见 `threadIdOf`） */
  threadId: string
  /** 发送者（人 / 系统 / 空串） */
  from: string
  /** 内容（原文，不改写——改写发生在 Worker 侧） */
  text: string
  /** 事件时刻（ms，源给的时刻不是接收时刻） */
  atMs: number
  /** 源特有字段（不改判据，只供 Worker 与审计读） */
  meta: Record<string, unknown>
}

/** 一条事件流（Thread）：同一话题的事件归在一起。 */
export interface Thread {
  /** `source:key` */
  id: string
  source: string
  /** 话题键（源给，插件不猜语义） */
  key: string
  /** 首次出现时刻 */
  firstAtMs: number
  /** 最近事件时刻 */
  lastAtMs: number
  /** 累计事件数 */
  count: number
}

/** Worker 与 Thread 的订阅关系（多对多）。 */
export interface Subscription {
  id: string
  threadId: string
  /** Worker 的会话 id（`ctx.agents.get` 的键） */
  workerId: string
  /** Worker 形态：会话（含子代理）/ 庄园成员 */
  workerKind: 'session' | 'manor'
  createdAtMs: number
  createdBy: string
  /** 取消订阅后置 false（保留记录，不删——历史是事实） */
  active: boolean
  /** 累计直通投递次数（可观测：证明这条路真的走过） */
  delivered: number
  lastDeliveredAtMs: number
}

/** Thread 键的长度上限（防注入：不许把整段文本塞进 id）。 */
export const THREAD_KEY_MAX = 64
/** Trigger id 的长度上限。 */
export const TRIGGER_ID_MAX = 96
/** `text` 的保留上限（超长截断并标注——全文由源侧自己保管）。 */
export const TRIGGER_TEXT_MAX = 4000

/**
 * 归一话题键：trim → 去控制字符 → 截断。
 * 空串 / 非字符串 ⇒ `null`（调用侧据此回退到 `from`，见 `threadKeyOf`）。
 */
export function normalizeThreadKey(v: unknown): string | null {
  if (typeof v !== 'string') return null
  // 控制字符会让 id 不可读、不可 grep，且可能破坏落盘文件的结构
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  if (s === '') return null
  return s.length > THREAD_KEY_MAX ? s.slice(0, THREAD_KEY_MAX) : s
}

/**
 * 推导话题键 —— **源优先，插件不猜语义**。
 *
 * 判据：源给了 `threadKey` 就用它；否则用 `from`（发送者天然是会话边界：
 * Telegram 的一个 chat、情报的一个站点）；都没有 ⇒ `default`。
 *
 * ⚠ 为什么不让插件自己按「内容相似度」聚类：那是**语义判断**，属于 Slow Path。
 *   程序层只做确定性推导——它若开始猜语义，就与 Slow Path 重复且不可解释。
 */
export function threadKeyOf(input: { threadKey?: unknown; from?: unknown }): string {
  const explicit = normalizeThreadKey(input.threadKey)
  if (explicit !== null) return explicit
  const from = normalizeThreadKey(input.from)
  if (from !== null) return from
  return 'default'
}

/** `source:key` —— Thread 的唯一 id。 */
export function threadIdOf(source: string, key: string): string {
  return source + ':' + key
}

/** 生成一个 Trigger id（源没给稳定 id 时用）。 */
export function newTriggerId(atMs: number): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return 'trg-' + atMs.toString(36) + '-' + rand
}

/**
 * 生成一个订阅 id。
 *
 * ★ **只由 `(threadId, workerId)` 决定，不含时刻** —— 让「同一对只有一个 id」成为
 *   **结构性质**而不是调用约定：调用点若忘了查重，得到的是**同一个 id**
 *   （于是覆盖而不是并存），而不是两条看起来都合法的平行记录。
 *   ⚠ 这是「结构 > 记性」在 id 生成上的用法：带时刻的 id 把幂等性押在
 *     「每个调用点都记得先查 existing」，而漏一处就产生分叉，且**读数上毫无异常**。
 */
export function newSubscriptionId(threadId: string, workerId: string): string {
  const h = hash32(threadId + '|' + workerId)
  return 'sub-' + h.toString(36)
}

/** FNV-1a 32 位 —— 只为生成短而稳定的 id，**不做安全用途**。 */
export function hash32(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/** 归一 `text`：控制字符保留换行与制表，其余压成空格；超长截断并标注。 */
export function normalizeText(v: unknown): string {
  if (typeof v !== 'string') return ''
  const s = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
  if (s.length <= TRIGGER_TEXT_MAX) return s
  return s.slice(0, TRIGGER_TEXT_MAX) + '\n…[已截断，原文 ' + s.length + ' 字符]'
}

/**
 * 构造一个 Trigger —— **唯一入口**（别处不许自己拼对象，那会让字段缺省语义分叉）。
 *
 * ⚠ `atMs` 缺省取 `Date.now()`，但**调用侧应尽量给源侧时刻**：
 *   用接收时刻会让「事件何时发生」与「我何时看到」混成一个数，
 *   而投机执行（§3.4）恰恰要用前者判断「值不值得提前做」。
 */
export function buildTrigger(input: {
  source: string
  kind?: string
  threadKey?: unknown
  from?: unknown
  text?: unknown
  atMs?: unknown
  id?: unknown
  meta?: unknown
}, nowMs: number): Trigger {
  const source = normalizeThreadKey(input.source) ?? 'unknown'
  const from = normalizeThreadKey(input.from) ?? ''
  const key = threadKeyOf({ threadKey: input.threadKey, from })
  const atMs = typeof input.atMs === 'number' && Number.isFinite(input.atMs) && input.atMs > 0
    ? input.atMs
    : nowMs
  const rawId = typeof input.id === 'string' ? input.id.trim() : ''
  const id = rawId !== '' ? (rawId.length > TRIGGER_ID_MAX ? rawId.slice(0, TRIGGER_ID_MAX) : rawId) : newTriggerId(atMs)
  const meta = input.meta !== null && typeof input.meta === 'object' && !Array.isArray(input.meta)
    ? (input.meta as Record<string, unknown>)
    : {}
  return {
    id,
    source,
    kind: normalizeThreadKey(input.kind) ?? 'event',
    threadId: threadIdOf(source, key),
    from,
    text: normalizeText(input.text),
    atMs,
    meta,
  }
}

/** 运行时校验（落盘数据读回时用——文件可以被手改，不能信）。 */
export function isTrigger(v: unknown): v is Trigger {
  if (v === null || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return typeof o['id'] === 'string' && o['id'] !== ''
    && typeof o['source'] === 'string' && o['source'] !== ''
    && typeof o['kind'] === 'string'
    && typeof o['threadId'] === 'string' && o['threadId'] !== ''
    && typeof o['from'] === 'string'
    && typeof o['text'] === 'string'
    && typeof o['atMs'] === 'number' && Number.isFinite(o['atMs'])
    && o['meta'] !== null && typeof o['meta'] === 'object' && !Array.isArray(o['meta'])
}

/** 运行时校验订阅记录。 */
export function isSubscription(v: unknown): v is Subscription {
  if (v === null || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return typeof o['id'] === 'string' && o['id'] !== ''
    && typeof o['threadId'] === 'string' && o['threadId'] !== ''
    && typeof o['workerId'] === 'string' && o['workerId'] !== ''
    && (o['workerKind'] === 'session' || o['workerKind'] === 'manor')
    && typeof o['createdAtMs'] === 'number'
    && typeof o['active'] === 'boolean'
}

/**
 * 把 Thread 表从 Trigger 流里**重算**出来（不单独落盘 —— 派生数据不该有第二份真源）。
 *
 * ★ 为什么重算而不是维护：Thread 是 Trigger 的**投影**。维护一份会和 Trigger 流分叉
 *   （删一条 Trigger 后 Thread.count 就对不上），而分叉后**没有任何机制会发现**。
 *   ⇒ 唯一真源是 Trigger 流，Thread 每次现算。
 */
export function projectThreads(triggers: readonly Trigger[]): Thread[] {
  const map = new Map<string, Thread>()
  for (const t of triggers) {
    const cur = map.get(t.threadId)
    if (cur === undefined) {
      const key = t.threadId.startsWith(t.source + ':') ? t.threadId.slice(t.source.length + 1) : t.threadId
      map.set(t.threadId, {
        id: t.threadId,
        source: t.source,
        key,
        firstAtMs: t.atMs,
        lastAtMs: t.atMs,
        count: 1,
      })
      continue
    }
    if (t.atMs < cur.firstAtMs) cur.firstAtMs = t.atMs
    if (t.atMs > cur.lastAtMs) cur.lastAtMs = t.atMs
    cur.count += 1
  }
  return [...map.values()].sort((a, b) => b.lastAtMs - a.lastAtMs)
}

/** 某个 Thread 的活跃订阅者（`active === true`）。 */
export function subscribersOf(subs: readonly Subscription[], threadId: string): Subscription[] {
  return subs.filter((s) => s.threadId === threadId && s.active)
}

/** 某个 Worker 订阅的 Thread id 集。 */
export function threadsOfWorker(subs: readonly Subscription[], workerId: string): string[] {
  return [...new Set(subs.filter((s) => s.workerId === workerId && s.active).map((s) => s.threadId))]
}
