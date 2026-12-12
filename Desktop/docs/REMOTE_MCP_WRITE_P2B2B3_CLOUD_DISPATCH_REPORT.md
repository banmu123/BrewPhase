# BrewPhase Remote MCP — P2-B2B-3 Cloud Write Dispatch Report

- 日期：2026-12-10（GMT+8）
- 工作区：`/tmp/bp-audit`，分支 `audit/remote-mcp-write-idempotency`，HEAD `396a8817`
- 基线：45 项（13 处修改 + 32 项未跟踪，含 P2-B1.1 / B2A / B2B-1 / B2B-2 / Migration 22 / B2B-2.1 / Cloud `result.ts`），`git diff --check` exit 0；全部保留，无 reset/clean。主工作区 `promo/mcp-directory-submission` 未触碰；无 commit / push。

```text
P2-B2B-3 CLOUD WRITE DISPATCH IMPLEMENTED
CLOUD WRITE DISPATCH: FEATURE-GATED / DEFAULT OFF
REMOTE WRITE PERMISSION: CLOSED
STAGING E2E: BLOCKED
PRODUCTION CONFIGURATION: UNCHANGED
```

> 「IMPLEMENTED」仅指**代码已实现并通过纯逻辑与 Mock WSS 测试**；不代表真实端到端通过（Staging BLOCKED，见 §15）。

---

## 1. Cloud 修改文件和原因

| 文件 | 改动 | 原因 |
|---|---|---|
| `cloud/src/mcp-http/write-gate.ts`（新增） | 纯函数 `evaluateRemoteWriteGate()`：五重条件全满足才开启，Production 硬拒、kill switch 优先 | 默认关闭的部署安全要求（四节） |
| `cloud/src/env.ts` | 增 4 个开关字段（原值透出，业务判定不在这里） | 配置统一入口纪律（「禁止业务代码直读 process.env」） |
| `cloud/src/mcp-http/tools.ts` | 新增 `REMOTE_WRITE_TOOLS`（3 个）+ `isRemoteWriteTool` + `toolsForScopes(scopes, writeEnabled)`；`scopeForTool` 覆盖 8+3 | 写工具 Registry 与发现阶段过滤 |
| `cloud/src/mcp-http/handler.ts` | 每次请求算 gate；注册 8+（gate 开时）3；回调内写工具独立 gate 检查（第 0 道） | tools/call 与 tools/list 双重独立检查 |
| `cloud/src/mcp-oauth/constants.ts` | `MCP_SCOPES` 4→7（+3 写 scope） | OAuth 授权面能授予写 scope |
| `cloud/src/mcp-oauth/consent-page.ts` | 三写 scope 的标题/描述/图标；有写 scope 时整页切换为「读取 + 需确认写入」文案（中英） | Consent 不能声称「只读」；四类权限分别展示 |
| `cloud/src/link/dispatch-guard.ts` | 工具判定统一走 mcp-http/tools 注册表；写工具 gate 独立检查；scope 校验改用 grant **原始** scopes（不用 `filterScopes`，那是 WSS 下发过滤器） | 派发前的独立权限校验 |
| `cloud/src/link/forwarder.ts` / `link-server.ts` | `ForwarderDeps.writeEnabled`（默认 false）→ `admitDispatch`；link-server 从 env 算 gate 注入 | WSS 派发层第三道检查 |
| `cloud/tests/helpers/env.ts`、`vitest.write.config.ts`、4 个测试文件 | 默认关写的测试 Env、无 DB 的纯逻辑测试入口与用例 | 自动化测试 |

**未改**：`cloud/src/link/link-server.ts:889` 的 `allowed_tools: [...REMOTE_TOOLS]` 仍是 8 个只读（WSS 下发给 Desktop 的白名单不扩张）；`Desktop/REMOTE_TOOLS`、`REMOTE_SCOPES`、`LOCAL_ALLOWED_REMOTE_SCOPES`、OAuth 生产配置、部署配置均未改。

## 2. 三个写工具 Registry / Schema / Scope

`cloud/src/mcp-http/tools.ts:REMOTE_WRITE_TOOLS`：`create_record / records:create`、`update_record / records:update`、`create_tag / tags:create`。参数从 Desktop `src/shared/mcp/tool-schemas.ts` 逐字段对齐（含 `idempotency_key` description、patch 各字段 description、`.refine()` 非空 patch）；`tests/mcp-http/write-tools.test.ts` 用 helper 运行时加载 Desktop 真实源文件，以 `z.toJSONSchema` 深比较钉死——不允许两套 schema。测试已发现并修正 5 处 description 漂移（证明该测试有效）。

`toolsForScopes(scopes, writeEnabled=false)`：8 只读按 scope 过滤恒定可见；三个写工具仅当 gate 开启 **且** grant 含对应 scope 时列入。`scopeForTool` 覆盖 8+3，未知工具（如 `get_write_status`）返回 undefined。

## 3. Feature Gate（默认关闭 / Production 硬拒）

`evaluateRemoteWriteGate`（`write-gate.ts`）五重条件（全部满足才 `enabled:true`）：

1. `BREWPHASE_REMOTE_WRITE_ENABLE === 'staging-explicit'`（精确值；`true/1/yes` 无效）；
2. `BREWPHASE_DEPLOYMENT_KIND === 'staging-isolated'`（显式独立 Staging 标记，不用 `NODE_ENV !== production` 代替）；
3. `NODE_ENV !== 'production'`（**硬性拒绝**，即使前两项被误设）；
4. `BREWPHASE_STAGING_BASE_URL` 存在且与 `BASE_URL` **逐字符**一致；
5. `BREWPHASE_REMOTE_WRITE_KILL_SWITCH !== '1'`（紧急回滚优先于一切）。

配置缺失/无法解析/来源不可信 → 关闭。`tests/mcp-http/write-gate.test.ts` 9 项覆盖全部拒绝分支 + Production 强制拒绝 + kill switch 即时关闭。

**三处独立检查**：① `toolsForScopes` 发现阶段（默认 8 个）；② handler 回调第 0 道（`isRemoteWriteTool && !writeEnabled → TOOL_NOT_ALLOWED`，每次请求重算 gate）；③ dispatch-guard 派发前（`admitDispatch` 的 `writeEnabled`）。紧急回滚关闭后，旧客户端缓存工具定义直接调用仍在 ② 与 ③ 被拒。

## 4. OAuth Consent（中英文）

`consent-page.ts`：`SCOPE_TITLES` 中分别标注 `Records Read / Records Create / Records Update / Tags Create`（中文对应「读取个人记录 / 新建记录 / 修改记录 / 新建标签」）；`SCOPE_DESCRIPTIONS` 三个写 scope 均明确「需要在 BrewPhase 桌面端二次确认后才会真正写入」。页面有任一写 scope 时切换整页文案：

- 中文：`READ + CONFIRMED WRITE — 写入类权限只表示 AI 可以发起请求；每一笔写入都必须在 BrewPhase 桌面端由你二次确认。` 另含「新建记录 / 修改记录 / 新建标签分别授权，互不自动包含」。
- 英文：`READ + CONFIRMED WRITE — write scopes only let the AI propose a change; every write still needs your second confirmation in BrewPhase Desktop.` 另含 `Create record / update record / create tag are granted separately — never bundled.`

只读授权页面仍显示原「仅查看权限 / READ-ONLY ACCESS」文案（`auth-pages.test.ts` 既有断言不回归）。**未向 Production 推送任何 consent 配置。**

## 5. WSS Dispatch 请求结构与响应透传

复用 `dispatchToolCall` 既有 WSS 帧（`cloud/src/link/schemas.ts:479-491` 的 `ReqFrame`：`id/delivery_id/grant_ctx/tool/arguments/request_hash/deadline_ms/trace`，无身份字段）。`REMOTE_HARD_DEADLINE_MS=30s` 不变，未为人工确认提高超时；Desktop 立即返回 pending（P2-B2B-2 已实现），Cloud 收到 `res` 后结束 MCP 调用，不等待用户点击。

`forwarder.ts:585-588` 原样把 `frame.data` 放进 `DispatchResult.data` → `handler.ts` 的 `okResult(result.data)` → `structuredContent`。`tests/mcp-http/write-wss-dispatch.test.ts` 用真实 `resSchema` + 真实 `RequestRegistry` + 真实 `okResult` 验证 6 种状态（pending / deduped / approved / succeeded / failed / outcome_unknown）逐字段到达 structuredContent，并断言 outcome_unknown 的 `may_have_committed:true`、`retryable:false`、`next_action:'verify_business_state'`、原 proposal_id 保留，**不含 INVALID_ARGUMENTS、不含 `"executed":false`**；content 文本同步包含同样语义，兼容不完整支持 structuredContent 的客户端。

> 这是 **Mock WSS Gateway + 真实服务逻辑**测试（socket 换成直接喂帧），**不是**完整 Cloud→WSS→Desktop 端到端通过。

## 6. Grant / Client / Device 校验与撤销

`admitDispatch`（`dispatch-guard.ts:98-212`）每次 dispatch 重新查询数据库：连接归属 → rotating → grant 存在/归属/未撤销/resource → 工具白名单+scope（写工具用 grant 原始 `scopes`）→ 设备存在/归属/status/token 寿命；`forwarder.ts:1011-1024` 再核对 grant_ctx 映射/安装确认/epoch；`:1161-1166` 在最终发送前复核映射。未删除 Desktop 任何 fail-closed 检查（真实 Grant Guard 仍需运行）。Cloud 验证成功 ≠ Desktop 本地授权成功；Cloud 撤销到 Desktop 收到 `grant_update` 的网络竞态**如实保留**，不宣称消除。

## 7. 超时/断线/重复投递/回滚

沿用既有语义：`DEVICE_OFFLINE`（可重试）、`SCOPE_DENIED`、`GRANT_REVOKED`、`REQUEST_TIMEOUT`（sweep 后 cancel）、迟到 res 忽略（`forwarder.ts:553-602`）。Cloud **不自动重新派发**写请求；客户端重试仍走 Desktop 侧受限去重（`(grant_id, client_id, tool_name, params_digest)`，P2-B2B-2）。跨客户端不宣称 exactly-once。

**单点紧急回滚**：设 `BREWPHASE_REMOTE_WRITE_KILL_SWITCH=1`（下一次 MCP 请求起生效，无需改授权/重启）：① 新写 tools/call 在 handler 第 0 道与 dispatch-guard 双拒；② tools/list 不再列出写工具；③ 原 8 只读工具不受影响；④ 已创建的 Desktop 本地 Proposal 不自动确认；⑤ 已持久化业务记录不清除。

## 8. get_write_status 边界

**未注册**（`scopeForTool('get_write_status') === undefined` 有测试断言）；不允许调用者传 grant_id；跨 Grant 查询由 Desktop 服务层 `getStatus` 归属过滤（P2-B2B-2）。当前 `OUTCOME_UNKNOWN` 可用既有 `get_record` 等只读能力核实业务数据，但**不等于**完整 operation status 查询工具；精确状态查询仍需 B2B-4（NOT RUN）。

## 9. 测试结果

| 项 | 结果 |
|---|---|
| Cloud `pnpm typecheck` | exit 0 |
| Cloud `pnpm build` | exit 0 |
| Cloud 纯逻辑测试（`vitest.write.config.ts`）：Feature Gate 9 + Registry 6 + Consent/Result 5 + WSS 透传 8 | **28 passed / 0 failed**（4 文件） |
| Cloud 默认全量测试（`pnpm test`，需 PostgreSQL 54329） | **BLOCKED**：Docker 不可用、测试 DB `ECONNREFUSED 127.0.0.1:54329`；未用任何方式绕过全局 setup 伪造通过 |
| Desktop 全量回归 | **147 文件通过 / 1 跳过；2487 passed / 6 skipped / 0 failed**（无回归） |
| `git diff --check` | exit 0 |

## 10. Cloud diff / 权限边界证据

`git diff --name-only -- cloud/` 有 9 个文件（§1 表）——本阶段明确允许 Cloud 代码；**Production 配置零 diff**：`allowed_tools`（仍 8）、`REMOTE_TOOLS/REMOTE_SCOPES`（Desktop 侧未动）、OAuth consent 生产配置、WSS 分发配置、部署文件均未修改；没有向 Cloud 推送任何开关值。`CLOUD WRITE DISPATCH: FEATURE-GATED / DEFAULT OFF`（未设置任何开关字段，默认关闭）。

## 11. Staging BLOCKED / 未执行项

| 项 | 状态 |
|---|---|
| 独立 Staging（Cloud/DB/OAuth/账号/Device/MCP endpoint） | **BLOCKED**（沿用 P2-B2A §7） |
| 真实 Cloud→WSS→Desktop 写链端到端 | **BLOCKED**（无 Staging；Mock 测试不得冒充） |
| Cloud 默认全量测试（OAuth/Grant/WSS Link，需 PostgreSQL） | **BLOCKED**（Docker 不可用 / DB 不可达） |
| 三客户端（Claude/Grok/ChatGPT）真实写入体验 | NOT RUN（P2-B3） |
| 真实 SIGKILL 进程故障注入 | NOT RUN（P2-B2B-6） |
| `get_write_status` 注册与验收 | NOT RUN（B2B-4） |

---

最终 Git 状态：HEAD `396a8817`，无 commit/push；全部历史改动保留；主工作区未触碰。
