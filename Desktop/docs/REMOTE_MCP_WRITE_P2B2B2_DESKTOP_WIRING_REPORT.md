# BrewPhase Remote MCP — P2-B2B-2 Desktop Remote Write Wiring Report

- 日期：2026-12-10（GMT+8）
- 工作区：`/tmp/bp-audit`（worktree）
- 分支：`audit/remote-mcp-write-idempotency`，HEAD `396a8817`（无新 commit / 无 push）
- 依据：`REMOTE_MCP_WRITE_P2B2_PROTOCOL_DESIGN.md` + `REMOTE_MCP_WRITE_P2B2B1_CONTRACT_FREEZE.md`（本轮均实读复核）

```text
P2-B2B-2 DESKTOP WIRING COMPLETE
CLOUD WRITE DISPATCH: NOT ENABLED
REMOTE WRITE PERMISSION: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

---

## 1. 修改前真实调用链（代码实读）

```text
Remote MCP Client
 → cloud/src/routes/mcp-http.ts:163-232       POST /mcp 八步入口（限流/413/408/Host/Origin/Bearer/Session/Grant/scope）
 → cloud/src/mcp-http/handler.ts:116-202      registerRemoteTool：scope 复核 → link fail-closed → dispatchToolCall
 → cloud/src/link/dispatch-guard.ts:98-199    admitDispatch：三身份 + grant + tool 白名单 + device
 → cloud/src/link/forwarder.ts:937-1173       WSS req（delivery_id 每次新建，:1077）
 → Desktop/src/main/remote/request-handler.ts:122-417  handle() 13 步准入
 → executeTool（tool-executor.ts:97-200）→ TOOL_HANDLERS（handlers.ts:51+）→ Application Service
```

P2-A 的 `RemoteWriteService` 在 `index.ts:385` 构造，但**只被 Seed 与 IPC 确认路径调用**，与 Remote req 链没有任何连接；`grantGuard = () => true`（旧 `remote-write-service.ts:128`）是 P2-A 有意留下的判定点。

## 2. 修改后的 Remote 写入分流

| 位置 | 改动 |
|---|---|
| `src/main/remote/request-handler.ts` | 新增 `handleWriteProposal()`（:122 起）；在 13 步准入的第 5 步（bound_user）之后插入分流（:236 附近）；写工具**不进** `executeTool`/`TOOL_HANDLERS`/ResultCache。`deps.remoteWrite` 可选——未装配 = `TOOL_NOT_ALLOWED`（fail-closed） |
| 返回结构 | `ok:true + data{ status(真实状态), proposal_id, tool, expires_at(ISO-8601 UTC), executed:false, next_action, deduped }`；与 `okResult` 包装形状一致（`cloud/src/mcp-http/handler.ts:83-92`）；拒绝走 `isError` 语义，映射表 `writeRefusalCode()`（VALIDATION_ERROR/OUTCOME_UNKNOWN→INVALID_ARGUMENTS、PROPOSAL_CONFLICT→PROTOCOL_VIOLATION、GRANT_REVOKED→GRANT_REVOKED） |
| 边界保持 | `REMOTE_TOOLS` 8 只读、`REMOTE_SCOPES` 4 只读、`LOCAL_ALLOWED_REMOTE_SCOPES` 4 只读（均实测未改）；写工具只在 `remote-write.ts` 的内部常量 `REMOTE_WRITE_TOOLS` 里识别，**没有加入任何对外白名单**；Cloud 零 diff |

## 3. Grant Guard 真实身份来源与实现

| 文件 | 改动 |
|---|---|
| **新增** `src/main/remote/remote-write-guard.ts` | 纯函数 `evaluateRemoteWriteGuard({grantId, grants, boundUserId, revokedContexts})`：grantId 非空 → `grants.ready` → boundUserId 非空 → `grantId → grant_ctx` 反查（要求**每一条**同 grantId 的上下文 user 匹配且未撤销）→ 映射不到即拒绝 |
| `src/main/index.ts` | 构造 `RemoteWriteGuardRef { current: null }`（桥接槽）；`RemoteWriteService` 显式传 `grantGuard: (id) => ref.current?.(id) ?? false`（**槽未装配 = false = fail-closed**）；`createRemoteService({ remoteWrite, grantGuardRef })` |
| `src/main/remote/remote-service.ts` | 构造时把真实判定闭包写入 `grantGuardRef.current`，闭包按**引用**读取 `grants`/`revokedContexts`/`boundUserId`——`grant_update`、断线 reset、换账号即时生效，不是启动时快照；`createRequestHandler({ remoteWrite: deps.remoteWrite })` 接线 |

**fail-closed 证据**：`RemoteWriteServiceOptions.grantGuard` 改为**必填**、缺省时构造直接抛错（`remote-write-service.ts:179-181`）；生产桥接槽 `null` → false；Guard 9 项单测（`tests/unit/remote-write-guard.test.ts`）逐分支覆盖；集成测试验证「构造缺 guard 抛错」「撤销后 confirm 拒绝且业务零行」。

**身份键核对**：`revokedContexts` 的真实键是 `grant_ctx`（`remote-service.ts:1344-1346`），所以 guard 通过 `InstalledGrant.grantId → grantCtx` 反查（纯函数实现），**不让客户端提供 grant_ctx**；propose 的 `grantId/clientId` 只来自已验证的 grant（`request-handler.ts:338-341` 既有纪律）。

## 4. Grant / Client 绑定不变量（去重键依据）

- **代码事实**：`cloud/src/db/schema.ts:288` `clientId: text("client_id").notNull()` 是建表固定列；全 `cloud/src` 搜索无任何 `SET client_id` / `.clientId =` 的 UPDATE 路径 → 一个 Grant 从建立起绑定唯一 OAuth Client，不可变。
- **代码断言**：去重查询仍将 `client_id` 放进 WHERE（`mcp-write-operations.ts:findActiveDuplicate`），使「跨 Client 共享 proposal」在 SQL 层不可能，而不是只靠不变量说明。
- **去重键**：`(grant_id, client_id, tool_name, params_digest)`，全部服务端来源 + Zod 解析后参数；`params_digest` 来自 `digestParams`（键排序 canonical JSON，数组保序，`mcp-idempotency.ts:88-99`）。
- **行为表**：`pending_approval`/`approved` → 复用（`deduped=true`，如实反映状态）；`succeeded`/`rejected`/`expired` → 新建；`failed` → 新建 + warning（失败类别由 `failureClassFor` 判定，当前全部有「未提交」证据）；`outcome_unknown` → 拒绝（`OUTCOME_UNKNOWN`，不自动重新提案）。

## 5. Strict Schema 验收

- `src/shared/mcp/tool-schemas.ts`：抽出 `REMOTE_CREATE_RECORD_SHAPE` / `REMOTE_UPDATE_RECORD_SHAPE` / `REMOTE_CREATE_TAG_SHAPE` 作为**单一事实来源**；Local 的 `TOOL_DEFINITIONS[...].input` 仍用 strip（原有 stdio 兼容不变），新增导出 `REMOTE_WRITE_STRICT_INPUTS`（`.strict()` 派生），`RemoteWriteService.propose()` 用 strict 校验。
- 测试：`tests/unit/remote-write-strict-schema.test.ts` 8 项——正常参数、空 patch refine 保留、6 种伪造字段（`approved/confirm/grant_id/user_id/device_id/auto_approve`）逐一 `unrecognized_keys` 拒绝、Local 仍 strip、两侧合法解析结果逐字段一致。
- 集成：伪造字段进入 `req.arguments` → `INVALID_ARGUMENTS`，零提案零业务行（`remote-write-split.test.ts`）。

## 6. Migration 22 与兼容性

| 项 | 内容 |
|---|---|
| SQL | `migrations.ts` 新增 `MCP_WRITE_OPERATIONS_ERROR_CODE_SQL`：`alter table mcp_write_operations add column last_error_code text check (last_error_code is null or last_error_code in (<13 个 RemoteWriteRefusalCode>))`；`migrations` 数组追加 `{ version: 22, name: 'mcp-write-operations-error-code' }`，21 原样保留 |
| Drizzle | `schema.ts` 的 `mcpWriteOperations` 增 `lastErrorCode: text('last_error_code')` |
| 写入点 | `failProposal(db, id, { errorCode, now })` 与 `markFailed(...)` 落码；确认前 guard 拒绝落 `GRANT_REVOKED`，事务 catch 落 `STALE_RECORD/MISSING_REFERENCE/VALIDATION_ERROR/EXECUTION_FAILED` |
| 兼容测试 | 空库→22（列存在）、旧库 21+已有行→22（旧行保留、新列 NULL）、重复执行保护（版本不变、数据不丢）、非法 code 被 CHECK 拒绝；旧 `mcp-write-operations.test.ts` 的两条 migration 断言同步更新到 22 |

## 7. `last_error_code` / `failure_class` 语义

`failureClassFor()`（导出纯函数）：

| 错误码 | 类别 | 可否重新提案 |
|---|---|---|
| `VALIDATION_ERROR` / `STALE_RECORD` / `MISSING_REFERENCE` | `validation_failed` | 修正参数或重读后可重试 |
| `GRANT_REVOKED` | `rejected_before_execution` | 授权恢复后可重试 |
| `EXECUTION_FAILED` | `execution_failed_no_commit` | 可（事务回滚有证据未提交） |
| `OUTCOME_UNKNOWN` | `outcome_unknown` | 否，先人工核实 |

**不建 `failure_class` 列**：当前 `failed` 全部来自「确认后执行前拒绝」或「事务内异常回滚（有证据未提交）」两条受控路径，错误码映射可靠判类（契约冻结 §5.4 允许此方案）。

## 8. Approved 崩溃恢复（真实隔离 SQLite 测试，非 SIGKILL）

`RemoteWriteService.recoverOnStartup()` 扩展：除原有「pending→expired、持久 executing→outcome_unknown」外，新增**全部 `approved` → `expired`**。理由：`approved` 持久存在的唯一途径是「用户最后确认后、业务事务开始前进程中断」，重启后内存 payload 必然丢失，不能仅凭状态重新调用 Handler（任务书 §八）。

测试（`remote-write-migration22-recovery.test.ts`，真实 mkdtemp SQLite）：pending→expired、approved→expired（业务表 0 行）、succeeded 保持、持久 executing→outcome_unknown、succeeded 重放不增行、outcome_unknown 的 confirm 拒绝。**这些是模拟数据库状态恢复测试，不描述为真实 SIGKILL 进程测试**。

## 9. 三个写工具的 Proposal Service 接线与返回结构

- `create_record`/`update_record`/`create_tag` 在 `request-handler.ts` 分流到 `propose({grantId, clientId, toolName, params})`，strict 校验 → 受限去重 → 建 proposal（或复用）→ pending 响应；业务写入仍只由 Renderer 两步确认后的 IPC → `RemoteWriteService.confirm()` → `runClaimedWriteOperation`（**同一 BEGIN IMMEDIATE 事务**，P1 未改）执行，复用 `TOOL_HANDLERS`。
- `get_write_status` **只实现服务层接口** `RemoteWriteService.getStatus(proposalId, {grantId, clientId})`（归属过滤、NOT_FOUND 统一、字段按冻结契约、不返回正文/digest），**未注册 MCP 工具、未开 IPC、未改白名单**。

## 10. UI 安全回归（真机 Electron + CDP）

隔离实例（`BREWPHASE_USER_DATA_DIR=/tmp/r20-ui` + `BREWPHASE_TEST_ISOLATION=1` + seed，按调试端口精确定位 PID 停止，未使用通配 pkill）：

| 检查 | 结果 |
|---|---|
| 初始焦点 | 容器 `DIV`（`tabindex=-1`），**不自动聚焦确认键** |
| Tab 顺序 | 拒绝 → 允许写入 → ✕ → 拒绝（容器内循环） |
| Shift+Tab | 反向循环（允许写入 ← 拒绝 ← ✕） |
| 焦点在弹窗外 + Tab | 拉回弹窗第一项（✕） |
| Esc 关闭 | 卡片消失，焦点还原到打开前的 BODY |
| 首次点「允许写入」 | 仅进入「再确认一次」复核态（按钮变为 返回/确认写入），业务表仍 0 行 |
| 数据库核对 | `records` 0 行；`mcp_write_operations` 1 行 `pending_approval` |

Focus trap 实现在 `RemoteWriteApproval.tsx` 容器层（文档级 keydown，仅弹窗存在时激活），**不改共享 `Modal`**（它被多个表单复用，改动会扩大回归面）；disabled 控件由选择器 `button:not([disabled])` 排除——真机未单独注入禁用态后测 Tab（记为未执行项）。

## 11. 新增 / 修改测试清单

| 文件 | 状态 | 覆盖 |
|---|---|---|
| `tests/unit/remote-write-guard.test.ts` | 新增 9 项 | guard 全分支 fail-closed |
| `tests/unit/remote-write-strict-schema.test.ts` | 新增 8 项 | strict/伪造字段/Local strip 兼容 |
| `tests/integration/remote-write-split.test.ts` | 新增 13 项 | 三写工具分流、pending 结构、8 只读不变、未知工具、无服务 fail-closed、伪造身份、撤销、dedup、跨 Grant、outcome_unknown、guard 构造/确认 |
| `tests/integration/remote-write-migration22-recovery.test.ts` | 新增 12 项 | Migration 22 四类升级、CHECK、failure 分类、getStatus 归属、approved/pending/executing/succeeded 恢复 |
| `tests/integration/remote-write-service.test.ts` | 修改 1 项 | 第 8 项从「strip 后 pending」更新为「strict 拒绝」 |
| `tests/integration/mcp-write-operations.test.ts` | 修改 2 项 | migration 版本断言 21→22（含新列验证） |

## 12. TypeScript / Build / 全量测试

| 命令 | 结果 |
|---|---|
| `npx tsc --noEmit -p tsconfig.node.json` | exit 0 |
| `npx tsc --noEmit -p tsconfig.web.json` | exit 0 |
| `npx electron-vite build` | exit 0（renderer 2,765 kB） |
| `npx vitest run`（最终） | **145 文件通过 / 1 跳过（146）；2472 passed / 6 skipped / 0 failed** |

依赖说明（环境事实）：worktree 独立 `pnpm install --frozen-lockfile --offline` 在 pnpm 10.34.5 的 `symlinkAllModules` 阶段持续 `ERR_PNPM_EIO`（非沙箱、clonefile/hoisted/copy 均试过）。因两分支 `package.json`/`pnpm-lock.yaml` 逐字节一致，按主仓库 node_modules 的**链接形状**在 worktree 重建了 26 个顶层相对软链 + 621 个 `.pnpm` 内部软链 + 12 个 shim/配置（全部指向 worktree 自己的 `.pnpm`，**没有软链主仓库 node_modules**）。安装前后主仓库 `git rev-parse HEAD` 与 `git status --porcelain` 完全一致（3 个未跟踪文件未动），`node_modules/electron-vite` 仍是相对路径 `.pnpm/electron-vite@…`。`better-sqlite3` require + 建表实测通过。

## 13. 未执行 / NOT VERIFIED

| 项 | 状态 |
|---|---|
| 真实 SIGKILL 进程故障注入（六场景） | NOT RUN（本轮只做模拟 DB 状态恢复；完整测试归 P2-B2B-6） |
| Cloud→WSS→Desktop 完整写链路真机验收 | NOT RUN（Cloud 写分发未开、Staging BLOCKED；本轮只验证 Desktop 内部隔离链路） |
| 三客户端（Claude/Grok/ChatGPT）pending/查询体验 | NOT VERIFIED（属 P2-B3） |
| Focus trap disabled 态真机 Tab 测试 | NOT RUN（选择器层排除，未注入过期态后按键） |
| 打包版 / 多显示器 / Retina 缩放 | NOT RUN（沿用 P2-B1.1 记录） |

## 14. Cloud 零 diff / 白名单未变化证据

```text
$ git diff --name-only -- cloud/
（无输出）
$ git status --short | grep -E 'contracts/remote.ts|remote-policy.ts'
（无输出——REMOTE_TOOLS/REMOTE_SCOPES/LOCAL_ALLOWED_REMOTE_SCOPES 均未改）
$ grep -A4 'REMOTE_SCOPES =' Desktop/src/shared/contracts/remote.ts
records:read / tags:read / coffee:read / canvas:read（4 个）
$ grep -A9 'REMOTE_TOOLS =' Desktop/src/shared/contracts/remote.ts
search_records / get_record / list_record_tags / list_beans / list_brews / list_tastings / list_canvases / get_canvas（8 个）
$ git diff --check
（exit 0）
```

本轮**未在 Cloud 写一行**、未注册任何对外写工具、未改 OAuth consent、未部署、未连接生产执行 seed、未修改真实用户数据、未 commit / push。

## 15. 剩余授权撤销竞态（明确记录，不宣称已消除）

- Cloud `revokeGrant` 的 `grant_update` 经 WSS 下发并等 Desktop ack（超时 3s，`cloud/src/mcp-oauth/grant-sync.ts:216-221`）；在「Cloud DB 已撤销 → Desktop 收到帧」的窗口内，本地 `revokedContexts` 尚未更新。本轮的三道检查（propose 前 / confirm 前 / 事务前）读的都是**本地快照**，不能消除这段网络竞态。
- 缓解：Cloud 每次派发实时回查 Grant（`dispatch-guard.ts:143-145`）；同步失败置 `syncLag` 整机 fail-closed（`forwarder.ts:786-801`）；Desktop guard 查不到 ctx 即拒绝；确认路径同步事务内不再等待异步事件。
- **不声称已消除 Cloud 撤销与本地执行之间的所有网络竞态**；完整竞态与 SIGKILL 验收归 P2-B2B-6 / Staging 阶段（当前 BLOCKED）。

---

## 16. 最终 Git 状态

- HEAD `396a8817`，分支 `audit/remote-mcp-write-idempotency`；P2-B1.1 的 10 处修改 + 原有未跟踪产物 + P2-B2A 设计文档 + P2-B2B-1 冻结文档全部保留。
- 本轮新增代码文件：`src/main/remote/remote-write-guard.ts`；新增测试 4 个（见 §11）；修改 `request-handler.ts`、`remote-service.ts`、`index.ts`、`remote-write-service.ts`、`tool-schemas.ts`、`migrations.ts`、`schema.ts`、repo、确认卡组件与 2 个旧测试；新增本报告。
- 主工作区 `promo/mcp-directory-submission` @ `5a53721b` 未触碰；无 commit / push。
