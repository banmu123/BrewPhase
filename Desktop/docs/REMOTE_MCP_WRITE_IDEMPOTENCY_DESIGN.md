# BrewPhase Remote MCP — 持久幂等与事务原子性设计（P1 冻结稿）

> 基线：`audit/remote-mcp-write-idempotency` @ `396a8817`（`git merge-base --is-ancestor origin/test HEAD` 通过，即与 `test` 同源）。
> 本轮只做设计与代码核验：未改业务代码、未建 Migration、未开放写权限、未提交。
>
> **一句话结论**：**"同一 proposal 只执行一次"可以保证；"跨客户端重试只执行一次"只能对愿意带稳定 `idempotency_key` 的客户端保证，其余只能是 best-effort。** 原子性有现成基础（单 better-sqlite3 连接 + WAL），但当前写入路径**没有**把业务写与幂等记录放进同一事务——这是 P1 必须补的第一件事。

---

## 1. 最终架构

```
┌──────────────┐
│ AI 客户端     │  Claude / Grok / ChatGPT：JSON-RPC id、无 idempotency 字段
└──────┬───────┘
       │ tools/call{name, arguments}
┌──────▼───────────────────────────────────────────────┐
│ Cloud /mcp                                            │
│  · grant → user → device → scope → allowed_tools      │
│  · delivery_id = req_<12hex>（每次派发新生成，不可复用）│
│  · 只透传，不做业务判定                                │
└──────┬───────────────────────────────────────────────┘
       │ WSS req{id: delivery_id, tool, arguments, deadline}
┌──────▼───────────────────────────────────────────────┐
│ Desktop request-handler（准入链 1–7）                  │
│  链路 / grant / 撤销 / 用户绑定 / scope / 工具 / Zod    │
└──────┬───────────────────────────────────────────────┘
       │ 写工具：进入写入编排（本次新增）
┌──────▼───────────────────────────────────────────────┐
│ 写入编排（新）                                         │
│  ① 取稳定键：params.idempotency_key（有）              │
│  ② 查 operation 表（proposal / digest / 状态）         │
│  ③ 需确认 → 生成 proposal → 推送确认卡 → 挂起          │
│  ④ 用户确认 → 单事务：业务写 + operation + 幂等行      │
│  ⑤ 回包（成功/回放/冲突）                              │
└──────┬───────────────────────────────────────────────┘
       │ 同一 better-sqlite3 连接
┌──────▼───────┐
│ SQLite (WAL) │  records / tags / canvas / mcp_idempotency / mcp_write_operations
└──────────────┘
```

## 2. ID 关系

```
MCP request.id ──(仅本次调用, 不稳定)──┐
                                      │ 不可作幂等
Cloud delivery_id ─(每次派发新值)──────┘

客户端 idempotency_key ──(重试必须复用)──┐
                                        ├──> mcp_idempotency(client_id, idempotency_key)
Desktop proposal_id ──(一次提案一个)────┘        └─ request_digest / tool / entity_id

proposal_id ──> mcp_write_operations(row)      // 持久：状态 + digest + entity
                └─ 与业务写同事务提交
```

| ID | 生成者 | 稳定性 | 用途 |
|---|---|---|---|
| MCP `request.id` | 客户端 | 否 | 匹配响应 |
| `delivery_id` | Cloud `makeDeliveryId()` | **否**（`forwarder.ts:251,1077`） | 链路去重、内存缓存键 |
| `idempotency_key` | 客户端（首选）/ Desktop 兜底生成 | **是** | 持久幂等表主键成分 |
| `proposal_id` | Desktop | **是**（持久化） | 确认卡、执行状态机 |

## 3. 三层机制与能力边界

| 层 | 机制 | 能保证 | 不能保证 |
|---|---|---|---|
| L1 | `client_id + idempotency_key`（`mcp_idempotency`） | 同 key 同摘要 → 回放；同 key 异工具/异摘要 → `IDEMPOTENCY_KEY_REUSE` | 客户端不传 key 时完全失效 |
| L2 | `proposal_id` + `mcp_write_operations` | 同一提案只执行一次（含并发、重启、响应丢失） | 客户端拿不到 proposal_id 时的跨派发识别 |
| L3 | `grant + tool + params_digest` 120s 窗口 | 抑制"刚成功又被重复派发"的短窗口重复 | **不是幂等**；超窗即视为新操作 |

### Remote L1 现状（已核实：NOT IMPLEMENTED）

| 环节 | 事实 | 位置 |
|---|---|---|
| Schema | `create_record` 强制 `idempotency_key`（1–200 字符） | `tool-schemas.ts:17,81` |
| Cloud | 原样透传 | `forwarder.ts` |
| Desktop Remote | **不写幂等表**，`executeTool` 不传 replay | `request-handler.ts:343-348` |
| 审计 | 显式 `idempotencyKey: null` | `request-handler.ts:468-469` |

即：表存在、Local 在写、Remote 从不写。P1 **只做 L2**，L1 留待自研客户端。

### 客户端能力（诚实结论）

| 客户端 | 能否带稳定 key | 结论 |
|---|---|---|
| Claude Web | 工具参数由模型生成，**无 idempotency 字段**；重试是否复用同一参数不可控 | **L1 不可依赖** |
| Grok Web | 同上 | **L1 不可依赖** |
| ChatGPT Connector | 同上 | **L1 不可依赖** |
| 本机 MCP 客户端 / 自研脚本 | 可显式传 `idempotency_key` | **L1 可用** |

因此产品口径必须是：**桌面确认 = 强保证；无 key 客户端 = 提示 + 短窗口抑制，不承诺 exactly-once。**

### L3 是否保留

**保留，但降级为"提示"**：它不静默丢弃请求，只在确认卡上显示「2 分钟内已有一条相同内容的记录，确认要再存一条吗」。
不得把"同 URL"当成同一次操作——用户完全可能对同一篇文章存两条不同笔记。

## 4. 状态机

```
                    ┌────────────────┐
   create ────────> │ pending_approval│
                    └───┬────────┬───┘
             确认       │        │ 拒绝 / 超时
                        ▼        ▼
                   ┌────────┐  ┌──────────┐
                   │approved│  │ rejected │
                   └───┬────┘  │ expired  │
       单事务开始       │        └──────────┘
                       ▼
                  ┌──────────┐
                  │ executing│
                  └──┬────┬──┘
             提交成功 │    │ 事务失败
                     ▼    ▼
              ┌─────────┐ ┌────────┐
              │succeeded│ │ failed │
              └─────────┘ └────────┘
```

| 状态 | 谁触发 | 持久化 | 可重试 | 重启后 | Grant 撤销 | 重复确认 |
|---|---|---|---|---|---|---|
| `pending_approval` | Desktop（收到请求即建） | 是 | 是（同 proposal 重投递只回当前状态） | 恢复为 pending，超时转 expired | 直接置 expired | 不适用 |
| `approved` | **仅 Desktop UI 内存中的用户动作** | 是（仅落"已批准"事实，不含任何客户端可伪造字段） | 否 | 不恢复（无确认即未批准），置 expired | 作废 | 忽略 |
| `executing` | Desktop 事务开始 | 是 | 否 | 恢复时视为**结果未知**（见下） | 事务内复检，拒绝则 failed | 拒绝 |
| `succeeded` | 事务提交 | 是 | 重试命中等价于回放 | 直接回放 | 不影响已完成 | 回放，不重复执行 |
| `failed` | 事务回滚 | 是 | 可（新 proposal） | 保留供审计 | — | 允许重新发起 |
| `rejected` | 用户 | 是 | 否 | 保留 | — | 忽略 |
| `expired` | 时间 / 撤销 | 是 | 需重新发起 | 保留 | — | 忽略 |

### `executing` 是否会在崩溃后残留（已实测修正）

**不会。** `executing` 只在事务内写入，事务未提交时该状态既不可见、也会随回滚消失——`/tmp` 临时库的嵌套事务实验已证明（外层回滚带走内层全部写入）。

因此：

- **否决"启动扫描把 executing 无条件改为 failed"**——那是方案 B 的补救，会把"从未提交"误判为"可能已写入"；
- 启动扫描只处理 `pending_approval` / `approved`（按 TTL 置 `expired`，安全）；
- 若真观察到持久 `executing`，说明实现偏离了"事务内写状态"，应记 `OUTCOME_UNKNOWN` 并告警，**不得自动重试**。

## 5. SQLite 事务边界

### 实测证据（/tmp 临时库，用仓库自身驱动）

```
T1 嵌套事务抛错 → 外层继续提交，内层写入不存在   → SAVEPOINT 生效
T2 外层回滚 → 内层写入一起消失                   → 同一事务
T3 db.transaction(..., { behavior:'immediate' }) 可用
T4 条件更新抢占：changes=1 然后 changes=0        → 并发控制可落在 SQL 层
```

### 现有能力（已核实）

| 事实 | 证据 |
|---|---|
| 单连接 `better-sqlite3`，同步 API | `database/client.ts:2,26` |
| WAL + `busy_timeout=5000` + 外键开 | `client.ts:27-31` |
| drizzle 事务：`db.transaction(cb)`，嵌套自动降为 SAVEPOINT（better-sqlite3 语义） | `repositories/canvas.ts` 多处 `db.transaction` |
| Service 持有同一个 `db` 实例 | `record-service.ts:142` |

**结论：可以共享同一事务连接。**不需要换驱动。

### 目标事务

```
db.transaction((tx) => {
  1. SELECT operation FOR UPDATE 语义（SQLite 用立即事务/IMMEDIATE）
     - 状态必须为 approved，否则抛 CONFLICT
  2. executeTool(..., { tx })  → 业务写（records/tags/canvas）
  3. UPDATE operation SET status='succeeded', entity_id=?, result_digest=?
  4. INSERT OR IGNORE mcp_idempotency(client_id, key, digest, tool, entity_id)
})
```

### 必须解决的三件事

| # | 问题 | 方案 |
|---|---|---|
| 1 | `createForMcp` 等 Service **自行调用** `db.transaction`（仓储层） | 外层传 `tx`；仓储层的 `db.transaction` 在已有事务内降为 SAVEPOINT（需单测确认 drizzle 版本行为） |
| 2 | `recordIdempotency` 在 handler **之后**调用（`request-router.ts:119-131`） | 移入事务内；或由 Service 接受 `onCommitted` 回调 |
| 3 | SQLite 写锁 | 用 `BEGIN IMMEDIATE`（better-sqlite3 `db.transaction(...).immediate()`），避免"读后升级写"死锁 |

### 并发同一 proposal

`mcp_write_operations(id)` 主键 + `where status='approved'` 的条件更新：

```sql
UPDATE mcp_write_operations SET status='executing'
 WHERE id=? AND status='approved';
-- 影响行数 = 0 → 已被其它执行者抢走 → 返回 ALREADY_EXECUTING
```

单条 SQL 的条件更新在 SQLite 内是原子的，**能阻止并发双执行**。

## 6. 三个首批工具

| 项 | create_record | update_record | create_tag |
|---|---|---|---|
| Schema | `carrier: 'link'\|'text'`；`title≤500`；`note≤20000`；`url≤2000`（link 必填，http(s)）；`tag_ids≤20`；**`idempotency_key` 必填** | `record_id`；`expected_updated_at`（epoch ms）；`patch{title?,note?,url?,tag_ids?}` 至少一项；**无 idempotency_key** | `name` 1–40 字符；无 key |
| Scope | `records:create` | `records:update` | `tags:create` |
| Service | `records.createForMcp` | `records.updateForMcp` | `records.createTagForMcp` |
| 幂等 | L1 键 + L2 proposal | **靠 `expected_updated_at` 乐观锁 + L2 proposal** | **天然幂等**：同名标签返回已存在 |
| 确认卡 | 标题 / URL / 摘要 / 备注 / 标签 | **字段级 diff**（旧值 → 新值） | 标签名 + "已存在则复用" |
| 并发 | 唯一键冲突 → 回放 | `STALE_RECORD` | 同名返回既有 |
| 事务 | 业务 + operation + 幂等行同事务 | 同左 | 同左 |
| 结果恢复 | proposal → entity_id 回放 | **见下** | 同名回放 |

### update_record 的顺序陷阱（必须写进实现）

现状：`expected_updated_at` 不匹配 → 返回 `STALE_RECORD`。
问题：第一次已成功、响应丢失，重试必然 `STALE_RECORD`，**看起来像失败，实际已写入**。

修正顺序（P2 实现要求）：

```
1. 查 operation（proposal 或 digest 匹配）
   ├─ 命中 succeeded → 直接回放
   └─ 未命中 → 继续
2. 读当前 record
   ├─ updated_at == expected → 执行更新
   └─ updated_at != expected
        ├─ 当前字段值已等于 patch 目标（逐字段比对）→ 判定为「已应用」，返回 success(replayed)
        └─ 否则 → STALE_RECORD（真正的并发冲突）
```

**不得**把 `STALE_RECORD` 一律当成失败，也不得一律当成成功——必须做"目标状态比对"。

四态定义（`already_applied` ≠ `replayed`）：

| 态 | 含义 | 依据 |
|---|---|---|
| `succeeded` | 本次事务写入完成 | 事务提交 |
| `replayed` | 同 proposal 已有 succeeded 记录 | 持久执行记录 |
| `already_applied` | 数据已满足目标，但**无法证明**是本请求写的 | 字段比对 |
| `stale` | 目标未满足且版本冲突 | `expected_updated_at` |

## 7. 故障恢复矩阵

| 中断点 | 事务状态 | operation 状态 | 恢复行为 |
|---|---|---|---|
| 提案创建后、确认前崩溃 | 未开始 | pending | 重启置 expired，零写入 |
| 确认后、事务 BEGIN 前崩溃 | 未开始 | approved | 重启置 expired，零写入 |
| 事务中崩溃 | 回滚 | executing | 重启置 failed，零写入 |
| 提交后、回包前崩溃 | 已提交 | succeeded | 重试回放 entity_id |
| Cloud 断线、Desktop 已提交 | 已提交 | succeeded | 重试回放 |
| Grant 撤销后有 pending | — | pending/approved | 置 expired；执行前事务内复检 |

## 8. 14 项测试

| # | 场景 | 方法 | 状态 |
|---|---|---|---|
| 1 | 同一 proposal 重复确认 | 连点确认按钮 | 设计（未实现） |
| 2 | 同一 proposal 并发确认 | 两个 IPC 同时 confirm | 设计 |
| 3 | 业务写入前崩溃 | 在事务入口 kill | 设计 |
| 4 | 写入过程中崩溃 | 事务内注入异常 | 设计 |
| 5 | 提交前崩溃 | hook 提交前 kill | 设计 |
| 6 | 提交后、回包前崩溃 | 提交后 kill，重启重试 | 设计 |
| 7 | 重启后重试 | 重启 + 同 key 重发 | 设计 |
| 8 | Grant 撤销后确认旧提案 | UI 保留提案，撤销后点确认 | 设计 |
| 9 | 同 key 异参数 | 两次调用不同 title | **PASS（Local 已实现 `IDEMPOTENCY_KEY_REUSE`）** |
| 10 | 相同 URL、不同 proposal | 两次独立确认 | **PASS（现状：允许新增）** |
| 11 | update_record 乐观锁冲突 | 过期 `expected_updated_at` | **PASS（现状：`STALE_RECORD`）**，但"已应用误判"未修 |
| 12 | create_tag 重复创建 | 同名两次 | **PASS（返回既有）** |
| 13 | 两客户端同内容 | Claude + Grok 各提一次 | 设计（预期两条独立记录，符合产品预期） |
| 14 | Cloud 重复派发不同 delivery_id | 模拟两次 dispatch | 设计（L3 窗口内抑制） |

**没有一项是"已通过"的新增测试**——除 9/11/12 是现有实现的既有行为。

## 9. 是否需要 Migration

**需要 1 张新表** `mcp_write_operations`（纯新增，不改既有表）。**已实施：migration 21**。

### 9.1 proposal_id 的身份歧义：采用方案 A

早期稿里同时出现 `id` 与 `proposal_id`，实施前必须定死。**最终选择方案 A：
`proposal_id` 直接做主键**，不另设内部 id。

| 方案 | 结论 | 理由 |
|---|---|---|
| A：`proposal_id` 即主键 | **采用** | 它是这张表唯一的业务身份；一列主键就同时解决「唯一」与「检索」 |
| B：内部 id + `proposal_id UNIQUE` | 弃用 | 多一层 join，且唯一性仍要另加约束——同一件事两列约束不如一列 |

作用域：`proposal_id` 由 Desktop 生成（UUID），**全局唯一**，不按 grant 分段。
所有状态查询、抢占、回放都只用它定位，不再拼第二个键。

### 9.2 实际表结构（migration 21）

| 列 | 类型 | 说明 |
|---|---|---|
| `proposal_id` | text **PK** | 提案身份；唯一性由主键保证，不靠应用层判重 |
| `grant_id` | text NOT NULL | 归属校验；Grant 撤销后据此作废 |
| `client_id` | text NOT NULL | 来源客户端（审计/排障） |
| `tool_name` | text NOT NULL | 防跨工具复用 |
| `params_digest` | text NOT NULL | 参数指纹（**不存正文**） |
| `status` | text NOT NULL | 8 态，**CHECK 约束**限定取值 |
| `entity_type` / `entity_id` | text NULL | 结果定位；非成功态允许为空 |
| `result_digest` | text NULL | 回放一致性校验 |
| `created_at` / `updated_at` | integer NOT NULL | 毫秒 |
| `expires_at` | integer NULL | 提案 TTL；进终态时置 NULL |

索引：

- `mcp_write_ops_window_idx (grant_id, tool_name, params_digest, created_at)`：
  **仅用于 L3 相似内容提示**，不是幂等唯一约束；
- `mcp_write_ops_status_idx (status, updated_at)`：启动扫描。

状态枚举（`CHECK` 在 SQL 层拦截非法值，不靠代码自觉）：
`pending_approval` / `approved` / `executing` / `succeeded` / `failed` /
`rejected` / `expired` / `outcome_unknown`。

> 注：`outcome_unknown` 不是正常流转状态，只在「检测到持久化 `executing`」
> 这种实现偏离时由扫描标记，用于告警而非重试。

## 10. P1 实施顺序

1. 建表 Migration（仅 schema，不接业务）——**已完成（21）**；
2. 写入编排：operation 状态机 + 条件更新——**已完成**（`write-operation-runner`）；
3. 启动扫描：只处理 `pending_approval` / `approved` 的过期；持久 `executing`
   记 `outcome_unknown` 并告警，**不改 failed、不自动重试**——**已完成**；
4. 故障注入测试——**已完成 23 项**（见 §13）；
5. 才允许 P2 接确认卡与三个工具。

> **与原计划的一处偏离**：原第 2 步是「把 `recordIdempotency` 移进事务（先改
> Local 路径）」。本轮**没有**改 Local 路径——那是 17 个写工具的共同行为，
> 属于行为变更而非基础设施；在只有 mock 级回归的前提下动它，风险大于收益。
> Local 现有语义以回归测试锁定（§13），搬迁留到 P1.1 单独一轮。

## 11. P1 验收标准

| 项 | 判据 | 本轮状态 |
|---|---|---|
| 原子性 | 业务写与 operation 同事务；提交前注入异常后业务表行数不变 | **PASS** |
| 单次执行 | 同一 proposal 并发确认只产生 1 行业务数据 | **PASS**（条件更新 + 跨连接验证） |
| 崩溃恢复 | 提交后崩溃，重启重试返回首次结果 | **PARTIAL**（事务回滚与回放已验；真机 kill 未做） |
| 幂等冲突 | 同 key 异参数 → `IDEMPOTENCY_KEY_REUSE`，零写入 | **PASS（Local 既有）** |
| 只读回归 | 原 8 工具行为与 R2K13 一致 | **PASS**（全量 2354 项通过） |


## 12. 仍未解决

| 项 | 状态 |
|---|---|
| 三个外部客户端的重试行为 | **NOT RUN**（无抓包） |
| drizzle 嵌套事务降级为 SAVEPOINT | **PASS（已实测，见 §13）** |
| L3 窗口长度 120s 是否合理 | 待真实重试延迟分布验证 |
| update_record 的"目标状态比对" | 设计完成，**未实现**（P2 范围） |
| 提案内容展示所需的正文字段 | 需存于进程内存，崩溃后无法恢复展示（可接受：需重新发起） |
| 真机进程 kill 崩溃注入 | NOT RUN（本轮只做事务内注入） |
| Local 幂等写入位置搬迁 | 未做（见 §10 偏离说明） |

## 13. P1 基础设施实施结果（本轮，2026-12-09）

### 13.1 落地文件

| 文件 | 角色 |
|---|---|
| `src/main/database/migrations.ts` | migration **21** `mcp-write-operations`（纯新增 + CHECK + 两索引） |
| `src/main/database/schema.ts` | `mcpWriteOperations` Drizzle 定义 |
| `src/main/database/repositories/mcp-write-operations.ts` | 提案仓储：创建/查/8 态条件流转/过期与中断查询 |
| `src/main/application/mcp-tools/write-operation-runner.ts` | `BEGIN IMMEDIATE` 事务编排 + 启动扫描 |
| `tests/integration/mcp-write-operations.test.ts` | 23 项真实 SQLite 测试 |

**未接入任何 Remote 写工具**：`REMOTE_TOOLS` 仍为 8 个只读工具，`REMOTE_SCOPES`
未变，Cloud `allowed_tools` 未动，consent 文案未动。

### 13.2 事务时序（实际实现）

```text
db.transaction(cb, { behavior: 'immediate' })
  ├─ getProposal(proposal_id)            // 读
  ├─ 校验 grant_id / tool_name / params_digest
  ├─ status === 'succeeded'  → 直接 replayed（不执行）
  ├─ status === 'executing'  → not_claimable(already_executing)
  ├─ status !== 'approved'   → not_claimable(terminated)
  ├─ UPDATE ... SET status='executing' WHERE id=? AND status='approved'
  │     changes !== 1 → 重读状态后返回 not_claimable
  ├─ execute(scoped)                     // Application Service，同一连接
  ├─ UPDATE ... SET status='succeeded', entity_*, result_digest=? WHERE status='executing'
  └─ COMMIT（异常则整体 ROLLBACK，提案退回 approved，可安全重试）
```

### 13.3 测试证据（真实 SQLite，非 Mock）

| 组 | 项数 | 关键断言 |
|---|---:|---|
| Migration | 3 | 空库→21；`user_version=20` 的库只补跑 21 且可重复执行；非法 `status` 被 CHECK 拒绝 |
| 身份与状态机 | 4 | 重复 `proposal_id` 由**主键**拒绝；合法/非法流转；重复确认只生效一次 |
| 事务编排 | 8 | 抢占失败不执行 Service；摘要不一致拒绝；业务写与成功状态同提交；Service 抛错后业务表 0 行且提案回 `approved`；重复请求 `replayed` 且不重复写；SAVEPOINT 内层回滚外层照常提交；外层回滚带走内层；跨连接只有一个能抢占 |
| 锁语义 | 1 | 持 `BEGIN IMMEDIATE` 期间另一连接报 `database is locked`（SQLITE_BUSY），提交后条件更新 `changes=0` |
| 启动扫描 | 4 | 只过期 pending/approved；`succeeded` 不被时间改动；持久 `executing`→`outcome_unknown`；未到期不动 |
| Local 幂等回归 | 3 | 同 key 同摘要回读一致；异摘要不覆盖先到者；跨工具可区分 |

合计 **23 项全部通过**；Desktop 全量 `2354 passed / 6 skipped / 0 failed`。


---

## 14. P2-A 实施结果（Desktop 写入闭环，2026-12-09）

### 14.1 落地

| 文件 | 角色 |
|---|---|
| `shared/contracts/remote-write.ts` | 提案视图 / 决策联合 / 推送通道 / 写工具白名单（3） |
| `main/application/remote-write/remote-write-service.ts` | propose / list / confirm / reject / recoverOnStartup |
| `main/database/repositories/mcp-write-operations.ts` | 新增 `failProposal`、`listPendingProposals` |
| `main/index.ts` + `main/ipc/register.ts` + `preload/index.ts` | 装配、3 个 IPC、推送 |
| `renderer/features/remote-write/RemoteWriteApproval.tsx` | 确认卡 |
| `tests/integration/remote-write-service.test.ts` | 35 项 |

### 14.2 与设计的对齐

- **执行仍走 P1 runner**：`BEGIN IMMEDIATE` + 条件更新 + 同事务落结果，
  没有第二套先查后写的幂等逻辑（任务书 §8 的硬要求）。
- **确认状态与幂等状态分离**：确认动作只在内存（`payloads` + IPC），
  执行状态在 `mcp_write_operations`；界面移掉卡片 ≠ 数据库 rejected。
- **正文只存内存**：库里只有摘要。进程重启后待确认提案一律 `expired`
  （`recoverOnStartup`），因为无法展示也无法执行——不给「点了也失败」的按钮。
- **L1 仍是 NOT IMPLEMENTED**：`create_record` 的 `idempotency_key` 只参与
  参数校验与 `params_digest`，没有写入 `mcp_idempotency`。
- **120 秒窗口只提示**：`findRecentSuccessfulDuplicates` 的命中结果只变成
  确认卡上的一句警告；`params_digest` 含 `idempotency_key`，所以它实际覆盖的
  是「同一客户端用同一 key 重发但换了 proposalId」这种情形。

### 14.3 状态机的实际边界（补充 §4）

| 流转 | 触发者 | 前置状态 | 是否持久 |
|---|---|---|---|
| pending → approved | 用户点「允许写入」 | pending_approval | 是 |
| pending → rejected | 用户点「拒绝」 | pending_approval | 是 |
| pending/approved → expired | TTL / Grant 撤销 / 进程重启 | pending_approval、approved | 是 |
| approved → executing | runner 抢占 | approved | 是（同事务内） |
| executing → succeeded | runner 收尾 | executing | 是（同事务内） |
| approved/executing → failed | 业务校验失败、Grant 二次校验失败 | approved、executing | 是 |
| executing → outcome_unknown | 启动扫描发现残留 | executing | 是（告警，不重试） |

### 14.4 已知偏离

1. 「为什么不可执行」没有 `reason` 列（枚举已冻结）：用户拒绝是 `rejected`，
   其余不可执行统一 `expired`，具体原因在返回码与日志里。
2. 业务校验失败直接置 `failed`（终态），不留在 `approved` 让用户反复失败。
3. Local 的 `recordIdempotency` 仍未移入事务（P1.1）。

详见 `REMOTE_MCP_WRITE_P2A_ACCEPTANCE_REPORT.md`。
