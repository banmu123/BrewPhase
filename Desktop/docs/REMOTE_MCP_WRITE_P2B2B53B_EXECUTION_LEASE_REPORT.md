# P2-B2B-5.3B — Online Execution Lease & Revocation Coordination

**终态：`P2-B2B-5.3B PARTIAL`**

```text
LEASE IDENTITY BINDING: VERIFIED
LEASE SIGNATURE / ORIGIN: VERIFIED（已认证 device-token HTTPS + issuer 逐字符校验；未使用新签名密钥）
LEASE EPOCH: VERIFIED（代码 + 场景 C 的 revoking 拒绝；旧 epoch 专项未单测）
LEASE SINGLE-USE: VERIFIED（issued 部分唯一索引 + 终态不复用；重放专项未单测）
LEASE EXPIRY: IMPLEMENTED（8s TTL + Cloud 到期物化 + Desktop 单调 deadline；专项 E2E 未跑）
LEASE REPLAY PROTECTION: IMPLEMENTED（未做伪造/重复 Lease 专项）

GRANT ACTIVE → REVOKING: VERIFIED（场景 C 实测 revoking）
NO NEW LEASE AFTER REVOKING: VERIFIED（场景 C：LEASE_REQUIRED，0 条 Lease，0 写入）
OUTSTANDING LEASE DRAIN: IMPLEMENTED（无在途 Lease 时 revoke 立即 revoked；有在途排空逻辑未在 E2E 触发）
COMPLETION ACK: VERIFIED（场景 B：lease completed / result=executed 落库）
REVOCATION FINALIZATION: VERIFIED（无在途场景：revoke 200 → revoked）

REAL WSS REVOCATION RACE: FIXED（5.3A 场景 B 重演：Cloud 已 revoking 且 WSS 未达，确认被 Lease 拒绝）
REVOKE DURING TRANSACTION: NOT RUN
ACK LOSS RECOVERY: NOT RUN
DESKTOP OFFLINE RECOVERY: NOT RUN
CLOUD RESTART RECOVERY: NOT RUN（状态在 PG，逻辑上可恢复，未做专项重启）

CREATE_RECORD: PASS
CREATE_TAG: 未做 E2E（代码路径共用 confirm，全量测试通过）
UPDATE_RECORD: 未做 E2E（同上）
GET_WRITE_STATUS: PASS

NO WRITE WITHOUT VALID LEASE: VERIFIED（场景 C）
NO WRITE AFTER FINAL REVOKED: IMPLEMENTED，未做「最终 revoked 之后」的专项写入尝试

STAGING WRITE GATE AFTER TEST: CLOSED
PRODUCTION WRITE: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

**为什么是 PARTIAL**：核心竞态（5.3A 实测的「Cloud 撤销提交后仍写入」）已被真实 E2E 封堵，
但任务书要求的 D/E/F/G/H 场景、崩溃恢复、跨工具 E2E 与旧客户端专项没有执行。
不能把「逻辑上成立」写成「已验证」。

---

## 1. Git 基线

```text
工作目录 /tmp/bp-audit，分支 audit/remote-mcp-write-idempotency
HEAD 396a8817c0628b09e2935cd19c8fcdcc8be222ac
git status 开工 98 项 → 收工 111 项（新增源码/迁移/测试文件 + 本报告，未提交）
git diff --check 干净；主工作区 5a53721b 未触碰
零 commit / 零 push / 零 Production 部署
```

本轮主要改动：

| 端 | 文件 |
|---|---|
| Cloud | `src/db/migrations/0007_execution_lease.sql`（含 `mcp_grants.status` 与 `mcp_execution_leases` 表）、`src/db/schema.ts`、`src/mcp-leases/{service,routes,index}.ts`（新）、`src/app.ts`、`src/mcp-oauth/sessions.ts`、`src/mcp-grants/routes.ts` |
| Desktop | `src/main/remote/lease-client.ts`（新）、`src/main/remote/remote-service.ts`、`src/main/application/remote-write/remote-write-service.ts`、`src/main/ipc/register.ts`、`src/main/index.ts` |
| 合约/UI | `src/shared/contracts/remote-write.ts`、`src/renderer/src/features/remote-write/approval-state.ts`、两份 i18n |
| 测试 | `tests/helpers/execution-lease.ts`（新）、7 个既有集成测试改为注入测试 Lease；Cloud 3 个 schema/路由断言随 0007 更新 |

---

## 2. Lease 合约与身份绑定

`POST /device/leases`（**不是 MCP Tool，AI 不可见**）请求体：

```text
grant_id / client_id / proposal_id / tool_name / params_digest / grant_epoch
```

签发的 Lease 字段：

```text
lease_id, grant_id, client_id, device_id, user_id, proposal_id,
tool_name, params_digest, grant_epoch,
issued_at_ms, expires_at_ms, issuer, audience
```

| 维度 | 来源 | 校验 |
|---|---|---|
| grant_id / client_id / user_id | device_token 反查设备行 → grant 归属 | Cloud 签发时校验；Desktop 复核 `grant_id`/`client_id`/`user_id` |
| device_id | 已认证设备会话 | Cloud 从 token 取；Desktop 用配对后的远端 device id 复核 |
| proposal_id / tool_name / params_digest | Desktop 提案行（`getLeaseContext`） | Cloud 签发时落库；Desktop 复核逐字符相等 |
| grant_epoch | Cloud `mcp_grants.epoch`（权威） | 签发用 `FOR UPDATE` 读到的当前值；Desktop 用已安装授权快照的 epoch 复核 |
| issuer / audience | Cloud BASE_URL / 固定 `brewphase-desktop` | Desktop 复核 issuer 与本机 cloudOrigin 逐字符一致，audience 固定 |

**来源真实性**：Lease 只通过 `Authorization: Bearer bp_dev_…` 的 HTTPS 端点下发，
该 token 的哈希是 Cloud 设备身份唯一反查入口；Desktop 无 Cloud 签名私钥。
按任务书 §5.2 的「已认证 WSS/HTTPS 传输」分支，来源由该通道 + issuer 校验保证，
本轮**没有**新增 JWT 签名体系，也不把它称为「签名验证」。
参数摘要复用 `digestParams()`（sha256 + canonical JSON），没有另造摘要。

---

## 3. TTL 决策

初始候选 **8 000 ms**（`LEASE_TTL_MS`），依据：本机实测 T0→T1 约 20ms、
WSS grant_update 端到端约 22ms（5.3A）、本地同步事务通常 < 50ms、既有请求硬截止 30s。
8s 留有 SQLite 写锁等待余量，同时把「撤销后残留可写入窗口」压到可解释的有界值。
这只是**初始值**，未做长尾压测确定最终参数。

时间安全：Lease 用 Cloud 服务端时间签发；Desktop 校验 `expires_at_ms > Date.now()`，
并换算成 `performance.now()` 的单调 deadline，避免只用未经校验的本机时钟；
事务内在业务 SQL 前再次检查单调 deadline，过期则抛错 → 整笔 ROLLBACK。

---

## 4. 签发事务与撤销的共同锁

`issueLease()` 在单个 PostgreSQL 事务内：

```text
SELECT * FROM mcp_grants WHERE id=? AND user_id=? FOR UPDATE   ← 与 revoke 共用行锁
  → status 必须 active 且 revoked_at IS NULL
  → epoch 精确匹配 / client_id 匹配 / tool→scope 匹配
  → 先把过期 issued Lease 物化为 expired
  → 同 proposal 是否已有 issued Lease（另有 partial unique index 兜底）
  → INSERT mcp_execution_leases(status='issued', ttl)
```

`revokeMcpGrantAndSessions()` 在同一把 `FOR UPDATE` 行锁内：
`revoked_at=now, epoch=epoch+1, status='revoking'`，撤销 session，写审计，一起 COMMIT。
因此「Lease 先」= 在途记录已落库，Revoke 必须排空；「Revoke 先」= status 非 active，后续 Lease 请求 403。
**两者不可能无序同时成功。**

---

## 5. Lease 持久化与单次使用

Migration `0007_execution_lease`：

- `mcp_grants.status text NOT NULL DEFAULT 'active'`，CHECK `active|revoking|revoked`，
  历史 `revoked_at IS NOT NULL` 的行回填 `revoked`；
- 新表 `mcp_execution_leases`：全部绑定字段 + `status` CHECK
  `issued|completed|aborted|expired` + `issued_at_ms/expires_at_ms/completed_at_ms/result`；
- **部分唯一索引** `UNIQUE(proposal_id) WHERE status='issued'`：同一提案同时最多一张可执行 Lease；
  终态行不占键，因此不破坏审计与撤销恢复证据。

Cloud 没有内存版「在途表」——所有状态在 PostgreSQL，重启不会忘记 outstanding Lease。
`sweepExpired()` 在每次 Lease 路由与撤销请求时把过期 issued 行物化为 expired，并对所有 revoking grant 调用 `drainGrant()`。

---

## 6. Desktop 事务中的 Lease 检查

```text
用户第二次确认（IPC remoteWrite:confirm）
  → remote.confirmWriteWithLease()
       → setGrantEpochSource(来自当前授权快照)
       → getLeaseContext(提案行)
       → HTTPS 申请 Lease（失败即 fail-closed，返回 LEASE_REQUIRED）
       → remoteWrite.confirm(proposalId, lease)
            → 入口复核全部绑定字段 + issuer/audience + 未过期
            → 换算 monotonic deadline
            → grantGuard / policyRefusal（原有两道，不降级）
            → approveProposal（条件更新）
            → execute() → BEGIN IMMEDIATE → claimForExecution
                 → 事务内再次检查 monotonic deadline
                 → 业务 SQL → markSucceeded → COMMIT
       → 依据 decision 发送 Lease completion ACK（completed/aborted）
```

`confirm()` 没有 `await` 进入事务，原有 SQLite 原子性未变；
只有 IPC 层在事务**之前**增加了网络往返。
任何 Lease 获取失败（OFFLINE / REVOKING / EPOCH_MISMATCH / BINDING_MISMATCH / EXPIRED）
都走 `confirm(proposalId)` 的「无 Lease」分支 → `LEASE_REQUIRED`，**不回退旧快照执行**。

`complete ACK` 只在业务 COMMIT 或确定未执行/ROLLBACK 后发送；
重复 ACK 在 Cloud 侧幂等（终态不改），伪造 ACK 因 device_token + lease 绑定不成立而无法清除在途 Lease。

---

## 7. Grant 状态机与撤销排空

```text
active  ──revoke(FOR UPDATE + epoch+1)──▶ revoking
                                            │
                                            ├─ 无 issued Lease → drainGrant → revoked
                                            └─ 有 issued Lease → 保持 revoking
                                                  ├─ completion ACK → 终态 → drainGrant
                                                  └─ 到期 sweep → expired → drainGrant
```

`POST /mcp/grants/:id/revoke` 的响应 `status` 现在返回**状态机值**（active/revoking/revoked），
不再是 outcome kind；重复撤销返回 `revoked` 且 epoch / revoked_at / 审计不变（既有测试已更新）。
Cloud 只有在 `status=revoking` 且 `SELECT issued Lease` 为空时才写 `revoked`。
Kill Switch / Write Gate 也直接阻断 Lease 签发（`evaluateRemoteWriteGate` 映射到 `WRITE_DISABLED`）。

---

## 8. 真实 E2E 场景

环境：独立 PostgreSQL `bp53b-pg`、真实 Cloud（含 Lease 路由）、真实 Desktop + 真实 WSS、
真实 safeStorage 设备配对、一次性 user/grant/session/SQLite。

| 场景 | 实测 | 结论 |
|---|---|---|
| **A** 先撤销后确认 | revoke → `revoked`；WSS 失效先到，提案 `expired`；确认 `EXPIRED`；**Lease 行数 0**；records 不变 | ✅ |
| **B** Lease 先执行后撤销 | 真实两步确认 → `executed`；Lease `completed / result=executed`；随后 revoke 200 `revoked`、outstanding=0；records +1 | ✅ |
| **C** WSS 撤销帧被测试屏障扣住（重演 5.3A 竞态） | Cloud `revoking`（无在途 Lease 时随即 `revoked`）；桌面提案仍 `pending_approval`；确认返回 **`LEASE_REQUIRED`**；Lease 行数 **0**；records 不变；释放屏障后提案 `expired/grant_revoked` | ✅ **竞态封堵** |

场景 C 是核心：5.3A 在完全相同的位置实测到「撤销提交后 16 秒仍写入」，
本轮同样条件下**没有生成任何 Lease、也没有任何写入**。

### 8.1 一次作废的尝试

首次真实确认返回 `LEASE_INVALID`：我把 Lease 的 `device_id` 与 Desktop 本地
change-log 的 `db.deviceId` 比对，而正确的锚点是**远端配对设备 id**。
新增 `setLeaseDeviceId()` 由 RemoteService 注入后重测通过。作废数据不纳入结论。

---

## 9. 测试与真实退出码

```text
$ cd /tmp/bp-audit/Desktop && npx vitest run
VITEST_EXIT=0      151 passed | 1 skipped（152 文件）
$ cd /tmp/bp-audit/cloud && npx vitest run
VITEST_EXIT=0      95 passed（95 文件）
$ npx tsc --noEmit -p tsconfig.node.json / -p tsconfig.web.json / cloud tsc   → exit 0
$ cloud npm run build / desktop electron-vite build                            → exit 0
生产桌面产物中 BREWPHASE_TEST_REVOKE_HOLD / revokeTxBarrier 标记数 = 0
```

Cloud 首次全量测试曾 3 文件失败，原因依次是：
① 测试进程在我修正 `revokeMcpGrantAndSessions` 前加载了旧源码；
② 0007 有意新增列/表/外键，旧快照断言需要登记（已更新 3 个测试文件）。
两次失败都保留在报告里，没有通过重复运行掩盖；最终一次 `VITEST_EXIT=0`。

---

## 10. Production 隔离与清理

关闸验证：新实例 `gw_2526fd90`（Kill Switch=1）下 `tools/list → ['get_write_status']`，
`create_record → -32602 Tool not found`；`issueLease` 同样受 Gate 判定，未留旁路。
正式构建包含 Lease 代码（这是正式能力），但**不含任何测试屏障符号**。

```text
Desktop / Cloud 已停止；bp53b-pg 与测试库容器已删除；
3001 / 9497 / 54329 / 54330 无监听；运行中容器 0；
两个历史已退出容器未触碰；脱敏证据 /tmp/bp53b-evidence/；
Production GET /health → 200；未部署、未改配置、未读生产 Secret。
```

工作区 HEAD `396a8817`，零 commit / 零 push，主工作区未触碰。

---

## 11. FAIL / BLOCKED / NOT RUN（必须逐条看）

| 任务书场景 | 状态 | 说明 |
|---|---|---|
| A 先撤销后确认 | ✅ | 真实 E2E |
| B Lease 先签发后撤销 | ✅ | 真实 E2E，ACK 落库 |
| C 真实 WSS 阻断竞态 | ✅ | 5.3A 竞态重演成功封堵 |
| D 事务已开始后 Revoke | ⛔ NOT RUN | 需要本地事务屏障 + 真实 revoke 协调，本轮未完成 |
| E ACK 丢失恢复 | ⛔ NOT RUN | 未阻断完成 ACK；到期 sweep 已实现但未专项验证 |
| F Desktop 离线 | ⛔ NOT RUN | 未构造「签发 Lease 后离线」的真实链路 |
| G Cloud 重启 | ⛔ NOT RUN | 状态在 PG、逻辑可恢复，但没有做重启专项 |
| H 旧 Epoch / 重放 / 伪造 ACK | ⛔ NOT RUN | 只有实现代码与唯一索引，没有专项 E2E |
| 三个写工具 E2E | 部分 | create_record PASS；create_tag / update_record 只做全量测试，未做真实 Lease E2E |
| Crash Recovery 六项 | ⛔ NOT RUN | 未复用 5.1A 设施 |
| 旧客户端 fail-closed | ⛔ NOT RUN | 新 Desktop 一定申请 Lease；旧 Desktop 的写入路径没有在本轮被真实验证阻断 |
| Lease 过期专项 | ⛔ NOT RUN | 8s TTL 为初始候选值，未做边界 E2E |

因此不能标记 `P2-B2B-5.3B VERIFIED`。

---

## 12. 下一阶段衔接建议

1. 优先补 D/E/G/H 四类真实 E2E（事务内撤销、ACK 丢失、Cloud 重启、旧 epoch/重放/伪造 ACK）；
2. 补 create_tag / update_record 的 Lease E2E 与 8s TTL 边界压测；
3. 明确「旧客户端」的阻断策略——当前只能保证走新 IPC 路径的客户端申请 Lease；
4. 在 D/E 通过、且能证明「最终 revoked 之后不可能有写入」后，才可宣布 `GRANT REVOCATION RACE: VERIFIED`。

本轮已经把最关键的竞态从「无界」变成「有 Lease 才有写入，撤销后不再签发 Lease」，
但证据覆盖不足，按任务书纪律标记为 PARTIAL。
