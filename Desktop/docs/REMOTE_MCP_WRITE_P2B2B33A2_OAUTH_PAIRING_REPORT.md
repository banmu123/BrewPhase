# BrewPhase Remote MCP — P2-B2B-3.3A.2 Staging OAuth 与真实 Device 配对

- 分支：`audit/remote-mcp-write-idempotency`
- HEAD：`396a8817`（未 commit / 未 push）
- 工作区：`/tmp/bp-audit`，75 项（74 + 本报告 + OAuth 配置清单）
- 日期：2026-12-10 17:59–18:12（GMT+8）

```text
P2-B2B-3.3A.2 PARTIAL / BLOCKED

STAGING USER OAUTH: BLOCKED（无独立 OAuth Client 凭据）
DEVICE REGISTRATION: NOT RUN
DEVICE CONFIRMATION: NOT RUN
DEVICE CREDENTIALS: NOT RUN
WSS AUTHENTICATION: NOT RUN
GRANT BINDING: NOT RUN
DEVICE ONLINE: NOT RUN
READ-ONLY DATA PATH: NOT VERIFIED

STAGING WRITE GATE: CLOSED
PRODUCTION WRITE: CLOSED
```

> 判定依据：本机与仓库内**不存在**任何独立 Staging OAuth Client（Google/GitHub），也没有控制台凭据可用于创建。任务书 §5 明确要求此时「只完成配置清单和代码检查，准确标记外部 Provider 配置为 BLOCKED；不得用 Production Client 临时代替；不得生成假值、伪造登录」。本报告严格按此执行，并额外用实测证明**缺配置时是 fail-closed，而不是静默成功**。

---

## 1. OAuth 源码审计

### 1.1 Cloud：两套独立事务

| 链路 | 授权入口 | Provider 回调 | 事务/校验 |
|---|---|---|---|
| Desktop 用户登录 | `GET /oauth/authorize`（`routes/oauth.ts:41`） | `GET /oauth/callback/:provider`（`routes/oauth.ts:76`） | `oauth/*` 事务表 + PKCE + `redirect_uri` 完全匹配 |
| MCP Client 授权 | `GET /mcp/oauth/authorize`（`routes/mcp-oauth.ts`） | `GET /mcp/oauth/callback/:provider`（`routes/mcp-oauth.ts:606`） | 独立事务表；注释明确「**必须**是本文件自己的回调，不能复用 Desktop 的」(`mcp-oauth.ts:593`) |

`redirect_uri` 由代码拼接，不可由调用方改写：

```text
routes/oauth.ts:64        `${ctx.env.baseUrl}/oauth/callback/${input.provider}`
routes/mcp-oauth.ts:595   `${ctx.env.baseUrl}/mcp/oauth/callback/${providerParam}`
routes/mcp-oauth.ts:706   `${ctx.env.baseUrl}/mcp/oauth/callback/${provider}`
```

### 1.2 三种 Token 必须分清（本阶段最容易混的一点）

| 类型 | 谁签发 | Audience | 用途 | 本阶段状态 |
|---|---|---|---|---|
| **Desktop 用户 Access Token** | Cloud `/oauth/token`（登录链） | `brewphase-desktop`（`sessions/jwt.ts:15`） | 调 `/mcp-devices/register|confirm|credentials`、`/mcp-devices` 列表 | **无（需登录）** |
| **MCP Client Access Token** | Cloud `/mcp/oauth/token` | **MCP resource**（`https://…/mcp`，`mcp-oauth/tokens.ts:111`） | 调 `/mcp` 的工具 | 可本地签发（冒烟用） |
| **Device Token** | Cloud `/mcp-devices/:id/credentials` | 无（不透明串，`bp_dev_…`） | WSS 握手鉴权 | **无（需先注册）** |

用 MCP token 调设备端点会 401；用 device token 调 `/mcp` 也会 401。冒烟脚本曾用 Desktop token 打 `/mcp` 得到 401，改用 MCP token 才通过——这就是受众隔离的实证。

### 1.3 Device 三端点全部 `requireAuth`

`cloud/src/mcp-devices/routes.ts`：

```text
137  app.post("/mcp-devices/register",     deviceLimiter, requireAuth, …)
155  app.post("/mcp-devices/:id/confirm",  deviceLimiter, requireAuth, …)
175  app.post("/mcp-devices/:id/credentials", claimLimiter, requireAuth, …)
```

→ **设备注册在第一步就需要用户 Access Token**。这是 3.3A.1 阻断的精确位置。

### 1.4 Desktop：登录回调是 loopback，不是深链

`Desktop/src/main/account/oauth-callback-server.ts`：

- 只 bind `127.0.0.1`，端口由系统分配（`listen(0)`），`redirect_uri` 形如 `http://127.0.0.1:51234/callback`（`:8,178`）；
- 只接受 `GET /callback`，并校验 `Host` 头 == `127.0.0.1:<port>`（DNS rebinding 防线，`:70-73`）；
- `cloud-client.ts:139-159` 把该地址作为 `redirect_uri` 传给 Cloud 的 `/oauth/authorize`。

**推论**：Provider 只需登记 Cloud 的 4 条回调；Desktop 端口变化不影响 Provider 配置。这也回答了任务书"不得用通配符"的要求——根本不需要通配。

---

## 2. Google / GitHub 支持情况

| 项 | Google | GitHub |
|---|---|---|
| 授权地址 | `https://accounts.google.com/o/oauth2/v2/auth`（实测跳转） | `https://github.com/login/oauth/authorize`（实测跳转） |
| Scope | `openid email profile`（`oauth/google.ts:19`） | **空**（不申请 scope，`oauth/github.ts:52-53`） |
| 额外参数 | `response_type=code`、`access_type=online`、`nonce` | `state` |
| 身份来源 | OIDC ID Token（JWKS 验签 + nonce） | `GET /user`（数字 ID 作 `provider_subject`） |
| 刷新令牌 | 不索取（`access_type=online`） | 无 |
| 多回调支持 | 支持登记多条 | **一条 App 只能一个回调** |

**GitHub 的实现限制（必须显式记录）**：BrewPhase 需要两条 GitHub 回调（登录 与 MCP），而 GitHub OAuth App 只允许一个 Authorization callback URL；当前代码没有"单 App 多回调"或动态回调白名单。因此 GitHub 路径要么建两个 App（但环境变量只有一组 `GITHUB_CLIENT_ID/SECRET`），要么本阶段用 Google 完成登录。**不得**为此放宽 `redirect_uri` 校验。

---

## 3. 精确 Redirect URI（实测 + 源码双证）

```text
http://127.0.0.1:3001/oauth/callback/google
http://127.0.0.1:3001/oauth/callback/github
http://127.0.0.1:3001/mcp/oauth/callback/google
http://127.0.0.1:3001/mcp/oauth/callback/github
```

实测证据（本机 Cloud，占位 Client）：

```text
GET /oauth/authorize?provider=google → 302
  host          = accounts.google.com
  path          = /o/oauth2/v2/auth
  redirect_uri  = http://127.0.0.1:3001/oauth/callback/google
  scope         = openid email profile
  client_id     = staging-placeholder-google-c…     ← 占位，非生产

GET /oauth/authorize?provider=github → 302
  host          = github.com/login/oauth/authorize
  redirect_uri  = http://127.0.0.1:3001/oauth/callback/github
  scope         = (none)
  client_id     = staging-placeholder-github…       ← 占位，非生产
```

完整配置清单见：`Desktop/docs/REMOTE_MCP_WRITE_P2B2B33A2_OAUTH_SETUP.md`（含 Application Type、变量名、必填项、GitHub 限制说明）。

---

## 4. 环境变量名称

| 变量 | 用途 |
|---|---|
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google 登录 + MCP Google 授权 |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | GitHub 登录 + MCP GitHub 授权 |
| `BASE_URL` | 决定 4 条回调、JWT `iss`、MCP `aud` |
| `JWT_SIGNING_KEY` / `SESSION_TOKEN_PEPPER` / `MCP_BROWSER_SESSION_KEY` | Staging 独立密钥（一次性随机） |
| `NODE_ENV=staging` | 写 Gate 的必要条件之一（本阶段仍不开） |

生产（`NODE_ENV=production`）会强制校验前四项非空（`cloud/src/env.ts:288-320`）；Staging 不强制，因此**当前用占位值可以启动**——这正是需要显式标注的风险点：**能启动 ≠ 能登录**。

---

## 5. Staging OAuth 配置状态

| 项 | 状态 |
|---|---|
| Google Staging Client | **BLOCKED**：未创建（无控制台权限） |
| GitHub Staging Client | **BLOCKED**：同上 |
| 是否存在自动回退到生产 Client | **否**（实测跳转里的 `client_id` 是占位值，不是生产 ID） |
| 缺配置是否 fail-closed | **是**（见 §6 实测） |
| 生产 OAuth App | **未修改** |

---

## 6. 真实用户登录结果

**NOT RUN / BLOCKED**。

理由：`account.snapshot().signedIn === false`，登录需要 Provider 真实 Client。用占位 Client 打开授权页会被 Provider 拒绝（`invalid_client`），这一步没有可执行的合法路径。

按任务书要求，**没有**通过修改本地状态、Mock Account 或复制生产 Token 来制造 `signedIn === true`。

---

## 7. Access Token 验证结果

| 检查 | 结果 | 证据 |
|---|---|---|
| 无 token 调 `/mcp-devices/register` | **401** | `{"error":"invalid_token","error_description":"Invalid or expired access token"}` |
| `requireAuth` 是否真实执行 | **是** | 同上；且 401 发生在 body 校验之前 |
| 用户 token 是否可用 | **NOT RUN** | 无登录态 |

---

## 8–10. Device 注册 / 确认 / 凭据

| 步骤 | 结果 | 说明 |
|---|---|---|
| `remote.register()` | **BLOCKED** | 3.3A.1 实测返回 `sign in before registering a device`（本轮未重复调用，避免制造噪音） |
| `confirm` | **NOT RUN** | 无注册 |
| `credentials` | **NOT RUN** | 无注册 |

未生成任何 Device 密钥、Device Token 或 Grant；未复用生产凭据。

---

## 11–13. WSS 握手 / Grant 绑定 / Device 在线

全部 **NOT RUN**：没有 device token，Desktop 在本地门禁即停止（`enable()` → `device is not paired`），不会创建 socket。

---

## 14–15. 8 个只读工具与 SQLite 字段交叉验证

**NOT VERIFIED**（沿用 3.3A.1 结论）：工具面与鉴权正确，但全部返回 `DEVICE_OFFLINE`，无一条真实数据读取，因此不做字段比对，也不写成 PASS。

---

## 16. 写入拒绝验证

| 检查 | 结果 |
|---|---|
| `tools/list` 不含三个写工具 | **PASS**（8 个只读，实测） |
| 直调 `create_record` | **403**（路由层拒绝） |
| `update_record` / `create_tag` | **NOT RUN**（同一 Gate 路径；不伪造逐个证据） |
| 是否产生 Pending Proposal | **否**（无 Desktop 连接 + 写 Gate 关闭） |
| Desktop SQLite 是否被 Remote 写入 | **否**（3.3A.1 已核对行数不变） |
| 生产配置 | **未变** |

---

## 17. 清理情况

| 项 | 结果 |
|---|---|
| Cloud 进程 | 已停止（3001 closed） |
| PostgreSQL 容器 | 已删除（54330 closed，0 个 `brewphase-staging-*`） |
| 一次性 env 文件 | 已删除（`/tmp/bp-staging/staging.env`，600） |
| 临时 userData / SQLite | 3.3A.1 已删除；本轮未创建 |
| 临时 Device / Token / Grant | 未生成 |
| 端口/残留 | 全 closed、0 容器 |
| 保留物 | 仅脱敏日志（`/tmp/bp-staging/cloud3.log`）与报告 |
| 计费资源 | 无 |

`.gitignore` 覆盖检查：`staging.env` 位于 `/tmp`，从未进入仓库；本报告与配置清单均不含任何 Secret。

---

## 18. Production 隔离证据

| 检查 | 结果 |
|---|---|
| `https://api.phase.commitbrew.com/health` | 200（仅只读） |
| 生产 OAuth App | 未打开、未修改 |
| 生产 Client ID/Secret | 未读取、未使用 |
| 实测跳转中的 `client_id` | 占位值，非生产 ID |
| 生产数据库 / 部署 / DNS | 无任何写操作 |

---

## 19. BLOCKED / FAIL / NOT RUN 汇总

| 项 | 状态 | 精确缺口 |
|---|---|---|
| Google Staging OAuth Client | BLOCKED | 需在 GCP 控制台创建 Web application，登记 2 条回调 |
| GitHub Staging OAuth Client | BLOCKED（且需 2 个 App） | 平台限制：单 App 单回调 |
| 真实用户登录 | BLOCKED | 依赖上一条 |
| Device 注册/确认/凭据 | NOT RUN | 依赖登录态 |
| WSS 握手 / Grant / 在线 | NOT RUN | 依赖 device token |
| 只读数据链路 | NOT VERIFIED | 依赖 Device 在线 |
| 写工具逐个调用 | PARTIAL | 仅 `create_record` 实测 403 |

---

## 20. 解锁所需的最小动作（按顺序）

1. 在 **Google Cloud Console** 创建 OAuth Client（Web application），登记：
   `http://127.0.0.1:3001/oauth/callback/google` 与
   `http://127.0.0.1:3001/mcp/oauth/callback/google`；
2. 把 Client ID/Secret 写入 `/tmp/bp-staging/staging.env`（600），重启 Cloud；
3. Desktop（隔离 userData）打开登录 → 浏览器授权 → 回到 Desktop；
4. 验证 `account.snapshot().signedIn === true` 且 user id 属于本机 Staging；
5. `remote.register()` → 确认 → `credentials` → `enable()`；
6. 重跑 3.3A.1 §8–§12：WSS 握手、8 工具真实数据、Record 字段交叉验证。

GitHub 路径留到公网 Staging（域名确定后再决定"两个 App"还是"合并回调"），本机阶段用 Google 即可。

---

## 21. 结论

本阶段**没有**取得 `LOCAL OAUTH & DEVICE PAIRING VERIFIED`：外部 Provider 凭据是本机不可获得的前置条件，且任务书禁止用生产 Client 代替或用假值伪造。已交付可执行的替代物：

- 从源码 + 实测双重确定的 **4 条精确回调**、**真实 scope**、**真实变量名**、**三种 Token 的受众边界**；
- 发现并记录 **GitHub 单 App 单回调**这一实现限制（会直接影响 Staging 方案）；
- 实测 **fail-closed**：无 token → 401；占位 Client → 跳 Provider 时带占位值（不会静默成功、不会回退生产）。

补齐 Google Client 后，3.3A.1 的所有 `NOT VERIFIED` 可在同一套本机基础设施上直接转为 `VERIFIED`。
