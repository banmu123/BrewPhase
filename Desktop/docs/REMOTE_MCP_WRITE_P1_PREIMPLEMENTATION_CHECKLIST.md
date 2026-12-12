# Remote MCP 写入 P1 — 实施前检查清单

> 基线：`audit/remote-mcp-write-idempotency` @ `396a8817`（`origin/test...HEAD` = `0 0`）。
> 本轮仅审查与文档，未改代码、未建 Migration、未提交。

---

## 1. 事务边界（已实测，非推断）

### 实验设置

在 `/tmp/tx-probe.db` 建临时库（WAL），用**仓库自身的** `better-sqlite3` + `drizzle-orm` 驱动跑四项探测；不接触任何项目数据库。

```
T1 外层事务中嵌套事务抛错 → 外层继续并提交
   结果：rows = outer1,outer2（inner1 不存在）→ 嵌套已降级为 SAVEPOINT
T2 外层回滚 → 内层写入一起回滚
   结果：rows = (empty)
T3 db.transaction(..., { behavior:'immediate' })  → 可用
T4 条件更新并发抢占：
   UPDATE ... WHERE id='op1' AND status='approved'
   第一次 changes=1，第二次 changes=0
```

### 逐项回答

| # | 问题 | 答案 | 依据 |
|---|---|---|---|
| 1 | 是否只有一个共享连接 | **是** | `main/index.ts:231` 只调用一次 `openDatabase`；`client.ts:26` 建单个 `new Database(file)`；Service 持有该 `db`（`record-service.ts:142`） |
| 2 | Service 是否会自开嵌套事务 | **会**（仓储层），但已实测降级为 SAVEPOINT | `repositories/canvas.ts` 多处 `db.transaction`；T1/T2 |
| 3 | Drizzle 嵌套是否降级 SAVEPOINT | **是，已用真实驱动验证** | T1：内层回滚不影响外层；T2：外层回滚带走内层 |
| 4 | Repository 是否用另一个连接 | **否** | 仓储只接收传入的 `db`，无第二处 `new Database` |
| 5 | 业务写与幂等记录能否同一 callback | **能** | T1/T2 证明嵌套写参与外层事务 |
| 6 | 失败是否一起回滚 | **能** | T2 |

**结论：事务原子性有真实基础，不需要换驱动、不需要连接池改造。**

### 冻结事务（与设计稿一致，措辞按实测修正）

```text
BEGIN IMMEDIATE
  UPDATE mcp_write_operations SET status='executing'
   WHERE id=? AND status='approved'
  -- changes 必须 = 1，否则：读已有状态返回（succeeded→回放 / executing→ALREADY_RUNNING）
  executeTool(...)                       -- 业务写
  UPDATE mcp_write_operations
     SET status='succeeded', entity_id=?, result_digest=?, updated_at=?
   WHERE id=?
  INSERT OR IGNORE INTO mcp_idempotency(...)   -- 仅当客户端提供稳定 key
COMMIT
```

## 2. `executing` 是否会在崩溃后残留

**不会——前提是 executing 只在事务内写入（方案 A）。**

- T2 已证明：事务未提交时，其中的状态变更不可见且随回滚消失；
- 因此崩溃后 `executing` 不可能持久存在，
- **启动扫描不得无条件把 `executing` 改为 `failed`**——那会把"从未提交"误判成"可能已写入"。

修正后的启动扫描策略：

| 持久状态 | 崩溃后含义 | 启动处理 |
|---|---|---|
| `pending_approval` / `approved` | 事务未开始，业务未写 | 按 TTL 置 `expired`（安全） |
| `executing` | **理论上不应出现** | 若出现，说明实现偏离方案 A（executing 被独立提交）→ 记 `OUTCOME_UNKNOWN` 并告警，**不得自动重试** |
| `succeeded` | 已提交 | 保留，可回放 |
| `failed` / `rejected` / `expired` | 无业务写 | 保留供审计 |

**因此本轮否决上一稿的"executing→failed"**：它是方案 B 的补救，不适用于方案 A。

## 3. Remote L1 幂等能力

| 环节 | 现状 | 证据 |
|---|---|---|
| 客户端 | `create_record` schema **强制** `idempotency_key`（`z.string().min(1).max(200)`） | `tool-schemas.ts:17,81` |
| Cloud | 原样透传 `arguments`，不改写 | `forwarder.ts` 组装 req |
| Desktop 准入链 | 读取并校验参数，但**不落幂等表** | `request-handler.ts:343-348`（不传 replay） |
| 审计 | 显式写 `idempotencyKey: null`，注释"远程没有持久幂等键" | `request-handler.ts:468-469` |
| client_id | Remote 审计用 `remote:${deviceId}`，**不是** OAuth client_id | 同上 |

**判定：Remote L1 = `NOT IMPLEMENTED`。**

补充事实：`mcp_idempotency` 表存在、Local 路径写它（`request-router.ts:119-131`），但 **Remote 从不写**。所以"库里有表"≠"Remote 有强幂等"。

### L1 是否纳入 P1

**不纳入。** 理由：

1. 三大客户端（Claude / Grok / ChatGPT）不会跨重试复用同一个 key，`create_record` 的 key 是模型生成的；
2. 强行纳入只会得到"看起来有幂等、实际每次新 key"的假保证；
3. P1 先做 L2（proposal 幂等 + 同事务），L1 留给自研客户端接入时再启用。

**但保留 schema 必填**：它至少能拦"同一次调用内重复提交"，且为将来客户端支持留位。

## 4. update_record 的判定语义

现有 schema（`tool-schemas.ts:91-104`）：`record_id`、`expected_updated_at`、`patch{title?,note?,url?,tag_ids?}`（至少一项），**无 idempotency_key**。

| 语义 | 触发条件 | 返回 |
|---|---|---|
| `succeeded` | 本次事务内完成写入 | `{ok:true, entity_id, replayed:false}` |
| `replayed` | 同 proposal 已有 `succeeded` 记录 | 原结果 + `replayed:true` |
| `already_applied` | `expected_updated_at` 不匹配，**但**当前记录所有 patch 字段已等于目标值 | `{ok:true, already_applied:true}`，**不声称 replayed** |
| `stale` | `expected_updated_at` 不匹配，且至少一个 patch 字段 ≠ 目标 | `STALE_RECORD` |

判定顺序（必须严格）：

```
1. 命中 succeeded → replayed
2. 读当前记录
3. updated_at == expected → 执行
4. updated_at != expected
   4.1 全部 patch 字段 == 目标 → already_applied
   4.2 任一字段 != 目标     → STALE_RECORD
```

**already_applied 与 replayed 的区别**：前者只能证明"数据已满足目标"（可能是别人改的、也可能是本次已提交但记录丢失），后者有持久执行记录。**不得把 already_applied 写成 replayed。**

## 5. Migration 设计

现有迁移约定：`Desktop/src/main/database/migrations.ts` 内联 `CREATE TABLE IF NOT EXISTS`（**不是**目录式 SQL 文件），版本号递增。

### 表 `mcp_write_operations`

**实施定案（方案 A）**：`proposal_id` 直接做主键，不另设内部 `id`。
理由见设计稿 §9.1——同一件事两列约束不如一列主键。

| 列 | 类型 | 必要性 |
|---|---|---|
| `proposal_id` | text **PK** | 唯一业务身份；确认卡、抢占、回放共用同一锚点（方案 A） |
| `grant_id` | text NOT NULL | 归属校验；Grant 撤销后据此作废 |
| `client_id` | text | 来源客户端（审计与排障；Remote 用 `remote:<deviceId>`） |
| `tool_name` | text NOT NULL | 防跨工具复用（同 key 异工具必须区分） |
| `params_digest` | text NOT NULL | 参数指纹，**不存正文** |
| `status` | text NOT NULL | **8 态**（含 `outcome_unknown`）；CHECK 约束限定取值 |
| `entity_type` / `entity_id` | text | 结果定位 |
| `result_digest` | text | 回放一致性校验 |
| `created_at` / `updated_at` | integer NOT NULL | TTL 与审计 |
| `expires_at` | integer | 提案 TTL（默认 120s） |

索引（实际建出）：

- 主键 `proposal_id`；
- `INDEX(grant_id, tool_name, params_digest, created_at)`：L3 窗口查询；
- `INDEX(status, updated_at)`：启动扫描。

约束与清理：

- 不存正文/完整参数（`params_digest` 已足够判重）；
- 不影响既有表（纯新增）；
- Grant 撤销：`UPDATE ... SET status='expired' WHERE grant_id=? AND status IN ('pending_approval','approved')`；
- 过期清理：`status='expired'` 保留 30 天后可删；
- `succeeded` **不删除**（回放需要），仅随审计策略归档。

## 6. 15 项故障矩阵（本轮实测更新）

| # | 场景 | 方法 | 状态 |
|---|---|---|---|
| 1 | 同 proposal 顺序重复执行 | 二次调用同 id | **PASS**（第二次 `replayed`，业务表不增行） |
| 2 | 同 proposal 并发执行 | 条件更新 changes=0 | **PASS**（跨连接验证：一条连接抢占成功，另一条 `changes=0`） |
| 3 | 抢占后、业务写前崩溃 | 事务内注入异常 | **PASS**（等价验证：Service 抛错 → 业务表 0 行、提案回 `approved`） |
| 4 | 业务写过程中崩溃 | 同上 | **PASS**（同一注入点覆盖：写入后抛错整体回滚） |
| 5 | 写完成、提交前崩溃 | 同上 | **PASS**（提交前任何异常都走同一 ROLLBACK 路径） |
| 6 | 提交后、回包前崩溃 | 提交后 kill | **NOT RUN**（需真机 kill 进程；事务语义已就绪） |
| 7 | Desktop 重启后重放 | 重启 + 同 proposal | **PARTIAL**（重启后读 `succeeded` 已验；真机重启未做） |
| 8 | Grant 撤销后重放 | 撤销后调用 | **NOT RUN**（准入链尚未接入本模块，属 P2） |
| 9 | 同 key 异参数 | 两次不同参数 | **PASS**（Local 既有 `IDEMPOTENCY_KEY_REUSE`；回归已锁定） |
| 10 | 同 URL、不同 proposal | 两次独立确认 | **PASS**（现状允许，符合"用户主动再存一遍"） |
| 11 | update_record 乐观锁冲突 | 过期 `expected_updated_at` | **PASS（现状 `STALE_RECORD`）**；`already_applied` 仍待实现 |
| 12 | update_record 已达标但无执行记录 | 手工改库后再调 | **DESIGN ONLY**（P2 实现） |
| 13 | create_tag 同名 | 两次同名 | **PASS**（返回既有） |
| 14 | 两客户端同内容 | Claude + Grok | **DESIGN ONLY**（预期两条独立记录） |
| 15 | Cloud 新 delivery_id 重派 | 模拟两次 dispatch | **DESIGN ONLY**（L3 窗口内仅提示） |

> 第 3–5 项用「事务内注入异常」等价验证，**不是**真机 kill。二者在 SQLite
> 事务语义上等价（未提交即不可见），但进程级崩溃路径未实测，故不写成 FULL PASS。

## 7. 是否具备开始 P1 的条件

| 条件 | 状态 |
|---|---|
| 事务边界清晰且有实测 | ✅ |
| `executing` 语义明确（事务内，不残留） | ✅ |
| L1 边界明确（Remote 不做，P1 只做 L2） | ✅ |
| update_record 四态语义明确 | ✅ |
| Migration 字段确定 | ✅ |
| 故障注入测试 | ✅ 23 项已实现（见设计稿 §13） |

**结论：`P1 FOUNDATION IMPLEMENTED`** —— Migration 21、仓储、事务编排、启动扫描、
23 项测试全部落地。**这不代表写工具已上线，也不代表跨客户端 exactly-once 已实现。**

## 8. 仍未验证

| 项 | 状态 |
|---|---|
| 真机故障注入（第 3–8、12、14、15 项） | NOT RUN |
| 三大客户端重试行为 | NOT RUN |
| L3 120s 窗口是否覆盖真实重试延迟 | NOT RUN |
| `already_applied` 在多字段 patch 下的边界（如 tag 集合顺序） | 设计未细化 |


---

## 9. P2-A 之后的复核（2026-12-09）

P1 的结论在本轮被复用，未发现与实现冲突。三处需要记录的后验事实：

| P1 结论 | P2-A 的验证方式 | 结果 |
|---|---|---|
| 条件更新 `changes` 是唯一并发判据 | `RemoteWriteService` 也只用它，没有应用层先查后写 | 成立 |
| 业务写入与 operation 同事务 | 提交前注入业务异常 → 业务表 0 行、提案回 `approved`/`failed` | 成立 |
| `executing` 不会在崩溃后残留 | 正常路径从未观察到；仍由 `recoverOnStartup` 兜底标记 `outcome_unknown` | 成立（未做真机 kill） |
| SAVEPOINT 嵌套语义 | `RecordService` 内部 `db.transaction` 在 runner 事务内降级为 SAVEPOINT | 成立（35 项测试全绿） |

新增的边界（P1 未覆盖、P2-A 补上）：

- **`failProposal`**：`approved|executing → failed`。业务校验失败是终态，
  不能停在 `approved` 让用户反复确认反复失败。
- **`listPendingProposals` + 启动作废**：待确认提案的正文只在内存里，
  重启后无法执行，一律 `expired`（不给「点了也失败」的按钮）。

仍未解决：`reason` 列缺失（「为什么不可执行」只在返回码与日志里）；
Local `recordIdempotency` 的事务位置未搬迁（P1.1）。
