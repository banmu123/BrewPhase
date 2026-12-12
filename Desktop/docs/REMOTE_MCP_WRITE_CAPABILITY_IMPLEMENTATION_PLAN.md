# BrewPhase Remote MCP 写入能力 — 分阶段实施计划

> 供后续执行（Codex / 手工）使用。每阶段独立可回滚，P1 与 P2 **必须同批发布**。
> 本文件不含任何代码改动，仅为执行清单。

---

## 阶段总览

| 阶段 | 目标 | 是否可独立上线 | 预计涉及面 |
|---|---|---|---|
| P0 | 权限边界与常量放开（只放行，不加业务） | 否（放行即有写，必须与 P1/P2 同批） | 4 个常量文件 + 测试 |
| P1 | Records 三个写工具 + 确认卡 | 否（依赖 P0、P2） | 工具注册、handlers、UI 确认组件 |
| P2 | 幂等与超时硬化 | 否 | request-handler、tool-executor、mcp_idempotency |
| P3 | Canvas 五个写工具 + 配额 | 是 | 工具注册、CanvasService、配额 |
| P4 | 三客户端兼容验证 | 是 | 无代码，纯验收 |
| P5 | 自动批准策略 / Work Context / Journey | 待决策 | 设置页 + 策略引擎 |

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
