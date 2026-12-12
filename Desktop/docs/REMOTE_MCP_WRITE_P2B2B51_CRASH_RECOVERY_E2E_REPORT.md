# P2-B2B-5.1 — Real Process Crash Recovery & Outcome Unknown E2E

**终态：`P2-B2B-5.1 PARTIAL`**

| 项 | 值 |
|---|---|
| 工作区 | `/tmp/bp-audit`（`Desktop/` + `cloud/`） |
| 分支 | `audit/remote-mcp-write-idempotency` |
| HEAD | `396a8817`（本轮零 commit / 零 push / 零产品代码改动） |
| 工作区项数 | 91（开工）→ 93（收工：+1 测试文件、+1 报告） |
| 主工作区 | `promo/mcp-directory-submission` 未触碰 |
| Production | 未部署、未改配置、Write 关闭 |

**为什么是 PARTIAL**：A、B、D（阻塞态）、E 四个崩溃点用真实 `SIGKILL` 打到了，结果全部符合安全语义；但 C（二次确认后、事务开始前）、D 的**事务内部**、F（持久 `executing`）在现有架构下**无法从进程外部到达**——它们是同步代码里几微秒的窗口，任何外部暂停都发生在更早的写（`approveProposal`）上。依赖 F 的 `outcome_unknown` 真实路径因此也未产生。这四项按任务书要求标 NOT RUN，不拿 fixture 或 HTTP 超时冒充。

---

## 1. Git 基线与工作区保护

```text
$ git branch --show-current → audit/remote-mcp-write-idempotency
$ git rev-parse HEAD        → 396a8817c0628b09e2935cd19c8fcdcc8be222ac
$ git status --porcelain | wc -l → 91（开工）/ 93（收工）
$ git diff --check          → 无空白错误
```

零产品代码改动（客观证据）：

```text
$ find Desktop/src cloud/src -newermt '-90 minutes' -type f
（空）
```

新增文件只有两个：`tests/unit/remote-write-db-failure.test.ts` 与本报告。

---

## 2. 实际事务边界（按代码与运行顺序）

```text
MCP tools/call create_record
  → Cloud 校验 scope/grant → WSS 派发
  → Desktop request-handler → propose()
        └ createProposal()               ← 独立事务①：pending_approval 落库
  → MCP 立即收到 pending_approval（此时业务库没有任何记录）
  → 用户点「允许写入」                    ← 纯渲染层状态（step 2），**不写库**
  → 用户点「确认写入」
        ├ approveProposal()              ← 独立事务②：pending → approved
        ├ execute() → runClaimedWriteOperation()   ← BEGIN IMMEDIATE
        │     claimForExecution：approved → executing
        │     runHandler → createForMcp → insert record
        │     markSucceeded：executing → succeeded
        └ COMMIT                         ← 业务数据 + succeeded 同一事务③
  → confirm() 返回 decision → IPC 回复 renderer
```

三个事务之间的空隙是真实存在的；**事务③内部没有任何 await**，因此也不存在可被外部插入的暂停点。

---

## 3. Proposal 状态持久化设计

| 状态 | 何时落库 | 事务 |
|---|---|---|
| `pending_approval` | `propose()` 返回前 | ① |
| `approved` | `confirm()` 内的 `approveProposal` | ② |
| `executing` | 事务③内部（同一事务） | ③ |
| `succeeded` | 事务③内部 `markSucceeded` | ③ |
| `failed` | 事务③回滚后单独落码 | ④（异常路径） |
| `expired` | 确认端/启动扫描/策略失效 | 各自独立 |

**关键结论**：`executing` 与业务数据、`succeeded` 在同一个事务里。进程在事务中途死亡 → SQLite 回滚 → 库里只剩 `approved`，绝不会出现「executing 持久化但没有业务数据」的中间态。

---

## 4. `recoverOnStartup` 行为（实测）

| 启动时看到 | 处理 | 实测 |
|---|---|---|
| `pending_approval` | → `expired`（payload 在内存，重启即丢） | 场景 A：`expired`，`finished_at` 有值 |
| `approved` | → `expired`（同理，绝不重放） | 见 §6（阻塞实验后为 `expired`） |
| `executing` | → `outcome_unknown`（防御分支） | **从未在真实库中出现**，见 §7 |
| `succeeded` / `failed` / `rejected` / `expired` | 原样保留 | 场景 E：`succeeded` 重启后不变 |

---

## 5. SIGKILL 进程证据

| 场景 | 主进程 PID | 验证方式 | 结果 |
|---|---|---|---|
| A | 55737 | `kill -9` → `kill -0` 返回非零 → 端口监听 0 | GONE / 9496 无监听 |
| B | 56026 | 同上 | GONE / 无监听 |
| D（阻塞态） | 56584 | 同上 | GONE / 无监听 |
| E | 56243 | 监督进程检测到 `succeeded` 后立即 `kill -9` | 距点击约 30ms，GONE |

用的是 `SIGKILL`（不是 graceful quit）；每次都保留了原 userData 与 SQLite，重启使用同一目录，没有重新 fixture、没有清库。

---

## 6. 场景 A–F 执行矩阵

| 场景 | 崩溃点 | 是否真实到达 | 结果 |
|---|---|---|---|
| **A** | Proposal 持久化后、任何确认前 | ✅ | records=0；proposal `expired`；`may_have_committed=false`；UI 无卡片 |
| **B** | 第一次确认（复核态）后 | ✅ | records=0；proposals 仍为 2（**未多建**）；`expired`；UI 无卡片 |
| **C** | 二次确认已接受、事务开始前 | ❌ NOT RUN | 见 §7.1 |
| **D** | 业务事务内部、COMMIT 前 | ⚠️ 部分（阻塞态，非事务内） | 见 §7.2 |
| **E** | COMMIT 完成后、响应未确认送达 | ✅（响应送达不可观测） | records=1；`succeeded`；entity_id 一致；重启后不变、无重放 |
| **F** | 持久 `executing` 恢复 | ❌ NOT RUN | 见 §7.3 |

### 场景 A 明细

```text
崩溃前：proposals=1(pending)  records=0  titles=[]
崩溃后（重启）：proposals=1(expired)  records=0  integrity=ok
get_write_status → expired / may_have_committed=false / retryable=true
UI → {"open": false}（没有可确认的卡片，也没有伪造的成功/失败）
```

### 场景 B 明细

```text
点击「允许写入」后：卡片进入「再确认一次」，DB 仍 pending_approval，records=0
SIGKILL → 重启
proposals=2（与崩溃前一致，没有产生第二个提案）  records=0
两条提案均 expired；get_write_status → expired
```

第一次确认**没有**任何持久化副作用，所以重启后不存在「跳过第二次确认」的可能。

### 场景 E 明细

```text
监督进程在检测到 status='succeeded' 的同一毫秒内 SIGKILL
崩溃后：records=1（P2B2B351-E）  proposal=succeeded  entity_id=b82f4bfa…
重启后：records=1（仍是同一条，无重复）  proposal=succeeded（未被改写）
get_write_status → succeeded / may_have_committed=true / retryable=false
UI → {"open": false}
```

---

## 7. 三个不可达窗口（NOT RUN，附架构证据）

### 7.1 场景 C：二次确认已接受、事务尚未开始

`confirm()` 里 `approveProposal()` 提交事务②之后，紧接着就是 `execute()` → `db.transaction(...)`，中间只有几次函数调用，**没有任何 await / IO**。外部进程无法在这个间隙注入信号。

**实测验证了「外部暂停只能发生在更早的写」**：见 §7.2——用外部写锁把主进程卡住时，它卡在**第一次写**（`approveProposal`），而不是事务③。

不能用「改库把状态设成 approved」来伪造：那正是任务书禁止的「人为制造持久化状态」。

### 7.2 场景 D：业务事务内部、COMMIT 前

同样是无 await 的同步事务。为了拿到**尽可能接近**的证据，做了一次受控实验：外部进程持有 SQLite 写事务（`BEGIN IMMEDIATE`），触发 UI 确认，700ms 后 SIGKILL。

```text
结果：提案仍是 pending_approval（连 approved 都没写进去）
      records=1（只有场景 E 那条，未新增）
      integrity=ok；重启后该提案 → expired
```

**这条实验证明的是**：主进程被阻塞在**写锁获取**阶段时崩溃，不会留下任何部分写入，也不会重放；它**不能**证明「事务内已写入若干页但未 COMMIT」时的原子性——那个窗口本轮没有到达。

没有引入测试屏障：任务书允许「专用测试构建」，但那需要修改产品代码并单独构建产物，本轮按「零产品代码改动」处理，未做。

### 7.3 场景 F：持久 `executing`

`claimForExecution` 与 `markSucceeded` 在**同一个** `BEGIN IMMEDIATE` 里，因此 `executing` 永远不可能在事务外可见。进程在事务中被杀 → 回滚 → 库里是 `approved`，不是 `executing`。

`recoverOnStartup` 里 `executing → outcome_unknown` 是**防御分支**，只有「人为把 executing 写进库」才能触发。本轮没有这么做，所以：

- `outcome_unknown` 的真实进程路径 → **NOT RUN**
- 依赖它的 `OUTCOME_UNKNOWN UI` → **NOT RUN**

这一点与 4.1、3.3B.3 的结论一致，本轮用真实崩溃把「为什么到不了」坐实了。

---

## 8. SQLite 完整性

| 场景 | `PRAGMA integrity_check` | `user_version` | 检查时机 |
|---|---|---|---|
| A 崩溃后 | ok | 24 | 重启后读 |
| B 崩溃后 | ok | 24 | 重启后读 |
| D 崩溃后 | ok | 24 | 重启后读 |
| E 崩溃后 | ok | 24 | 重启后读 |

---

## 9. WAL / SHM 恢复情况

每次崩溃后都观察到 `brewphase.db` + `-wal` + `-shm` 三件套存在：

```text
崩溃后：brewphase.db  brewphase.db-shm  brewphase.db-wal
```

按任务书要求，**没有在 WAL 仍有数据时对 `.db` 单独计算哈希**。最终摘要在进程正常关闭、`wal_checkpoint(TRUNCATE)` 返回 `busy=0 log=0`、`-wal`/`-shm` 消失之后才取：

```text
checkpoint [{"busy":0,"log":0,"checkpointed":0}]
关闭后文件：brewphase.db（仅此一个）
sha256=895b1f25f17ccd67e9db878eec0a3db5…（截断展示）
```

---

## 10. Record 数量与内容对照

| 阶段 | records | titles |
|---|---|---|
| 开工 | 0 | — |
| A 崩溃后 | 0 | — |
| B 崩溃后 | 0 | — |
| D 崩溃后 | 1 | `P2B2B351-E`（D 的提案没执行） |
| E 崩溃后 | 1 | `P2B2B351-E` |
| 全部结束 | **1** | **`P2B2B351-E`** |

四个场景共产生 4 条提案，只有 E 一条业务记录；A/B/D 三条提案全部 `expired`、`entity_id=null`。

---

## 11. Proposal 状态与 `entity_id`

```text
461e8257  create_record  expired    entity_id=null   ← A
0b1f9ec4  create_record  expired    entity_id=null   ← B
1b65a71c  create_record  succeeded  entity_id=b82f4bfa…  ← E
3bab5adb  create_record  expired    entity_id=null   ← D（阻塞态崩溃）
```

---

## 12. 禁止自动重试的证据

| 检查 | 结果 |
|---|---|
| 崩溃重启后自动发起新的 MCP 调用 | 无（Cloud 日志无新增 tools/call） |
| 自动重放旧提案 | 无：A/B/D 均 `expired`，E 保持 `succeeded` |
| 重复提案 | 无：B 崩溃前后 proposals 都是 2 |
| 重复记录 | 无：E 重启前后 records 都是 1，title 唯一 |
| `outcome_unknown` 的 `retryable` | 未产生该状态；`succeeded` 的 `retryable=false`、`expired` 的为 true（语义未变） |

---

## 13. `outcome_unknown` UI 实机证据

**NOT RUN**。它依赖 §7.3 的真实路径；本轮没有产生真实的 `outcome_unknown` 提案，因此没有可截图的界面证据。4.4 已用单测 + 共用终态分支验证过文案与「无确认入口」，本轮没有把它升级成实机结论。

---

## 14. Renderer 旧 tick 回调回归

新增确定性用例（`tests/unit/remote-write-approval-state.test.ts`）：

```ts
// 旧 tick 携带的 now 甚至早于 expiresAt——状态仍必须由终态结论决定。
proposalCardState({ ...terminal, now: 0 })        === 'failed'
proposalCardState({ ...terminal, now: 1_000_000 }) === 'failed'
```

终态判定不读计时器、只读结论，因此排队的旧回调无法把卡片改回可操作。**没有**用假计时器注入真实竞态（任务书不要求）。

---

## 15. Desktop 全进程重启恢复

不是 Renderer reload：本轮 A、B、D、E 四次都是 **`SIGKILL` 整个 Electron 主进程 → 重新启动**，使用同一 userData。

| 场景 | 重启后 |
|---|---|
| A / B / D | 提案 `expired`，UI 无卡片（没有可确认的东西，也没有伪造成功） |
| E | 提案 `succeeded`，UI 无卡片，`get_write_status` 与库一致 |

终态**卡片**的恢复（failed / outcome_unknown 这类需要 `listRecent` 的卡）本轮没有独立覆盖：本 Grant 只有 `records:create`，造不出 failed；4.4 已用真实 reload 覆盖过该路径。

---

## 16. `get_write_status` 数据库故障测试

新增 `tests/unit/remote-write-db-failure.test.ts`（3/3 通过），用**真实 SQLite 连接**制造失败（写入真实提案后关闭连接），不是 mock repository：

| 用例 | 断言 |
|---|---|
| 连接关闭后 `getStatus` | **抛错**，不返回 `pending` / `succeeded` / `NOT_FOUND` |
| 连接关闭后 `listRecent` | 抛错，不返回空数组冒充「没有终态」 |
| 失败路径副作用 | 重新打开库：records 仍为 0，提案状态未变 |

这条补上了 4.1 留下的缺口。

---

## 17. 全量与专项测试

| 套件 | 命令 | 结果 |
|---|---|---|
| Desktop 全量 | `npx vitest run` | **151 files passed / 1 skipped；2563 passed / 6 skipped**，exit 0 |
| Desktop Node 类型 | `npx tsc --noEmit -p tsconfig.node.json` | exit 0 |
| Desktop Web 类型 | `npx tsc --noEmit -p tsconfig.web.json` | exit 0 |
| 新增：DB 故障 | `vitest run tests/unit/remote-write-db-failure.test.ts` | 3 passed |
| 新增：旧 tick | `vitest run tests/unit/remote-write-approval-state.test.ts` | 44 passed |

Cloud 本轮未改动，未重跑（上次全量 95 files / 1854 passed，代码未变）。

---

## 18. 清理结果

```text
网关 3001 closed    PG 54330 closed     CDP 9496 closed
运行中 brewphase-* 容器 = 0（本轮 staging 库已删除）
/tmp/bp351、/tmp/bp351-fixture、一次性 staging.env（600）已删除
最终 SQLite：integrity=ok，user_version=24，records=1，proposals=4（已 checkpoint，WAL/SHM 已消失）
```

未触碰历史遗留容器 `brewphase-cloud-test-pg2`（3 天前）与 `brewphase-cloud-pg`（5 天前），未删任何历史报告。

---

## 19. Production 隔离证据

```text
GET https://api.phase.commitbrew.com/health → 200
Production 配置 / Write 开关 / 部署：未触碰
```

---

## 20. FAIL / BLOCKED / NOT RUN 清单

| 验收项 | 状态 | 依据 |
|---|---|---|
| REAL ELECTRON SIGKILL | ✅ VERIFIED | 4 次真实 PID + `kill -0` 复核 + 端口释放 |
| PROPOSAL RECOVERY | ✅ VERIFIED | A/B/D `expired`，E `succeeded` |
| PRE-COMMIT TRANSACTION SAFETY | ⚠️ PARTIAL | 阻塞态崩溃无部分写入、无重放；**事务内写入后未 COMMIT** 的窗口未到达 |
| POST-COMMIT RESPONSE LOSS | ⚠️ PARTIAL | 提交后 ~30ms 杀进程，状态/数据正确；**IPC 回复是否送达不可观测** |
| OUTCOME_UNKNOWN SEMANTICS | ❌ NOT RUN | 依赖持久 `executing`，架构上不可达（§7.3） |
| NO AUTOMATIC REPLAY | ✅ VERIFIED | 四场景重启后无新调用、无重放 |
| NO DUPLICATE WRITE | ✅ VERIFIED | proposals 计数与 records 计数均未增长 |
| SQLITE INTEGRITY | ✅ PASS | 四次崩溃后 `integrity_check=ok` |
| GET_WRITE_STATUS AFTER CRASH | ✅ PASS | 三态与库一致；DB 故障路径抛错不降级 |
| OUTCOME_UNKNOWN UI | ❌ NOT RUN | 无真实 `outcome_unknown` 提案 |
| FULL DESKTOP RESTART | ✅ VERIFIED | 四次整进程重启 |
| DATABASE READ FAILURE | ✅ VERIFIED | 3 个真实连接用例 |

**FAIL：无。**

三项 NOT RUN / PARTIAL 的共同原因是架构本身：`executing`、业务写入、`succeeded` 在同一个同步事务里，外部进程没有任何可插入的信号窗口；唯一的持久中间态是 `approved`，而它按契约一律转 `expired`。要覆盖这些窗口，只能引入**专用测试构建**里的崩溃屏障——那需要改产品代码并单独出构建产物，超出本轮「零改动」的范围，留给后续阶段决定。

```text
P2-B2B-5.1 PARTIAL
```

不 commit、不 push、不部署 Production。
