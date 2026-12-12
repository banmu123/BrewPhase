# BrewPhase Remote MCP — P2-B2A Remote Write Protocol Audit & Design Freeze

- 日期：2026-12-10（GMT+8）
- 工作区：`/tmp/bp-audit`（worktree）
- 分支：`audit/remote-mcp-write-idempotency`，HEAD `396a8817c0628b09e2935cd19c8fcdcc8be222ac`
- 主工作区：`/Users/banmu/Brew/BrewPhase` @ `promo/mcp-directory-submission` @ `5a53721b`（未触碰）
- 性质：**只做架构审计、协议设计与测试环境核查。不实施远程写入，不开放任何生产写权限，不部署 Cloud。**
- commit / push：**无**
- 本文档是唯一新增交付文件；P2-B1.1 报告未被覆盖或重写。

---

## 终态声明

```text
P2-B2B IMPLEMENTATION: NOT STARTED
REMOTE WRITE PERMISSION: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

- `REMOTE_TOOLS`（Desktop `src/shared/contracts/remote.ts:32`）仍为 8 个只读工具。
- `REMOTE_SCOPES`（`remote.ts:18`）仍为 4 个只读 scope。
- `cloud/src/mcp-oauth/constants.ts:18` `MCP_SCOPES` 仍为 4 个只读 scope。
- Cloud `allowed_tools`（`cloud/src/link/link-server.ts:889`，来自 `link/schemas.ts:427`）仍为写死的 8 个。
- `git diff --name-only` 中无 `cloud/` 文件（见 §14）。

---

## 0. 工作区保护基线（开始前实测记录）

| 项 | 值 |
|---|---|
| pwd | `/tmp/bp-audit` |
| branch | `audit/remote-mcp-write-idempotency` |
| HEAD | `396a8817c0628b09e2935cd19c8fcdcc8be222ac` |
| `git status --short` | 10 个已跟踪文件修改 + 19 项未跟踪（P2-B1.1 全部产物，完好） |
| `git diff --stat` | 10 files changed, 220 insertions(+), 4 deletions(-) |
| `git diff --check` | exit 0（无空白错误） |
| `git worktree list` | 主仓库 `promo/mcp-directory-submission` @ `5a53721b`；本 worktree @ `396a8817`；`/Users/banmu/r2k6-build-wt` @ `8b5b914c`（detached，未触碰） |

P2-B1.1 修改仍处于**未提交**状态，本轮全部保留，未 reset / clean / stash / checkout。
当前 worktree **没有 `node_modules`**（P2-B1.1 §12 决议），本轮未做任何依赖安装，未软链主仓库。

---

## 1. 当前真实架构与调用链（源代码证据）

### 1.1 全链路图（逐段标注真实文件:行号）

```text
Remote MCP Client (Claude / Grok / ChatGPT)
    │  POST /mcp (Streamable HTTP, JSON-RPC)
    ▼
cloud/src/routes/mcp-http.ts:163-232        入口八步（限流→413→408→Host→Origin→Bearer→回查→scope 预检→SDK）
    ▼
cloud/src/mcp-http/handler.ts:116-202       registerRemoteTool：scope 复核 → link 缺失 fail-closed → dispatchToolCall
    │  authInfo.extra = { userId(JWT sub), sessionId, grantId, jti }（handler.ts:22-51）
    ▼
cloud/src/link/forwarder.ts:937-1173        dispatchToolCall 八步（见 §1.4）
    │  WSS req 帧（grant_ctx 引用授权，帧内无身份字段）
    ▼
Desktop/src/main/remote/… (link-client.ts 接帧)
    ▼
Desktop/src/main/remote/request-handler.ts:122-417   handle() 13 步准入 → executeTool
    ▼
（写工具则改走，P2-B2B-3 接线，当前未接）
Desktop/src/main/application/remote-write/remote-write-service.ts:135  propose()
    ▼
Desktop/src/main/database/repositories/mcp-write-operations.ts   SQLite mcp_write_operations (pending_approval)
    ▼
Renderer/src/features/remote-write/RemoteWriteApproval.tsx   两步确认卡
    ▼
remote-write-service.ts:227 confirm() → mcp-tools/write-operation-runner.ts:75 runClaimedWriteOperation
    ▼
BEGIN IMMEDIATE 事务：claim → TOOL_HANDLERS[tool] → markSucceeded → COMMIT
```

### 1.2 任务书十问逐项回答

**问 1：Cloud 当前如何解析 MCP tool call？**

`cloud/src/routes/mcp-http.ts:163-232`：POST `/mcp` 依次做①独立限流桶 `mcp-http`（:142-149）②Content-Length>256KiB→413（:172）③有界流式读取（硬上限 256KiB + 15s 总时限→413/408/400，:176-192）④Host 守卫（:195）⑤Origin 守卫（:199）⑥Bearer 验签 + Session/Grant **每次实时查库**（:202-220）⑦`tools/call` scope 预检——解析有界正文，batch 每个元素都查，缺哪个 scope 报哪个（`missingScopeFromBoundedBody` :67-90，:222-226）⑧用有界正文重建 Request 交给 SDK（:229-231）。
协议层全部由 SDK 产出：`createMcpHandler(factory, { legacy: "stateless" })`（`mcp-http/handler.ts:211-243`），双时代 2026-07-28 / 2025-06-18·25，`-32020/-32022/-32601/-32700`、405、202 均 SDK 负责，**Cloud 不手写 transport、不生成 Mcp-Session-Id**。

**问 2：Cloud 如何验证 tool、scope、grant 和 client？**

四层：
1. 路由层 scope 预检（`mcp-http.ts:222-226`，403 insufficient_scope）。
2. SDK 工具注册层的 scope 防御复核——8 个工具全部注册、按 effective scope 置 `enabled`，`tools/call` 对 disabled 工具是 SDK 二次防线（`handler.ts:221-233`）；回调内再查一次 `effective.has(tool.scope)`，缺则 `SCOPE_DENIED`，**不发网络不查库**（`handler.ts:146-156`）。
3. 派发前数据库准入 `admitDispatch`（`cloud/src/link/dispatch-guard.ts:98-199`）：连接归属（:107）→ rotating（:115）→ grant 存在/归属/未撤销/resource 匹配（:120-149）→ 工具白名单 `isRemoteTool` + scope（:152-159）→ 设备存在/归属/状态/token 寿命（:162-192）。三身份一致性 ST-1：`认证用户 == mcp_grants.user_id == mcp_devices.user_id`（:22-28）。
4. 身份来源唯一：`userId` 只来自验签 JWT `sub`，`grantId` 只来自已回查 Session（`handler.ts:178, 22-25`），**绝不读 Body 或 arguments 里的身份字段**。

**问 3：WSS 请求如何关联 Desktop Device？**

- 连接：`registry.lookupByUser(userId)` 找当前用户的唯一活跃连接（`forwarder.ts:949`）；单设备模型，轮换中连接返回 `DEVICE_UNAUTHORIZED`（:955-958）。
- 授权上下文：`grant_ctx` **必须由 Cloud 自己映射**——`conn.byGrantId.get(input.grantId)`（:1011），不接受调用方指定；`req` 帧里没有 `user_id/grant_id/client_id/scopes`，身份只在 `grant_ctx` 指向的上下文里（`link/schemas.ts:467-478` ReqFrame 注释）。
- grant 未装 / 未确认 / epoch 过期 → `GRANT_CONTEXT_INVALID`（:1013-1024）。

**问 4：Desktop 当前如何接收和分发 Remote 请求？**

`link-client.ts` 收 `onFrame`（:44, :192）→ `remote-service.ts:1147` 按 `type` 分发（`grant_update` → `applyGrantUpdate`；`req` → `request-handler`）。`request-handler.ts:122-417` 的 `handle()` 顺序固定不可调换（:14-33 注释）：开关→draining→deadline（epoch 一次换算 monotonic，:170-192）→grant_ctx 已知/未撤销（:194-214）→`bound_user_id == boundUserId`（:216-223）→tool∈REMOTE_TOOLS→scope→allowed_tools 交集（:225-254，三层顺序保证错误码精度）→`request_hash` 内容指纹**每次都验**（:256-267）→ResultCache（键=`grant_ctx+delivery_id`，:269-333；inflight 拒绝、done 且 hash 一致才回放）→`executeTool`（:343-348，**不传 replay 钩子**）→审计单出口（:381-404）→`res`；执行完成已过 deadline 则丢结果不缓存不发 `res`（:351-369）。

**问 5：Desktop 当前 8 个只读工具如何执行？**

`executeTool`（`tool-executor.ts:97-200`）五步：工具名∈`TOOL_DEFINITIONS`→`definition.scope ∈ scopes`→Zod `safeParse`（唯一一次解析）→replay 钩子（Remote 不传）→`TOOL_HANDLERS[tool]`。8 个 Remote 工具对应 `handlers.ts:52-147`，全部同步、读 `services.records/coffee/canvas` 的 `*ForMcp` 方法。执行身份：`context = { channel:'remote', actor:{ kind:'remote_grant', clientId: grant.clientId, grantCtx } }`（`request-handler.ts:338-341`），clientId 来自**已回查通过**的 grant，绝不从 `req.arguments` 构造。

**问 6：Remote 写工具如果进入 Desktop，应该在哪一层调用 propose()？**

在 `request-handler.ts` 的准入链**之后、executeTool 之前**（第 9 步 request_hash 校验之后、第 10 步缓存之前）按 `isRemoteWriteTool(req.tool)` 分流：写工具不走 `executeTool`（它会直接调 `TOOL_HANDLERS.create_record` 落库），改调 `RemoteWriteService.propose({ grantId: grant.grantId, clientId: grant.clientId, toolName: req.tool, params: req.arguments })`，把 proposal 视图作为 `res.data` 返回。理由：`handle()` 的 13 步已经完成了 grant_ctx、bound_user、scope、allowed_tools、request_hash 全部验证，此处身份事实最完整；而 `executeTool` 的第 5 步是无事务直接执行，不能让写工具进入。**当前代码尚无此分支**——这是 P2-B2B-3 的接线点，也是本轮最重要的「未接线」事实。

**问 7：当前 grantGuard 是否已有可用于生产链路的真实授权状态来源？**

**没有。** `remote-write-service.ts:128`：`this.grantGuard = options.grantGuard ?? (() => true)`——默认放行；`:69-72` 注释明确「生产接线在 P2-B（Cloud 是授权权威，Desktop 目前没有本地撤销状态源）」。P2-A/P2-B1 的全部测试都是**注入** guard 后测通判定点。Desktop 确实存在一个撤销状态源：`remote-service.ts:777` `isGrantRevoked: (ctx) => revokedContexts.has(ctx)`（由 `grant_update op:"revoke"` 喂入，:1342-1346）——但它**按 grant_ctx 键**，而 `RemoteWriteGrantGuard` 的签名是 `(grantId: string) => boolean`（按 grant_id），且两者没有任何连接。**不得把 P2-A 内部服务测试的注入描述为生产链路已接通。** 接线设计见 §7.3。

**问 8：Grant 在提案创建后被撤销，Desktop 是否能够及时发现？**

取决于撤销时 Desktop 是否在线：
- 在线：Cloud `revokeInstalled`（`forwarder.ts:745-803`）删映射 → `rejectByGrantCtx(GRANT_REVOKED)` 结算在途请求 → `bumpGrantEpoch` → 发 `grant_update op:"revoke"` 并等 ack（超时 3s，`grant-sync.ts:216-221`）→ 失败置 `syncLag` 整机 fail-closed（:786-801）。Desktop 收到后 `revokedContexts.add(grant_ctx)`（`remote-service.ts:1342-1346`）并清该 ctx 缓存（:1193）。**但提案层不会自动感知**：`mcp_write_operations` 行不会因 grant_update 被动更新，要等用户点「确认写入」时 `grantGuard` 拦截（`remote-write-service.ts:276, :330` 两道闸）——当前 guard 默认放行，所以**现在**提案创建后撤销不会被提案层发现。接线后（§7.3）可以。
- 离线：Cloud `revokeGrantFromOnlineDevice` 返回 `skipped_offline`（`grant-sync.ts:179`），不伪造送达；Desktop 重连时 `hello_ok` 全量快照（`link-server.ts:877-893`）只含数据库中的活跃 grants，已撤销 grant 不再安装。

**问 9：Grant 在用户点击确认前被撤销，如何保证不会执行？**

设计上的保证点已存在、生产接线缺失：
- `confirm()` 内有两道 grantGuard：待确认状态检查（`remote-write-service.ts:276-283`，失败则 `expireProposal` + `GRANT_REVOKED`）与确认和执行之间（:329-333，失败则 `failProposal` + `GRANT_REVOKED`）。
- 接线后语义：grant 撤销 → `revokedContexts` 含该 grant 的 ctx → grantGuard 查 grantId→ctx 映射返回 false → 确认被拒、提案置 `expired`/`failed`，业务表零行。
- 补充事实：`confirm()` 是 better-sqlite3 **同步**事务路径，Node 单线程下 `grant_update` 的处理（WSS 事件回调）不可能插进确认与执行之间——第二道闸处理的是「撤销恰在 confirm 开始前到达」的窗口；事务内不再查 Cloud。

**问 10：Cloud、WSS、Desktop 的超时、断线、重连和错误传播机制分别是什么？**

| 层 | 机制 | 证据 |
|---|---|---|
| Cloud 工具预算 | `REMOTE_TOOL_BUDGET_MS = 15_000`，`REMOTE_HARD_DEADLINE_MS = 30_000`（三项取小，30s 是**协议事实**不可调大），clientDeadline 只是外部提示且被 clamp | `link/schemas.ts:76,79`；`forwarder.ts:1297-1332` |
| Cloud 排队 | 2s 排队预算；`max_inflight`（hello_ok 下发）；超预算 `DEVICE_BUSY` | `forwarder.ts:1026-1050` |
| Cloud 超时收敛 | sweep：deadline 到 → 结算 `REQUEST_TIMEOUT` + 对已发帧发 `cancel reason=gateway_timeout`；grant ack 超时（3s）→ `syncLag` fail-closed | `forwarder.ts:1177-1218` |
| Cloud HTTP 面 | body 15s 总时限、256KiB；无 SSE GET（405）、无会话（stateless）——**服务器无法主动向 MCP 客户端推送任何中间状态** | `mcp-http.ts:34-36, :166-168`；`handler.ts:211-243` |
| WSS 握手 | 设备行锁内重新验证 token_hash/status/token_expires_at，bind 在事务内（COMMIT 是线性化点） | `link/admission.ts:88-133` |
| Desktop deadline | `deadline_ms` epoch 一次换算 monotonic；到期丢结果、占位也丢、不发 res、记 `REQUEST_TIMEOUT` 审计 | `request-handler.ts:62, :170-192, :351-369` |
| Desktop 断线 | `resetGrantContext`（内存表清空，epoch=-1，ready=false）；`revokedContexts.clear()`；draining 期间 `DEVICE_BUSY` | `grant-context.ts:145-151`；`remote-service.ts:932/967`；`request-handler.ts:166-168` |
| Desktop 重连 | 重握手 → `hello_ok` 全量快照整体替换（原子，失败不改状态）；不在快照的旧 ctx 立即失效并清缓存 | `grant-context.ts:65-87`；`link-server.ts:877-893` |
| Desktop 重连分类 | `classifyClose`：`no-reconnect` / `reauth` / `retry`（4005 等关闭码分类） | `link-client.ts:229` |
| 错误传播 | 业务失败→`isError:true` 工具结果（不改变 HTTP 状态）；`INTERNAL_ERROR` 一律换通用文案，原文只进本地日志；Remote 审计 `idempotencyKey: null` | `handler.ts:82-99`；`request-handler.ts:426-436, :449-474` |

---

## 2. 三个写工具：Schema 与权限矩阵（冻结范围）

**范围冻结**：第一阶段只考虑 `create_record` / `update_record` / `create_tag`。必须沿用现有 Local Application Service 与 `TOOL_HANDLERS`，不复制业务规则——这一约束已由 P2-A 实现验证：`remote-write-service.ts:429-449 runHandler` 直接调 `TOOL_HANDLERS[toolName]`（:444），URL 规范化、标签归属、载体规则、乐观锁全部复用既有实现。

### 2.1 参数 Schema（权威来源：`Desktop/src/shared/mcp/tool-schemas.ts:69-110`）

**create_record**（scope `records:create`，`write: true`）

```ts
input: z.object({
  carrier: z.enum(['link', 'text']),
  title: z.string().max(500).optional(),
  note: z.string().max(20_000).optional(),
  url: z.string().max(2_000).optional(),        // carrier=link 必填 http(s)（服务端校验）
  tag_ids: z.array(uuid).max(20).optional(),
  idempotency_key: idempotencyKey               // Remote 链路当前无人填充，见 §6.4
})
```

**update_record**（scope `records:update`，`write: true`）

```ts
input: z.object({
  record_id: uuid,
  expected_updated_at: z.number().int(),        // 乐观锁；不匹配 → STALE_RECORD
  patch: z.object({
    title: z.string().max(500).optional(),      // 空串清空
    note: z.string().max(20_000).optional(),
    url: z.string().max(2_000).optional(),
    tag_ids: z.array(uuid).max(20).optional()   // 全量替换标签集
  }).refine(v => Object.keys(v).length > 0)
})
```

**create_tag**（scope `tags:create`，`write: true`）

```ts
input: z.object({ name: z.string().trim().min(1).max(40) })   // 同名已有 → 返回既有，不重复
```

### 2.2 生命周期矩阵

| 维度 | create_record | update_record | create_tag |
|---|---|---|---|
| 工具名称 | `create_record` | `update_record` | `create_tag` |
| 参数 Schema | 见 §2.1 | 见 §2.1 | 见 §2.1 |
| 写入目标 | `records` 表一行（载体 link/text；媒体上传 V1 不支持） | `records` 表既有行（不能改 carrier/媒体） | `tags` 表一行（同名幂等返回） |
| Scope（从现有命名约定推导） | `records:create` | `records:update` | `tags:create` |
| 授权条件 | Cloud：JWT sub + Grant 实时回查 + `admitDispatch` 三身份 + scope；Desktop：grant_ctx 有效 + bound_user 一致 + grantGuard（接线后） | 同左，另加 `record_id` 存在性检查（propose 时，`remote-write-service.ts:171-177`） | 同 create_record 左列 |
| Proposal | `propose()` → `pending_approval`，TTL 120s，正文只在内存 `payloads`，库中只存 `params_digest` | 同左 | 同左 |
| Confirmation | 渲染层两步确认（复核态 → 「确认写入」）；判定权在 `reduceApproval` 纯函数 | 同左，卡上展示 patch 前后对比（`describe` :532-576） | 同左，卡上展示标签名 |
| Idempotency | 同 proposalId 幂等（grant+client+tool+digest 全同 → `deduped`，:155-168）；执行层 `claimForExecution` 条件 UPDATE `changes=1`；跨客户端无稳定键（§6） | 同左；另有 STALE→`already_applied` 判定（`isUpdatePatchApplied` :610-642，只回答「现在是这个样子」，不回答「是不是这次写的」） | 同左；业务层同名返回既有 tag 是天然幂等 |
| Failure | 失败状态与恢复：`VALIDATION_ERROR`（终态 failed）/`MISSING_REFERENCE`（终态 failed）/`EXECUTION_FAILED`（终态 failed）/`STALE_RECORD`（终态 failed，AI 重读后重新发起）/事务内异常→回滚到 `approved` 可重新确认/重启→payload 丢→`expired` | 同左 | 同左 |

### 2.3 Scope 命名推导依据

现有约定是 `<资源>:<动作>`（`records:read` / `tags:read` / `coffee:read` / `canvas:read`，Desktop `remote.ts:18`、Cloud `constants.ts:18`）。Desktop 权威工具表 `tool-schemas.ts` 已经给三个写工具定义了 `scope: 'records:create' / 'records:update' / 'tags:create'`（:70, :86, :106）——**这不是新造的名字**，是与 Local stdio 面共享的既有命名。Cloud 侧 `McpScope` 联合类型尚未包含它们，拟修改矩阵见 §12 B2B-1。

### 2.4 拟修改矩阵（只输出，不实施）

| 文件 | 现状 | 拟修改（P2-B2B 才动） |
|---|---|---|
| `Desktop/src/shared/contracts/remote.ts:18 REMOTE_SCOPES` | 4 只读 | + `records:create`, `records:update`, `tags:create` |
| `Desktop/src/shared/contracts/remote.ts:32 REMOTE_TOOLS` | 8 只读 | + `create_record`, `update_record`, `create_tag` |
| `Desktop LOCAL_ALLOWED_REMOTE_SCOPES` | 4 只读 | + 3 写 scope |
| `cloud/src/mcp-oauth/constants.ts:18 MCP_SCOPES` | 4 只读 | + 3 写 scope |
| `cloud/src/link/link-server.ts:889`（`allowed_tools`） | 8 只读 | + 3 写工具 |
| `cloud/src/mcp-http/tools.ts:55 REMOTE_TOOLS` | 8 只读定义 | + 3 写工具（`annotations.readOnlyHint: false`，写工具单独标注「需用户在 Desktop 确认」描述） |
| OAuth consent 文案 | 只读描述 | 增加「AI 可以请求写入，每次写入都需你在桌面端二次确认」描述 |

修改后的 `tools/list` 行为：SDK 按 effective scope 置 `enabled`（`handler.ts:230-233`），零写 scope 的 grant 看不到写工具——存量客户端体验不变。

---

## 3. MCP 人工确认请求响应语义（本阶段核心设计）

### 3.1 协议事实（决定方案选择的硬约束）

| # | 事实 | 证据 |
|---|---|---|
| F1 | Cloud `/mcp` 是 **stateless** Streamable HTTP：GET/DELETE 恒 405、不生成 `Mcp-Session-Id`、无 SSE 下行通道 → **服务器无法向客户端主动推送任何消息** | `mcp-http/handler.ts:211-243`（`legacy: "stateless"`）、`mcp-http.ts:166-168` |
| F2 | 工具预算 15s、硬上限 30s 是协议事实，注入更大的 hardCap 也不能放行 | `link/schemas.ts:76,79`；`forwarder.ts:1315-1317`（`Math.min(now+toolBudget, now+hardCap, now+30_000)`） |
| F3 | 一次 `tools/call` 的 HTTP 响应必须在 dispatchToolCall 的 promise resolve 时返回；dispatch 的 promise 受 F2 约束 | `forwarder.ts:1169` `return await promise` |
| F4 | 提案 TTL = 120s（`DEFAULT_TTL_MS`），用户确认窗口远大于 30s | `remote-write-service.ts:105` |
| F5 | `@modelcontextprotocol/server ^2.4.0` 工具回调本身无强制超时（可 await 任意久），但受 F1/F2/F3 层层卡死 | `cloud/package.json`；上述三条 |
| F6 | MCP 协议的 progress notification / 部分结果依赖 SSE 下行；在 F1 下不可用 | MCP Streamable HTTP 规范 + F1 代码事实 |
| F7 | 客户端（Claude/Grok/ChatGPT）对单次 HTTP 请求的等待上限：**NOT VERIFIED**（未实测；通常远小于 120s） | 本轮无真机长等待测试 |

### 3.2 方案 A：立即返回待确认状态

工具回调在 `propose()` 后立即返回 proposal 视图，HTTP 响应毫秒级返回。

- **Claude/Grok/ChatGPT 能否理解 pending？** 能——返回的是普通 `tools/call` 成功结果（`isError: false`），结构化内容里 `status: "pending_approval"`。三个客户端都不需要理解任何新协议，只是拿到一段 JSON 文本。风险是 AI 可能把它当「已完成」复述给用户——因此返回体必须带明确的 `next_action` 字段（§3.5），且工具 description 写明「返回 pending 表示等待用户在 BrewPhase 桌面端确认」。
- **用户确认后如何把结果带回对话？** 客户端无法被推送（F1），只能由 **AI 重新调用查询工具**。需要新增只读工具 `get_write_status`（§3.6）。对话流：AI 发起写入 → 拿到 `proposal_id` → 提示用户去桌面确认 → 用户确认后对 AI 说「已确认」→ AI 调 `get_write_status(proposal_id)` → 拿到 `succeeded + entity_id` → 继续对话。这是有损但可用的回合制。
- **是否需要新的只读工具？** 是，`get_write_status`。它读 `mcp_write_operations`，**只允许查询本 grant 自己的 proposal**（`WHERE grant_id = :extra.grantId`），否则任意客户端可以探测别人的 proposal id。
- **AI 是否需要主动重新调用？** 是。`get_write_status` 的 description 必须写明轮询语义：pending → 等 expires_at 或用户告知；expired/rejected → 告知用户并停止；succeeded → 汇报 entity_id。
- **是否会产生重复提案？** 会。客户端重试 → Cloud 每次 `makeDeliveryId()` 新生成（`forwarder.ts:1077`）→ Desktop 收到两次独立 `req` → 两次 `propose` → 两张卡。当前唯一缓冲：同 proposalId 才 dedup（客户端不会带）、120s 成功重复提示（`findRecentSuccessfulDuplicates`，只进 warning 文案）。**设计补丁（P2-B2B-3 一并实现）**：`propose()` 增加同 `(grant_id, tool_name, params_digest)` 的 `pending_approval` 查重——命中则返回既有 proposal（`deduped: true`），不创建第二张卡。理由：用户确认环节本来就是审批闸，同一内容pending 多张卡只会放大误点面积；返回既有 proposal 不损失任何信息（AI 拿到的 proposal_id 可用于 get_write_status）。注意这不违反「120s 窗口只提示不丢弃」纪律——它去重的是**待确认**提案（尚未发生任何写），不是丢弃合法执行；用户拒绝 A 卡后 AI 再发同内容会得到新卡（被拒的不再是 pending）。

### 3.3 方案 B：工具请求等待人工确认

让 HTTP 请求挂起直到用户确认后返回最终结果。

- **Cloud 和客户端允许等多久？** Cloud 侧硬上限 30s（F2，协议事实）。即使把 hardCap 调大，`computeDeadline` 的注释明确「30 秒绝对上限是协议事实，不是可调参数」——放宽它是一次跨 Cloud/Desktop 的协议版本升级。客户端等待上限 NOT VERIFIED（F7）。
- **现有 WSS 是否支持长等待？** 不支持。`max_inflight` 槽位、2s 排队预算、15s 工具预算、sweep 超时结算（`REQUEST_TIMEOUT` + cancel）都是围绕秒级同步工具设计的（`forwarder.ts:1026-1050, 1177-1218`；`request-handler.ts:62 FALLBACK_DEADLINE_MS=15_000`）。一个 120s 的等待会占住 inflight 槽、吃满排队预算，且 Desktop 侧执行完成即过 deadline（:353-369 丢结果路径）。
- **断线、重连、HTTP 超时如何处理？** 无解组合：等待期间 Desktop 断线 → Cloud 该请求已无法交付结果；客户端 HTTP 超时重试 → 同一内容再来一次 → 重复提案问题比方案 A 更糟（AI 还在等一个永远不会 resolve 的响应）。
- **MCP SDK 是否支持长 pending？** SDK 工具回调可长 await（F5），但 F1 无 SSE、F2 30s 硬上限、F7 客户端超时未知——三者叠加，**方案 B 在当前架构不可行**。
- **用户离开电脑会怎样？** HTTP 请求 30s 后被 Cloud 结算为 `REQUEST_TIMEOUT`；提案仍在桌面等确认（TTL 120s）——最坏情况是「AI 已报错、用户却确认了」，产生一次用户无对话上下文的写入，交互上不可接受。
- **客户端取消后提案是否保留？** `REQUEST_CANCELLED` 结算（`forwarder.ts:946, 1101-1126`）只影响该次 HTTP 请求；若 Desktop 已 propose，提案保留——方案 B 下这是「取消却仍可能写入」的陷阱；方案 A 下这是正确行为（提案本来就该保留到 TTL）。

**结论：方案 B 否决。** 依据是 F1/F2 两条代码级协议事实，不是猜测。

### 3.4 方案 C（推荐）：方案 A + pending 去重 + `get_write_status` + 生命周期闭环

即方案 A 全量采纳，外加三个补丁（全部是 Desktop/Cloud 既有结构的增量，不引入新协议机制）：

1. **pending 去重**（§3.2 末段）：`propose()` 对同 `(grant_id, tool_name, params_digest)` 的 `pending_approval` 返回既有 proposal。数据支撑：`mcp_write_operations` 已有索引 `(grant_id, tool_name, params_digest, created_at)`（P1 migration 21）。
2. **`get_write_status` 只读查询工具**（§3.6）：结果回带与终态对账的唯一通道。
3. **失败可见性**：`failed/expired/rejected` 也进 `get_write_status` 响应（含 `error_code`），AI 能向用户解释「为什么没写成」—— refusal code 已有 14 个稳定错误码与中英文案（P2-B1.1 §5），直接复用。

推荐理由：方案 C 是唯一一个**每一环都有现存代码事实支撑**的方案——propose 毫秒级返回兼容 30s 上限；proposal 持久化兼容断线/重启（TTL 内）；`get_write_status` 是普通只读工具，复用整个准入链；用户确认前的每一秒里，写入都不会发生（fail-safe 默认态）。

### 3.5 推荐方案的状态转换图

```text
                       ┌────────────────────────────────────────────┐
                       │  AI 调用 create_record / update_record /    │
                       │  create_tag（Cloud 准入链全部通过）          │
                       └───────────────┬────────────────────────────┘
                                       ▼
                            Desktop request-handler 分流（P2-B2B-3）
                                       ▼
                              propose() ──同 digest pending 命中──▶ 返回既有 proposal (deduped)
                                       │ 新建
                                       ▼
                    ┌────────── pending_approval ──────────┐
                    │  （AI 已拿到 proposal_id + expires_at）│
        用户拒绝 ▼                ▼ 用户确认（两步）              ▼ TTL 120s 到期 / 重启丢 payload
           rejected          approveProposal（条件 UPDATE）        expired
                               │                                     ▲
                               ▼                                     │
                        ┌── approved ──┘（重启扫描：过期 approved → expired）
                               ▼
                    runClaimedWriteOperation（BEGIN IMMEDIATE）
                    claim → TOOL_HANDLERS → markSucceeded
                               │
              ┌────────────────┼─────────────────────┐
              ▼                ▼                     ▼
         succeeded       事务回滚(异常/STALE)     持久 executing(人为)
               │                │                     │
               │                ▼                     ▼
               │           failed (可对账)        outcome_unknown
               ▼                │                     │（永不自动重试，confirm 拒绝）
        再次 confirm → replayed ◀────────────────────┘ 不得 replay 语义
```

终态：`succeeded` / `rejected` / `expired` / `failed` / `outcome_unknown`（CHECK 约束 8 态，P1 schema）。`approved` 是可达的持久态（抢占后回滚），重启扫描会把过期的 `approved` 置 `expired`（`write-operation-runner.ts:158-160` `listExpiredProposals` 覆盖 pending_approval 与 approved）。

### 3.6 请求响应数据结构（设计冻结）

**写入工具响应（首次，HTTP 200，`isError: false`）**

```jsonc
{
  "content": [{ "type": "text", "text": "…" }],
  "structuredContent": {
    "status": "pending_approval",
    "proposal_id": "<uuid>",
    "tool": "create_record",
    "expires_at": 1765358400000,          // epoch ms，= 创建 + 120s
    "next_action": "wait_for_user_confirmation_in_brewphase_desktop",
    "check_tool": "get_write_status",
    "deduped": false                      // true = 命中已有同内容 pending，返回的是既有 proposal
  }
}
```

**get_write_status（新增只读工具）**

```jsonc
// input
{ "proposal_id": "<uuid>" }
// output（pending）
{ "status": "pending_approval", "expires_at": 1765358400000 }
// output（成功）
{ "status": "succeeded", "entity_type": "record", "entity_id": "<uuid>", "already_applied": false, "finished_at": 1765358300000 }
// output（失败/拒绝/过期）
{ "status": "failed", "error_code": "STALE_RECORD", "finished_at": 1765358300000 }
```

- scope：挂 `records:read`（查询本身只读；能查到的前提是 proposal 本来就是这个 grant 创建的——服务端强制 `grant_id` 过滤，见 §3.2）。
- 权限矩阵归入 §2.4 拟修改清单（`REMOTE_TOOLS` 8→9→12 的 Cloud/Desktop 白名单同步）。
- 审计：作为只读工具照常写 Remote Audit。

**用户确认前后 AI 看到的内容**

| 时点 | AI 看到什么 |
|---|---|
| 调用写入工具后立刻 | `pending_approval` + proposal_id + expires_at + 下一步指引 |
| 用户确认前轮询 | `pending_approval`（含剩余 TTL） |
| 用户确认成功后轮询 | `succeeded` + entity_id（可立即用 `get_record` 读回） |
| 用户确认成功但 AI 过期后才知道 | `succeeded` 依旧（终态不灭，`runner.ts:149` 注释「succeeded 是终态」） |
| 用户拒绝 | `rejected`（AI 应停止，不应自动重试同内容） |
| TTL 到期未确认 | `expired`（AI 应重新发起或放弃） |
| 执行失败 | `failed` + error_code（STALE_RECORD → 引导 AI 先 `get_record` 重读） |
| 重启丢失 payload | `expired`（启动扫描作废，诚实告知而非假可用） |
| outcome_unknown | `outcome_unknown`（AI 必须引导用户人工核对，不得重试） |

### 3.7 超时 / 断线恢复 / 重试行为（推荐方案下）

| 场景 | 行为 | 证据 |
|---|---|---|
| propose 本身超时 | 不会：propose 是本地 SQLite 同步写（毫秒级），远小于 15s 预算 | `remote-write-service.ts:180-189` |
| 用户确认超 TTL | `confirm` → `EXPIRED`，提案置 expired，业务零行 | `remote-write-service.ts:263-266` |
| Desktop 断线（提案已存在） | 提案是持久 SQLite 行，不受断线影响；确认卡照常；执行不需要 Cloud 参与 | `mcp_write_operations` 表；confirm 全本地 |
| Desktop 断线（AI 刚发起） | Cloud `DEVICE_OFFLINE`（可重试），提案未创建 | `forwarder.ts:972-975` |
| Desktop 重启（TTL 内） | payload 丢 → 启动扫描全部置 `expired`；`get_write_status` 返回 expired；AI 重新发起 | `remote-write-service.ts:213-223` |
| Cloud 收到 res 前断线 | Desktop 照常落 `succeeded`；AI 重试 `get_write_status` 可对账（req/res 链的既有口径：本地成功审计≠交付成功） | `request-handler.ts:43-59` |
| AI 客户端重试写入调用 | pending 去重（§3.2 补丁 1）→ 拿回同一 proposal_id；成功过的同内容 → 120s warning 提示（不静默丢弃） | `findRecentSuccessfulDuplicates` |

### 3.8 需要新增或修改的 MCP 工具

| 工具 | 动作 | 层 |
|---|---|---|
| `get_write_status` | **新增**（只读，挂 `records:read`，服务端强制 grant_id 过滤） | Cloud `tools.ts` + Desktop `request-handler`（走 executeTool，handler 读 repo） |
| `create_record` / `update_record` / `create_tag` | Remote 面**新增**（Local stdio 面不变） | 双侧白名单 + Cloud `tools.ts` 副本（schema 测试强制一致） |
| `search_records` 等 8 只读 | 不动 | — |

---

## 4. 幂等与重复投递策略

### 4.1 五类场景的当前实际结果（代码事实，非推测）

| # | 场景 | 当前实际结果 | 重复 proposal？ | 重复业务数据？ | replay？ | 状态未知？ |
|---|---|---|---|---|---|---|
| 1 | 同一 proposal 重复确认 | 第一次 `succeeded`（业务落库）；再次 `confirm` → `replayed`（返回已存 entity，不执行 handler） | 否 | 否 | **是**（唯一稳定的 replay 路径） | 否 |
| 2 | 同一请求因 WSS 重试重复投递 | Cloud 每次新 `delivery_id`（`forwarder.ts:1077`）；Desktop ResultCache 键 `(grant_ctx, delivery_id)` 不命中 → 视为新请求 | **是**（两次 propose 两个 proposal） | 仅在用户对两张卡都点确认时发生 | 否 | 否 |
| 3 | 同一 MCP 工具调用被客户端再次发起 | 同 #2（客户端不传稳定键）；120s 成功重复提示仅出现在确认卡 warning（`remote-write-service.ts:475-484`），**只提示不阻止** | 是 | 同上 | 否 | 否 |
| 4 | 用户确认前重新发起相同请求 | 同 #2/#3；第二张卡同样合法可确认 | 是 | 否（还没写） | 否 | 否 |
| 5 | 已执行成功但 Cloud 未收到响应后再次投递 | Desktop 已 `succeeded`（持久）；重投是新 delivery_id → 新 propose → 用户确认环节是最后闸门；若用户确认的是**新** proposal → 业务重复（create_record 两条） | 是 | 可能 | 原 proposal 可以 `replayed`（重启后 confirm → :232-239） | 否 |

**现状结论**：场景 2/3/4/5 中「跨客户端请求」这一层**没有任何自动去重**，最后闸门都是人工确认。`create_record` 的 `idempotency_key` 参数（`tool-schemas.ts:81`）在 Remote 链路上**没有 L1 落点**：`TOOL_HANDLERS.create_record`（`handlers.ts:76-89`）不消费它；`mcp_idempotency` 表当前只有 Agent Journey 工具使用（`handlers.ts:591-605 journeyCallContext`），且 `request-handler.ts:343-348` 明确「Remote 的去重在准入链（键是 delivery_id），不是持久幂等表」、`writeRemoteAudit` 传 `idempotencyKey: null`（:468-470）。**不存在真正的稳定 L1 idempotency key**——MCP 客户端不会替 AI 生成跨重试稳定的键，Cloud `makeDeliveryId()` 每次新建，两者都无法充当 L1。

### 4.2 保证边界（明确分层）

| 层 | 保证 | 证据 | 不保证 |
|---|---|---|---|
| Proposal 层 | 同一 `proposal_id` 恰好执行一次：`claimForExecution` 条件 UPDATE（`WHERE status='approved'`）`changes=1` 才执行；`succeeded` 后 confirm → `replayed` | `mcp-write-operations` repo；`remote-write-service.ts:284-310, 232-239` | 不保证「不同 proposal 不重复」 |
| SQLite 事务层 | 状态迁移与业务写入同处一个 `BEGIN IMMEDIATE` 事务；崩溃 = 一起回滚，库里 `approved` 即「还没写」的确切证据；`markSucceeded` 丢失 claim 即抛错回滚 | `write-operation-runner.ts:14-35, 75-135` | 不覆盖事务外副作用（见 §8 场景 4 的元数据队列边界） |
| Cloud/WSS 投递层 | 同一 `delivery_id` 重投 → Desktop ResultCache 回放（hash 必须一致）；超时后 Cloud 主动 cancel；断线后整表重置 | `request-handler.ts:269-333`；`forwarder.ts:1177-1199` | **at-least-once，不是 at-most-once**：跨 delivery_id 的重投会被当成新请求 |
| 第三方 MCP 客户端重试层 | 无保证。客户端重试 → 新 HTTP 请求 → 新 delivery_id → 新 req | 无稳定键代码事实（§4.1） | — |

**表述纪律**：不得用 exactly-once 描述当前跨客户端能力。正确的表述是：**同一 proposal_id 恰好一次（可证明）；跨客户端请求至多一次由人工确认环节保证（流程保证，不是系统保证）；120s 相似内容窗口只产出提示文案，不丢弃、不静默合并任何操作。**

### 4.3 NOT VERIFIED 标记

- 客户端（Claude/Grok/ChatGPT）对 `tools/call` 的重试策略与超时行为：NOT VERIFIED（未做真机重放测试）。
- ResultCache 的 TTL/容量与「断线重连后同 id 再投」的回放窗口：未实测（内存缓存，断线即清——`remote-service.ts` 断线路径清缓存，重连后回放不可能，但未做专项测试）。

---

## 5. Grant 撤销与身份隔离

### 5.1 六个身份必须分开（不许混为一谈）

| 身份 | 载体 | 证据 |
|---|---|---|
| Cloud User | OAuth 登录主体（Google/GitHub 账号 → `users` 行，JWT `sub`） | `mcp-oauth/*`；`handler.ts:32-37` |
| OAuth Client | MCP 客户端注册（CIMD URL / `pre_registered`），`client_id` | `mcp-oauth` 模块；GrantSnapshot.client_id（`schemas.ts:410-419`） |
| Grant | `(user, client, scopes, resource)` 授权行，`mcp_grants`，可撤销，有 `epoch` | `dispatch-guard.ts:120-149` |
| Scope | Grant 内的能力集合，Cloud `MCP_SCOPES` ∩ Desktop `REMOTE_SCOPES` | 两端 constants |
| Device | 桌面端设备注册，`mcp_devices`，有独立 status/token/epoch | `admission.ts:61-65` |
| Desktop 本地数据所有者 | Desktop 登录的 Cloud 账号 = `boundUserId`；`grant.bound_user_id` 必须与之相等 | `request-handler.ts:216-223`；GrantSnapshot.bound_user_id |

同一自然人「Google 登录桌面 + GitHub 授权 MCP」是**两个 user_id**，设备互不可见（`forwarder.ts:959-976` 注释明示这是隔离不是缺陷）。

### 5.2 十个场景的设计与当前事实

| # | 场景 | 设计行为 | 当前代码事实 |
|---|---|---|---|
| 1 | 发起写入前 Grant 已撤销 | Cloud 每次派发实时查库 → `GRANT_REVOKED`，请求不到 Desktop | 已实现（`dispatch-guard.ts:143-145`） |
| 2 | 提案创建后撤销 | grant_update(revoke) → Desktop revokedContexts；接线后 grantGuard=false → confirm 拒绝 `GRANT_REVOKED`，提案 expired；AI 轮询得 failed/expired | grant_update 链路已实现（§1.2 问 8）；**提案层接线未做**（grantGuard 默认放行） |
| 3 | 确认前撤销 | 同 #2：confirm 第一道闸（:276）拦截 | 判定点已测通（注入），生产接线未做 |
| 4 | 确认与业务写入之间撤销 | confirm 第二道闸（:330）拦截 → `failProposal`；confirm 是同步事务路径，grant_update（事件回调）不可能插入事务中间；事务内不查 Cloud（本地状态源） | 判定点已测通；竞态窗口=「撤销恰在 confirm 开始前到达」，由第二道闸覆盖 |
| 5 | Device 离线 | `DEVICE_OFFLINE`（可重试），提案不创建 | 已实现（`forwarder.ts:972-975`） |
| 6 | Device 重连 | hello_ok 全量快照只装数据库活跃 grants；不在快照的旧 ctx 立即失效+清缓存；`syncLag` 设备必须重握手才能恢复路由 | 已实现（`grant-context.ts:65-87`；`forwarder.ts:786-801`） |
| 7 | 一个用户多个 Device | 单设备模型：新连接顶替旧连接（displaced），`lookupByUser` 只有一条路由 | 已实现（`grant-sync.ts:177-179` 注释；`link-server.ts:860-861` supersede） |
| 8 | 两个用户的 Grant 对应两个 Desktop | 三身份校验 + 设备互不可见；跨用户全部 `USER_MISMATCH`（security=true 记审计） | 已实现（`dispatch-guard.ts:107, 138-142, 176-178`） |
| 9 | 请求被转发到错误 Device | 结构上不可能：Cloud 只按 `lookupByUser(userId)` 路由；req 帧无身份字段可伪造；grant_ctx 只装在授权设备，错误设备 `lookupGrant` 找不到 → `GRANT_CONTEXT_INVALID` | 已实现（`schemas.ts:467-478`；`request-handler.ts:194-208`） |
| 10 | 换账号后旧提案仍存在 | 旧 proposal 行仍持久；接线后 grantGuard(旧 grantId)=false（ctx 已被 reset/未再安装）→ confirm 拒绝 `GRANT_REVOKED`；TTL 到期也会 expired。UI 建议（P2-B2B-5）：启动/账号切换后按 grant 有效性过滤待确认卡，不展示「确认必然失败」的卡 | 状态判定已测通；账号切换 `resetGrantContext` 已实现（`grant-context.ts:145-151`）；UI 过滤未做 |

### 5.3 Cloud 与 Desktop 的验证职责划分

| 验证 | 负责 | 证据 |
|---|---|---|
| JWT 验签、Session/Grant 实时回查（每请求） | Cloud | `mcp-http.ts:202-220`（「每次都查库，无进程缓存」） |
| 工具白名单 + scope（派发前） | Cloud + Desktop 双侧 | `dispatch-guard.ts:152-159`；`request-handler.ts:225-254` |
| resource 绑定（防跨服务花授权） | Cloud | `dispatch-guard.ts:146-149` |
| 设备状态与凭据寿命 | Cloud | `dispatch-guard.ts:162-192`；`admission.ts:88-133` |
| grant_ctx 引用有效性（内存、连接级） | Desktop | `grant-context.ts`（三条硬规则：只在内存、来源唯一、原子替换） |
| bound_user 一致 | Desktop | `request-handler.ts:216-223` |
| `allowed_tools`（Cloud 下发，Desktop 只做交集不扩张） | Cloud 定义 / Desktop 复核 | `grant-context.ts:44`；`request-handler.ts:248-254` |
| 写入的最终授权（propose/confirm 时） | Desktop grantGuard（P2-B2B 接 Cloud 状态） | `remote-write-service.ts:69-72` |

**特别验证**：不能只在 Cloud 请求入口检查一次 Grant 就认为后续确认仍具授权——这条在只读链已由「每次派发实时查库」满足；在写入链由**两道 grantGuard + Cloud 派发时实时回查 + grant_update 推送**构成，缺一不可，全部列为 P2-B2B-5 的验收断言。

### 5.4 撤销竞态处理设计与失败状态汇总

```text
撤销与写入请求的线性化边界（复用只读链已证明的顺序契约）：
  dispatchToolCall 先 reserve 后核对（forwarder.ts:1058-1075 注释表）：
    撤销先 → rejectByGrantCtx 命中，req 不发出，AI 得 GRANT_REVOKED
    登记先 → 撤销一定能结算它，同样不交付
  写入链（P2-B2B-3/5 接线后）在此基础上追加：
    propose 成功后撤销 → grant_update → revokedContexts → confirm 两道闸拦截
    撤销 ack 失败（rejected/ack_timeout/offline）→ syncLag → 整机停止路由（fail-closed）
      → 此后所有派发 GRANT_CONTEXT_INVALID，直到重新握手重装快照
失败状态：提案 expired（confirm 前）/ failed（confirm 后）/ 业务零行；AI 从 get_write_status 获知。
```

---

## 6. SIGKILL 故障测试矩阵（设计，未执行）

前置事实（设计依据，均出自代码）：
- `executing` 只存在于**未提交事务内**（`runClaimedWriteOperation` 全程在一个 `BEGIN IMMEDIATE` 里），进程死 = 事务回滚，库里**不可能**天然残留持久 `executing`——把事务内 executing 描述成已持久化状态是错误的。
- 启动扫描只做两件事：过期 `pending_approval`/`approved` → `expired`；**人为/异常出现的**持久 `executing` → `outcome_unknown`，绝不自动重试（`write-operation-runner.ts:142-169`）。
- `outcome_unknown` 的 confirm 会被拒绝（`remote-write-service.ts:244-249`）。

| # | kill 注入点 | SQLite 预期持久状态 | 业务表预期行数 | 重启后恢复 | 允许重新确认？ | outcome_unknown？ |
|---|---|---|---|---|---|---|
| 1 | proposal 创建后、确认前 | `pending_approval` 行在；payload 已随进程丢失 | 0 | 启动扫描 → `expired`（payload 不可恢复，诚实作废） | 否（已终态；AI 重新发起） | 否 |
| 2 | `approved` 后、事务开始前 | `approved` 行在 | 0 | TTL 内且 payload 在：可重新 confirm（`approveProposal` 抢占已过，走 :312-315 分支）；TTL 过/重启后 payload 丢：扫描 → `expired` | TTL 内可以；否则否 | 否 |
| 3 | 事务开始后、Handler 执行前 | 回滚 → `approved`（claim 未提交） | 0 | 同 #2 | 同 #2 | 否 |
| 4 | Handler 执行后、COMMIT 前 | 回滚 → `approved`；业务写入与 `executing` 一起消失 | 0（WAL 未提交不持久） | 同 #2；已知边界：`scheduleMetadata` 元数据队列回调发生在事务内（`remote-write-service.ts:435`），回滚后队列可能对已消失的记录 id 排队——预期为抓取失败无害，**NOT VERIFIED** | 同 #2 | 否 |
| 5 | COMMIT 后、Cloud 收到结果前 | `succeeded` + 业务行 + `entity_id`/`result_digest` 全部持久 | 1 | 无需恢复（终态）；AI 重试 → get_write_status 得 `succeeded`；或新 proposal → 人工确认闸 | confirm → `replayed`（不重复执行） | 否 |
| 6 | 人为注入持久 `executing`（SQL 直改） | `executing` 行 | 未知（注入方制造） | 启动扫描 → `outcome_unknown`；不自动重试；confirm 拒绝 `OUTCOME_UNKNOWN`；要求人工核对数据库后手工裁决 | 否（必须先人工裁决） | **是** |

测试执行方式（P2-B2B-6）：独立 Node 进程加载同一 `brewphase.db`，在注入点用 `process.kill(pid, 'SIGKILL')` 杀 Electron 主进程；每场景前后做六表 SHA-256 与 `mcp_write_operations` 快照对比。**若当前架构无法安全判断结果，优先阻止再次执行**——这正是 `outcome_unknown` 存在的理由，矩阵 #6 是它唯一的入口。

---

## 7. 测试环境隔离审计

### 7.1 审计表（配置存在性与隔离关系；已脱敏，只列键名不列值）

| 资源 | 结论 | 证据 |
|---|---|---|
| Cloud API | **无独立 Staging**。仓库只有一份部署（`cloud/deploy/compose.yaml` + `Caddyfile` + `Dockerfile`）；`.env.example` 是唯一环境样例（`NODE_ENV=development`，`BASE_URL=http://127.0.0.1:3000` 占位）。生产 endpoint `https://api.phase.commitbrew.com` 单实例 | 文件清单实测 |
| Cloud Database | **无独立 Staging DB**。`DATABASE_URL` 注入指向生产 PostgreSQL；仓库内无 staging 数据库配置 | 同上 |
| WSS | 与 Cloud API **同进程**（`link/link-server.ts` 挂在同一 Hono app）→ 随 API BLOCKED | `link-server.ts` 与 `routes/*` 共用 `AppContext` |
| OAuth Client | **无专用测试 OAuth App**。GOOGLE/GITHUB `CLIENT_ID/SECRET` 生产凭据注入（R2K9 轮换后重建的即生产用）；无 staging 域名回调配置 | `.env.example` 键名 + R2K9 记录 |
| Desktop | **可隔离**：`BREWPHASE_USER_DATA_DIR` 覆盖 > 打包版 `BrewPhase` 目录 > 开发默认 `brewphase-desktop`（`paths.ts:27-34`）；P2-B1 真机验收即用 `/tmp/r2k17-*` 独立目录 | 代码 + P2-B1 报告 |
| SQLite | **可隔离**：`db = openDatabase(join(dataDir, 'brewphase.db'))`（`index.ts:240`），随 userData 走 | 代码 |
| User | **无专用测试账号**（R2K10-13 验收用的是真实个人账号） | R2K10-13 记录 |
| Grant | **无专用测试 Grant**（同上，授权落在生产账户） | 同上 |
| Device | **可产生测试设备**（注册/配对流程可新建 device 行），但当前均注册在生产账号下 | R2K13 记录 |
| MCP Endpoint | **无 staging URL**。无 `staging.*` 域名、无第二套部署产物 | 仓库实测 |

### 7.2 结论

**BLOCKED：当前不存在可用于 P2-B2 的完整隔离环境。** 不允许把生产环境当成测试环境使用（任务书硬约束）。P2-B2B-7 之前必须先补齐最小 Staging：独立 compose 实例 + 独立 PostgreSQL + 独立 OAuth App（新 redirect_uri）+ 专用测试账号/Grant/设备 + 独立 BASE_URL（MCP resource 绑定会使「生产签发的授权拿到 staging 花」被 `GRANT_CONTEXT_INVALID` 拒绝——`dispatch-guard.ts:146-149`，这反向意味着 **staging 授权必须在 staging 签发**，不能复用生产 Grant）。

注意：不能仅凭环境变量名出现 staging 就认定隔离——本表每一行的依据都是配置来源与部署拓扑，不是命名。

---

## 8. Seed 与确认 UI 遗留项

### 8.1 Seed 六项核查（对照 `src/main/dev/remote-write-seed.ts`）

| 检查项 | 结论 | 证据 |
|---|---|---|
| 四道门是否检查真实 SQLite 数据库文件路径 | **检查的是 userData 目录，不是 `brewphase.db` 文件本身**。等价性成立：库文件固定建在 userData 下（`index.ts:240`），目录级判定即文件级判定；但严格口径是「目录级」 | `evaluateSeedGuard` :86-112；`index.ts:240` |
| realpath 是否覆盖软链逃逸 | 是——`realpathSync.native` 解析 userData 与全部 tempRoots，软链指向 tmp 外即 `outside-temp-root`；目录不存在/断裂链 → `unresolvable-user-data-dir` | :98-104 |
| 打包版是否排除 | 是——门 1 `isPackaged` 最先判，环境变量绕不过 | :87 |
| 正常用户目录能否启用 | 不能——`outside-temp-root`（不在临时根下）与 `default-user-data-dir`（等于默认目录）双判；且打包版连门 1 都过不了 | :107-109 |
| 测试目录是否只允许明确隔离根 | 是——tempRoots 由主进程注入（`tmpdir()` 与 `/tmp` 两个真实临时根），**不接受环境变量指定临时根**；等于根本身也不算隔离（必须多一层目录） | :56-61 注释；:107 |
| Seed 是否只能创建 proposal | 基本是——`seedRemoteWrite` 只调 `propose()`；**一个例外要如实记录**：`update_record` 场景先 `records.createFromDraft(baseDraft())` 在隔离库造一条基线记录（:171），否则 update 无目标。这写的是业务表，但发生在已过四道门的隔离库内 | :144-153, :157-177 |

Seed 不因本阶段存在 Remote 写入设计而保留为永久入口。**删除条件（记录在案）**：真实 Remote proposal 链路（Cloud allowed_tools → Desktop propose 分流 → 三客户端真实验收）在 P2-B2B-7 验收通过后，删除 `src/main/dev/remote-write-seed.ts`、`index.ts` 的调用点与 `SEED_*` 常量、对应单测文件，并在发布说明标注该入口已移除。

### 8.2 Modal focus trap 收尾设计（键盘可访问性）

现状：确认卡初始焦点落在容器 `DIV`（`RemoteWriteApproval.tsx:49-56`），Tab 顺序 容器→拒绝→允许写入（第二步：返回→确认写入），**但 Tab 可走出弹窗**到页面内容（P2-B1.1 §8 已知缺口，`Modal` 无 trap）。

设计（P2-B2B-7 UI 收尾，纯渲染层改动）：

1. 容器 `onKeyDown` 拦截 `Tab`/`Shift+Tab`：维护当前可见可聚焦元素列表（按 DOM 顺序：拒绝 → 允许写入 | 返回 → 确认写入；`disabled` 与 `hidden` 排除），首尾循环——Tab 在最后一个元素上跳到第一个，Shift+Tab 反向。
2. 保持既有安全性质不变：初始焦点仍落容器；Tab 的第一个落点仍是「拒绝」；焦点**永不**自动落到「确认写入」；倒计时归零后「允许写入」disabled，循环列表跳过它。
3. 关闭/队列切换时把焦点还原到打开前的元素（`document.activeElement` 快照恢复），`role="dialog"` + `aria-modal="true"` + `aria-labelledby` 指向卡片标题。
4. 判定用例进 `remote-write-approval-state.test.ts` 的姊妹测试：Tab 循环闭包、disabled 跳过、还原焦点、两步确认路径不受 trap 影响。

---

## 9. P2-B2B 实施分层计划（按证据调整顺序）

任务书建议的顺序是 B2B-1（contract）→ B2B-2（Cloud 转发）→ B2B-3（Desktop 接线）。**代码证据要求调整 2 与 3 的先后**：Cloud `allowed_tools` 一旦扩到 11，`req` 就会带着 `create_record` 到达 Desktop，而当前 `request-handler.ts:343` 会把它直接交给 `executeTool` → `TOOL_HANDLERS.create_record` **无确认直接写库**（remote channel）。Desktop 先接线、Cloud 后开闸，才不存在「白名单已开、本地直写」的窗口。调整后的顺序：

### B2B-1 写工具契约与最小 Scope（冻结，不动行为）

| 项 | 内容 |
|---|---|
| 修改文件 | `Desktop/src/shared/contracts/remote.ts`（scope 类型扩展准备）、`cloud/src/mcp-oauth/constants.ts`（McpScope 联合类型+3）、`cloud/src/mcp-http/tools.ts`（写工具定义副本，`readOnlyHint:false`）——**仅类型与定义，不改 `REMOTE_TOOLS` 常量与 `allowed_tools`** |
| 原因 | 让「名字/描述/schema/scope」三处声明先冻结，schema 一致性测试（`tests/mcp-http/schema.test.ts`）先转绿 |
| 测试 | schema 深比较测试扩到 11 工具；scope 映射逐项断言 |
| 安全边界 | 行为零变化：白名单未动，任何写工具仍不可达 |
| 回滚 | 纯增量类型改动，revert 即可 |
| 完成标准 | 双侧 schema 测试全绿；`REMOTE WRITE PERMISSION` 仍 CLOSED |

### B2B-2 Desktop 写入分流与 grantGuard 接线（原 B2B-3，前置）

| 项 | 内容 |
|---|---|
| 修改文件 | `request-handler.ts`（写工具分流到 propose，见 §1.2 问 6）、`remote-service.ts`（构造 `RemoteWriteService` 时注入真实 grantGuard：`(grantId)=> grants 状态中存在 grantId 的 ctx 且 ∉ revokedContexts`）、`remote-write-service.ts`（pending 同 digest 去重，§3.2 补丁 1） |
| 原因 | Desktop 必须先有能力「收到写请求只建提案、绝不直写」 |
| 测试 | request-handler 分流单测（写工具 → pending 响应，业务表 0 行）；grantGuard 接线集成测试（revoke 后 confirm 拒绝）；pending 去重单测 |
| 安全边界 | grantGuard 默认值改为 **fail-closed**（查不到 ctx 即 false），不再是 `()=>true` |
| 回滚 | revert request-handler 分流即回到只读现状（白名单此时仍 8） |
| 完成标准 | 真机：写 req 到达 → 提案卡出现 → 业务表 0 行；revoke 后确认被拒 |

### B2B-3 Cloud 受控转发开放（原 B2B-2）

| 项 | 内容 |
|---|---|
| 修改文件 | `cloud/src/link/link-server.ts:889`（allowed_tools +3）、`mcp-http/tools.ts` 启用写工具注册、`mcp-oauth` consent 文案、Desktop `REMOTE_TOOLS/REMOTE_SCOPES/LOCAL_ALLOWED_REMOTE_SCOPES` +3 |
| 原因 | Desktop 已安全，才允许 Cloud 放行 |
| 测试 | dispatch-guard 对写工具的准入测试；scope 不足 403；consent 展示回归 |
| 安全边界 | 新 scope 只在新 consent 后出现；存量 grant 无写 scope（`tools/list` 不显示写工具） |
| 回滚 | allowed_tools 恢复 8 个即整面关闭（单点开关） |
| 完成标准 | Staging 环境下 `tools/list` 按.scope 显示 11 工具；写工具 pending 全链通 |

### B2B-4 `get_write_status` 查询工具

| 项 | 内容 |
|---|---|
| 修改文件 | 双侧白名单 +1、Cloud `tools.ts` 定义、Desktop handler（读 `mcp_write_operations`，强制 `grant_id` 过滤） |
| 原因 | 方案 C 的结果回带通道 |
| 测试 | 跨 grant 探测拒绝；八态逐一返回；audit 照常 |
| 安全边界 | 只读；只回本 grant 的 proposal；不泄露 params（只回 status/entity） |
| 回滚 | 白名单摘除即消失 |
| 完成标准 | 三客户端能按 §3.6 契约查询终态 |

### B2B-5 Grant 撤销与身份隔离验收

| 项 | 内容 |
|---|---|
| 修改文件 | 无功能改动（测试 + UI 过滤，§5.2 场景 10 的待确认卡过滤） |
| 测试 | §5.2 十场景逐条断言；撤销竞态两分支（forwarder reserve 顺序已证）；多设备顶替 |
| 安全边界 | fail-closed 全覆盖 |
| 回滚 | — |
| 完成标准 | 十场景全 PASS |

### B2B-6 SIGKILL 与故障恢复

| 项 | 内容 |
|---|---|
| 修改文件 | 测试进程 + 可能的 runner 小修（若 #4 暴露元数据队列边界则补 RecordingEvents 同款缓冲） |
| 测试 | §6 矩阵 6 场景独立进程注入 |
| 安全边界 | `outcome_unknown` 永不自动重试 |
| 回滚 | — |
| 完成标准 | 6 场景持久状态与预期一致 |

### B2B-7 Staging Electron 端到端验收（含 focus trap 收尾）

| 项 | 内容 |
|---|---|
| 前置 | §7.2 的最小 Staging 环境（当前 **BLOCKED**） |
| 修改文件 | `deploy/` 增补 + `Modal`/`RemoteWriteApproval` trap |
| 测试 | 三工具 × 确认/拒绝/过期/断线/重启全矩阵 + 键盘可访问性用例 |
| 完成标准 | Staging 上三客户端（Claude/Grok/ChatGPT）真实链路验收，进 P2-B3 |

---

## 10. BLOCKED / NOT VERIFIED 汇总

| 项 | 状态 | 说明 |
|---|---|---|
| 完整 Staging 环境 | **BLOCKED** | §7：无独立 Cloud/DB/WSS/OAuth/账号；P2-B2B-7 前必须补齐，不允许生产代测 |
| grantGuard 生产接线 | 未做（设计完成） | `remote-write-service.ts:128` 默认放行是 P2-A 有意留下的判定点，P2-B2B-2 接线并改 fail-closed |
| 客户端 HTTP 等待/重试行为 | **NOT VERIFIED** | 方案 B 的否决不依赖它（F1/F2 已足够），但方案 C 的轮询节奏设计需真机校准 |
| ResultCache 断线重连回放窗口 | **NOT VERIFIED** | 内存缓存断线即清，专项测试未做 |
| 事务回滚后元数据队列行为 | **NOT VERIFIED** | §6 场景 4 已知边界 |
| SIGKILL 六场景 | **NOT RUN** | §6 是设计矩阵，执行在 P2-B2B-6 |
| 打包版 Seed 拒绝真机验证 | NOT RUN（沿 P2-B1.1） | 门 1 由单测覆盖 |
| ChatGPT 写入体验 | NOT RUN | 属 P2-B3 |

---

## 11. Git 状态与证据（收尾实测）

```text
$ git rev-parse HEAD
396a8817c0628b09e2935cd19c8fcdcc8be222ac
$ git branch --show-current
audit/remote-mcp-write-idempotency
$ git status --short | wc -l
30        # 10 modified + 20 untracked（基线 29 + 本文档 1）
$ git diff --check
（无输出，exit 0）
$ git diff --name-only | grep -E "contracts/remote.ts|cloud/"
（无输出 —— 生产配置与 Cloud 零变更）
$ ls Desktop/docs/REMOTE_MCP_WRITE_P2B2_PROTOCOL_DESIGN.md
（本文档，唯一新增交付文件）
```

本轮**零代码修改、零 commit、零 push**；P2-B1.1 全部未提交产物原样保留；主工作区三个未跟踪文件未触碰；worktree 未安装依赖、未软链主仓库 `node_modules`。
