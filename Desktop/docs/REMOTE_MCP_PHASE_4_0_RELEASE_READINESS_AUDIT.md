# Phase 4.0 — Remote MCP V1 Release Readiness Audit

> 仓库：`banmu123/BrewPhase`｜分支：`chore/remote-mcp-v1-audit`
> 审计基线：`806db69d67d916a92f1574b9e9955f71559b94fd`
> 审计日期：2026-12-07
> 审计性质：**只读审计**。未连接生产服务器、未执行部署、未修改源码/测试/配置、
> 未向任何生产端点发请求。本文件是本次唯一新增物。
> 历史报告（Phase 1.3.x / 3.x / 部署 README）仅作线索，结论一律以当前源码与 CI 为准。

---

## 0. 结论摘要

**发布结论：CONDITIONAL GO**（允许进入受控 staging / 小范围内测；**不允许**对外宣称生产可用）。

| 维度 | 结论 | 依据 |
|---|---|---|
| Code Readiness | **READY** | 8 个只读工具、OAuth/Session/Grant、WSS 握手、撤销、Kill Switch 均有源码 + 测试证据；未发现 P0 |
| Deployment Artifact Readiness | **READY** | compose / Caddyfile / Dockerfile / preflight / migration 资产 / CI 全部通过（run 47737851478） |
| Staging Readiness | **READY WITH CONDITIONS** | 制品可部署；须按 `cloud/deploy/README.md` §16 清单执行，WSS 9 项与真实客户端验收在 staging 完成 |
| Production Readiness | **NOT READY** | 3 项 P1 全部为「真实环境未验收」，仓库内无法关闭 |

风险计数：**P0 = 0｜P1 = 3｜P2 = 6｜P3 = 3**。

一句话：**仓库层面能证明的都证明了；真实世界里在当前基线上没有一条可复算的验收记录。**

---

## 1. 审计基线与 Git 状态

```
$ git branch --show-current
chore/remote-mcp-v1-audit
$ git rev-parse HEAD
806db69d67d916a92f1574b9e9955f71559b94fd
$ git rev-parse origin/chore/remote-mcp-v1-audit
806db69d67d916a92f1574b9e9955f71559b94fd
$ git status --short
（空）
```

- 分支正确、HEAD == 远程、工作区干净；未 reset / force push / 改写历史。
- 审计手段：读源码与测试 → 复核 GitHub Actions 的 job/step → 读部署文件与运维文档。
- **未做**：SSH、部署、DNS、OAuth 控制台、生产 Secret、生产迁移、生产端点请求。

---

## 2. 架构摘要（当前实现）

```
MCP Client (ChatGPT)
   │  HTTPS  /mcp（JSON-RPC，Bearer）
   ▼
Caddy :443 ──► Cloud :3000（HTTP + WSS 同端口）──► PostgreSQL 16（内网）
                    │  WSS /device-link（device_token + Ed25519 hello）
                    ▼
              BrewPhase Desktop（主进程）
                    │  request-handler：准入 → 缓存 → executeTool → 审计 → res
                    ▼
              本地 SQLite（业务数据从不离开设备）
```

| 层 | 关键文件 | 职责 |
|---|---|---|
| MCP HTTP | `cloud/src/mcp-http/{handler,authorize,guards,tools}.ts` | 请求体限长、Host/Origin、Bearer→Session→Grant、tools/list / tools/call |
| OAuth AS | `cloud/src/mcp-oauth/*` | discovery、authorize、consent、token、refresh、revoke、CIMD |
| Grant/设备 | `cloud/src/mcp-grants/routes.ts`、`cloud/src/mcp-devices/*` | 用户撤 Grant、设备注册/确认/轮换/撤销 |
| WSS | `cloud/src/link/*` | Upgrade 预检、hello 验签、心跳、转发、syncLag、RequestRegistry |
| Desktop | `Desktop/src/main/remote/*` | 连接状态机、grant 上下文、结果缓存、请求处理、审计 |
| Local MCP | `Desktop/src/main/mcp-bridge/*` | 本地 Unix socket / Named Pipe，只服务本机 AI 客户端 |

**单副本是架构前提**：`ConnectionRegistry` 与 `RequestRegistry` 都是进程内状态
（`cloud/src/link/connection-registry.ts` 头注释、`request-registry.ts`），
没有 Redis / 共享路由表；见 P2-2 的运行时边界。

---

## 3. 八个只读工具与权限面

### 3.1 实际清单（两侧常量逐项一致）

| # | 工具 | Scope | Cloud 定义 | Desktop 常量 | 执行入口 |
|---|---|---|---|---|---|
| 1 | `search_records` | `records:read` | `mcp-http/tools.ts` | `shared/contracts/remote.ts` `REMOTE_TOOLS` | `TOOL_DEFINITIONS` → `executeTool` |
| 2 | `get_record` | `records:read` | 同上 | 同上 | 同上 |
| 3 | `list_record_tags` | `tags:read` | 同上 | 同上 | 同上 |
| 4 | `list_beans` | `coffee:read` | 同上 | 同上 | 同上 |
| 5 | `list_brews` | `coffee:read` | 同上 | 同上 | 同上 |
| 6 | `list_tastings` | `coffee:read` | 同上 | 同上 | 同上 |
| 7 | `list_canvases` | `canvas:read` | 同上 | 同上 | 同上 |
| 8 | `get_canvas` | `canvas:read` | 同上 | 同上 | 同上 |

### 3.2 权限一致性（三层，缺一不可）

| 层 | 判据 | 位置 |
|---|---|---|
| Cloud 派发 | `isRemoteTool` → `scopeForTool` → `grant.scopes` 包含所需 scope | `cloud/src/link/dispatch-guard.ts` 第 4 步 |
| Desktop 准入 | 工具 ∈ `REMOTE_TOOLS` → scope ∈ `effectiveScopes(grant)` → 工具 ∈ `effectiveTools(scopes, allowed_tools)` | `Desktop/src/main/remote/request-handler.ts` 第 6/7/8 步 |
| 执行层 | `executeTool` 内部再判 `TOOL_DEFINITIONS` 与 scope | `Desktop/src/main/application/mcp-tools/tool-executor.ts` |

- **工具面是常量不是并集**：`effectiveTools()` 只做交集（`remote-policy.ts`），
  Cloud 传任何 `allowed_tools` 都不会扩张。
- **一致性由测试钉住**：`cloud/tests/mcp-http/schema.test.ts` 直接 import Desktop
  的 `TOOL_DEFINITIONS`，逐字段比对描述、JSON Schema、scope 与数量（恰 8 个）；
  `Desktop/tests/unit/remote-policy.test.ts` 断言 8 个全只读、与 `TOOL_DEFINITIONS`
  的 scope 一致、`toolsForScopes` 不返回写工具。
- **无写工具**：`create_record` / `update_record` / `create_canvas` 不在
  `REMOTE_TOOLS`；`remote-policy.test.ts:107` 显式传入写工具名断言被过滤。

**判断**：8 个只读工具、Schema 与 Scope 一致、权限三层校验；未发现新增或隐藏工具。

---

## 4. OAuth / Session / Grant 安全审查

### 4.1 三类身份严格分离

| 身份 | 形态 | `aud` / 判据 | 证据 |
|---|---|---|---|
| 用户 JWT（Desktop 登录） | JWT HS256 | `aud = brewphase-desktop`（常量） | `cloud/src/sessions/jwt.ts` |
| MCP Access Token | JWT HS256 | `aud = BASE_URL/mcp`（资源 URI，jose 强制） | `cloud/src/mcp-oauth/tokens.ts` 头注释 + `audience` 校验 |
| Device Token | 不透明随机串 `bp_dev_…`，只存 sha256 | 前缀 + 哈希命中 + `status=active` + `token_expires_at` | `cloud/src/mcp-devices/device-token.ts` |

- Grant 的 `user_id` **只**来自 `authClaims.userId`（`mcp-grants/routes.ts`），
  请求体不参与；Gateway 侧 `admitDispatch` 的 `userId` 只来自 MCP JWT `sub`。
- 设备 token 与 MCP token 不可能混用：前缀、表、`aud` 三重不同；`tokens.ts`
  注释明确「不靠密钥分离，靠 `aud` + `iss` 强制校验」。

### 4.2 OAuth 流程逐项

| 项 | 实现 | 证据 | 判断 |
|---|---|---|---|
| AS Metadata / PRM | 从 `BASE_URL` 推导，只声明已实现能力 | `mcp-oauth/discovery.ts` | ✅（CIMD 声明见 P2-1） |
| PKCE | 强制 `S256`，challenge 必须 43 字符 base64url | `authorize-flow.ts` `validateAuthorizeParams` | ✅ |
| redirect_uri | 与注册值**逐字符**比较，拒绝未注册值 | 同上 | ✅ |
| Consent | 浏览器会话 Cookie（独立签名密钥）+ CSRF + TOFU；scope 只能收窄 | `consent-flow.ts`、`browser-session.ts`、`enablement.ts` | ✅ |
| Code 兑换 | 单事务：`FOR UPDATE` → 校验 code/client/redirect/resource/PKCE → 条件消费 → 建 Session + 第一代 Refresh | `token-flow.ts` `exchangeAuthorizationCode` | ✅ |
| Refresh 轮换 | 旧代标 `consumed_at`、新代入库，部分唯一索引防并发 | `sessions.ts` `rotateMcpRefreshToken` | ✅ |
| 重放检测 | 超 30s 宽限 → 同事务撤该 Session（`refresh_reuse`） | 同上 | ✅ |
| RFC 7009 | **只撤一条 Session**，`mcp_grants` 零写入，不发 `grant_update` | `revoke-flow.ts` | ✅ |
| Grant 撤销 | 同事务撤 Grant + 全部 Session + 审计，提交后通知 | `sessions.ts` `revokeMcpGrantAndSessions` | ✅ |
| CIMD mismatch | 版本 CAS 命中 1 行后同事务撤该 `client_id` 全部 Grant/Session（跨用户） | `cimd-registry.ts` `applyTerminalOnExistingRow` | ✅ |
| Scope 收窄 | 同一行 Grant，旧 ctx revoke→ack→install 新 ctx，未 ack 不可路由 | `consent-flow.ts` + `grant-sync.ts` + `forwarder.replaceGrant` | ✅ |
| Session / Grant 生命周期 | 独立：Session 有 90 天绝对期限，Grant 无到期但可撤销 | `sessions.ts` 常量 | ✅ |

### 4.3 回调地址（两类必须分开）

| 用途 | 路由 | 部署文档登记 |
|---|---|---|
| Desktop 登录（Google/GitHub） | `/oauth/callback/:provider`（`routes/oauth.ts`） | `cloud/deploy/README.md` 第 1、2 条 |
| Remote MCP 授权（Google/GitHub） | `/mcp/oauth/callback/:provider`（`routes/mcp-oauth.ts`） | 第 3、4 条 |
| ChatGPT 的 `redirect_uri` | **Client 侧**，不登记在 Cloud 控制台 | README 明确区分 |

四条 Provider 回调与代码路由逐条一致；未发现把 MCP 回调写成 Desktop 回调的地方
（`mcp-oauth.ts:593` 注释显式禁止）。

---

## 5. WSS / Device / Kill Switch

### 5.1 Upgrade 预检顺序

`link-server.ts` `handleUpgrade`：lifecycle → path → **Host** → **Origin** →
**subprotocol** → token 形态 → 握手。Host 与 HTTP 侧共用 `normalizeHost`；
Origin 精确匹配（无通配、无端口忽略）；子协议必须是 `brewphase.remote.v1`。

### 5.2 hello 验签（顺序即安全）

`link/handshake.ts` `verifyHandshake`：
token_hash 命中 → `status=active` → `token_expires_at` → `|now-ts| ≤ 120s` →
Ed25519 验签 → **原子 nonce** → 版本协商。
验签早于 nonce（防未认证流量灌表）；时间偏差早于验签（省一次公钥重建）。

### 5.3 核心安全不变量

| # | 不变量 | 实现证据 | 测试证据 |
|---|---|---|---|
| 1 | 每次派发都回查数据库 | `dispatch-guard.ts` `admitDispatch`（grant/user/resource/scope/device/token） | `cloud/tests/link/grant-sync.test.ts`、`dispatch-race.test.ts` |
| 2 | 数据库是最终边界，通知失败不影响 | `forwarder.ts` 通知失败只置 `syncLag`，不回滚 DB | `sync-lag.test.ts` |
| 3 | Desktop 执行前再查授权 | `request-handler.ts` 第 4/5 步（ctx / 撤销 / 绑定） | `Desktop/tests/integration/remote-admission.test.ts` |
| 4 | 撤销后不能吃旧缓存 | 撤销时 `cache.dropGrantContext`；准入在缓存之前 | `remote-admission.test.ts:249`（撤销前缓存不回放） |
| 5 | 未 ack 的 grant 不可路由 | `installGrant` 先登记 `installed=false`，dispatch 拒 | `forwarder.ts:377`、`grant-sync-consent.test.ts` |
| 6 | 收窄顺序：旧 ctx 先撤，ack 后才装 | `replaceGrant` → `revokeInstalled` → `installGrant` | `grant-sync-consent.test.ts` |
| 7 | 设备撤销 ≠ Grant 撤销 | `mcp-devices/routes.ts` 只改设备状态；`dispatch-guard` 单独判设备 | `cloud/tests/mcp-devices/manage.test.ts` |
| 8 | 重启不假设内存表存在 | 连接表纯内存；重连走 `hello_ok` 快照（只含未撤销 Grant） | `handshake.ts` `loadGrantRows`、`link-server.test.ts` |
| 9 | 单副本有启动断言与可观测 | `env.ts` 拒绝 `replicas > 1`；`/ready` 报 `instance_id` / `connection_count` | `cloud/tests/scripts/*preflight*`（见 §8） |
| 10 | Host/Origin/子协议不放宽 | `allowed-origins.ts` 精确集合；`link-server` 403/400 | `allowed-origins.test.ts`、`link-server.test.ts` |

### 5.4 Kill Switch（主进程真实生效）

`remote-service.ts`：
- 唯一判据 `accessEnabled()`，gating 连接门禁、退避重连、入站帧、请求准入；
- `disable()`：内存置 false → 落盘 → `cache.clear()` → 清 grant ctx → `status{false}`
  + `bye{disabled}` → `close(1000)` → 等在途配对收敛；
- 门禁判 disabled 时还会 `clearTimers` + `abortAttempt` + 关 socket（不建新连接）；
- `REMOTE_ACCESS_VISIBLE` 只影响界面（测试显式断言）。

测试：`Desktop/tests/integration/remote-kill-switch.test.ts`（state.json 缺失/损坏 →
零连接；disable 真断；关闭期间入站帧不改状态；快速开关只留一条连接；落盘失败
fail-closed）。

### 5.5 Local MCP 隔离

`Desktop/src/main/index.ts` 无条件启动 `BridgeServer`（与 Remote 开关无关）；
`mcp-bridge/request-router.ts` 只 import 本地 DB / 工具层，**无任何 Cloud 客户端**。
Remote 关闭不影响 Local；Local 不经过 Cloud（Unix socket / Named Pipe，权限 0600/ACL）。

---

## 6. 隐私、日志与审计

### 6.1 Cloud

| 检查 | 实现 | 证据 |
|---|---|---|
| 请求日志不含头/体 | 只记 method / pathname / status / duration | `app.ts` |
| 日志字段脱敏 | 按键名分段匹配（token/code/secret/authorization/password/refresh/verifier/nonce/cookie） | `logger.ts` `redact()` |
| 哨兵测试 | token / arguments / 结果正文 / 完整 jti 均不进日志 | `cloud/tests/mcp-http/logging.test.ts`、`cloud/tests/logger.test.ts` |
| 数据模型不存业务内容 | 13 张表：users / identities / sessions / oauth* / devices / grants / clients / auth* / refresh；**无参数或结果列** | `cloud/src/db/schema.ts` |
| 无 SQLite 依赖 | Cloud 依赖列表无 `sqlite` / `better-sqlite3`；业务数据只在 Desktop | `cloud/package.json` |

### 6.2 Desktop

- 审计字段白名单：`clientId / toolName / entityType / entityId / success / errorCode /
  idempotencyKey`，**不记参数、正文、token、路径**（`mcp-bridge/audit-log.ts` 头注释）。
- Remote 日志不打印帧内容与参数：`Desktop/tests/integration/remote-logging.test.ts`。
- 审计语义（3.4.4/3.4.5 已固化）：一次 req 至多一行；缓存回放按 `cached.ok`；
  本地 deadline 决定 `REQUEST_TIMEOUT`；Cloud 结算不反推 `success`；cancel 不改写审计。

### 6.3 残余风险

- `redact()` 只按 **key** 脱敏，字符串值原样输出：若某条错误消息里带 SQL、绝对路径
  或主机名，会原样进日志（`health.ts` 记 `error.message` 属此类）。
- `auth_events.detail` 是 jsonb：当前调用点只写 reason / 计数 / ipHash / clientId 等，
  **没有任何调用点写业务参数或结果**；但结构上允许将来写入，需 code review 约束。
- 无日志保留期与轮转策略（容器 stdout，依赖 Docker 默认 json-file）。

---

## 7. CI 与构建证据（已重新核实）

| 项 | 值 |
|---|---|
| Workflow | `Cloud CI`（`.github/workflows/cloud-ci.yml`） |
| Run ID | `47737851478` |
| HEAD SHA | `806db69d67d916a92f1574b9e9955f71559b94fd`（= 审计基线） |
| Event / Branch | `push` / `chore/remote-mcp-v1-audit` |
| 结果 | `completed / success`，attempt 1，2026-12-07T02:46:27Z → 02:51:43Z |

Job 与 Step 级结果（全部 success）：

| Job | 关键 Step |
|---|---|
| `Typecheck · Lint · Test · Build`（16 步） | Typecheck ✅ / Lint ✅ / **Test (real PostgreSQL)** ✅ / Build ✅ / Verify migration assets ✅ |
| `Docker image & deploy artifacts`（17 步） | Compose config 与约束断言 ✅ / Docker build ✅ / 镜像无 devDependencies ✅ / **生产 preflight** ✅ / preflight 负例可失败 ✅ / **迁移执行两次（幂等）** ✅ / Caddyfile 校验与负例 ✅ |

**CI 证明了什么**：Cloud 源码可编译、lint 干净、真实 PostgreSQL 上测试通过、镜像可构建、
生产预检与迁移脚本、compose 约束、Caddyfile 均可用。

**CI 没有证明什么**：生产服务器已部署、DNS/TLS 可用、Provider 控制台已配置、
真实 ChatGPT 授权成功、真实 Desktop 的 WSS 连接成功、生产备份可恢复。
另：**Desktop 侧没有 per-commit / PR 的 CI 门禁**——只有 tag `desktop-v*` 或手动触发的
`desktop-release.yml` 会跑 `typecheck` + `pnpm test`（vitest），e2e（Playwright）仍只在
本机执行 → P2-4。

---

## 8. 部署与基础设施审查

| 检查 | 结论 | 证据 |
|---|---|---|
| 只有 Caddy 发布 80/443 | ✅ | `compose.yaml`：cloud/db 无 `ports`；db 只挂 `data`（`internal: true`） |
| Cloud 不直接暴露 | ✅ | `expose: 3000` 仅文档作用；`edge` 网络不发布端口 |
| PostgreSQL 16 | ✅ | `postgres:16-alpine` |
| 单副本 | ✅（部署策略） | compose 无 `replicas`；`GATEWAY_EXPECTED_REPLICAS=1` 硬编码；`env.ts` >1 抛错 |
| 不依赖 Redis | ✅ | 无 redis 依赖；连接表进程内 |
| 镜像最小化 | ✅ | 四阶段构建；运行时仅 `dependencies` + `dist`；`USER node` |
| TLS 终结 | ✅ | Caddy 自动 HTTPS；不写 access log（避免 `?code=` 入盘） |
| Host 透传 | ✅ | Caddy 不覆写 Host；Cloud 只读 `Host`，不看 `X-Forwarded-Host` |
| 环境变量完备性 | ✅ | `BASE_URL`/`BREWPHASE_DOMAIN`/`DATABASE_URL`/`JWT_SIGNING_KEY`/`SESSION_TOKEN_PEPPER`/`MCP_BROWSER_SESSION_KEY`/Provider 密钥/副本/代理 |
| 预检拒绝能力 | ✅ | 缺 Secret、占位口令、<16 字符口令、密钥过短、MCP 密钥复用 JWT、域名不一致、非 HTTPS、IP 字面量、非默认端口、DATABASE_URL 各段不符、副本 ≠1 |
| 预检不泄露 Secret | ✅ | 只打印变量名与判定；失败只输出 `[code] message` |
| Migration 权威 | ✅ | journal 为版本来源；`copy-assets` 复制进 dist；CI 校验 dist 资产存在 |
| Migration 执行方式 | ✅ | 镜像启动**不**自动迁移；显式 `node dist/scripts/migrate.js` |
| 幂等与失败即停 | ✅ | CI 连跑两次迁移；`migrate.ts` 失败 `process.exit(1)`；恢复脚本用 `ON_ERROR_STOP=1`；预检未过不迁移 |
| 代码回滚 vs Schema 回滚 | ✅（文档） | `deploy/README.md` §15：回滚旧镜像前先评估新迁移；恢复 pre-upgrade 备份是最后手段 |
| Health / Ready | ✅ | `/health` 进程存活；`/ready` DB + `instance_id` + `connection_count`；DB 挂返回 503 |

**未验证**：以上全部是**文件与 CI 层面**的验证，没有一次真实 VPS 上的
`docker compose up` 证据（见 §9 Level 3）。

---

## 9. 验证层级与缺口

### Level 1 — 仓库内验证：**有充分证据**

- Cloud：typecheck / lint / test（真实 PostgreSQL）/ build 由 CI 逐步验证。
- Desktop：单元与集成测试存在且覆盖面广（`Desktop/tests/{integration,unit}/remote-*.test.ts`
  共 23 个文件，含 kill switch、admission、handshake、audit-failure、transport）。
- 契约一致性：Cloud ↔ Desktop 工具 Schema 深比较；golden hello fixture 两端共用。
- **限制**：Desktop 套件本次**未重新执行**（只读审计；且它只在发版/手动 workflow 里跑，
  没有 per-commit 门禁）；其最近一次全绿记录来自 Phase 3.4 报告，属历史证据，
  不能替代当前运行。

### Level 2 — 本地集成（真实 Desktop + 真实 Cloud + PostgreSQL）：**NOT VERIFIED**

仓库内没有任何「一次真实 Desktop 连到本机 Cloud 并完成配对 → 工具调用 → 撤销」
的可复现执行记录。测试用 Mock Gateway / 真实 PG 组合覆盖协议分支，但**不是**
真实 Electron 主进程 + 真实 DNS/TLS 的联调。

### Level 3 — 生产环境：**NOT VERIFIED**

| 事项 | 状态 | 依据 |
|---|---|---|
| 真实 VPS 部署 | `NOT VERIFIED` | 无部署记录；本审计禁止部署 |
| DNS / TLS | `NOT VERIFIED` | 仅有 `openssl s_client` 命令模板（README §12） |
| 四个 Provider 回调已登记 | `NOT VERIFIED` | 需控制台人工核对 |
| 真实 ChatGPT 授权与工具调用 | `NOT VERIFIED` | `REMOTE_MCP_PROTOCOL_LIFECYCLE.md:585` 明确 OQ-B/OQ-C 未验证 |
| 真实 Desktop WSS（含 Origin/Host 负例） | `NOT VERIFIED` | `REMOTE_MCP_INDEX.md:1922,1990`：真实设备验收 NOT VERIFIED；`smoke-test.mjs` 结尾亦声明 WSS 必须人工 |
| 生产备份 / 恢复演练 | `NOT VERIFIED` | README 有命令与清单，无执行记录 |
| 日志脱敏抽样（生产流量） | `NOT VERIFIED` | 仅代码与单测层面 |

> 以上一律不得写成「已完成」。本报告不提供任何编造的生产结果。

---

## 10. 风险清单（P0–P3）

### P0 — 阻止发布的安全 / 数据 / 架构问题

**无。** 在仓库可达范围内未发现：越权读取、跨用户 grant 复用、撤销后仍可路由、
Desktop 离线仍能取数、Kill Switch 只隐藏 UI、Cloud 落库业务正文等问题。

### P1 — 正式发布前必须关闭（全部为真实环境验证项）

| # | 风险 | 影响 | 证据 | 测试证据 | 仓库内可修 | 需真实环境 | 建议阶段 |
|---|---|---|---|---|---|---|---|
| P1-1 | 真实 WSS 链路从未真机验收（含刚修复的 Origin 白名单与 Host/子协议负例） | 远程访问主链路无真实证据；若失败，产品完全不可用 | `REMOTE_MCP_INDEX.md:1922,1990`；`smoke-test.mjs:205` | 单测覆盖握手分支，但不覆盖真实 Electron `net.WebSocket` | 否 | **是** | Staging 第一优先级（README §12 的 9 项 + 2 个负例） |
| P1-2 | 真实 MCP 客户端（ChatGPT）OAuth / tools 未验收 | 无法证明「能接入」；CIMD 是否被客户端使用、refresh 是否被使用均未知 | `REMOTE_MCP_PROTOCOL_LIFECYCLE.md:585`（OQ-B/OQ-C） | 契约测试与 Mock 覆盖流程，不覆盖真实客户端 | 否（可能需按结果改元数据，见 P2-1） | **是** | Staging 第二优先级 |
| P1-3 | 备份 / 恢复未演练 | 数据损坏时无 RTO/RPO 证据；恢复命令写错即不可逆 | `cloud/deploy/README.md` §14 有命令、§16 有清单，无执行记录 | 无 | 否 | **是** | Staging 上线前完成一次「备份 → 恢复到临时库 → 校验行数」 |

### P2 — 重要但可接受的已知限制

| # | 风险 | 影响 | 证据 | 仓库内可修 | 需真实环境 | 建议阶段 |
|---|---|---|---|---|---|---|
| P2-1 | AS 元数据未声明 CIMD（`client_id_metadata_document_supported`），且 `discovery.ts` 注释仍写「未实现 DCR/CIMD」，与已实现的 CIMD 路径不一致 | 依赖元数据决策的客户端可能回退到未实现的 DCR（404），导致授权失败 | `discovery.ts:14-23`（注释）vs `authorize-flow.ts` + `cimd-registry.ts`（实现） | 是（加字段 + 改注释，需评审对外承诺） | 先用真实客户端确认是否必需 | 与 P1-2 同步决策 |
| P2-2 | 单副本只有启动断言（`replicas>1` 抛错）+ compose 无 `replicas` + `/ready` 可观测，**无运行时互斥** | 若被 `--scale cloud=2` 或外部编排扩容，表现为随机 `DEVICE_OFFLINE` | `health.ts` 注释直言「应用层无法技术强制」 | 可选（DB advisory lock / 启动租约） | 否 | V1 用 runbook 固化「禁止扩容」；V1.1 评估锁 |
| P2-3 | `redact()` 只按 key 脱敏，字符串值不扫描 | 错误消息若含 SQL / 路径 / 主机名会进日志 | `logger.ts` `redact()`；`health.ts` 记 `error.message` | 是（值级白名单/截断） | 需生产日志抽样确认影响 | V1.1 |
| P2-4 | Desktop 侧没有 per-commit CI 门禁 | Desktop 是执行侧（撤销、审计、缓存都在这里），提交期回归不可见，要等发版 tag/手动 workflow 才跑 typecheck + `pnpm test`；e2e 不在 CI | `.github/workflows/` 仅 `cloud-ci.yml`（per-push）与 `desktop-release.yml`（tag / 手动）；后者 `Test` 步骤存在但不按提交触发 | 是（新增 push/PR workflow） | 否 | 发布前建议补齐；本次审计未重跑 Desktop 套件 |
| P2-5 | 仅逻辑备份，无 WAL 归档 / PITR | RPO 取决于备份频率；文档未定义目标 RPO | `deploy/README.md` §14 | 文档可先定义 RPO/RTO | 需生产磁盘规划 | V1.1 |
| P2-6 | `/ready` 未鉴权，公开返回 `instance_id` 与 `connection_count` | 弱在线信号（不泄露身份与业务） | `routes/health.ts` | 是（限流/内网/最小字段） | 否 | V1 可接受，V1.1 收紧 |

### P3 — 后续优化

| # | 风险 | 说明 |
|---|---|---|
| P3-1 | 四个 Provider 回调需手工登记，无自动漂移检测 | 配错只在真实登录/授权时暴露；README §16 已列为上线检查项 |
| P3-2 | `smoke-test.mjs` 不覆盖 WSS 与真实客户端 | 脚本已显式声明「WSS 必须人工」，不是隐藏缺口 |
| P3-3 | `auth_events.detail` 为 jsonb，结构上允许写入任意内容 | 当前无调用点写业务参数/结果；靠 code review 约束，无 schema 级护栏 |

---

## 11. 发布结论

### 判定：**CONDITIONAL GO**

**不是 GO**：Level 2 / Level 3 全部为空——当前基线上没有一次「真实 Desktop ↔ 真实
Cloud」的端到端联调记录，没有真实 ChatGPT 授权记录，也没有一次真实部署与恢复演练
（历史文档亦明确写着「真实设备验收 NOT VERIFIED」「OQ-B/OQ-C 未验证」）。任何
「测试全绿 + 文档完整 → 可上线」的推论都不成立：CI 只覆盖 Cloud 仓库侧，Desktop 侧
只有发版时的手动门禁，外部世界没有任何证据。

**不是 NO-GO**：未发现 P0；也没有「需要重新设计才能解决」的 P1。三项 P1 全部是
**必须执行、且可在受控 staging 中关闭**的外部验证项；部署制品本身已达可部署状态。

### 允许 / 不允许

| 允许 | 不允许 |
|---|---|
| 部署 staging（真实 VPS + 真实域名 + 真实 PG） | 对外宣称 Remote MCP V1 已生产可用 |
| 按 README §12 完成 WSS 9 项 + 负例 | 在没有真机证据前让真实用户依赖远程访问 |
| 用真实 ChatGPT 做授权与 8 工具调用验收 | 跳过备份恢复演练直接承载真实用户数据 |
| 小范围内测（明确告知为测试） | 在未验证前合并 main / 公开发布 |

### 四项 Readiness

| 维度 | 结论 | 说明 |
|---|---|---|
| Code Readiness | **READY** | 源码与测试证据充分；无 P0；P2 不触及核心安全边界 |
| Deployment Artifact Readiness | **READY** | compose / Caddy / Dockerfile / preflight / migration / CI 全绿 |
| Staging Readiness | **READY WITH CONDITIONS** | 可部署；条件是按清单执行并保留证据 |
| Production Readiness | **NOT READY** | P1-1 / P1-2 / P1-3 未关闭 |

---

## 12. 正式发布前必须执行的人工验收清单

> 全部标记为 `NOT VERIFIED / 需要人工执行`。执行后回填本文件或另开验收记录。

### 12.1 Staging 部署（对应 README §16）

- [ ] `.env.production` 权限 600、未进 Git；`ACME_EMAIL` / `BREWPHASE_DOMAIN` 为真实值
- [ ] `docker compose config --quiet` 通过
- [ ] 生产 preflight 通过（未过不迁移、不启动）
- [ ] 迁移成功；`cloud` 容器数 = 1；`/health` 与 `/ready` 分别请求过
- [ ] cloud/db 无宿主端口；只有 Caddy 80/443
- [ ] HTTPS 证书有效、HTTP→HTTPS 跳转
- [ ] `smoke-test.mjs` 全 PASS
- [ ] 日志抽查：无 query、无 Authorization、无工具正文

### 12.2 WSS 真机 9 项（README §12）

- [ ] 1 DNS 指向本机公网 IP
- [ ] 2 证书有效且主机名匹配
- [ ] 3 Upgrade 被接受（`link_upgrade_accepted`）
- [ ] 4 子协议协商出 `brewphase.remote.v1`
- [ ] 5 `link_established`（含 device / grants）
- [ ] 6 心跳 20s 一拍，无 `link_heartbeat_timeout`
- [ ] 7 `/ready` 的 `connection_count` 0 → 1
- [ ] 8 重启 cloud 后 Desktop 自动重连并再次 `link_established`
- [ ] 9 重启瞬间 `connection_count=0`，重连后回 1，无残留 connectionId
- [ ] 负例：伪造 Host → 403 `host_not_allowed`；非白名单 Origin → 403 `origin_not_allowed`

### 12.3 真实 MCP 客户端（ChatGPT）

- [ ] 发现 PRM / AS Metadata
- [ ] client_id 处理正确（CIMD 或注册路径，按真实行为记录）
- [ ] 用户完成 Provider 授权 + Consent
- [ ] PKCE 校验通过、拿到 Token
- [ ] `tools/list` 返回恰 8 个只读工具
- [ ] 8 个工具逐个调用成功且受 Scope 约束（越权 scope 被拒）
- [ ] Refresh 轮换正常；RFC 7009 撤销后该会话立即失效
- [ ] Grant 撤销后调用返回 `GRANT_REVOKED`

### 12.4 恢复与运维

- [ ] `pg_dump` 备份生成且可读
- [ ] 恢复到临时库并校验行数/关键表
- [ ] Cloud 容器重启、PostgreSQL 重启后自动恢复
- [ ] Desktop 离线 → 重连 → grant 快照重建正确
- [ ] 旧镜像回滚演练（含 schema 兼容性判断）
- [ ] 单副本约束演练：确认扩容会被 preflight/`/ready` 发现

---

## 13. 下一阶段推荐工作计划

| 阶段 | 内容 | 出口条件 |
|---|---|---|
| **4.1 Staging Bring-up** | 真实 VPS 部署、preflight、迁移、smoke、日志抽样 | §12.1 全勾选 |
| **4.2 WSS 真机验收** | 真实 Desktop 配对 + §12.2 九项 + 两个负例 | P1-1 关闭 |
| **4.3 真实客户端验收** | ChatGPT 授权 + 8 工具 + 撤销/续期 | P1-2 关闭；据此决定 P2-1 |
| **4.4 恢复演练** | 备份 → 恢复 → 校验；记录 RTO/RPO | P1-3 关闭；P2-5 定 RPO |
| **4.5 发布决策复审** | 回填证据、重跑本审计清单 | 无 P1 → 可判 GO |

建议并行（不阻塞 staging）：补 Desktop CI 门禁（P2-4）、定义日志保留与 `/ready` 可见性
（P2-3 / P2-6）、把「禁止扩容」写进 runbook（P2-2）。

---

## 附录：本次审计的边界声明

- 未执行任何生产操作；未读取任何生产 Secret；未请求生产端点。
- 未运行 Desktop 全量测试；未运行 Cloud 全量测试（由 CI 运行并已核实 step 级结果）。
- 未修改源码、测试、配置、协议、Migration；本文件是唯一新增。
- 历史报告仅用于定位线索，所有结论均已回到当前源码复核。
