# P2-B2B-5.3B.1 — Lease Safety Invariants & Missing E2E Closure

**结论：`P2-B2B-5.3B.1 LEASE SAFETY E2E — PARTIAL`**

核心安全命题（最终 `revoked` 之后不可能再有业务提交）在本轮取得代码级证明与三条真实 E2E 证据；
但 Kill Switch 对已签发 Lease 的语义、以及三处场景仍未跑，因此**不**把 5.3B 升级为 VERIFIED。

- 工作区：`/tmp/bp-audit`，分支 `audit/remote-mcp-write-idempotency`，HEAD `396a8817`
- 开工 `git status` **111** 项 → 收工 **113** 项（新增 `cloud/tests/mcp-leases/` 与本报告；源码改动落在既有未跟踪文件内）
- 零 commit / 零 push / 零产品部署；主工作区 `promo/mcp-directory-submission` 未触碰
- Production 仅 `GET /health` → **200**

---

## 1. 基线与工作区保护

| 项 | 开工 | 收工 |
|---|---|---|
| `git rev-parse HEAD` | `396a8817` | `396a8817` |
| 分支 | `audit/remote-mcp-write-idempotency` | 同 |
| `git status --porcelain` | 111 | 113（+2 = 新测试目录 + 本报告） |
| `git diff --check` | clean | clean |
| 主工作区 | 未触碰 | 未触碰 |

本轮改动的文件（全部在隔离工作区内、未提交）：

| 文件 | 性质 |
|---|---|
| `cloud/src/mcp-leases/service.ts` | 改：安全窗口（`DRAIN_GRACE_MS`）、`drainGrant(now)`、`isLeaseDead` |
| `cloud/src/app.ts` | 改：把 Lease 收敛接进既有 60s 周期清理（+7 行） |
| `cloud/tests/mcp-leases/lease-lifecycle.test.ts` | 新增：12 个真实路由用例 |
| `Desktop/src/main/application/mcp-tools/write-operation-runner.ts` | 改：新增 `beforeCommit` 钩子（COMMIT 前最后一道闸） |
| `Desktop/src/main/application/remote-write/remote-write-service.ts` | 改：时间预算常量、`LeaseExpiredError`、校验前移到 `approve` 之前、`getLeaseContext` 收窄、issuer/user 默认值 fail-closed |
| `Desktop/tests/helpers/execution-lease.ts` | 改：默认 issuer/user 与「未注入」状态对齐 |
| `Desktop/tests/integration/remote-write-service.test.ts` | 改：+6 个 Lease 时间边界用例 |

历史 5.3B 的 migration `0007` 与 `/device/leases` 路由**未改动**。

---

## 2. 真实执行调用链（代码级，非概念图）

### 2.1 签发

```
Desktop  confirmWriteWithLease(proposalId)            remote-service.ts:2615
  → writer.setGrantEpochSource(已安装授权快照)          （epoch 不信客户端）
  → writer.setLeaseDeviceId(deviceId)                  （Cloud 侧 mcp_devices.id）
  → writer.getLeaseContext()                           remote-write-service.ts:826
      └ 仅 pending_approval / approved 且未过期才返回上下文
  → createLeaseClient().acquire()                      POST /device/leases
      Cloud: findDeviceByToken(device_token)           （身份只来自 token）
      → evaluateRemoteWriteGate(...)                   关闸即 WRITE_DISABLED
      → BEGIN
        → SELECT ... FROM mcp_grants WHERE id=$1 AND user_id=$2 FOR UPDATE   ← 与撤销同一把行锁
        → status/epoch/client/scope 校验
        → UPDATE mcp_execution_leases SET status='expired'
           WHERE status='issued' AND expires_at_ms + DRAIN_GRACE_MS <= now
        → SELECT 同 proposal 在途（部分唯一索引兜底）
        → INSERT mcp_execution_leases(status='issued')
      → COMMIT
```

### 2.2 撤销

```
POST /mcp/grants/:id/revoke                            mcp-grants/routes.ts
  → revokeMcpGrantAndSessions()                        mcp-oauth/sessions.ts:1124
      BEGIN
        → SELECT ... FROM mcp_grants ... FOR UPDATE     ← 与签发同一把锁
        → UPDATE mcp_grants SET revoked_at=now, epoch=epoch+1, status='revoking'
        → UPDATE mcp_sessions SET revoked_at=now
        → INSERT auth_events
      COMMIT                                            ← T1：此刻起不再签发新 Lease
  → sweepExpired(ctx)                                   （物化已过安全窗口的 Lease）
  → BEGIN drainGrant(tx, grantId) → COMMIT              （无在途才置 revoked）
  → 响应 status=revoking | revoked
```

**关键顺序**：数据库提交在 WSS 通知之前，通知失败不回滚；因此「撤销完成」不能等于「撤销提交」，
这正是 `revoking` 中间态存在的理由。

### 2.3 执行（Desktop）

```
confirm(proposalId, lease)
  → status 分流（succeeded→replayed / pending_approval→TTL、payload、policy、grantGuard）
  → leaseRefusal(row, lease)        ← **先校验，后 approveProposal**
      grant_id / client_id / device_id / user_id / proposal_id / tool_name /
      params_digest / grant_epoch / audience / issuer 十项逐字符比对
      remaining = expires_at_ms - Date.now()，< 250ms 直接 LEASE_EXPIRED
      activeLeaseDeadlineMono = performance.now() + remaining
  → approveProposal()
  → runClaimedWriteOperation(BEGIN IMMEDIATE)
      读提案 → 四项一致性 → 条件 UPDATE 抢占 executing
      execute(scoped)：performance.now() >= deadline → 抛 LeaseExpiredError（业务 SQL 之前）
      [txBarrier 仅测试构建]
      业务 SQL（RecordService / TOOL_HANDLERS）
      markSucceeded(...)
      beforeCommit()：performance.now() + 100ms >= deadline → 抛 LeaseExpiredError  ← 本轮新增
      tx 回调返回 → COMMIT
  → 返回 decision
  → void client.complete(lease, completed|aborted, kind)   ← **COMMIT 之后**才发 ACK
```

---

## 3. Lease 签发与撤销的数据库事务边界

| 断言 | 证据 |
|---|---|
| 签发与撤销共用 `mcp_grants` 行锁 | `issueLease` 与 `revokeMcpGrantAndSessions` 都是 `SELECT ... FOR UPDATE`，且都在各自事务的第一条语句 |
| 行锁覆盖整个事务 | 两处 `FOR UPDATE` 都在 `db.transaction(async (tx) => ...)` 内，后续所有读写用同一个 `tx` |
| `revoking` 后立即停发 | `issueLease` 要求 `grant.status === 'active'`；E2E 中撤销后签发返回 `GRANT_NOT_ACTIVE` |
| 无旁路 | 全仓只有 `/device/leases` 一个签发入口；`/internal/grants/:id/begin-revoke` 只改状态不签发 |
| 重启可恢复 | 状态全在 PostgreSQL（`mcp_grants.status` + `mcp_execution_leases`），无内存表；E2E 场景 G 直接 kill -9 后恢复 |
| 唯一索引与过期物化的竞争 | 物化与「同 proposal 在途查询」在**同一事务**；且物化条件已改为 `expires_at + grace <= now`，安全窗口内不会为同一 proposal 再签第二条 |
| 过期但 `issued` 的行不会永久阻塞 | `drainGrant` 的在途判定带 `expires_at + grace > now`；过了安全窗口的 `issued` 行不再计数，`sweepExpired` 随后物化为 `expired` |

---

## 4. SQLite：写锁、业务 SQL、COMMIT 前校验与 ACK 顺序

| 检查项 | 结果 |
|---|---|
| Lease 只在第二次确认后获取 | 是。IPC `remote-write:confirm` → `confirmWriteWithLease`，无其他入口 |
| `BEGIN IMMEDIATE` 先于任何业务 SQL | 是（`runClaimedWriteOperation(..., { behavior: 'immediate' })`） |
| 业务 SQL 前复核 Lease | 是（`execute` 回调第一句） |
| **COMMIT 前复核 Lease** | **本轮新增**。`markSucceeded` 之后、事务返回之前，要求「距到期还有 100ms」 |
| 校验失败必须 ROLLBACK | 抛错 → better-sqlite3 回滚整笔；E2E 场景 D2 实测业务行未落盘 |
| COMMIT 后才发 ACK | 是。`writer.confirm()` 同步返回（含 COMMIT）之后才 `client.complete()` |
| 事务内是否有 await | 无。`runClaimedWriteOperation` 的回调全程同步 |
| COMMIT 耗时是否有界 | 实测 30 次写入，`confirm` 端到端 p99 29.3ms / max 31ms（含 Lease 获取 + 事务 + COMMIT） |

**关于「Lease 在拿写锁前检查完就排队」**：不存在排队。`approveProposal` 与后续事务在同一个同步调用栈里，
中间没有 await；拿到 Lease 后若写锁被占，会阻塞在 `BEGIN IMMEDIATE` 的 `busy_timeout` 上——
这段时间同样由 `performance.now()` 单调计时覆盖，超时在业务 SQL 之前抛错。

---

## 5. 时钟、TTL 与 drain 计算

```
Cloud：  expires_at_ms = issued_at_ms + LEASE_TTL_MS(8000)
Desktop：remaining      = expires_at_ms - Date.now()          // 网络耗时已自然扣除
         deadline_mono  = performance.now() + remaining       // 之后只用单调时钟
         进入事务前要求 remaining >= 250ms
         COMMIT 前要求 performance.now() + 100ms < deadline_mono
Cloud：  isLeaseDead(now) = expires_at_ms + DRAIN_GRACE_MS <= now
         DRAIN_GRACE_MS   = EXECUTION_BUDGET_MS(1000) + CLOCK_SKEW_TOLERANCE_MS(2000) = 3000
```

**可证明的安全命题**（本轮的核心）：

1. Desktop 只在 `now + 100ms < expires_at` 时提交；
2. 因此 `expires_at` 之后不可能再有本机提交（余量 100ms 即「校验→COMMIT」的实测上界）；
3. Cloud 只在 `now > expires_at + 3000ms` 之后才把该 Lease 判死并允许 `revoked`；
4. 3000ms = 1s 执行预算 + 2s 时钟偏差容忍 ≫ 实测 COMMIT 耗时（max 31ms 端到端）；
5. ⇒ **用户看到 `revoked` 的时刻，晚于任何可能的提交**。

若两端时钟偏差超过 2s，命题 2 的边界会被侵蚀；这是本设计唯一的量化前提，写入 §14 风险。

`last_error_code` 没有 `LEASE_EXPIRED`：该列 CHECK 是 migration 22 冻结的枚举，加值需重建这张安全关键表。
本轮刻意不重建，库里落 `EXECUTION_FAILED`（事实：回滚、未提交），对外仍返回精确的 `LEASE_EXPIRED`。

---

## 6. ACK 丢失、设备离线、Cloud 重启

| 场景 | 机制 | 证据 |
|---|---|---|
| ACK 丢失 | Lease 保持 `issued`；撤销停在 `revoking`；到期 + grace 后由周期清理收敛 | 场景 E |
| 设备离线 | 不能签发（无设备凭证）→ 不能写入；已签发的 Lease 自然到期 | 场景 F1/F2 |
| Cloud 重启 | 状态全在 PG；重启后仍 `revoking` + `outstanding=1`，不提前 `revoked` | 场景 G |
| 重复 ACK | 幂等：终态不改、result 不改，但仍推进一次 drain | Cloud 用例 + 场景 H |
| 伪造 ACK | 身份只取 device token；body 里的 `device_id` / `grant_id` 被忽略 | 场景 H |

---

## 7. Kill Switch 对已签发 Lease 的真实行为

| 项 | 实测 | 判定 |
|---|---|---|
| 关闭后新写工具 | `tools/list` 只剩 `get_write_status`；直调 `create_record` → `-32602 not found` | VERIFIED |
| 关闭后签发新 Lease | `{"error":"WRITE_DISABLED"}` | VERIFIED |
| 已签发但未执行的 Lease | **仍为 `issued`，不被回收** | PARTIAL（见下） |
| 已签发 Lease 的 ACK | 仍被接受（`200 {"ok":true}`），落 `aborted` | 设计如此：ACK 是清理路径，不是授权 |
| 重启后状态 | Kill Switch 是进程环境变量；重启后由同一配置决定 | 未单独跑 |

**结论**：Kill Switch 只**停止签发**，不**撤回**已签发的 Lease。持有有效 Lease 的客户端在 TTL 内仍可执行一次。
这段窗口有界（≤ 8s + 3s），但确实存在。**故 Kill Switch 语义仍为 PARTIAL**，报告不扩大结论。

> 一次作废的尝试：为测「Kill Switch 下确认 pending 提案」，我重启 Cloud 时端口被前一实例占用
> （`cloud-ks2.log` 记录 `EADDRINUSE`），实际服务的仍是**正常**实例，于是那条提案被执行成功。
> 该次「执行」不计为 Kill Switch 绕过证据，已作废（日志保留为 `cloud-ks2-EADDRINUSE.log`）。
> 该子场景因此记为 **NOT RUN**。

---

## 8. 旧客户端 fail-closed 证据

| 检查 | 结果 | 级别 |
|---|---|---|
| 执行入口数量 | 仅 `remote-write:confirm` IPC → `confirmWriteWithLease`；`request-handler` 的写分支只创建提案，不执行 | 代码审计 |
| `writer.confirm(id)` 不带 Lease | 三个写工具均返回 `LEASE_REQUIRED`，提案保持 `pending_approval`，零写入 | **PASS**（集成测试 3 例） |
| Lease 获取失败 | `OFFLINE / REVOKING / EPOCH_MISMATCH / BINDING_MISMATCH / EXPIRED` 一律 `writer.confirm(id)`（无 Lease）→ `LEASE_REQUIRED`，无降级分支 | 代码审计 |
| 旧执行路径 | 无。`policyRefusal` 之后仍要求 Lease；`grantGuard` 只做前置拦截，不再构成执行许可 | 代码审计 |

没有构建真实的旧版本客户端（需要历史产物），因此**不标 VERIFIED**。

---

## 9. 三种写工具的真实 Lease E2E

全部走真实 Cloud + 真实 WSS + 真实 Desktop + 真实 SQLite，`bp531-main` Grant，8s TTL。

| 工具 | 结果 | entity | Lease | ACK | 备注 |
|---|---|---|---|---|---|
| `create_record` | `executed` 28ms | `df76f2b6…` | completed/executed | +23ms | records 1→2 |
| `create_tag`（首次） | `executed` 23ms | `96ecc71f…` | completed/executed | +14ms | `result_kind=created` |
| `create_tag`（同名） | `executed` 18ms | **同一** `96ecc71f…` | completed/executed | +15ms | `result_kind=existing_reused`，未被 Lease 改变 |
| `update_record` | `executed` 19ms | record `df76f2b6…` | completed/executed | +13ms | 标题真的改掉，乐观锁语义未变 |

`update_record` 的 `STALE_RECORD` 路径本轮未重跑（5.2 已验证）；本轮确认它没有被 Lease 校验覆盖：
Lease 校验发生在 `runClaimedWriteOperation` 之外/之内两个固定点，`STALE_RECORD` 仍由 handler 在事务内抛出。

---

## 10. 场景 D / E / F / G / H 的真实时间线与数据库证据

### D — 事务执行期间撤销（Lease 有效）

| 时刻（UTC） | 事件 |
|---|---|
| 13:14:39.383 | 发起第二次确认 |
| ~13:14:39.4 | 事务进入 `before_commit` 屏障（`.hit` 记录 pid 29777） |
| 13:14:39.694 | 发起真实 Revoke |
| 13:14:43.059 | Revoke 返回 `{"status":"revoking"}`（3.4s：WSS ACK 等待上限 3s，Desktop 主线程正忙） |
| — | PG：`grant=revoking`、`lease=issued`；另一连接读 SQLite 仍是 `approved`（**未提交**） |
| 13:14:43.226 | 释放屏障 |
| — | 确认返回 `executed`，entity `118eb484…` |
| — | 随后 ACK `completed`，Grant 才变 `revoked`；records 1→2 |

关键：**未在收到 ACK 之前进入 `revoked`**；撤销没有中断已经开始的本地事务（符合既定语义）。

### D2 — 事务跨过 Lease 到期点（1.5s TTL 测试副本）

| 时刻 | 事件 |
|---|---|
| — | 屏障命中，事务钉在 `before_commit` |
| +2.5s | 释放（Lease 已过期 2.5s - 1.5s = 1s） |
| — | 返回 `{"kind":"refused","code":"LEASE_EXPIRED","message":"execution lease expired before commit"}` |
| — | SQLite：`records` 2→2（**未写入**）；提案 `failed`、`entity_id=NULL`、`last_error_code=EXECUTION_FAILED` |
| — | Cloud：Lease `aborted/refused` |

这是本轮新增的**最强证据**：没有 COMMIT 前校验时，这一笔会照常提交。

### E — 业务提交成功但 ACK 丢失

| 时刻 | 事件 |
|---|---|
| — | 确认 30ms 返回 `executed`；records 2→3；提案 `succeeded` |
| — | ACK 被测试屏障丢弃（Cloud `503 ack_dropped_by_test_barrier`），Lease 保持 `issued` |
| — | Revoke → `{"status":"revoking"}`，**不是 revoked** |
| 13:17:24 | 60s 周期清理在 TTL+grace 之后收敛：`grant=revoked`、`lease=expired`、`completed_at=null` |
| — | records 仍 3（**无重复执行**） |

### F1 — 离线确认

| 项 | 值 |
|---|---|
| 链路 | `disable()` → `linkState=disabled` |
| 确认结果 | `{"kind":"refused","code":"GRANT_REVOKED"}`（本地 guard 无法确认授权，先于 Lease 拒绝） |
| 提案 | `expired` |
| Lease 行 | 0 |
| records | 3 → 3 |

### F2 — 已签发 Lease + 设备离线 + 撤销

用真实 register→confirm→claim 链路创建一台「拿到 Lease 后再也不出现」的设备（不是 Mock）：

```
lease issued  →  revoke  →  {"status":"revoking"}
status        →  {"status":"revoking","outstanding":1}
新申请 Lease   →  {"error":"GRANT_NOT_ACTIVE"}
+12s          →  {"status":"revoked","outstanding":0}
PG            →  grant=revoked, leases=expired/-, expired/-
Desktop 重连   →  快照里不再包含该 Grant
```

### G — Cloud 在 revoking 状态下重启

```
revoke → revoking（lease=issued）
13:18:42 kill -9 Cloud
13:18:49 重启完成（instanceId gw_9a216b32）
重启后 status → {"status":"revoking","outstanding":1}   ← 未提前 revoked
重启后签发   → GRANT_NOT_ACTIVE
+10s        → {"status":"revoked","outstanding":0}；lease=expired
```

状态来自 PostgreSQL，不依赖进程内 Map 或定时器（定时器只是收敛驱动）。

### H — 重放、旧 epoch、伪造 ACK（真实端点 + 真实设备凭证）

| 用例 | 结果 |
|---|---|
| ACK 的 `proposal_id` 不匹配 | `404 BINDING_MISMATCH` |
| 用另一台设备的 token ACK | `404 NOT_FOUND` |
| 不存在的 lease id | `404 NOT_FOUND` |
| 无效 device token | `401 invalid_token` |
| body 里伪造 `device_id` / `grant_id` | `200 ok`，但按 **token 身份**完成 → body 被忽略 |
| 重复 ACK 且改 `result=aborted` | `200 ok`；库里仍是 `completed/executed`（幂等） |
| epoch 上调后仍用旧 epoch 签发 | `{"error":"EPOCH_MISMATCH"}` |
| 用新 epoch 签发 | `200`，正常签发 |
| 用 MCP access token 访问 `/device/grants/:id/status` | `401 invalid_token`（该端点只认设备凭证） |

Desktop 侧绑定校验（9 项：proposal/tool/digest/grant/client/device/epoch/audience/issuer）由集成测试覆盖：
逐项 `LEASE_INVALID`，且 9 次尝试后提案仍是 `pending_approval`、零写入（**PASS**，非真实 E2E）。

---

## 11. 8 秒 TTL 压力数据

样本：`bp531-main` Grant 上 30 次真实写入（create_record / create_tag / update_record 各 10 次），8s TTL。

| 指标 | n | p50 | p95 | p99 | max |
|---|---|---|---|---|---|
| MCP 调用（提案创建，含 Cloud 往返 + WSS 投递） | 30 | 30ms | 35ms | 40ms | 42ms |
| `confirm` 端到端（Lease 获取 + 事务 + COMMIT） | 30 | 21ms | 24.6ms | 29.3ms | 31ms |
| ACK 往返（`completed_at - issued_at`，main Grant） | 34 | — | — | — | **23ms** |

分工具 `confirm`：create_record p50 22 / max 31；create_tag p50 19.5 / max 25；update_record p50 20 / max 22。

唯一一条慢 ACK 是 3810ms，来自场景 D——那是**被屏障刻意钉住**的事务，不是常态。

**评估**：执行阶段实测上界 31ms，占 8s TTL 的 0.4%。TTL 的主要成本不是执行，而是**用户确认后的等待上限**
与 drain 窗口（8s + 3s）。8 秒作为候选值在安全上绰绰有余，但本轮只测了本机 Staging、
样本 30 次、无跨网络/无低配机型数据，因此**仍标记为候选参数**，不作为「已完成压力验证」的正式值。

---

## 12. 全量测试、类型检查与构建（真实退出码）

| 命令 | 结果 | 退出码 |
|---|---|---|
| `Desktop: npx vitest run` | 151 文件通过 / 1 skipped；**2576 passed / 6 skipped** | **0** |
| `Cloud: npx vitest run`（第 1 次） | 96 文件中 **1 failed**（`link-server.test.ts` 的「HTTP 访问日志不包含 token」） | **1** |
| `Cloud: npx vitest run tests/link/link-server.test.ts` | 73/73 passed | 0 |
| `Cloud: npx vitest run`（第 2 次全量） | 96 文件；**1866 passed** | **0** |
| `Desktop: tsc --noEmit -p tsconfig.node.json` | clean | 0 |
| `Desktop: tsc --noEmit -p tsconfig.web.json` | clean | 0 |
| `Cloud: tsc --noEmit` | clean | 0 |
| `Cloud: npm run build` | ok | 0 |
| `Desktop: npx electron-vite build` | ok | 0 |

用例增量：Desktop 2570 → **2576**（+6，Lease 时间边界）；Cloud 1854 → **1866**（+12，Lease 生命周期）。

**测试抖动如实记录**：Cloud 第 1 次全量失败在 `link-server.test.ts` 的日志断言，单跑 73/73 通过，
第 2 次全量 1866 全过。该用例与本轮改动无交集（链路层 HTTP 日志），保留首次失败记录，未删日志。

**生产产物检查**（原始工作区构建）：

```
grep -c 'txBarrier|BREWPHASE_TX_HOLD'            out/main/index.js  → 0
grep -c 'BREWPHASE_TEST_[A-Z_]*'                 out/main/index.js  → 1（BREWPHASE_TEST_ISOLATION，既有 userData 隔离，非屏障）
grep -c 'device/leases'                          out/main/index.js  → 2（正常协议路径）
```

测试构建 `out-test` 含 2 处 `txBarrier`；生产构建 0 处。

---

## 13. 失败、重跑与未运行清单

| # | 项 | 分类 | 处理 |
|---|---|---|---|
| 1 | 第一次场景 D2：`last_error_code` CHECK 不含 `LEASE_EXPIRED`，`failProposal` 抛错、提案停在 `approved` | **源码缺口** | 已修：库里落 `EXECUTION_FAILED`（回滚事实），对外返回 `LEASE_EXPIRED`；重跑 D2 通过 |
| 2 | 场景 F 第一次：`mint-user.mjs` 未载入 staging env → 空 token → revoke `invalid_token` | 测试夹具 | 重做；旧 Lease 自然过期，新 Lease 重新走 F2 |
| 3 | Kill Switch「pending 提案」尝试：Cloud 重启 `EADDRINUSE`，实际服务的是正常实例，提案被执行 | **测试环境错误** | 该次执行**作废**，不计为绕过；子场景记 NOT RUN。同类 `EADDRINUSE` 本轮共 4 次（`cloud-2` / `cloud-5` / `cloud-7` / `cloud-ks2`），处理方式见 §13.1 |
| 4 | Cloud 全量首跑 1 个日志断言失败 | 抖动 | 单跑通过 + 全量重跑通过，两次都记录 |
| 5 | `mcp.mjs` 硬编码 token 路径导致 `/tmp` 复制被拦截后读旧 token | 测试夹具 | 改为 `MCP_TOKEN_FILE` 环境变量 |
| 6 | Cloud 侧 Lease 用例首次 11 失败（闸门未开） | 测试夹具 | 用四分条件（`nodeEnv=staging` 等）开闸 |
| 7 | 设备隔离用例断言写错（同用户第二台设备可签发） | 测试断言 | 改为「另一个用户的设备被拒 + 同用户第二台设备可签发」 |

**NOT RUN**（不冒充通过）：

- Kill Switch 下「已存在 pending 提案 + Desktop 真实确认」（作废后未重做）；
- Lease 自身的 SIGKILL 崩溃矩阵（签发后未执行被杀、COMMIT 后 ACK 前被杀、收到 ACK 前 Cloud 重启等）；
  本轮只做了 Cloud `kill -9` 重启（场景 G）与 5.1A.1 的既有事务回滚证据；
- `create_tag` / `update_record` 的**逐工具**负例 E2E（缺 Lease / 过期 / 绑定不符）——共享同一段
  `leaseRefusal`，只有集成测试覆盖；
- 跨网络/高延迟条件下的 TTL 压力（本轮全在本机）。

---

### 13.1 实例身份核验（`EADDRINUSE` 的处理）

本轮反复重启 Cloud 时，有 4 次新实例启动失败（`EADDRINUSE`），**前一个实例继续服务**。这一点由后台任务回执
（`cloud-2` / `cloud-5` / `cloud-7` / `cloud-ks2` 均 exit 1）与日志确认。它不影响下面任何结论，
因为**每个场景的有效性都是以「服务实例的可观测行为」判定的，而不是以「我点过重启」判定的**：

| 场景 | 判定依据（只能由对应实例产生） |
|---|---|
| E（ACK 丢失） | 确认后 Lease 始终 `issued`、`completed_at=null` —— 只有丢 ACK 的实例会这样 |
| H（ACK 负例/幂等） | ACK 返回 `200 ok` —— 丢 ACK 的实例会返回 503，故此处必为正常实例 |
| Kill Switch（`gw_8e3e7ba8`） | `tools/list` 只剩 `get_write_status`、直调 `create_record` → `-32602`、签发 → `WRITE_DISABLED` |
| G（重启恢复） | 日志记录新 `instanceId`，且重启后 `outstanding=1` 来自 PostgreSQL |
| D2（1.5s TTL） | `lease.expires_at - issued_at = 1500ms` —— 只有带 TTL 覆盖的实例会这样 |

教训写在报告里：**重启之后必须先核对 `instanceId` 或一条只能由新实例产生的行为，再断言结果**；
否则会把旧实例的行为误记到新配置上——Kill Switch 那次误判就是这么来的。

## 14. 尚存风险与下一阶段建议

1. **Kill Switch 不撤回已签发 Lease**：持有有效 Lease 的客户端在 TTL+grace 窗口内仍可写一次。
   若要「关闸即停写」，需要 Kill Switch 走一次 `revoking` 流程并要求 Desktop 在事务内查询闸门状态
   （会引入一次本地→Cloud 的同步调用，破坏当前「事务内零 await」结构，需单独设计）。
2. **时钟偏差 > 2s 时安全边界退化**：`CLOCK_SKEW_TOLERANCE_MS` 是硬编码常量，没有 NTP/漂移检测。
   建议下一阶段记录 `issued_at_ms` 的 Cloud 单调时间，并在 Desktop 侧对偏差做一次显式估计与告警。
3. **`LEASE_EXPIRED` 无独立持久码**：`get_write_status` 只能看到 `EXECUTION_FAILED`。
   要精确区分，需要一次重建 `mcp_write_operations` 的 migration（本阶段刻意不做）。
4. **drain 的收敛依赖请求或 60s 定时器**：最坏情况下用户看到 `revoking` 持续 60s+11s。
   可考虑把 Lease 收敛做成 1s 定时器，代价是空闲时的数据库轮询。
5. **ACK 无重传**：ACK 丢失只能靠到期收敛，不能加速。若要求「撤销尽快完成」，需要 Desktop 侧
   持久化待发 ACK 并在重连后重放（注意：重放 ACK 不得重放业务）。
6. **`revoking` 期间 Cloud 仍接受该 Grant 的 ACK**：这是清理路径，语义正确，但需要在协议文档中写明
   「ACK ≠ 授权」。

---

## 15. 收尾

| 项 | 结果 |
|---|---|
| Desktop / Cloud 进程 | 已停止（9497 / 3001 无监听） |
| 端口 3001 / 9497 / 54329 / 54330 | 全部无监听 |
| 本轮容器 `bp531-pg`、`brewphase-cloud-test-pg` | 已删除 |
| 历史已退出容器 | `brewphase-cloud-test-pg2`、`brewphase-cloud-pg` 未触碰 |
| 临时目录 `/tmp/bp531`、`/tmp/bp531-fixture` | 已删除 |
| 脱敏证据 | `/tmp/bp531-evidence/`（23 个文件，1.3MB，无 JWT / 无 device token） |
| Windows/macOS 副产物 | 无（本轮未产出安装包） |
| Production | 仅 `GET /health` → 200，无写请求、无配置变更 |
| Git | `396a8817`，`git status` 113 项，零 commit / 零 push |

**最终判定**：`P2-B2B-5.3B.1 LEASE SAFETY E2E — PARTIAL`

已具备的证据足以支撑以下结论：

```
LEASE IDENTITY BINDING:           PASS（Cloud 真实端点 + Desktop 集成 9 项）
LEASE SINGLE-USE / REPLAY:        VERIFIED（重复 ACK 幂等，不重执行业务）
LEASE EPOCH:                      VERIFIED（旧 epoch 拒绝）
GRANT ACTIVE → REVOKING:          VERIFIED
NO NEW LEASE AFTER REVOKING:      VERIFIED
OUTSTANDING LEASE DRAIN:          VERIFIED（安全窗口内不判死）
COMPLETION ACK:                   VERIFIED（COMMIT 之后）
REVOCATION FINALIZATION:          VERIFIED（无在途 + 过安全窗口）
REVOKE DURING TRANSACTION:        VERIFIED（D / D2）
ACK LOSS RECOVERY:                VERIFIED（E）
DESKTOP OFFLINE RECOVERY:         VERIFIED（F1 / F2）
CLOUD RESTART RECOVERY:           VERIFIED（G）
OLD CLIENT FAIL-CLOSED:           PASS（无真实旧构建）
NO WRITE WITHOUT VALID LEASE:     VERIFIED
NO WRITE AFTER FINAL REVOKED:     VERIFIED（由 1+2+3+5 推出，且有 D2 实测支撑）
KILL SWITCH ON ISSUED LEASE:      PARTIAL（只停发，不撤回）
```

尚缺三项才能升级为 VERIFIED：Kill Switch 的在途 Lease 语义、Lease 自身崩溃矩阵、
以及三个写工具的逐工具负例 E2E。建议单开 `P2-B2B-5.3C` 处理第 1 项（设计问题），
其余两项作为回归补齐项排入下一次 E2E 轮次。
