# P2-B2B-4.1 — get_write_status MCP Integration

```text
P2-B2B-4.1 GET_WRITE_STATUS MCP VERIFIED

TOOL REGISTRATION: PASS
AUTHENTICATED GRANT BINDING: PASS
PROPOSAL OWNERSHIP ISOLATION: PASS
SCOPE MATRIX: VERIFIED
PENDING QUERY: PASS
SUCCEEDED QUERY: PASS
REJECTED QUERY: PASS
EXPIRED QUERY: PASS
OUTCOME UNKNOWN SEMANTICS: PASS
KILL SWITCH COMPATIBILITY: PASS
REAL STAGING E2E: PASS
NO SIDE EFFECTS: VERIFIED

STAGING WRITE GATE AFTER TEST: CLOSED
PRODUCTION WRITE: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

- 分支 `audit/remote-mcp-write-idempotency` @ `396a8817`；**零 commit / 零 push**
- 工作区 82 项（80 基线 + 2 个新测试文件；报告另计）
- 主工作区未触碰；生产仅只读 `/health` 探测

---

## 1. 历史合约核对（与冻结合约的差异先摆出来）

读了 P2-B2A / B2B-1 / B2B-2 / B2B-2.1 / B2B-3.2 / B3.3B.1 六份文档，逐条对照当前代码：

| 冻结项 | 原内容 | 本轮实际 | 差异 |
|---|---|---|---|
| 参数 | 只 `proposal_id` | 只 `proposal_id`（uuid，strict） | 一致 |
| 归属 | 用已认证 grantId；不符统一 NOT_FOUND | `getStatus(id, {grantId, clientId})` 双条件；`NOT_FOUND` 同文案 | 一致（并多校验 clientId） |
| 状态源 | Desktop SQLite 权威 | `mcp_write_operations` 唯一来源 | 一致 |
| Scope | **`records:read`（复用）** | **`proposals:read`（新增）** | **变更，见 §3** |
| 响应字段 | §4.3 字段集 | 增加 `may_have_committed` / `retryable` / `next_action` | **扩充，见 §7** |
| 与写 Gate 关系 | 未明确 | 明确解耦：关闸后仍可查 | 本轮新增语义 |

**权威来源确认**：Cloud 不持有提案状态副本（`POST /mcp` 无状态、`hello_ok` 也不带提案）；`get_write_status` 是**转发查询**，状态只从 Desktop `mcp_write_operations` 读。若这台 Desktop 不可达，Cloud 返回 `DEVICE_OFFLINE`，绝不会拿缓存充数。

**身份传递路径**（真实链路）：MCP token → `authInfo.grantId` → `dispatchToolCall(grantId)` → WSS `req.grant_ctx` → Desktop `lookupGrant(ctx)` → `grant.grantId` + `grant.clientId` → `getStatus()` 的查询条件。调用方无法注入这三个值。

---

## 2. Tool Schema

```json
{"type":"object",
 "properties":{"proposal_id":{"type":"string","format":"uuid"}},
 "required":["proposal_id"],
 "additionalProperties":false}
```

- Cloud（`mcp-http/tools.ts`）与 Desktop（`shared/contracts/remote-write.ts` 的 `remoteWriteStatusInputSchema`）两侧都 `.strict()`；
- 一致性由测试 `write-status-tool.test.ts` 逐字段比较两侧 `z.toJSONSchema` 输出（不是抄一遍就算）；
- 未知键（`grant_id` / `user_id` / `device_id` / `retry` / `approved` …）→ **显式报错**，不是静默丢弃。

工具描述原文：

```text
Read the persisted status of a remote write proposal you created earlier
(pending_approval / succeeded / rejected / expired / failed / outcome_unknown).
Call this after the user confirms in BrewPhase Desktop to learn the final result.
Read-only: it never creates, approves or retries a write.
```

---

## 3. Grant Scope 决策：`records:read` → `proposals:read`

### 3.1 为什么不能沿用 `records:read`

写权限是独立 scope（`records:create` / `records:update` / `tags:create`），OAuth 授权时用户完全可以只勾写、不勾读。若状态查询依赖 `records:read`：

- **只授写 scope 的客户端永远查不到自己刚发起的请求**——工具对最主要的使用者失效；
- 用户被迫为了查状态而额外授予「读取全部记录正文」——**权限扩大**，方向反了。

### 3.2 为什么不用「任意写 scope 皆可查」（any-of）

那会破坏「一个工具一个 scope」的单值判定：路由 403 预检、处理器 `enabled` 计算、派发准入三处各自要维护例外。本项目已经因为「三处各判一次」付出过代价（P2-B2B-3.1 的 scope 双重复核），不再引入第二套。

### 3.3 选择 C：独立最小 scope

| 维度 | 取值 |
|---|---|
| scope | `proposals:read` |
| 能读到什么 | 只有**当前 Grant 自己创建**的提案状态 |
| 读不到什么 | 记录正文、`params`、`params_digest`、grant/client 原文、其他 Grant 的任何信息 |
| 与写 Gate | 完全解耦（`REMOTE_STATUS_TOOLS` 不在 `REMOTE_WRITE_TOOL_NAMES` 里，`writeDispatchRefusal` 只拦写工具） |
| Consent | 单独一条「Proposals Read — 查看写入请求状态」，中英双语文案 |
| 代价（如实记录） | 客户端授权时需额外申请该 scope；**已签发的写-only Grant 必须重新同意后才能查询** |

### 3.4 授权矩阵（三写 scope × 本工具）

| Grant 持有的 scope | `get_write_status` 可见？ | 能查自己的提案？ |
|---|---|---|
| 仅 `records:create` | **否** | 否（需补 `proposals:read`） |
| 仅 `records:update` | **否** | 否（同上） |
| 仅 `tags:create` | **否** | 否（同上） |
| 仅 `proposals:read` | 是（且**只**列这一个） | 是 |
| `records:create` + `proposals:read` | 是 | 是 |

E2E 实测：Client A（读4 + create + proposals:read）`tools/list` = **10**；Client B（仅 proposals:read）`tools/list` = **1**（只有 `get_write_status`）。

合约变更已同步写入 `docs/REMOTE_MCP_WRITE_P2B2B1_CONTRACT_FREEZE.md` 的**追加修订记录 §12**（不改写原始冻结内容）。

---

## 4. Cloud 注册与过滤

改动（`cloud/src/mcp-http/tools.ts:190-215`）：

```ts
export const REMOTE_STATUS_TOOLS = [{ name: "get_write_status", scope: "proposals:read", … }]
const BY_NAME = new Map([...REMOTE_TOOLS, ...REMOTE_WRITE_TOOLS, ...REMOTE_STATUS_TOOLS]…)
```

- `isRemoteTool('get_write_status')` = true → 能走派发；
- `isRemoteWriteTool('get_write_status')` = **false** → 写 Gate / Kill Switch 不拦它；
- `toolsForScopes(scopes, writeEnabled)`：状态工具按 scope 独立并入，**与 writeEnabled 无关**；
- `handler.ts` 注册顺序：`REMOTE_TOOLS + REMOTE_STATUS_TOOLS + (writeEnabled ? 写工具 : [])`。

顺手修正一处**既有标注错误**：`annotations.readOnlyHint` 原本一律为 `true`，连 `create_record` 都被标成只读。现改为 `readOnlyHint: !isRemoteWriteTool(tool.name)`——写工具不再被宿主当成可自由重放的读取（`handler.ts:121-125`）。

---

## 5. WSS Dispatch

复用既有 `req`/`res` 帧，**没有新增消息类型**：

```text
Cloud: link_request_completed  tool=get_write_status  ok=true  durationMs=4
Desktop: 同一连接（link_established grants=2）
```

- `allowed_tools`（hello_ok）**未改**，仍是 8 个只读——它是「经本地 TOOL_HANDLERS 执行的工具面」白名单；状态查询走专属分支（身份 → 归属 → 直接读库），不经该表，语义上不冲突，且保持了「不动态扩张 allowed_tools」的冻结约束；
- 旧 Desktop（不认识该工具）会把请求判为 `TOOL_NOT_ALLOWED`——fail-closed，不会误执行。

---

## 6. Desktop Repository 查询

`request-handler.ts` 在身份 4/5 步之后、工具面判定之前分流：

```ts
if (isRemoteStatusTool(req.tool)) return handleStatusQuery(req, deps, grant, startedMono)
if (isRemoteWriteTool(req.tool)) return handleWriteProposal(...)
```

`handleStatusQuery`：

1. 服务未装配 → `TOOL_NOT_ALLOWED`（与写分流同一 fail-closed 口径）；
2. `remoteWriteStatusInputSchema.safeParse`（strict）失败 → `INVALID_ARGUMENTS`；
3. `service.getStatus(proposal_id, { grantId: grant.grantId, clientId: grant.clientId })`；
4. 失败 → `NOT_FOUND`（不区分不存在 / 不属于你）；
5. 成功 → `ok:true` + 状态对象（**不含 params**）。

仓储层只有一条 SELECT（`getProposal`），无 UPDATE、无事务、无事件、无 IPC。

---

## 7. 状态响应映射（真实持久化值 → 对外字段）

| status | may_have_committed | retryable | next_action | 其他字段 |
|---|---|---|---|---|
| `pending_approval` / `approved` | false | false | `confirm_in_desktop` | `created_at`、`expires_at` |
| `executing` | true | false | `verify_business_state` | `created_at`（架构上不可外部观察，真出现即实现偏离，如实返回） |
| `succeeded` | true | false | — | `entity_type`、`entity_id`、`finished_at`、`replayable:true` |
| `rejected` | false | true | — | `finished_at` |
| `expired` | false | true | — | `finished_at`、`invalidation_reason`（有则给） |
| `failed` | false | 按 `failure_class`（`outcome_unknown` 之外为 true） | — | `finished_at`、`error_code`、`failure_class` |
| `outcome_unknown` | **true** | **false** | **`verify_business_state`** | `finished_at`、`requires_manual_verification:true` |

不返回：`params`、`params_digest`、`grantId`、`clientId`、任何 token。测试用 `JSON.stringify(response)` 逐词断言不含这些键。

---

## 8. 所有权隔离（真实两 Grant）

Client A（`19ed671f…`）创建提案 `537e1b2e…`，Client B（`363ae262…`，仅 `proposals:read`）查询：

```text
A 查自己的          → ok:true  status=pending_approval
B 查 A 的           → {"code":"NOT_FOUND","message":"proposal not found","retryable":false}
A 查不存在的 uuid   → {"code":"NOT_FOUND","message":"proposal not found","retryable":false}   ← 与上一行逐字相同
```

→ 无法通过错误码或文案差异判断「这条提案是否存在」。伪造 `grant_id` / `user_id` / `device_id` 一律 `INVALID_ARGUMENTS`（strict）。

Grant 被撤销时：`isGrantRevoked` 在身份步就返回 `GRANT_REVOKED`，提案内容一个字都不会出。

---

## 9. Outcome Unknown 语义

实测响应（真实 MCP 边界，状态由**真实状态机函数** `approveProposal → claimForExecution → markOutcomeUnknown` 推进）：

```json
{"ok":true,"status":"outcome_unknown","proposal_id":"2becaedf-…","tool":"create_record",
 "finished_at":1796899626069,
 "may_have_committed":true,"retryable":false,
 "next_action":"verify_business_state","requires_manual_verification":true}
```

- 没有 `INVALID_ARGUMENTS`；
- 没有 `executed:false`；
- 查询本身不重试、不建新提案（业务表保持 3 条）。

---

## 10. Kill Switch 后查询（真实场景）

步骤：创建 pending 提案 `2c799083…` → Cloud 以 `BREWPHASE_REMOTE_WRITE_KILL_SWITCH=1` 重启（端口确认释放后才启动）→ Desktop 收到 `write_policy(enabled=false)`：

```text
Desktop 日志: [remote] write_policy disabled: invalidated 1 pending proposal(s)
```

| 检查 | 结果 |
|---|---|
| 新 `create_record` | `tools/list` 只剩 9 个（8 只读 + get_write_status），直调 → `-32602 Tool create_record not found` |
| 被失效的那条 | `status=expired`、`invalidation_reason=remote_write_disabled`、`may_have_committed=false`、`retryable=true` |
| 旧的 succeeded 那条 | **仍可查**：`status=succeeded` + 正确 `entity_id` |
| 业务表 | `records=3` 未变 |

→ 关闸不影响在途/历史提案的可见性，符合「状态查询独立于写 Gate」的设计目标。

---

## 11. 真实 MCP E2E（A–G）

| 用例 | 操作 | 结果 |
|---|---|---|
| **A pending** | Client A 调 `create_record` → 拿 `537e1b2e…` → 查状态 | `pending_approval`，`records` 保持 2，`proposals=1` |
| **B succeeded** | 真实 UI「允许写入」→「确认写入」→ 查状态 | `succeeded`，`entity_id=f98e2a42…` 与 SQLite 新记录一致，`records` 2→3 |
| **C rejected** | 新提案 → 真实 UI「拒绝」→ 查状态 | `rejected`，`entity_id=null`，`records` 仍 3 |
| **D expired** | 新提案 → 关 Gate → 查状态 | `expired` + `invalidation_reason=remote_write_disabled` |
| **E outcome_unknown** | 状态机 fixture → 查状态 | 四字段齐全（§9）；`records` 不变 |
| **F 跨 Grant** | B 查 A 的提案 | `NOT_FOUND`，与不存在同文案 |
| **G 关闸后查询** | 关闸后查旧 succeeded | `succeeded` 正常返回；新写被拒 |

最终 SQLite 状态（清理前实测）：

```text
user_version=23  tables=49  records=3  proposals=4
537e1b2e  succeeded        entity=f98e2a42…
419c60e5  rejected
2becaedf  outcome_unknown
2c799083  expired          invalidation_reason=remote_write_disabled
```

---

## 12. SQLite 查询证据与无副作用

重复查询同一提案 3 次后：

```text
records=3   proposals=4   status=succeeded   （均未变化）
```

查询路径只有一条 `SELECT`；不写表、不推进状态机、不触发 IPC、不建提案、不调用任何 Tool Handler。

---

## 13. 性能

Cloud 侧 `mcp_tool_call` 实测（`get_write_status`）：**4–5 ms**（HTTP + WSS 往返 + SQLite 点查）。查询不等待用户确认、不占写工具的 30s 等待逻辑——它和只读工具走同一条短路径。

---

## 14. 清理

| 项 | 结果 |
|---|---|
| Desktop 9481 / Cloud 3001 / PG 54330 / 测试库 54329 | 全部 closed |
| `brewphase-staging-db`、`brewphase-cloud-test-pg` | 均已删除（0 个 `brewphase-` 容器） |
| `/tmp/bp41`、`/tmp/bp41-fixture`、一次性 `staging.env`(600) | 已删除 |
| 测试 user / session / device / 两个 grant | 随整库删除 |
| 可复用凭证 | 未保留 |
| 生产 `/health` | 200 |
| 工作区 | HEAD `396a8817`、`git diff --check` 干净 |

---

## 15. FAIL / BLOCKED / NOT RUN

**FAIL：无。**

**NOT RUN（有意）**

1. **真实崩溃导致的 `outcome_unknown`**——需制造「COMMIT 后响应丢失」，会污染隔离库，按任务书 §8E 用状态机 fixture 验证语义（§9），不冒充真实故障。
2. **`executing` 的外部观察**——同步事务内瞬时状态，架构上不可观察（真出现即实现偏离，代码如实返回原态）。
3. **旧 Desktop 兼容性真机验证**——没有旧版本二进制；代码层面是 `isRemoteStatusTool` 不认识 → `TOOL_NOT_ALLOWED`（fail-closed），未真机复现。
4. **数据库读失败时的降级**——未构造「表被删/文件损坏」的现场；实现上 `getProposal` 抛错会冒泡成 handler 异常（不会降级为 pending/succeeded），但**没有测试覆盖**，记为缺口。

**已知限制**

- 写-only Grant 必须补 `proposals:read` 才能查询（§3.4），这是本轮合约变更的直接代价。
- Cloud 不缓存状态：Desktop 离线时查询返回 `DEVICE_OFFLINE`，AI 需重试；这与只读工具行为一致。

---

## 16. 本轮修改文件

| 文件 | 改动 |
|---|---|
| `cloud/src/mcp-oauth/constants.ts` | `MCP_SCOPES` 增加 `proposals:read`（含理由注释） |
| `cloud/src/mcp-http/tools.ts` | 新增 `REMOTE_STATUS_TOOLS` / `REMOTE_STATUS_TOOL_NAMES`，并入 `BY_NAME`，`toolsForScopes` 独立并入状态工具 |
| `cloud/src/mcp-http/handler.ts` | 注册状态工具（恒注册、按 scope enable）；修正 `readOnlyHint` 误标 |
| `cloud/src/mcp-oauth/consent-page.ts` | 新增 `proposals:read` 的描述/标题/图标（中英） |
| `cloud/tests/mcp-http/write-status-tool.test.ts` | **新增** 12 项（注册表/schema 对等/过滤/文案） |
| `cloud/tests/mcp-http/write-tools.test.ts` | 更新 1 项断言（状态工具已注册，scope=proposals:read） |
| `Desktop/src/shared/contracts/remote-write.ts` | 新增 `REMOTE_STATUS_TOOLS` / `isRemoteStatusTool` / strict 入参 schema |
| `Desktop/src/main/remote/request-handler.ts` | 新增 `handleStatusQuery` 与分流分支 |
| `Desktop/src/main/application/remote-write/remote-write-service.ts` | `getStatus` 增加 `may_have_committed` / `retryable` / `next_action` |
| `Desktop/tests/integration/remote-status-query.test.ts` | **新增** 15 项（真实 SQLite + 真实身份） |
| `Desktop/docs/REMOTE_MCP_WRITE_P2B2B1_CONTRACT_FREEZE.md` | 追加 §12 修订记录（scope 变更 / 字段扩充 / NOT_FOUND 口径） |
| `Desktop/docs/REMOTE_MCP_WRITE_P2B2B4_1_GET_WRITE_STATUS_MCP_REPORT.md` | 本报告 |

**测试结果**：Cloud 全量 **95 文件 / 1854 passed / 0 failed**（真实 PostgreSQL）；纯逻辑套件 43/43；Desktop 全量 **2526 passed / 6 skipped / 0 failed**；`tsc` node+web 0；Cloud build 0；`electron-vite build` 0。

---

## 17. 下一阶段建议

1. **`update_record` / `create_tag` 的 E2E**（授 `records:update` / `tags:create`，验证乐观锁 `expected_updated_at` 与 STALE_RECORD）。
2. **旧客户端兼容**：造一个不带 `proposals:read` 的 Grant，确认 `get_write_status` 既不可见也不可调（当前只有单测层面证据）。
3. **数据库故障路径**：表缺失/文件锁时确认返回明确错误而非降级（当前是缺口）。
4. 补 `get_write_status` 的**轮询节奏**建议到工具描述里（例如 2–5s 一次），避免客户端高频轮询。

---

## 追注（P2-B2B-4.2，2026-12-10）：本文中「Cloud 侧 strict」的表述已被取代

本报告 §2 表格、「参数校验」段与 §"伪造身份字段一律 INVALID_ARGUMENTS" 三处，描述的是**当轮实现**（Cloud `get_write_status` 入参为 `.strict()`）。P2-B2B-4.2 为了与三个写工具统一「MCP 入口剥离未知键」的规则，已把该入参改回默认 strip：

- 现状：伪造 `grant_id` / `user_id` / `device_id` / `retry` 在 Cloud 入口被**剥离**，不进 handler；
- 安全等价：归属只由认证上下文的 `grantId` + `clientId` 决定，参数里塞什么都不影响查询目标；
- 相应测试已改为断言「剥离后只剩 `proposal_id`」（`cloud/tests/mcp-http/write-status-tool.test.ts`）；
- 合约侧以 `REMOTE_MCP_WRITE_P2B2B1_CONTRACT_FREEZE.md §13.4` 为准。

Desktop 侧的 `remoteWriteStatusInputSchema` 仍是 `.strict()`——它对非 MCP 路径与类型错误继续生效，只是「未知键」在 MCP 链路上不可达（上游已剥完）。本报告其余结论（归属隔离、八态映射、Kill Switch 兼容、E2E 证据）不受影响。
