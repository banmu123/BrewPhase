# BrewPhase Staging OAuth 配置清单（P2-B2B-3.3A.2）

> 本文只描述**从源码提取的真实要求**，不含任何 Secret。实际客户端需在 Provider 控制台创建；
> 创建后把 Client ID / Secret 写入本机 `staging.env`（权限 600，已被 `.gitignore` 覆盖），
> **不要**写入仓库或任何文档。

## 0. 两条链路，四个回调

Cloud 有两套完全独立的 OAuth 事务（各自的 `redirect_uri` 校验、各自的事务表）：

| 用途 | 授权入口 | Provider 回调（需登记） |
|---|---|---|
| Desktop 用户登录 | `GET {BASE_URL}/oauth/authorize` | `{BASE_URL}/oauth/callback/{google\|github}` |
| MCP Client 授权 | `GET {BASE_URL}/mcp/oauth/authorize` | `{BASE_URL}/mcp/oauth/callback/{google\|github}` |

Desktop 自己的回调**不需要**在 Provider 登记：它是 `http://127.0.0.1:<随机端口>/callback`
（`Desktop/src/main/account/oauth-callback-server.ts:8,178`），由 Cloud 在第一跳之后二次重定向过去。
因此 Provider 只登记 **Cloud 的 4 条**，与 Desktop 端口无关。

本机 Staging（`BASE_URL=http://127.0.0.1:3001`）的精确值：

```text
http://127.0.0.1:3001/oauth/callback/google
http://127.0.0.1:3001/oauth/callback/github
http://127.0.0.1:3001/mcp/oauth/callback/google
http://127.0.0.1:3001/mcp/oauth/callback/github
```

若将来改为公网 Staging 域名，把 `http://127.0.0.1:3001` 换成 `https://staging-api.<域名>`，路径不变。

> 必须**逐条精确登记**。不要用 `*` 通配；Cloud 侧做的是逐字符 `redirect_uri` 比对
> （`cloud/src/routes/oauth.ts:64`、`cloud/src/routes/mcp-oauth.ts:595`）。

---

## 1. Google

| 配置项 | 真实值 / 要求 | 源码依据 |
|---|---|---|
| Application Type | **Web application** | 使用 client_secret + 服务端换码 |
| Client Name | `BrewPhase Staging` | 建议值 |
| Authorized Redirect URI #1 | `http://127.0.0.1:3001/oauth/callback/google` | `routes/oauth.ts:64` |
| Authorized Redirect URI #2 | `http://127.0.0.1:3001/mcp/oauth/callback/google` | `routes/mcp-oauth.ts:595,706` |
| Authorized JavaScript Origin | **不需要** | 无浏览器端 JS SDK 调用 |
| Requested Scopes | `openid email profile` | `oauth/google.ts:19`（常量 `GOOGLE_SCOPE`） |
| 额外参数 | `response_type=code`、`access_type=online`、`nonce` | `oauth/google.ts:55-68` |
| Callback Route | `GET /oauth/callback/:provider`、`GET /mcp/oauth/callback/:provider` | `routes/oauth.ts:76`、`routes/mcp-oauth.ts:606` |
| Environment Variable | `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | `cloud/src/env.ts`（生产强制非空） |
| Token Audience | 不适用（Google 返回 ID Token，aud = Client ID） | `oauth/google.ts` 验签 |
| 说明 | `access_type=online`：不索取 refresh token，登录后不持有 Provider Token | `oauth/google.ts:9-12` |

---

## 2. GitHub

| 配置项 | 真实值 / 要求 | 源码依据 |
|---|---|---|
| Application Type | **OAuth App**（非 GitHub App） | 使用 client_secret 换 access_token |
| Application Name | `BrewPhase Staging` | 建议值 |
| Homepage URL | 任意可达地址（本机可用 `http://127.0.0.1:3001`） | GitHub 必填项 |
| Authorization callback URL #1 | `http://127.0.0.1:3001/oauth/callback/github` | `routes/oauth.ts:64` |
| Authorization callback URL #2 | `http://127.0.0.1:3001/mcp/oauth/callback/github` | `routes/mcp-oauth.ts:595,706` |
| Requested Scopes | **空**（不申请任何 scope → 只读公开资料） | `oauth/github.ts:52-53`（"不设置 scope"） |
| Callback Route | 同上 | 同上 |
| Environment Variable | `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | `cloud/src/env.ts` |
| Token Audience | 不适用（OAuth App token，仅 Cloud 内存中使用取资料） | `oauth/github.ts:14-17` |
| 说明 | GitHub **一个 App 只允许一个** Authorization callback URL。若同一 App 要覆盖 4 条回调，需在代码里按 `redirect_uri` 动态拼接——**当前实现不支持**，因此需要**两个** GitHub OAuth App（一个给 Desktop 登录，一个给 MCP），或改为公网后统一域名再评估 | `oauth/github.ts` + GitHub 平台限制 |

> **实现限制（必须写明）**：GitHub 侧一条 App 只能登记一个回调，而 BrewPhase 需要两条
> （`/oauth/callback/github` 与 `/mcp/oauth/callback/github`）。当前代码没有"一个 App 多回调"
> 的支持，也没有动态回调白名单。因此 GitHub 路径要么建两个 App（各自导入一对
> `GITHUB_CLIENT_ID/SECRET`——但环境变量只有一组），要么改用 Google 完成本阶段登录。
> **不要**为此放宽 `redirect_uri` 校验。本阶段建议用 **Google** 做 Staging 登录。

---

## 3. 环境变量（Cloud 侧）

| 变量 | 本机 Staging 取值 | 说明 |
|---|---|---|
| `BASE_URL` | `http://127.0.0.1:3001` | 决定 4 条回调与 JWT `iss`、MCP `aud` |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | 待填（当前为 `staging-placeholder-*`） | 与生产不同 |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | 待填 | 同上 |
| `JWT_SIGNING_KEY` | 一次性随机（≥32 字符） | **生产与 Staging 必须不同** |
| `SESSION_TOKEN_PEPPER` | 一次性随机（≥16 字符） | 同上 |
| `MCP_BROWSER_SESSION_KEY` | 一次性随机 | 同上 |
| `NODE_ENV` | `staging` | 写 Gate 要求精确等于该值才可能开写（本阶段仍不开） |

**fail-closed 行为（实测）**：

```text
POST /mcp-devices/register（无 token） → 401 {"error":"invalid_token"}
GET  /oauth/authorize?provider=google → 302 accounts.google.com
     client_id=staging-placeholder-google-c…   ← 占位值，Google 会拒绝
     redirect_uri=http://127.0.0.1:3001/oauth/callback/google
     scope=openid email profile
```

即：**没有真实 Client ID 时不会"自动成功"，也不会回退到生产 Client**——它会带着占位值去
Provider 那里被拒。这正是我们要的 fail-closed。

---

## 4. 创建后的验证步骤

1. 把 Client ID/Secret 写入 `/tmp/bp-staging/staging.env`（`chmod 600`），不提交；
2. 重启 Cloud，确认日志无 `outbound_proxy` 报错；
3. 打开 Desktop → 登录 → 浏览器跳 Provider → 授权 → 回到 Desktop；
4. 用 IPC 验证 `account.snapshot().signedIn === true` 且 `user.id` 是本机 Staging 用户；
5. 再走 `remote.register()` → 确认 → 领取凭据（详见报告 §6）。
