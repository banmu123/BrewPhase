# BrewPhase Remote MCP — P2-B2B-3.1 Cloud Integration Validation & Gate Hardening Report

- 日期：2026-12-10（GMT+8）
- 工作区：`/tmp/bp-audit`，分支 `audit/remote-mcp-write-idempotency`，HEAD `396a8817`
- 基线：60 项（22 处修改 + 38 项未跟踪，含 P2-B1.1 / B2A / B2B-1 / B2B-2 / Migration 22 / B2B-2.1 / B2B-3 全部产物），`git diff --check` exit 0；全部保留，无 reset/clean；主工作区 `promo/mcp-directory-submission` 未触碰；无 commit / push。

```text
P2-B2B-3.1 CLOUD INTEGRATION VALIDATION COMPLETE
REMOTE WRITE PERMISSION: CLOSED
STAGING E2E: BLOCKED
PRODUCTION CONFIGURATION: UNCHANGED
```

---

## 1. PostgreSQL 测试环境启动情况

上一轮 BLOCKED 的原因：Docker daemon 未运行、本地无 PostgreSQL 二进制。本轮处理（未使用任何生产或共享真实用户数据库）：

1. 实测无 `initdb/pg_ctl/postgres`，无 Postgres.app / EDB 安装 → 排除优先级 A（已安装本地 PostgreSQL）。
2. Docker Desktop 已安装但未启动 → `open -a Docker`，等待 daemon 就绪（约 10s）。
3. 按 `cloud/tests/global-setup.ts:12-30` 的官方提示启动**一次性专用容器**：`postgres:16-alpine`，`POSTGRES_USER/PASSWORD=brewphase`（测试专用弱凭据，非生产），`POSTGRES_DB=brewphase_cloud_test`，端口 `54329`（`TEST_DATABASE_URL` 默认值来源：`tests/global-setup.ts` 与 `vitest.config.ts:11-14`）。
4. `pg_isready` 确认接受连接；global-setup 真实执行 **migrations**（`runMigrations(handle.db, migrationsFolder)`），迁移失败会抛错而非跳过。
5. 测试结束后 `docker rm -f brewphase-cloud-test-pg`：容器删除、54329 端口已关闭（`lsof -ti tcp:54329` 空）。**无残留容器、无残留连接**。残留的 `brewphase-cloud-test-pg2` 是 3 天前既有容器，未创建也未删除。
6. 全程未指向 Production `DATABASE_URL`、未跳过 global-setup、未 mock migration、未删改任何测试以换取通过。

## 2. Cloud 全量测试最终结果

| 命令 | 结果 |
|---|---|
| `pnpm typecheck`（`tsc --noEmit`） | exit 0 |
| `pnpm build`（`tsc -p tsconfig.build.json` + copy-assets） | exit 0 |
| `pnpm test`（真实 PostgreSQL 54329，93 文件，fileParallelism:false） | **93 files passed / 1836 tests passed / 0 failed**（exit 0） |
| 纯逻辑套件 `vitest.write.config.ts`（Gate/Registry/Consent/Result/WSS 透传） | 4 files / 29 tests passed |
| Desktop 全量回归（本轮未改 Desktop 代码，实测确认） | **147 files passed / 1 skipped；2487 passed / 6 skipped / 0 failed**（exit 0） |

逐项（任务书三节要求）：

| 套件 | 结果 |
|---|---|
| OAuth（`tests/oauth/*`、`tests/mcp-oauth/*`：authorize/consent/token/refresh/revoke/discovery/CIMD） | PASS |
| Grant（`tests/mcp-grants/*`、`grant-revoke-service`、`consent-grant`） | PASS |
| MCP Handler（`tests/mcp-http/handler|scope|guards|schema|…`） | PASS |
| MCP Tool Registry（`schema.test.ts` 8 只读逐字段 + `write-tools.test.ts` 三写逐字段） | PASS |
| Scope（`scope.test.ts`：list 过滤 / 403 只报缺项 / 收窄即时生效） | PASS |
| Consent（`auth-pages`、`consent-route`、`consent-submit`、`write-consent`） | PASS |
| WSS Link（`tests/link/*`：handshake/forward/concurrency/rotate/sync-lag/dispatch-race/request-registry） | PASS |
| Request Dispatch（`dispatch-race`、`write-wss-dispatch` 6 状态透传） | PASS |
| Result Serialization（`write-consent` 中 okResult/errorResult + `write-wss-dispatch`） | PASS |

**过程诚实记录**：中途两次全量运行出现过 `consent page failed: 400` / `login page failed: 400` 的 flaky（跨文件限流桶与 DB 状态竞争），单文件复跑通过；最终一次完整运行为 1836/1836 全绿（exit 0）。未修改任何断言来绕过该 flaky。

## 3. Gate 状态矩阵（`cloud/src/mcp-http/write-gate.ts`，本轮已加固）

| # | 输入 | 结果 | reason |
|---|---|---|---|
| 1 | 全缺失 | 关闭 | `node_env_not_staging`（先判环境） |
| 2 | `NODE_ENV=staging`，其余缺失 | 关闭 | `missing_enable_flag` |
| 3 | enable=`true`/`1`/`yes`/`TRUE`/`staging` | 关闭 | `invalid_enable_flag` |
| 4 | deployment kind 缺失 / `development` | 关闭 | `missing_deployment_kind` / `invalid_deployment_kind` |
| 5 | staging URL 缺失 / 尾斜线不一致 | 关闭 | `missing_staging_base_url` / `base_url_mismatch` |
| 6 | `NODE_ENV=production` + 其余四项全开 | **关闭** | `production_forbidden` |
| 7 | `NODE_ENV` ∈ {development,test,`staging `(尾空格),`STAGING`,``,`qa`,undefined} | 关闭 | `node_env_not_staging` |
| 8 | 五条件齐备（`NODE_ENV=staging` + 四开关精确值） | **开启** | `enabled` |
| 9 | Kill Switch=`1` + 五条件齐备 | 关闭 | `kill_switch`（优先级最高） |
| 10 | Kill Switch=`0` + 五条件齐备 | 开启 | `enabled` |

`tests/mcp-http/write-gate.test.ts` **10 项**覆盖以上全部行（含 8 个非 staging 值的逐一拒绝）。

## 4. NODE_ENV 精确判断（本轮安全修复）

- 旧实现：`if (NODE_ENV === 'production') 拒绝;` 其余继续 → **`!== production` 过宽**（development/test/undefined/空串/非法值都能进入后续判定），等于把「非生产」当 Staging。
- 修复：`write-gate.ts` 增加 `if (env.NODE_ENV !== 'staging') return { enabled:false, reason:'node_env_not_staging' }`，位置在 production 硬拒之后、enable flag 之前。
- `cloud/src/env.ts:14` 的 `NODE_ENV` 枚举 `development|test|production` → **增加 `staging`**（否则 Cloud 在 staging 下会因 schema 校验无法启动）；`Env.nodeEnv` 类型同步（`:133`）。
- 影响面：所有 Gate 调用点（`handler.ts` 每请求、`link-server.ts` 每次链路构造）自动采用新语义；未改任何生产配置。

**Gate 能证明什么 / 不能证明什么**：
- 能证明：给定 `Env` 字段时，写能力的开放条件被精确约束为「显式 Staging 五项一致」；任何单点缺失/误设/生产环境都 fail-closed；Kill Switch 可即时否决。
- **不能证明**：`staging-isolated` 只是一个字符串声明，它**不**证明数据库、OAuth Client、WSS、Device 注册空间真的与 Production 隔离。隔离必须由部署证据（§5）证明，不能由 Gate 布尔值推断。

## 5. Staging 隔离核查清单（实际来源检查，非名称判断）

| 项目 | 核查结果 | 证据 |
|---|---|---|
| Cloud API | 无独立 Staging Endpoint（仓库仅一份 `deploy/compose.yaml` + `Caddyfile`；生产 `api.phase.commitbrew.com`） | BLOCKED |
| PostgreSQL | 无独立 Staging 实例；本轮临时容器仅用于**测试**（`brewphase_cloud_test`），不是 Staging 运行时库 | BLOCKED（Staging DB） |
| OAuth Client | 无独立 Staging Client ID（生产 Google/GitHub OAuth App 凭据由 `.env` 注入） | BLOCKED |
| OAuth Secret | 无独立来源（仅 `.env.example` 键名，未读取/未输出任何值） | BLOCKED |
| WSS | 与 Cloud 同进程同端口的单一链路服务，无独立连接命名空间 | BLOCKED |
| Device | 无专用 Staging 设备（既有设备均注册在生产账号下） | BLOCKED |
| User | 无专用测试账号 | BLOCKED |
| Grant | 无在 Staging 签发的 Grant（`resource` 绑定会使跨环境授权被 `GRANT_CONTEXT_INVALID` 拒绝，`dispatch-guard.ts:146-149`） | BLOCKED |
| MCP Endpoint | 无 staging URL（无 `staging.*` 域名/第二套部署产物） | BLOCKED |
| Deployment | 无独立 Staging 发布目标 | BLOCKED |

结论：**STAGING E2E: BLOCKED**。本轮 PostgreSQL 集成测试用的是**本机一次性测试库**，它证明的是 Cloud 代码在真实 PostgreSQL 上的正确性，**不是** Staging 隔离环境。

## 6. tools/list 与 tools/call 双层权限证据

| 证据层 | 内容 | 结果 |
|---|---|---|
| 发现阶段纯函数 | `toolsForScopes(scopes, writeEnabled=false)`：默认仅 8 只读；`writeEnabled=true` 时按 scope 追加三个写工具；缺 scope 不出现（`write-tools.test.ts` 6 项） | PASS |
| 执行阶段 Gate（handler） | `handler.ts` 回调第 0 道：`isRemoteWriteTool(tool) && !scope.writeEnabled → errorResult(TOOL_NOT_ALLOWED)`，**每次请求重算 gate** | PASS（代码 + Gate 单测） |
| 执行阶段 Gate（dispatch） | `dispatch-guard.ts:152-160` 独立检查 `writeEnabled`，`writeEnabled` 默认 false（`ForwarderDeps`） | PASS（代码 + 单测覆盖 Gate 值） |
| 路由 scope 预检 | `mcp-http.ts:222-226` 对 `tools/call` 解析正文，写工具缺对应 scope → 403 只报缺的那一个 | PASS（`scope.test.ts` 11 项） |
| 未注册工具 | gate 关闭时写工具不注册；直接 call → 路由 403 或协议错误，**`link.calls` 恒 0**（不改依赖隐藏） | PASS（`scope.test.ts`「未知/写工具…绝不派发」） |
| gate 开启的完整 HTTP 路径（staging NODE_ENV 下 list 可见 + call 派发） | 测试 harness 在 `NODE_ENV=staging` 下登录/同意页返回 400（harness 限制，非产品缺陷），无法构造该组合 | **NOT RUN**（已如实标注；该路径的 list 过滤由纯函数测试、dispatch 由 WSS 透传测试分别覆盖） |

## 7. Cloud / Desktop Scope 信任边界（明确架构决定）

| 问题 | 代码事实 |
|---|---|
| Cloud 从哪取得已认证写 Scope | `authorize.ts:185`：`effectiveScopes = claims.scope ∩ session.issuedScope ∩ grant.scopes`——**三层交集**，写 scope 必须在 token、session、grant 三处同时存在 |
| 写 Scope 是否与 Grant/OAuth Client 绑定 | 是。grant 行 `client_id` 为建表固定列（`db/schema.ts:288`，全库无 UPDATE 路径）；`scopes` 为 grant 列，变更走 epoch+1（`forwarder.ts:846-848`） |
| WSS Device 身份如何确认请求来自可信 Cloud | 设备 token（`token_hash`）+ 握手签名 + `resource` 绑定；`admitDispatch` 三身份一致（`dispatch-guard.ts:107,138-142,176-178`） |
| Desktop 从哪获得 proposal 的可信 Grant 身份 | `grant_ctx` → `InstalledGrant{grantId, clientId, boundUserId, scopes(4 只读), epoch}`（`grant-context.ts:28-47`）；proposal 行的 `grantId/clientId` 由 propose 时同源写入 |
| Desktop Guard 能检查哪些维度 | grantId→ctx 映射存在、`boundUserId` 一致、`revokedContexts` 未命中（`remote-write-guard.ts:52-74`）；查不到映射即拒绝 |
| Desktop Guard 是否验证写 Scope | **不能**。WSS 下发的 `grant_ctx.scopes` 被 `filterScopes` 过滤为 4 只读（`handshake.ts:298-308`、`forwarder.ts:850`），写 scope 从未到达 Desktop。**这是明确的架构决定：Cloud 是写 Scope 的唯一权限权威；Desktop 只做身份 + 撤销 + 只读 scope 交集。** |
| Cloud 是否可能把写请求转发给另一用户 | 结构上不能：只按 `lookupByUser(userId)` 路由 + `admitDispatch` 校验 `mcp_grants.user_id == mcp_devices.user_id == 认证用户`；错误设备无该 grant_ctx → `GRANT_CONTEXT_INVALID` |
| Desktop 身份不匹配时是否 fail-closed | 是：`request-handler.ts:229-234`（USER_MISMATCH）、`:196-214`（grant 未知/撤销）、Guard 缺失即 false |

风险边界：若 Cloud 侧 device/grant 映射被攻破，攻击者仍只能拿到**该用户自己设备**的上下文（三身份校验是逐次数据库读取，非缓存）；Desktop 的 `boundUserId` 与 Guard 会拒绝任何跨账号引用。未验证项：真实恶意 Cloud 场景下的端到端渗透测试（NOT RUN）。

## 8. Grant / OAuth Client / Device 绑定验证

`admitDispatch` 每次派发重查：连接归属 → rotating → grant 存在/归属/未撤销/`resource` → 工具白名单+scope（写工具用 grant **原始** scopes，`dispatch-guard.ts:168-172`）→ 设备存在/归属/status/token 寿命。`forwarder.ts:1013-1024` 再核对 grant_ctx 映射与 epoch；`:1161-1166` 发送前复核。全部为数据库实时读取，无进程缓存（`mcp-http.ts:202-220` 同理）。Cloud 验证成功 ≠ Desktop 授权成功——Desktop 自有 Guard 独立运行且未被放宽。

## 9. Kill Switch 实际行为（如实区分三层）

| 问题 | 实际行为 | 证据 |
|---|---|---|
| 阻止新 `tools/call` | **是**，下一次请求即生效（handler 每请求重算 gate） | `handler.ts` 回调第 0 道 |
| 阻止新 WSS Dispatch | **是，但需重启**：`link-server.ts` 的 `writeEnabled` 在链路构造时计算一次；不重启时新写请求已在 handler 层被拒，**不会走到 dispatch** | `link-server.ts:367-380` |
| 阻止工具列表暴露 | **是**，下一次 `tools/list` 即隐藏写工具 | `handler.ts` 注册循环 |
| 影响已创建 pending proposal | **不影响**：proposal 是 Desktop 本地 SQLite 行，Kill Switch 不触达 Desktop；用户仍可在 Desktop 两步确认后执行写入 | `mcp_write_operations`；confirm 全本地 |
| 影响已 approved / 已成功操作 | 不影响（本地状态机） | `write-operation-runner.ts` |
| 影响 Desktop 本地两步确认 | 不影响 | `RemoteWriteApproval.tsx` |
| 影响历史成功记录 | 不影响 | — |

**因此不得宣传为「全部远程写入即时停止」**：准确表述是「**新远程写请求即时停止**（含列表隐藏与调用拒绝）」；已存在的 Proposal 仍可能被本人在 Desktop 确认执行。若要撤销已存在的 pending proposal，需要独立的 **Pending Remote Proposal Invalidation** 机制（本阶段不实现，设计要点：Cloud 侧记录 grant→proposal 映射的撤销信号不可行——proposal id 只在 Desktop；可行方向是 Desktop 在 grant 撤销时把该 grant 的 pending 提案批量置 `expired`，这属于 P2-B2B-5 范畴）。

## 10. WSS 状态与响应序列化测试

`tests/mcp-http/write-wss-dispatch.test.ts`（8 项，真实 `resSchema` + 真实 `RequestRegistry` + 真实 `okResult/errorResult`）：六种状态（pending_approval / deduped / approved / succeeded / failed / outcome_unknown）的 data 逐字段到达 structuredContent；`outcome_unknown` 保留 `may_have_committed:true`、`retryable:false`、`next_action:verify_business_state`、原 `proposal_id`，**不含** `INVALID_ARGUMENTS` 与 `"executed":false`；错误响应走 `isError:true` 且无 structuredContent。Cloud 不自动二次 dispatch（`forwarder.ts` 无重派路径；超时仅 cancel）。

## 11. 修复文件与原因

| 文件 | 修改 | 原因 |
|---|---|---|
| `cloud/src/mcp-http/write-gate.ts` | NODE_ENV 精确 `staging`；新增 `node_env_not_staging` 原因码；注释更新 | 任务书四节：`!== production` 过宽，属安全缺陷 |
| `cloud/src/env.ts` | `NODE_ENV` 枚举 + `staging`；`Env.nodeEnv` 类型同步 | 与 gate 语义一致，否则 staging 无法启动 |
| `cloud/tests/mcp-http/write-gate.test.ts` | 改为精确 staging 基准；新增 8 个非 staging 值逐一拒绝；拆出 `missing_enable_flag` 用例 | 对应测试（任务书要求） |
| `cloud/tests/mcp-http/scope.test.ts` | 「写工具绝不派发」用例按 403/协议错误两形态断言 | 路由 scope 预检现在先于 SDK 拦截写工具（更严格），旧断言对空 body 做 JSON 解析会崩 |

未改：Desktop 任何代码、Desktop 白名单、Desktop Guard、`allowed_tools`、OAuth 生产配置、部署文件。

## 12. Production 零配置变更证据

- 未创建/修改任何 Production 资源；未部署；未向任何环境写入开关变量。
- `git diff` 中 Cloud 仅有上述 4 个文件（3 源码/测试 + 1 测试），`link-server.ts:889` 的 `allowed_tools: [...REMOTE_TOOLS]` 仍为 8 个只读，`cloud/deploy/*` 未改。
- 一次性测试容器使用独立库名 `brewphase_cloud_test`、弱测试凭据、仅监听本机 54329，跑完即删。
- 未输出任何 Secret/Token/Cookie/数据库密码/私钥（全程只列键名与存在性）。

## 13. 尚未完成 / NOT RUN

| 项 | 状态 |
|---|---|
| 独立 Staging 环境与真实 E2E | **BLOCKED**（§5 全表） |
| gate 开启的完整 HTTP `tools/list`+`tools/call` 组合用例 | **NOT RUN**（harness 在 staging NODE_ENV 下登录页 400） |
| 三客户端（Claude/Grok/ChatGPT）真实写入 | NOT RUN（P2-B3，需 Staging） |
| 真实 SIGKILL 进程故障注入 | NOT RUN（P2-B2B-6） |
| Pending Remote Proposal Invalidation（Kill Switch 无法撤销已有 proposal） | 未实现（设计要点见 §9，属后续阶段） |
| Cloud 全量测试的 flaky 修复（consent 400 跨文件竞争） | 未修（记录在案；最终运行全绿） |

## 14. Staging 建设资源需求（进入真实 E2E 的准入标准）

| 资源 | 具体要求 | 验收方式 |
|---|---|---|
| Cloud API | 独立域名（如 `staging-api.<domain>`）+ 独立 compose/部署目标 | DNS + 部署清单 + 健康检查 |
| PostgreSQL | 独立实例或独立库（非生产库、独立凭据） | 连接串来源 + 库名 + 无法访问生产库的反证 |
| OAuth Client | 独立 Google/GitHub App（独立 Client ID、独立 redirect_uri 指向 staging 回调） | 授权页显示 staging 回调 + token 的 `aud`/`resource` 指向 staging |
| OAuth Secret | 独立 secret 存储（不写入仓库、不打印值） | 部署环境变量存在性检查（脱敏） |
| WSS | staging 独立 link 端点与实例 | 握手 `resource` 指向 staging |
| Device | 专用 staging 测试设备（独立注册） | `mcp_devices` 行属 staging 库 + 本地 userData 隔离目录 |
| User | 专用测试账号（不用真实个人账号） | 登录后 user_id 属 staging 库 |
| Grant | 在 staging 签发（`resource` 绑定 staging） | grant 行 `resource` 字段 |
| MCP Endpoint | 客户端配置指向 staging `/mcp` | 客户端实际请求日志 |
| 开关 | `NODE_ENV=staging` + 四开关精确值 + Kill Switch 未开 | 启动日志（只记录 reason 码，不记录值） |
| 准入标准 | 以上全部满足 + 一次只读工具基线 + 一次写工具 pending（不确认）+ Kill Switch 演练 | 逐项证据留存后才可进行真实确认写入 |

---

最终 Git 状态：HEAD `396a8817`，无 commit/push；P2-B1.1 至 P2-B2B-3 的全部改动与未跟踪产物保留；主工作区未触碰。
