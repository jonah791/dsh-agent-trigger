# 语义文档：事件驱动层（dsh-agent-trigger）

> 版本 v0.1 · 2026-11-01 · 作者：爱丽丝 · 状态：**已实现（部分待线上验收）**
> 开发方式：语义文档优先（先写清「是什么/什么关系/怎么裁决」，再让实现逼近，最后用实践回修）
> 实现落点：`self-plugins/dsh-agent-trigger/src/{trigger,filter,store,index}.ts`
> 文章依据：《Super-agent 设计探索》§3.1 事件过滤、§3.2 事件路由

---

## 1 · 定位与反定位

**定位**：把环境事件（Trigger）从「直接进主会话」改成「先过滤、再按 Thread 路由；已订阅的话题直接进 Worker，不经过 Router 上下文」。

**反定位（本文不管什么）**：
- 不管**事件从哪来**——本能力只提供入口（`trigger_emit`），源侧（Telegram 轮询 / 情报扫描 / 任务板）自己决定何时投递。
- 不管**Worker 怎么被创建**——Worker 是任意活跃会话（子代理 / 其他会话 / 庄园成员），创建与它的任务内容属于调用方。
- 不管**语义判断本身**——`defer` 之后由 Router（模型）判断；本能力只保证「判不了」这个状态**被如实标出**，不替 Router 下判断。
- **不是**消息队列：没有投递保证、没有重试、没有顺序保证。它的价值在**分流**（谁该看见这条），不在**送达**（一定要送到）。

## 2 · 术语表

| 术语 | 含义 |
|------|------|
| **Trigger** | 一个环境事件的归一表示：`id / source / kind / threadId / from / text / atMs / meta` |
| **Thread** | 一条事件流。id 形如 `source:key`，`key` 由**源**给（`threadKey`），缺省回退 `from` |
| **程序层（Fast Path）** | 确定性规则引擎。只能下两个结论：`drop`（丢）或 `pass`（放行） |
| **语义层（Slow Path）** | 程序层判不了时（`defer`）的出口：进 `pending`，由 Router 判断 |
| **订阅** | `(threadId, workerId)` 的绑定。建立后该 Thread 的新事件**直通**该 Worker |
| **直通** | 用 `agent.steer()` 把事件作为一条 user 消息投进目标会话的事件流，**不经过 Router 的上下文** |
| **pending** | 「有 Trigger 但没有终局处置」的差集 —— 即 Router 该看的东西 |

## 3 · 概念模型

```
Trigger 源（telegram / intel / taskboard / pace / 手动）
   │  trigger_emit
   ▼
┌─────────────────────────────────────────────┐
│ ① 程序层规则（filter.ts · 确定性）           │
│    drop ──→ 终局：丢弃（不进 pending）       │
│    pass ──┐                                  │
│    无命中 ┴→ defer                           │
└──────────────┬──────────────────────────────┘
               ▼
┌─────────────────────────────────────────────┐
│ ② 查订阅表（该 threadId 有活跃订阅？）        │
│    有 ──→ agent.steer() 投给每个订阅者       │
│           全部失败 ⇒ **回到 pending**        │
│    无 ──→ ③                                  │
└──────────────┬──────────────────────────────┘
               ▼
        pending（Router 用 trigger_pending 取）
               │  trigger_route（分派 + 建订阅）
               ▼
        Worker 会话 ← 后续同 Thread 事件直通
```

不变量（invariants）：

1. **I1 三态可区分**：任一 Trigger 的判定结果必为 `drop` / `pass` / `defer` 之一，且三者在输出与落盘上可区分。「没判」（`defer`）不得被记成「判了丢」或「判了放」。
2. **I2 直通必达或回队**：一条 Trigger 被记为 `direct` 的**必要条件**是至少一个订阅者真的收到了（`steer` 未抛异常且 agent 存在）。全部失败 ⇒ 记 `deferred`，重新进 pending。**不存在「记为已直通但没到任何人手里」的状态**。
3. **I3 订阅不建在死端点上**：`trigger_route` 在投递失败时**不建立订阅**。理由是 I2 的推论——死端点订阅会让后续每条事件都走一次必然失败的直通。
4. **I4 无终局处置即 pending**：`pending = { t | 没有 disposition 或最后一条 disposition 是 deferred }`。同一 Trigger 多条处置取**最后一条**（`deferred → routed` 必须能出队）。
5. **I5 Thread 是投影不是真源**：Thread 表每次从 Trigger 流现算，不落盘。任何「Thread 计数与事件流不一致」在结构上不可能。
6. **I6 坏规则响亮**：正则非法 / action 非法 / 超长的规则**整条跳过并报出**（`errors` 非空）。写规则表时若有坏规则，**拒绝落盘**（不让一份带洞的规则表生效）。

## 4 · 契约

### 4.0 工具面（九个，照 `src/index.ts` 的注册表核过）

| 工具 | 在链条上的位置 | 一句话 |
|---|---|---|
| `trigger_emit` | 源侧入口 | 投一个**环境事件**进事件驱动层（Telegram / 情报扫描 / 任务板等源调用，也用于手动注入） |
| `trigger_pending` | Slow Path 观测面 | 列出**还没有订阅者**、等 Router 判断的事件 |
| `trigger_route` | Slow Path 出口 | 把一个待路由 Trigger 分派给 Worker 会话；**投递失败时不建立订阅**（I3） |
| `trigger_subscribe` | Fast Path 建立 | 建 Worker ↔ Thread 订阅（**多对多**）；订阅后该 Thread 的新事件**直通** Worker（`agent.steer`），不经 Router 上下文 |
| `trigger_threads` | 归拢视图 | Thread 表 + 订阅关系；Thread 是从 Trigger 流**现算**的投影 |
| `trigger_unsubscribe` | Fast Path 撤销 | 取消订阅——**保留记录、置 `active=false`**（历史是事实，不删） |
| `trigger_rules` | 程序层筛子 | 读/写 Fast Path 的确定性规则；**顺序敏感，第一条命中生效**，无命中即 `defer` 交语义层 |
| `trigger_audit` | 事后取证 | 看**已处置**的 Trigger（drop / direct / routed）及理由与投递对象；与 `trigger_pending` 互补——一个看还没处置的，一个看处置过的 |
| `trigger_status` | 总体读数 | Trigger 总数 / 各路由结果计数（drop / direct / routed / deferred）/ 待路由数 / 活跃订阅数 / **规则编译错误** |

### 4.1 数据结构与文件

数据目录（Config `dataDir`，缺省 `E:\alice\.dsh\trigger`）：

| 文件 | 形状 | 写入方式 | 读取语义 |
|---|---|---|---|
| `triggers.jsonl` | 一行一个 Trigger | 只 append，永不修改 | 坏行跳过并计数报出 |
| `dispositions.jsonl` | 一行一个处置 `{triggerId, action, atMs, by, note, workerId?}` | 只 append | 同上；同一 id 取最后一条 |
| `subscriptions.json` | `Subscription[]` | 原子写（tmp + rename） | 不合法记录跳过并报数；文件损坏 ⇒ 报错（不当空） |
| `rules.json` | `FilterRule[]` | 原子写 | 损坏 ⇒ 报错并回退 Config 规则 |
| `route-trace.jsonl` | 每次投递/订阅/取消一行 | 只 append | 审计用 |

**为什么两条 append-only 流**：可变状态文件在中途被杀时没有中间态——「旧」会让已投递的重复投递，「新」会让未投递的被记成已投递（静默丢失）。append-only 的写一半行读时跳过（且计数报出）。

滚动：`triggers.jsonl` 超过约 2 MB 且行数 > 5000 时，两条流按**同一个 Trigger id 集**一起截到最近 2000 条（不同步截会让处置记录指向不存在的事件）。

### 4.2 裁决

`evaluate(rules, trigger) → FilterVerdict`：

| 输入状态 | 裁决 | 理由 | 语义依据 |
|---|---|---|---|
| 无规则表 | `defer` | 缺省必须保守：装上插件那一刻不能静默吞掉所有事件 | I1 |
| 第一条命中规则 `action=drop` | `drop` | 程序层能确定「无关」 | §3.1 Fast Path |
| 第一条命中规则 `action=pass` | `pass` | 程序层能确定「要行动」 | §3.1 Fast Path |
| 有规则但都不命中 | `defer` | **没命中就是没判**，不是「判了放行」 | I1 |

`dispatch(trigger) → { route, delivered, note }`：

| 条件 | route | 落盘 |
|---|---|---|
| 程序层 `drop` | `dropped` | `drop` 处置 |
| 有活跃订阅且**至少一个**投递成功 | `direct` | `direct` 处置 + 订阅计数 +1 |
| 有活跃订阅但**全部**投递失败 | `pending` | `deferred` 处置（note 带首个错误） |
| 无活跃订阅 | `pending` | `deferred` 处置（note 区分 pass/defer） |

### 4.3 调用点清单

| 调用方 | 调用点（文件:符号） | 时机 |
|---|---|---|
| Trigger 源 / 手动 | `src/index.ts:emitTool` → `dispatch` | 事件发生 |
| Router（模型） | `src/index.ts:pendingTool` | 每轮看有没有待路由 |
| Router（模型） | `src/index.ts:routeTool` → `steerTo` + `upsertSubscription` | 决定分派时 |
| Router / Worker | `src/index.ts:subscribeTool` → `upsertSubscription` | 主动声明话题归属 |
| Router / Worker | `src/index.ts:unsubscribeTool` | 话题结束 |
| 审计 | `src/index.ts:auditTool` / `threadsTool` / `statusTool` | 查证 |
| 规则管理 | `src/index.ts:rulesTool` → `compileRules` / `saveRules` | 配规则 |

## 5 · 边界与信任

- **能力边界 ≠ 沙箱**：本能力不校验 Worker 的身份与权限——`workerId` 给谁就投给谁。投递目标的合法性由调用方负责（Router 只该分派给它自己创建的会话）。
- **不越界清单**：不创建会话、不杀会话、不改 Worker 的任务内容、不重试投递、不保证顺序。
- **失败面**：
  - 写 `triggers.jsonl` 失败 ⇒ 抛异常，`trigger_emit` 返回 `ok:false`（不假装收到）。
  - 读坏行 ⇒ 跳过 + 计数报出（不静默）。
  - `agent.steer` 抛异常 / agent 不存在 ⇒ 收成 `{ok:false,error}`，按 I2 处理（全失败回 pending）。
  - 订阅表损坏 ⇒ 报错，**不当空表**（空表会让所有 Thread 退化成 pending，看起来像「没有订阅」）。

## 6 · 与既有机制的关系

- **与 `dsh-agent-telegram`**：telegram 是**源**。它目前把消息直接 `agent.steer` 进主会话；接入本层后应改为先 `trigger_emit`。**尚未接入**（见 U1）。
- **与 `dsh-manor`**：庄园成员可作为 Worker（`workerKind: 'manor'`），但当前投递走 `agent.steer` 需要该成员会话在本进程内活跃——跨进程成员不适用。**尚未打通**（见 U2）。
- **与 `dsh-agent-context`**：本能力**减少** Router 上下文的负担（直通的事件不进 Router），两者方向一致。
- **与 HMR**：插件在 `self-plugins` 下，HMR root 覆盖；但**实测 HMR 未重载 lib 变更**（2026-11-01），改代码后需重启才生效。

## 7 · 可证伪验收清单

| # | 可证伪命题 | 证据（单测名/命令/日志行/HTTP） | 状态（**本表的最后一列**） |
|---|-----------|------------------------------|------|
| A1 | 空规则表时事件判 `defer` 而非 drop | 单测「空规则表 ⇒ 全部 defer」+ 实机 acc-001 返回 `判定：defer` | ✔ 已实测 |
| A2 | `drop` 规则命中时事件不进 pending | 单测「drop 规则命中 ⇒ drop」+ 实机 acc-002 `路由：dropped`，`trigger_pending` 不含 acc-002 | ✔ 已实测 |
| A3 | `pass` 规则命中且无订阅时仍进 pending（pass ≠ 已投递） | 单测「pass 规则命中 ⇒ pass」+ 实机 acc-003 `路由：pending` | ✔ 已实测 |
| A4 | 无订阅的事件出现在 `trigger_pending` | 实机 `trigger_pending` 返回 acc-001（`[defer] telegram/message`） | ✔ 已实测 |
| A5 | **订阅直通真的到达 Worker 会话** | 实机：子代理 `ba2a31e8` 在 `_trigger_worker_log.txt` 写下 `[trigger] telegram/event · thread=telegram:acceptance3`（01:57:22），该消息**未出现在主会话上下文** | ✔ 已实测 |
| A6 | 取消订阅后同 Thread 事件回到 pending | 实机 acc-005：取消后 emit 返回 `路由：pending` | ✔ 已实测 |
| A7 | 订阅者全部投递失败时事件回 pending 而非记 direct | 实机 acc-009：返回 `路由：pending`，说明「订阅直通失败：1 个订阅者全部投递失败 ⇒ 回到 pending，等 Router 换 Worker」 | ✔ 已实测 |
| A8 | 投递失败时 `trigger_route` 不建立订阅 | 实机 acc-010：返回 `订阅：**未建立**（投递失败 —— 给死端点建订阅会让后续事件静默丢失）`，且 `trigger_threads` 中 acceptance4 显示「无订阅者」 | ✔ 已实测 |
| A9 | 坏正则规则整条跳过且报错 | 单测「尸体样本：坏正则必须让整条规则跳过」 | ✔ 已实测 |
| A10 | 坏规则时 `trigger_rules set` 拒绝落盘 | 实机：提交 `textPattern: "([unclosed"` ⇒ 返回 `❌ 拒绝写入（1 条规则有问题）`，规则表未被覆盖 | ✔ 已实测 |
| A14 | 只给 `threadId` 时 `trigger_unsubscribe` 能取消该 Thread 的订阅 | 实机：`trigger_unsubscribe(threadId='telegram:acceptance3')` ⇒ `✅ 已取消 1 条订阅：sub-12383dm`（修复前此调用恒返回「没有匹配」，与 `trigger_threads` 的活跃订阅矛盾） | ✔ 已实测 |
| A11 | Thread 表从事件流现算（删事件后计数跟随） | 单测「projectThreads：同一 Thread 聚合出 first/last/count」 | ✔ 已实测 |
| A12 | 同一 (thread, worker) 订阅 id 恒定（结构性幂等） | 单测「newSubscriptionId：同一 (thread, worker) 恒同 id」 | ✔ 已实测 |
| A13 | 取消后再订阅是「复活」而非新建第二条记录 | 实机 acc-005 分派返回 `订阅：已复活（sub-12383dm）` | ✔ 已实测 |

## 8 · 与实现的关系

- 主实现：`self-plugins/dsh-agent-trigger/src/`
  - `trigger.ts` —— 纯层（类型 + 推导 + 投影），零 IO
  - `filter.ts` —— 纯层（规则编译 + 三态判定），零 IO
  - `store.ts` —— IO 层（两条 append-only 流 + 原子写 + 滚动）
  - `index.ts` —— 插件壳（Config + 9 个工具 + 判定链 `dispatch`）
- 测试：`tests/{filter,trigger,store}.test.ts`（51 条，全绿）
- 未实现/未验证部分**显式标注**：A7 / A8 / A10 三条待复测；U1 / U2 两个接入未做。

## 9 · 实践修订记录

- **2026-11-01 首次实践（当天建、当天验）**
  - 语义**被确认**：三态（drop/pass/defer）在真实链路上都出现了，且输出可区分；订阅直通确实绕过了 Router 上下文（Worker 产物为证）。
  - 语义**被补充**：`dispatch` 原设计只区分「有订阅/无订阅」，实测发现**「有订阅但全失败」必须单独成一态**——否则事件既不在 pending 也没到人手里（I2 由此写入）。
  - 语义**被修正**：`newSubscriptionId` 原带时刻参数，导致「同一对只有一个 id」只能靠调用点记得查重。改为只由 `(thread, worker)` 决定，把幂等性从**约定**变成**结构**。
  - 教训：**验收不是走过场**——A7/A8 的缺陷正是「按设计验收」时抓出来的（我原本打算只验成功路径）。

## 10 · 未决问题

- **U1 Telegram 接入**：telegram 插件目前直接 `agent.steer` 进主会话，未走 `trigger_emit`。接入方式有两种——① 在 telegram 的 `tryDeliver` 前加一次 emit（改动小，但主会话仍会收到）；② 让 telegram 完全改为只 emit（改动大，需要 Router 每轮 poll pending）。倾向 ①，因为②会在 Router 不活跃时丢消息。
- **U2 庄园成员作 Worker**：`agent.steer` 只对**本进程内**活跃会话有效，庄园成员是独立进程。跨进程投递需要走总线（`manor_dispatch`）而不是 steer。需要决定：`workerKind: 'manor'` 是否应换成另一条投递路径。
- **U3 死订阅的自动清理**：订阅者会话结束后订阅仍 `active`，后续每次 emit 都会失败一次再回 pending。要不要加「连续失败 N 次 ⇒ 自动标 inactive」？倾向加，但要先定 N（避免把重启中的会话误杀）。
