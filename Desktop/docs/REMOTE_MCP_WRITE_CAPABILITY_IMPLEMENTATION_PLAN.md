# BrewPhase Remote MCP 写入能力 — 分阶段实施计划

> 供后续执行（Codex / 手工）使用。每阶段独立可回滚，P1 与 P2 **必须同批发布**。
> 本文件不含任何代码改动，仅为执行清单。

---

## 阶段总览（R2K14 幂等复核后重排）

| 阶段 | 目标 | 是否可独立上线 | 预计涉及面 |
|---|---|---|---|
| **P0** | **跨重试幂等方案与安全边界冻结（纯文档，不改码）** | — | 本设计稿 + 审计稿 |
| **P1** | **持久幂等 + 事务原子性 + 故障恢复**（先于任何写工具）——**基础设施已落地（migration 21）** | 否 | operation 表、仓储、事务编排、启动扫描 |
| P2 | 权限常量放开 + 确认机制 + Records 三工具 | 否（依赖 P1） | 4 个常量文件、确认卡、handlers |
| P3 | Canvas 五个写工具 + 配额 | 是 | 工具注册、CanvasService、配额 |
| P4 | 三客户端兼容验证 | 是 | 无代码，纯验收 |
| P5 | 自动批准策略（默认关闭）/ Work Context / Journey | 待决策 | 设置页 + 策略引擎 |

### 与上一版的关键差异及依据

| 变更 | 依据 |
|---|---|
| 原 P0（权限放开）降级并入 P2 | 放开权限之前必须先有幂等，否则一上线就有"重试写入重复数据"的真实风险 |
| 原 P2（幂等）提升为 P1 并前置 | `request-router.ts:119-131` 显示业务写与幂等落表非原子；Remote 路径根本不写幂等表（`request-handler.ts:347`） |
| 新增「operation 表 + 事务」为 P1 交付物 | 三个根因：delivery_id 每次新生成、缓存不持久、写入与幂等非原子 |
| P2 明确"确认状态与幂等状态分离" | 确认只在进程内；幂等元数据必须持久化（见设计稿 §7） |

---

## P0 — 权限边界与常量放开

**目标**：让 Remote 面在"技术上可以"承载写 scope，但业务工具仍不注册（先打通权限链）。

**涉及文件**

| 文件 | 改动 |
|---|---|
| `Desktop/src/shared/contracts/remote.ts` | `REMOTE_SCOPES` 增加 `records:create`/`records:update`/`tags:write`/`canvas:write`；`REMOTE_TOOLS` **暂不扩**（P1 再扩）；`REMOTE_TOOL_SCOPES` 待 P1 |
| `Desktop/src/main/remote/remote-policy.ts` | `LOCAL_ALLOWED_REMOTE_SCOPES` 同步扩（建议由环境/设置控制，默认关闭） |
| `cloud/src/link/schemas.ts` | `allowed_tools` 保持不变（P1 再改），但需确认握手字段能容新 scope |
| `cloud/src/mcp-oauth/consent-page.ts` | 增加写入 scope 的文案与"单独勾选"分区 |

**数据库变化**：无。

**MCP / API 变化**：`scopes_supported` 元数据扩为 8 个。

**安全风险**：若 P0 单独上线且 `REMOTE_TOOLS` 未扩，写 scope 也无法调用任何写工具——**这是刻意的**，可作为一次"空放行"验证。

**测试**

- 单测：`effectiveScopes` 对新 scope 的交集行为；`scopeForTool` 对未知工具返回 null；
- 契约测试：`REMOTE_SCOPES` 与 Cloud `scopes_supported` 一致；
- 回归：原 8 工具与 4 scope 的 R2K13 行为不变。

**通过标准**：授权页可勾选写 scope；Grant 里能看到；但 `tools/list` 仍为 8。

**回滚**：还原四个常量即可（无数据变更）。

---

## P1 — Records 三个写工具 + 用户确认

**目标**：`create_record` / `update_record` / `create_tag` 上线，全部经 Desktop 确认。

**涉及文件**

| 文件 | 改动 |
|---|---|
| `Desktop/src/shared/contracts/remote.ts` | `REMOTE_TOOLS` 加 3 个；`REMOTE_TOOL_SCOPES` 映射 |
| `cloud/src/link/schemas.ts` | `allowed_tools` 加 3 个（逐字节与 Desktop 一致） |
| `Desktop/src/main/remote/request-handler.ts` | 写工具走"提案 → 确认 → 执行"分支 |
| 新增 `Desktop/src/main/remote/pending-approval.ts` | 内存提案表（TTL、单次消费） |
| 渲染层新增确认卡片组件 | 展示标题/URL/摘要/备注/标签 + 来源客户端 |
| `handlers.ts` | 复用现有 `create_record`/`update_record`/`create_tag`，**不改业务** |

**数据库变化**：无新增表（提案在内存）。

**MCP 变化**：`tools/list` 从 8 → 11；`tools/call` 新增 3 个。

**安全风险**：确认卡若可被客户端绕过（例如客户端直接发 `confirm: true`），等于没有确认——**确认状态必须存在 Desktop 内存，绝不接受来自请求体的确认标记**。

**测试**

| 类型 | 用例 |
|---|---|
| 单元 | 提案 TTL 到期返回 `CONFIRM_TIMEOUT`；拒绝返回 `USER_REJECTED`；确认后只执行一次 |
| 集成 | 创建后 `records` 行数 +1 且返回真实 id；URL 非法被拒；`update_record` 过期 `expected_updated_at` 返回 `CONFLICT` |
| 负例 | 只有 `records:read` 调 `create_record` → `SCOPE_DENIED` 且不落库 |
| 真实环境 | Claude 说"保存这篇文章"→ Desktop 弹卡 → 确认 → 库中出现该记录 |

**通过标准**：三条真实链路（Claude / Grok / 本机 inspector）各完成一次创建 + 一次拒绝。

**回滚**：常量回退 + 移除确认卡入口；已写入的数据保留（不自动删除）。

---

## P2 — 幂等与超时硬化（与 P1 同批）

**目标**：任何写请求在网络重试后不会产生第二条数据。

**涉及文件**

| 文件 | 改动 |
|---|---|
| `Desktop/src/main/remote/request-handler.ts` | 缓存键从 `grant_ctx+delivery_id` 扩为 `grant_ctx+idempotency_key`（delivery_id 保留为链路去重） |
| `Desktop/src/main/application/mcp-tools/tool-executor.ts` | 接受 `replay` 钩子（当前 Remote 路径显式不传） |
| `Desktop/src/main/database/repositories/mcp-idempotency.ts` | 复用，不改接口 |
| 工具 schema | 三个写工具入参增加必填 `idempotency_key` |

**数据库变化**：无（`mcp_idempotency` 已存在）。

**语义约定**

| 场景 | 行为 |
|---|---|
| 同 key 同摘要 | 直接回放首次结果（`cached: true`） |
| 同 key 异摘要 | `IDEMPOTENCY_KEY_REUSE`，不执行 |
| 超时后重试同 key | 回放或复用首次执行结果，不重复写 |
| 缺 key | `INVALID_ARGUMENTS`（写工具强制） |

**测试**

- 并发两请求同 key → 只有一次落库；
- 断开重连后同 key 重发 → 回放，行数不变；
- 同 key 改标题 → `IDEMPOTENCY_KEY_REUSE`。

**通过标准**：模拟"写入成功但响应丢失"后重试，`records` 行数仍为 +1。

**回滚**：写工具改回非幂等并临时下线（不建议单独回滚 P2 保留 P1）。

---

## P3 — Canvas 五个写工具

**目标**：`create_canvas`、`add_record_to_canvas`、`create_canvas_note`、`update_canvas_note`、`annotate_canvas_node`，统一 `canvas:write`。

**涉及文件**：`remote.ts`、`link/schemas.ts`、确认卡（画布预览）、CanvasService（配额）。

**数据库变化**：无（复用既有表）。

**安全风险**

- 节点爆炸：单次请求 ≤ 50 节点，单画布 ≤ 500；
- 重复画布：工具描述要求先 `list_canvases`，确认卡显示"将写入《画布名》"；
- Knowledge Network 关系：`add_record_to_canvas` 会建关系，需确认卡明示。

**测试**：超出配额拒绝；节点归属校验；画布不存在返回 `NOT_FOUND`。

**通过标准**：一次真实"整理画布"场景完成，节点数与确认卡一致。

---

## P4 — 三客户端兼容验证

**无代码改动**。按 Claude（已有验收报告）、Grok（已有连接器）、ChatGPT（尚未接入）各跑：

1. `tools/list` 是否含 11 个；
2. 写工具的参数名是否被客户端改写（`record_id` / `idempotency_key`）；
3. 客户端是否能正确展示"等待用户确认"的中间态（可能显示为长时间运行）；
4. 用户拒绝后客户端是否正确报错而非重试。

**风险点**：多数客户端对"挂起 120s"没有专门 UI，可能超时。需评估缩短 TTL 或改为"先生成提案返回 id，再由客户端二次查询"。

---

## P5 — 自动批准与 Work Context / Journey

**待产品决策**，不建议在 P1–P4 稳定前启动。要点：

- 自动批准只对 `tags:write` 开放；
- Work Context / Agent Journey 的写入依赖本地会话状态，远程暴露会引入"谁的会话"问题，需单独设计。

---

## 全局验收清单

| 项 | 判据 |
|---|---|
| 只读回归 | 原 8 工具在 4 只读 scope 下的行为与 R2K13 完全一致 |
| 权限最小化 | 任一写 scope 缺失时，对应工具在 `tools/list` 中不出现、调用返回 `SCOPE_DENIED` |
| 确认不可绕过 | 请求体中的任何"确认"字段都被忽略 |
| 幂等 | 重试不产生重复数据 |
| 审计 | 每次写记录 `tool`、`entityType`、`entityId`、`grantId`，**不记正文** |
| 撤销即时性 | 撤销写 scope 后下一次调用立即被拒 |
| 数据边界 | 不新增旁路写库路径，全部经 Application Service |

---

## 执行顺序建议

```
P0（空放行 + 契约测试）
  → P1 + P2 同批（Records 写 + 幂等 + 确认）
    → 真实环境三场景验收
      → P3（Canvas）
        → P4（三客户端）
          → P5（策略）
```

每个阶段结束都必须跑一遍只读回归（R2K13 的六表哈希对比），确认写能力没有破坏只读语义。


---

## 幂等验收标准（P1 门槛，来自幂等设计稿 §12）

| 场景 | 通过标准 |
|---|---|
| 写成功但响应丢失后重试 | `records` 行数只 +1，第二次返回首次结果 |
| 重试带来新 `delivery_id` | 仍能按 operation/digest 识别（120s 窗口内） |
| 确认后执行中崩溃 | 事务回滚，重试后仍只 +1 |
| 两个相同请求并发 | 串行化，只 +1 |
| 同 key 异参数 | `IDEMPOTENCY_KEY_REUSE`，零写入 |
| 用户主动再存同 URL（超窗口） | 允许新增（不得被去重拦截） |

**未满足以上任一项，P2 不得开始。**


---

## P1 冻结后的执行细则（与幂等设计稿一致）

### 顺序（不可调换）

1. **Migration**：新增 `mcp_write_operations`（纯新增表，不动既有表）；
2. **事务改造**：把 `recordIdempotency` 从 handler 之后移入事务（先改 Local 路径）；
3. **写入编排**：operation 状态机 + 条件更新（`UPDATE ... WHERE status='approved'`）；
4. **启动扫描**：只处理 `pending_approval`/`approved`（TTL 置 expired）；持久 `executing` 视为实现偏离，告警不自动失败；
5. **故障注入**：覆盖设计稿 §8 的第 3–7 项；
6. 上述全部通过后，**才允许** P2 接确认卡与三个工具。

### 事务实现约束（已核实的能力）

| 约束 | 依据 |
|---|---|
| 单 `better-sqlite3` 连接，Service 与仓储共用 | `database/client.ts:26`、`record-service.ts:142` |
| WAL + `busy_timeout=5000` | `client.ts:27-31` |
| 写事务用 `BEGIN IMMEDIATE` | 避免读后升级写锁 |
| 仓储层 `db.transaction` 在已有事务内应为 SAVEPOINT | 需单测确认 drizzle better-sqlite3 行为 |

### P1 不包含

- 不注册任何写工具（`REMOTE_TOOLS` 仍为 8）；
- 不新增 Scope；
- 不改确认 UI；
- 不动 Cloud。

### P1 完成判据

| 项 | 判据 |
|---|---|
| 原子性 | 提交前注入异常 → `records` 行数不变 |
| 单次执行 | 同 proposal 并发确认 → 仅 1 行业务数据 |
| 崩溃恢复 | 提交后崩溃 + 重启重试 → 返回首次结果 |
| 回归 | 原 8 只读工具行为不变（R2K13 六表哈希基线） |


---

## P1 前置校验结论（见 `REMOTE_MCP_WRITE_P1_PREIMPLEMENTATION_CHECKLIST.md`）

| 结论 | 值 |
|---|---|
| 事务原子性 | **具备**（单连接 + WAL；嵌套已实测降级为 SAVEPOINT，外层回滚带走内层） |
| 并发抢占 | **可落在 SQL 层**（条件更新 changes=1/0 已实测） |
| `executing` 崩溃残留 | **不会**（事务内写）→ 启动扫描不得无条件置 failed |
| Remote L1 | **NOT IMPLEMENTED**（Remote 从不写幂等表）→ P1 只做 L2 |
| Migration | 1 张新表 `mcp_write_operations`，纯新增 |
| 故障注入测试 | 未实现 → P1 的验收项 |

**P1 READY FOR IMPLEMENTATION**（范围：Migration + 事务改造 + operation 表；不含写工具上线）。

---

## P1 基础设施实施结果（已完成）

| 交付物 | 落地 |
|---|---|
| Migration | **21 `mcp-write-operations`**（`proposal_id` 主键 + CHECK 8 态 + 两索引，纯新增） |
| 仓储 | `database/repositories/mcp-write-operations.ts`（create/get/approve/reject/expire/claim/succeed/fail/outcomeUnknown + 过期与中断查询） |
| 事务编排 | `application/mcp-tools/write-operation-runner.ts`（`BEGIN IMMEDIATE`，抢占/执行/落结果同一事务） |
| 启动扫描 | `recoverInterruptedWriteOperations`（只过期 pending/approved；持久 executing → outcome_unknown 告警） |
| 测试 | `tests/integration/mcp-write-operations.test.ts` **23 项通过**；全量 **2354 passed / 6 skipped / 0 failed** |

**状态：`P1 FOUNDATION IMPLEMENTED`**。仍然：`REMOTE_TOOLS` 8 个只读、`REMOTE_SCOPES` 未变、
Cloud `allowed_tools` 未动、consent 文案未动、无 Migration 之外的 Cloud 改动。

### 与计划的偏离（需在 P2 前确认）

原 P1 第 2 步「把 `recordIdempotency` 移进事务（先改 Local 路径）」**本轮未做**：
它改变 17 个 Local 写工具的事务边界，属于行为变更而非基础设施。Local 现有语义已用
回归测试锁定（同 key 同摘要回读、异摘要不覆盖、跨工具区分），搬迁建议单列 P1.1。


---

## P2-A 实施结果（已完成，权限仍关闭）

| 交付物 | 落地 |
|---|---|
| 提案生命周期 | `RemoteWriteService`（propose / list / confirm / reject / recoverOnStartup） |
| 确认 UI | `renderer/features/remote-write/RemoteWriteApproval.tsx` + 两种语言文案 |
| IPC | `remote-write:list / confirm / reject`（**没有 propose**） |
| 三个工具 | `create_record` / `update_record` / `create_tag`，复用 `TOOL_HANDLERS` |
| 事务 | 全部经 P1 `runClaimedWriteOperation`（BEGIN IMMEDIATE + 条件抢占） |
| 测试 | `remote-write-service.test.ts` **35 项通过**；全量 **2389 passed / 6 skipped** |

**`REMOTE WRITE PERMISSION: CLOSED`**：`REMOTE_TOOLS` 仍 8 个只读、
`REMOTE_SCOPES` 仍 4 个只读、Cloud `allowed_tools` 未动、consent 文案未动。

### P2-B 才做的事（未开始）

1. Cloud `allowed_tools` 增三个写工具 + consent 页写入分区文案；
2. Desktop `REMOTE_TOOLS` / `REMOTE_SCOPES` / `LOCAL_ALLOWED_REMOTE_SCOPES` 增写权限；
3. 远程请求 → `RemoteWriteService.propose()` 的接线（含 grant 校验来源）；
4. 真实客户端（Claude / Grok / ChatGPT）端到端验收。
