# P2-B2B-5.3A — Grant Revocation Race Audit & Real E2E

**终态：`P2-B2B-5.3A AUDIT COMPLETE`**

```text
GRANT REVOKE TIMELINE: VERIFIED
REAL REVOCATION RACE: REPRODUCED（真实写入发生在 Cloud 撤销提交之后）
WSS DELIVERY DELAY: MEASURED
DESKTOP INVALIDATION: VERIFIED
REVOKE DURING CONFIRM: VERIFIED（本地事务不会被远端撤销中止）
OFFLINE REVOKE RECOVERY: VERIFIED
REVOCATION EFFECTIVE SEMANTICS: DEFINED（当前 = 事件送达生效，非即时）
FIX ARCHITECTURE: DECIDED（推荐方案 B：在线执行 Lease）

GRANT REVOCATION RACE: NOT FIXED（本轮只审计 + 复现，未宣称消除）
```

> **最重要的结论**：Cloud 的 Grant 撤销**提交后**，只要 WSS 撤销事件尚未到达 Desktop，
> 本地仍能完成一次真实业务写入。本轮用真实 Cloud 撤销 + 真实 Desktop 确认复现，
> 并测得写入提交比撤销提交晚 **约 16 秒**（传输屏障场景）与 **约 3.4 秒**（本地事务已开始场景）。
> Proposal 最终被失效/未被失效都不是判据，判据是**事件顺序 + SQLite 提交时点**。

| 项 | 值 |
|---|---|
| 工作目录 / 分支 / HEAD | `/tmp/bp-audit` / `audit/remote-mcp-write-idempotency` / `396a8817c0628b09e2935cd19c8fcdcc8be222ac` |
| `git status` 开工 / 收工 | 97 / 97（本轮**零代码改动**，只新增本报告） |
| 主工作区 | `promo/mcp-directory-submission`（`5a53721b`）未触碰 |
| commit / push / Production 部署 | 无 |

---

## 1. Git 基线

```text
$ pwd                        → /tmp/bp-audit
$ git branch --show-current  → audit/remote-mcp-write-idempotency
$ git rev-parse HEAD         → 396a8817c0628b09e2935cd19c8fcdcc8be222ac
$ git status --porcelain     → 97 项
$ git diff --check           → 干净
$ git worktree list          → 主工作区 5a53721b，未触碰
```

---

## 2. 撤销调用链审计（12 问，逐条源码证据）

| # | 问题 | 结论 |
|---|---|---|
| 1 | Cloud 何时标记 revoked | `revokeMcpGrantAndSessions()`（`mcp-oauth/sessions.ts:1117`）在**单个 PostgreSQL 事务**内：`FOR UPDATE` 归属锁 → `revoked_at=now, epoch=epoch+1` → 撤销该 grant 下所有 session → 写审计事件 → COMMIT。幂等：已撤销直接返回 `already_revoked`，epoch 不变 |
| 2 | DB 提交与 WSS 发送的关系 | **先提交，后通知，通知失败不回滚**。路由 `mcp-grants/routes.ts:68` 在 DB 事务返回后才 `await revokeGrantFromOnlineDevice()`；该函数注释明确「永不抛错」，失败只记 `mcp_grant_revoke_sync_failed` |
| 3 | WSS 断线怎么办 | `revokeGrantFromOnlineDevice` 查在线连接，找不到 → `skipped_offline`；HTTP 仍返回 200。撤销在 Cloud 侧已生效，设备侧不知道 |
| 4 | 是否有持久化 Outbox | **没有**。全仓 `src/` 无 outbox 实现；通知是一次性内存派发（pending ack 槽也是内存） |
| 5 | Desktop Guard 从哪读撤销状态 | `RemoteWriteService.grantGuard` → `evaluateRemoteWriteGuard({grantId, grants, boundUserId, revokedContexts})`。`grants` 是 `hello_ok`/`grant_update` 安装的**内存快照**，`revokedContexts` 是内存 Set（`remote-service.ts:317`） |
| 6 | `revokedContexts` 如何更新/清理 | `handleGrantUpdate` 在 `applyGrantUpdate()` 成功后逐条 `add(ctx)`；`handleHelloOk` 整体替换快照时 `clear()`；断线/重连也 `clear()`。纯内存，重启即失 |
| 7 | Desktop 重启如何恢复 | 重连后 Cloud 发 `hello_ok` **全量 grant 快照**；`invalidateGrantsExcept(库里未终态提案的 grant_id − 快照 grant_id, 'grant_revoked')` 把断线期间被撤销的提案失效。这是跨重连的稳定依据（场景 D 实测通过） |
| 8 | WSS ACK 是否存在 | 存在：`grant_update` → Desktop `buildGrantAck(grant_epoch, applied, ...)`；Cloud `handleGrantAck` 用 epoch 精确匹配 `pendingAck`，未知/重复/不匹配 ack 一律不改状态 |
| 9 | ACK 代表什么 | Desktop 在**同一同步处理函数**里先 `applyGrantUpdate`（内存）→ `invalidateGrant()`（真实 SQLite UPDATE，同步）→ 然后才 `transport.send(ack)`。所以 ACK ≥ SQLite 失效完成，不是「收到了」这么弱 |
| 10 | Cloud 收到 ACK 后做什么 | `pendingAck.resolve('applied'/'rejected')`；仅此，不改 DB 的 `revoked_at`。超时（3s）→ `ack_timeout` → 连接进入 `syncLag`，该 grant fail-closed 不可路由（对新派发），但**不回滚撤销、也不影响已在进行的事务** |
| 11 | 第二次确认是否在事务前重新检查 Grant | 是。`confirm()` 入口和 `execute()` 之前各有一次 `grantGuard` + `policyRefusal`，两者与 `BEGIN IMMEDIATE` 之间**没有 await**。但检查的是**本地内存快照**，Cloud 已撤销而事件未到时它仍返回 true（见场景 B） |
| 12 | 事务已开始后被撤销怎么处理 | **无法中止**。本地 `BEGIN IMMEDIATE → 业务写 → succeeded → COMMIT` 全同步、无 await、无 Cloud 往返；远端撤销只能影响之后的新请求/新确认。写入授权的实际线性化点是**本地 SQLite COMMIT**（场景 F2 实测） |

补充边界：Cloud 的 `dispatch-guard.ts` 在**每次派发前重读 `mcp_grants`**，所以「撤销后新建的写提案」会被 Cloud 直接拒；
但「撤销前已建好的提案」的确认是**纯本地链路**，不再经过 Cloud 派发——这正是竞态的载体。

---

## 3. PostgreSQL 提交时点（T1 实测）

```text
场景 A  grant bp53a-client     epoch=2  revoked_at=1796992310030  (12:31:50.030)
场景 B  grant bp53a-client-2   epoch=2  revoked_at=1796992367231  (12:32:47.231)
场景 D  grant bp53a-client-3   epoch=2  revoked_at=1796992431775  (12:33:51.775)
场景 F  grant bp53a-client-4   epoch=2  revoked_at=1796992520337  (12:35:20.337)
```

T0→T1 实测：场景 A **22ms**（HTTP 请求发出到 PG 提交）；场景 B **20ms**。
说明撤销本身很快，**慢/可控的是通知路径**。

---

## 4. WSS 撤销事件与测试屏障

真实链路：`revokeGrantFromOnlineDevice → link.revokeGrant → forwarder.sendGrantUpdateAndAwait`
→ WSS `grant_update{op:"revoke"}` → Desktop `handleGrantUpdate`。

**测试专用传输屏障**（只在 Cloud 测试副本，编译产物标记 `test_revoke_barrier_released` = 1）：
位于 `grant-sync.ts` 的「DB 提交之后、`link.revokeGrant()` 之前」，等待释放文件（默认不启用）。
它**不伪造 Grant 状态、不伪造 ACK、不改授权判断**，只是把真实 WSS 帧扣在发送侧。
正式构建取自原始工作区，`grep revokeTxBarrier|BREWPHASE_REVOKE_TX_HOLD out/main/index.js` = **0**。

场景 B 实测屏障保持 **24 750ms**（T1 12:32:47.231 → 释放日志 12:33:11.990）。

---

## 5. Desktop 失效持久化

`handleGrantUpdate`（`remote-service.ts:1390-1433`）的顺序全部同步：

```text
parse → applyGrantUpdate(内存) → revokedContexts.add
     → remoteWrite.invalidateGrant(grantId,'grant_revoked')
         → invalidateProposals(db, …)  // 真实 SQLite UPDATE，WHERE status IN (pending,approved)
         → payloads.delete → onInvalidated(reason)
     → transport.send(grant_ack)        // 在持久化之后
```

因无 await，**「Desktop 已处理但 SQLite 尚未失效」的持续时间在结构上为 0**（同一调用栈内），
场景 C 的第 4 种顺序无法通过真实事件构造；这不是「测了很快」，是「没有可插入点」。

---

## 6. ACK 语义与时延

| 观察 | 结果 |
|---|---|
| 场景 A：T0 12:31:50.008 → T1 .030 → HTTP 200 .052（**42ms**） | 端到端包含 Desktop 应用失效 + ACK 仅约 22ms（本机 Staging，不可外推） |
| 场景 F2：撤销 HTTP 客户端耗时 **3232ms** | Desktop 主线程被事务屏障钉住，ACK 3s 超时 → Cloud `ack_timeout` / syncLag，但撤销 DB 状态不变 |
| 重复/未知 ACK | Cloud `link_stale_grant_ack` / `link_mismatched_grant_ack`，不改状态 |

ACK 的语义是「Desktop 已验证该 epoch 并完成了本地失效」，不是「撤销事务已提交」。

---

## 7. 场景 A–F 执行矩阵

| 场景 | 做法 | 结果 |
|---|---|---|
| **A** 及时送达 | 建提案 → 真实 revoke → 等失效 → 二次确认 | 提案 `expired / invalidation_reason=grant_revoked`；确认 `EXPIRED`；records=0。**撤销有效** |
| **B** 已提交未送达（核心） | 建提案 → 扣住 WSS 帧 → 真实 revoke（PG 已提交）→ 确认 | **确认 `executed`，业务 Record 真实创建，提案 succeeded**。释放屏障后事件抵达，只失效了另一条无关 pending 提案，B 的已写结果不受影响。**竞态复现** |
| **C-1** revoke COMMIT 先于确认 | 场景 B | 写入仍发生（同 B） |
| **C-2** 确认先被接受 | 场景 F2（事务先开始）/ 撤销后再无新提案 | 本地事务完成，撤销无法中止 |
| **C-3** 近同时到达 | 未构造确定性顺序 | **NOT RUN**（单主线程 + 本机毫秒级事件，不足以可靠区分；不做随机重试凑证据） |
| **C-4** Desktop 已收到但 SQLite 未提交 | 结构不可达 | 见 §5；同函数同步完成 |
| **C-5** 失效与确认竞争 DB 写锁 | 单主线程串行 | 无真实并发；5.2 的双连接探针证明锁语义，但不能当作本场景 E2E |
| **D** 撤销时离线 | `remote.disable()` → revoke（PG 提交，`skipped_offline`）→ `remote.enable()` | 离线期间提案仍 pending；重连 `hello_ok` grants=0 → 提案 `expired/grant_revoked`；确认 `EXPIRED`；records 不变。**恢复路径有效** |
| **E** 重复撤销 | 再调 revoke 同一 grant | HTTP 200 `already_revoked`，epoch 仍 2，WSS 新帧 0，桌面状态不变；源码 `grant_epoch <= state.epoch → 丢弃` 保证旧帧不恢复权限 |
| **F** 事务开始后撤销 | before_commit 屏障钉住事务 → 真实 revoke → 释放 | 事务照常 COMMIT，写入成功；撤销事件随后到达时提案已 succeeded，失效 no-op。**撤销不能中止已开始的本地事务** |

---

## 8. 实际竞态时间线（本机 Staging，同一主机时钟辅助关联）

```text
场景 B（传输屏障）
T0  12:32:47.211  revoke HTTP 请求发出
T1  12:32:47.231  PG COMMIT（revoked_at，epoch 1→2）      ← T0→T1 = 20ms
T2/T3             事件生成；WSS 发送被测试屏障扣住 24 750ms
T4/T5/T6          未到达；桌面提案仍 pending_approval
T9  12:32:52      第二次确认（T1 + ~5s）
T11 12:33:03      业务 INSERT + Proposal succeeded COMMIT  ← T1→T11 ≈ 16s
T3' 12:33:11.990 屏障释放，WSS 帧真正发出
T4' ~12:33:12    Desktop 处理，失效另一条 pending 提案 + ACK

场景 F2（本地事务屏障）
T9  12:35:09.630 确认流程开始
T10 12:35:19.968 进入 before_commit 屏障（事务内 succeeded 已写；另一连接仍见 approved / entity_id=NULL）
T1  12:35:20.337 PG revoke COMMIT（T_revoke_start 12:35:20.281）
T8  12:35:23.6   Cloud ACK 超时（HTTP 耗时 3232ms），syncLag
T11 12:35:23.7+  释放屏障 → COMMIT，业务写入成功             ← 比 T1 晚约 3.4s
```

记录纪律：T1 来自 PG `revoked_at`（服务端）；T0/T_http 来自客户端 `performance.now()` + ISO；
T10/T11 来自屏障文件的 `at` 与 Desktop 提交后查询；**没有把不同进程的 Date.now 差值当作精确网络时延**。
本机同一主机，数值仅代表 Staging 本地路径。

---

## 9. 撤销期间业务写入结论

**是，Cloud 已提交 Grant Revoked 后仍允许并完成了一次业务写入**（场景 B：Record `4e090e0b…`，场景 F2：Record `496584bd…`）。
这不是测试误差：
- 确认前桌面提案仍是 `pending_approval`，未经任何人为写入 `revokedContexts`；
- 没有直接改 SQLite 状态、没有 Mock Cloud 撤销——撤销走的是真实 `POST /mcp/grants/:id/revoke`；
- 屏障只延迟真实 WSS 帧的发送（B）/ 只钉住本地事务（F），均不伪造结果；
- 写成功后 SQLite 中提案 `succeeded` + entity_id 非空。

---

## 10. SQLite 数据证据（节选）

```text
场景 A：cbc0bbcf-… | expired | invalidation_reason=grant_revoked | records=0
场景 B：8e687b05-… | succeeded | entity_id=4e090e0b-0ae5-4083-819d-faff38a974bb | records=1
场景 D：269b9eb6-… | 离线时 pending → 重连后 expired/grant_revoked | records 不变
场景 F2：676784b7-… | succeeded | entity_id=496584bd-5768-42ff-a76a-c2014c53619b | records=3
屏障内另一连接视图：676784b7-… | approved | entity_id=NULL（未提交，符合原子事务）
```

---

## 11. 离线与重连

场景 D 完整结果已在 §7 表格。要点：Cloud 撤销不需要设备在线；设备的恢复靠**重连时全量 grant
快照**而非增量事件回放，因此对「断线期间被撤销」是可靠的。代价是：**离线期间本地确认仍可能
成功**——本轮未构造「离线 + 二次确认」的组合，但按 §2 第 5/11 条的源码事实，这个风险存在，
列为下一阶段必须测的用例。

---

## 12. 重复与乱序事件

- 真实重复 revoke：HTTP `already_revoked`、epoch 不变、0 条新帧（实测）；
- 重复/乱序 `grant_update`：源码按 `grant_epoch <= 当前` 丢弃（`grant-context.ts:98`），
  Cloud 对未知/重复 ACK 不改状态；
- **真实 WSS 乱序帧注入未执行** → NOT RUN。本轮只有源码层证据 + 真实「重复 revoke」结果，
  不把它们冒充真实乱序 E2E。

---

## 13. 现有撤销生效边界（必须按此表述）

```text
Cloud 侧：撤销提交即生效于「新派发」（dispatch guard 重读 mcp_grants）；
Desktop 侧：撤销在收到并持久化 grant_update / hello_ok 快照之后才对本地确认生效；
本地已开始的写入事务：不受远端撤销影响，线性化点 = 本地 SQLite COMMIT。
```

因此**不能宣传「Cloud Revoke COMMIT 后立即禁止写入」**，也不能说「零竞态」。
当前实际是 **方案 A（事件送达生效）** + Cloud 侧新派发的数据库重读这层额外防线。

---

## 14. 方案 A / B / C 比较（结合本轮真实代码）

| 维度 | A 事件送达（当前） | B 在线执行 Lease | C 协调协议（active/revoking/revoked） |
|---|---|---|---|
| 实施复杂度 | 低（零改动） | 中：新增 Cloud 签发端点 + Desktop 执行前校验 + 租约状态 | 高：状态机 + ACK 收敛 + 离线超时 |
| 撤销即时性 | **不保证**，本轮实测 3.4s / 16s 窗口 | **有界**：lease TTL 决定最大残留窗口 | 可定义明确完成边界，但需要等 ACK/超时 |
| 断线安全 | 弱：离线确认仍可能写入（见 §11 风险） | 依赖租约有效期 + Cloud 不可用时 fail-closed | 必须有 revoking 超时与离线规则 |
| 数据库改动 | 无 | 可复用 `mcp_grants.epoch` 作为 revision，**无需 migration** | 需要新状态列 + migration |
| 用户体验 | 简单 | 确认多一次短在线往返；Cloud 不可用时拒绝执行 | 撤销可能等待 ACK，出现 revoking 中间态 |
| 安全语义 | 弱 | **有界保证**，能给出明确的「最多 T 秒」 | 强，但协议复杂度最高 |

---

## 15. 推荐修复架构与 5.3B 实施计划

**推荐方案 B（在线执行 Lease）**，理由：它用中等复杂度把「无界窗口」变成「lease TTL 内的有界窗口」，
且能复用现有 `epoch` 与 Proposal 主键，无需数据库迁移；方案 C 的 `revoking` 中间态对
「用户点撤销后要等多久」提出新的产品决策，不适合作为紧接的修复阶段。

### Lease 必须绑定（缺一不可）

```text
grant_id / client_id / device_id / proposal_id / tool_name
grant_revision(=mcp_grants.epoch)
唯一 lease_id
短期有效期（建议 5–10s，包含一次本地事务最坏耗时 + 时钟偏差余量）
```

### 执行时序（目标）

```text
用户第二次确认
  → Desktop 本地 Guard（快速失败，不联网）
  → Desktop 向 Cloud 申请 lease(proposal_id, epoch, 身份)
  → Cloud 在 PostgreSQL 事务内检查 grant.status=active 且 epoch 匹配 → 签发 lease
  → Desktop 校验 lease 签名/受众/有效期/绑定字段
  → BEGIN IMMEDIATE → 业务写 → succeeded → COMMIT（与今天相同的原子事务）
  → lease 标记为 consumed（本地）+ 回报（可选）
```

### 必须覆盖的失败路径

| 情况 | 规则 |
|---|---|
| lease 过期 | 拒绝执行，Proposal 保持 approved，允许重新确认（重新申请 lease） |
| Cloud 不可用 / 超时 | **fail-closed 拒绝执行**，不给「离线放行」后门 |
| Grant 已撤销 | 签发失败；Desktop 收到拒绝后同步失效该提案 + 更新本地快照 |
| Device 断线 | 同 Cloud 不可用；重连后按 hello_ok 全量同步 |
| 重复确认 | 同一 proposal 已有 lease → 复用或拒绝，绝不签第二张可执行 lease；成功后 `replayed` |
| lease 重复消费 | `lease_id` 单进程内一次性；Cloud 侧记录签发但不作为 exactly-once 承诺 |
| 事务超时 | lease 到期即作废；事务已开始则仍是本地线性化点（需明确「lease 覆盖到 COMMIT」） |
| 旧 epoch lease | Cloud 校验 epoch 精确匹配，旧 lease 拒签/拒用 |
| Desktop 时钟偏差 | lease 用服务端签发时间 + 短 TTL，按本地单调时钟估算剩余，预留偏差余量 |

### 受影响源文件（预计，5.3B 任务书再细化）

- Cloud：`src/mcp-http/`（新 lease 端点与 scope）、`src/mcp-oauth/`（grant/epoch 校验）、`src/link/`（拒绝通知与 syncLag）、`src/db/`（如需 lease 审计表则加 migration）；
- Desktop：`src/main/application/remote-write/`（confirm 执行前 lease 校验）、`src/main/remote/`（lease client、错误映射）、`src/shared/contracts/`（新契约）、`src/renderer`（等待/失败态文案）；
- 测试：新增 lease 过期/撤销/离线/重复确认的集成与 E2E，重跑 5.1A.1 / 5.2 / 5.2.1 的全套回归。

**本轮没有实施 B**，所以 `GRANT REVOCATION RACE` 不能标记为 VERIFIED。

---

## 16. 测试构建安全

| 构建 | 屏障符号 |
|---|---|
| Cloud 测试副本（`npm run build`） | `test_revoke_barrier_released` = **1**（仅测试副本，默认环境变量不启用） |
| Cloud 正式产物（原始工作区 `dist/`） | 无该模块、无该环境变量 |
| Desktop 测试构建 | `revokeTxBarrier` = **2**（默认 `BREWPHASE_REVOKE_TX_HOLD` 不设置时不触发） |
| Desktop 正式构建（原始工作区） | `revokeTxBarrier` / `BREWPHASE_REVOKE_TX_HOLD` = **0** |

两个屏障都只延迟事件/钉住线程，不伪造 Grant 状态、不伪造 ACK、不修改产品授权判断，
也没有新增远程控制接口。

---

## 17. 清理结果

```text
Staging Write Gate：已关闭（新实例 gw_bee333a3，Kill Switch=1）
tools/list → ['get_write_status']；create_record → -32602 not found
Desktop：已停止（9497 释放）
Cloud：已停止（3001 释放，曾有一次 SIGTERM 未及时退出，已 kill -9 复核）
PostgreSQL：容器 bp53a-pg 已删除
测试 User / Grant / Session / Refresh Token / Device Token / 私钥：随容器与 userData 删除
临时 SQLite / userData / 传输屏障 / 事务屏障 / 一次性目录：已删除
端口：3001 / 9497 / 54330 均无监听
容器：运行中 0；两个历史已退出容器未触碰
脱敏证据：/tmp/bp53a-evidence/（17 个文件，已校验无 JWT）
Production：GET https://api.phase.commitbrew.com/health → 200
```

工作区仍 HEAD `396a8817`、97 项（本轮只新增本报告），零 commit / 零 push。

---

## 18. Production 隔离

未部署、未改生产配置、未读生产 Secret；唯一出网是只读 `/health` → 200。
所有撤销都是本地 Staging 的 `POST /mcp/grants/:id/revoke`，Grant 与 Device 均为一次性测试数据。

---

## 19. FAIL / BLOCKED / NOT RUN

| 项 | 状态 | 说明 |
|---|---|---|
| 场景 A / B / D / E / F | ✅ | 真实 Cloud + 真实 WSS + 真实 Desktop + 真实 SQLite |
| 场景 C-3 近同时 | ⛔ NOT RUN | 无法用本机毫秒级事件可靠构造确定性顺序，未用随机重试凑数据 |
| 场景 C-4 / C-5 | ⛔ 结构不可达 | 同函数同步处理，无事件持久化中间态；单主线程无 DB 写锁竞争 |
| 场景 E 真实乱序帧注入 | ⛔ NOT RUN | 无测试专用事件入口；只做了真实「重复 revoke」+ 源码 epoch 判定审计 |
| 离线 + 二次确认组合 | ⛔ NOT RUN | 由 §11 的源码事实推出风险，未真实执行；列入 5.3B 必测 |
| 竞态修复 | ⛔ 未实施 | 本阶段目标是审计 + 复现 + 架构决策；方案 B 待 P2-B2B-5.3B |

### 19.1 一处作废的尝试

第一次场景 F 运行时，撤销脚本用了相对路径 `revoke.mjs`，在错误的工作目录下执行失败
（`Cannot find module`）；屏障被释放、事务正常提交，但**那次没有发生撤销**，数据不作为 F 的证据。
修正为 `cd /tmp/bp53a/tools` 后重做，才有 §8 的 F2 时间线与结论。
