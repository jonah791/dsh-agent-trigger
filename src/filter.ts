/**
 * 程序层过滤（Fast Path）—— 确定性规则引擎（纯函数 · 零 IO）。
 *
 * ★★ 三态是核心（`drop` / `pass` / `defer`），**不是两态**。
 *
 * 文章的「两级串联」要求程序层只做**它能确定的事**：
 *   · 明显无关 → `drop`（省掉一次模型调用）
 *   · 明显要行动 → `pass`（省掉一次判断）
 *   · **判不了 → `defer`**（交给语义层）
 *
 * 为什么不能只有 drop/pass：程序层**恰恰判不了模糊情况**，而模糊是绝大多数。
 *   只有两态时，「判不了」会被静默折进某一侧——
 *   折 `drop` = **漏事件**（且漏得无声无息，因为它被记成了一次正常判定）；
 *   折 `pass` = **洪水**（每个事件都过一次模型，等于没有 Fast Path）。
 *   ⇒ `defer` 必须是一等状态：它让「我没判」和「我判了」在读数上**可区分**。
 *
 * ⚠ 这个区分同时是**审计把手**：`defer` 的计数 = 程序层覆盖率的缺口。
 *   数不出它，就只能说「有过滤」，不能说「过滤拦住了多少」。
 *
 * 规则纪律：
 *   · **顺序敏感**，第一条命中的规则生效（所以「兜底规则」必须放最后，且必须显式写）。
 *   · **坏规则响亮报错**（`errors` 非空时调用侧必须报出）——
 *     静默跳过一条坏规则 = 那条规则本来要拦的东西全部漏过，而读数上毫无异常。
 *   · 正则**不加 `g` 标志**（`g` 会让 `test()` 带状态，同一规则对同一输入结果不稳定）。
 */
import type { Trigger } from './trigger.ts'

/** 程序层能下的两个确定结论（`defer` 不是规则动作，是「没有规则命中」）。 */
export type FilterAction = 'drop' | 'pass'

/** 一条确定性规则。字段全缺省 = 匹配一切（兜底规则，要有意识地写）。 */
export interface FilterRule {
  /** 规则 id（审计用：判定结果要能指回是哪条规则下的） */
  id: string
  /** 来源精确匹配；缺省 = 任意来源 */
  source?: string
  /** 发送者正则；缺省 = 任意 */
  fromPattern?: string
  /** 内容正则；缺省 = 任意 */
  textPattern?: string
  /** 命中后做什么 */
  action: FilterAction
  /** 人话理由（写进审计：将来读的人要知道**为什么**这条规则存在） */
  reason: string
}

/** 编译后的规则（正则已就绪，判定时不再编译）。 */
export interface CompiledRule {
  rule: FilterRule
  fromRe: RegExp | null
  textRe: RegExp | null
}

export interface CompileResult {
  rules: CompiledRule[]
  /** 坏规则的原因清单 —— **非空时调用侧必须报出**（不许静默丢弃） */
  errors: string[]
}

/** 正则长度上限（防灾难性回溯：超长模式一律拒绝）。 */
export const PATTERN_MAX = 400
/** 规则条数上限（防配置膨胀把每个事件都拖慢）。 */
export const RULES_MAX = 200

function compileOne(pattern: unknown, field: string, ruleId: string, errors: string[]): RegExp | null {
  if (pattern === undefined || pattern === null || pattern === '') return null
  if (typeof pattern !== 'string') {
    errors.push('规则 ' + ruleId + ' 的 ' + field + ' 不是字符串（实际 ' + typeof pattern + '）⇒ 该规则已跳过')
    return null
  }
  if (pattern.length > PATTERN_MAX) {
    errors.push('规则 ' + ruleId + ' 的 ' + field + ' 超长（' + pattern.length + ' > ' + PATTERN_MAX + '）⇒ 该规则已跳过')
    return null
  }
  try {
    // ⚠ 不加 `g`：带状态的 `test()` 会让同一规则对同一输入时真时假
    return new RegExp(pattern)
  } catch (e) {
    errors.push('规则 ' + ruleId + ' 的 ' + field + ' 不是合法正则（' + String(e) + '）⇒ 该规则已跳过')
    return null
  }
}

/**
 * 编译规则表。
 *
 * ⚠ **返回值里的 `errors` 是产出的一部分，不是日志**：调用侧（工具面）必须把它渲染给读的人。
 *   一条坏规则被静默跳过，与「这条规则不存在」在行为上同形，但后者是有意的、前者是事故。
 */
export function compileRules(raw: readonly unknown[]): CompileResult {
  const rules: CompiledRule[] = []
  const errors: string[] = []
  if (raw.length > RULES_MAX) {
    errors.push('规则数超上限（' + raw.length + ' > ' + RULES_MAX + '）⇒ 只编译前 ' + RULES_MAX + ' 条')
  }
  const slice = raw.slice(0, RULES_MAX)
  for (let i = 0; i < slice.length; i++) {
    const item = slice[i]
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      errors.push('第 ' + (i + 1) + ' 条规则不是对象 ⇒ 已跳过')
      continue
    }
    const o = item as Record<string, unknown>
    const id = typeof o['id'] === 'string' && o['id'].trim() !== '' ? o['id'].trim() : 'rule#' + (i + 1)
    const action = o['action']
    if (action !== 'drop' && action !== 'pass') {
      errors.push('规则 ' + id + ' 的 action 非法（' + String(action) + '，只允许 drop/pass）⇒ 该规则已跳过')
      continue
    }
    const before = errors.length
    const fromRe = compileOne(o['fromPattern'], 'fromPattern', id, errors)
    const textRe = compileOne(o['textPattern'], 'textPattern', id, errors)
    // 正则编译失败 ⇒ 整条规则跳过：把坏字段当「无约束」会让规则**匹配范围意外变大**
    // （本该只拦某个来源的规则变成拦全部），这比跳过危险得多。
    if (errors.length > before) continue
    const source = typeof o['source'] === 'string' && o['source'].trim() !== '' ? o['source'].trim() : undefined
    rules.push({
      rule: {
        id,
        ...(source !== undefined ? { source } : {}),
        ...(typeof o['fromPattern'] === 'string' && o['fromPattern'] !== '' ? { fromPattern: o['fromPattern'] } : {}),
        ...(typeof o['textPattern'] === 'string' && o['textPattern'] !== '' ? { textPattern: o['textPattern'] } : {}),
        action,
        reason: typeof o['reason'] === 'string' && o['reason'].trim() !== '' ? o['reason'].trim() : '(未写理由)',
      },
      fromRe,
      textRe,
    })
  }
  return { rules, errors }
}

/** 判定结果 —— 三态。 */
export type FilterVerdict =
  | { action: 'drop'; ruleId: string; reason: string }
  | { action: 'pass'; ruleId: string; reason: string }
  | { action: 'defer'; ruleId: null; reason: string }

function matches(c: CompiledRule, t: Trigger): boolean {
  const r = c.rule
  if (r.source !== undefined && r.source !== t.source) return false
  if (c.fromRe !== null && !c.fromRe.test(t.from)) return false
  if (c.textRe !== null && !c.textRe.test(t.text)) return false
  return true
}

/**
 * 对一个 Trigger 下判定。**第一条命中的规则生效**；无命中 ⇒ `defer`。
 *
 * ⚠ 空规则表 ⇒ 全部 `defer`。这是**正确的缺省**：
 *   没有配置规则时，「把所有事件都交给语义层」是唯一不会漏事件的保守行为；
 *   若缺省成 drop，装上插件的那一刻所有事件就静默消失了。
 */
export function evaluate(rules: readonly CompiledRule[], t: Trigger): FilterVerdict {
  for (const c of rules) {
    if (!matches(c, t)) continue
    if (c.rule.action === 'drop') return { action: 'drop', ruleId: c.rule.id, reason: c.rule.reason }
    return { action: 'pass', ruleId: c.rule.id, reason: c.rule.reason }
  }
  return { action: 'defer', ruleId: null, reason: '无规则命中 ⇒ 交语义层' }
}

/**
 * 缺省规则表 —— **故意为空**。
 *
 * 理由见 `evaluate` 的注释：缺省必须是「全部 defer」。
 * 真正该 drop 的东西（比如 Telegram 的非 owner 消息）应由**源侧**在 emit 之前就挡掉，
 * 而不是靠这里的事后规则——源侧挡掉还能省一次落盘。
 */
export const DEFAULT_RULES: readonly FilterRule[] = []
