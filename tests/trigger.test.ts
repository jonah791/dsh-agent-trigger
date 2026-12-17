/**
 * Trigger / Thread / Subscription 的契约测试（纯层，零 IO）。
 *
 * 判据重点：
 *   · **Thread 归属由源决定，插件不猜语义**（threadKey > from > default）
 *   · **Thread 表是投影不是真源**（从事件流现算 ⇒ 不可能与事件流分叉）
 *   · **订阅只认 active**（取消后保留记录但不再投递）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildTrigger, isSubscription, isTrigger, newSubscriptionId, newTriggerId,
  normalizeText, normalizeThreadKey, projectThreads, subscribersOf,
  threadIdOf, threadKeyOf, threadsOfWorker, TRIGGER_TEXT_MAX,
  type Subscription, type Trigger,
} from '../src/trigger.ts'

const NOW = 1_700_000_000_000

test('threadKeyOf：显式 key 优先于 from', () => {
  assert.equal(threadKeyOf({ threadKey: 'chat-42', from: 'owner' }), 'chat-42')
  assert.equal(threadKeyOf({ from: 'owner' }), 'owner')
  assert.equal(threadKeyOf({}), 'default')
  assert.equal(threadKeyOf({ threadKey: '   ', from: 'owner' }), 'owner', '空白 key 视同没给')
})

test('threadKeyOf：控制字符被清掉（id 要可读可 grep）', () => {
  assert.equal(threadKeyOf({ threadKey: 'a\u0000b\nc' }), 'a b c')
})

test('threadKeyOf：超长截断到上限', () => {
  const k = threadKeyOf({ threadKey: 'x'.repeat(200) })
  assert.equal(k.length, 64)
})

test('normalizeThreadKey：非字符串 ⇒ null', () => {
  assert.equal(normalizeThreadKey(undefined), null)
  assert.equal(normalizeThreadKey(123), null)
  assert.equal(normalizeThreadKey(''), null)
})

test('threadIdOf 形如 source:key', () => {
  assert.equal(threadIdOf('telegram', 'owner'), 'telegram:owner')
})

test('buildTrigger：缺省值与推导', () => {
  const t = buildTrigger({ source: 'telegram', text: 'hi' }, NOW)
  assert.equal(t.source, 'telegram')
  assert.equal(t.kind, 'event')
  assert.equal(t.threadId, 'telegram:default')
  assert.equal(t.atMs, NOW)
  assert.match(t.id, /^trg-/)
  assert.deepEqual(t.meta, {})
})

test('buildTrigger：源侧时刻优先于接收时刻（投机执行要用前者）', () => {
  const t = buildTrigger({ source: 'telegram', text: 'hi', atMs: NOW - 60_000 }, NOW)
  assert.equal(t.atMs, NOW - 60_000)
})

test('buildTrigger：稳定 id 优先（源给了就用源的）', () => {
  const t = buildTrigger({ source: 'telegram', text: 'hi', id: 'update-998' }, NOW)
  assert.equal(t.id, 'update-998')
})

test('buildTrigger：空 id / 超长 id 的处理', () => {
  assert.match(buildTrigger({ source: 'x', text: '', id: '   ' }, NOW).id, /^trg-/)
  assert.equal(buildTrigger({ source: 'x', text: '', id: 'y'.repeat(200) }, NOW).id.length, 96)
})

test('normalizeText：保留换行与制表，其余控制字符压成空格', () => {
  assert.equal(normalizeText('a\nb\tc\u0001d'), 'a\nb\tc d')
})

test('normalizeText：超长截断并标注原长', () => {
  const s = normalizeText('x'.repeat(TRIGGER_TEXT_MAX + 50))
  assert.ok(s.length > TRIGGER_TEXT_MAX)
  assert.match(s, /已截断，原文 4050 字符/)
})

test('isTrigger：合法对象通过', () => {
  assert.equal(isTrigger(buildTrigger({ source: 'x', text: 'y' }, NOW)), true)
})

test('isTrigger：缺字段 / 类型错 ⇒ 拒绝（文件可被手改，不能信）', () => {
  assert.equal(isTrigger(null), false)
  assert.equal(isTrigger({}), false)
  assert.equal(isTrigger({ id: 'a', source: 'b', kind: 'c', threadId: 'd', from: '', text: '', atMs: NaN, meta: {} }), false)
  assert.equal(isTrigger({ id: 'a', source: 'b', kind: 'c', threadId: 'd', from: '', text: '', atMs: 1, meta: [] }), false)
})

test('projectThreads：同一 Thread 聚合出 first/last/count', () => {
  const a = buildTrigger({ source: 'telegram', text: '1', threadKey: 'chat', atMs: 100 }, NOW)
  const b = buildTrigger({ source: 'telegram', text: '2', threadKey: 'chat', atMs: 300 }, NOW)
  const c = buildTrigger({ source: 'telegram', text: '3', threadKey: 'chat', atMs: 200 }, NOW)
  const ths = projectThreads([a, b, c])
  assert.equal(ths.length, 1)
  const th = ths[0]!
  assert.equal(th.id, 'telegram:chat')
  assert.equal(th.key, 'chat')
  assert.equal(th.count, 3)
  assert.equal(th.firstAtMs, 100)
  assert.equal(th.lastAtMs, 300)
})

test('projectThreads：多个 Thread 按最近事件降序', () => {
  const a = buildTrigger({ source: 'telegram', text: '1', threadKey: 'a', atMs: 100 }, NOW)
  const b = buildTrigger({ source: 'intel', text: '2', threadKey: 'b', atMs: 500 }, NOW)
  const ths = projectThreads([a, b])
  assert.equal(ths.length, 2)
  assert.equal(ths[0]?.id, 'intel:b', '最近的排前面')
})

test('projectThreads：空流 ⇒ 空表（不是报错）', () => {
  assert.deepEqual(projectThreads([]), [])
})

function sub(o: Partial<Subscription> = {}): Subscription {
  return {
    id: o.id ?? 'sub-1',
    threadId: o.threadId ?? 'telegram:owner',
    workerId: o.workerId ?? 'sess-a',
    workerKind: o.workerKind ?? 'session',
    createdAtMs: o.createdAtMs ?? NOW,
    createdBy: o.createdBy ?? 'test',
    active: o.active ?? true,
    delivered: o.delivered ?? 0,
    lastDeliveredAtMs: o.lastDeliveredAtMs ?? 0,
  }
}

test('subscribersOf：只返回 active 订阅', () => {
  const subs = [
    sub({ id: 's1', workerId: 'w1', active: true }),
    sub({ id: 's2', workerId: 'w2', active: false }),
    sub({ id: 's3', workerId: 'w3', threadId: 'other', active: true }),
  ]
  const got = subscribersOf(subs, 'telegram:owner')
  assert.equal(got.length, 1)
  assert.equal(got[0]?.workerId, 'w1')
})

test('threadsOfWorker：一个 Worker 可订阅多个 Thread（多对多）', () => {
  const subs = [
    sub({ id: 's1', threadId: 'a:1', workerId: 'w1' }),
    sub({ id: 's2', threadId: 'b:2', workerId: 'w1' }),
    sub({ id: 's3', threadId: 'c:3', workerId: 'w2' }),
  ]
  assert.deepEqual(threadsOfWorker(subs, 'w1').sort(), ['a:1', 'b:2'])
})

test('★ newSubscriptionId：同一 (thread, worker) 恒同 id（结构性的幂等，不靠调用点记性）', () => {
  assert.equal(
    newSubscriptionId('t:1', 'w1'),
    newSubscriptionId('t:1', 'w1'),
    'id 只由 (thread, worker) 决定 —— 调用点忘查重时得到同一个 id，而不是两条平行记录',
  )
  assert.notEqual(newSubscriptionId('t:1', 'w1'), newSubscriptionId('t:1', 'w2'))
  assert.notEqual(newSubscriptionId('t:1', 'w1'), newSubscriptionId('t:2', 'w1'))
})

test('newTriggerId：不同时刻不同 id', () => {
  assert.notEqual(newTriggerId(NOW), newTriggerId(NOW + 1))
})

test('isSubscription：合法通过，缺 active 拒绝', () => {
  assert.equal(isSubscription(sub()), true)
  const bad = { ...sub() } as Record<string, unknown>
  delete bad['active']
  assert.equal(isSubscription(bad), false)
  assert.equal(isSubscription({ ...sub(), workerKind: 'bogus' }), false)
})
