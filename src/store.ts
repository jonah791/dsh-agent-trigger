/**
 * 事件层的持久化（IO 层）。
 *
 * ★ 设计判据：**两条 append-only 流，状态靠 join 算**。
 *   · `triggers.jsonl`   —— 只 append 事件本身（**永不修改**）
 *   · `dispositions.jsonl` —— 只 append 处置决定（**永不修改**）
 *   ⇒ `pending` = 「有 Trigger 但还没有 disposition」的差集。
 *
 * 为什么不做成「一个可变状态文件」：可变文件在中途被杀时**没有中间态**——
 *   要么旧要么新，而「旧」会让已经投递过的事件被重新投递（重复打扰），
 *   「新」会让未投递的被记成已投递（**静默丢失**）。两个都是不可观测的错。
 *   append-only 没有这个问题：写一半的行读的时候跳过（且**要报出来**，不静默吞）。
 *
 * ⚠ 滚动（`compact`）只保留最近 N 条 —— 但**只滚 Trigger 流，不滚处置流**？
 *   不行：处置流引用 triggerId，滚掉 Trigger 后处置记录会指向不存在的事件。
 *   ⇒ 两者按**同一个 cutoff 时刻**一起滚，保持可 join。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isSubscription, isTrigger, type Subscription, type Trigger } from './trigger.ts'

export interface Disposition {
  triggerId: string
  /** `drop` 程序层丢弃 / `direct` 订阅直通 / `routed` Router 分派 / `deferred` 留给下一轮 */
  action: 'drop' | 'direct' | 'routed' | 'deferred'
  atMs: number
  /** 谁下的决定（`fast-path` / `subscription` / `router:<sessionId>` / 工具调用者） */
  by: string
  /** 人话理由（将来读的人要知道为什么） */
  note: string
  /** 投递到的 Worker（`direct` / `routed` 时有） */
  workerId?: string
}

/** 保留窗口：Trigger 流超过 `TRIGGER_KEEP` 条时滚到 `TRIGGER_KEEP_AFTER`。 */
export const TRIGGER_KEEP = 5000
export const TRIGGER_KEEP_AFTER = 2000

export function triggerDirFiles(dir: string): {
  triggers: string
  dispositions: string
  subscriptions: string
  rules: string
  routeTrace: string
} {
  return {
    triggers: join(dir, 'triggers.jsonl'),
    dispositions: join(dir, 'dispositions.jsonl'),
    subscriptions: join(dir, 'subscriptions.json'),
    rules: join(dir, 'rules.json'),
    routeTrace: join(dir, 'route-trace.jsonl'),
  }
}

export function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

/**
 * 读一个 JSONL 文件 —— **坏行不静默吞**：返回 `badLines` 让调用侧报出。
 *
 * 判据：`badLines > 0` 意味着「这个文件里有一些行读不出来」，
 *   它可能是写到一半被杀（正常，跳过即可），也可能是文件被手改坏（要人看）。
 *   两者在**这里**不可区分 ⇒ 只报事实，不猜原因。
 */
export function readJsonl<T>(
  path: string,
  parse: (v: unknown) => T | null,
  limit = 0,
): { items: T[]; badLines: number; missing: boolean } {
  if (!existsSync(path)) return { items: [], badLines: 0, missing: true }
  let raw = ''
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return { items: [], badLines: 0, missing: true }
  }
  const lines = raw.split('\n')
  const items: T[] = []
  let badLines = 0
  for (const line of lines) {
    const s = line.trim()
    if (s === '') continue
    let parsed: unknown = null
    try {
      parsed = JSON.parse(s)
    } catch {
      badLines += 1
      continue
    }
    const item = parse(parsed)
    if (item === null) {
      badLines += 1
      continue
    }
    items.push(item)
  }
  return { items: limit > 0 ? items.slice(-limit) : items, badLines, missing: false }
}

/** 追加一行（原子性由单行 append 保证；跨行不保证，也不需要）。 */
export function appendJsonl(path: string, obj: unknown): void {
  appendFileSync(path, JSON.stringify(obj) + '\n', 'utf8')
}

/** 原子写整个文件（先 tmp 再 rename —— 中途被杀不会留下半截文件）。 */
export function writeJsonAtomic(path: string, obj: unknown): void {
  const tmp = path + '.tmp-' + String(process.pid)
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8')
  renameSync(tmp, path)
}

function parseDisposition(v: unknown): Disposition | null {
  if (v === null || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const action = o['action']
  if (action !== 'drop' && action !== 'direct' && action !== 'routed' && action !== 'deferred') return null
  if (typeof o['triggerId'] !== 'string' || o['triggerId'] === '') return null
  if (typeof o['atMs'] !== 'number') return null
  return {
    triggerId: o['triggerId'],
    action,
    atMs: o['atMs'],
    by: typeof o['by'] === 'string' ? o['by'] : '',
    note: typeof o['note'] === 'string' ? o['note'] : '',
    ...(typeof o['workerId'] === 'string' ? { workerId: o['workerId'] } : {}),
  }
}

export function loadTriggers(dir: string, limit = 0): { items: Trigger[]; badLines: number; missing: boolean } {
  return readJsonl(triggerDirFiles(dir).triggers, (v) => (isTrigger(v) ? v : null), limit)
}

export function appendTrigger(dir: string, t: Trigger): void {
  ensureDir(dir)
  appendJsonl(triggerDirFiles(dir).triggers, t)
}

export function loadDispositions(dir: string, limit = 0): { items: Disposition[]; badLines: number; missing: boolean } {
  return readJsonl(triggerDirFiles(dir).dispositions, parseDisposition, limit)
}

export function appendDisposition(dir: string, d: Disposition): void {
  ensureDir(dir)
  appendJsonl(triggerDirFiles(dir).dispositions, d)
}

/** 路由审计（每次投递/直通都记一行 —— 「这条路真的走过」的唯一可读证据）。 */
export function appendRouteTrace(dir: string, row: Record<string, unknown>): void {
  ensureDir(dir)
  appendJsonl(triggerDirFiles(dir).routeTrace, { ...row, atMs: typeof row['atMs'] === 'number' ? row['atMs'] : Date.now() })
}

export function loadSubscriptions(dir: string): { items: Subscription[]; error: string | null } {
  const path = triggerDirFiles(dir).subscriptions
  if (!existsSync(path)) return { items: [], error: null }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    const arr = Array.isArray(raw) ? raw : (raw !== null && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>)['items']) ? (raw as Record<string, unknown>)['items'] as unknown[] : [])
    const items = arr.filter(isSubscription)
    // 校验失败的条数要报出来（「读不到」与「没有」是两件事）
    const dropped = arr.length - items.length
    return { items, error: dropped > 0 ? '订阅表有 ' + dropped + ' 条不合法的记录（已跳过）' : null }
  } catch (e) {
    return { items: [], error: '订阅表读不到：' + String(e) }
  }
}

export function saveSubscriptions(dir: string, subs: readonly Subscription[]): void {
  ensureDir(dir)
  writeJsonAtomic(triggerDirFiles(dir).subscriptions, subs)
}

export function loadRules(dir: string): { rules: unknown[]; error: string | null } {
  const path = triggerDirFiles(dir).rules
  if (!existsSync(path)) return { rules: [], error: null }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    const arr = Array.isArray(raw) ? raw : []
    return { rules: arr, error: null }
  } catch (e) {
    return { rules: [], error: '规则表读不到：' + String(e) }
  }
}

export function saveRules(dir: string, rules: readonly unknown[]): void {
  ensureDir(dir)
  writeJsonAtomic(triggerDirFiles(dir).rules, rules)
}

/**
 * `pending` —— 「有 Trigger 但没有 disposition」的差集（按时间升序）。
 *
 * ★ 口径：**每个 triggerId 取最后一条 disposition**（同一事件被多次处置时以最新为准）。
 *   不取「第一条」的理由：`deferred`（留给下一轮）之后可以再被 `routed`，
 *   取第一条会让它永远停在 pending 里出不来。
 */
export function pendingOf(triggers: readonly Trigger[], dispositions: readonly Disposition[]): Trigger[] {
  const last = new Map<string, Disposition>()
  for (const d of dispositions) last.set(d.triggerId, d)
  const out: Trigger[] = []
  for (const t of triggers) {
    const d = last.get(t.id)
    if (d === undefined) {
      out.push(t)
      continue
    }
    if (d.action === 'deferred') out.push(t)
  }
  return out.sort((a, b) => a.atMs - b.atMs)
}

/** 已处置的 Trigger（按处置动作分桶 —— 审计面）。 */
export function disposedOf(triggers: readonly Trigger[], dispositions: readonly Disposition[]): Array<{ trigger: Trigger; disposition: Disposition }> {
  const last = new Map<string, Disposition>()
  for (const d of dispositions) last.set(d.triggerId, d)
  const out: Array<{ trigger: Trigger; disposition: Disposition }> = []
  for (const t of triggers) {
    const d = last.get(t.id)
    if (d === undefined || d.action === 'deferred') continue
    out.push({ trigger: t, disposition: d })
  }
  return out.sort((a, b) => b.disposition.atMs - a.disposition.atMs)
}

/**
 * 滚动：Trigger 流超过 `TRIGGER_KEEP` 时，把两条流一起截到最近 `TRIGGER_KEEP_AFTER` 条。
 *
 * ⚠ 两条流**必须用同一个 cutoff**（见文件头注）。实现上：先算保留的 Trigger id 集，
 *   再按「处置流里 triggerId 在该集合内」过滤 —— 这比按行数截更准
 *   （处置流里可能有多条 deferred 记录指向同一个 Trigger）。
 *
 * 返回是否真的滚过（可观测：滚了多少条）。
 */
export function compactIfNeeded(dir: string): { compacted: boolean; keptTriggers: number; keptDispositions: number } {
  const files = triggerDirFiles(dir)
  if (!existsSync(files.triggers)) return { compacted: false, keptTriggers: 0, keptDispositions: 0 }
  let size = 0
  try {
    size = statSync(files.triggers).size
  } catch {
    return { compacted: false, keptTriggers: 0, keptDispositions: 0 }
  }
  // 按行数判断更准，但数行要全读；用字节数做粗判，超过阈值再全读
  if (size < 2_000_000) return { compacted: false, keptTriggers: 0, keptDispositions: 0 }
  const t = loadTriggers(dir)
  if (t.items.length <= TRIGGER_KEEP) return { compacted: false, keptTriggers: t.items.length, keptDispositions: 0 }
  const keep = t.items.slice(-TRIGGER_KEEP_AFTER)
  const keepIds = new Set(keep.map((x) => x.id))
  const d = loadDispositions(dir)
  const keepD = d.items.filter((x) => keepIds.has(x.triggerId))
  const tmpT = files.triggers + '.tmp-' + String(process.pid)
  writeFileSync(tmpT, keep.map((x) => JSON.stringify(x)).join('\n') + (keep.length > 0 ? '\n' : ''), 'utf8')
  renameSync(tmpT, files.triggers)
  const tmpD = files.dispositions + '.tmp-' + String(process.pid)
  writeFileSync(tmpD, keepD.map((x) => JSON.stringify(x)).join('\n') + (keepD.length > 0 ? '\n' : ''), 'utf8')
  renameSync(tmpD, files.dispositions)
  return { compacted: true, keptTriggers: keep.length, keptDispositions: keepD.length }
}
