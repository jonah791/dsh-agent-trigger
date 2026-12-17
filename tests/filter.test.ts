/**
 * 程序层过滤（Fast Path）的判据测试。
 *
 * ★ 本文件的核心不是「规则能命中」，而是**三态边界**与**坏规则的行为**：
 *   · 空规则 ⇒ 必须全部 `defer`（缺省不能是 drop，否则装上插件那一刻所有事件就静默消失）
 *   · 坏正则 ⇒ 规则必须**整条跳过**，且错误要报出来
 *     （尸体样本：若把坏字段当「无约束」，规则会从「只拦某个来源」变成「拦全部」——
 *      那是比跳过危险得多的失效形态，而且**读数上毫无异常**）
 *   · `defer` 与 `drop` 在输出形状上必须可区分（否则「我没判」会被读成「我判了」）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compileRules, evaluate, DEFAULT_RULES } from '../src/filter.ts'
import { buildTrigger } from '../src/trigger.ts'

function trig(o: { source?: string; text?: string; from?: string; kind?: string } = {}) {
  return buildTrigger({
    source: o.source ?? 'telegram',
    kind: o.kind ?? 'message',
    text: o.text ?? 'hello',
    from: o.from ?? 'owner',
  }, 1_700_000_000_000)
}

test('空规则表 ⇒ 全部 defer（保守缺省：不漏事件）', () => {
  const { rules, errors } = compileRules(DEFAULT_RULES)
  assert.equal(errors.length, 0)
  const v = evaluate(rules, trig())
  assert.equal(v.action, 'defer')
  assert.equal(v.ruleId, null)
})

test('drop 规则命中 ⇒ drop，且带规则 id 与理由', () => {
  const { rules, errors } = compileRules([
    { id: 'no-noise', source: 'telegram', textPattern: '^/spam', action: 'drop', reason: '垃圾消息' },
  ])
  assert.equal(errors.length, 0)
  const v = evaluate(rules, trig({ text: '/spam 广告' }))
  assert.equal(v.action, 'drop')
  assert.equal(v.action === 'drop' ? v.ruleId : '', 'no-noise')
  assert.equal(v.action === 'drop' ? v.reason : '', '垃圾消息')
})

test('drop 规则不命中 ⇒ defer（不是 pass —— 没命中就是没判）', () => {
  const { rules } = compileRules([
    { id: 'no-noise', textPattern: '^/spam', action: 'drop', reason: '垃圾消息' },
  ])
  const v = evaluate(rules, trig({ text: '正常消息' }))
  assert.equal(v.action, 'defer')
})

test('pass 规则命中 ⇒ pass（程序层已判定「明显要行动」）', () => {
  const { rules } = compileRules([
    { id: 'owner-dm', source: 'telegram', fromPattern: '^owner$', action: 'pass', reason: '主人直呼' },
  ])
  const v = evaluate(rules, trig({ from: 'owner' }))
  assert.equal(v.action, 'pass')
})

test('★ 顺序敏感：第一条命中的规则生效', () => {
  const { rules } = compileRules([
    { id: 'first', textPattern: 'hello', action: 'drop', reason: '先写的' },
    { id: 'second', textPattern: 'hello', action: 'pass', reason: '后写的' },
  ])
  const v = evaluate(rules, trig({ text: 'hello world' }))
  assert.equal(v.action, 'drop')
  assert.equal(v.action === 'drop' ? v.ruleId : '', 'first')
})

test('★ 尸体样本：坏正则必须让整条规则跳过，且错误报出（不许静默变成「匹配一切」）', () => {
  const { rules, errors } = compileRules([
    { id: 'broken', textPattern: '([unclosed', action: 'drop', reason: '本意只拦某类消息' },
  ])
  // ① 错误必须报出
  assert.equal(errors.length, 1, '坏正则必须产生一条 error')
  assert.match(errors[0] ?? '', /broken/)
  // ② 规则必须整条消失（不是「忽略该字段后仍然生效」）
  assert.equal(rules.length, 0, '坏规则必须整条跳过')
  // ③ 后果验证：本该被拦的事件**没有被拦**（证明失效方向是「漏」而不是「误杀全部」）
  const v = evaluate(rules, trig({ text: '([unclosed 别的消息' }))
  assert.equal(v.action, 'defer', '规则失效后应落到 defer（交语义层），不是 drop')
})

test('★ 尸体样本：action 非法 ⇒ 规则跳过且报错', () => {
  const { rules, errors } = compileRules([
    { id: 'typo', source: 'telegram', action: 'dorp', reason: '打错字' },
  ])
  assert.equal(rules.length, 0)
  assert.equal(errors.length, 1)
  assert.match(errors[0] ?? '', /dorp/)
})

test('source 精确匹配：不同来源不命中', () => {
  const { rules } = compileRules([
    { id: 'only-intel', source: 'intel', action: 'drop', reason: '情报默认丢' },
  ])
  assert.equal(evaluate(rules, trig({ source: 'telegram' })).action, 'defer')
  assert.equal(evaluate(rules, trig({ source: 'intel' })).action, 'drop')
})

test('无约束规则 ⇒ 匹配一切（兜底规则；要有意识地写）', () => {
  const { rules } = compileRules([
    { id: 'catch-all', action: 'drop', reason: '全丢（危险，仅作兜底示例）' },
  ])
  assert.equal(rules.length, 1)
  assert.equal(evaluate(rules, trig({ source: '任意', text: '任意' })).action, 'drop')
})

test('★ 正则不带 g：同一规则对同一输入反复判定结果一致', () => {
  const { rules } = compileRules([
    { id: 'sticky-check', textPattern: 'a', action: 'pass', reason: '测试状态性' },
  ])
  const t = trig({ text: 'aaa' })
  const r1 = evaluate(rules, t).action
  const r2 = evaluate(rules, t).action
  const r3 = evaluate(rules, t).action
  assert.equal(r1, 'pass')
  assert.equal(r2, 'pass', '第二次判定必须与第一次一致（带 g 的 test 会时真时假）')
  assert.equal(r3, 'pass')
})

test('非对象规则 ⇒ 跳过并报错（不静默）', () => {
  const { rules, errors } = compileRules([null, 'not-an-object', { id: 'ok', action: 'pass', reason: 'ok' }])
  assert.equal(rules.length, 1)
  assert.equal(errors.length, 2)
})

test('缺 id / 缺 reason 时给出可读的缺省值（不因此丢弃规则）', () => {
  const { rules, errors } = compileRules([{ action: 'pass' }])
  assert.equal(errors.length, 0)
  assert.equal(rules.length, 1)
  assert.equal(rules[0]?.rule.id, 'rule#1')
  assert.equal(rules[0]?.rule.reason, '(未写理由)')
})

test('超长正则被拒绝（防灾难性回溯）', () => {
  const long = 'a'.repeat(500)
  const { rules, errors } = compileRules([{ id: 'long', textPattern: long, action: 'drop', reason: 'x' }])
  assert.equal(rules.length, 0)
  assert.equal(errors.length, 1)
  assert.match(errors[0] ?? '', /超长/)
})
