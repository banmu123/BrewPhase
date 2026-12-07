# Phase 4.2-R2A — 测试身份 provision 可行性审计

> 性质：**只读审计**。未创建用户、未创建设备、未修改服务器、未改认证代码。
> 结论：**C —— 没有安全可行的自动方案，必须由人工完成 OAuth 登录与设备确认**；
> 且比原判断多一层硬阻断：**已安装的 0.2.5 把登录与配对入口编译期关闭了**。
>
> 阶段基线：`22116e8c5d038790df3edf327127142e011765c3`（含 4.2-R 证据措辞修正）
> 分支：`ops/remote-mcp-phase-4-2r2-identity-feasibility`

---

## 0. 结论摘要

| 项 | 结果 |
|---|---|
| 身份创建路径数量 | **1 条**：Provider OAuth 回调内的 `findOrCreateUserWithIdentity` |
| 是否存在 dev/test 登录后门 | **不存在**（Provider 名硬编码两值，无 seed 脚本，无 admin 路由） |
| Staging 是否可能有开发模式宽松行为 | **不可能**：preflight 强制 `NODE_ENV=production` |
| 0.2.5 UI 能否完成登录 + 配对 | **不能**：`REMOTE_ACCESS_VISIBLE = false`、`CLOUD_ACCOUNT_VISIBLE = false` |
| 是否需要新增认证机制 | **不需要**（这是关键结论） |
| 是否建议实施 Staging Identity Bootstrap | **不建议**（见 §5） |
| 选定方案 | **C + 测试构建打开既有入口**：标准 OAuth 登录，零认证代码改动 |
| 真实设备验收条件 | **不具备**（缺测试构建 + 账号 + Provider 回调核对） |
| P1-1 / P1-2 / P1-3 / P1-4 | 全部**未关闭** |
| WSS 真机 9 项 | 仍 **0/9** |

---

## 1. Git 与审计基线

| 项 | 值 |
|---|---|
| 分支 | `ops/remote-mcp-phase-4-2r2-identity-feasibility`（从 `22116e8c` 创建） |
| 第一阶段提交 | `22116e8c5d038790df3edf327127142e011765c3` `docs(remote-mcp): tighten phase 4.2r evidence wording` |
| 工作区 | 干净（本阶段只新增本报告） |
| 未提交修改 | 无 |

---

## 2. 第一阶段：4.2-R 报告的三处证据修正

唯一改动文件：`REMOTE_MCP_PHASE_4_2R_HOST_HARDENING_AND_DEVICE_PROVISIONING_REPORT.md`（+25 / −3）。

### A. 镜像源码归属拆成三层

原文（§2 尾注）：「部署目录的 git HEAD 实测为 `1118f05`，与镜像对应关系成立。」

问题：把「目录 HEAD」与「镜像由该 commit 构建」合成一个结论，中间缺少构建凭证。

修正后：

| 事实层 | 状态 | 证据 |
|---|---|---|
| 部署目录 Git HEAD | **已验证** | `git -C /opt/brewphase-repo rev-parse --short HEAD` |
| 运行镜像 SHA256 | **已验证** | `docker inspect` |
| 镜像由该 commit 构建 | **NOT VERIFIED** | 无构建日志、无 attestation、镜像 `Config.Labels` 无 revision 标签 |

并写明关闭该项需要什么：构建时写入 revision 标签，或保留带 commit SHA 的构建记录。

### B. CI 首次失败根因改为 UNKNOWN

原文：「因此判定为 **CI 环境侧偶发**」。

问题：失败用例名、失败断言、runner 状态三项全空，无法支撑「环境侧偶发」这种归因。

修正后：显式写入 **`FIRST CI FAILURE ROOT CAUSE: UNKNOWN`**，并补充两条推理边界：

- 本地同 commit 全绿只说明「该 commit 在本地环境可通过」，不能反推 CI 失败归属；
- 后续 run 成功不构成对前一次失败的解释（若属真实缺陷它本应复现；未复现只说明不具备确定性复现条件）。

### C. 测试用户数量不预设

原文：「首次登录即创建 `users=3`」。

修正后：「预期独立 Staging 测试用户会使用户数增加；**最终用户数量以真实 OAuth 登录后的数据库只读查询为准**」。

阶段结论（结果 B）与风险计数（P0=0 / P1=4 / P2=7 / P3=3）未变。

---

## 3. 身份体系源码路径（逐条核对，非文档推断）

### 3.1 用户登录与用户创建

| 环节 | 文件 | 关键函数 / 事实 |
|---|---|---|
| 授权入口校验 | `cloud/src/oauth/authorization.ts:29-50` | `validateAuthorizeInput()`：provider **只能是 `google` / `github`**；state 32–128 base64url；PKCE 仅 S256（43 字符）；redirect_uri 仅 `http://127.0.0.1:<port>/callback` |
| 授权入口路由 | `cloud/src/routes/oauth.ts:41-69` | 校验通过 → `createOauthTransaction()` 落库 → 302 到 Provider |
| Provider 回调 | `cloud/src/routes/oauth.ts:76-92` | `GET /oauth/callback/:provider` → `handleProviderCallback()` |
| 回调编排 | `cloud/src/oauth/callback.ts:58-175` | 先**原子消费** Transaction → `adapter.exchangeAndVerify()` → 同一事务内 `findOrCreateUserWithIdentity()` + 签发一次性 code + 写 `login_success` 审计 |
| **用户创建（唯一路径）** | `cloud/src/users/user-service.ts` `findOrCreateUserWithIdentity()` | 先按 `(provider, provider_subject)` 查；未命中才 `INSERT users` + `INSERT user_identities`；并发由唯一索引 23505 兜底重读 |
| 身份唯一约束 | `cloud/src/db/schema.ts:66` | `user_identities_provider_subject_uq (provider, provider_subject)`；**相同邮箱绝不自动合并** |
| Provider 注册表 | `cloud/src/oauth/providers.ts:9,11,13,20-45` | `ProviderName = "google" \| "github"`；`PROVIDER_NAMES` 与 `isProviderName()` 硬编码两值；`createProviders()` 仅当 client id+secret 同时存在才注册该 provider |

**结论**：创建用户的入口只有一处，且必须经过 `ProviderAdapter.exchangeAndVerify()`。没有任何函数接受「直接给一个 subject 就建用户」。

### 3.2 会话

| 环节 | 文件 | 事实 |
|---|---|---|
| Access Token 签发 | `cloud/src/sessions/jwt.ts:46-63` | **HS256**（HMAC-SHA256，密钥 `JWT_SIGNING_KEY`，`kid` 支持 current/previous 轮换）；`iss = baseUrl`、`aud = TOKEN_AUDIENCE`；TTL 钳制 600–900s |
| Access Token 校验 | `cloud/src/sessions/jwt.ts:80-100` | `jwtVerify` 限定 `issuer` + `audience` + **`algorithms: ["HS256"]`** + `clockTolerance: 5`；无旁路参数 |
| 密码学分工（易混，务必分清） | — | **用户 JWT = HS256 对称密钥**；**设备 hello = Ed25519 非对称签名**（私钥只在 Desktop）。两者不是同一套算法，不能在报告或排障中互相替代 |
| 唯一校验实现 | `cloud/src/routes/auth.ts:32-47` `authenticateUser()` | 只认 `Authorization: Bearer` + `verifyAccessToken()`；catch 后统一 `invalidToken()` |
| Session 创建 | `cloud/src/sessions/session-service.ts:35-56` | refresh token 存 sha256(pepper)，带 `token_family` |
| Rotation / 重放 | `session-service.ts:94-219` | 已撤销且超 30s 宽限 → `revokeFamily()` 全族撤销 + `reuse_detected` |

### 3.3 设备注册与配对（三步，全部需要用户 JWT）

| 步骤 | 路由 | 前置 | 产出 |
|---|---|---|---|
| 1. 注册 | `POST /mcp-devices/register`（`mcp-devices/routes.ts:137`） | `requireAuth`（用户 JWT） | `pending` 设备 + **一次性**明文 `confirm_code` + `claim_secret` |
| 2. 确认 | `POST /mcp-devices/:id/confirm`（`:155`） | 用户 JWT + `confirm_code` | `pending → active`；6 位码连续错误达上限直接置 `revoked` |
| 3. 领取 | `POST /mcp-devices/:id/credentials`（`:175`） | 用户 JWT + `claim_secret`（**只从请求体读**） | 一次性 `device_token`（`bp_dev_…`） |

设备状态机（`mcp-devices/service.ts`）：`pending`（300s 窗口）→ `active` → `suspended` | `revoked`（终态）；每用户 `active + pending` 上限 5 台。

**关键约束**：`userIdOf()` 取的是 `c.get("authClaims").userId`，注释明确「请求体里的 user_id 从不被读取」→ 无法通过参数伪造身份。

### 3.4 Desktop 侧

| 环节 | 文件 | 事实 |
|---|---|---|
| Cloud 地址 | `Desktop/src/main/account/cloud-client.ts:85,88-105` | 默认 `http://127.0.0.1:3000`；`BREWPHASE_CLOUD_BASE_URL` 覆盖；**http 仅允许回环**，远程必须 https |
| 登录流程 | `account/account-service.ts:124-175` | 生成 client_state + PKCE → 起本机回调服务器 → `shell.openExternal(authorizeUrl)` → 等回调 |
| 凭据存储 | `account/credentials.ts:19-23,158-164` | refresh token 落 `safeStorage` 密文（`<userData>/account/credentials.json`，mode 0600） |
| 设备注册 | `remote/registration.ts:19-41,60-71` | 每次请求前向 AccountService 借一次 access token；不缓存、不持有 refresh token |
| 确认 | `remote/registration.ts:60-71` | 「第二重同意」：确认码只能把**已持有 claim_secret** 的设备转 active |

---

## 4. Staging 与正式环境的配置隔离

| 项 | 结论 | 证据 |
|---|---|---|
| 运行模式 | **Staging 必须是 `production` 模式** | `preflight-remote-mcp.ts:415`：`NODE_ENV !== "production"` 直接记 `node_env_not_production` 并失败 |
| 由此推出 | **Staging 不可能拿到 development 的宽松行为**（ephemeral 密钥、缺失密钥告警等） | `env.ts:401-417` |
| 服务身份 | `BASE_URL` 同时是 JWT `iss`、OAuth issuer、回调前缀 | `env.ts:438-447` 注释与 `assertIssuerBaseUrl` |
| Host 白名单 | `allowedHosts` 由 `BASE_URL` 派生 | `env.ts:471` |
| Provider 凭据 | 四项**均已配置**（只验证存在性，不读值） | 服务器只读：`GOOGLE_CLIENT_ID` len=72 / `GOOGLE_CLIENT_SECRET` len=35 / `GITHUB_CLIENT_ID` len=20 / `GITHUB_CLIENT_SECRET` len=40 |
| Provider 归属 | **NOT VERIFIED** | 无法在不登录、不读控制台的前提下证明这四把凭据属于 Staging 专用 OAuth App 而非生产 App |

**隔离程度的准确表述**：Staging 与正式环境靠 **env 文件 + 域名 + OAuth App** 三层区分，代码完全相同、镜像相同。这是设计意图（一份代码多处部署），代价是「任何代码级的测试身份能力都会同时存在于生产」。

---

## 5. 三条路径的可行性评估

### 路径 1：Provider 官方支持的测试方式

| Provider | 官方机制 | 对本项目的可用性 |
|---|---|---|
| Google | **独立项目 + Testing 发布状态**：官方明确要求 dev/test/staging 与 production 分属不同项目；Testing 状态不受验证约束，但有 100 用户上限、会出现「未验证应用」提示页 | **可用**，且官方要求正好是「Staging 用独立项目」。本项目 scope 仅 `openid email profile`（`oauth/google.ts:18`），属基础资料，不触发敏感 scope 审查 |
| GitHub | OAuth App 无「测试用户」概念；授权页对任意 GitHub 账户开放 | **可用**。本项目 **scope 留空**（`oauth/github.ts:10,47`）→ 仅读公开资料，无需组织/仓库权限 |

**必须由人工在控制台完成的步骤**：Google — 确认 Staging 项目的 OAuth Client 已登记 `https://api.phase.commitbrew.com/oauth/callback/google`；GitHub — 确认 OAuth App 的 Authorization callback URL 已登记 `.../oauth/callback/github`。两处均无只读 API 可查（需控制台登录），标 **NOT VERIFIED**。

**网络可达性实测（本机）**：

| 目标 | 默认环境代理（`127.0.0.1:61553`） | 系统代理（`127.0.0.1:7897`） | 直连 |
|---|---|---|---|
| `github.com` | **200** | 000 | — |
| `accounts.google.com` | **000**（CONNECT 502） | **302** | 000 |

两条路径在本机都可达，但**走不同代理**：GitHub 走环境代理，Google 只能走系统代理。Electron `shell.openExternal()` 使用系统浏览器（走 7897），因此 UI 登录不受 curl 环境变量影响。这一点决定了后续验收不能用 curl 的连通性结论替代浏览器实测。

### 路径 2：应用自身是否已有受支持的测试身份机制

逐项排查，**全部为空**：

| 检查项 | 结果 | 证据 |
|---|---|---|
| 开发环境登录机制 | 无 | `isProviderName()` 仅接受 google/github；`validateAuthorizeInput()` 同样 |
| 测试专用认证接口 | 无 | `cloud/src/routes/` 下无 test/dev 路由；`/admin` 全仓 0 命中 |
| 测试用户初始化工具 | 无 | `cloud/src/scripts/` 仅 `migrate.ts`、`preflight-remote-mcp.ts`；`package.json` scripts 无 seed |
| 被 Staging 禁用的开发身份能力 | 不存在 | 无任何 dev provider 注册分支 |
| 可复用的管理接口 | 无 | `users` 表无 `role` / `is_admin` 字段（`grep` 零命中） |

**但发现一个不是「测试机制」却决定成败的事实**：

`Desktop/src/renderer/src/shared/feature-visibility.ts:23-24`：

```ts
export const REMOTE_ACCESS_VISIBLE = false
export const CLOUD_ACCOUNT_VISIBLE = false
```

两个常量是**编译期字面量**，无 env 覆盖。后果：

- 已安装的 **0.2.5** 设置页**没有 Cloud 账号登录入口**，**没有 Remote Access 完整面板**（无「配对新设备」、无「开启」流程）；
- 只能渲染 `safety` 面板（仅当本会话内曾开启过）或完全隐藏；
- 因此**用 0.2.5 的 UI 无法完成登录与配对**，与「有没有账号」无关。

这修正了 4.2-R 报告 §12.1 的一处不准确表述（原文称 0.2.5「含 Remote Access 设置面板」——组件存在，但入口被 flag 关闭，UI 上不可达）。

注意区分：主进程功能**不受**该 flag 影响（`remote-service.ts:348` 注释明确不读它），flag 只切 UI 可见性。

### 路径 3：专用 Staging Identity Bootstrap

设计空间与风险（仅评估，不实施）：

| 设计要求 | 可实现性 | 风险 |
|---|---|---|
| 独立 Staging 开关 | 需新增 env（如 `STAGING_BOOTSTRAP_ENABLED`） | 与现有 `NODE_ENV=production` 强制冲突：Staging 就是 production 模式，无法用 NODE_ENV 区分 |
| 一次性高熵凭据 | 可（`randomToken(32)`） | 凭据本身落库/落日志的风险面新增一条 |
| 短有效期 | 可 | 同上 |
| 身份权限限制 | **不可行** | `users` 表无角色字段，创建的账号即普通用户，无法标注「仅测试」 |
| 禁止重复领取 | 可（唯一索引） | — |
| 不改变生产认证边界 | **不可行** | 同一镜像上生产，代码里存在「凭据换用户」路由，安全完全依赖 env 正确性 |

**判定：不建议实施。** 三条硬理由：

1. 它为认证核心新增了一条**凭据直接换用户**的路径，而系统当前的强项恰恰是「用户只能来自 Provider 验证过的身份」（`findOrCreateUserWithIdentity` 是唯一入口）。
2. 生产与 Staging 共用镜像，该路径在生产上只能靠一个布尔 env 关闭；一旦误配，等于公开注册后门。
3. 它解决的是一个**本来不存在的问题**：正常 OAuth 路径只需要一个人工点击，无需任何代码改动。

---

## 6. 选定方案

**`C`：没有安全可行的自动方案，需要明确的 Provider 人工步骤。**

精确表述（比原三选一更细，因为真正的阻断有两层）：

| 层 | 阻断 | 解除方式 |
|---|---|---|
| L1 | 0.2.5 UI 入口被 `REMOTE_ACCESS_VISIBLE = false` 关闭 | 从基线源码构建**仅供验收的测试构建**，把两个 flag 置 `true`（单行改动，**不入主分支、不发布**） |
| L2 | 无 Staging 专用账号；Provider 回调登记未核实 | 人工：准备一个 Google 或 GitHub 账号 → 控制台核对回调 → 在测试构建里完成登录与设备确认 |

**不采用**：SQL 造用户/设备、复用现有会话、导出私钥、放宽 Host 白名单、改 Provider Secret、新增 bootstrap 路由。

### 6.1 需要人工执行的最少步骤

1. **核对 Provider 回调**（控制台，10 分钟）：Google 与 GitHub 各确认一条 `https://api.phase.commitbrew.com/oauth/callback/{google,github}`。若为生产 App，则应另建 Staging 专用 App（Google 官方要求分项目）。
2. **准备测试身份**：一个专用 Google 账号**或**专用 GitHub 账号（GitHub 更省事：scope 留空，任何账号可用）。
3. **构建测试 Desktop**：分支 `ops/remote-mcp-phase-4-2r2-identity-feasibility` 或后续专门分支上，仅将 `feature-visibility.ts` 两个常量置 `true`，产出测试 App（独立 Bundle ID / Product Name）。
4. **以独立 userData 启动**（**Phase 4.2-R2B 修正：`--user-data-dir` 对 BrewPhase 无效，见下**）：
   ```bash
   mkdir -p "$HOME/Library/Application Support/BrewPhase-staging-4.2r2b"
   chmod 700 "$HOME/Library/Application Support/BrewPhase-staging-4.2r2b"

   env -u ELECTRON_RUN_AS_NODE \
     BREWPHASE_CLOUD_BASE_URL=https://api.phase.commitbrew.com \
     BREWPHASE_USER_DATA_DIR="$HOME/Library/Application Support/BrewPhase-staging-4.2r2b" \
     <测试App>/Contents/MacOS/BrewPhase
   ```
   - **`BREWPHASE_USER_DATA_DIR` 才是应用实际识别的隔离参数**：`index.ts:188-196` 把它传给 `resolveUserDataDir()`，命中即 `app.setPath('userData', userDataDir)`，且该调用在 `requestSingleInstanceLock()` 之前（实例锁也随之隔离）；`data-location.ts:44` 的 `activeDataDir()` 也优先读同一变量。
   - 旧稿写的 `--user-data-dir` 只对**裸 Electron 探针**成立：那是一次独立 App 的实测，**不能代替 BrewPhase 自身的验证**。BrewPhase 不读这个开关。
   - 必须用真实启动日志确认：`[boot] main module loaded (userData=<实际路径>, packaged=true)`（`index.ts:197`）。
   - 测试目录必须是**新建的空目录**；若已存在且含未知数据，停止，不得删除或覆盖。
5. **UI 内完成**：登录 → 设置页确认显示的 Cloud 地址为 `https://api.phase.commitbrew.com` → 开启远程访问（范围确认）→ 配对新设备 → 输入 6 位确认码 → 等待 `device_token` 领取。
6. **只回传非敏感状态**：`mcp_devices` 是否 +1、状态是否 `active`、`/ready` 的 `connection_count`。
7. **保留该设备 `active`**，供 4.3 复用。

第 3 步的改动属于**测试构建配置**，必须在报告中登记为「未入库的本地改动」；若决定入库，应单独走评审（因为它是产品可见性开关，不是测试工具）。

---

## 7. WSS 真机 9 项验收准备计划

前置条件：§6.1 全部完成，设备 `active`，Desktop 显示 online。

| 编号 | 实际操作 | 期望结果 | 证据 |
|---|---|---|---|
| WSS-01 | 真实 Desktop 启动并连接；同时 `openssl s_client -connect api.phase.commitbrew.com:443` | Electron 建立 TLS 1.3；不使用 `ws://`；证书校验未关闭 | Cloud 日志 `link_upgrade_accepted`；证书 subject/issuer/有效期 |
| WSS-02 | 在主进程侧记录实际 Upgrade 头（**不落盘明文**，只记布尔与字段名） | `Authorization: Bearer bp_dev_*` 存在；子协议含 `brewphase.remote.v1`；URL 无 query；Origin = BASE_URL Origin | `link_upgrade_accepted` + 头字段存在性断言 |
| WSS-03 | 观察真实 hello（device_id / 新 nonce / ts / Ed25519 签名 / 版本区间） | Cloud 依次执行：token 格式 → sha256 查 `token_hash` → status=active → `token_expires_at` → ±120s → 验签 → 原子 nonce → 版本协商 → 活跃连接处理 → `hello_ok` | `link_established`；Desktop 状态 online；`hello_ok.connection_id` 非空 |
| WSS-04 | 检查 `hello_ok` 内容 | `connection_id` 本次唯一；`instance_id = gw_bc2ccc57`；协商版本在区间内；`max_frame` 符合协议；`grants` 为数组（当前预期空，因 `mcp_grants=0`） | `hello_ok` 字段逐项；**空 grants 是预期，不得为凑数据造 Grant** |
| WSS-05 | 保持连接 ≥90s（≥4 个心跳周期） | Cloud 按协议 ping、Desktop pong、`last_seen_at` 持续更新、`connection_count=1`；无 `link_heartbeat_timeout` / `link_last_seen_update_failed` | 两次 `/ready` 采样 + `mcp_devices.last_seen_at` 前后差 + 日志计数 |
| WSS-06 | 连接前/中/后各采一次 `/ready` 与设备状态 | 0 → 1；期间仅一条有效连接；`last_seen_at` 递增 | `/ready.connection_count`；`mcp_devices.status`；`connection_count` 语义是**路由表条目数**，不是 socket 数 |
| WSS-07 | 关闭 Remote Access → 等待清理 → 重新开启 | 旧连接正常清理无残留；重连生成新 `connection_id`；重新签名 hello；重装 grants；`connection_count` 回到 1；无快速重连风暴 | 两次 `link_established` 的 `connection_id` 不同；间隔与次数 |
| WSS-08 | 再次关闭 Remote Access | WS 正常关闭；Cloud 收 close；`connection_count` 1 → 0；路由表清除；设备记录保留（`token_hash` / `public_key` 不被删）；Grant 不被误撤；无残留定时器 | `/ready` 0；`mcp_devices` 行仍存在且 status 仍为 `active`；日志无 error 级异常 |
| WSS-09 | 抽查整段窗口的 Cloud 与 Desktop 日志 | 敏感模式零命中：`bp_dev_`、`Bearer `、`Authorization`、`Origin`、hello 载荷、业务帧正文、URL query、Host 原文 | 逐模式 `grep -c` 计数（仅计数，不输出原文） |

### 7.1 安全负例（含密码学）的可执行方案

| 负例 | 能否在本阶段就绪后执行 | 方法 | 期望 |
|---|---|---|---|
| 无效 token | 可 | 已实测 | 101 后 5s `link_hello_timeout`（**不是**认证成功） |
| malformed Bearer | 可 | 已实测 | 401 |
| 错误签名 | 可（**无需私钥**） | 用 `bp_dev_*` 真实 token 但 hello 签名填随机 64 字节 | **WS 已建立后**的 hello 阶段拒绝：日志 `link_handshake_rejected`（`phase:"verify"`, `kind:"unauthorized"`），close **4001**；**不是** HTTP Upgrade 拒绝。设备状态不变（`verifyHandshake` 全函数只有 1 处 `select`，无 update/insert） |
| nonce 重放 | 可，但需抓一次真实 hello | 抓取真实设备首帧 hello，重放同一帧 | 同上事件，`kind:"unauthorized"`，close **4001**（`handshake.ts:182` 把 `replay` 归 unauthorized）；容量耗尽才是 `kind:"nonce_capacity"` → close **1011**。设备状态不变 |
| 时间偏差超限 | **需第二台测试设备** | 需真实私钥签名 `ts±>120s` 的 hello → 只能用「自建 Ed25519 密钥 + 走真实注册流程」的临时设备 | `link_handshake_rejected`，`kind:"protocol"`，`detail:"clock skew"`（`handshake.ts:163`），close **4001**。**不存在** `stage=ts_skew` 这种字段 |
| 版本区间无交集 | **需第二台测试设备** | 同上，`min/max_version` 无交集 | `link_handshake_rejected`，`kind:"version"`，close **4002**（`VERSION_UNSUPPORTED`） |
| 设备已撤销 / 已暂停 | 需第二台或消耗该设备 | 撤销后重连 | `kind:"revoked"` → close **4003**；`kind:"suspended"` → close **4005** |

> **事件名分两层，不可混写**（Phase 4.2-R2B 修正）：
> - **HTTP Upgrade 阶段**（还没建立 WS）：`link_upgrade_rejected`，带 `stage` ∈ `lifecycle | path | query | host | origin | subprotocol | token`（`link-server.ts:396-403`），HTTP 状态码 400/401/403。
> - **hello 阶段**（WS 已 101，设备认证中）：`link_handshake_rejected`，带 `phase:"verify"` 与 `kind`，关闭码见上表。
>
> 把「错误签名」写成 `link_upgrade_rejected` 是错的：签名在 hello 帧里，Upgrade 阶段还没读到它。
| 设备撤销后连接 | 可（但会消耗该设备） | 需另建设备或用第二台，撤销后重连 | close `4003`；`dispatch` 得 `DEVICE_REVOKED` |

结论：**WSS-01～09 与「错误签名 / nonce 重放」只需 1 台设备**；「时间偏差 / 版本不兼容 / 设备撤销」需要 **1 台额外临时设备**（其私钥由测试侧生成并持有，绝不复用真机私钥）。这一条要写进 4.3 的准备工作，否则到时会被卡住。

---

## 8. 本次审计的已知副作用（如实披露）

审计中执行了 **1 次** `GET /oauth/authorize?provider=google&...` 探测（用于确认 Cloud 侧 Provider 是否注册）。该请求在正常业务流程中会创建一条 `oauth_transactions` 行：

| 项 | 实测 |
|---|---|
| `oauth_transactions` 行数 | **1**（即本次探测产生，此前为 0） |
| 内容 | provider=google、state/code_challenge 哈希、redirect_uri；**不含任何用户身份** |
| 生存期 | TTL 到期自动失效（探测时剩余 4 分 52 秒） |
| 是否创建用户 / 会话 / 设备 | **否**：`users=2`、`mcp_devices=0` 均未变 |
| 探测结果 | `302 → accounts.google.com`；`provider=bogus` 得 `400 unsupported_provider`（零写入） |

这条记录是「不做任何写入」这一约束的唯一例外，必须记录在案：它不改变授权状态，不产生可登录身份，5 分钟后自然消失。后续同类探测应避免，除非接受同等副作用。

---

## 9. 未解决的安全问题

| # | 问题 | 影响 | 是否本阶段需处理 |
|---|---|---|---|
| 1 | Provider 凭据归属未证明（可能是生产 App 被 Staging 复用） | 若共用，Staging 登录会命中生产 App 的授权记录与配额；Google 官方要求分项目 | 人工核对控制台，**不在代码层** |
| 2 | 测试构建 `flag=true` 若误发布，会把未开放入口暴露给用户 | 功能可见性错配 | 靠构建流程约束（测试构建不发布、不入主分支） |
| 3 | `oauth_transactions` 无「来源」标记 | 无法区分真实登录尝试与审计探测 | P3 级，不必处理 |
| 4 | `/ready` 公开 `instance_id` / `connection_count`（P2-6） | 信息暴露 | 已登记，本阶段不修 |
| 5 | CIMD 元数据未声明（P2-1） | 真实客户端可能不走 CIMD | 待 4.3 真实客户端结论 |

---

## 10. 风险状态

| 编号 | 状态 | 变化 |
|---|---|---|
| P0 | **0** | 无 |
| P1-1 | **未关闭** | 真机 WSS 9 项仍 0/9 |
| P1-2 | **未关闭** | 真实 ChatGPT OAuth 未验收 |
| P1-3 | **未关闭** | 备份/恢复未演练 |
| P1-4 | **未关闭，原因已细化** | 原「缺测试账号 + 已配对设备」→ 精确为「**UI 入口编译期关闭** + 缺账号 + Provider 回调未核实」 |
| P2-1 … P2-6 | 不变 | — |
| P2-7a / 7b | 不变（7a 已修复，7b 残余：边缘拒绝无应用侧日志） | — |
| P3 | 3 项 | 新增第 3 条（`oauth_transactions` 无来源标记） |

**是否具备进入真实设备验收的条件：不具备。** 需要先完成 §6.1 的第 1–3 步（控制台核对 + 账号 + 测试构建）。

---

## 11. 证据分级

| 级别 | 内容 |
|---|---|
| **源码已验证** | 用户创建唯一入口、Provider 名硬编码两值、设备三步均需用户 JWT、`authenticateUser` 无旁路、preflight 强制 production、`REMOTE_ACCESS_VISIBLE = false`、nonce 重放不改设备状态 |
| **配置已验证** | 服务器四项 Provider 凭据存在（仅长度）；`NODE_ENV=production`；`BASE_URL` 指向 Staging |
| **运行环境已验证** | `/health` 200、`/ready` 200（`connection_count=0`）、`users=2`、`mcp_devices=0`、`auth_sessions` 活跃 0 条、`oauth_transactions=1`（本次探测）、Google/GitHub 授权端点可从本机触达（不同代理） |
| **仍未验证** | Provider 回调登记、Provider 归属、0.2.5 真实 UI 路径、测试构建可行性、Desktop 实际 userData 路径、WSS 九项、密码学负例 |

---

## 12. 下一步

1. 人工完成 §6.1 第 1–3 步（控制台核对 → 账号 → 测试构建）。
2. 设备配对成功后，按 §7 执行 WSS-01～09 与两组边缘负例，另建 1 台临时设备补「时间偏差 / 版本不兼容 / 设备撤销」。
3. 全部通过且证据完整后，才具备关闭 P1-1 的条件；本阶段不关闭任何 P1。

---

*Phase 4.2-R2A 完成。审计性质，未进入 Phase 4.3。*
