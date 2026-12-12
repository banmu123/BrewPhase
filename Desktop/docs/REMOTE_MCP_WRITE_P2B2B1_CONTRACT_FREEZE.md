# BrewPhase Remote MCP — P2-B2B-1 Tool Contract Freeze

- 日期：2026-12-10（GMT+8）
- 工作区：`/tmp/bp-audit`（worktree）
- 分支：`audit/remote-mcp-write-idempotency`，HEAD `396a8817c0628b09e2935cd19c8fcdcc8be222ac`
- 依据：`Desktop/docs/REMOTE_MCP_WRITE_P2B2_PROTOCOL_DESIGN.md`（P2-B2A）+ 本轮源代码逐文件核对
- 性质：**契约冻结与协议审计。不接通 Cloud 写入，不修改实际 Remote 工具白名单，不允许任何生产写入。**
- 唯一交付文件：本文档；commit / push：**无**

---

## 终态声明

```text
P2-B2B-1 CONTRACT FREEZE COMPLETE
P2-B2B-2 DESKTOP WIRING: NOT STARTED
REMOTE WRITE PERMISSION: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

---

## 0. 工作区保护基线（开工实测）

| 项 | 值 |
|---|---|
| pwd | `/tmp/bp-audit` |
| branch / HEAD | `audit/remote-mcp-write-idempotency` / `396a8817c0628b09e2935cd19c8fcdcc8be222ac` |
| `git status --short` | 10 modified + 20 untracked（P2-B1.1 全部产物 + P2-B2A 设计文档，完好） |
| `git diff --stat` | 10 files changed, 220 insertions(+), 4 deletions(-) |
| `git diff --check` | exit 0 |
| `git worktree list` | 主仓库 `promo/mcp-directory-submission` @ `5a53721b`（未触碰）；本 worktree；`r2k6-build-wt` @ `8b5b914c`（未触碰） |

本轮未安装依赖、未软链主仓库 `node_modules`、未修改 §九所列任何文件。唯一的 diff 增量是本文档本身（见 §16）。

---

## 1. 原设计（P2-B2A）与实际代码差异

本轮对 P2-B2A 引用的每处代码做了重新核对，发现 **1 处文件路径错误、1 处设计缺口需显式记录、若干处确认一致**。逐条列出，不假设文档正确：

### 1.1 差异 D-1：`LOCAL_ALLOWED_REMOTE_SCOPES` 的真实位置

- P2-B2A §2.4 将其归在 `Desktop/src/shared/contracts/remote.ts`。
- **代码事实**：它在 `Desktop/src/main/remote/remote-policy.ts:32-37`，值为 4 个只读 scope（`records:read / tags:read / coffee:read / canvas:read`），注释明示它是「本机愿意授出的 scope 上限」，`effectiveScopes()`（remote-policy.ts:40-43）用它做交集。`remote.ts` 中只有 `REMOTE_SCOPES`（:18-23）、`REMOTE_TOOLS`（:32-41）、`REMOTE_TOOL_SCOPES`（:45-54），grep 全 `Desktop/src` 确认 `LOCAL_ALLOWED_REMOTE_SCOPES` 仅出现在 remote-policy.ts。
- **影响**：B2B-2/B2B-3 的修改文件清单按 remote-policy.ts 修正；功能结论（值 = 4 只读，待 +3）不变。

### 1.2 差异 D-2：`failed` 行无失败类别信息（设计缺口显式化）

- P2-B2A §6 写「failed 按失败类别决定是否允许重试」。
- **代码事实**：`mcp_write_operations` 表没有 `error_code` / `failure_class` 列（`schema.ts:479-494`，字段仅 proposal_id/grant_id/client_id/tool_name/params_digest/status/entity_type/entity_id/result_digest/created_at/updated_at/expires_at）；`WriteOperation` 类型同样不含错误字段（`mcp-write-operations.ts:59-72`）。执行失败的稳定错误码（`STALE_RECORD` 等）只出现在 `confirm()` 的**返回决策**里（`remote-write-service.ts:376-384`），**不落库**。
- **影响**：本轮冻结的重复请求语义（§6.3）中，failed 的处理只能是保守行为 + warning，无法按类别收紧；`last_error_code` 列列入 B2B-2 schema 变更需求（本轮不改 migration）。

### 1.3 核对一致的关键结论（抽样列举，均有本轮实读记录）

| P2-B2A 表述 | 代码证据 | 结论 |
|---|---|---|
| grantGuard 默认 `()=>true`，P2-A 判定点 | `remote-write-service.ts:128`（`options.grantGuard ?? (() => true)`）与 ：69-72 注释 | 一致 |
| TTL 默认 120s | `remote-write-service.ts:105`（`DEFAULT_TTL_MS = 120_000`） | 一致 |
| proposal 正文只在内存，库中仅摘要 | `remote-write-service.ts:111`（`payloads` Map）+ :190 `this.payloads.set`；repo 头注「只存摘要，不存正文」（`mcp-write-operations.ts:22-25`） | 一致 |
| 同 proposalId 幂等（grant+client+tool+digest 全同 → deduped，异 → PROPOSAL_CONFLICT） | `remote-write-service.ts:155-168` | 一致 |
| 全部状态流转为条件 UPDATE，`changes===1` 判据 | `mcp-write-operations.ts:156-176`（`transition()`） | 一致 |
| 可过期状态仅 `pending_approval`/`approved`；`succeeded` 永不因 TTL 改写 | `mcp-write-operations.ts:50-57`（`EXPIRABLE_STATUSES`） | 一致 |
| 8 态 CHECK 与契约枚举一一对应 | `remote-write.ts:22-31`（`REMOTE_WRITE_STATUSES`）与 repo :28-37 | 一致 |
| `findRecentSuccessfulDuplicates` 仅按 (grant,tool,digest,succeeded) 窗口提示、刻意不做去重 | `mcp-write-operations.ts:316-343`（注释「刻意不实现成去重……静默丢弃是错的」） | 一致 |
| WSS `res` 帧 `ok:true` 必带 `data`、`ok:false` 必带 `error` | `cloud/src/link/schemas.ts:522-549`（resSchema refine） | 一致 |
| delivery_id 每次 dispatch 新建 | `cloud/src/link/forwarder.ts:1077`（`deliveryId: makeDeliveryId()`）；repo :10-11 注释「`req_` + 随机 6 字节」 | 一致 |
| `digestParams` = sha256(canonicalJson)，对象键排序、数组保序、剔 undefined | `mcp-idempotency.ts:88-99` | 一致（其去重含义见 §6.2） |

---

## 2. 三个写工具的最终外部契约（冻结）

参数权威来源：`Desktop/src/shared/mcp/tool-schemas.ts:69-110`（与 Local stdio 共用，Remote 不另造 schema）。Cloud 侧副本位置：`cloud/src/mcp-http/tools.ts`（当前**不含**这三个工具，:19-23 只读纪律注释；冻结的 Cloud 副本扩展见 §14 B2B-3 前置）。

### 2.1 create_record

```jsonc
// 工具名: "create_record"；最小 scope: "records:create"（tool-schemas.ts:69-70）
{
  "type": "object",
  "properties": {
    "carrier":        { "enum": ["link", "text"] },                      // 必填
    "title":          { "type": "string", "maxLength": 500 },           // 选填
    "note":           { "type": "string", "maxLength": 20000 },         // 选填，正文/笔记
    "url":            { "type": "string", "maxLength": 2000 },          // carrier=link 时必填 http(s)，服务端校验
    "tag_ids":        { "type": "array", "items": {"format":"uuid"}, "maxItems": 20 },  // 选填
    "idempotency_key":{ "type": "string" }                              // 选填；Remote 链路当前无 L1 落点（§6.4）
  },
  "required": ["carrier"]
}
```

- 必填：`carrier`。选填：`title / note / url / tag_ids / idempotency_key`。
- 语义约束（description 已载明，tool-schemas.ts:72-74）：平台识别（YouTube/Bilibili/X/GitHub/generic）由 BrewPhase 完成，**调用方不得传 provider/canonical 字段**；媒体上传 V1 不支持。
- Zod 校验失败响应：工具调用**返回前**即被拦截——`remote-write-service.propose()` 的 `definition.input.safeParse`（`remote-write-service.ts:141-148`）→ `VALIDATION_ERROR`，message 为首个 issue 的 `path: message`（如 `carrier: invalid_enum_value`）；该 proposal **不创建**。到达 MCP 客户端的形态见 §4.4（`isError:true` + 结构化错误，不产生 pending）。

### 2.2 update_record

```jsonc
// 工具名: "update_record"；最小 scope: "records:update"（tool-schemas.ts:85-86）
{
  "type": "object",
  "properties": {
    "record_id":          { "format": "uuid" },                        // 必填
    "expected_updated_at":{ "type": "integer" },                       // 必填，epoch ms，来自 get_record（乐观锁）
    "patch": {
      "type": "object",
      "properties": {
        "title":   { "type": "string", "maxLength": 500 },           // 空串 = 清空
        "note":    { "type": "string", "maxLength": 20000 },         // 空串 = 清空
        "url":     { "type": "string", "maxLength": 2000 },          // 旧抓取元数据失效
        "tag_ids": { "type": "array", "items": {"format":"uuid"}, "maxItems": 20 }  // 全量替换标签集
      },
      "minProperties": 1                                             // refine：patch 至少一个字段（tool-schemas.ts:101）
    }
  },
  "required": ["record_id", "expected_updated_at", "patch"]
}
```

- 语义约束：不能改 carrier/媒体；`expected_updated_at` 不匹配 → 业务执行期 `STALE_RECORD`（乐观锁，`handlers.ts:91-104` 经 `updateForMcp`），**提案层面 propose 时做存在性预检**（`remote-write-service.ts:171-177`，record 不存在 → `NOT_FOUND`，不建提案）。
- `already_applied` 语义冻结：事务回滚时若「数据已等于 patch 目标」，返回 `already_applied` 而非 `replayed`——判定函数 `isUpdatePatchApplied`（`remote-write-service.ts:610-642`）只回答「现在是这个样子」，不回答「是不是这次写的」（:607-608 注释为契约原文）。

### 2.3 create_tag

```jsonc
// 工具名: "create_tag"；最小 scope: "tags:create"（tool-schemas.ts:105-106）
{
  "type": "object",
  "properties": { "name": { "type": "string", "minLength": 1, "maxLength": 40 } },  // trim 后 1..40
  "required": ["name"]
}
```

- 业务语义：同名已有 → 返回既有 tag，不重复创建（description，tool-schemas.ts:108）——业务层天然幂等，但**不因此跳过确认**：每次 Remote 调用仍走完整 propose → 人工确认（「返回既有」是执行期结果，确认前无法预知）。

### 2.4 参数禁入字段与防绕过（冻结）

**客户端参数不得携带（携带即被剥离，不参与任何语义）：** `grant_id / user_id / device_id / approved / confirm / auto_approve / proposal 执行状态`，以及一切身份、授权、状态类字段。

代码事实支撑：
1. 三个写工具的 Zod schema 为 `z.object({...})` 默认 **strip 模式**——未知键在 `safeParse` 后被剥离（`tool-schemas.ts:75-82, 91-102, 109`；Zod 默认行为）。`propose()` 存参与算摘要用的是 **parsed.data**（`remote-write-service.ts:149-150`），被剥离的字段既不进 `payloads`、不进 `digestParams`、也不进 handler。
2. `TOOL_HANDLERS.create_record/update_record/create_tag` 只解构白名单字段（`handlers.ts:76-89, 91-104, 106-113`），不存在读取客户端身份字段的路径。
3. 身份只能来自服务端：Remote 链的 `clientId/grantCtx` 来自已回查 grant（`request-handler.ts:338-341`），写路径的 `grantId/clientId` 来自 `grant.grantId / grant.clientId`（B2B-2 接线时由 `propose` 调用方传入，**不从 `req.arguments` 读取**——`request-handler.ts:335-337` 注释「绝不从 req.arguments 构造 clientId」为既有纪律）。

**冻结决策（防绕过收紧，列入 B2B-2）**：三工具 schema 改为 `.strict()`（未知键报错而非静默剥离），Cloud 副本同步，schema 一致性测试（`cloud/tests/mcp-http/schema.test.ts` 机制，`cloud/src/mcp-http/tools.ts:9-17` 注释）覆盖。理由：strip 让恶意/畸形的额外字段「无声消失」，strict 让调用方立刻得到明确校验失败，协议审计更容易；语义无变化（ strip 现状下这些字段已无任何效果）。

### 2.5 每工具最小权限矩阵（冻结）

不为方便共用一个过宽 scope；三工具各自绑定其写域，`get_write_status` 复用只读桶（理由 §5.7）：

| 工具 | 最小 Scope | 现有命名依据 | 授权检查点（Cloud） | 授权检查点（Desktop） |
|---|---|---|---|---|
| `create_record` | `records:create` | `tool-schemas.ts:70`（与 Local stdio 面同源，非新造） | scope 预检（`mcp-http.ts:222-226`）+ SDK enabled 门（`handler.ts:230-233`）+ `admitDispatch` :152-159 | grant_ctx 有效（`request-handler.ts:194-214`）+ `effectiveScopes` 交集（`remote-policy.ts:40-43`）+ grantGuard（B2B-2 接线，fail-closed） |
| `update_record` | `records:update` | `tool-schemas.ts:86` | 同上 | 同上 |
| `create_tag` | `tags:create` | `tool-schemas.ts:106` | 同上 | 同上 |
| `get_write_status` | `records:read`（复用，不新增 scope） | 只读能力；归属过滤强制 | 同上（走既有只读准入链） | 同上 + `grant_id` 归属过滤（§5.4） |

---

## 3. 立即返回的待确认响应（方案 C，冻结）

### 3.1 MCP SDK 包装方式（代码事实）

Cloud 工具回调的结果经 `okResult`/`errorResult` 包装（`cloud/src/mcp-http/handler.ts:82-99`）：
- 成功 → `{ content: [{type:"text", text: JSON.stringify(data)}], structuredContent: data }`（对象形态时双通道）。
- 失败 → `{ content:[…], isError: true }`（**不是** JSON-RPC error，不改变 HTTP 状态）。

**pending 响应必须走 `ok:true` 路径**：`ok:false + isError` 是错误语义，把「等待用户」包装成错误会让客户端把它当失败重试——这正是任务书「返回 pending 不使用 MCP 错误状态模拟」的落实。协议帧层面：Desktop 的 `res` 帧 `ok:true` 必带 `data`（`cloud/src/link/schemas.ts:546-548` refine）。

### 3.2 冻结的 pending 响应结构（structuredContent）

```jsonc
{
  "status": "pending_approval",
  "proposal_id": "<opaque uuid>",              // 服务端生成（remote-write-service.ts:151 randomUUID），非客户端可选
  "tool": "create_record",
  "expires_at": "2026-12-10T07:19:00.000Z",   // ISO-8601 UTC；= 创建 + 120s（DEFAULT_TTL_MS，remote-write-service.ts:105）
  "executed": false,                           // 恒 false；业务写入只发生在用户两步确认之后
  "next_action": "confirm_in_desktop",         // 冻结枚举，见 §3.5
  "deduped": false                             // true = 复用了已有同范围 pending proposal（§6.2），字段恒在
}
```

- `expires_at` 采用 **ISO-8601 UTC 字符串**（任务书建议、AI 可读）。内部存储与 TTL 判定一律 epoch ms（`expires_at` 列，`schema.ts:493`；WSS `deadline_ms` 亦 epoch，`schemas.ts:487-488`）；MCP 面的 ms→ISO 转换发生在 B2B-2 组装 `res.data` 处，TTL 判定仍以 epoch 数值为准，不给渲染层或 AI 任何改期通道。
- **不在响应中出现**：待写正文全文（`note` 全文、`url` 完整 query —— 展示截断只属于确认卡 UI，`remote-write-service.ts:108 PREVIEW_LIMIT=160`）、`grant_id`/`client_id` 原文（确认卡已用前 8 位短标识，`remote-write-service.ts:489-490`）、任何数据库路径、任何内部错误堆栈。

### 3.3 响应语义的六条硬保证（冻结）

| 保证 | 依据 |
|---|---|
| pending 不是 succeeded | 两个不同枚举值（`remote-write.ts:22-31`）；pending 期业务表零行（P2-B1 真机验收） |
| 创建 proposal 不是完成业务写入 | `propose()` 只 INSERT 行 + 内存 payload（`remote-write-service.ts:180-190`），不触 `TOOL_HANDLERS` |
| pending 不用错误状态模拟 | `ok:true` 包装（§3.1）；`isError` 仅用于真错误（§4.4） |
| 超时不会让客户端误以为写入成功 | TTL 到期后 `get_write_status` 返回 `expired`；confirm 侧到期即拒（`remote-write-service.ts:263-266`）——「超时」与「成功」在状态机上互斥 |
| 网络响应丢失不会自动触发第二次业务写入 | 第二次投递 = 新 delivery_id = 再次 propose = 又一张待确认卡（或 deduped 复用，§6.2）；**业务写入只被人手两次点击触发**，网络层重试永远到不了执行 |
| AI 不能凭「曾收到 pending」推断重启后仍会执行 | payload 仅内存（`remote-write-service.ts:57-58` 注释）；重启 → `recoverOnStartup` 全部置 `expired`（:213-223）→ `get_write_status` 如实返回 expired（§5.6） |

### 3.4 非 pending 的返回语义（冻结）

写入工具调用本身只有两种即时结果：**pending 响应**（§3.2）或**结构化错误**（`isError:true`，`okResult`/`errorResult` 包装）。错误码集合（进入 `structuredContent.error.code`，经既有错误映射，`handlers.ts`/`tool-executor.ts:84-93`）：

| 即时错误码 | 触发点 | 证据 | AI 应做什么 |
|---|---|---|---|
| `VALIDATION_ERROR` | Zod 失败（含 strict 化后的未知键） | `remote-write-service.ts:141-148` | 修正参数后重调；未创建任何状态 |
| `NOT_FOUND` | update_record 目标记录不存在 | `remote-write-service.ts:171-177` | 先 `get_record` 确认；未创建 |
| `PROPOSAL_CONFLICT` | 客户端自带 proposal_id 与既有行不匹配 | `remote-write-service.ts:164-166` | 停止重用该 id；未创建 |
| `OUTCOME_UNKNOWN` | 同范围既有 outcome_unknown（§6.3 冻结） | 本轮冻结；B2B-2 实现 | 先引导用户人工核实，不得重试 |
| `TOOL_NOT_ALLOWED` / `SCOPE_DENIED` / `GRANT_REVOKED` / `DEVICE_OFFLINE` 等 | 既有准入链（Cloud `dispatch-guard.ts:152-159, 143-145`；Desktop `request-handler.ts:225-254`） | 既有 | 依 retryable 位判断 |

**执行期终态**（用户确认之后才可能发生）一律通过 `get_write_status` 获知，见 §5.5；写入工具的即时响应里**永不**出现 `succeeded`。

### 3.5 `next_action` 冻结枚举

`confirm_in_desktop`（pending 唯一取值）。终态信息只经 `get_write_status` 传达，不在写入工具响应中预告。

---

## 4. get_write_status（冻结契约；本轮不注册）

### 4.1 工具名与参数

```jsonc
// 工具名: "get_write_status"；scope: "records:read"（复用，§5.7）
{ "type": "object", "properties": { "proposal_id": { "format": "uuid" } }, "required": ["proposal_id"], "additionalProperties": false }
```

- **只接受 `proposal_id`**；不接受调用者指定的 `grant_id / user_id / device_id`（strip/strict 规则同 §2.4）。
- 身份从已认证上下文取得：Cloud 侧 `authInfo.extra.grantId`（`handler.ts:32-51`，来自 JWT `sub` + Session 回查）；Desktop 侧 `grant.grantId`（`request-handler.ts:194-214` 已验证的 grant_ctx 指向的行）。

### 4.2 归属过滤（强制，fail-closed）

查询必须且只能在服务端拼接归属条件：`WHERE proposal_id = :input AND grant_id = :authenticatedGrantId`。

- **不属于当前授权范围的 proposal 统一返回 NOT_FOUND**——不区分「不存在」「存在但不是你的」，避免 proposal id 存在性探针（与 Cloud 对 grant id 的处理同型：`dispatch-guard.ts:134-137` 注释）。
- 不返回其他用户、其他 Grant、其他 OAuth Client 的任何状态信息（跨 grant 的行在 WHERE 处即被排除，不是返回后过滤）。
- 数据来源：**SQLite `mcp_write_operations` 表的真实持久状态**（`getProposal`，`mcp-write-operations.ts:147-154`，再叠加 grant_id 条件）——不依赖渲染层卡片是否显示（Renderer 的 `hidden` 集合是纯 UI 态，`RemoteWriteApproval.tsx:43`），不依赖内存 `payloads`。

### 4.3 完整状态枚举与外部可观察性（冻结）

8 态枚举 = `remote-write.ts:22-31` = 表 CHECK（`schema.ts:485-486` 注释）。**外部可观察性**来自代码事实：`confirm()` 是 better-sqlite3 同步事务路径，`pending_approval → approved → executing → succeeded/failed` 在一次同步调用内完成（`remote-write-service.ts:284-335` + `write-operation-runner.ts:75-135`），Node 单线程下另一个查询不可能插进中间；因此 `approved/executing` 只有在中断残留时才可被外部观察到。

| status | get_write_status 返回字段（冻结） | 外部何时可见 |
|---|---|---|
| `pending_approval` | `status, proposal_id, tool, created_at, expires_at`（ISO） | 常态：确认前 |
| `approved` | 同 pending（`expires_at` 仍在） | 罕见：上次 confirm 在 claim 前被 SIGKILL（P2-B2A §6 场景 2），重启扫描会将其过期（`EXPIRABLE_STATUSES` 含 approved，repo:57） |
| `executing` | 同 pending | **架构上不可观察**（同步事务内；better-sqlite3 单连接写锁 + 单线程）。若观察到即实现偏离设计，按 outcome_unknown 处理路径告警（repo:243-249 注释） |
| `succeeded` | `status, proposal_id, tool, entity_type, entity_id, finished_at`；**不含** result_digest 与任何正文 | 终态，永不因时间改写（repo:53-55 注释） |
| `rejected` | `status, proposal_id, tool, finished_at` | 用户拒绝（`rejectProposal`，repo:184-186） |
| `expired` | 同 rejected | TTL 到期 / 重启扫描 / confirm 时发现过期（`remote-write-service.ts:263-266`；runner:158-160） |
| `failed` | `status, proposal_id, tool, finished_at` + `error_code`（**依赖 B2B-2 新增 `last_error_code` 列**，见 D-2；落地前该字段缺省不返回） | 业务校验失败 / 执行异常（`failProposal`，repo:267-275） |
| `outcome_unknown` | `status, proposal_id, tool, finished_at` + 固定提示字段 `requires_manual_verification: true` | 启动扫描发现持久 executing（runner:162-166） |

**不返回**：`params_digest`、`result_digest`、`grant_id`/`client_id` 原文、任何写入参数与正文。

### 4.4 Desktop 重启语义（冻结）

pending proposal 的正文只存在内存（`payloads`，`remote-write-service.ts:57-58`），重启即不可执行：`recoverOnStartup()` 把全部 `pending_approval` 置 `expired`（:213-223），`payloads.clear()`。冻结保证：
- 重启后 `get_write_status(proposal_id)` 返回 **`expired`**（真实终态），**绝不**返回 pending_approval——不能让 AI 因为「曾收到 pending」就认为操作会在重启后继续执行或继续等待确认。
- AI 收到 `expired` 后的契约动作：向用户说明该请求已失效，如需写入须重新发起（新 propose，走完整确认）。
- 渲染层卡片消失与否不影响该语义（读库不读 UI）。

### 4.5 即时错误

`proposal_id` 非法 UUID → `VALIDATION_ERROR`；归属不匹配/不存在 → **工具结果 `NOT_FOUND`**（`isError:true`；不是 JSON-RPC error）。

---

## 5. 重复请求与去重语义（冻结）

### 5.1 六类场景（对照任务书）

| # | 场景 | 冻结语义 | 代码依据 |
|---|---|---|---|
| 1 | 同一 WSS delivery 重复投递 | 同 `delivery_id` 且 hash 一致 → ResultCache 回放（不重执行）；hash 不一致 → `PROTOCOL_VIOLATION`；inflight → `PROTOCOL_VIOLATION` | `request-handler.ts:269-333`（cacheKey=`grant_ctx+req.id`；done 分支 :293-325；inflight :273-291） |
| 2 | 同一 proposal 被重复确认 | 第一次 `succeeded`；此后 confirm → `replayed`（读回 entity，不执行 handler）；`approved→executing` 抢占 `changes=1` 是唯一执行入口 | `remote-write-service.ts:232-239`；repo :156-181, :193-202 |
| 3 | 同一 MCP 请求因 HTTP 响应丢失重新发起 | 新 HTTP 请求 → 新 delivery_id → 走 §5.2 受限去重；**无自动去重保证**（见 §5.5 保证边界） | `forwarder.ts:1077`；`handler.ts:180-191` |
| 4 | 相同参数在确认前再次调用 | §5.2 去重表：复用 pending 或允许新建（按既有状态） | 本轮冻结，B2B-2 实现 |
| 5 | 相同参数在成功后再次调用 | **允许新建独立提案**（用户可能真的要第二条同内容记录）；120s 内同 (grant,tool,digest) 已 succeeded → 确认卡 warning 提示，**不静默丢弃** | repo:316-343（「刻意不实现成去重」）+ `remote-write-service.ts:475-484` |
| 6 | 上次结果 outcome_unknown 后再次调用 | **拒绝新建**：`propose` 返回 `OUTCOME_UNKNOWN`，不创建提案、不建卡；AI 必须先引导用户人工核实真实业务结果 | 本轮冻结；现网 confirm 侧已有对应拒绝（`remote-write-service.ts:244-249`） |

### 5.2 pending digest 受限去重（冻结；B2B-2 实现）

**去重键（受限范围）**：`(grant_id, tool_name, params_digest)`，全部来自服务端可信上下文与解析后参数——`grant_id` 来自已回查 grant（不是客户端自报）；`params_digest = digestParams(parsed.data)`（`remote-write-service.ts:149-150`），基于 Zod strip 后的参数，canonicalJson 键序无关（`mcp-idempotency.ts:92-99`）。**不做全局 params_digest 去重**；**不跨用户/Grant/Client 共享**（grant_id 是键的一部分，且一个 grant 从属于唯一 user+client，归属由 Cloud 准入链保证，`dispatch-guard.ts:120-149`）。

**数组语义**：`tag_ids` 数组在 canonicalJson 中**保序**（repo:94 数组不排序）——`[a,b]` 与 `[b,a]` 是不同 digest、不同请求。冻结理由：digest 精确匹配最保守；标签顺序虽通常无业务差异，但「宁多一张卡、不静默合并」符合本任务书「不能静默丢弃新请求」的纪律。

**数据库字段核对**（任务书要求：缺少必要字段须先列差异）：去重所需 `(grant_id, tool_name, params_digest, status)` **全部已存在**（`schema.ts:480-486`），且已有可用索引 `mcp_write_ops_window_idx(grant_id, tool_name, params_digest, created_at)`（`schema.ts:497-502`）与 `mcp_write_ops_status_idx(status, updated_at)`（:503）。**无 schema 缺口**；不依赖任何客户端传入身份。B2B-2 只需新增一个 repo 查询函数（形如 `findActiveDuplicate(db, { grantId, toolName, paramsDigest })`），不改表。

**建议语义表冻结（propose 时对同键既有行的处理）**：

| 既有状态 | 新请求的处理 | `deduped` | 理由 |
|---|---|---|---|
| `pending_approval` | **复用**：返回既有 proposal（同 id、同 expires_at），不建第二张卡 | `true` | 同一可信身份+同内容的待确认请求就是同一逻辑操作；卡片风暴放大误点面积；AI 拿到的 proposal_id 可直接用于 get_write_status |
| `approved` | **复用**：返回既有行状态（deduped=true, status 由 get_write_status 兜底）；不创建第二个执行任务 | `true` | approved 意味着一次 confirm 已在推进或中断残留；再建无意义 |
| `succeeded` | **允许新建**独立提案；若 120s 窗口内则确认卡 warning | `false` | 用户有权再发一次相同写入；「已成功」不构成永久去重 |
| `rejected` | 允许新建 | `false` | 用户拒绝的是上一次；新请求仍需其重新确认 |
| `expired` | 允许新建 | `false` | 上一次已失效 |
| `failed` | 允许新建 + 确认卡 warning「上一次相同内容的尝试已失败」 | `false` | 无法区分失败类别（D-2 缺口）；重复写入风险由人工两步确认兜底；确定性业务失败多数在 propose/执行期就会复现并给出稳定错误码 |
| `outcome_unknown` | **拒绝**（`OUTCOME_UNKNOWN`），不创建 | — | 可能已写入；静默新建同内容提案可能造成重复写入；必须先人工核实 |

**AI 可见性**：`deduped: true` 时响应即为复用的既有 proposal（§3.2 字段），AI 明确知道「这次调用没有产生新的确认任务」——不静默、不丢弃。

### 5.3 outcome_unknown 的完整处理（冻结）

1. **产生**：仅启动扫描将持久 `executing` 置入（`runner.ts:162-166` + repo `markOutcomeUnknown` :250-258）；正常设计中该状态不可自然出现（事务内态，§4.3）。
2. **confirm 侧**：拒绝 `OUTCOME_UNKNOWN`，永不自动重试（`remote-write-service.ts:244-249`）。
3. **propose 侧**（本轮冻结新增）：同键拒绝新建（§5.2 表）。
4. **get_write_status**：返回 `requires_manual_verification: true`（§4.3）。
5. **解除**：仅人工核实数据库真实业务结果后，由用户/运维裁决（本轮不设计自动解除路径——「无法安全判断结果时优先阻止再次执行」是 P2-B2A §6 已冻结的原则）。

### 5.4 失败类别区分（设计缺口，D-2 闭环记录）

当前无法区分基础设施失败与确定性业务失败（库中无 error_code/failure_class，§1.2）。冻结的过渡行为（§5.2 表 failed 行）与永久行为（B2B-2 落地 `last_error_code` 后）：

- 确定性业务失败（`VALIDATION_ERROR` / `STALE_RECORD` / `MISSING_REFERENCE` / `NOT_FOUND`）：重试大概率同因失败——保持允许新建（AI 会拿到稳定错误码自行修正），warning 提示即可。
- 基础设施失败（`EXECUTION_FAILED` 等笼统码）：同样允许新建 + warning；收紧（如短窗拒绝）**不做**——它可能误伤合法重试，与「不能静默丢弃」冲突。
- 结论：**类别字段落地后语义不变**，仅 warning 文案可按类别细化。缺口本身记录为 D-2，不阻塞 B2B-2。

### 5.5 保证边界（冻结表述）

| 层 | 保证 | 不保证 |
|---|---|---|
| 同 proposal | `claimForExecution` 条件 UPDATE `changes=1` 是唯一执行入口；`succeeded` 后 confirm → `replayed`（repo:193-202；service:232-239） | — |
| 同 delivery | ResultCache 回放，hash 绑定（`request-handler.ts:269-325`） | 断线重连后缓存清空，重投即新请求（内存缓存） |
| 不同 MCP 调用 | 受限 pending 去重（§5.2）：同键 pending/approved 复用；其余允许新建 | **无自动去重**：succeeded/rejected/expired/failed 之后的同内容调用都是新提案 |
| 第三方客户端自动重试 | 网络重试永远只产生新的 pending（或 deduped 复用）；**业务写入只被人手两步确认触发** | 无稳定 L1 键（客户端不传、Cloud 每次新 delivery_id） |

**禁止使用 exactly-once 描述跨客户端能力**。准确表述：同一 proposal_id 恰好执行一次（可证明）；跨客户端「至多一次」由人工确认环节以流程方式保证；120s 窗口仅产出提示。

---

## 6. 最小 Scope 拟新增矩阵与身份约束（冻结，不实施）

### 6.1 拟新增（B2B-2/B2B-3 才动）

| 侧 | 文件（真实路径，含 D-1 修正） | 现值 | 拟新增 |
|---|---|---|---|
| Desktop scope 枚举 | `Desktop/src/shared/contracts/remote.ts:18-23 REMOTE_SCOPES` | 4 只读 | `records:create`、`records:update`、`tags:create` |
| Desktop scope 枚举 | `Desktop/src/shared/contracts/remote.ts`（`RemoteScope` 类型随上） | — | 同步 |
| Desktop 本地允许集 | `Desktop/src/main/remote/remote-policy.ts:32-37 LOCAL_ALLOWED_REMOTE_SCOPES` | 4 只读 | 同 3 个（`effectiveScopes` 交集自动生效） |
| Desktop 工具面 | `Desktop/src/shared/contracts/remote.ts:32-41 REMOTE_TOOLS` + `REMOTE_TOOL_SCOPES`（:45-54） | 8 只读 | + `create_record`/`update_record`/`create_tag`（scope 各自绑定）+ `get_write_status`（`records:read`） |
| Cloud scope 枚举 | `cloud/src/mcp-oauth/constants.ts:18-20 MCP_SCOPES`/`McpScope` | 4 只读 | 同 3 个 |
| Cloud 工具副本 | `cloud/src/mcp-http/tools.ts:55-130 REMOTE_TOOLS` | 8 只读 | + 4（写工具 `readOnlyHint:false`；get_write_status 只读） |
| Cloud 白名单下发 | `cloud/src/link/link-server.ts:889`（`allowed_tools: [...REMOTE_TOOLS]`，常量在 `link/schemas.ts:427` 注释「只能写死」） | 8 | + 4 |
| OAuth consent | `cloud/src/mcp-oauth/*` 授权页文案 | 只读表述 | 写权限需明确告知「每次写入需桌面端二次确认」 |

### 6.2 身份上下文充分性核对

| 检查 | 结论 | 证据 |
|---|---|---|
| Cloud 侧身份是否足够确定归属 | 足够：`authInfo.extra = { userId, sessionId, grantId, jti }` 全部来自验签 JWT + 实时回查（`handler.ts:22-51, :178`）；工具回调禁止读 Body 身份 | 已实现 |
| Desktop 侧身份是否足够 | 足够：req 帧无身份字段，`grant_ctx` → `InstalledGrant{ grantId, clientId, boundUserId, scopes, epoch }`（`grant-context.ts:28-47`）；`bound_user_id == boundUserId` 强校验（`request-handler.ts:216-223`） | 已实现 |
| 撤销状态源 | **缺口（已知）**：grantGuard 默认 `()=>true`（`remote-write-service.ts:128`）；Desktop 有 `revokedContexts`（按 grant_ctx，`remote-service.ts:777, :1342-1346`）但未与按 grantId 的 guard 连接 | **B2B-2 修改需求（本轮只记录）**：注入真实 guard——实现 `grantId → grant_ctx` 反查（遍历 `GrantContextState.grants`，Map 规模小）后查 `revokedContexts`；查不到 ctx 即 false（fail-closed）；默认值从 `()=>true` 改为 fail-closed 或在构造处强制要求显式传入 |

---

## 7. 授权与撤销的契约边界（冻结）

### 7.1 Cloud / Desktop 职责分工

| 职责 | 方 | 证据 |
|---|---|---|
| JWT 验签、Session/Grant **每请求实时回查** | Cloud | `mcp-http.ts:202-220`（注释「每次都查库，无进程缓存」） |
| 工具白名单 + scope 派发前判定 | Cloud | `dispatch-guard.ts:152-159` |
| resource 绑定、设备状态/凭据寿命 | Cloud | `dispatch-guard.ts:146-149, :162-192` |
| grant_ctx 引用有效性（内存、连接级、断线即清） | Desktop | `grant-context.ts:19-25`（三条硬规则） |
| bound_user 一致、allowed_tools 交集复核 | Desktop | `request-handler.ts:216-254` |
| 写入的最终授权（propose/confirm 时点） | Desktop grantGuard（B2B-2 接线） | `remote-write-service.ts:69-72, :276, :330` |

**冻结原则**：不能仅依赖 Cloud 入口的一次 Grant 校验——Cloud 每次派发实时查库（撤销下一个请求即生效）+ Desktop 提案层两道 grantGuard + grant_update 推送，三层缺一不可（P2-B2A §5.4 结论沿用，本轮逐条复核证据仍成立）。

### 7.2 八场景契约（每格标注当前实现状态）

| 场景 | 契约行为 | 实现状态 |
|---|---|---|
| 提交前 Grant 已撤销 | Cloud 实时查库 → `GRANT_REVOKED`，请求不到 Desktop，无提案 | 已实现（`dispatch-guard.ts:143-145`） |
| Proposal 创建后撤销 | grant_update(revoke) → `revokedContexts`；确认时 grantGuard=false → `GRANT_REVOKED`，提案 expired | grant_update 链已实现；**guard 接线 = B2B-2** |
| 用户确认前撤销 | 同上（confirm 第一道闸，`remote-write-service.ts:276-283`） | 判定点已测通（注入）；接线 = B2B-2 |
| 确认后、事务提交前撤销 | confirm 第二道闸（:329-333）→ `failProposal`；confirm 为同步事务路径，grant_update（事件回调）无法插入事务中间；事务内不再查 Cloud | 判定点已测通；竞态窗口由第二道闸覆盖（「撤销恰在 confirm 开始前到达」） |
| Device 断线 | 新请求 → `DEVICE_OFFLINE`（retryable），无提案 | 已实现（`forwarder.ts:972-975`） |
| Device 重连 | hello_ok 全量快照整体替换，已撤销 grant 不再安装；不在快照的旧 ctx 立即失效并清缓存 | 已实现（`grant-context.ts:65-87`；`link-server.ts:877-893`） |
| 用户切换账号 | `resetGrantContext`（epoch=-1、ready=false）；旧 grant ctx 全部失效 → guard=false → 旧提案确认被拒 | reset 已实现（`grant-context.ts:145-151`）；guard 接线 = B2B-2 |
| Proposal 归属与 Grant 不匹配 | propose 以服务端 grantId 落库；get_write_status WHERE 强制归属 → NOT_FOUND；confirm 侧 `runClaimedWriteOperation` 校验 grantId/toolName/paramsDigest 三匹配（`runner.ts:87-95` `grant_mismatch/tool_mismatch/params_mismatch`） | 执行侧已实现；查询侧 = B2B-2/B2B-4 |

### 7.3 fail-closed 契约

无法确定授权状态时（grant_ctx 查不到、guard 异常、`syncLag` 设备）：一律拒绝，不给 benefit of the doubt。既有实现：`syncLag` 整机停止路由（`forwarder.ts:786-801`）；grant_ctx 未知 → `GRANT_CONTEXT_INVALID`（`request-handler.ts:196-208`）。冻结新增：grantGuard 默认值改 fail-closed（§6.2）。

---

## 8. B2B-2（Desktop 接线）前置条件清单（冻结）

1. `request-handler.ts` 写工具分流：准入链（13 步）全部通过后、`executeTool` 之前按 `isRemoteWriteTool(req.tool)` 分流到 `propose({ grantId: grant.grantId, clientId: grant.clientId, toolName, params: req.arguments })`；`res.data` = §3.2 结构（epoch→ISO 转换在此处）；**ResultCache 不缓存 pending 响应**（每次投递允许产生新提案或 deduped 复用，缓存会让「新内容换进同 delivery」被旧响应回放——与 hash 校验互补但语义不同）。
2. grantGuard 真实接线（§6.2）：fail-closed。
3. pending 受限去重（§5.2）：新增 repo 查询 + propose 分支；`OUTCOME_UNKNOWN` 拒绝路径。
4. schema `.strict()` 化三工具（§2.4）+ Cloud 副本同步（此项同时服务 B2B-3，可在 B2B-2 先行落地 Desktop 侧）。
5. `last_error_code` 列（migration 22，D-2 闭环）：failed 时落稳定错误码；`get_write_status` 输出。
6. 单测/集成测试：分流（业务表 0 行）、去重表 7 行为、撤销拦截、重启 expired。

## 9. B2B-3（Cloud 开放）前置条件清单（冻结）

1. §6.1 全部矩阵项一次成批（Desktop 已安全是前提，顺序依据 P2-B2A §9）。
2. consent 文案：写权限告知 + 二次确认说明。
3. `tools/list` 回归：零写 scope 的 grant 不见写工具（SDK enabled 门，`handler.ts:230-233`）。
4. Staging 环境（**当前 BLOCKED**，P2-B2A §7）：独立 Cloud/DB/OAuth/账号，不得生产代测；staging 授权须在 staging 签发（resource 绑定，`dispatch-guard.ts:146-149`）。
5. 回滚方式：`allowed_tools` 恢复 8 个即整面关闭（单点开关，`link-server.ts:889`）。

---

## 10. NOT VERIFIED / BLOCKED 汇总

| 项 | 状态 | 说明 |
|---|---|---|
| Staging 环境 | **BLOCKED**（沿 P2-B2A §7） | B2B-3/B2B-7 前必须补齐 |
| 客户端对 pending 响应的实际理解与重试节奏 | NOT VERIFIED | 契约已冻结；真机校准属 P2-B3 |
| `deduped`/`OUTCOME_UNKNOWN`/`get_write_status` 均为冻结设计 | NOT RUN | B2B-2 实现后测试 |
| `last_error_code` 列 | 未创建（migration 22 待 B2B-2） | D-2 缺口 |
| Strict 化对现有 Local stdio 客户端的影响 | NOT VERIFIED | `.strict()` 改动共享 `TOOL_DEFINITIONS`，需核对 Local 现网调用是否携带额外键（B2B-2 前置核查项） |

---

## 11. Git 状态确认（收尾实测）

- HEAD `396a8817`、分支 `audit/remote-mcp-write-idempotency`，**无新 commit、无 push**。
- P2-B1.1 的 10 处已跟踪修改原样保留（`git diff --stat` = 10 files, +220/-4；`git diff --check` exit 0）。
- 未跟踪产物 20 项全部保留：P2-B1/P2-B2A 的 8 份文档、remote-write 源码目录、测试文件等（`git status --short` 实测）。
- 本轮唯一新增：`Desktop/docs/REMOTE_MCP_WRITE_P2B2B1_CONTRACT_FREEZE.md`（本文档）；未修改 §九禁止清单中任何文件；`git diff --name-only` 中无 `cloud/` 文件。
- 主工作区 `promo/mcp-directory-submission` 未触碰；worktree 未安装依赖、未软链主仓库 `node_modules`。

---

## 12. 修订记录（P2-B2B-4.1，2026-12-10）

> 本节是**追加**，不改写上面的原始冻结内容。原始条目保留，便于对照「当时冻结了什么」。

### 12.1 §5.7 / §7 的 `get_write_status` scope：`records:read` → `proposals:read`

原冻结把状态查询复用 `records:read`。实施阶段发现这与真实授权模型冲突：

- 写权限是**独立 scope**（`records:create` / `records:update` / `tags:create`），OAuth 授权时用户完全可以只勾写、不勾读；
- 只授写 scope 的客户端在写入后无法查询结果 → 工具对最主要的使用者失效；
- 若改成「任意写 scope 皆可查」（any-of），会破坏「一个工具一个 scope」的单值判定，需在路由 403、处理器 enabled、派发准入三处各自维护例外，反而扩大出错面。

**修订**：`get_write_status` 使用独立最小 scope **`proposals:read`**。

| 维度 | 取值 |
|---|---|
| 权限边界 | 只能读**当前 Grant 自己创建**的提案状态；归属不符与不存在统一 `NOT_FOUND` |
| 不含内容 | 不返回记录正文、`params`、`params_digest`、grant/client 原文 |
| 与写 Gate 的关系 | **不受**写 Gate / Kill Switch 影响（关闭新写后仍可查在途结果） |
| Consent | 单独一条：`Proposals Read — 查看写入请求状态`，中英文各一条文案 |
| 代价（如实记录） | 客户端需在授权时额外申请该 scope；已签发的写-only Grant 需重新同意后才能查询 |

### 12.2 §5.2 的响应字段扩充

`outcome_unknown` 与各终态增加三条安全语义（取值由真实持久化状态映射，见 4.1 报告 §7）：

```text
may_have_committed: boolean
retryable: boolean
next_action?: "confirm_in_desktop" | "verify_business_state"
```

`outcome_unknown` 恒为 `may_have_committed=true` / `retryable=false` / `next_action=verify_business_state`，与 P2-B2B-2.1 的写响应语义一致。

### 12.3 §5.6 的「统一 NOT_FOUND」

保持原约定，并补充实现层面的事实：`getStatus(proposalId, {grantId, clientId})` 同时比对 **grant 与 client**，两者任一不符都返回同一条 `NOT_FOUND`（`proposal not found`），不区分「不存在」与「不属于你」。

---

## 13. 修订记录（P2-B2B-4.2，2026-12-10）

> 本节同样是**追加**。上面原文保留，便于对照「当时冻结了什么、后来为什么改」。

### 13.1 §4 的状态表：`status` 改为**有效状态**（effective status）

原冻结把 `status` 直接等同于 SQLite 里的 `mcp_write_operations.status`。实现与真实验收都证明这不成立：

- 过期是**惰性物化**的：`pending_approval` 只有被「用户点确认」或「启动扫描」碰到才会写成 `expired`（`mcp-write-operations.ts` 的 `EXPIRABLE_STATUSES`）；
- 于是存在一个窗口：`expires_at` 已过、UI 按钮已 `disabled`、确认一定被拒，但库里的行仍是 `pending_approval`；
- 在这个窗口里 `get_write_status` 若照抄库值，就会对 AI 声称「待确认，请去桌面确认」——这是**误导性**结果，比不给结果更糟。

**修订**：`get_write_status` 的 `status` 一律表示**有效状态**，判定与 UI、Confirm Handler 用同一个边界：

```text
persisted in {pending_approval, approved} 且 expires_at <= now  →  status = "expired"
其余情况                                                      →  status = persisted_status
```

响应字段随之固定：惰性过期分支只给 `created_at` / `expires_at` / `may_have_committed=false` / `retryable=true`，**不给 `finished_at`**（库里的 `updated_at` 还是创建时间，写上去就是假时间），也不给 `next_action`（没有任何可做的下一步）。

查询仍然**零写入**：不改库、不物化、不产生副作用。`persisted_status` 与 `effective_status` 的时间差是设计的一部分，写在此处与报告里，不再靠推断。

### 13.2 §5.2 的确认侧：TTL 对残留 `approved` 同样生效

原设计里 `approved` 只在同步事务内瞬时存在，所以确认侧只校验了 `pending_approval` 的 `expires_at`。但事务回滚（业务抛错、进程中断）会留下持久的 `approved` 行。这类行若不受 TTL 约束，就出现「一条重启前批准的提案，可以在任意长的将来被执行」，与 UI（按 `expires_at` 禁用）和状态查询（按 `expires_at` 报 `expired`）互相矛盾。

**修订**：确认侧对 `pending_approval` 与 `approved` **都**校验 `expires_at`，过期即 `expireProposal` + 拒绝 `EXPIRED`，不调用任何 Application Service。

### 13.3 §4.3 的响应字段：新增 `result_kind`（仅 `create_tag`）

`create_tag` 命中同名标签时复用既有标签——这是产品既有语义，但 `succeeded + entity_id` 让 AI 无法区分「我新建了一个标签」与「我指向了一个本来就有的标签」。

**修订**：`succeeded` 增加可选字段

```text
result_kind?: "created" | "existing_reused"
```

- 取值来自**业务层真实判定**（仓储查到既有行的那一刻），不做 `entity_id` 是否已存在之类的事后推断；
- 只有具备该概念的工具才给值（当前仅 `create_tag`），其余工具**不出现该字段**，不伪造枚举；
- 不新增字段到 `denied` / `expired` / `failed` 等未执行状态；
- 旧客户端忽略未知字段即可，无需版本协商。

### 13.4 §2.4 / §4.3 的未知参数：改判为「入口剥离」，原文「显式拒绝」作废

原冻结（§2.4 第 147 行）要求三个写工具改 `.strict()`，「未知键报错而非静默剥离」。**实际行为不是这样，且本阶段决定保留实际行为**：

| 层 | 实际行为 | 原因 |
|---|---|---|
| Cloud MCP 入口 | `z.object({...})` 默认 **strip** | MCP SDK 在调用 handler 前先用工具 schema 解析 `arguments`；未知键在这一步被丢弃，**到不了** handler |
| Cloud → WSS | 只转发 `parsed.data` | 剥离后的参数才进指令，`grant_id`/`user_id` 不可能出现在线路上 |
| Desktop 请求处理 | `REMOTE_WRITE_STRICT_INPUTS[tool].safeParse`（`.strict()`） | 对**非 MCP** 路径与类型错误仍然生效；但「未知键」在 MCP 链路上不可达，因为上游已经剥完 |
| 身份来源 | `authInfo` → grant → `grant_id` / `client_id` / `user_id` | 与 arguments 完全无关 |
| 参数摘要 | `digestParams(parsed.data)` | 剥离后的对象，未知键不进摘要、不进 payloads、不进 handler |

**为什么保留 strip 而不是改成 strict**：改成 strict 会同时动 Cloud 三处 schema 与「Cloud/Desktop schema 逐字段一致」的既有测试，并把一条已经在真实 Staging 上验证过的链路重新打开；而 strip 与 strict 在**安全上等价**——被剥离的字段本就无法影响身份、归属、摘要或执行。安全性来自「身份不从参数来」，不来自「参数多一个键就报错」。

**如实记录一处遗留不一致**：`additionalProperties: false` 仍会出现在 `z.toJSONSchema()` 的输出里（Zod 对 object 恒发该键），即**对外宣告的 JSON Schema 比运行时行为更严**。客户端按 schema 校验不会出问题；但不要据此认为服务端会拒绝未知键。统一到 strict 属于后续独立变更，不在本阶段做。

**对未来工具的统一要求**：

1. 身份（grant / user / device / client）**只能**来自认证上下文，任何工具都不得接受同名参数；
2. `params_digest` 必须基于**解析后**的参数计算，未知键永不参与；
3. Cloud 若选择 strip，必须在工具描述里不承诺「未知键报错」；
4. 新增结果字段必须是「有则给、无则不给」，不得用 `null` 或默认值伪装结论。

---

## 14. 修订记录（P2-B2B-4.3，2026-12-10）

> 追加章节，原文保持不变。

### 14.1 `update_record.expected_updated_at`：必填 → **可选且废弃**

P2-B2B-3.3B.3 的真实验收暴露了一个可用性缺口：`expected_updated_at` 只能从 `get_record` 读，而 `get_record` 需要 `records:read`；只授 `records:update` 的最小 Grant 因此**构造不出一次合法调用**。

**修订**：版本号改由 Desktop 在**提案创建时**自己读本机 SQLite 得到，调用方不再需要（也不该）提供。

| 维度 | 旧 | 新 |
|---|---|---|
| Schema | `expected_updated_at: number`（必填） | `expected_updated_at?: number`（可选、废弃） |
| 快照来源 | 调用方 | **Desktop 读 `records.updated_at`**（建提案时一次只读） |
| 调用方伪造 | 直接决定乐观锁 | **被覆盖**，不进快照、不进摘要、不进锁 |
| 所需 scope | 实际隐含 `records:read` | 仅 `records:update`（**未新增任何 scope**） |
| 存在性检查 | 建提案前（P2-B2B-3.3B.3 已有） | 同一处，与取版本合并为一次读取 |

保留字段只为兼容：旧客户端继续传不会报错，但传什么都不影响行为——`.strict()` 也不会因此拒掉它。

### 14.2 快照进入 `params_digest`

快照与其余参数一起参与 `digestParams()`，因此去重键变成「同一 record + 同一 patch + **同一版本**」：

- 版本未变时的重复请求 → 命中同一条活动提案（`deduped: true`）；
- 记录被改过之后再发同样 patch → **新提案**（旧提案的快照已陈旧，复用只会让用户在确认时撞 `STALE_RECORD`）。

这条改变让「`deduped`」不再只是「参数相同」，而是「参数相同且基线相同」——更接近调用方真正想要的语义。

### 14.3 乐观锁没有取消

`updateForMcp` 仍在事务内重新读取记录、与快照精确比较（`current.updatedAt !== expected_updated_at → STALE_RECORD`），比较与更新同在 `BEGIN IMMEDIATE` 里。改变的只是**快照的来源**，不是校验的存在与否，也不是校验的时机。

### 14.4 §4.3 之外新增：失败终态必须离开「待确认」

原契约只规定 `get_write_status` 的状态语义，没说 UI。实际后果是：确认被 `STALE_RECORD` 拒绝后，库里的行已是 `failed`，卡片却仍在倒计时、仍可点「确认写入」。

**修订（UI 契约）**：

1. `failed` / `outcome_unknown` 是终态，**不得**再呈现任何确认控件或剩余时间；
2. 渲染层通过新增的**只读** IPC `remote-write:list-recent` 获取近期失败摘要（`RemoteWriteFinishedNotice`，不含参数与正文），据此渲染终态卡；
3. 该摘要同时用于**重载恢复**：`list()` 只返回 `pending_approval`，不能用「列表里没了」代替终态展示——那正是原缺陷的成因；
4. 摘要只取 `failed` / `outcome_unknown`，不含 `expired`：自然过期与策略失效有各自的展示路径，且启动扫描会把历史 pending 一次性置为 `expired`，一并列出会让每次开应用弹一叠过期卡。

---

## 15. 修订记录（P2-B2B-4.4，2026-12-10）

> 追加章节，原文保持不变。本轮**只改表现层**：数据库状态机、TTL、Gate、Scope、Application Service 一律未动。

### 15.1 卡片表现态：一个判据，而不是散落在 JSX 里的条件

原实现里「能不能点」由三处各自判断：`terminal`（有没有失败摘要）、`invalidated[id]`（有没有失效事件）、`isExpired(expiresAt)`。倒计时与页脚各读其中一部分，于是出现「已失效的卡片还在显示剩余 01:39」。

**修订**：渲染层统一用纯函数 `proposalCardState()` 得到一个表现态，取值：

```text
actionable | expired | invalidated | failed | outcome_unknown | in_progress | succeeded | rejected
```

判定顺序（顺序即语义）：

1. `outcome_unknown` 摘要 → `outcome_unknown`
2. `failed` 摘要 → `failed`
3. 摘要或实时事件带失效原因 → `invalidated`
4. 摘要为 `expired` → `expired`
5. 持久化状态 `succeeded` / `rejected` / `failed` / `outcome_unknown` / `approved` / `executing` / `expired` → 各自映射
6. `expires_at <= now` → `expired`
7. 其余 → `actionable`

**只有 `actionable` 允许出现倒计时与确认按钮**，也只有它计入待确认数量。失败/未知结论压过后来才到的失效事件——不能把「可能已写入」改口成「没有写入」。

### 15.2 待确认数量：`visible.length - 1` → `countActionable`

原实现数的是「可见卡片数减一」，把失效/失败/过期的卡也算进去了。修订后只数 `actionable`，且数量在可操作卡与终态卡上都展示（终态卡上显示的是「后面还有几条可操作」），为 0 时整行隐藏。

### 15.3 重载恢复：`listRecent` 纳入「带原因的 expired」

P2-B2B-4.3 的 `listRecent` 只返回 `failed` / `outcome_unknown`，于是 Grant Revoke / Kill Switch 之后重载界面，卡片会**直接消失**（`list()` 只返回 pending）。这与「失败/失效必须可见」相矛盾。

**修订**：`listFinishedProposals` 同时返回 `status='expired' AND invalidation_reason IS NOT NULL` 的行。自然过期（reason 为 null，含启动扫描写入的行）仍不返回——那类卡片不承载「为什么」，一并列出只会在每次启动时弹一叠。

重载后的原因文案从摘要里的 `invalidationReason` 取，不再依赖内存中的事件表。
