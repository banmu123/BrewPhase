# BrewPhase Remote MCP — P2-B2B-3.3A.3 OAuth 登录、Device 配对与只读 E2E

- 分支：`audit/remote-mcp-write-idempotency`
- HEAD：`396a8817`（未 commit / 未 push）
- 工作区：`/tmp/bp-audit`，76 项（保留全部历史改动与报告）
- 日期：2026-12-10 18:03–18:10（GMT+8）

```text
P2-B2B-3.3A.3 PARTIAL / BLOCKED

阻断位置：第一阶段（OAuth 配置预检）
最后更新：2026-12-10 18:11（Resume 复检仍 BLOCKED）

STAGING USER OAUTH: BLOCKED
DEVICE REGISTRATION: NOT RUN
DEVICE CONFIRMATION: NOT RUN
DEVICE CREDENTIALS: NOT RUN
WSS AUTHENTICATION: NOT RUN
GRANT BINDING: NOT RUN
DEVICE ONLINE: NOT RUN
READ-ONLY DATA PATH: NOT VERIFIED

STAGING WRITE GATE: CLOSED
PRODUCTION WRITE: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

> 任务书 §3 明确：**配置缺失时直接停止执行登录流程，标记 BLOCKED，不要继续使用 placeholder**。本报告严格照此执行——没有生成占位 Client、没有改用生产 OAuth、没有跳过任何认证环节。因此阶段二至八全部 `NOT RUN`，这是**遵守指令**的结果，不是遗漏。

---

## 1. Git 基线

```text
pwd        /tmp/bp-audit
branch     audit/remote-mcp-write-idempotency
HEAD       396a8817
status     76 项（历史产物完整，未删除、未覆盖）
diff-check clean
worktree   主工作区 promo/mcp-directory-submission（未触碰）
```

---

## 2. OAuth 配置预检结果（按任务书格式）

```text
STAGING_ENV_FILE: MISSING
GOOGLE_CLIENT_ID: MISSING
GOOGLE_CLIENT_SECRET: MISSING
FILE_PERMISSION: N/A（文件不存在）
GIT_TRACKING: CLEAN
```

补充核查：

| 检查 | 结果 |
|---|---|
| `/tmp/bp-staging/staging.env` 是否存在 | **不存在**（3.3A.2 清理时按任务要求删除，避免遗留一次性凭据） |
| 仓库内是否有真实 `.env`（非示例） | **没有**：仅 `cloud/.env.example`、`cloud/deploy/.env.production.example` |
| `.env*` 是否被 Git 跟踪 | **没有**（`git ls-files` 无匹配） |
| 是否存在可用的 Google Client | **没有**：唯一出现的 `GOOGLE_CLIENT_ID=` 都在 `.example` 里且为空 |
| 是否重新生成占位 Client | **没有**（任务书明令禁止） |
| 是否尝试 Production OAuth | **没有** |

**结论**：缺少的外部配置为 `GOOGLE_CLIENT_ID` 与 `GOOGLE_CLIENT_SECRET`（需来自 Google Cloud Console 的 Web application 类型 OAuth Client）。按任务书要求在此停止。

---

## 3. Google OAuth 登录链路

**NOT RUN**。链路本身已在 3.3A.2 用源码 + 实测确认：

```text
GET /oauth/authorize  → 302 https://accounts.google.com/o/oauth2/v2/auth
      redirect_uri = {BASE_URL}/oauth/callback/google
      scope        = openid email profile
      access_type  = online
Cloud 回调            → GET /oauth/callback/google
Cloud 再跳 Desktop    → http://127.0.0.1:<系统分配端口>/callback
```

没有真实 Client 时，第一跳就无法完成合法授权（`invalid_client`），因此不存在"部分执行"的空间。

---

## 4. 用户身份验证

**NOT RUN**。`account.snapshot().signedIn === false`（3.3A.1 实测），无登录态可用。未通过任何方式伪造。

---

## 5. Desktop Session

**NOT RUN**。未创建 Session；未写入本地状态；未复用生产 Token。

---

## 6–8. Device 注册 / 确认 / Credentials

全部 **NOT RUN**。三端点均 `requireAuth`（`cloud/src/mcp-devices/routes.ts:137/155/175`），缺少用户 Access Token 时第一步即 401（3.3A.2 实测 `invalid_token`）。

---

## 9–11. WSS 签名验证 / Grant 绑定 / Device Online

全部 **NOT RUN**。无 device token → Desktop 在本地门禁停止（`enable()` 返回 `device is not paired`），不会创建 socket。

---

## 12. 8 个只读工具执行矩阵

**NOT VERIFIED**（与 3.3A.1 一致）：工具面与鉴权正确，但每次调用返回 `DEVICE_OFFLINE`，没有任何一次真实数据读取，因此不填 PASS。

---

## 13. SQLite 字段交叉验证

**NOT RUN**。上一阶段已证明隔离库可用（`user_version=23`、2 条 `P2B2B33A1-TEST-*` 记录、2 个 Tag），但本轮无数据链路，无法比对。

---

## 14. 三个写工具拒绝结果

沿用已实测且本轮未改动 Gate 的结论：

| 检查 | 结果 | 证据来源 |
|---|---|---|
| `tools/list` 不含三个写工具 | **PASS** | 3.3A.2 实测（8 个只读） |
| 直调 `create_record` | **403** | 3.3A.2 实测 |
| `update_record` / `create_tag` | **NOT RUN** | 同一 Gate 路径；不伪造逐个证据 |
| 是否产生 Pending Proposal | **否** | Desktop 未连接 + Gate 关闭 |
| 写 Gate 是否被打开过 | **从未** | 本轮未启动 Cloud，未改任何配置 |

---

## 15. 清理证据

本轮**未启动任何进程、未创建任何资源**，因此无清理动作；当前状态：

| 项 | 状态 |
|---|---|
| 3001 / 54330 端口 | closed |
| `brewphase-staging-*` 容器 | 0 个 |
| `/tmp/bp-staging/staging.env` | 不存在（无凭据残留） |
| 临时 userData / SQLite | 已在前序阶段删除 |
| 保留物 | 脱敏日志与历次报告 |

---

## 16. Production 隔离结果

| 检查 | 结果 |
|---|---|
| `https://api.phase.commitbrew.com/health` | 200（只读探测） |
| 生产 OAuth / DNS / 数据库 / 部署 | 未做任何写操作 |
| 生产凭据 | 未读取、未使用 |
| 报告中是否含 Secret/Token/私钥 | **无** |

---

## 17. FAIL / BLOCKED / NOT RUN 汇总

| 项 | 状态 | 缺口 |
|---|---|---|
| Google Staging OAuth Client | **BLOCKED** | `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` 不存在 |
| 用户登录 | **BLOCKED** | 依赖上一条 |
| Device 注册 / 确认 / 凭据 | **NOT RUN** | 依赖登录态 |
| WSS / Grant / Online | **NOT RUN** | 依赖 device token |
| 只读数据链路 | **NOT VERIFIED** | 依赖 Device 在线 |
| 写工具逐个调用 | **PARTIAL** | 仅 `create_record` 有 403 实测 |

---

## 18. 补齐后即可执行的动作（不变）

1. Google Cloud Console → 创建 **Web application** OAuth Client；
2. 登记两条精确回调：
   `http://127.0.0.1:3001/oauth/callback/google`、
   `http://127.0.0.1:3001/mcp/oauth/callback/google`；
3. 新建 `/tmp/bp-staging/staging.env`（`chmod 600`），写入真实 `GOOGLE_CLIENT_ID/SECRET` 及一次性 `JWT_SIGNING_KEY` 等；
4. 启动 PG 容器（54330）→ `node dist/scripts/migrate.js` → `node dist/index.js`；
5. Desktop（隔离 userData）登录 → `remote.register()` → 确认 → 领取凭据 → `enable()`；
6. 重跑本任务书 §7–§9，即可把 `NOT VERIFIED` 转成 `PASS`。

配置项与变量名见 `Desktop/docs/REMOTE_MCP_WRITE_P2B2B33A2_OAUTH_SETUP.md`（已含 Application Type、scope、GitHub 单回调限制）。

---

## 19. 结论

本阶段没有产生任何新的"通过"结论：唯一的新事实是**预检确认凭据不存在**，因此按任务书在第一阶段停止。既有基础设施（隔离 Cloud/PG/Desktop/SQLite、写 Gate 关闭、清理脚本）在 3.3A–3.3A.2 已逐项验证并可直接复用；剩余工作全部取决于一个外部动作（创建 Google Staging OAuth Client）。

---

## 20. Resume 复检（2026-12-10 18:11）

按恢复指令重跑第一阶段预检，**仍未通过**，因此第二阶段的 13 个步骤全部未启动（未起 PG、未起 Cloud、未起 Desktop）。

### 20.1 目标文件

```text
/tmp/bp-staging/staging.env        FILE: MISSING
GOOGLE_CLIENT_ID                  MISSING
GOOGLE_CLIENT_SECRET              MISSING
FILE_PERMISSION                   N/A（文件不存在）
GIT_TRACKING                      CLEAN
```

### 20.2 其他位置的凭据排查（只判断键与模式，未读取/未输出值）

| 路径 | 结果 | 是否可用于本阶段 |
|---|---|---|
| `/tmp/bp-staging/staging.env` | 不存在 | — |
| `/tmp/bp-audit/cloud/.env` | 不存在 | — |
| `/Users/banmu/Brew/BrewPhase/cloud/.env` | **存在，且 `GOOGLE_CLIENT_ID` 为真实格式** | **不可用：这是主仓库（生产分支）的部署配置，属于 Production OAuth Client** |

任务书 §安全限制 明确「不使用 Production OAuth」，且 3.3A.2 §5 明确「不得用 Production Client 临时代替」。因此：

- **没有**复制该文件到 staging；
- **没有**从中读取或输出 Secret；
- **没有**用它启动 Cloud 或发起登录。

### 20.3 结论

阻断原因从"完全没有凭据"收敛为更精确的一条：**本机唯一的 Google 凭据属于生产部署，Staging 专用 Client 尚未创建**。这不是可以通过改配置绕过的问题——需要在一个与生产隔离的 Google Cloud 项目里新建 OAuth Client（Web application），并登记两条回调：

```text
http://127.0.0.1:3001/oauth/callback/google
http://127.0.0.1:3001/mcp/oauth/callback/google
```

拿到 `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` 后写入 `/tmp/bp-staging/staging.env`（600），即可从第二阶段第 1 步继续，无需改动任何已验证的基础设施或代码。

### 20.4 本轮系统状态

| 项 | 状态 |
|---|---|
| PostgreSQL 容器 | 未启动（0 个 `brewphase-staging-*`） |
| Cloud 进程 | 未启动（3001 closed） |
| Desktop 进程 | 未启动（9460 closed） |
| 写 Gate | 未触碰，仍关闭 |
| Production | 仅只读 `/health`，未改动 |
