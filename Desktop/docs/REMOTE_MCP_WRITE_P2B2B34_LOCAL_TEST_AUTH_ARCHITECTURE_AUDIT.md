# BrewPhase Remote MCP — P2-B2B-3.3A.4 Local Staging Test Auth 架构审计

- 分支：`audit/remote-mcp-write-idempotency`
- HEAD：`396a8817`（未 commit / 未 push）
- 工作区：`/tmp/bp-audit`，77 项历史产物完整
- 日期：2026-12-10 18:15–18:30（GMT+8）

```text
P2-B2B-3.3A.4 AUDIT COMPLETE

结论：可以安全实施，但**不应**在 Cloud/Desktop 里新增测试认证代码。
推荐方案 A-lite：全部在进程之外完成（Staging DB fixture + 本机 token 铸造），
产品代码零改动；若团队不接受 fixture，则保留 Google OAuth。

本阶段未修改任何认证代码、未启动 Cloud/Desktop/PostgreSQL、未写入 Staging 数据。
```

---

## 1. 当前 OAuth 登录实现

```text
Desktop 点登录
  → 本机起 loopback server（127.0.0.1:<随机端口>/callback，Host 头校验）
  → 打开浏览器 GET {BASE_URL}/oauth/authorize?provider=google&redirect_uri=<loopback>&state&code_challenge
  → Cloud 建 OAuth 事务（state 哈希、PKCE、nonce），302 到 accounts.google.com
  → Google 回调 {BASE_URL}/oauth/callback/google?code&state
  → Cloud 换码 + 验 ID Token（JWKS/iss/aud/nonce）
  → upsert users + user_identities，建 auth_sessions（refresh token 只存哈希）
  → 302 回 Desktop 的 loopback（带一次性 code）
  → Desktop POST /oauth/token（code + verifier）→ access_token + refresh_token
```

证据：`cloud/src/routes/oauth.ts:41,64,76`、`cloud/src/oauth/google.ts:19,51-68`、
`Desktop/src/main/account/oauth-callback-server.ts:8,70-73,178`、`Desktop/src/main/account/cloud-client.ts:139-159`。

---

## 2. User Access Token 签发

`cloud/src/sessions/jwt.ts:46-63`：

| 项 | 值 |
|---|---|
| 算法 | HS256（对称） |
| `kid` | 由 `JWT_SIGNING_KEY` 派生的密钥环（支持 previous 轮换） |
| `iss` | `env.baseUrl`（逐字符，含端口） |
| `aud` | `brewphase-desktop`（常量 `TOKEN_AUDIENCE`） |
| `sub` | `userId` |
| `sid` | `auth_sessions.id` |
| `exp` | `now + ACCESS_TOKEN_TTL_SECONDS`（600–900s） |
| 存储 | **不落库**；服务端只存 refresh token 哈希 |

---

## 3. `requireAuth` 实际验证过程

```ts
authenticateUser: 取 Authorization: Bearer → verifyAccessToken(keyRing, token, { issuer: baseUrl })
verifyAccessToken: decodeProtectedHeader → 按 kid 选候选密钥 → jwtVerify({
   issuer, audience: 'brewphase-desktop', algorithms: ['HS256'], clockTolerance: 5s })
   → 取 sub / sid → 返回 { userId, sessionId }
```

关键事实（决定了方案成本）：

1. **`requireAuth` 不查数据库**——没有 session 行也能通过（`routes/auth.ts:32-55`）。
2. 但 `sub` 指向的用户必须在库中存在，否则后续业务查询会失败（`loadAuthedUser` / `findUserById`）。
3. 因此「造一个 access token」的门槛很低，**真正的门槛在 Desktop 侧**（见 §5）。

---

## 4. Device 注册的身份依赖

| 端点 | 鉴权 | 依赖 |
|---|---|---|
| `POST /mcp-devices/register` | `requireAuth` | 仅 `authClaims.userId`；返回 deviceId + claim secret |
| `POST /mcp-devices/:id/confirm` | `requireAuth` | 用户必须拥有该 device |
| `POST /mcp-devices/:id/credentials` | `requireAuth` | 用 claim secret 换 device_token（`bp_dev_…`，只存哈希） |

证据：`cloud/src/mcp-devices/routes.ts:137,155,175`。

**关键**：三端点只依赖「一个能通过 JWT 校验、且 sub 对应用户存在」的 Bearer。这是本审计最重要的一条——它意味着不需要改 Cloud 代码就能让真实 Device 配对，只要 Desktop 能拿到这样一个 token。

---

## 5. WSS 身份认证过程

```text
Desktop: WSS Upgrade（Sec-WebSocket-Protocol: brewphase.remote.v1，Authorization: device_token）
Cloud:   查 mcp_devices（token 哈希）→ 状态 active / token 未过期 → 101
Desktop: hello{v, ts, device_id, nonce, min/max_version, app_version, platform,
               capabilities[含 write.v1], serviceable, sig=Ed25519(canonical)}
Cloud:   verifyHandshake（签名覆盖除 sig 外全部字段）→ admitDevice（行锁 + 用户/设备一致性）
         → registry.bind(capabilities) → hello_ok + write_policy
```

证据：`cloud/src/link/schemas.ts:298-368`、`link-server.ts:836-953`。

**WSS 完全不需要用户 OAuth**：它只认 device_token 与 Ed25519 签名。这正是本阶段可解的原因——只要 Device 能注册成功，后面全是真实链路。

---

## 6. Audience / Issuer / Subject 约束汇总

| 凭证 | 签发者 | aud | 验证方 | 能否跨环境 |
|---|---|---|---|---|
| Google ID Token | Google | Google Client ID | Cloud（JWKS） | 否（client 不同） |
| Desktop Access Token | Cloud `/oauth/token` | `brewphase-desktop` | Cloud `requireAuth` | 否（**JWT_SIGNING_KEY 不同 → 签名直接失败**） |
| MCP Client Token | Cloud `/mcp/oauth/token` | MCP resource | Cloud `/mcp` | 否（iss + aud + 签名三重） |
| Device Token | Cloud credentials | 无（不透明串） | Cloud WSS（哈希查表） | 否（分库） |

**结构性隔离**：Staging 与 Production 使用不同 `JWT_SIGNING_KEY`，因此即便一个 Staging token 泄漏到生产，也是**签名验证失败**，不依赖任何 if 判断。这是本方案最重要的安全地基。

---

## 7. 三种方案可行性

### 方案 A：Staging 专用 Token Issuer

| 子形态 | 需要改代码吗 | 评价 |
|---|---|---|
| A-1 在 Cloud 加 `/staging/token` 端点 | 是（Cloud，新增认证入口） | **不推荐**：给生产二进制留了一条"自签身份"路径 |
| A-2 在 `requireAuth` 里加 staging 分支 | 是（Cloud，核心中间件） | **禁止**：等于在鉴权中间件开后门 |
| **A-lite：进程外铸造 + DB fixture** | **否** | **推荐**（见 §10） |

A-lite 的完整做法（本审计只描述，不执行）：

```text
1. Staging DB 插入专用 user（display_name = P2B2B35-TEST-USER）
2. 生成 refresh token（43 字符 base64url），按 refreshTokenHash(pepper,"refresh-token",raw)
   写入 auth_sessions（id/family/expiresAt）
3. 用 Staging 的 JWT_SIGNING_KEY 调 signAccessToken(...)（或只给 Desktop 一个 refresh token，
   让 Desktop 自己走 /auth/refresh 换 access token —— 更真实）
4. 把 refresh token 用 Electron safeStorage 加密写入 <userData>/account/credentials.json
5. 启动 Desktop → 它自己调 /auth/refresh → 拿到 access token → signedIn=true
6. 之后 register/confirm/credentials/WSS 全部走**真实**代码
```

关键点：**第 4 步是唯一需要"借壳"的地方**（safeStorage 只能在 Electron 主进程内调用）。两种实现：

- 一个一次性的 Electron 脚本（`electron seed-credentials.js`），只做 `safeStorage.encryptString` + 写文件，**不进入产品代码**；
- 或给 Desktop 加一个 staging-only 的 `account.importTestSession` IPC（**要改产品代码，不推荐**）。

### 方案 B：本机测试身份 Provider（Cloud 内新增 provider 分支）

需要改 `providers.ts` + `oauth` 路由：当 `provider=local-test` 时用内部实现代替 Google。
优点：Desktop 完全不用改（它只认 `provider` 字符串）。
缺点：
- **必须改 Desktop UI** 才能选到该 provider（否则用户点不到）；
- 或者让 `provider=google` 在 staging 下偷换成 local-test —— **语义欺骗**，是明确要避免的反模式；
- 在 Cloud 里新增"不验证外部 IdP"的分支，即使有门禁，也是永久风险面。

**结论：不推荐。**

### 方案 C：本机 OIDC Provider

自建一个最小 OIDC（discovery + JWKS + authorize + token），让 Cloud 当成普通 Google 对待（改 `GOOGLE_AUTH_URL` 等）。

优点：Cloud 与 Desktop **零改动**；链路最"真"（真的走 ID Token 验签）。
缺点：需要实现/运行一个小服务（约 200–400 行 + JWKS 轮换），且要能让 Google adapter 指向它——检查发现 adapter 的 `authUrl/tokenUrl/jwksUrl/issuer` **不在 env 里**，是代码常量（`oauth/google.ts` 的 `GoogleProviderConfig` 由 `providers.ts` 构造），因此仍需**改一行代码**把 URL 变成可配置。

**结论：技术上可行，但工作量明显大于 A-lite，收益不大。**

---

## 8. Production 隔离风险

| 风险 | A-lite | B | C |
|---|---|---|---|
| 生产二进制多出"自签身份"路径 | **无** | 有 | 无 |
| 误配置即可绕过认证 | **无**（无代码分支） | 有（env 错配） | 有（URL 被指向内网） |
| 需要改 `requireAuth` | 否 | 可能 | 否 |
| Staging token 通过生产校验 | **不可能**（不同签名密钥） | 同左 | 同左 |
| 审计可见性 | 脚本在 /tmp，不进仓库 | 藏在产品代码里 | 独立服务 |

A-lite 的唯一风险是**执行脚本时指错目标库/环境**。可用三重自检消除（见 §11）。

---

## 9. 测试身份生命周期设计（A-lite）

| 阶段 | 动作 | 约束 |
|---|---|---|
| 创建 | 插入 user + auth_sessions（专用 id 前缀 `p2b2b35-`） | 仅 Staging 库；`NODE_ENV=staging` |
| 使用 | Desktop 走真实 `/auth/refresh` → access token（TTL ≤900s，自动轮换） | 不手写 access token |
| 轮换 | Desktop 自带 refresh rotation（旧 token 立即失效） | 真实实现 |
| 过期 | 会话 `expiresAt` 24h；到期后 Desktop 显示未登录 | 短于常规 90 天 |
| 撤销 | `auth_sessions.revokedAt` 置位（模拟"强制下线"） | 可测 401 路径 |
| 清理 | 删 session + user + device + grant；删 credentials.json | 阶段结束必做 |
| 复用 | 禁止跨阶段复用；每轮重新生成 | 防止"遗留测试身份" |

---

## 10. 推荐实施方案

**推荐 A-lite（进程外 fixture + 真实 refresh 流程），理由三条：**

1. **零产品代码改动**：不改 Cloud、不改 Desktop、不改 `requireAuth`。本阶段最担心的"给生产留后门"在结构上不存在。
2. **链路仍然是真实的**：access token 由 Cloud 的 `/auth/refresh` 签发（真实 HS256 + iss + aud），device 三端点真实执行 `requireAuth`，WSS 真实验签。唯一"假"的是**测试用户与 refresh token 的来源**，而这两者本来就是测试数据。
3. **失败可回退**：任何一步不通，删掉 fixture 即可，不留代码债。

**如果你更愿意花 5 分钟而不是承担任何 fixture**：保留 Google OAuth（3.3A.2 已给出精确回调与变量名）。这是**风险最低**的选项，也是我作为工程判断会先推荐给团队的一条——A-lite 只在"确实拿不到 GCP 权限"时才启用。

**明确不推荐**：方案 B（在认证中间件/provider 里加 staging 分支）。它把"能自签身份"的代码写进生产二进制，收益却与 A-lite 相同。

---

## 11. 具体文件与代码修改范围

| 项 | A-lite | 方案 B | 方案 C |
|---|---|---|---|
| `cloud/src/routes/auth.ts` | 不改 | **改** | 不改 |
| `cloud/src/oauth/providers.ts` | 不改 | **改** | **改**（URL 可配置） |
| `cloud/src/mcp-devices/*` | 不改 | 不改 | 不改 |
| Desktop `account/*` | 不改（或用独立 Electron 脚本） | 可能改 UI | 不改 |
| 新增文件 | `/tmp` 下脚本 ×2（不进仓库） | Cloud provider 文件 | 本地 OIDC 服务 |

A-lite 的脚本自身必须带三重自检（这是"没有代码门禁"的补偿）：

```text
1. NODE_ENV === 'staging'
2. BASE_URL 的 host 是 127.0.0.1（且端口为预期的 3001）
3. DATABASE_URL 的库名 === 'brewphase_staging'
任一不满足 → 拒绝执行并退出（exit 2）
```

---

## 12. 测试矩阵

| # | 用例 | 预期 |
|---|---|---|
| 1 | fixture 后 Desktop `account.snapshot().state` | `signed-in`，userId 为测试用户 |
| 2 | `/auth/refresh` 签发的 token 的 `aud` | `brewphase-desktop` |
| 3 | 该 token 打 Production `/mcp-devices/register` | **401**（不同签名密钥） |
| 4 | 该 token 篡改一位后打 Staging | 401 |
| 5 | 过期 token（把 TTL 设 1s 后等待） | 401 |
| 6 | 删除 user 后调用 | 401 / 用户不存在 |
| 7 | 撤销 session 后 refresh | 401（`session_revoked`） |
| 8 | register → confirm → credentials | 三步全过，device 归属测试用户 |
| 9 | hello 签名被篡改 | 握手被拒（4001/4009） |
| 10 | hello 缺 `write.v1` | 写派发被拒（只读可通） |
| 11 | WSS 建立后 Device Online | registry 有该 device，Desktop `linkState=online` |
| 12 | 8 个只读工具 | 真实数据（非 DEVICE_OFFLINE） |
| 13 | 三个写工具 | 403 / 不在 tools/list，且不产生提案 |
| 14 | 脚本指错环境（production/base_url 非 loopback） | 脚本拒绝执行 |

用例 3、14 是**隔离的硬证据**，其余是功能验证。

---

## 13. 不可绕过的安全约束

1. 绝不修改 `requireAuth` 让其接受无签名/弱签名 token；
2. 绝不复用 `JWT_SIGNING_KEY`（Staging 与 Production 必须不同——已满足）；
3. 绝不读取/复制主工作区 `cloud/.env` 的生产凭据；
4. A-lite 脚本必须在执行前自检环境（§11 三重条件），不满足即退出；
5. 测试用户/设备/Grant 必须带可识别前缀，便于清理与审计；
6. 每轮结束删除 fixture（session/user/device/grant）与 `credentials.json`；
7. Staging 写 Gate 全程关闭，不因"要测数据"而开启；
8. 任何"为方便测试"而放宽 `redirect_uri`、CORS、Host 白名单的做法都禁止。

---

## 14. 结论与建议

- **结论**：Local Staging Test Auth **可以安全实施**，但正确形态是 **A-lite（进程外 fixture）**，而不是在认证链里加分支。它不改一行产品代码，且失败可完全回退。
- **前置条件**：需要确认 Desktop `credentials.json` 的加密载荷格式（`{version, alg, payload}` + `safeStorage.encryptString`），并在一次性 Electron 脚本里复现；这属于下一阶段的实现细节，不影响架构结论。
- **工程建议**：如果 GCP 权限可得，**优先用 Google OAuth**（一个控制台动作、零 fixture）；A-lite 作为"无外部依赖"的备选。
- 本阶段**未**修改任何代码、未启动任何服务、未写入 Staging 数据；`/Users/banmu/Brew/BrewPhase/cloud/.env` 未被读取。
