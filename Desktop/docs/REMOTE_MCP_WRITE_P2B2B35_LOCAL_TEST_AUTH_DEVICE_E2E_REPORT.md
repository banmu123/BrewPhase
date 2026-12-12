# P2-B2B-3.3A.5 — Local Staging Auth Fixture & Real Device Pairing

```text
P2-B2B-3.3A.5 LOCAL STAGING AUTH & DEVICE DATA PATH VERIFIED

CREDENTIAL FORMAT: VERIFIED
SAFE STORAGE: VERIFIED
STAGING SESSION: VERIFIED
REAL DESKTOP REFRESH: PASS
REAL REQUIRE AUTH: PASS
DEVICE REGISTRATION: PASS
DEVICE CONFIRMATION: PASS
DEVICE CREDENTIALS: PASS
WSS AUTHENTICATION: PASS
GRANT BINDING: PASS
DEVICE ONLINE: PASS
READ-ONLY DATA PATH: PASS

STAGING WRITE GATE: CLOSED
PRODUCTION WRITE: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

- 分支 `audit/remote-mcp-write-idempotency` @ `396a8817`；**零 commit / 零 push**
- 工作区收尾实测 **78 项**（与开工基线一致；本轮无新增仓库文件）
- 主工作区 `promo/mcp-directory-submission` 未触碰
- 未读取主工作区 `cloud/.env` 的任何凭证值（全程仅 `grep -l` 判模式，见 3.3A.3 §20.2）

---

## 1. Git 基线

```text
$ cd /tmp/bp-audit && pwd && git branch --show-current && git rev-parse HEAD
/tmp/bp-audit
audit/remote-mcp-write-idempotency
396a8817c0628b09e2935cd19c8fcdcc8be222ac

$ git status --short | wc -l        → 78
$ git diff --stat | tail -2         → 29 files changed, 1222 insertions(+), 83 deletions(-)
$ git diff --check                  → 无输出（exit 0）
$ git worktree list
/Users/banmu/Brew/BrewPhase  5a53721b [promo/mcp-directory-submission]
/private/tmp/bp-audit        396a8817 [audit/remote-mcp-write-idempotency]
/Users/banmu/r2k6-build-wt   8b5b914c (detached HEAD)
```

收尾复核：HEAD 不变、`git status --short` 仍 78 项、`diff --check` 干净。

---

## 2. credentials.json 真实格式（逐项源码确认）

| 项 | 真实实现 | 证据 |
|---|---|---|
| 文件路径 | `<userData>/account/credentials.json` | `src/main/index.ts:788` |
| 外层 JSON | `{ version: 1, alg: 'safeStorage-v1', payload: <base64> }` | `account/credentials.ts:68-72`、`save()` 的 `:158` |
| `version` 含义 | 值为字面量 `1`；只用于格式版本判定，不参与密钥派生 | `:69` `z.literal(1)` |
| `alg` 允许值 | 仅 `'safeStorage-v1'` | `:70` `z.literal('safeStorage-v1')` |
| `payload` 编码 | `safeStorage.encryptString(JSON).toString('base64')` | `:151-152` |
| 明文载荷 | `{ provider, userId, displayName, avatarUrl, createdAt, refreshToken }` | `:74-81`、`:151` |
| 加密调用 | `secretBox.encrypt` → 生产注入 `safeStorage.encryptString` | `index.ts:790-792` |
| 解密调用 | `Buffer.from(envelope.payload,'base64')` → `secretBox.decrypt` | `credentials.ts:130` |
| 文件/目录权限 | 文件 `0600`、目录 `0700` | `:83-84`、`:162-165` |
| 原子写 | 先写 `.tmp` → `chmodSync(0600)` → `renameSync` | `:160-166` |
| 读取时机 | `restore()` 在启动时同步读盘，随后后台 `verify()` | `account-service.ts:97-115` |
| 失败语义 | `unavailable` / `unreadable` / `decrypt-failed` 一律按未登录，绝不退化成明文 | `:109-144` |
| Refresh 更新时机 | 每次轮换成功立刻 `persist()`（否则重启即掉线） | `account-service.ts:358-390` |

**结论：可以通过现有 safeStorage 机制生成兼容凭证**（未绕过任何读取路径），因此未触发 BLOCKED。

---

## 3. safeStorage 可用性（真机探针）

```text
PROBE {"appName":"brewphase-desktop","platform":"darwin","available":true,
       "cipherBytes":19,"roundtrip":true,"hasAsync":true}
```

关键细节：直接用 `electron some-script.cjs` 启动时 `app.getName()` 为 **`Electron`**，keychain 条目会落在 `Electron Safe Storage`，与真实应用（`brewphase-desktop Safe Storage`）**不是同一把钥匙**。因此 Fixture 采用「独立 app 目录 + 同名 `package.json`」启动：

```text
/tmp/bp35b-fixture/package.json → {"name":"brewphase-desktop","main":"main.cjs"}
$ npx electron /tmp/bp35b-fixture  →  appName=brewphase-desktop
```

keychain 条目存在性（只查存在，不取值）：

```text
brewphase-desktop Safe Storage: present
Electron Safe Storage:          present（探针遗留，无害）
```

跨进程解密最终由**真实应用读 Fixture 写的文件成功**证明（§7），不是靠同进程回环推断。

---

## 4. auth_sessions 真实 Schema

`cloud/src/db/schema.ts:72-104`：

| 列 | 约束 | 说明 |
|---|---|---|
| `id` | uuid PK default random | |
| `user_id` | uuid not null FK → users(`cascade`) | |
| `refresh_token_hash` | text not null **unique** | 只存哈希 |
| `token_family` | uuid not null | 轮换族；复用旧 token → 撤销整族 |
| `device_id` / `device_name` | uuid null / text default '' | 预留 |
| `user_agent` / `ip_hash` | text not null default '' | |
| `expires_at` | timestamptz not null | |
| `revoked_at` | timestamptz null | |
| `replaced_by` | uuid null | 轮换链指针 |
| `created_at` / `last_used_at` | timestamptz not null default now() | |

`users`（`:26-42`）：`id`、`status`（`active|suspended|deleted`，有 CHECK）、`display_name`、`avatar_url`、`created_at`、`updated_at`。

---

## 5. Refresh Token Hash 实现

```text
pepperedSha256Hex(pepper, domain, value)      security/crypto.ts:13-17
  = sha256(`${domain}:${pepper}:${value}`)   // utf8 → hex

refreshTokenHash(pepper, raw)                  sessions/refresh-token.ts:12-14
  = pepperedSha256Hex(pepper, "refresh-token", raw)

generateRefreshToken() = randomToken(32)       // 32 字节 → base64url 43 字符
```

Fixture 用**完全相同的公式**计算哈希后入库；明文只存在于 Fixture 进程内存与 safeStorage 密文中。

---

## 6. Fixture 实施方式

位置：`/tmp/bp35b-fixture/`（仓库之外、非产品代码路径；收尾已删除）。它只做五件事：

```text
1. 读 /tmp/bp-staging/staging.env（600）拿 DATABASE_URL 与 SESSION_TOKEN_PEPPER
2. 断言目标 userData 在临时根内、父目录 realpath 不逃逸、目标不是软链
3. 生成 32 字节随机 refresh token → 按 §5 公式算 hash → 插 users + auth_sessions
4. safeStorage.encryptString(JSON.stringify(account)) → 按 §2 信封原子写入 0600
5. 回读并解密，比对 refreshToken/userId 一致后才打印 FIXTURE 行
```

真实输出：

```text
FIXTURE {"appName":"brewphase-desktop","userId":"5af5696c-…","sessionId":"401a7778-…",
         "tokenFingerprint":"19d251bcf471","fileMode":"600","verified":true}
```

不做：不改 `requireAuth`、不签发 Access Token、不建后门 API、不打印明文、不写仓库。

**隔离断言**（防误写真实档案）：

```text
target 必须在 /tmp 或 /private/tmp 下（regex 校验，含 /private 真实路径）
父目录 realpath 必须仍在临时根内（防软链逃逸）
目标 userData 若已是软链 → 直接抛错
```

---

## 7. Desktop Refresh 证据（真实链路）

启动参数：`BREWPHASE_USER_DATA_DIR=/tmp/bp35b/userData`、`BREWPHASE_CLOUD_BASE_URL=http://127.0.0.1:3001`。

```text
Cloud 日志： {"msg":"http_request","method":"POST","path":"/auth/refresh","status":200,"durationMs":33}
Cloud 日志： {"msg":"http_request","path":"/auth/me", ...}（verify 后续）
DB 实测：   auth_sessions 由 1 行 → 2 行（rotation 新建一行 + 旧行 revoked/replaced_by）
Desktop：   account.status() → state="signed-in", storage="encrypted", notice=null
            verifying 后 verifiedAt 非空
```

Desktop 日志只有一条 Electron 弃用提示（`safeStorage.decryptString` deprecated），**没有** `could not be decrypted` / `unreadable`：

```text
(electron) 'safeStorage.decryptString' is deprecated ...
[remote] device confirmed; claiming credentials
```

→ 这同时证明「Fixture 写的密文被真实应用用同一 keychain 钥匙解开」。

---

## 8. Access Token Claims 验证

用**另一条独立 session**（不触碰 Desktop 那条）走真实 `POST /auth/refresh`，仅解码 header/payload，不打印 token：

```text
CLAIMS {"status":200,
  "header":{"alg":"HS256","typ":"JWT","kidLen":8,"kidPrefix":"2d288a…"},
  "payload":{"iss":"http://127.0.0.1:3001","aud":"brewphase-desktop",
             "subMatchesUser":true,"ttl":900,"hasSid":true,"hasJti":true},
  "expires_in":900,"token_type":"Bearer",
  "refreshRotated":true,"oldTokenNowRejected":401}
```

对照源码 `sessions/jwt.ts:46-63`：`alg=HS256`、`kid` 来自 keyring、`typ=JWT`、`aud=TOKEN_AUDIENCE`、`sub=userId`、`sid`、`jti`。`ttl=900` 与 `env.ts:54` 默认一致。

---

## 9–11. Device 注册 / 确认 / 凭据

三端点全部 `requireAuth`（`mcp-devices/routes.ts:137/155/175`），真实执行：

| 步骤 | 调用 | 结果 |
|---|---|---|
| register | `remote.register()` → `POST /mcp-devices/register` | `device_id=0e9897fe-…`、`confirm_code` 6 位（未回显） |
| confirm | `remote.confirmRegistration()` → `POST /mcp-devices/:id/confirm` + 领取 | `{ ok: true, reason: null }` |
| credentials | 同上流程内 `POST /mcp-devices/:id/credentials` | `claim_secret` 一次性换取 `device_token`，落 `remote/device.json` |

Cloud 侧实测：

```text
 id       | status | token_issued | user
 0e9897fe | active | t            | 5af5696c（= 测试用户）
```

`remote/device.json` 权限 `-rw-------`（safeStorage 加密信封，`device-identity.ts:31` 的 v2 格式）。

**交叉核对**：Desktop 的 `boundUserId` = `5af5696c…` = Cloud `mcp_devices.user_id`，无任何生产关联。

---

## 12. WSS 签名验证与 Grant 绑定

```text
Cloud: {"msg":"link_upgrade_accepted","method":"GET"}
Cloud: {"msg":"link_established","connectionId":"conn_6d078a5dcfaeb2a13e",
        "device":"0e9897fe","grants":1,"version":1,"serviceable":true}
```

Desktop 侧 `remote.status()`：

```text
linkState="online"  deviceId="0e9897fe…"  boundUserId="5af5696c…"
grants=[{ grantCtx="gc_…", clientId="p2b2b33a5-smoke-client",
          scopes=[records:read,tags:read,coffee:read,canvas:read], epoch=1 }]
grantEpoch=0
```

双侧一致：Cloud 记 1 条 grant，Desktop 也恰好 1 条，scope 与 DB 内 grant 相同。

> 说明：Ed25519 验签是握手的一部分（`hello` 带签名，Cloud 用 `public_key` 校验）。本报告的证据是「验签通过后 `link_established` 才产生 + 公钥与 DB 行一致」，未单独导出签名原文（那会泄露可重放材料）。

---

## 13. Device Online

同 §12 的 `link_established`；另在断线场景中 Cloud 明确记录 `link_dispatch_no_device`（§17），证明「在线」不是恒定真值，而是连接的实时状态。

---

## 14. 8 个只读工具执行矩阵（第二轮，修正断言后的权威结果）

工具名取自运行时 `tools/list`（非硬编码记忆；与 `READ_TOOLS` 常量逐项比对一致）。

| Tool | HTTP | isError | DEVICE_OFFLINE | Cloud jti | 耗时 |
|---|---|---|---|---|---|
| search_records | 200 | false | false | 9v2bA4 | 9 ms |
| get_record | 200 | false | false | 9v2bA4 | 4 ms |
| list_record_tags | 200 | false | false | 9v2bA4 | 3 ms |
| list_beans | 200 | false | false | 9v2bA4 | 4 ms |
| list_brews | 200 | false | false | 9v2bA4 | 3 ms |
| list_tastings | 200 | false | false | 9v2bA4 | 3 ms |
| list_canvases | 200 | false | false | 9v2bA4 | 3 ms |
| get_canvas | 200 | false | false | 9v2bA4 | 4 ms |

配套的 Cloud 请求级证据（同一次运行，`link_request_completed`）：`req_*` 逐条 `ok=true`，`mcp_tool_call` 逐条 `status=ok`。

**没有一条是 DEVICE_OFFLINE**——与 3.3A.1 的 `NOT VERIFIED` 形成直接对照。

---

## 15. SQLite 字段交叉验证

| 对象 | MCP 返回 | SQLite 实测 | 判定 |
|---|---|---|---|
| search_records 标题集 | `["P2B2B33A5-TEST-记录一","…记录二"]` | 同名 2 行 | PASS |
| get_record 单条 | `id/title/note` 与行一致 | `2dcc6f03…` | PASS |
| list_record_tags | 2 个标签名 | `P2B2B33A5-TAG-A/B` | PASS |
| list_canvases | 含 `8086bd00…` | 1 行 | PASS |
| get_canvas 画布名 | `P2B2B33A5-TEST-CANVAS` | 同名 | PASS |
| get_canvas 节点 | 1 个节点，`record_id` 命中 | `canvas_nodes` 1 行 | PASS |
| list_beans / brews / tastings | 空数组 | 表内 0 行 | PASS（空集是真实结果） |

本地库实测：`user_version=23`、**49 张表**、`records=2`、`record_tags=2`、`canvases=1`、`canvas_nodes=1`、`mcp_write_operations=0`。
文件：`brewphase.db` SHA-256 `97e8d54f…`（第二轮）、`account/credentials.json` `-rw------- 373 bytes`。

---

## 16. 负向认证（8 项 + 1 项跨环境）

| # | 场景 | 结果 |
|---|---|---|
| 1 | 不存在的 refresh token | **401** |
| 2 | 错误的 refresh token（未入库同值） | **401** |
| 3 | session 已过期（`expires_at` 在过去） | **401** |
| 4 | session 已撤销（`revoked_at` 非空） | **401** |
| 5 | 用户 `status=deleted` | **401** |
| 6 | Access Token 签名被篡改 | **401** |
| 7 | audience=`brewphase-desktop` 的 token 打 `/mcp` | **401** |
| 8 | issuer 错误（`http://127.0.0.1:9999`） | **401** |
| 9 | staging token 打**生产** `/mcp` | **401** |

第 5 项走的是 `rotateRefreshToken` 里的 `user.status !== "active"` 分支（`session-service.ts:150-152`），不是靠删行制造假象。

---

## 17. 断线 / 重启场景（真实进程）

| 场景 | 操作 | 结果 |
|---|---|---|
| A. Desktop 正常断开 | kill Electron（9461） | Cloud `link_dispatch_no_device`；MCP 调用返回 `{"code":"DEVICE_OFFLINE"}`；**不是**假成功 |
| B. Desktop 重连 | 重跑 Fixture（新 refresh token）→ 重启 Desktop | `signed-in` + `encrypted`；设备**无需重新配对**（`device.json` 复用）；`linkState=online`、grants=1 |
| C. Cloud 重启 | kill 3001 → 重启 | 新 `instanceId=gw_7de38f20`；Desktop `reconnectAttempt=5` 后自动 `link_established`，`linkState=online`、grants=1 |
| D. 重启后读路径 | 重连后 `get_record` | 200、`isError=false`、返回 SQLite 真实内容 |

场景 B 同时验证了「Fixture 可重复执行」与「凭证轮换后仍能启动」。

---

## 18. 三个写工具拒绝

| 调用 | 结果 |
|---|---|
| `tools/list` | 只返回 8 个只读工具，三个写工具**不在列表** |
| 直接 `POST tools/call create_record` | **403** |
| 直接 `POST tools/call update_record` | **403** |
| 直接 `POST tools/call create_tag` | **403** |
| Desktop SQLite `mcp_write_operations` | **0 行**（两轮均 0） |
| `records` 行数 | 调用前后均为 2，无 Remote 写入 |

Gate 未做任何临时开启；`write-gate` 的判定条件仍是「精确 staging + 显式 enable + 独立 staging URL + 未开 kill switch」四项全满足才开，本轮四项未同时设置。

---

## 19. 清理结果

| 项 | 结果 |
|---|---|
| Desktop 进程（9463） | 已停止，端口 closed |
| Cloud 进程（3001） | 已停止，端口 closed |
| PostgreSQL 容器 | `brewphase-staging-db` 已删除，54330 closed |
| 测试 user / auth_sessions / device / grant / session | 随容器销毁（整库删除） |
| 临时 userData / SQLite / device.json / credentials.json | `/tmp/bp35b` 已删 |
| 一次性 Fixture 与脚本 | `/tmp/bp35b-fixture`、`/tmp/bp35b` 已删（不留可复用签发工具） |
| 一次性 staging.env（600） | 已删除 |
| 残留容器 | `docker ps --filter name=brewphase-staging` → 0 |
| 生产只读探测 | `GET https://api.phase.commitbrew.com/health` → **200** |
| 仓库工作区 | HEAD `396a8817`、78 项、`diff --check` 干净 |

未保留任何可复用 refresh token / device token / 私钥。

---

## 20. Production 隔离证据

| 维度 | 证据 |
|---|---|
| 密钥 | Staging 用一次性随机 `JWT_SIGNING_KEY`（48 字节 urlsafe），与生产无任何来源关系；跨环境 token 在**签名验证**阶段即失败（§16 #9 实测 401） |
| 数据库 | `current_database()=brewphase_staging`、`current_user=bp_staging`、容器内网 `54330`；生产库未被连接 |
| OAuth | 本轮**未使用任何 OAuth Client**；`GOOGLE_*` 值为 `unused-staging-fixture`（占位，从未用于登录）。主仓库 `cloud/.env` 未被读取 |
| Device | 设备行只存在于 Staging 库；生产 `/mcp` 对 staging token 返回 401 |
| 配置 | 未修改 Cloud 部署文件、未改 `allowed_tools`、未改 scope、未部署 |
| 数据 | 测试记录仅写在 `/tmp/bp35b/userData/brewphase.db`（已删） |

---

## 21. FAIL / BLOCKED / NOT RUN

**FAIL：无。**

**NOT RUN（本阶段范围外或环境不具备）：**

1. **公网 Staging（DNS/HTTPS/OAuth App）** —— 仍 BLOCKED（无 DNS/主机/OAuth 控制台权限，3.3A 已记录）。本阶段全部验证在本机隔离栈完成，未宣称公网可用。
2. **真实 `write_policy` 断线重连后的提案失效观测** —— 本轮没有创建任何写提案（写 Gate 关闭），因此「失效」无可观察对象；协议层证据见 P2-B2B-3.2。
3. **Ed25519 签名原文导出** —— 有意不导出（可重放材料）；改为「验签通过才有 `link_established` + 公钥与 DB 一致」的间接证据。
4. **多设备 / 多用户并发** —— 未覆盖，留给 P2-B3。

**PARTIAL（已做但有边界）：**

- **`get_canvas` 的节点标题**：节点数与 `record_id` 已交叉验证，但 DTO 里标题字段名与我脚本尝试的两个键都不匹配（打印为空）；未逐字段比对标题文本。
- **咖啡类工具**：`list_beans/list_brews/list_tastings` 走的是真实 SQLite 读（HTTP 200、`isError=false`、无 `DEVICE_OFFLINE`），但库里 0 行，因此只证明「读路径通 + 空集正确」，未证明「有数据时的字段映射」。

**本轮我自己的两处测试脚本缺陷（已修正，如实记录）：**

1. 第一轮的 `get_canvas` 断言只比较了画布名，却把标签写成「名称与节点数一致」；且节点数取错了层级（读 `data.canvas.nodes`，真实结构是顶层 `data.nodes`，见 `canvas-service.ts:113-132`）。第二轮已改为按顶层 `nodes` 与 `canvas_nodes.record_id` 比对。
2. 第一轮 `smoke.cjs` 的「零提案」检查误查了 **PostgreSQL**（Desktop 的 `mcp_write_operations` 在本地 SQLite），断言被 `.catch` 吞成 0，等于没验证。第二轮改为直接读 Desktop SQLite，实测 `proposals=0`。

另有一次现场污染：用于取证 Access Token claims 的临时脚本，其清理语句 `delete ... where created_at > now() - interval '5 minutes'` 误删了 Desktop 刚轮换出的 session 行（不影响已签发 token 与在线连接，但会让后续 refresh 失败）。已通过「重跑 Fixture + 重启 Desktop」恢复并复验，未把它当作通过证据。

---

## 22. 结论与下一阶段建议

**结论**：P2-B2B-3.3A.4 推荐的 A-lite 路径已被真实执行验证——**零产品代码改动**即可让真实 Desktop 完成登录、配对、WSS 认证与只读数据读取。核心机制是「给 Desktop 一个合法的 refresh token，让它自己走真实刷新」，而不是在认证链上加分支。

**下一阶段（P2-B2B-3.3A.6 / P2-B3）建议顺序**：

1. 在同一套本机栈上**打开写 Gate**（四个条件同时置位），验证 `tools/list` 动态出现三个写工具、`tools/call` 能创建 pending proposal（这是唯一尚未在真实 Desktop 上跑过的路径）。
2. 用真实 Desktop 完成**两步确认**并核对 `mcp_write_operations` 状态跃迁（`pending_approval → approved → executing → succeeded`）与业务行数。
3. 再验 `write_policy` 关闭时对**已存在 pending 提案**的失效（本轮因 Gate 关闭无对象可观察）。
4. 最后才考虑公网 Staging（需补齐 DNS/主机/OAuth App），以及三客户端（Claude/Grok/ChatGPT）验收。

**风险提示（未消除）**：A-lite 依赖 safeStorage 与 keychain 条目的跨进程一致性；若未来 Electron 升级改变 OSCrypt 条目命名或应用名，Fixture 会失效（表现为 `decrypt-failed` → 按未登录处理，不会误放行）。这只是测试便利性问题，不影响生产安全边界。
