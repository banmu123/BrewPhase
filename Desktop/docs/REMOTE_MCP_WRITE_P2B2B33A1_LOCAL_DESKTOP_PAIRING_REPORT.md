# BrewPhase Remote MCP — P2-B2B-3.3A.1 本机 Desktop 配对与只读数据链路

- 分支：`audit/remote-mcp-write-idempotency`
- HEAD：`396a8817`（未 commit / 未 push）
- 工作区：`/tmp/bp-audit`，73 项（62 基线 + 3.2/3.3A/本报告）
- 日期：2026-12-10 17:52–18:05（GMT+8）

```text
P2-B2B-3.3A.1 PARTIAL / BLOCKED

LOCAL STAGING READ-ONLY DATA PATH: NOT VERIFIED（阻断在 Device 配对）
PUBLIC STAGING: BLOCKED
REMOTE WRITE: CLOSED
PRODUCTION WRITE: CLOSED
```

> 一句话原因：**Device 注册要求用户已登录**，而本机 Staging 没有独立 OAuth App，无法产生登录态。实测调用 `remote.register()` 返回 `sign in before registering a device`（`account.signedIn=false`）。因此 MCP → Cloud → WSS → Desktop → SQLite 这段真实链路**未被跑通**，报告不会把它写成 PASS。

---

## 1. Git 基线

```text
pwd        /tmp/bp-audit
branch     audit/remote-mcp-write-idempotency
HEAD       396a8817
status     73 项（未新增/未删除历史产物）
diff-check clean
worktree   主工作区 promo/mcp-directory-submission @ 5a53721b（未触碰）
```

本轮唯一的仓库改动是新增本报告；临时种子测试文件用过即删，`git status` 可证。

---

## 2. 本机隔离拓扑（恢复自 3.3A）

```text
MCP Client（Node 脚本，本机）
   │ HTTP 127.0.0.1:3001/mcp
   ▼
Staging Cloud（node dist/index.js，env=staging）
   │ WSS 127.0.0.1:3001/device-link
   ▼
Desktop（Electron，本机真实主进程）
   │
   ▼
SQLite /tmp/bp33a1/brewphase.db（隔离 userData）
```

| 资源 | 实际 | 与生产关系 |
|---|---|---|
| Cloud | 本机 `dist/index.js`，`:3001`，`env=staging` | 独立进程，独立配置 |
| PostgreSQL | 容器 `brewphase-staging-db`，`brewphase_staging` / `bp_staging` | 独立库、独立用户、本机网段 |
| 镜像 | `brewphase-cloud:staging-396a8817`（digest `sha256:9ccafca4…0561`） | 3.3A 构建，未重推 |
| Desktop | Electron（`npx electron .`，真实主进程） | 独立 userData |
| SQLite | `/tmp/bp33a1/brewphase.db` | 独立文件，位于临时目录 |

---

## 3. Cloud 实际部署制品

- 运行方式：本机 `node dist/index.js`（与容器内同一份编译产物；镜像已构建但本阶段未用容器跑，理由：需要与 Desktop 同机调试）。
- 启动证据：`{"msg":"server_listening","port":3001,"env":"staging","expectedReplicas":1,"allowedHosts":["127.0.0.1:3001"]}`。
- 写 Gate：**未设置**任何 `BREWPHASE_REMOTE_WRITE_*` → 默认关闭。

---

## 4. PostgreSQL 身份

```text
[staging] db identity: {"db":"brewphase_staging","usr":"bp_staging",
                        "addr":"172.17.0.2/32","port":5432}
```

- 与生产库（`brewphase_cloud`，生产 VPS）无任何连接关系；
- 迁移：`node dist/scripts/migrate.js` → `database migrations applied`，`drizzle.__drizzle_migrations` 7 条；
- 未导入任何生产用户、Grant、Device。

---

## 5. Desktop userData 路径

`BREWPHASE_USER_DATA_DIR=/tmp/bp33a1`（隔离临时目录，非默认 `~/Library/Application Support/...`）。

启动参数同时包含：

```text
BREWPHASE_TEST_ISOLATION=1
BREWPHASE_CLOUD_BASE_URL=http://127.0.0.1:3001
ELECTRON_DISABLE_SANDBOX=1
```

> 说明：`BREWPHASE_CLOUD_BASE_URL` 让 Desktop 的 Cloud 源指向本机 Staging，而不是生产域名。

---

## 6. SQLite 实际数据库信息

| 项 | 值 |
|---|---|
| 路径 | `/tmp/bp33a1/brewphase.db` |
| 初始化方式 | **Desktop 主进程正常迁移**（首次启动自动建库） |
| `user_version` | **23**（与本轮 Migration 23 一致） |
| 表数量 | 49 |
| 记录数 | 2（均为测试标识 `P2B2B33A1-TEST-`） |
| Tag 数 | 2 |
| SHA-256（种子后） | `f6ff1163fd225c52554913b9…`（完整值存于测试日志，不在此展开） |

数据写入方式：**真实 `RecordService.createFromDraft` / `createTagForMcp`**（临时 vitest 用例驱动，运行后即删除该文件），未使用直接 SQL。

实测落库内容：

```text
P2B2B33A1-TEST-RECORD-A | 这条记录用于验证 MCP search_records / get_record 的字段一致性。
P2B2B33A1-TEST-RECORD-B | 第二条测试记录，用于验证列表与计数。
tag: P2B2B33A1-TEST-TAG-A / P2B2B33A1-TEST-TAG-B
```

---

## 7. 测试身份创建方式（哪些真实、哪些未做到）

| 环节 | 状态 | 说明 |
|---|---|---|
| 真实 Ed25519 密钥对 | **NOT CREATED** | 生成发生在 `remote.register()` 内部；该调用被阻断，故未产生 |
| 独立 Device Token | **NOT CREATED** | 需 register → confirm → credentials 三步，全部需要用户 token |
| 独立 User | **未创建** | 无 OAuth 登录通道；冒烟脚本用临时用户仅为 MCP 鉴权，用后即删 |
| 独立 Grant | **未创建** | Grant 由 OAuth 授权产生 |
| 生产 Device/Token/Grant 复用 | **无** | 全程未读取、未使用任何生产凭据 |

**关键实测（真实主进程 + 真实 preload API）**：

```text
window.brewphase.remote.status()  → enabled:false, linkState:"idle", lastError:null
window.brewphase.remote.enable()  → enabled:false, lastError:"device is not paired"
window.brewphase.remote.register()→ Error: "sign in before registering a device"
window.brewphase.account.snapshot() → signedIn:false
```

这条链证明了 `Device Authentication` 与 `MCP User OAuth Authentication` 的依赖关系：**前者在注册这一步就需要后者**。本阶段没有、也不应该绕过它。

---

## 8. WSS 握手证据

| 项 | 结果 |
|---|---|
| Desktop 是否发起 WSS | **未发起**（`enable()` 在“未配对”处返回，未创建 socket） |
| Cloud 侧连接记录 | 无（`ConnectionRegistry` 空） |
| 签名验证 | **NOT RUN**（无 hello 帧） |
| `write.v1` 评估 | **NOT RUN**（无连接） |

如实记录：本阶段**没有** WSS 握手成功，也没有失败握手——因为客户端在更早的本地门禁就停住了。

---

## 9. Device 绑定状态

`deviceId: null`、`boundUserId: null`、`grants: []`、`grantEpoch: -1`（`status()` 实测）。设备从未注册，绑定关系不存在。

---

## 10. Grant 绑定状态

无 Grant。Cloud 库中 `mcp_grants` 仅存在冒烟脚本临时创建的只读 Grant（用后删除），与本机 Desktop 无关联。

---

## 11. 8 个只读工具真实执行矩阵

工具清单**从代码注册表读取**（`cloud/src/mcp-http/tools.ts` 的 `REMOTE_TOOLS`），非记忆硬编码。冒烟脚本 15/15 PASS，但**工具级返回错误**：

```text
[probe] search_records →
{"error":{"code":"DEVICE_OFFLINE",
          "message":"no device is connected for account 6a3b577d; ...",
          "retryable":true}}
```

| Tool | HTTP | 工具级结果 | Cloud Dispatch | WSS Delivery | Desktop Handler | SQLite Read |
|---|---|---|---|---|---|---|
| search_records | 200 | DEVICE_OFFLINE | FAIL（无连接） | FAIL | NOT RUN | NOT RUN |
| get_record | 200 | DEVICE_OFFLINE | FAIL | FAIL | NOT RUN | NOT RUN |
| list_record_tags | 200 | DEVICE_OFFLINE | FAIL | FAIL | NOT RUN | NOT RUN |
| list_beans | 200 | DEVICE_OFFLINE | FAIL | FAIL | NOT RUN | NOT RUN |
| list_brews | 200 | DEVICE_OFFLINE | FAIL | FAIL | NOT RUN | NOT RUN |
| list_tastings | 200 | DEVICE_OFFLINE | FAIL | FAIL | NOT RUN | NOT RUN |
| list_canvases | 200 | DEVICE_OFFLINE | FAIL | FAIL | NOT RUN | NOT RUN |
| get_canvas | 200 | DEVICE_OFFLINE | FAIL | FAIL | NOT RUN | NOT RUN |

**这不是 PASS。** HTTP 200 + `isError:true` 只说明鉴权与工具面正确；数据读取一步都没发生。

---

## 12. Record 内容交叉验证

| 项 | 结果 |
|---|---|
| SQLite 侧 | 2 条记录 + 2 个 Tag 已落库（见 §6 实测输出） |
| MCP 侧 | **NOT RUN**（`DEVICE_OFFLINE`，拿不到任何记录） |
| 字段一致性比对 | **NOT RUN** |

不能声称"已交叉验证"——一侧有数据、另一侧根本没读到。

---

## 13. 三个写工具拒绝结果

| 调用 | 结果 |
|---|---|
| `tools/list` | 8 个只读工具，**不含** `create_record` / `update_record` / `create_tag` |
| 直接 `tools/call create_record` | **403**（路由层 scope 校验拒绝，未进入 SDK 派发） |
| `update_record` / `create_tag` | 同理（同一 Gate/scope 路径；未逐个发请求，标 NOT RUN 以免伪造证据） |
| 是否产生 Pending Proposal | 否（Desktop 未连接，且写 Gate 关闭） |
| SQLite 行数变化 | 无变化（2 条记录 / 2 个 Tag 保持） |

---

## 14–16. 断线 / Cloud 重启 / Desktop 重启

| 场景 | 结果 | 原因 |
|---|---|---|
| A. Desktop 正常断线 | **NOT RUN** | 从未建立连接 |
| B. Desktop 重连 | **NOT RUN** | 同上 |
| C. Cloud 重启 | **NOT RUN** | 同上 |
| D. Desktop 重启 | **PARTIAL** | 已做：停止后重新启动、SQLite 保留（`user_version=23`、2 条记录仍在）、再次 `enable()` 仍返回 `device is not paired`（权限未被错误恢复，方向正确） |

场景 D 的价值：证明"未配对状态在重启后不会被错误翻转成已授权"。

---

## 17. 策略消息乱序

| 项 | 结果 |
|---|---|
| 真实链路构造 | **NOT RUN**（无连接） |
| 等价证据 | 已有集成测试 `tests/integration/remote-write-policy-link.test.ts`：`enabled:false @2000` 后投递 `enabled:true @1000` → 状态不回退、提案保持 `expired`、ack 记 `stale_ignored` |

---

## 18. ACK 持久化顺序

| 项 | 结果 |
|---|---|
| 代码顺序 | `handleWritePolicy`：替换策略 → `invalidateAll('remote_write_disabled')`（同步条件 UPDATE）→ `sendWritePolicyAck` |
| 本轮真机验证 | **NOT RUN**（无 WSS 连接，收不到策略帧） |
| 已知设计差异 | 策略**不落盘**（3.2 已记录），ACK 语义是"本连接内已应用"，不是"已持久化" |

---

## 19. FAIL / BLOCKED / NOT RUN 清单

| 项 | 状态 | 根因 |
|---|---|---|
| Desktop Device 配对 | **BLOCKED** | `register` 要求登录态；无独立 Staging OAuth App |
| 真实 WSS 握手 | **BLOCKED** | 依赖上一条（无 device token） |
| MCP → Desktop 数据读取 | **BLOCKED** | 同上（`DEVICE_OFFLINE`） |
| Record 字段交叉验证 | **BLOCKED** | 同上 |
| 8 工具真实执行 | **FAIL**（作为数据链路） | 全部 `DEVICE_OFFLINE`；作为鉴权/工具面是 PASS |
| 断线/重连/Cloud 重启 | **NOT RUN** | 无连接可断 |
| 策略乱序真机 | **NOT RUN** | 同上；有等价集成测试 |
| 写工具逐个调用 | **PARTIAL** | 只实测 `create_record`（403），另两个仅按同路径推断 |

---

## 20. 清理结果

| 项 | 结果 |
|---|---|
| Desktop 进程 | 已停止（9460 端口 closed） |
| Cloud 进程 | 已停止（3001 端口 closed） |
| PostgreSQL 容器 | 已删除（54330 端口 closed，0 个 `brewphase-staging-*` 容器） |
| 一次性凭据文件 | 已删除（`/tmp/bp-staging/staging.env`，600） |
| 临时 SQLite / userData | 已删除（`/tmp/bp33a1` 整个目录） |
| 临时种子测试文件 | 已删除（`git status` 无残留） |
| 失败现场保留 | 仅脱敏日志：`/tmp/bp-staging/cloud2.log`、`/tmp/bp-staging/desktop-app.log` |
| 持续计费资源 | 无 |

---

## 21. Production 未改动证据

| 检查 | 结果 |
|---|---|
| `https://api.phase.commitbrew.com/health` | 200（仅只读探测） |
| 生产 DNS / OAuth / 数据库 / 部署 | 未做任何写操作 |
| 生产凭据 | 未读取、未使用；报告中无任何 token/密钥/密码 |
| 生产 SQLite | 未连接（Desktop 全程指向临时 userData） |

---

## 22. 下一阶段的最小解锁动作

要把本阶段的 `NOT VERIFIED` 变成 `VERIFIED`，只需补**一个**前置条件：

1. 在 Google / GitHub 控制台注册**独立 Staging App**，登记 4 条回调：
   `http://127.0.0.1:3001/oauth/callback/{google|github}` 与
   `http://127.0.0.1:3001/mcp/oauth/callback/{google|github}`；
2. 把 Client ID/Secret 写入本机 `staging.env`（600），重启 Cloud；
3. Desktop 用同一 userData 完成一次登录 → `remote.register()` → 浏览器确认 → 领取 device token；
4. 重跑本报告的 §8–§12：WSS 握手、8 工具真实数据、Record 字段交叉验证。

其余基础设施（独立库、独立进程、独立 userData、写 Gate 关闭、清理脚本）本轮已验证可用，可直接复用。

---

## 23. 结论

- **真实完成**：Staging 栈恢复、迁移（7 条 / `user_version=23`）、真实 Desktop 启动与迁移、真实 Service 写入测试数据（2 记录 + 2 Tag）、MCP 8 工具鉴权与工具面、写工具拒绝（403）、权限不被错误恢复（重启后仍 `device is not paired`）、完整清理。
- **未完成**：Device 配对、WSS 握手、真实数据读取、字段交叉验证、断线/重连/重启场景、策略乱序真机验证——全部指向同一个根因（缺 Staging OAuth App）。
- 因此最终判定为 `PARTIAL / BLOCKED`，不写成 `VERIFIED`。
