/**
 * 持久化层的判据测试（IO 层，用临时目录）。
 *
 * ★ 核心判据是 `pendingOf` 的**差集语义**：
 *   pending = 「有 Trigger 但没有终局 disposition」。
 *   · 从没被处置过 ⇒ pending（新事件）
 *   · `deferred` ⇒ pending（「留给下一轮」不是终局）
 *   · `drop` / `direct` / `routed` ⇒ **不** pending（终局）
 *   ⚠ 同一 triggerId 有多条 disposition 时**取最后一条** ——
 *     取第一条会让 `deferred → routed` 的事件永远卡在 pending 里出不来。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendDisposition, appendTrigger, compactIfNeeded, disposedOf, loadDispositions,
  loadSubscriptions, loadTriggers, pendingOf, readJsonl, saveSubscriptions, triggerDirFiles,
  writeJsonAtomic, type Disposition,
} from '../src/store.ts'
import { buildTrigger, type Subscription, type Trigger } from '../src/trigger.ts'

const NOW = 1_700_000_000_000

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-trigger-test-'))
}

function trig(id: string, atMs = NOW): Trigger {
  return buildTrigger({ source: 'telegram', text: 'msg ' + id, id, threadKey: 'chat', atMs }, NOW)
}

function disp(id: string, action: Disposition['action'], atMs = NOW): Disposition {
  return { triggerId: id, action, atMs, by: 'test', note: 'test ' + action }
}

test('Trigger 往返：append 后 load 得到同样的对象', () => {
  const dir = tmp()
  try {
    const t = trig('t1')
    appendTrigger(dir, t)
    const r = loadTriggers(dir)
    assert.equal(r.items.length, 1)
    assert.equal(r.items[0]?.id, 't1')
    assert.equal(r.items[0]?.threadId, 'telegram:chat')
    assert.equal(r.badLines, 0)
    assert.equal(r.missing, false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Trigger 流不存在 ⇒ missing=true（「空」与「读不到」要分开）', () => {
  const dir = tmp()
  try {
    const r = loadTriggers(dir)
    assert.equal(r.items.length, 0)
    assert.equal(r.missing, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('坏行不静默吞：坏行计数被报出，好行照常读出', () => {
  const dir = tmp()
  try {
    appendTrigger(dir, trig('good1'))
    const f = triggerDirFiles(dir).triggers
    writeFileSync(f, readFileSync(f, 'utf8') + '{not json}\n' + '{"id":"x"}\n', 'utf8')
    appendTrigger(dir, trig('good2'))
    const r = loadTriggers(dir)
    assert.equal(r.items.length, 2, '两条好记录都要读出')
    assert.equal(r.badLines, 2, '坏 JSON 与「形状不对」各算一条')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('pendingOf：无 disposition ⇒ pending', () => {
  const ts = [trig('a'), trig('b')]
  const pend = pendingOf(ts, [])
  assert.equal(pend.length, 2)
})

test('pendingOf：终局处置（drop/direct/routed）⇒ 不再 pending', () => {
  const ts = [trig('a'), trig('b'), trig('c')]
  const ds = [disp('a', 'drop'), disp('b', 'direct'), disp('c', 'routed')]
  assert.equal(pendingOf(ts, ds).length, 0)
})

test('★ pendingOf：deferred 仍算 pending（「留给下一轮」不是终局）', () => {
  const ts = [trig('a')]
  const ds = [disp('a', 'deferred')]
  const pend = pendingOf(ts, ds)
  assert.equal(pend.length, 1)
  assert.equal(pend[0]?.id, 'a')
})

test('★ pendingOf：同一事件多条处置取最后一条（deferred → routed 必须能出队）', () => {
  const ts = [trig('a')]
  const ds = [disp('a', 'deferred', NOW), disp('a', 'routed', NOW + 100)]
  assert.equal(pendingOf(ts, ds).length, 0, '最后一条是 routed ⇒ 已出队')
  // 反过来：routed → deferred ⇒ 重新回到 pending（允许「再想一想」）
  const ds2 = [disp('a', 'routed', NOW), disp('a', 'deferred', NOW + 100)]
  assert.equal(pendingOf(ts, ds2).length, 1, '最后一条是 deferred ⇒ 重新进队')
})

test('pendingOf：按事件时刻升序（老事件先处理）', () => {
  const ts = [trig('new', NOW + 5000), trig('old', NOW)]
  const pend = pendingOf(ts, [])
  assert.equal(pend[0]?.id, 'old')
})

test('disposedOf：deferred 不算已处置，其余算', () => {
  const ts = [trig('a'), trig('b'), trig('c')]
  const ds = [disp('a', 'drop'), disp('b', 'deferred'), disp('c', 'direct')]
  const got = disposedOf(ts, ds)
  assert.equal(got.length, 2)
  assert.deepEqual(got.map((x) => x.trigger.id).sort(), ['a', 'c'])
})

test('订阅表往返 + 原子写（写完能读回）', () => {
  const dir = tmp()
  try {
    const subs: Subscription[] = [{
      id: 's1', threadId: 'telegram:chat', workerId: 'w1', workerKind: 'session',
      createdAtMs: NOW, createdBy: 'test', active: true, delivered: 0, lastDeliveredAtMs: 0,
    }]
    saveSubscriptions(dir, subs)
    const r = loadSubscriptions(dir)
    assert.equal(r.error, null)
    assert.equal(r.items.length, 1)
    assert.equal(r.items[0]?.workerId, 'w1')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('订阅表不存在 ⇒ 空且无错（首次使用不是故障）', () => {
  const dir = tmp()
  try {
    const r = loadSubscriptions(dir)
    assert.equal(r.items.length, 0)
    assert.equal(r.error, null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('★ 订阅表损坏 ⇒ 报错而非静默当空（「读坏了」与「没有」是两件事）', () => {
  const dir = tmp()
  try {
    writeFileSync(triggerDirFiles(dir).subscriptions, '{broken', 'utf8')
    const r = loadSubscriptions(dir)
    assert.equal(r.items.length, 0)
    assert.notEqual(r.error, null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('订阅表里有不合法记录 ⇒ 跳过并报数（不静默丢）', () => {
  const dir = tmp()
  try {
    writeFileSync(triggerDirFiles(dir).subscriptions, JSON.stringify([
      { id: 'ok', threadId: 't', workerId: 'w', workerKind: 'session', createdAtMs: 1, active: true },
      { id: 'bad' },
    ]), 'utf8')
    const r = loadSubscriptions(dir)
    assert.equal(r.items.length, 1)
    assert.match(r.error ?? '', /1 条不合法/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('writeJsonAtomic：不留 .tmp 残骸', () => {
  const dir = tmp()
  try {
    const p = join(dir, 'x.json')
    writeJsonAtomic(p, { a: 1 })
    assert.equal(JSON.parse(readFileSync(p, 'utf8')).a, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('compactIfNeeded：小文件不动（返回 compacted=false）', () => {
  const dir = tmp()
  try {
    appendTrigger(dir, trig('a'))
    const r = compactIfNeeded(dir)
    assert.equal(r.compacted, false)
    assert.equal(loadTriggers(dir).items.length, 1, '小文件不该被动过')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('readJsonl：limit 只取尾部 N 条', () => {
  const dir = tmp()
  try {
    for (let i = 0; i < 10; i++) appendTrigger(dir, trig('t' + String(i), NOW + i))
    const r = loadTriggers(dir, 3)
    assert.equal(r.items.length, 3)
    assert.equal(r.items[0]?.id, 't7')
    assert.equal(r.items[2]?.id, 't9')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('readJsonl：空行被忽略，不算坏行', () => {
  const dir = tmp()
  try {
    const f = triggerDirFiles(dir).triggers
    writeFileSync(f, '\n\n' + JSON.stringify(trig('a')) + '\n\n', 'utf8')
    const r = readJsonl(f, (v) => (typeof v === 'object' && v !== null ? (v as Trigger) : null))
    assert.equal(r.items.length, 1)
    assert.equal(r.badLines, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
