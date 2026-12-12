# P2-B2B-5.1A.1 — Targeted Before-Commit SIGKILL Verification

**终态：`P2-B2B-5.1A.1 BEFORE-COMMIT SIGKILL VERIFIED`**

```text
RUNTIME BARRIER SELECTION: PASS
BEFORE-COMMIT BARRIER: HIT
BUSINESS INSERT: EXECUTED INSIDE TRANSACTION
PROPOSAL SUCCEEDED UPDATE: EXECUTED INSIDE TRANSACTION
COMMIT: NOT EXECUTED
REAL ELECTRON SIGKILL: VERIFIED
SQLITE ATOMIC ROLLBACK: VERIFIED
NO PARTIAL WRITE: VERIFIED
NO AUTOMATIC REPLAY: VERIFIED
SQLITE INTEGRITY: PASS
PRODUCTION BUILD WITHOUT CRASH BARRIER: VERIFIED

STAGING WRITE GATE: CLOSED
PRODUCTION WRITE: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

| 项 | 值 |
|---|---|
| 原工作区 | `/tmp/bp-audit`（HEAD `396a8817`，94 项，**零修改**） |
| 分支 | `audit/remote-mcp-write-idempotency`（零 commit / 零 push） |
| 测试副本 | `/tmp/bp-crash-barrier-c-test`（已按 §12 删除） |
| 主工作区 `promo/mcp-directory-submission` | 未触碰 |
| Production | 未部署、未改配置；仅只读 `GET /health` → 200 |

A、B 两个场景本轮**没有重跑**，第 6、7 节引用 `P2-B2B-5.1A` 报告已有证据。

---

## 1. 原工作区保护证据

```text
开工：HEAD 396a8817c0628b09e2935cd19c8fcdcc8be222ac
      分支 audit/remote-mcp-write-idempotency
      git status --porcelain | wc -l → 94
      write-operation-runner.ts sha256 前 24 位 f0177988dcd731fe
      electron.vite.config.ts   sha256 前 24 位 4553136ead999e47

收工：HEAD 396a8817c0628b09e2935cd19c8fcdcc8be222ac
      分支 audit/remote-mcp-write-idempotency
      git status --porcelain | wc -l → 94
      write-operation-runner.ts sha256 前 24 位 f0177988dcd731fe
      electron.vite.config.ts   sha256 前 24 位 4553136ead999e47

grep -rl 'crashBarrier|__CRASH_BARRIER__|bp51a1' Desktop/src → 0 个文件
ls Desktop/src/main/dev → 仅 remote-write-seed.ts（本轮之前就存在）
```

收工数量与开工一致（94），两个关键文件哈希逐字节一致，屏障代码只存在于副本中。

---

## 2. 测试副本来源与文件清单

```text
$ rsync -a --exclude node_modules --exclude out --exclude out-test --exclude out-prod \
        --exclude .git --exclude '*.log' --exclude 'userData*' \
        /tmp/bp-audit/Desktop/ /tmp/bp-crash-barrier-c-test/Desktop/
$ cp -Rl /tmp/bp-audit/Desktop/node_modules /tmp/bp-crash-barrier-c-test/Desktop/node_modules
```

- 源码是**真拷贝**（不是链接），副本内改动不回写原工作区；依赖目录用**硬链接**（只读使用），副本总大小 647 MB；
- 未复制 `.git`、`out*`、`*.log`、`userData`、任何 SQLite、任何凭证文件；
- 额外补齐两项**只读依赖**，使副本能通过与原工作区同口径的类型检查：
  `fixtures/`（16 KB，JSON fixture）与 `cloud/src/mcp-http/result.ts`（29 行、无 import，
  被既有集成测试以仓库相对路径引用）。二者均未修改；
- 副本内 `find src tests -type f | wc -l` → **548**。

副本内新增 / 修改的文件（**全部只存在于副本**）：

| 文件 | 作用 |
|---|---|
| `src/main/dev/crash-barrier.ts` | 屏障实现：运行期选点 + 命中标记 + fail-closed 自杀 |
| `src/main/application/mcp-tools/write-operation-runner.ts` | 三个屏障调用点 + 事务内只读证据采集 |
| `electron.vite.config.ts` | `define: { __CRASH_BARRIER__: <编译期常量> }` |
| `tests/unit/crash-barrier-selection.test.ts` | 选点矩阵的确定性测试（新增） |

---

## 3. 屏障选择器实现

```ts
export const BARRIER_IDS = ['before_begin_immediate', 'after_business_write', 'before_commit'] as const

export function resolveBarrierSelection(raw: string | undefined): BarrierSelection {
  if (raw === undefined || raw === '') return { kind: 'off' }
  for (const id of BARRIER_IDS) if (raw === id) return { kind: 'target', id }
  return { kind: 'invalid', raw }        // 非法值绝不 fallback 到任何屏障
}

export function shouldFire(id: BarrierId, raw: string | undefined): boolean {
  const selection = resolveBarrierSelection(raw)
  return selection.kind === 'target' && selection.id === id
}
```

`crashBarrier(id, meta)` 的行为顺序：

```text
选择结果 = invalid → 落一份 config-error.json（只落一次）→ return（不命中、不等待）
选择结果 = off     → return
选择结果 ≠ 本 id   → return（不等待）
本 id 已命中过     → return（只命中一次）
→ 落 <id>.hit（含事务内只读证据，UUID 只保留前 8 位）
→ 同步忙等 30s（钉住事务线程，不 COMMIT / 不 ROLLBACK / 不改 SQL 顺序）
→ 仍未被杀：落 <id>.timeout，随即 process.kill(process.pid, 'SIGKILL')
```

与 5.1A 的关键差别有两点：

1. **运行期选点**：`BREWPHASE_BARRIER_ID` 只决定「哪个屏障等待」，不再出现「打 C 要先熬过 A、B 各 30 秒」；
2. **fail-closed**：5.1A 超时后继续执行 = 事务照常 COMMIT，等于用一次崩溃测试失败换一次真实写入。本版超时**自杀**，不存在「超时后提交」这条路径。

---

## 4. 选择器矩阵（确定性测试）

`tests/unit/crash-barrier-selection.test.ts` —— **11 个用例全通过（10 ms）**。

| BREWPHASE_BARRIER_ID | before_begin | after_business | before_commit | 实测 |
|---|---|---|---|---|
| 未设置 | 不等待 | 不等待 | 不等待 | ✅ |
| `before_begin_immediate` | **等待** | 不等待 | 不等待 | ✅ |
| `after_business_write` | 不等待 | **等待** | 不等待 | ✅ |
| `before_commit` | 不等待 | 不等待 | **等待** | ✅ |
| 非法值 | 不等待 | 不等待 | 不等待 | ✅（另落 `config-error.json`） |

除矩阵本身，还钉住了四条实现约束：

- 未设置时连续调用三次，总耗时 < 100 ms，且三个 `.hit` 都不生成；
- 选中 `before_commit` 时，另外两个屏障调用**立即返回**（< 100 ms），不落标记、不产生等待；
- 非法值 `before_commit_typo` 调用三次全部立即返回，只有 `config-error.json`，`raw` 内容可读回；
- 非法值覆盖 `'before_commit '`、`' BEFORE_COMMIT'`、`'BEFORE_COMMIT'`、`'after_business'`、`'before_business_write'`、`'all'`、`'1'` —— 一律 `invalid`，不做大小写或前后空白归一化。

### fail-closed 的子进程探针

避免在测试 worker 内自杀，用一个独立进程直接 import 屏障模块：

```text
$ BREWPHASE_BARRIER_ID=before_commit BREWPHASE_BARRIER_DIR=/tmp/bp51a1-probe/hits \
      node --experimental-strip-types probe.ts
（probe.ts：调 crashBarrier('before_commit') → 命中后忙等 30s → 落 .timeout → 自 SIGKILL）
```

```text
before_commit.hit      {"barrier_id":"before_commit","pid":47735,"at":…6911691801,"probe":true}
before_commit.timeout  {"barrier_id":"before_commit","pid":47735,"at":…6911721802}
```

两个时间戳相差 **30 001 ms**；进程 47735 事后不存在。

关于「屏障之后那一句不会被打印」，这里只说我**实际观察到**的东西：该探针是后台任务，
其 stdout 在清理时未留存，因此不以「没看到输出」作为证据。站得住的是下面这条更强的判据——
`crashBarrier` 超时分支的最后一步是 `process.kill(process.pid, 'SIGKILL')`，SIGKILL 不可捕获、
不可忽略，进程在系统调用返回前就已经终止，紧随其后的任何语句（包括那句 `console.log`）
在执行序列上不存在可达路径。观察到的事实是：`.hit` 与 `.timeout` 都落盘，间隔正好一个超时周期，
且 pid 47735 事后 `kill -0` 返回 ESRCH。探针的 stdout 未留存，故不拿它当证据。

---

## 5. `before_commit` 的实际位置

真实调用链（本轮再次逐行复核）：

```text
confirm()
  → approveProposal()            事务②：pending → approved（提交）
  → execute()
      → runClaimedWriteOperation()
          [barrier: before_begin_immediate]        ← db.transaction(...) 之前
          → BEGIN IMMEDIATE
              claimForExecution      approved → executing
              execute(scoped)        ← Application Service / 业务 INSERT
          [barrier: after_business_write]          ← execute 返回之后、markSucceeded 之前
              markSucceeded          executing → succeeded + entity_id + result_digest
              getProposal(scoped)    重新读回行，确认 succeeded
          [barrier: before_commit]                 ← 本轮唯一选中的点
          → COMMIT（由 db.transaction 在回调正常返回后发出）
```

`before_commit` 屏障落在事务回调**内部**、`markSucceeded` **之后**、`COMMIT` **之前**；
它不插入任何业务写入、不改 SQL 顺序、不额外发 `COMMIT`/`ROLLBACK`。
`execute(scoped)`、`markSucceeded`、Application Service 的行为一行未改——只在三个既有位置插入了
`if (__CRASH_BARRIER__) { … }`。

### 事务内只读校验

屏障触发前，在**同一个 SQLite 连接、同一事务上下文**里做四项只读检查（只 SELECT，不改状态）：

```ts
const inTransaction =
  (scoped as any).session?.client?.inTransaction === true      // better-sqlite3 的事务标志
const businessRecordVisible =
  result.entityType === 'record' ? getRecord(scoped, result.entityId) !== null : null
const after = getProposal(scoped, request.proposalId)           // 事务视图里的提案行
{
  proposal_status_in_tx: after.status,
  mark_succeeded_done: after.status === 'succeeded',
  entity_id_matches: after.entityId === result.entityId,
  business_record_visible_in_tx: businessRecordVisible,
  in_transaction: inTransaction
}
```

`inTransaction` 的真实性在动手前用一段最小脚本验证过：事务外为 `false`、事务闭包内为 `true`。

---

## 6. 场景 A / B：引用 5.1A，不重跑

| 场景 | 位置 | 结论 | 出处 |
|---|---|---|---|
| A | `before_begin_immediate`（事务未开始） | PASS：SIGKILL 后提案 `approved`、records=0、重启后 `expired` | 5.1A §7 |
| B | `after_business_write`（INSERT 已执行、`markSucceeded` 未执行） | PASS：SIGKILL 后 records 未增加、`executing` 与 INSERT 一起回滚 | 5.1A §8 |
| C | `before_commit` | **本轮完成**，见 §7–§11 | 本文 |

---

## 7. 场景 C：真实命中

一次性身份（全部本轮新生成，未复用历史凭证）：

| 项 | 值 |
|---|---|
| PostgreSQL | 独立容器 `brewphase-pg-51a1`，`127.0.0.1:54330`，库 `brewphase_staging` |
| Cloud | `127.0.0.1:3001`，`NODE_ENV=staging`，Write Gate `enabled`，实例 `gw_0cf038ce` |
| 测试用户 | `31e9c3dd-…`（Desktop 登录态与 MCP Grant 同一人） |
| MCP Grant | `bd79b8a9-…`，scopes = `records:create` + `proposals:read`，epoch 1 |
| MCP Session / Client | `cafdb95f-…` / `bpaudit51a1-a93ac9f3` |
| 设备 | `4b1095b0-…`（真实 register → Cloud confirm → claim），link `online`，grants=1 |
| 最小 Grant 下的 `tools/list` | `['get_write_status', 'create_record']`（没有 `update_record` / `create_tag`） |
| SQLite | `/tmp/bp51a1/userData/brewphase.db`，`user_version=24`（开跑前清空，保证唯一提案） |

Supervisor 单一前台进程，输出逐行带时间戳：

```text
[sup 14:15:04.918] electron spawned {"pid":50794}
[sup 14:15:06.006] cdp ready
[sup 14:15:06.071] account signed-in
[sup 14:15:06.080] link online
[sup 14:15:06.084] remote status {"deviceId":"4b1095b0-…","grants":1,"epoch":0}
[sup 14:15:06.106] mcp response {"status":"pending_approval",
                                   "proposal_id":"7d9e1846-b5ec-4c6f-9f36-59def604311c",
                                   "tool":"create_record","deduped":false}
[sup 14:15:06.446] clicked 允许写入 {"first":"CLICKED"}
[sup 14:15:06.448] second step armed
[sup 14:15:06.450] dispatched 确认写入 {"second":"DISPATCHED"}
[sup 14:15:06.553] hit observed {…}
```

- 两次确认都是**真实渲染进程里点真实按钮**（`允许写入` → `确认写入`），不是直接调 IPC；
- 第二步有意**不等 CDP 回复**：点击后主进程立刻进入屏障忙等，等回复会把监督器拖死（见 §18.1）。

---

## 8. 同一事务内业务数据存在证据（`.hit` 原文）

```json
{
  "barrier_id": "before_commit",
  "pid": 50794,
  "at": 1796912106455,
  "scenario_id": "P2B2B51A1-C",
  "proposal_id": "7d9e1846",
  "tool_name": "create_record",
  "proposal_status_in_tx": "succeeded",
  "mark_succeeded_done": true,
  "entity_type": "record",
  "entity_id": "06586268",
  "entity_id_matches": true,
  "business_record_visible_in_tx": true,
  "in_transaction": true
}
```

逐条对应任务书的四个条件：

| 条件 | 证据 |
|---|---|
| 目标业务 Record 已存在于当前事务视图 | `business_record_visible_in_tx: true`（同一 `scoped` 连接上 `getRecord` 命中） |
| Proposal 当前事务视图为 `succeeded` | `proposal_status_in_tx: "succeeded"` |
| `entity_id` 与真实业务 Record ID 一致 | `entity_id_matches: true`（`after.entityId === result.entityId`） |
| 当前事务尚未 COMMIT | `in_transaction: true`（`sqlite.inTransaction`） |

`mark_succeeded_done: true` 说明 succeeded UPDATE 已在事务内执行完毕——这正是 5.1 里
NOT RUN、5.1A 里没打到的那个状态。

---

## 9. Electron PID 与 SIGKILL 证据

```json
{
  "verdict": "SIGKILL_SENT",
  "pid": 50794,
  "pid_alive_after_kill": false,
  "kill_to_gone_ms": 52,
  "port_9497_released": true,
  "proposal_id": "7d9e1846-b5ec-4c6f-9f36-59def604311c"
}
```

- Supervisor 启动的是 `node_modules/.pnpm/electron@45.2.3/…/Electron.app/Contents/MacOS/Electron`
  本体（不是 `node_modules/.bin/electron` 这层 sh 包装），所以 `spawn()` 拿到的 PID **就是**
  Electron 主进程 PID —— 与 `.hit` 里的 `pid` 逐位相等（50794）；
- SIGKILL 到 `kill -0` 判定消失：**52 ms**；
- CDP 9497 端口随后释放（`port_9497_released: true`），无残留 Electron 进程；
- 屏障目录里**只有** `before_commit.hit`，**没有** `before_commit.timeout` —— 说明是监督器杀的，
  不是屏障自己等满 30 秒自杀的。

---

## 10. 崩溃瞬间的数据状态（重启之前）

崩溃后立刻做三件事：记录文件、整份复制（.db + -wal + -shm）到快照目录、在**副本**上只读检查
（避免任何连接动到原始 WAL）。

```text
brewphase.db       4 096 B
brewphase.db-wal  32 768 B
brewphase.db-shm  1 067 112 B
```

快照副本上的查询结果：

```text
records=0
proposal=7d9e1846-b5ec-4c6f-9f36-59def604311c status=approved entity_id=NULL result_digest=NULL
integrity=ok
user_version=24
```

对照 §8：事务内视图里 `succeeded` + `entity_id` 齐全 + 业务行可见；持久化视图里
**回到 `approved`、`entity_id` 为空、业务行不存在**。这就是 SQLite 原子回滚的直接证据——
succeeded UPDATE 与业务 INSERT 一起消失，没有留下半截状态。

---

## 11. 重启恢复结果

重启用的是**正式构建**（`out-prod`），并且**故意**把 `BREWPHASE_BARRIER_ID=before_commit`
一起传进去，同时另开一个空的观测目录 `/tmp/bp51a1/barrier-prod`：

```text
prod bundle 屏障标记数（grep -c before_commit out/main/index.js）→ 0
barrier-prod 目录内容 → 空
```

启动恢复日志：

```text
expired: [ '7d9e1846-b5ec-4c6f-9f36-59def604311c' ],
```

恢复后状态：

| 检查 | 结果 |
|---|---|
| 业务 Record 数量 | `records=0`（未增加） |
| Proposal 状态 | `expired`（当前代码明确规定的安全终态，不是 `outcome_unknown`） |
| Proposal `entity_id` | `NULL` |
| Proposal 数量 | `1`（没有第二条、没有重放新建） |
| 原 `proposal_id` 可查询 | ✅ `get_write_status` 正常返回 |
| 自动重新执行 | ❌ 未发生 |
| UI | 无旧卡片文案、可操作按钮数 0、无「还有 N 条待确认」 |

`get_write_status` 实况响应：

```json
{"ok":true,"status":"expired","proposal_id":"7d9e1846-…","tool":"create_record",
 "finished_at":1796912126171,"may_have_committed":false,"retryable":true}
```

`may_have_committed=false` 与 §10 的持久化视图一致：既然事务原子回滚、业务行从未提交，
就**不能**也不该把它标成 `outcome_unknown`。

---

## 12. WAL / SQLite 恢复与摘要

```text
优雅关闭（SIGTERM → 进程退出 → 9497 释放）
关闭后文件：brewphase.db 700 416 B（无 -wal / -shm，WAL 已随正常关闭回写）

PRAGMA wal_checkpoint(TRUNCATE) → 0|0|0        （busy=0，log=0，checkpointed=0）
PRAGMA integrity_check          → ok
PRAGMA user_version             → 24
records                         → 0
proposal.status                 → expired

数据库 SHA-256（仅在 busy=0 的 checkpoint 之后计算）
33841779d5c3c806e6ee91695b9de24cf8e7aa9e8ae3edcb536f679a13bd52c2
```

全程没有删除过 WAL，也没有在有效 WAL 存在时对裸 `.db` 取摘要。

---

## 13. 正式构建不含 Crash Barrier

| 检查 | `out-test`（测试构建） | `out-prod`（正式构建） |
|---|---|---|
| `before_begin_immediate` | 2 | **0** |
| `after_business_write` | 2 | **0** |
| `before_commit` | 2 | **0** |
| `crashBarrier` | 4 | **0** |
| `__CRASH_BARRIER__` | — | **0** |
| `BREWPHASE_BARRIER_ID` | 2 | **0** |
| `bp51a1-barrier` | 2 | **0** |
| 自 kill 符号 `process.kill(process.pid,"SIGKILL")` | 存在 | **0** |

检查对象是 `out-prod/` **整个产物目录**（main + preload + renderer），不只看源码变量值：

```text
grep -rl "before_commit|crashBarrier|BREWPHASE_BARRIER_ID|config-error|bp51a1" out-prod/ → 0 个文件
```

唯一的 `SIGKILL` 命中是**既有产品代码**，与本轮无关，逐条给出上下文：

```text
1) git 命令超时归因：err.signal === "SIGTERM" || err.signal === "SIGKILL" → GitCommandError("git_timeout")
2) 一段注释：「用户在最后确认后、业务事务开始前进程被 SIGKILL 时…」
```

运行期证明：正式构建带着 `BREWPHASE_BARRIER_ID=before_commit` 启动、完整走完恢复流程，
`barrier-prod` 目录**始终为空**。普通环境变量无法激活已删除的屏障。

---

## 14. 测试副本清理结果

```text
/tmp/bp-crash-barrier-c-test          已删除
/tmp/bp51a1（userData / SQLite / device.json / credentials.json / staging.env
            / mcp.token / identity.env / 屏障目录）   已删除
/tmp/bp51a1-fixture（一次性 safeStorage 签发工具）     已删除
/tmp/bp51a1-probe（fail-closed 探针）                已删除
brewphase-pg-51a1 容器                               已删除
```

脱敏证据保留在 `/tmp/bp51a1-evidence/`（cloud / cloud-killswitch / supervisor / app / app-prod
五份日志 + `supervisor-result.json`）；已校验其中**不含 JWT、不含 64 位十六进制密钥串**。

收尾复核：

```text
3001 / 9497 / 54330 均无监听
运行中容器数 = 0
全部容器：brewphase-cloud-test-pg2（3 天前退出）、brewphase-cloud-pg（5 天前退出）—— 未触碰
Production GET https://api.phase.commitbrew.com/health → 200 {"status":"ok"}
```

---

## 15. 场景 C 之外的身份与权限边界

- Grant 只有 `records:create` + `proposals:read`，`tools/list` 实测只返回
  `get_write_status` 与 `create_record`；`update_record` / `create_tag` 不在列表里，
  也没有被调用；
- 关闭写能力用的是**重启一个带 Kill Switch 的新实例**（`gw_4cb9fa09`），不是改内存开关：

```text
tools/list      → ['get_write_status']
直调 create_record → {"code":-32602,"message":"Tool create_record not found"}
```

- `instanceId` 从 `gw_0cf038ce`（开闸）变为 `gw_4cb9fa09`（关闸），可确认跑的是不同实例，
  不是遗留进程。

---

## 16. FAIL / BLOCKED / NOT RUN

| 项 | 状态 | 说明 |
|---|---|---|
| 首次 Supervisor 运行 | ❌ 作废 | 屏障命中与 `.hit` 内容都对，但监督器卡在「第二步确认」的 CDP evaluate 上，没能在窗口内发 SIGKILL，最终由屏障 30 秒超时自杀。**不作为本阶段证据**，原因与修法见 §18.1；修正后重跑才得到 §7–§9 的数据 |
| 场景 A / B | ⏭ 未重跑 | 任务书要求 `不允许先后命中另外两个屏障`，直接引用 5.1A §7 / §8 |
| 事务内 D / F | ⏭ 未重跑 | 沿用 5.1 结论：`approve → execute → 写 → markSucceeded` 全同步无 `await`，外部信号插不进去 |
| 其余 | ✅ | 见 §14 收尾清单 |

没有任何一项是「为了让报告全绿」而放宽或改写的。

---

## 17. 与原工作区一致性（收工复核）

```text
HEAD 396a8817c0628b09e2935cd19c8fcdcc8be222ac（与开工一致）
git status --porcelain | wc -l → 94（与开工一致）
write-operation-runner.ts sha256 f0177988dcd731fe…（与开工一致）
electron.vite.config.ts   sha256 4553136ead999e47…（与开工一致）
grep -rl 'crashBarrier|__CRASH_BARRIER__|bp51a1' Desktop/src → 0
```

本轮**只新增一个文件**：本报告。零 commit、零 push、零部署。

---

## 18. 两个必须记录的发现

### 18.1 监督器不能在「会让主进程阻塞」的那一步等 CDP 回复

第一次运行时，第二次确认用 `Runtime.evaluate` 同步等结果：

```text
14:14:12.674 second step armed
（点击已派发 → 主进程进入 30s 忙等 → CDP 回复永远不回来）
14:14:42.68  屏障超时自杀
```

命中本身是对的（`.hit` 里 `proposal_status_in_tx=succeeded` 等五项齐全），但**监督器错过了
SIGKILL 窗口**，最终由屏障 fail-closed 自杀收场。这类失败与「测试构建缺陷」无关，是**测试脚手架
缺陷**：凡是被测代码会让主线程阻塞的操作，监督器必须「派发即走」，随后的判据只能是**文件系统
上的标记**，不能是 RPC 的返回值。

修法（本轮已采用）：`dispatchClickNoWait()` 只 `ws.send` 不等回复；等待逻辑改为轮询
`before_commit.hit`；同时给所有 CDP 请求加「socket 关闭即 reject」兜底，避免留下永不 settle 的
Promise 把监督器静默挂死。

### 18.2 `before_commit` 是「succeeded 已写、COMMIT 未发」的唯一真实窗口

把三条链放在一起看，5.1 的结论得到确认并被本轮的正面证据补全：

| 位置 | 事务内视图 | 崩溃后持久视图 | 本轮/前轮 |
|---|---|---|---|
| `before_begin_immediate` | 无事务 | `approved` | 5.1A A |
| `after_business_write` | INSERT 有、`executing` 有、`succeeded` 无 | `approved`，无业务行 | 5.1A B |
| `before_commit` | INSERT 有、`succeeded` 有、`entity_id` 有 | **`approved`，无业务行、`entity_id` 为空** | **本轮 C** |

结论只有一句能站住：**无论屏障插在事务里的哪个位置，进程被杀之后库里都不会出现半截状态。**
`executing` 因为与业务数据同事务而**永不持久化**，这也是为什么启动扫描里
`outcome_unknown` 分支在这条路径上不可达——它防的是另一件事（跨进程/跨版本残留），
不是本场景。
