# P2-B2B-4.2 — Write Contract & Proposal Lifecycle Consistency

**终态：`P2-B2B-4.2 WRITE CONTRACT & PROPOSAL LIFECYCLE CONSISTENCY VERIFIED`**

| 项 | 值 |
|---|---|
| 工作区 | `/tmp/bp-audit`（`Desktop/` + `cloud/`） |
| 分支 | `audit/remote-mcp-write-idempotency` |
| HEAD | `396a8817`（本轮零 commit / 零 push） |
| 工作区项数 | 开工 84 项 → 收工 88 项（含本报告） |
| 主工作区 | `promo/mcp-directory-submission` 未触碰 |
| Production | 未部署、未改配置、Write 关闭 |

本轮**有产品代码改动**（任务书允许），范围严格限定在三件事：TTL 有效状态、`create_tag` 结果类型、未知字段合约措辞。没有新增写工具，没有动正常写入路径的业务语义。

---

## 1. Git 基线与修改清单

```text
$ git branch --show-current   → audit/remote-mcp-write-idempotency
$ git rev-parse HEAD          → 396a8817c0628b09e2935cd19c8fcdcc8be222ac
$ git status --porcelain | wc -l → 84（开工时）/ 88（收工时，含本报告）
$ git diff --check            → 无空白错误
```

### 本轮实际修改的文件

| 文件 | 改了什么 |
|---|---|
| `Desktop/src/main/database/migrations.ts` | 新增 migration **24**：`mcp_write_operations.result_kind`（带 CHECK 枚举） |
| `Desktop/src/main/database/schema.ts` | Drizzle 侧新增 `resultKind` 列 |
| `Desktop/src/main/database/repositories/mcp-write-operations.ts` | `WriteOperation.resultKind`、`toOperation` 映射、`markSucceeded` 接受 `resultKind` |
| `Desktop/src/main/database/repositories/records.ts` | 新增 `createTagWithOutcome`（返回 `{tag, created}`），`createTag` 委托它保持行为不变 |
| `Desktop/src/main/application/mcp-tools/write-operation-runner.ts` | `ExecuteResult.resultKind` 透传到 `markSucceeded` |
| `Desktop/src/main/application/mcp-tools/handlers.ts` | `HandlerResult.resultKind`；`create_tag` 回填真实结果 |
| `Desktop/src/main/application/records/record-service.ts` | 新增 `createTagForMcpWithOutcome`（`createTagForMcp` 保留原签名） |
| `Desktop/src/main/application/remote-write/remote-write-service.ts` | **`getStatus` 返回有效状态**；`approved` 残留也受 TTL 约束；`runHandler` 透传 `resultKind`；审批卡新增同名复用提示；结果类型补 `result_kind` |
| `Desktop/src/shared/mcp/tool-schemas.ts` | `create_tag` 描述写明「同名复用 + 结果枚举」 |
| `Desktop/src/shared/contracts/remote-write.ts` | 仅注释：说明 `.strict()` 在 MCP 链路上的实际作用边界 |
| `cloud/src/mcp-http/tools.ts` | `create_tag` 同文案；`get_write_status` 描述改为「有效状态」；入参由 strict 改回 strip（统一未知字段规则） |
| `Desktop/tests/integration/remote-status-query.test.ts` | 新增 8 个用例（TTL 四态、确认拒绝、created/existing_reused、不伪造枚举） |
| `Desktop/tests/integration/remote-write-migration22-recovery.test.ts` | 版本序列 23→24；新增 Migration 24 两个用例 |
| `Desktop/tests/integration/mcp-write-operations.test.ts` | 版本断言 23→24；旧库升级补 `result_kind` 列存在性 |
| `cloud/tests/mcp-http/write-status-tool.test.ts` | 未知键断言由「拒绝」改为「剥离后只剩 proposal_id」 |
| `Desktop/docs/REMOTE_MCP_WRITE_P2B2B1_CONTRACT_FREEZE.md` | **追加** §13（不改原文） |
| `Desktop/docs/REMOTE_MCP_WRITE_P2B2B4_1_..._REPORT.md` | **追加** 追注：Cloud strict 表述已被 4.2 取代 |
| `Desktop/docs/REMOTE_MCP_WRITE_P2B2B42_WRITE_CONTRACT_LIFECYCLE_REPORT.md` | 本报告（新增） |

---

## 2. Proposal TTL 的真实状态机

### 2.1 三个不同的问题，三个不同的组件回答

| 问题 | 组件 | 依据 |
|---|---|---|
| 卡片还能不能点？ | Renderer `isExpired(expiresAt, now)` | `approval-state.ts:80`，每秒 tick + 点击瞬间再判一次 |
| 确认请求能不能执行？ | `RemoteWriteService.confirm()` | `row.expiresAt <= now` → `expireProposal` + 拒绝 `EXPIRED` |
| 库里的行什么时候变成 `expired`？ | **只有**确认 / 启动扫描 / 策略失效 | `EXPIRABLE_STATUSES = ['pending_approval','approved']` |

TTL 常量：`DEFAULT_TTL_MS = 120_000`，`expiresAt = createdAt + ttlMs`（`remote-write-service.ts:351`），单位毫秒 epoch。**没有后台定时任务**——这是惰性物化的根源，也是设计选择（不为一个只影响展示的时间点开一条写路径）。

### 2.2 实际生命周期（本轮实测确认，不是推断）

```text
pending_approval
      ↓ expires_at 到达（墙钟，不是定时器）
UI 立刻禁用 + 显示「这条请求已过期，不能再执行。」      ← 只读计算
      ↓
数据库仍是 pending_approval                            ← 惰性
      ↓ 三种之一：用户点确认 / 应用重启扫描 / 策略失效
expired（可由 invalidation_reason 区分原因）
```

### 2.3 数据库状态与有效状态会不会不一致

**会，而且是常态**。`expires_at` 已过、但没人碰过这条行时，`status` 仍是 `pending_approval`。这不是 bug，是惰性物化；问题只在于**对外有没有如实表达**。

### 2.4 已过期提案是否可能被执行

**不能**，两道独立闸门：

1. `confirm()` 对 `pending_approval` 与 `approved` 都在同一处检查 `expiresAt <= now`，过期即 `expireProposal` + 拒绝，**不进入** Application Service；
2. `runClaimedWriteOperation` 只从 `approved` 状态抢占，且抢占用条件 UPDATE（`changes === 1`），不存在「状态已变还继续执行」的窗口。

本轮补上了一处历史缺口：`approved` 的残留行（事务回滚 / 进程中断留下）此前**不受 TTL 约束**，理论上可以无限期被重新确认执行。现在它与 `pending_approval` 同一判定。

### 2.5 离线 / 挂起 / 重启对 TTL 的影响

- **离线 / 系统休眠**：不影响。判定用的是 `expires_at` 绝对时间戳，不是「经过了多少 tick」。睡 3 小时醒来，该过期的立刻过期。
- **重启**：`recoverOnStartup()` 把 `listPendingProposals` + `listApprovedProposals` 一并 `expireProposal` —— 因为 payload 只存在内存 `payloads` Map 里，重启后即使没过期也无法执行（`PAYLOAD_UNAVAILABLE` 也会把它作废）。
- 结论：TTL 不会因为「设备不在线」而被延长或缩短；只有**物化时机**会被推迟。

---

## 3. `persisted_status` 与 `effective_status`

### 3.1 设计

对外只暴露**一个** `status` 字段，语义固定为**有效状态**：

```text
persisted ∈ {pending_approval, approved} 且 expires_at <= now  →  "expired"
其余                                                          →  persisted
```

没有加 `persisted_status` 字段。理由：AI 需要的只是「现在能不能指望它」，多给一个内部字段只会让调用方去猜以哪个为准；而契约里已经把惰性物化写清楚（§13.1）。

### 3.2 惰性过期分支的字段取舍

| 字段 | 给不给 | 为什么 |
|---|---|---|
| `created_at` | 给 | 真实 |
| `expires_at` | 给 | 判定依据，调用方可自行复核 |
| `finished_at` | **不给** | 库里的 `updated_at` 还是创建时间，填上去就是假时间 |
| `may_have_committed` | `false` | 没执行过 |
| `retryable` | `true` | 确定没写入，可重新发起 |
| `next_action` | 不给 | 没有任何可做的下一步，不造词 |
| `result_kind` | 不给 | 未执行，没有结果 |

### 3.3 仍然只读

`get_status` 不写库、不物化、不触发扫描。有效状态是**算**出来的，不是**写**出来的：

- 查询前后 `persisted` 均为 `pending_approval`（实测，见 §4）；
- `readOnlyHint: true` 保持不变（`tools/list` 实测 `readOnly=True`）；
- 不占用写工具的 30s 执行等待逻辑，实测 4–13ms。

---

## 4. 自然过期后的 MCP 查询结果

提案 `deee48a1-3e3a-4382-a9c3-f4399dddbb97`（`create_tag`，TTL 120s，未被确认）：

```text
查询前 DB      status=pending_approval  result_kind=null  entity_id=null
               expires_at=1796906650209  updated_at=1796906530209（= 创建时间）

MCP 查询       status=expired
               created_at=1796906530209
               expires_at="2026-12-10T12:44:10.209Z"
               may_have_committed=false  retryable=true
               （无 finished_at / 无 next_action / 无 result_kind）

查询后 DB      status=pending_approval   ← 未被查询改写
tags=2  records=2
```

对照：同一提案在到期前查询返回 `pending_approval` + `next_action=confirm_in_desktop`（实测 12:42，剩余 1:44）。

**边界用 `<=`**：`now == expires_at` 即视为过期，与 UI 的 `isExpired`、Confirm Handler 完全一致。单测 `刚好到期（now == expires_at）` 钉住这一条。

---

## 5. 确认过期提案的拒绝证据

为了避免「UI 已经 disabled，所以当然点不动」这种自证，我**绕过按钮**直接走公开 IPC（比快捷键更强的绕过路径）：

```text
CONFIRM-IPC {"kind":"refused","code":"EXPIRED"}

确认前 DB  status=pending_approval
确认后 DB  status=expired  invalidation_reason=null（自然过期，非策略失效）
tags=2（不变）  records=2（不变）
目标标签 P2B2B42-REMOTE-TAG-C 仍不存在（count=0）
```

UI 侧同一时刻的实测：

```text
剩余 00:00
「这条请求已过期，不能再执行。」
buttons: [✕(enabled), 拒绝(enabled), 允许写入(disabled=true)]
重载 renderer 后：仍是 disabled + 同一句提示（不恢复可确认状态）
```

键盘/快捷键绕过没有做事件注入，而是直接看代码 + 更强的 IPC 证据：`primary()` 在 `if (busy || expired) return` 处早退，`requestWrite()` 在发 IPC 前用 `Date.now()` 重判一次；即便绕过 UI，主进程仍拒绝。这一层比键盘更难绕，已被实测钉住。

---

## 6. `create_tag` 重名复用语义：两层去重必须分开看

| | A. Proposal 层去重 | B. 业务层同名复用 |
|---|---|---|
| 判定位置 | `propose()` → `findActiveDuplicate` | `createTag` → 按 `name` 查 `record_tags` |
| 键 | `(grant_id, tool_name, params_digest)`，**仅活动提案** | 标签名（trim 后精确匹配） |
| 命中结果 | 返回**同一条** proposal，`deduped: true`，不新建 | 新建 proposal、正常执行，但返回**既有** tag id |
| 是否执行 | 不执行 | 真实执行（进事务、发事件） |
| 本次实测 | 同参数二次调用 → `b344a7dd…` 两次，`deduped:true` | 同名二次调用 → `c0010c1c…` / `a0dd3e8b…` 两条，`deduped:false` |

两条提案的 `params_digest` 完全相同（`e4d87d6179d2`），却各自执行了一次——说明**提案层去重没有拦**，是业务层命中同名标签后复用了实体。这正是需要 `result_kind` 的原因。

---

## 7. `created` / `existing_reused`

### 7.1 取值从哪来

真实返回值，不是事后推断：

```text
createTagWithOutcome()  → 查到既有行：{ tag: existing, created: false }
                          未查到：新建 + { tag: new, created: true }
        ↓
createTagForMcpWithOutcome() → outcome: 'created' | 'existing_reused'
        ↓
TOOL_HANDLERS.create_tag → resultKind
        ↓
runClaimedWriteOperation → markSucceeded({ resultKind })   ← 与 succeeded 同一事务
        ↓
mcp_write_operations.result_kind（migration 24，CHECK 约束）
        ↓
get_write_status（succeeded 且值在白名单内才输出）
```

刻意没有用「entity_id 是否在提案创建前就存在」这类推断：并发下会错，而且那不是事实。

### 7.2 实测

| proposal | 名称 | entity_id | result_kind |
|---|---|---|---|
| `c0010c1c…` | `P2B2B42-REMOTE-TAG-A` | `b429adcb…` | `created` |
| `a0dd3e8b…` | `P2B2B42-REMOTE-TAG-A`（同名） | `b429adcb…`（同一个） | `existing_reused` |

两次之后 `record_tags` 仍为 **2**（基线 1 + 新标签 1），无重复标签。

### 7.3 边界

- `create_record` / `update_record` **不出现** `result_kind`（单测断言 `'result_kind' in data === false`，DB 里为 NULL）——没有这个概念就不填，不伪造枚举。
- 未执行的状态（`rejected` / `expired` / `failed` / `outcome_unknown`）也不带该字段。
- 旧客户端忽略未知字段即可，无需版本协商。

### 7.4 顺带修的一处产品体验

审批卡在 `create_tag` 命中同名标签时会多一条中文提示：

```text
注意  已存在同名标签「P2B2B42-REMOTE-TAG-A」，确认后会复用它，不会重复创建。
```

（与既有的「最近 2 分钟内已有完全相同写入成功」提示并列出现，实测两条同时可见。）只提示，不阻止——复用本身是合法语义。

---

## 8. 未知字段：Cloud MCP 的实际解析行为

### 8.1 一句话结论

**在 Cloud MCP 入口被静默剥离，不是报错。** 身份、归属、摘要都不受其影响。

### 8.2 分层事实

| 层 | 行为 | 证据 |
|---|---|---|
| Cloud 工具 schema | `z.object({...})`（默认 strip） | `cloud/src/mcp-http/tools.ts` |
| MCP SDK | 调用 handler **之前**先按 schema 解析 `arguments`，未知键在此丢弃 | 实测：带 6 个伪造字段的调用正常返回 `pending_approval` |
| Desktop 请求处理 | `REMOTE_WRITE_STRICT_INPUTS[tool].safeParse`（`.strict()`） | 对 MCP 链路不可达（上游已剥完），对非 MCP 路径与类型错误仍生效 |
| 身份 | `authInfo` → session → grant | 与 `arguments` 无关 |
| 摘要 | `digestParams(parsed.data)` | 剥离后的对象 |

### 8.3 实测（真实 `tools/call`，不是内部函数直调）

**D3**：`create_record` + `grant_id/user_id/device_id/approved/confirm/auto_approve` 六个伪造字段

```text
→ pending_approval  b344a7dd-df22-4b50-869f-7117761e0712  deduped:false
```

**D4**：同参数、去掉全部伪造字段

```text
→ pending_approval  b344a7dd-df22-4b50-869f-7117761e0712  deduped:true
```

同一 `proposal_id` + `deduped:true` ⇒ 两次的 `params_digest` 完全相同 ⇒ **伪造字段既没进摘要，也没进 payload**。

**D1**：`get_write_status` + 伪造 `grant_id/user_id/device_id/approved`

```text
→ 正常返回自己那条 proposal 的 succeeded
```

**D2**：Grant B 查询 Grant A 的提案，并把 `grant_id` 伪造成 A 的真实 id

```text
→ NOT_FOUND "proposal not found"（与「提案不存在」逐字相同）
```

伪造 `grant_id` 不能越权，也不会泄露「这条提案存在」。

**落库归属**：`grant_id=f10cbdc7-2eff-4e25-af3f-194774125923`（认证上下文里的真实 Grant），`client_id=p2b2b42-client-a`。

### 8.4 一处必须写明的遗留不一致

`z.toJSONSchema()` 对 object **恒发** `additionalProperties: false`，包括 strip 模式。也就是说：

- 对外宣告的 JSON Schema：`additionalProperties: false`（看着像会拒绝）；
- 运行时：剥离，不拒绝。

客户端按 schema 自校验不会出问题，但**不要据此认为服务端会报错**。统一到 strict 属于后续独立变更（要同时动 Cloud 三处 schema + 一致性测试 + 重新做 E2E），本阶段按任务书要求保留已验证的 strip 行为。已写进契约 §13.4。

---

## 9. 认证上下文的身份来源

```text
Authorization: Bearer <JWT>
  ├─ 验签 / iss / aud / exp           → 失败一律 401（不区分原因）
  ├─ claims.sid   → mcp_sessions 行   → 必须未撤销、未绝对过期、user/client/resource 一致
  ├─ session.grant_id → mcp_grants    → 必须未撤销、scope 相交
  └─ authInfo = { userId, grantId, clientId, scopes }   ← 唯一身份来源
        ↓ WSS 指令
Desktop：grant_ctx → 已验证的 InstalledGrant → proposal.grantId / clientId
        ↓
get_write_status: getProposal(id) 后同时比对 grantId 与 clientId，任一不符 = NOT_FOUND
```

- `user_id` 不来自参数：Cloud 的 `authInfo.sub`，Desktop 侧由 `boundUserId` 与 `InstalledGrant.boundUserId` 双重校验；
- `device_id` 不来自参数：`grants` 表只在本设备的 socket 上安装，设备身份由 WSS 连接本身确定；
- `approved` / `confirm` / `auto_approve` 不来自参数：确认只有一条路径——用户在 Desktop 点两次。

---

## 10. 参数摘要一致性

- 算法：`digestParams(parsed.data)`（canonical JSON，键序无关）；
- 输入：**只有** Zod 解析后的对象；
- 实证：D3/D4 同一 `proposal_id` + `deduped:true`；
- 提案行里的 `params_digest`：`create_tag` 同名两次均为 `e4d87d6179d2`，`create_record` 为 `107638d763a4`；
- 摘要不参与跨 Grant 比对（`grant_id` 是去重键的一部分），因此不存在跨用户摘要撞库泄露。

---

## 11. 合约文档追加章节

`REMOTE_MCP_WRITE_P2B2B1_CONTRACT_FREEZE.md` 追加 **§13**（原文一字未改）：

| 小节 | 内容 |
|---|---|
| §13.1 | `status` 改为有效状态；惰性过期的字段取舍；查询零写入 |
| §13.2 | TTL 对残留 `approved` 同样生效 |
| §13.3 | `result_kind` 的取值来源、适用范围、旧客户端兼容 |
| §13.4 | **原文 §2.4 第 147 行「未知键显式拒绝」作废**；改为入口剥离；分层事实表；README 级注意事项（`additionalProperties` 比运行时严）；对未来工具的四条统一要求 |

同时给 4.1 报告追加了一段**追注**（不改原文），说明其中「Cloud 侧 strict」的三处表述已被 4.2 取代，并给出现状与安全等价性论证。

---

## 12. 跨工具回归

| 工具 | 回归项 | 结果 |
|---|---|---|
| `create_record` | 正常写入不变；未知字段剥离；无 `result_kind` | PASS |
| `create_tag` | 新建 `created` / 同名 `existing_reused`；不重复建标签 | PASS |
| `get_write_status` | 有效状态；跨 Grant `NOT_FOUND`；重复查询零副作用 | PASS |
| `update_record` | Schema 与身份边界审计（**未做真实写入**） | PASS（audit only） |

补充验证：

- **Proposal 去重**：活动提案命中 → 同 id + `deduped:true`（D4）；
- **Grant 归属**：所有落库行 `grant_id` / `client_id` 与认证上下文一致；
- **Scope 校验**：Grant A（`tags:create`+`records:create`+`proposals:read`）见 3 个工具；Grant B（仅 `proposals:read`）见 1 个；`update_record` 因 A 无 `records:update` 全程不可见；
- **Kill Switch**：见 §14.E；
- **Proposal invalidation**：`invalidation_reason=remote_write_disabled` 落库，与自然过期（`null`）可区分；
- **Outcome Unknown 语义**：本轮未改，仍为 `may_have_committed=true / retryable=false / next_action=verify_business_state`（4.1 已验证，单测仍绿）；
- **`readOnlyHint`**：`get_write_status=true`，`create_record`/`create_tag=false`（`tools/list` 实测）；
- **Cloud/Desktop Schema 一致性**：`write-tools.test.ts` 的逐字段一致性用例通过；`get_write_status` 的 JSON Schema 等价用例通过（strip/strict 不影响 `toJSONSchema` 输出）。

---

## 13. 真实 Staging E2E

### 13.1 环境身份

| 项 | 值 |
|---|---|
| PostgreSQL | 独立容器 `brewphase-staging-db`，`127.0.0.1:54330`，库 `brewphase_staging` |
| Cloud | 本机 `127.0.0.1:3001`，env 显式 `BREWPHASE_REMOTE_WRITE_ENABLE=staging-explicit` + `BREWPHASE_DEPLOYMENT_KIND=staging-isolated` |
| Cloud 实例 | 关闸 `gw_dc23d688` → 开闸 `gw_b5412bc6` → Kill Switch `gw_0d0f83cb`（每步都是新实例，非复用） |
| Desktop | 真实 Electron 主进程 + 真实 WSS + 独立 userData `/tmp/bp342/userData`（0700） |
| 凭证 | **全部新生成**：新 refresh token、新 device（`ba14c6e0`）、新 grant、新 session、新 access token（900s） |
| Grant A | `tags:create` + `records:create` + `proposals:read` |
| Grant B | 仅 `proposals:read` |
| SQLite | `user_version=24`，基线 `tags=1 / records=2 / proposals=0` |

### 13.2 用例结果

| 用例 | 步骤 | 结果 |
|---|---|---|
| **A 新建 Tag** | MCP `create_tag{name:A}` → pending（tags 仍 1，目标不存在）→ UI「允许写入」→ 复核态（tags=1, pending）→ UI「确认写入」→ `tags=2` | `succeeded`，`result_kind=created`，`entity_id=b429adcb…` 与 SQLite 一致；`created_at→updated_at` 差 11 551ms |
| **B 同名复用** | 再次 `create_tag{name:A}`（`deduped:false`，新 proposal）→ 卡片出现同名提示 → 两次确认 | `succeeded`，`result_kind=existing_reused`，`entity_id` 同上，`tags` 仍 2 |
| **C 自然过期** | `create_tag{name:C}` → 不确认 → 等到 `expires_at` | UI：`00:00` + 已过期文案 + 按钮 disabled（重载后仍 disabled）；MCP：`expired`（DB 仍 `pending_approval`）；IPC 确认 → `refused/EXPIRED`，DB 转 `expired`；`tags/records` 不变，目标标签不存在 |
| **D 未知字段** | 6 个伪造字段调 `create_record`；同参数干净调用；`get_write_status` 伪造 `grant_id`；Grant B 伪造 `grant_id=A` | 剥离且归属正确；同 `proposal_id` + `deduped:true`；自己那条正常返回；`NOT_FOUND`（与不存在同文案） |
| **E Kill Switch** | 新建 pending → 关闸重启（`gw_0d0f83cb`）→ 观察失效 → 查询 | Desktop 日志 `write_policy disabled: invalidated 2 pending proposal(s)`；两条 `expired` + `remote_write_disabled`；`tools/list` 只剩 `get_write_status`；新 `create_tag` → `-32602 Tool create_tag not found`；旧 `succeeded` 仍可查；`tags=2 records=2` |

### 13.3 无副作用

```text
连续 5 次 get_write_status 之后：
tags=2  records=2  proposals=5  status=succeeded（未被改写）
```

`proposals=5` 的构成：2 × `succeeded`（A/B）、1 × `expired`（C，自然）、2 × `expired`（D 的 record + E 的 tag，`remote_write_disabled`）。查询没有新增提案。

### 13.4 性能

Cloud 侧 `mcp_tool_call` 日志中 `get_write_status` 共 15 次：**4–13ms**（含一次 `error` 的跨 Grant 查询 5ms）。不等待用户确认，不进入写队列。

---

## 14. 全量测试结果（最终代码）

| 套件 | 命令 | 结果 |
|---|---|---|
| Desktop 全量 | `npx vitest run` | **150 files passed / 1 skipped；2536 passed / 6 skipped**，exit 0 |
| Desktop Node 类型 | `npx tsc --noEmit -p tsconfig.node.json` | exit 0 |
| Desktop Web 类型 | `npx tsc --noEmit -p tsconfig.web.json` | exit 0 |
| Desktop 构建 | `npx electron-vite build` | exit 0 |
| Cloud 全量（真实 PostgreSQL） | `pnpm test` | **95 files / 1854 passed**，exit 0 |
| Cloud 纯逻辑（含新增用例） | `npx vitest run --config vitest.write.config.ts` | 43 passed |
| Cloud 类型 / 构建 | `pnpm typecheck` / `pnpm build` | exit 0 / exit 0 |

新增用例（Desktop `remote-status-query.test.ts`，真实 SQLite + 真实 Grant 上下文）：

1. 未到期 → `pending_approval` + `next_action`
2. 刚好到期（`now == expires_at`）→ `expired`，且**查询不改库**
3. 超过 TTL → 仍 `expired`
4. 已物化 → 带 `finished_at`、无 `next_action`
5. 确认端独立拒绝 → `EXPIRED`，不写业务
6. `create_tag` 首次 → `created` + entity 一致 + `tags=1`
7. 同名第二次 → 新提案 + `existing_reused` + 同一 entity + `tags=1`
8. `create_record` → 无 `result_kind` 字段

Migration 24 新增：旧库（v23 + 既有行）升级保留数据、新列 NULL；CHECK 只接受两个枚举值、NULL 合法。

### 一次需要如实记录的抖动

第一轮 Cloud 全量（与 Desktop 全量并行跑）出现 **1 例失败**：

```text
tests/mcp-oauth/authorize-route.test.ts > 合法请求：302 到登录页，且行字段逐项正确
AssertionError: expected 600006 to be less than or equal to 600000
  ttlMs = expiresAt - createdAt
```

该用例用两个独立的 `Date.now()` 计算 TTL，满载时两侧相差 6ms 就越界；与本轮改动无关（未触碰 authorize 路由与 TTL 常量）。单跑该文件 24/24 通过，随后**独占**重跑 Cloud 全量 1854/1854 通过。这是既有用例的时钟边界脆弱性，我没有为了让报告好看去放宽它的断言——记在这里。

---

## 15. 清理与 Production 隔离

```text
网关    3001 closed         PG 54330 closed
测试库  54329 closed        CDP 9492 closed
容器    brewphase-* = 0 个（staging 库与测试库均已删除）
临时目录 /tmp/bp342、/tmp/bp342-fixture 已删
一次性 env /tmp/bp-staging/staging.env（600）已删
最终 SQLite：user_version=24，tags=2，records=2，proposals=5，wal_checkpoint 干净
Production：GET /health = 200（首次探测 8s 超时，25s 重试 200，属网络抖动）
Production 配置 / Write 开关：未触碰
```

不保留任何可复用凭证：refresh token 随 PG 容器消失，access token 15 分钟且签名密钥随机生成并随 env 删除，device 私钥在临时 userData 内已随目录删除。

---

## 16. FAIL / BLOCKED / NOT RUN

| 项 | 状态 | 说明 |
|---|---|---|
| 自然过期的有效状态 | PASS | DB 仍 pending、MCP 报 expired、查询零写入 |
| 过期提案执行阻断 | PASS | 绕过 UI 直调 IPC 仍 `EXPIRED`，无业务写入 |
| `created` / `existing_reused` | PASS | 真实服务返回值 → 落库 → 可查询，同名不重复建 |
| 未知字段行为 | DOCUMENTED | 剥离（非拒绝）；身份与摘要不受影响；`additionalProperties` 遗留不一致已写明 |
| 跨工具回归 | PASS | 四个工具逐项；`update_record` 仅审计 |
| **DB 读失败路径** | **NOT RUN** | 未构造「表被删 / 文件损坏」现场。实现上 `getProposal` 抛错会冒泡（不会降级成 pending/succeeded），但无测试证据 |
| **真实崩溃的 `outcome_unknown`** | **NOT RUN** | 会污染隔离库；语义未改，沿用 4.1 的 fixture 结论 |
| **旧 Desktop 二进制兼容** | **NOT RUN** | 只有代码层结论（不认识新工具 → `TOOL_NOT_ALLOWED`），无旧二进制复现 |
| **`update_record` 真实写入** | **NOT RUN** | 按任务书要求只审 Schema 与身份边界 |
| 键盘/快捷键绕过 | 代码 + 更强证据 | 未做按键事件注入；改用 IPC 直调验证拒绝，`primary()` 有 expired 早退 |

**没有 FAIL 项。** 三个 NOT RUN 都是「可以做得更多」而非「该做没做」，且都不影响本阶段验收结论。

---

## 17. 结论

```text
P2-B2B-4.2 WRITE CONTRACT & PROPOSAL LIFECYCLE CONSISTENCY VERIFIED

NATURAL TTL STATUS: VERIFIED
EXPIRED PROPOSAL EXECUTION BLOCK: VERIFIED
GET_WRITE_STATUS EFFECTIVE STATE: VERIFIED
CREATE_TAG DUPLICATE SEMANTICS: VERIFIED
CREATED / EXISTING_REUSED: VERIFIED
UNKNOWN MCP FIELD BEHAVIOR: DOCUMENTED
AUTHENTICATED IDENTITY BINDING: VERIFIED
PARAM DIGEST ISOLATION: VERIFIED
CROSS-TOOL REGRESSION: PASS

STAGING WRITE GATE AFTER TEST: CLOSED
PRODUCTION WRITE: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

不 commit、不 push、不部署 Production。
