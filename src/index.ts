/**
 * dsh-agent-trigger —— 事件驱动层（文章《Super-agent 设计探索》§3.1-3.2 的落地）。
 *
 * ★ 存在的理由（现状判定：这 9 个点本机全无）：
 *   在此之前，**每一个外部事件都直接进主会话**（= Router）的上下文：
 *   没有程序层筛子（每条都过一次模型）、没有 Thread 归属（同一话题的后续消息无法归拢）、
 *   没有订阅直通（Worker 处理中的话题，下一条消息仍然回到 Router 手里）。
 *   ⇒ Router 既当路由器又当执行者，而文章要求的正是**把这两件事分开**。
 *
 * ★ 本插件实现的三件事（对应 9 个未落实点）：
 *   · **T1** Trigger 概念 —— `src/trigger.ts` 的 `Trigger` 对象 + `trigger_emit`
 *   · **F1** 程序层 Fast Path —— `src/filter.ts` 的确定性规则引擎（`drop` / `pass`）
 *   · **F2** 语义层 Slow Path —— `defer` 三态 + `trigger_pending`（把「判不了」交给 Router）
 *   · **F3** 两级串联 —— `emit` 的判定链（先程序层，判不了才进 pending）
 *   · **RT1** Thread 概念 —— `Thread` + `projectThreads`（从事件流现算，不落第二份真源）
 *   · **RT2** 订阅直通 Fast Path —— `emit` 查订阅表，命中即 `agent.steer()`，**不进 Router 上下文**
 *   · **RT3** Router 观测 Slow Path —— `trigger_pending` 让 Router 看见未订阅的事件
 *   · **RT4** 多对多订阅 —— `Subscription` 表，一个 Thread 多 Worker / 一个 Worker 多 Thread
 *   · **RT5** 取消订阅 —— `trigger_unsubscribe`（保留记录、置 `active=false`）
 *
 * ★ 为什么 Worker 用 `agent.steer()` 而不是「发个消息给子代理工具」：
 *   直通的定义是**不经过 Router 的上下文**。`ctx.agents.get(id).steer(msg)` 直接把 user message
 *   投进目标会话的事件流 —— 那个会话自己开 turn，Router 这一侧**一个 token 都不花**。
 *   这与 telegram 插件的 inbound 注入是同一机制（`dsh-agent-telegram/src/index.ts:784`），
 *   已被生产验证过一年。
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent' // Context.agents / session 事件类型 merge
import type {} from '@deepseek-ai/dsh-session'
import { resolve } from 'node:path'
import { compileRules, evaluate, DEFAULT_RULES, type CompiledRule, type FilterVerdict } from './filter.ts'
import {
  buildTrigger, isSubscription, newSubscriptionId, projectThreads, subscribersOf,
  threadsOfWorker, type Subscription, type Thread, type Trigger,
} from './trigger.ts'
import {
  appendDisposition, appendRouteTrace, appendTrigger, compactIfNeeded, ensureDir,
  loadDispositions, loadRules, loadSubscriptions, loadTriggers, pendingOf, saveRules, saveSubscriptions,
  disposedOf,
} from './store.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-agent-trigger': { kind: 'dsh-agent-trigger' }
  }
}

export const name = 'agent-trigger'
export const inject = ['agents', 'sessions', 'tools'] as const

export interface Config {
  enabled: boolean
  /** 数据目录（Trigger 流 / 处置流 / 订阅表 / 规则表） */
  dataDir: string
  /** 程序层规则（Config 里的规则与 `rules.json` 合并；json 里的优先） */
  rules: unknown[]
  /** 单次 emit 最多直通投给几个 Worker（防多播放大成风暴） */
  maxDeliverPerTrigger: number
}

export const Config = z.object({
  enabled: z.boolean().default(true),
  dataDir: z.string().default('E:\\alice\\.dsh\\trigger'),
  rules: z.array(z.any()).default([]),
  maxDeliverPerTrigger: z.number().default(8),
})

/** 单次 emit 最多投给几个 Worker（超过的部分**报出来**，不静默截断）。 */
export const MAX_DELIVER_HARD = 32

/** 投给 Worker 的文本格式 —— Worker 侧要一眼看出「这是事件投递，不是人在说话」。 */
export function formatTriggerForWorker(t: Trigger): string {
  const when = new Date(t.atMs).toISOString()
  return '[trigger] ' + t.source + '/' + t.kind + ' · thread=' + t.threadId + ' · at=' + when
    + (t.from !== '' ? ' · from=' + t.from : '')
    + '\n---\n' + t.text
}

export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return

  const dir = resolve(config.dataDir)
  ensureDir(dir)

  const maxDeliver = Math.max(1, Math.min(MAX_DELIVER_HARD, Math.floor(config.maxDeliverPerTrigger)))

  /** 规则：Config 给的 + `rules.json` 里的（json 优先，因为它是运行时改过的）。 */
  function currentRules(): { rules: CompiledRule[]; errors: string[]; source: string } {
    const file = loadRules(dir)
    const raw = file.rules.length > 0 ? file.rules : config.rules
    const compiled = compileRules(raw)
    const errors = [...compiled.errors]
    if (file.error !== null) errors.push(file.error)
    return { rules: compiled.rules, errors, source: file.rules.length > 0 ? 'rules.json' : 'config' }
  }

  /** 投递到目标会话（`agent.steer`）。**不抛异常**：调用侧统一收成 `{ok,error}`。 */
  function steerTo(sessionId: string, text: string): { ok: boolean; error: string | null } {
    if (sessionId.trim() === '') return { ok: false, error: 'workerId 为空' }
    let agent: unknown = undefined
    try {
      agent = ctx.agents.get(sessionId as never)
    } catch (e) {
      return { ok: false, error: 'agents.get 抛异常：' + String(e) }
    }
    if (agent === undefined || agent === null) {
      return { ok: false, error: '目标会话未激活（id=' + sessionId + '）——会话可能已结束或从未启动' }
    }
    const steer = (agent as { steer?: unknown }).steer
    if (typeof steer !== 'function') {
      return { ok: false, error: '目标会话的 agent 没有 steer 方法（id=' + sessionId + '）' }
    }
    try {
      ;(steer as (m: unknown) => void).call(agent, createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'dsh-agent-trigger' },
      }))
      return { ok: true, error: null }
    } catch (e) {
      return { ok: false, error: 'steer 失败：' + String(e) }
    }
  }

  /** 读订阅表（每次现读 —— 别的进程可能改过）。 */
  function subs(): { items: Subscription[]; error: string | null } {
    return loadSubscriptions(dir)
  }

  /**
   * 建立订阅 —— **幂等 + 复活语义**（单一真源：`trigger_route` 与 `trigger_subscribe` 共用）。
   *
   * ★ 三态：
   *   ① 已有**活跃**订阅 ⇒ 复用（`existing`，不重复建）
   *   ② 有**已取消**的记录 ⇒ **复活它**（`revived`，把 `active` 改回 true）
   *   ③ 从未有过 ⇒ 新建（`created`）
   *
   * ★ 为什么②要复活而不是新建：`newSubscriptionId` 只由 `(thread, worker)` 决定 ⇒
   *   新建会得到**同一个 id**，于是订阅表里出现两条同 id 记录（一条 active=false、
   *   一条 active=true）。那不是一个错误，但它让「这个 id 到底指哪一次订阅」变得含混。
   *   复活让每个 `(thread, worker)` **永远只有一条记录**，`createdAtMs` 保留首次订阅时刻
   *   （历史是事实，不改）。
   */
  function upsertSubscription(input: {
    threadId: string
    workerId: string
    workerKind: 'session' | 'manor'
    createdBy: string
    nowMs: number
    /** 本次是否已成功投递（成功则计数 +1） */
    deliveredOk: boolean
  }): { id: string; state: 'existing' | 'revived' | 'created'; error: string | null } {
    const table = subs()
    const live = table.items.find((s) => s.threadId === input.threadId && s.workerId === input.workerId && s.active)
    if (live !== undefined) return { id: live.id, state: 'existing', error: null }
    const dead = table.items.find((s) => s.threadId === input.threadId && s.workerId === input.workerId)
    const id = newSubscriptionId(input.threadId, input.workerId)
    try {
      if (dead !== undefined) {
        saveSubscriptions(dir, table.items.map((s) => (s === dead
          ? {
            ...s, active: true, createdBy: input.createdBy + '(revived)',
            delivered: input.deliveredOk ? s.delivered + 1 : s.delivered,
            lastDeliveredAtMs: input.deliveredOk ? input.nowMs : s.lastDeliveredAtMs,
          }
          : s)))
        return { id: dead.id, state: 'revived', error: null }
      }
      const sub: Subscription = {
        id,
        threadId: input.threadId,
        workerId: input.workerId,
        workerKind: input.workerKind,
        createdAtMs: input.nowMs,
        createdBy: input.createdBy,
        active: true,
        delivered: input.deliveredOk ? 1 : 0,
        lastDeliveredAtMs: input.deliveredOk ? input.nowMs : 0,
      }
      saveSubscriptions(dir, [...table.items, sub])
      return { id, state: 'created', error: null }
    } catch (e) {
      return { id: '', state: 'created', error: '订阅表写入失败：' + String(e) }
    }
  }

  /**
   * ★ 核心判定链 —— `emit` 与 `trigger_route` 共用（**单一真源**：两处各写一份必然分叉）。
   *
   * 顺序（顺序本身是语义，不许调换）：
   *   ① 程序层 `drop` → 终局丢弃（省掉后面一切）
   *   ② **查订阅** → 命中即直通（**订阅优先于语义层**：Worker 已在处理这个话题，
   *      再让 Router 判一次是重复劳动，且会打断 Worker 的上下文）
   *   ③ 无订阅 → `pending`（`pass` 与 `defer` 都进这里，差别记在 note 里给 Router 看）
   */
  function dispatch(t: Trigger, by: string, nowMs: number): {
    route: 'dropped' | 'direct' | 'pending'
    ruleId: string | null
    verdict: FilterVerdict
    delivered: Array<{ workerId: string; ok: boolean; error: string }>
    note: string
  } {
    const { rules } = currentRules()
    const verdict = evaluate(rules, t)

    if (verdict.action === 'drop') {
      appendDisposition(dir, {
        triggerId: t.id, action: 'drop', atMs: nowMs, by: 'fast-path',
        note: '规则 ' + verdict.ruleId + '：' + verdict.reason,
      })
      return { route: 'dropped', ruleId: verdict.ruleId, verdict, delivered: [], note: verdict.reason }
    }

    const table = subs()
    const active = subscribersOf(table.items, t.threadId)
    if (active.length > 0) {
      const targets = active.slice(0, maxDeliver)
      // ⚠ `error` 在对外 schema 里是 `string`（必填），所以这里就把 null 折成空串 ——
      //   让「没有错误」与「有错误」在输出形状上统一，读的人不必处理两套形状。
      const delivered: Array<{ workerId: string; ok: boolean; error: string }> = []
      for (const sub of targets) {
        const r = steerTo(sub.workerId, formatTriggerForWorker(t))
        delivered.push({ workerId: sub.workerId, ok: r.ok, error: r.error ?? '' })
      }
      const okCount = delivered.filter((d) => d.ok).length

      // ★★ **全军覆没 ⇒ 必须回到 pending**（2026-11-01 验收实测抓出的缺陷）。
      //
      // 原来的写法：不管投递成功与否都记 `direct`。后果是**静默丢失**——
      //   事件既不在 `pending`（Router 看不见）、也没有到任何人手里，
      //   而审计面上它显示为「已直通」。三处读数一致地错，**没有任何信号**。
      // 触发条件很现实：Worker 会话结束（子代理跑完）后订阅仍在 ⇒ 之后每一条都失败。
      // ⇒ 判据改成：**至少一个订阅者真的收到了**，才允许记 `direct`。
      if (okCount === 0) {
        const failNote = '订阅直通失败：' + targets.length + ' 个订阅者全部投递失败'
          + '（首个错误：' + (delivered[0]?.error ?? '未记录') + '）⇒ 回到 pending，等 Router 换 Worker'
        appendDisposition(dir, { triggerId: t.id, action: 'deferred', atMs: nowMs, by: 'subscription', note: failNote })
        appendRouteTrace(dir, {
          triggerId: t.id, threadId: t.threadId, route: 'direct-failed', atMs: nowMs,
          subscribers: active.map((s) => s.workerId), delivered, note: failNote,
        })
        return { route: 'pending', ruleId: verdict.ruleId, verdict, delivered, note: failNote }
      }

      const note = '订阅直通（' + active.length + ' 个订阅者，投递 ' + targets.length
        + '，成功 ' + okCount + '）'
        + (active.length > targets.length ? '；⚠ 超上限未投 ' + (active.length - targets.length) + ' 个' : '')
      // 计数更新：成功投递才 +1（失败的投递不算「走过这条路」）
      if (okCount > 0) {
        const next = table.items.map((s) => {
          const hit = targets.find((x) => x.id === s.id)
          const ok = delivered.find((d) => d.workerId === s.workerId && d.ok) !== undefined
          if (hit === undefined || !ok) return s
          return { ...s, delivered: s.delivered + 1, lastDeliveredAtMs: nowMs }
        })
        try {
          saveSubscriptions(dir, next)
        } catch { /* 计数失败不影响投递结果 —— 但审计里会缺一次，见 route-trace */ }
      }
      appendDisposition(dir, {
        triggerId: t.id, action: 'direct', atMs: nowMs, by: 'subscription', note,
        ...(okCount > 0 && targets[0] !== undefined ? { workerId: targets[0].workerId } : {}),
      })
      appendRouteTrace(dir, {
        triggerId: t.id, threadId: t.threadId, route: 'direct', atMs: nowMs,
        subscribers: active.map((s) => s.workerId), delivered, note,
      })
      return { route: 'direct', ruleId: verdict.ruleId, verdict, delivered, note }
    }

    // ③ 无订阅 ⇒ pending（`deferred` 处置记录让审计面完整，且 pendingOf 会把它算回 pending）
    const why = verdict.action === 'pass'
      ? '程序层 pass（规则 ' + verdict.ruleId + '：' + verdict.reason + '）但无订阅 ⇒ 等 Router 分派'
      : '程序层 defer（' + verdict.reason + '）且无订阅 ⇒ 等 Router 判断'
    appendDisposition(dir, {
      triggerId: t.id, action: 'deferred', atMs: nowMs, by: verdict.action === 'pass' ? 'fast-path' : 'slow-path', note: why,
    })
    return { route: 'pending', ruleId: verdict.ruleId, verdict, delivered: [], note: why }
  }

  // ─────────────────────────── 工具面 ───────────────────────────

  const emitTool: ToolDefinition = defineTool({
    name: 'trigger_emit',
    deferLoading: true,
    description:
      '投一个**环境事件**进事件驱动层（Trigger 源侧调用，也用于手动注入）。'
      + '★ 判定链（顺序即语义）：① 程序层规则 `drop` ⇒ 丢弃 ② **该 Thread 已有订阅 ⇒ 直通 Worker**'
      + '（用 `agent.steer` 投进目标会话，**不经过本会话上下文**）③ 无订阅 ⇒ 进 `pending` 等 Router 判断。'
      + '★ 这就是文章 §3 的「两级过滤 + 订阅直通」：程序层判得了的直接判，判不了的（`defer`）才交语义层。'
      + '⚠ 缺省规则表为**空** ⇒ 全部 `defer`（保守：不漏事件）。要 drop 什么请显式配规则。'
      + '⚠ 返回里 `route` 三态互斥，别把 `pending` 读成失败——它是「等 Router」，不是「没处理」。',
    parameters: {
      source: { type: 'string', description: '来源（telegram / intel / taskboard / pace / manual / 任意）', required: true },
      text: { type: 'string', description: '事件正文', required: true },
      kind: { type: 'string', description: '事件类型（缺省 event；源自定义如 message/alert/task/tick）' },
      threadKey: { type: 'string', description: '话题键（缺省用 from；**源应尽量给**——它决定 Thread 归属）' },
      from: { type: 'string', description: '发送者' },
      atMs: { type: 'number', description: '事件发生时刻（ms；缺省取接收时刻。**尽量给源侧时刻**）' },
      id: { type: 'string', description: '稳定 id（源有就用源的，如 telegram update_id；缺省自动生成）' },
      metaJson: { type: 'string', description: '源特有字段（JSON 字符串）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          triggerId: { type: 'string', required: true },
          threadId: { type: 'string', required: true },
          route: { type: 'string', required: true },
          ruleId: { type: 'string', required: true },
          verdict: { type: 'string', required: true },
          delivered: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
            workerId: { type: 'string', required: true },
            ok: { type: 'boolean', required: true },
            error: { type: 'string', required: true },
          } } },
          note: { type: 'string', required: true },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_a, v: any) => [{ type: 'text', text: String((v as Record<string, unknown>)['rendered']) }],
    },
    async execute(args: { source: string; text: string; kind?: string; threadKey?: string; from?: string; atMs?: number; id?: string; metaJson?: string }) {
      const nowMs = Date.now()
      let meta: Record<string, unknown> = {}
      const rawMeta = (args.metaJson ?? '').trim()
      if (rawMeta !== '') {
        try {
          const parsed = JSON.parse(rawMeta) as unknown
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>
        } catch {
          return {
            ok: false, triggerId: '', threadId: '', route: 'error', ruleId: '', verdict: 'error', delivered: [],
            note: 'metaJson 不是合法 JSON ⇒ 拒收（不静默丢弃该字段）',
            rendered: '❌ metaJson 不是合法 JSON，未投递。',
          }
        }
      }
      const t = buildTrigger({
        source: args.source, kind: args.kind, threadKey: args.threadKey, from: args.from,
        text: args.text, atMs: args.atMs, id: args.id, meta,
      }, nowMs)
      // 去重：同 id 已存在 ⇒ 拒收（重复投递会让 Worker 重复干活）
      const existing = loadTriggers(dir, 2000)
      if (existing.items.some((x) => x.id === t.id)) {
        return {
          ok: false, triggerId: t.id, threadId: t.threadId, route: 'duplicate', ruleId: '', verdict: 'duplicate',
          delivered: [], note: '同 id 的 Trigger 已存在（' + t.id + '）⇒ 拒收，不重复投递',
          rendered: '⚠ 重复投递已拒收：' + t.id,
        }
      }
      appendTrigger(dir, t)
      const r = dispatch(t, 'trigger_emit', nowMs)
      compactIfNeeded(dir)
      const lines = [
        '📥 Trigger ' + t.id + ' · ' + t.source + '/' + t.kind + ' · thread=' + t.threadId,
        '判定：' + (r.verdict.action === 'defer' ? 'defer（无规则命中）' : r.verdict.action + '（规则 ' + r.ruleId + '）'),
        '路由：' + r.route + (r.route === 'direct' ? ' · 投递 ' + r.delivered.length + ' 个' : ''),
        r.delivered.length > 0
          ? '投递：' + r.delivered.map((d) => (d.ok ? '✅' : '❌') + d.workerId + (d.error !== null ? '(' + d.error + ')' : '')).join(' · ')
          : '',
        '说明：' + r.note,
      ].filter((x) => x !== '')
      return {
        ok: r.route !== 'dropped', triggerId: t.id, threadId: t.threadId, route: r.route,
        ruleId: r.ruleId ?? '', verdict: r.verdict.action, delivered: r.delivered, note: r.note,
        rendered: lines.join('\n'),
      }
    },
  })

  const pendingTool: ToolDefinition = defineTool({
    name: 'trigger_pending',
    deferLoading: true,
    description:
      '★ **Router 的观测面（Slow Path）**：列出**还没有订阅者**、等 Router 判断的事件。'
      + '这就是文章 §3.2 的「Router 只观测未订阅的 Thread」——已订阅的事件不会出现在这里'
      + '（它们已经被直通给 Worker 了，Router 看不见也不需要看见）。'
      + '每条带 `verdict`：`pass` = 程序层已判定「明显要行动」⇒ 可直接分派；'
      + '`defer` = 程序层判不了 ⇒ 要 Router 判断。'
      + '⚠ 列表为空有两种解释：① 确实没有待办 ② 全部事件都被直通了 —— 用 `trigger_status` 的计数区分。',
    parameters: {
      limit: { type: 'number', description: '条数上限（缺省 20）' },
      source: { type: 'string', description: '只看某来源' },
      threadId: { type: 'string', description: '只看某 Thread' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          total: { type: 'number', required: true },
          items: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
            triggerId: { type: 'string', required: true },
            source: { type: 'string', required: true },
            kind: { type: 'string', required: true },
            threadId: { type: 'string', required: true },
            from: { type: 'string', required: true },
            atMs: { type: 'number', required: true },
            ageMs: { type: 'number', required: true },
            verdict: { type: 'string', required: true },
            note: { type: 'string', required: true },
            preview: { type: 'string', required: true },
          } } },
          errors: { type: 'array', required: true, items: { type: 'string' } },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_a, v: any) => [{ type: 'text', text: String((v as Record<string, unknown>)['rendered']) }],
    },
    async execute(args: { limit?: number; source?: string; threadId?: string }) {
      const nowMs = Date.now()
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 20
      const tl = loadTriggers(dir)
      const dl = loadDispositions(dir)
      const errors: string[] = []
      if (tl.badLines > 0) errors.push('Trigger 流有 ' + tl.badLines + ' 行读不出来（已跳过）')
      if (dl.badLines > 0) errors.push('处置流有 ' + dl.badLines + ' 行读不出来（已跳过）')
      let pend = pendingOf(tl.items, dl.items)
      if (args.source !== undefined && args.source !== '') pend = pend.filter((t) => t.source === args.source)
      if (args.threadId !== undefined && args.threadId !== '') pend = pend.filter((t) => t.threadId === args.threadId)
      const lastDisp = new Map<string, string>()
      for (const d of dl.items) lastDisp.set(d.triggerId, d.action)
      const { rules } = currentRules()
      const shown = pend.slice(0, limit).map((t) => {
        const v = evaluate(rules, t)
        const note = lastDisp.get(t.id) === 'deferred' ? (v.action === 'pass' ? '程序层 pass' : '程序层 defer') : '未处置'
        return {
          triggerId: t.id, source: t.source, kind: t.kind, threadId: t.threadId, from: t.from,
          atMs: t.atMs, ageMs: Math.max(0, nowMs - t.atMs), verdict: v.action, note,
          preview: t.text.replace(/\s+/g, ' ').slice(0, 120),
        }
      })
      const lines = shown.length === 0
        ? ['📭 无待路由事件（' + (tl.items.length === 0 ? 'Trigger 流为空 —— 没有任何事件进来过' : '全部 ' + tl.items.length + ' 条都已处置或已直通') + '）']
        : ['📬 待路由 ' + pend.length + ' 条（显示 ' + shown.length + '）：',
          ...shown.map((x) => '· [' + x.verdict + '] ' + x.triggerId + ' · ' + x.source + '/' + x.kind
            + ' · thread=' + x.threadId + ' · ' + Math.round(x.ageMs / 1000) + 's 前\n  ' + x.preview)]
      if (errors.length > 0) lines.push('⚠ ' + errors.join('；'))
      return { ok: true, total: pend.length, items: shown, errors, rendered: lines.join('\n') }
    },
  })

  const routeTool: ToolDefinition = defineTool({
    name: 'trigger_route',
    deferLoading: true,
    description:
      '★ **Router 的分派动作（Slow Path 的出口）**：把一个待路由 Trigger 分派给 Worker 会话，'
      + '并**建立订阅**（此后该 Thread 的新事件会直通给这个 Worker，不再回到 Router）。'
      + '这就是文章 §3.2「Worker 处理 Thread 后向 Router 汇报，Router 建立订阅关系」的落地。'
      + '★ 为什么必须同时建订阅：不建的话，下一条同 Thread 事件又会回到 pending，'
      + '于是 Router 每轮都要重新分派同一个话题 —— 这正是文章要消掉的成本。'
      + '⚠ `workerId` 必须是**当前活跃会话的 id**（子代理 / 其他会话）；投递失败会如实返回，不假装成功。'
      + '⚠ 已存在的订阅不会重复建（幂等：同一 (thread, worker) 只有一条活跃记录）。',
    parameters: {
      triggerId: { type: 'string', description: '待路由的 Trigger id（来自 trigger_pending）', required: true },
      workerId: { type: 'string', description: 'Worker 会话 id（活跃会话；子代理的 id 即其 sessionId）', required: true },
      workerKind: { type: 'string', description: 'session（缺省）/ manor' },
      subscribe: { type: 'boolean', description: '是否同时建立订阅（缺省 true —— 不建就退化成一次性分派）' },
      note: { type: 'string', description: '分派理由（写进审计）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          triggerId: { type: 'string', required: true },
          threadId: { type: 'string', required: true },
          workerId: { type: 'string', required: true },
          delivered: { type: 'boolean', required: true },
          deliverError: { type: 'string', required: true },
          subscriptionId: { type: 'string', required: true },
          alreadySubscribed: { type: 'boolean', required: true },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_a, v: any) => [{ type: 'text', text: String((v as Record<string, unknown>)['rendered']) }],
    },
    async execute(args: { triggerId: string; workerId: string; workerKind?: string; subscribe?: boolean; note?: string }) {
      const nowMs = Date.now()
      const tl = loadTriggers(dir)
      const t = tl.items.find((x) => x.id === args.triggerId)
      if (t === undefined) {
        return {
          ok: false, triggerId: args.triggerId, threadId: '', workerId: args.workerId, delivered: false,
          deliverError: '找不到该 Trigger（id=' + args.triggerId + '）—— 它可能已被滚动清理',
          subscriptionId: '', alreadySubscribed: false,
          rendered: '❌ 找不到 Trigger：' + args.triggerId,
        }
      }
      const workerKind = args.workerKind === 'manor' ? 'manor' : 'session'
      const doSub = args.subscribe !== false
      const note = (args.note ?? '').trim() !== '' ? (args.note as string).trim() : 'Router 分派'

      const del = steerTo(args.workerId, formatTriggerForWorker(t))
      appendDisposition(dir, {
        triggerId: t.id, action: 'routed', atMs: nowMs, by: 'router',
        note: note + (del.ok ? '（投递成功）' : '（投递失败：' + String(del.error) + '）'),
        workerId: args.workerId,
      })
      appendRouteTrace(dir, {
        triggerId: t.id, threadId: t.threadId, route: 'routed', atMs: nowMs,
        workerId: args.workerId, delivered: del, note,
      })

      let subscriptionId = ''
      let already = false
      let subState: 'existing' | 'revived' | 'created' | 'none' = 'none'
      // ★ 投递失败时**不建订阅**（2026-11-01 验收实测）：给一个没收到活的 Worker 建订阅，
      //   等于让该 Thread 后续每一条事件都「直通」给一个死端点 —— 每次都失败，
      //   而 Router 再也看不见它们。判据：订阅的前提是「这条通路**当下**是通的」。
      if (doSub && del.ok) {
        const r = upsertSubscription({
          threadId: t.threadId, workerId: args.workerId, workerKind,
          createdBy: 'trigger_route', nowMs, deliveredOk: true,
        })
        subscriptionId = r.id
        subState = r.state
        already = r.state === 'existing'
        if (r.error !== null) appendRouteTrace(dir, { triggerId: t.id, route: 'subscribe-failed', atMs: nowMs, error: r.error })
      }

      const subLine = !doSub
        ? '订阅：未建立（subscribe=false）⇒ 该 Thread 后续事件仍会回到 pending'
        : !del.ok
          ? '订阅：**未建立**（投递失败 —— 给死端点建订阅会让后续事件静默丢失）'
          : subState === 'existing'
            ? '订阅：已存在（' + subscriptionId + '，幂等未重复建）'
            : subState === 'revived'
              ? '订阅：已复活（' + subscriptionId + '，此前取消过）⇒ 该 Thread 后续事件将直通'
              : '订阅：已建立（' + subscriptionId + '）⇒ 该 Thread 后续事件将直通'

      const lines = [
        (del.ok ? '✅' : '❌') + ' 分派 ' + t.id + ' → ' + args.workerId,
        del.ok ? '投递：已用 agent.steer 投进目标会话' : '投递失败：' + String(del.error),
        subLine,
        'Thread：' + t.threadId,
      ]
      return {
        ok: del.ok, triggerId: t.id, threadId: t.threadId, workerId: args.workerId,
        delivered: del.ok, deliverError: del.error ?? '', subscriptionId, alreadySubscribed: already,
        rendered: lines.join('\n'),
      }
    },
  })

  const subscribeTool: ToolDefinition = defineTool({
    name: 'trigger_subscribe',
    deferLoading: true,
    description:
      '建立 Worker ↔ Thread 的订阅（**多对多**：一个 Thread 可多个 Worker，一个 Worker 可多个 Thread）。'
      + '订阅后该 Thread 的新事件**直通**给 Worker（用 `agent.steer`），不经过 Router 上下文。'
      + '★ 与 `trigger_route` 的分工：那个是「分派一条具体事件 + 顺手建订阅」，本工具是**单独管订阅关系**'
      + '（比如 Worker 主动声明「这个话题以后归我」）。'
      + '⚠ 幂等：同一 (thread, worker) 已有活跃订阅时返回既有 id，不重复建。',
    parameters: {
      threadId: { type: 'string', description: 'Thread id（形如 `telegram:owner`）', required: true },
      workerId: { type: 'string', description: 'Worker 会话 id', required: true },
      workerKind: { type: 'string', description: 'session（缺省）/ manor' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          subscriptionId: { type: 'string', required: true },
          alreadyExisted: { type: 'boolean', required: true },
          threadId: { type: 'string', required: true },
          workerId: { type: 'string', required: true },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_a, v: any) => [{ type: 'text', text: String((v as Record<string, unknown>)['rendered']) }],
    },
    async execute(args: { threadId: string; workerId: string; workerKind?: string }) {
      const nowMs = Date.now()
      const threadId = args.threadId.trim()
      const workerId = args.workerId.trim()
      if (threadId === '' || workerId === '') {
        return { ok: false, subscriptionId: '', alreadyExisted: false, threadId, workerId, rendered: '❌ threadId 与 workerId 都不能为空' }
      }
      const r = upsertSubscription({
        threadId, workerId,
        workerKind: args.workerKind === 'manor' ? 'manor' : 'session',
        createdBy: 'trigger_subscribe', nowMs, deliveredOk: false,
      })
      if (r.error !== null) {
        return { ok: false, subscriptionId: '', alreadyExisted: false, threadId, workerId, rendered: '❌ ' + r.error }
      }
      appendRouteTrace(dir, { route: 'subscribe', threadId, workerId, subscriptionId: r.id, state: r.state, atMs: nowMs })
      const label = r.state === 'existing' ? 'ℹ 订阅已存在（幂等未重复建）' : r.state === 'revived' ? '✅ 已复活订阅（此前取消过）' : '✅ 已订阅'
      return {
        ok: true, subscriptionId: r.id, alreadyExisted: r.state === 'existing', threadId, workerId,
        rendered: label + '：' + threadId + ' → ' + workerId + '（' + r.id + '）',
      }
    },
  })

  const unsubscribeTool: ToolDefinition = defineTool({
    name: 'trigger_unsubscribe',
    deferLoading: true,
    description:
      '取消订阅（文章 §3.2 的「取消订阅」）。**保留记录、置 active=false**——历史是事实，不删。'
      + '可按 subscriptionId 精确取消，也可按 (threadId, workerId) 取消。'
      + '⚠ 取消后该 Thread 的新事件会**回到 pending**（Router 重新看得见）——这是预期行为，不是故障。',
    parameters: {
      subscriptionId: { type: 'string', description: '订阅 id（优先用这个）' },
      threadId: { type: 'string', description: '按 Thread 取消（需同时给 workerId）' },
      workerId: { type: 'string', description: '按 Worker 取消' },
      allForThread: { type: 'boolean', description: '取消该 Thread 的**全部**订阅（缺省 false）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          cancelled: { type: 'array', required: true, items: { type: 'string' } },
          notFound: { type: 'boolean', required: true },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_a, v: any) => [{ type: 'text', text: String((v as Record<string, unknown>)['rendered']) }],
    },
    async execute(args: { subscriptionId?: string; threadId?: string; workerId?: string; allForThread?: boolean }) {
      const nowMs = Date.now()
      const table = subs()
      const sid = (args.subscriptionId ?? '').trim()
      const tid = (args.threadId ?? '').trim()
      const wid = (args.workerId ?? '').trim()
      // `allForThread` 保留在参数 schema 里（向后兼容），但语义已并入「只给 threadId」分支 ——
      // 代码不再读它，留着只为不打断既有调用方。
      const hit: string[] = []
      const next = table.items.map((s) => {
        if (!s.active) return s
        let match = false
        if (sid !== '') match = s.id === sid
        else if (tid !== '' && wid !== '') match = s.threadId === tid && s.workerId === wid
        // ★ 只给 threadId ⇒ 取消该 Thread 的**全部**订阅。
        //   2026-11-01 验收抓出的缺陷：原实现要求「threadId + workerId」或「threadId + allForThread」，
        //   于是「只给 threadId」落进**没有任何分支命中的空档** ⇒ 永远返回「没有匹配」，
        //   而 `trigger_threads` 同时显示那个订阅是活的（两个读数互相矛盾，且都不是报错）。
        else if (tid !== '') match = s.threadId === tid
        else if (wid !== '') match = s.workerId === wid
        if (!match) return s
        hit.push(s.id)
        return { ...s, active: false }
      })
      if (hit.length === 0) {
        return {
          ok: false, cancelled: [], notFound: true,
          rendered: '⚠ 没有匹配的活跃订阅（选择器：' + (sid !== '' ? 'id=' + sid : tid !== '' ? 'thread=' + tid + (wid !== '' ? ' worker=' + wid : '') : 'worker=' + wid) + '）',
        }
      }
      saveSubscriptions(dir, next)
      for (const id of hit) appendRouteTrace(dir, { route: 'unsubscribe', subscriptionId: id, atMs: nowMs })
      return {
        ok: true, cancelled: hit, notFound: false,
        rendered: '✅ 已取消 ' + hit.length + ' 条订阅：' + hit.join(' · ') + '\n（该 Thread 的新事件将回到 pending）',
      }
    },
  })

  const threadsTool: ToolDefinition = defineTool({
    name: 'trigger_threads',
    deferLoading: true,
    description:
      '看 **Thread 表 + 订阅关系**（事件流的归拢视图）。Thread 是从 Trigger 流**现算**的投影'
      + '（不单独落盘 —— 派生数据不该有第二份真源，否则删事件后计数会对不上且无人发现）。'
      + '每行带：事件数、首末时刻、订阅者（含各自累计直通投递次数）。'
      + '⚠ 「0 个订阅者」的 Thread = 它的新事件会回到 Router；这正是 `trigger_pending` 会列出来的那些。',
    parameters: {
      limit: { type: 'number', description: 'Thread 条数上限（缺省 20，按最近事件排序）' },
      source: { type: 'string', description: '只看某来源' },
      subscribedOnly: { type: 'boolean', description: '只看有活跃订阅的' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          totalThreads: { type: 'number', required: true },
          totalSubscriptions: { type: 'number', required: true },
          activeSubscriptions: { type: 'number', required: true },
          threads: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
            id: { type: 'string', required: true },
            source: { type: 'string', required: true },
            count: { type: 'number', required: true },
            lastAtMs: { type: 'number', required: true },
            subscribers: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
              workerId: { type: 'string', required: true },
              subscriptionId: { type: 'string', required: true },
              delivered: { type: 'number', required: true },
            } } },
          } } },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_a, v: any) => [{ type: 'text', text: String((v as Record<string, unknown>)['rendered']) }],
    },
    async execute(args: { limit?: number; source?: string; subscribedOnly?: boolean }) {
      const nowMs = Date.now()
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 20
      const tl = loadTriggers(dir)
      const table = subs()
      let threads: Thread[] = projectThreads(tl.items)
      if (args.source !== undefined && args.source !== '') threads = threads.filter((x) => x.source === args.source)
      const withSubs = threads.map((th) => ({ th, subs: subscribersOf(table.items, th.id) }))
      const filtered = args.subscribedOnly === true ? withSubs.filter((x) => x.subs.length > 0) : withSubs
      const shown = filtered.slice(0, limit)
      const rows = shown.map(({ th, subs: ss }) => ({
        id: th.id, source: th.source, count: th.count, lastAtMs: th.lastAtMs,
        subscribers: ss.map((s) => ({ workerId: s.workerId, subscriptionId: s.id, delivered: s.delivered })),
      }))
      const activeCount = table.items.filter((s) => s.active).length
      const lines = rows.length === 0
        ? ['📭 无 Thread（Trigger 流为空）']
        : ['🧵 Thread ' + threads.length + ' 条（显示 ' + rows.length + '）· 订阅 活跃 ' + activeCount + '/' + table.items.length,
          ...rows.map((r) => {
            const age = Math.round(Math.max(0, nowMs - r.lastAtMs) / 1000)
            const subLine = r.subscribers.length === 0
              ? '⚠ 无订阅者（新事件会回到 Router）'
              : r.subscribers.map((s) => s.workerId + '×' + s.delivered).join(' · ')
            return '· ' + r.id + ' · ' + r.count + ' 事件 · ' + age + 's 前\n  ' + subLine
          })]
      if (table.error !== null) lines.push('⚠ ' + table.error)
      if (tl.badLines > 0) lines.push('⚠ Trigger 流有 ' + tl.badLines + ' 行读不出来')
      return {
        ok: true, totalThreads: threads.length, totalSubscriptions: table.items.length,
        activeSubscriptions: activeCount, threads: rows, rendered: lines.join('\n'),
      }
    },
  })

  const statusTool: ToolDefinition = defineTool({
    name: 'trigger_status',
    deferLoading: true,
    description:
      '事件驱动层的总体读数：Trigger 总数 / 各路由结果计数（drop / direct / routed / deferred）/ '
      + '待路由数 / 活跃订阅数 / **规则编译错误**。'
      + '★ 规则的 `errors` 是产出的一部分（不是日志）：一条坏规则被静默跳过，'
      + '与「这条规则不存在」在行为上同形——但前者是事故，后者是有意的。'
      + '★ `defer` 计数是**程序层覆盖率的缺口读数**：数不出它，就只能说「有过滤」，'
      + '不能说「过滤拦住了多少」。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          dataDir: { type: 'string', required: true },
          triggerCount: { type: 'number', required: true },
          pendingCount: { type: 'number', required: true },
          ruleCount: { type: 'number', required: true },
          ruleErrors: { type: 'array', required: true, items: { type: 'string' } },
          ruleSource: { type: 'string', required: true },
          counts: { type: 'object', additionalProperties: false, required: true, properties: {
            drop: { type: 'number', required: true },
            direct: { type: 'number', required: true },
            routed: { type: 'number', required: true },
            deferred: { type: 'number', required: true },
          } },
          subscriptions: { type: 'object', additionalProperties: false, required: true, properties: {
            total: { type: 'number', required: true },
            active: { type: 'number', required: true },
            threads: { type: 'number', required: true },
            workers: { type: 'number', required: true },
          } },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_a, v: any) => [{ type: 'text', text: String((v as Record<string, unknown>)['rendered']) }],
    },
    async execute() {
      const nowMs = Date.now()
      const tl = loadTriggers(dir)
      const dl = loadDispositions(dir)
      const table = subs()
      const { rules, errors, source } = currentRules()
      const counts = { drop: 0, direct: 0, routed: 0, deferred: 0 }
      const last = new Map<string, string>()
      for (const d of dl.items) {
        last.set(d.triggerId, d.action)
        if (d.action === 'drop') counts.drop += 1
        else if (d.action === 'direct') counts.direct += 1
        else if (d.action === 'routed') counts.routed += 1
        else counts.deferred += 1
      }
      const pend = pendingOf(tl.items, dl.items)
      const activeSubs = table.items.filter((s) => s.active)
      const lines = [
        '⚙ 事件驱动层 · ' + dir,
        'Trigger ' + tl.items.length + ' 条 · 待路由 ' + pend.length + ' 条',
        '处置计数（累计，含历史）：drop ' + counts.drop + ' · direct ' + counts.direct
          + ' · routed ' + counts.routed + ' · deferred ' + counts.deferred,
        '订阅：活跃 ' + activeSubs.length + '/' + table.items.length
          + ' · 覆盖 ' + new Set(activeSubs.map((s) => s.threadId)).size + ' 个 Thread'
          + ' · ' + new Set(activeSubs.map((s) => s.workerId)).size + ' 个 Worker',
        '程序层规则：' + rules.length + ' 条（来源 ' + source + '）'
          + (rules.length === 0 ? ' ⇒ 全部 defer（保守缺省）' : ''),
      ]
      if (errors.length > 0) lines.push('⚠ 规则问题 ' + errors.length + ' 条：\n  ' + errors.join('\n  '))
      if (tl.badLines > 0) lines.push('⚠ Trigger 流 ' + tl.badLines + ' 行读不出来')
      if (dl.badLines > 0) lines.push('⚠ 处置流 ' + dl.badLines + ' 行读不出来')
      if (table.error !== null) lines.push('⚠ ' + table.error)
      return {
        ok: errors.length === 0, dataDir: dir, triggerCount: tl.items.length, pendingCount: pend.length,
        ruleCount: rules.length, ruleErrors: errors, ruleSource: source, counts,
        subscriptions: {
          total: table.items.length, active: activeSubs.length,
          threads: new Set(activeSubs.map((s) => s.threadId)).size,
          workers: new Set(activeSubs.map((s) => s.workerId)).size,
        },
        rendered: lines.join('\n'),
      }
    },
  })

  const rulesTool: ToolDefinition = defineTool({
    name: 'trigger_rules',
    deferLoading: true,
    description:
      '读 / 写**程序层规则**（Fast Path 的确定性筛子）。规则**顺序敏感**，第一条命中的生效；'
      + '无命中 ⇒ `defer`（交语义层）。'
      + '字段：`id` · `source`（精确匹配，缺省任意）· `fromPattern`（正则）· `textPattern`（正则）'
      + '· `action`（`drop` 丢弃 / `pass` 放行）· `reason`（人话理由，进审计）。'
      + '⚠ 坏规则（正则非法 / action 非法）会被**报出来并跳过**——不许静默丢弃：'
      + '一条规则被静默跳过，与「它不存在」行为同形，但前者是事故。'
      + '⚠ 空规则表 = 全部 defer（保守缺省：不漏事件）。',
    parameters: {
      action: { type: 'string', description: 'list（缺省）/ set（整体替换规则表）' },
      rulesJson: { type: 'string', description: 'set 时的规则数组（JSON 字符串）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          ruleCount: { type: 'number', required: true },
          errors: { type: 'array', required: true, items: { type: 'string' } },
          rulesJson: { type: 'string', required: true },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_a, v: any) => [{ type: 'text', text: String((v as Record<string, unknown>)['rendered']) }],
    },
    async execute(args: { action?: string; rulesJson?: string }) {
      const act = (args.action ?? 'list').trim()
      if (act === 'set') {
        const raw = (args.rulesJson ?? '').trim()
        let arr: unknown[] = []
        try {
          const parsed = JSON.parse(raw) as unknown
          if (!Array.isArray(parsed)) {
            return { ok: false, ruleCount: 0, errors: ['rulesJson 必须是数组'], rulesJson: raw, rendered: '❌ rulesJson 必须是 JSON 数组' }
          }
          arr = parsed
        } catch (e) {
          return { ok: false, ruleCount: 0, errors: ['rulesJson 不是合法 JSON：' + String(e)], rulesJson: raw, rendered: '❌ rulesJson 不是合法 JSON' }
        }
        const compiled = compileRules(arr)
        if (compiled.errors.length > 0) {
          // ★ 有坏规则时**不落盘**：写下去等于让一份带洞的规则表生效，而洞只在读的时候才被报出来
          return {
            ok: false, ruleCount: 0, errors: compiled.errors, rulesJson: raw,
            rendered: '❌ 拒绝写入（' + compiled.errors.length + ' 条规则有问题）：\n  ' + compiled.errors.join('\n  '),
          }
        }
        saveRules(dir, arr)
        return {
          ok: true, ruleCount: compiled.rules.length, errors: [], rulesJson: JSON.stringify(arr),
          rendered: '✅ 已写入 ' + compiled.rules.length + ' 条规则（生效于下一次 emit）',
        }
      }
      const file = loadRules(dir)
      const raw = file.rules.length > 0 ? file.rules : config.rules
      const compiled = compileRules(raw)
      const errors = [...compiled.errors]
      if (file.error !== null) errors.push(file.error)
      const lines = compiled.rules.length === 0
        ? ['📋 规则表为空 ⇒ 全部事件走 `defer`（交语义层）']
        : ['📋 程序层规则 ' + compiled.rules.length + ' 条（顺序敏感，第一条命中生效）：',
          ...compiled.rules.map((c, i) => {
            const r = c.rule
            const cond = [
              r.source !== undefined ? 'source=' + r.source : '',
              r.fromPattern !== undefined ? 'from≈/' + r.fromPattern + '/' : '',
              r.textPattern !== undefined ? 'text≈/' + r.textPattern + '/' : '',
            ].filter((x) => x !== '').join(' & ') || '（无约束 ⇒ 匹配一切）'
            return '  ' + (i + 1) + '. [' + r.action + '] ' + r.id + '：' + cond + '\n     理由：' + r.reason
          })]
      if (errors.length > 0) lines.push('⚠ 规则问题：\n  ' + errors.join('\n  '))
      return {
        ok: errors.length === 0, ruleCount: compiled.rules.length, errors,
        rulesJson: JSON.stringify(raw), rendered: lines.join('\n'),
      }
    },
  })

  const auditTool: ToolDefinition = defineTool({
    name: 'trigger_audit',
    deferLoading: true,
    description:
      '审计面：看**已处置**的 Trigger（drop / direct / routed）及其处置理由与投递对象。'
      + '★ 与 `trigger_pending` 互补：那个看「还没处置的」，这个看「处置过的」。'
      + '用途：验证某条事件**到底有没有被投出去、投给了谁**（`direct` 带 workerId 与投递结果）。',
    parameters: {
      limit: { type: 'number', description: '条数上限（缺省 20）' },
      action: { type: 'string', description: '只看某处置动作（drop / direct / routed）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          total: { type: 'number', required: true },
          rows: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
            triggerId: { type: 'string', required: true },
            threadId: { type: 'string', required: true },
            action: { type: 'string', required: true },
            by: { type: 'string', required: true },
            workerId: { type: 'string', required: true },
            note: { type: 'string', required: true },
            atMs: { type: 'number', required: true },
          } } },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_a, v: any) => [{ type: 'text', text: String((v as Record<string, unknown>)['rendered']) }],
    },
    async execute(args: { limit?: number; action?: string }) {
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 20
      const tl = loadTriggers(dir)
      const dl = loadDispositions(dir)
      let rows = disposedOf(tl.items, dl.items)
      const act = (args.action ?? '').trim()
      if (act !== '') rows = rows.filter((r) => r.disposition.action === act)
      const shown = rows.slice(0, limit).map((r) => ({
        triggerId: r.trigger.id, threadId: r.trigger.threadId, action: r.disposition.action,
        by: r.disposition.by, workerId: r.disposition.workerId ?? '', note: r.disposition.note, atMs: r.disposition.atMs,
      }))
      const lines = shown.length === 0
        ? ['📭 无已处置记录']
        : ['🗂 已处置 ' + rows.length + ' 条（显示 ' + shown.length + '）：',
          ...shown.map((r) => '· [' + r.action + '] ' + r.triggerId + ' · ' + r.threadId
            + (r.workerId !== '' ? ' → ' + r.workerId : '') + ' · by ' + r.by + '\n  ' + r.note)]
      return { ok: true, total: rows.length, rows: shown, rendered: lines.join('\n') }
    },
  })

  const allTools: ToolDefinition[] = [
    emitTool, pendingTool, routeTool, subscribeTool, unsubscribeTool, threadsTool, statusTool, rulesTool, auditTool,
  ]
  for (const t of allTools) ctx.tools.register(t)
}
