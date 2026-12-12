# P2-B2B-5.2 — Concurrent Confirmation & Duplicate Request Safety

**终态：`P2-B2B-5.2 CONCURRENT CONFIRMATION & DUPLICATE REQUEST SAFETY VERIFIED`**

```text
SAME PROPOSAL CONCURRENT CONFIRM: VERIFIED
SINGLE BUSINESS EXECUTION: VERIFIED
CONCURRENT MCP DEDUPLICATION: VERIFIED
PROPOSAL UNIQUENESS: VERIFIED（当前执行模型下成立，无数据库约束兜底 —— 见 §3.3）
CROSS CLIENT SEMANTICS: DOCUMENTED（跨 Client 无 exactly-once）
WSS DELIVERY REPLAY: EXPLICITLY NOT SUPPORTED（服务端无重发；写路径不经过投递级去重 —— 见 §8）
CONCURRENT UPDATE OPTIMISTIC LOCK: VERIFIED
INDEPENDENT CONCURRENT WRITES: VERIFIED
GRANT ISOLATION: VERIFIED
NO DUPLICATE BUSINESS WRITE: VERIFIED

STAGING WRITE GATE AFTER TEST: CLOSED
PRODUCTION WRITE: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

| 项 | 值 |
|---|---|
| 工作目录 | `/tmp/bp-audit` |
| 分支 | `audit/remote-mcp-write-idempotency` |
| HEAD | `396a8817c0628b09e2935cd19c8fcdcc8be222ac`（开工 = 收工） |
| 开工 / 收工 `git status --porcelain` | 95 / 95 |
| 主工作区 `promo/mcp-directory-submission` | 未触碰（`5a53721b`） |
| 零 commit / 零 push / 零部署 | ✅ |

本轮**没有修改任何产品代码**，也没有在测试副本里加屏障：并发测试所需的时序全部由「同 tick 派发 + 真实 SQLite 双连接」构造，不需要往事务里插桩（理由见 §4）。

---

## 1. Git 基线

```text
$ pwd                          → /tmp/bp-audit
$ git branch --show-current    → audit/remote-mcp-write-idempotency
$ git rev-parse HEAD           → 396a8817c0628b09e2935cd19c8fcdcc8be222ac
$ git status --short | wc -l   → 95
$ git diff --stat | tail -1    → 32 files changed, 1500 insertions(+), 95 deletions(-)
$ git diff --check             → 无输出（exit 0）
$ git worktree list
/Users/banmu/Brew/BrewPhase  5a53721b [promo/mcp-directory-submission]
/private/tmp/bp-audit        396a8817 [audit/remote-mcp-write-idempotency]
/Users/banmu/r2k6-build-wt   8b5b914c (detached HEAD)
```

---

## 2. 幂等实现审计（12 问，逐条给出源码位置与实测）

| # | 问题 | 结论 | 依据 |
|---|---|---|---|
| 1 | 同一 Proposal 能否进入两次 Confirm Handler | **能**。两次都会进入 `confirm()`，由主线程串行执行 | 场景 A 实测：两个 IPC 都返回了明确结果 |
| 2 | 两个确认如何竞争写事务 | 真正竞争点只有一个：`claimForExecution` 的**条件 UPDATE**（`approved → executing`），`changes === 1` 才允许执行 | `mcp-write-operations.ts:218`；§3.3 双连接实测 |
| 3 | 第二个确认何时检查状态 | **两次**：入口 `switch (row.status)`；`approveProposal` 返回 false 后再 `getProposal` 复核一次 | `remote-write-service.ts:665,737-762` |
| 4 | 成功后第二个确认得到什么 | `{ kind: 'replayed', entityType, entityId }` —— 明确终态，不是错误，不重复执行 | 场景 A 实测 |
| 5 | 去重查询是否受事务保护 | **否**。`propose()` 全程无显式事务，`findActiveDuplicate` 与 `createProposal` 是两条独立 autocommit 语句 | `remote-write-service.ts:339,369` |
| 6 | 是否有数据库唯一约束保护并发创建 | **没有**。表上只有主键 autoindex + 两个普通索引（窗口/状态），去重键无 UNIQUE | §3.3 探针实测 |
| 7 | 参数摘要包含哪些字段 | `sha256(canonicalJson(strict 解析后的 params))`：键排序、数组保序、`undefined` 丢弃；`update_record` 额外包含 Desktop 注入的 `expected_updated_at` | `mcp-idempotency.ts:88-99` |
| 8 | `client_id` 是否参与去重键 | **是**：`(grant_id, client_id, tool_name, params_digest)` | `findActiveDuplicate` 的 WHERE |
| 9 | 同 Grant、不同 Client 会怎样 | **结构上不可构造**：`mcp_grants` 的唯一键是 `(user_id, client_id, resource)`，一个 grant 只属于一个 client。实际形态是「同用户 + 两个 client + 两个 grant」→ 两条提案 | 场景 C；`cloud/src/db/schema.ts` 唯一索引 |
| 10 | 重复 Delivery ID 如何处理 | **读路径**：in-flight → `PROTOCOL_VIOLATION` 拒绝；done → 命中缓存回放（`request_hash` 不符则拒绝）。**写路径**：走 5b 分流，早于 hash/缓存/占位，直接进 `propose()` 去重 | `request-handler.ts:510-524 / 569-630`；§8 |
| 11 | 不同 MCP Request ID、相同参数是否触发同一 Proposal | **是**，返回同一 `proposal_id` 且 `deduped=true` | 场景 B（2/5/10 并发） |
| 12 | 能支持哪些 exactly-once 结论 | 业务执行 **at-most-once**（条件 UPDATE + BEGIN IMMEDIATE）；提案 **at-most-one-active**（仅靠单线程同步执行，无库级约束）；传输层 at-most-once 仅覆盖读路径；跨 Client **无** exactly-once | §3、§5–§8 |

必须分开的五个层次（本轮全部逐层验证，不合并称呼）：

| 层 | 机制 | 实测 |
|---|---|---|
| 传输层重复投递 | 结果缓存 `(grant_ctx, delivery_id)` | 读路径 ST-6/7/8/30 通过；写路径**不经过**（§8） |
| MCP 客户端独立重复调用 | `findActiveDuplicate` 去重 | 场景 B |
| Proposal 层重复请求 | 同上去重 + 同 id 内容比对 | 场景 B/G |
| Desktop UI 重复确认 | `approveProposal` 条件更新 + `replayed` | 场景 A |
| 业务层重复执行 | `claimForExecution` 唯一抢占点 | 场景 A/E 与双连接探针 |

---

## 3. Proposal 唯一约束与真实并发边界

### 3.1 表上到底有什么

```text
$ sqlite3 brewphase.db "select name from sqlite_master where type='index' and tbl_name='mcp_write_operations'"
sqlite_autoindex_mcp_write_operations_1   ← 主键 proposal_id
mcp_write_ops_window_idx                  ← (grant_id, tool_name, params_digest, created_at) 普通索引
mcp_write_ops_status_idx                  ← status 普通索引
```

### 3.2 去重查询的形状

```sql
SELECT * FROM mcp_write_operations
 WHERE grant_id = ? AND client_id = ? AND tool_name = ? AND params_digest = ?
   AND status IN ('pending_approval','approved','outcome_unknown')
 ORDER BY created_at DESC
```

`outcome_unknown` 命中时**不新建**、不应答重放，直接拒绝并回传既有 proposal id（`OUTCOME_UNKNOWN`）。

### 3.3 没有唯一约束 —— 实测（在数据库副本上做）

```text
DUPLICATE_KEY_INSERT_ALLOWED = true        ← 同 (grant,client,tool,digest) 插两行：成功
UNIQUE_INDEXES_ON_TABLE = [autoindex(PK), mcp_write_ops_window_idx, mcp_write_ops_status_idx]
```

结论必须写清楚：**「同一参数只会有一条活动提案」不是数据库保证的，是 Node 单线程同步执行保证的。**
`propose()` 从去重查询到 INSERT 之间没有 `await`，所以第二个请求不可能插进这个窗口。
一旦将来在两者之间引入任何异步（读盘、网络、审计 flush），这条保证立刻失效，而库不会拦。
这是本轮最值得记住的一条风险，不是当前缺陷。

### 3.4 抢占的唯一性（双连接实测，不依赖事件循环）

```text
CONN1 持有 BEGIN IMMEDIATE 并执行 claim（approved → executing）
CONN1_CLAIM_CHANGES = 1
CONN2 此时尝试 BEGIN IMMEDIATE  → BLOCKED:SQLITE_BUSY
CONN1 COMMIT 后 CONN2 再 claim  → CONN2_AFTER_CONN1_COMMIT_CLAIM_CHANGES = 0
```

这就是「业务最多执行一次」的物理依据：不是先读后写，而是「条件 UPDATE 影响行数」+「写锁串行」。

---

## 4. 并发测试工具与确定性来源

没有引入任何新屏障。三类确定性来源：

1. **同 tick 派发**：`Promise.all([confirm(id), confirm(id)])` —— 两个 IPC 消息在同一个同步块内发出，
   实测 `same_tick_dispatch_ms ≈ 0.1–0.2`；不是 `sleep` 拼出来的「看起来并发」。
2. **真实 SQLite 双连接**（§3.4）：跨连接才有真正的 `BEGIN IMMEDIATE` 争用，用来证明独占性
   不依赖事件循环。
3. **真实 MCP 并发**：同参数 N 个 HTTP 请求一次性 `Promise.allSettled` 发出（§6）。

测试代码只在一次性副本 `/tmp/bp52/app` 里，正式构建与仓库均未改动。

---

## 5. 场景 A — 同一 Proposal 双重并发确认（最高优先级）

真实 create_record：MCP 落提案 → 同 tick 两次真实 IPC `remoteWrite.confirm`。

```json
{
  "same_tick_dispatch_ms": 0.2,
  "results": [
    { "kind": "executed", "proposalId": "0db851d5-…", "entityType": "record", "entityId": "96c59340-…" },
    { "kind": "replayed", "proposalId": "0db851d5-…", "entityType": "record", "entityId": "96c59340-…" }
  ]
}
```

SQLite：

```text
records = 1
proposals = 1
0db851d5-… | succeeded | entity_id = 96c59340-5cb7-4abd-8a2e-890777795f8e
record_ids = 96c59340-5cb7-4abd-8a2e-890777795f8e
```

| 证据 | 结果 |
|---|---|
| Proposal ID 两次相同 | ✅ `0db851d5-…` |
| Confirm Request 两个独立 | ✅ 两个 IPC 各自返回 |
| Application Service 调用次数 | **1**（records +1，无第二条） |
| BEGIN IMMEDIATE 竞争 | 同 tick 串行；独占由条件 UPDATE 保证（§3.4） |
| SQLite INSERT | 1 次 |
| Proposal succeeded | 1 条 |
| Record 数量变化 | +1 |
| 第二次确认 | `replayed` + 同一 `entityId`，非报错、非再执行 |

不是靠 UI 显示判断的：三个数字（records / proposals / entity_id）来自库。

---

## 6. 场景 B — 同一 MCP 请求并发重复提交

同一 grant/client/tool/`idempotency_key`，不同 JSON-RPC id，一次性并发发出。

| N | 耗时 | 不同 proposal_id 数 | deduped 标记 | 新增提案 |
|---|---|---|---|---|
| 2 | 73 ms | **1** | `[false, true]` | +1 |
| 5 | 56 ms | **1** | `[true,false,true,true,true]` | +1 |
| 10 | 66 ms | **1** | 1×false + 9×true | +1 |

- 所有响应指向**同一个** `proposal_id`；
- 每批只新增 1 条提案，无第二条；
- 业务表零写入（提案未被确认，records 不变）；
- 完成顺序不等于派发顺序（N=5 里 `false` 出现在第二位）——这正说明它们真的在并发队列里，而非顺序执行被我误读。

**这组数据能证明什么、不能证明什么**：能证明「当前实现下并发重复请求只产生一条活动提案」；
不能证明「数据库层面唯一」。后者见 §3.3，结论是没有。

---

## 7. 场景 C — 同一 Grant、不同 Client 的去重边界

先纠正一个前提：**「同一个 Grant、不同 Client」在当前 schema 下不存在**。
`mcp_grants` 唯一键 `(user_id, client_id, resource)`，一条 grant 天生属于一个 client。
所以本轮构造的是它的实际等价形态：**同用户 + Client A（grant A）+ Client B（grant B），参数与幂等键完全相同**。

```text
A: ba313134-81e5-4d2d-8807-a1c6d8534821  deduped=false  (bp52-client-a)
B: cc43c91f-1669-4f35-a7ec-355416f0107f  deduped=false  (bp52-client-b)
same_proposal = NO
```

分别确认后：

```text
A: executed → e337b43b-d7e3-48a1-8903-218d250a8b5f
B: executed → 0e9f2c8a-8fb3-415d-af76-709cca4a4488
records delta = +2（两条内容相同、id 不同）
```

**结论（按任务书要求明确写出）：同 Grant 不代表跨 Client exactly-once。**
两个 Client 各自有一条提案、各自需要用户确认、各自产生一次业务写入。
这不是缺陷，是当前去重键 `(grant_id, client_id, …)` 的直接推论；没有合约设计就不该动这个键。

---

## 8. 场景 D — 重复 WSS Delivery

### 8.1 服务端不会重发

`cloud/src/link/request-registry.ts` 没有重试/重发逻辑：超时以 `INTERNAL_ERROR`（不可重试）收口，
迟到/重复的 `res` 只记 `link_duplicate_res` 并丢弃。**所以「服务端主动重复派发同一 delivery_id」不存在。**

### 8.2 客户端防御分两条路，且两者不同

```text
request-handler 准入顺序：
  … 5  设备绑定
    5b Remote 写工具分流 → handleWriteProposal()  ← 写工具在这里就返回了
  … 9  request_hash 校验
    10 结果缓存查询（in-flight 拒绝 / done 回放 / hash 不符拒绝）
    11 占位 + 执行
```

- **读路径**：in-flight → `PROTOCOL_VIOLATION`；done → 回放（含 `meta.cached=true`）；
  同 id 不同 `request_hash` → 拒绝且不覆盖原缓存。既有用例 ST-6/ST-7/ST-8/ST-30 全部通过。
- **写路径**：**不经过**第 9/10/11 步，因此既没有 `request_hash` 校验，也没有投递级占位与回放。

本轮为写路径补了两个用例（副本 `tests/integration/remote-write-split.test.ts`，15 个用例全绿）：

| 用例 | 结果 |
|---|---|
| D1 同一 delivery_id、同一参数重复投递 | 同一 `proposal_id`；`meta.cached=false`；`deduped=true`；提案数不变；records=0 |
| D2 同一 delivery_id、**不同**参数 | **生成两条提案**（写路径不校验 `request_hash`） |

D1 说明「重复投递不会被写两次」，但保护来自**提案去重**而不是投递级去重；
D2 是协议层的既有偏差：读路径会拒绝同一个 delivery_id 换内容，写路径不会。
影响面有限（每条提案仍需用户逐条确认，不会自动写入），但**不应被描述成「投递层 exactly-once」**。

### 8.3 判定

```text
WSS DELIVERY REPLAY: EXPLICITLY NOT SUPPORTED
```
服务端没有重发机制，因此「重放后仍安全」这件事没有真实路径可验；客户端防御只在读路径完整，
写路径由提案去重兜底，并存在 §8.2 D2 的哈希不校验偏差。

---

## 9. 场景 E — 并发 update_record 的乐观锁

前置条件先证明成立（否则不算并发乐观锁证据）：

```text
record = 4e0c5dde-…   version_before = 1796912683893   version_after(两条提案建好后) = 1796912683893
same = YES
```

两个提案（不同标题、不同幂等键）都基于**同一版本**，同 tick 并发确认：

```json
{ "same_tick_dispatch_ms": 0.1,
  "results": [
    { "kind": "executed", "proposalId": "470808ed-…" },
    { "kind": "refused",  "proposalId": "2b78c786-…", "code": "STALE_RECORD",
      "message": "record changed since 1796912683893 (now 1796912686347); re-read and retry" } ] }
```

```text
470808ed-… | succeeded
2b78c786-… | failed | STALE_RECORD
record     | title = P2B2B52-E2-AA | updated_at = 1796912686347
```

- 只保留一个成功修改，**没有混合字段**（`note` 未被任何一方改动）；
- 失败提案落 `failed` + `last_error_code=STALE_RECORD`，不会自动重试；
- 与 `get_write_status` 的报告口径一致（终态）。

---

## 10. 场景 F — 不同 Proposal 的并发独立写入

两条不同记录、两个互不冲突的更新提案，同 tick 并发确认：

```text
Q1 → executed，entity_id = 202c646a-…（= R1）
Q2 → executed，entity_id = 4f975825-…（= R2）
R1.title = P2B2B52-F1-updated
R2.title = P2B2B52-F2-updated
两个提案均 succeeded，均无 last_error_code
```

没有全局状态污染、没有互相覆盖、没有错误拒绝。**实际是串行完成**（单主线程），
这与任务书「不要求并发事务必须同时提交」一致：要求的是不丢数据、不误拒、不混乱，三条都成立。

---

## 11. Grant / User / Device 隔离

| 检查 | 结果 |
|---|---|
| Client B 查 Client A 的提案 | `get_write_status` → `NOT_FOUND`（不是 403，避免存在性泄露） |
| 伪造 `grant_id` / `user_id` / `device_id` 进 create_record | 提案创建成功，但落库的 `grant_id`/`client_id` 是**真实身份**（`73e92b56-…` / `bp52-client-a`），伪造字段无任何影响 |
| 终态提案再确认 | `replayed` + 同一 entity，records 不增 |
| 撤销 Grant B 后确认其 pending 提案 | 提案先被 `grant_update` 失效（`invalidation_reason=grant_revoked`，`status=expired`），确认返回 `EXPIRED`；业务零写入 |
| 撤销后 B 的 token 再调用 `/mcp` | **HTTP 401**（token 随 grant 撤销失效） |
| 撤销后 A 是否受影响 | 不受影响：新建 + 确认 → `executed` |
| Kill Switch 关闭后 | `tools/list` 只剩 `get_write_status`；直调 `create_record` → `-32602 Tool create_record not found`；只读查询仍正常 |

一处口径差异需要说明：**Grant 撤销后的确认返回 `EXPIRED` 而不是 `GRANT_REVOKED`**。
因为撤销事件已经把提案推进到终态（`expired` + `grant_revoked` 原因），`confirm()` 入口按 `expired` 分支拒绝。
状态与原因都在库里，可判；但对调用方来说错误码不是最贴近语义的那个。

### 11.1 过期提案与重放（G7）

把一条提案的 `expires_at` 改到过去（**测试夹具操作，非产品行为**），再用完全相同的参数重放：

```text
重放响应：{ status: "pending_approval", proposal_id: 同一条, deduped: true,
            expires_at: "2026-10-…"（已过去） }
提案数量：1（未新建）
确认：refused EXPIRED
最终：status = expired，业务零写入
```

**发现**：`findActiveDuplicate` 只看 `status`，不看 `expires_at`，所以「已过期但还没被扫描物化」的提案
会被当成活动项复用，客户端拿到 `pending_approval` + 一个已经过去的时间戳。
`get_write_status` 和 UI 都会把这个状态正确算成 `expired`，只有 `propose()` 的复用应答没做这个换算。
不会导致写入（确认必被拒），属于应答一致性问题。

---

## 12. SQLite 最终数据结果

```text
records = 8                     create_record succeeded = 8   → 一一对应，无重复写入
proposals by status: succeeded 12 | pending_approval 5 | expired 2 | failed 1
活动提案中重复 (grant,client,tool,digest) 组数 = 0
create_record 的成功提案里出现同 entity 重复的次数 = 0
```

`update_record` 的 4 条 succeeded 分布在 2 条记录上（同一记录多次更新，属正常）。

---

## 13. Proposal 状态矩阵（本轮全部提案）

| 来源 | 数 | 终态 | 说明 |
|---|---|---|---|
| 场景 A 基准 | 1 | succeeded | 第二次确认得 `replayed` |
| 场景 B（2/5/10） | 3 | pending_approval | 未被确认，仅验证去重 |
| 场景 C 跨 Client | 2 | succeeded ×2 | 两条内容相同的记录 |
| 场景 E 基准 + 双提案 | 3 | succeeded 2 / failed 1 | 失败者为 STALE_RECORD |
| 场景 F | 4 | succeeded ×4 | 两条记录各两代（基准 + 更新） |
| 场景 G（伪造字段/撤销/过期/终态） | 4 | pending 2 / expired 2 | 撤销与过期各一条 |
| 合计 | 17 | — | 与库内统计一致 |

---

## 14. 完整测试结果

| 项 | 命令 | 结果 |
|---|---|---|
| Desktop 全量（**原始工作区**，权威） | `npx vitest run` | **151 passed / 1 skipped（152 文件）**；**2563 passed / 6 skipped（2569）**；exit 0；187.8s |
| Desktop 全量（副本，含新增 D1/D2） | `npx vitest run` | 147 passed + 4 failed（文件）；2545 passed / 2 failed / 6 skipped；exit 1 —— 4 个失败全部是**副本环境缺失**，见下 |
| 副本 4 个失败文件在同一批文件上的对照 | 在原始工作区单跑这 4 个文件 | **4 passed**，说明与代码无关 |
| 目标用例（写路径 D1/D2） | `npx vitest run tests/integration/remote-write-split.test.ts` | **15 passed** |
| Cloud 全量 | `npx vitest run` | **95 passed（95 文件）／1854 passed**；exit 0；126.4s |
| Desktop 类型检查 | `tsc -p tsconfig.node.json` / `tsconfig.web.json` | 均 exit 0（副本需补 `fixtures/` 与 `cloud/src/mcp-http/result.ts` 两个只读依赖，否则报 2 个 module-not-found） |
| Cloud 类型检查 | `npx tsc --noEmit` | exit 0 |
| Electron 构建 | `npx electron-vite build` | 成功；产物中 `before_commit` / `crashBarrier` 计数 **0**（本轮未引入屏障） |
| MCP stdio 构建 | `npx vite build --config vite.mcp.config.ts` | exit 0 |

副本 4 个失败的准确原因（全部与产品代码无关）：

1. `tests/unit/verify-release-tag.test.ts` → `ENOENT /private/tmp/bp52/.github/workflows/desktop-release.yml`（副本只拷了 `Desktop/`，没有仓库根 `.github/`）；
2. `tests/unit/chrome-host-installer.test.ts` → 同样依赖仓库根路径；
3. `tests/unit/chrome-host-status.test.ts` → `manifestValid` 断言失败（副本路径下的宿主 manifest 指向校验）；
4. `tests/unit/chrome-companion.test.ts` → 扩展侧常量与产物路径一致性检查。

上述 4 个文件在原始工作区**单跑 4/4 通过**，因此不作为产品回归结论，也不通过「重复跑直到绿」来掩盖。

**没有抖动**：Desktop 与 Cloud 各只跑一次（副本一次、原始一次，用途不同），全部记录的退出码如上。

---

## 15. 所有失败尝试（含本轮自己的脚本缺陷）

| # | 现象 | 原因 | 处理 |
|---|---|---|---|
| 1 | `confirm.mjs pair` 第一次把两个不同的 id 传到同一处 | 我的参数切片写错（`slice(3)` 取到的是第一个 id），结果把 P1 确认了两次 | 修正为显式第三个参数；**该次数据作废**，重做了一次干净的 E（新记录 + 新版本快照），报告只采用重做后的数据 |
| 2 | 新增 D1 用例初版断言 `meta.cached === true` 失败 | 写路径在 5b 分流，根本不过结果缓存 | 不是产品 bug，是断言写错了；改为断言真实语义（`cached=false` + `deduped=true`），并补 D2 记录 delivery_id 复用不同内容的行为 |
| 3 | Cloud 全量测试首跑直接失败 | 测试需要 `127.0.0.1:54329` 的独立测试库，本轮未启动；global-setup 抛 `ECONNREFUSED`，日志里**没有任何测试用例结果**（这一条是判据，不是我记下的退出码——那次命令尾部挂了 `tail`，包装层的退出码恒为 0，vitest 自己的码没被采集） | 按报错提示启动 `brewphase-cloud-test-pg` 后重跑 → 95 文件 / 1854 全过 |
| 4 | 副本 `tsc` 报 2 个 module-not-found | 副本只拷 `Desktop/`，缺少仓库根 `fixtures/` 与 `cloud/src/mcp-http/result.ts` | 补齐这两个只读文件后 exit 0 |

没有任何一条是「改小断言让它变绿」。

---

## 16. 清理结果

```text
Staging Write Gate：已关闭（换实例 gw_150af320，Kill Switch=1）
新写请求拒绝：tools/list → ['get_write_status']；create_record → -32602 not found
Desktop：已停止（9497 释放）
Cloud：已停止（3001 释放）
Staging PostgreSQL：容器 bp52-pg 已删除
Cloud 测试库：容器 brewphase-cloud-test-pg 已删除
测试 User / Grant / Session / Refresh Token / Device Token / 私钥：随容器与 userData 一并删除
临时 SQLite / userData / 一次性 fixture：已删除
原工作区：HEAD 396a8817，git status 95 项（与开工一致）
端口：3001 / 9497 / 54329 / 54330 均无监听
运行中容器：0
历史已退出容器：brewphase-cloud-test-pg2（3 天前）、brewphase-cloud-pg（5 天前）—— 未触碰
脱敏证据：/tmp/bp52-evidence/（6 份日志 + db-probe.txt，已校验无 JWT）
Production：GET https://api.phase.commitbrew.com/health → 200 {"status":"ok"}
```

未保留任何可复用的测试凭证：token 只存在于已被删除的 `/tmp/bp52/token-*`，
设备私钥只存在于加密的 `device.json`（随 userData 删除），远端记录随容器删除。

---

## 17. Production 隔离

- 未部署、未改任何生产配置、未连生产数据库；
- 唯一一次出网访问是只读 `GET /health` → 200；
- Cloud 全程 `NODE_ENV=staging` + `staging-isolated` + `BASE_URL=127.0.0.1:3001`，
  Write Gate 的三重显式开关都在本机；
- 主工作区 `promo/mcp-directory-submission` 未被读写。

---

## 18. FAIL / BLOCKED / NOT RUN

| 项 | 状态 | 说明 |
|---|---|---|
| 场景 A/B/C/E/F/G | ✅ | 全部用真实 Desktop + 真实 Cloud + 真实 MCP/IPC |
| 场景 D 服务端重发 | ⛔ **EXPLICITLY NOT SUPPORTED** | Cloud 无重发机制，构造不出真实路径；不做「假称已具备」的表述 |
| 场景 D 写路径投递级去重 | ⚠ 偏差已记录 | D2：同 delivery_id 换内容会生成两条提案（读路径会拒） |
| 「同 Grant 不同 Client」原命题 | ⛔ 不可构造 | schema 上一 grant 一 client，已用等价形态替代并说明 |
| 提案唯一性的数据库级保证 | ❌ 不存在 | 仅单线程同步执行保证（§3.3），作为风险记录 |
| 过期提案的复用应答一致性 | ⚠ 偏差已记录 | §11.1：返回 `pending_approval` + 过去的 `expires_at` |

三条偏差都不会造成重复业务写入、重复确认成功或数据覆盖；它们属于「语义/应答不一致」，
本轮按任务书要求只记录、不擅自改协议。

---

## 19. 三条必须带走的结论

1. **「不会重复写」这件事目前靠两层，第二层并不存在。**
   真正的独占是 `claimForExecution` 的条件 UPDATE（双连接实测 `changes` 1 → 0）；
   而「同一参数不会出现两条活动提案」只靠单线程同步执行，库上没有唯一约束。
   任何把 `propose()` 改成异步的改动，都会把这条保证悄悄拿掉。

2. **写请求在准入链上比读请求「短一截」。**
   写工具在 5b 就分流，跳过了第 9 步 `request_hash`、第 10 步结果缓存、第 11 步在途占位。
   好处是重复投递会被提案去重吸收；代价是同一个 delivery_id 换内容不会被拒（D2），
   也不存在「投递级 at-most-once」这层语义。

3. **跨 Client 没有 exactly-once，且不该在没有合约的情况下补。**
   去重键含 `client_id`，两个 Client 就是两条提案两次写入。要让它们合并，
   需要先定「谁的授权为准、谁承担重复风险」，那是协议变更，不是并发修复。
