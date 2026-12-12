# P2-B2B-5.3C.2 — True Offline Semantics & Renderer Integration Closure

**终态：`P2-B2B-5.3C PARTIAL`（9 项 VERIFIED + 1 项有条件成立，与 5.3C.1 相同）+ 本轮新增全部 VERIFIED→ 维持 PARTIAL 的唯一原因是 #9**

```text
F1 ROOT CAUSE: RESOLVED（GRANT_REVOKED 实为「上下文未就绪」被折叠映射；已按原因拆分拒绝码）
OFFLINE E2E（真隔离）:
  F0 无 Lease 离线      PASS（DEVICE_OFFLINE；零提案/零记录/零新 Lease）
  F1 持有效 Lease 离线   PASS（剩余 6588ms 时释放 → AUTHORIZATION_UNAVAILABLE；零写入）
  F2 Lease 过期后离线   PASS（剩余 -1627ms 时释放 → 拒绝；零写入）
  F3 离线时 Cloud 重启  PASS（gw_853aa15c：启动即 draining gen10 outstanding=1，未提前 disabled）
DRAINING 在线执行已有 Lease: PASS（executed、records+1、ACK completed）
RENDERER→IPC→MAIN→CLOUD 真实链路: PASS（10/10 场景；截图 8 张）
#9 DISABLED 后不可能提交: 仍有条件成立（1s 预算 / 2s 偏差无硬约束；见 §8）
```

---

## 1. 基线和工作区保护

| 项 | 值 |
|---|---|
| 工作目录 | `/tmp/bp-audit` |
| 分支 | `audit/remote-mcp-write-idempotency` |
| HEAD | `396a8817`（开工 = 收工） |
| 开工变更 | 125 项（46 M + 79 ??；无 staged） |
| 收工变更 | 126 项（新增本报告；源码为原地修改，未新增未跟踪源文件） |
| Migration 0007 / 0008 | 均在，`_journal.json` idx 7 / 8 |
| 5.3C.1 报告 | `REMOTE_MCP_WRITE_P2B2B531_OFFLINE_UI_CLOSURE_REPORT.md`（开工前已读） |
| 主工作区 `promo/mcp-directory-submission` | 未触碰 |
| commit / push / Production 部署 | 0 / 0 / 0 |
| 历史容器 | 未删除（`brewphase-cloud-pg`、`brewphase-cloud-test-pg2` 保持 Exited） |

本轮未 reset / clean / stash / 覆盖任何既有变更；所有改动为在既有未提交工作区上的**原地编辑**。

### 1.1 本轮代码改动（3 产品文件 + 8 测试文件）

| 端 | 文件 | 性质 |
|---|---|---|
| Desktop | `src/main/remote/remote-write-guard.ts` | guard 由 `boolean` 改为**结构化原因**（6 种） |
| Desktop | `src/main/application/remote-write/remote-write-service.ts` | 两处 guard 调用按原因分流：`context_not_ready → AUTHORIZATION_UNAVAILABLE`，其余维持 `GRANT_REVOKED` |
| Desktop | `src/main/index.ts`、`src/main/remote/remote-service.ts` | 类型贯通（`RemoteWriteGuardResult`） |
| Desktop 测试 | `tests/unit/remote-write-guard.test.ts`（9 例改断言）<br>`tests/integration/remote-write-service.test.ts`（+2 例：7b / 28b）<br>`remote-write-policy-link / -invalidation / -migration22-recovery / outcome-unknown-duplicates / unit/-db-failure`（桩类型） | 锁定新语义 |

Cloud 源码本轮**零改动**（只构建、只跑测试）。

---

## 2. F1 `GRANT_REVOKED` 根因（先查后测）

### 2.1 真实调用链

```text
harness: remote.disable()                    （5.3C.1 用法；断开 WSS）
  → remote-service.disable()
      → resetConnectionState()               （remote-service.ts:984「断线清理清单」）
          → resetGrantContext(grants)        → grants.ready = false（grant-context.ts:150）
          → revokedContexts.clear()
          → writePolicy = UNKNOWN_WRITE_POLICY
  → [after_lease 屏障释放] → confirm(proposalId, lease)
      → 状态分流：pending_approval
      → policyRefusal()                      ← 5.3C.1 里 policy 被 dev seed 覆盖为 known:true，放行
      → grantGuard(row.grantId)              ← evaluateRemoteWriteGuard：step2 !grants.ready → false
      → expireProposal() + refuseDecision('GRANT_REVOKED',
            'this grant is no longer valid')  （remote-write-service.ts:922-928）
```

**结论：`GRANT_REVOKED` 由 Desktop 主进程的本地 guard 产生，不是 Cloud API、不是 Kill Switch、grant 并未被撤销。**
真实语义是「WSS 断开后授权上下文表未就绪 → **无法确认**授权状态」，被折叠映射成「已撤销」。
8ms 级返回、proposal 落 `expired`（只有该分支会 expire）与 lease 从未进入 `leaseRefusal`（否则 proposal 不会是 expired）三项互相印证。

### 2.2 任务书九问的逐项回答

| # | 问题 | 答案 |
|---|---|---|
| 1 | 原始错误码 | `{kind:'refused', code:'GRANT_REVOKED', message:'this grant is no longer valid'}` |
| 2 | 产生在哪一层 | Desktop 主进程 `RemoteWriteService.confirm()` 的 `grantGuard` 分支（:922-928） |
| 3 | 是否 Cloud API 返回 | **否**。Cloud 只在该链路里签发了 Lease；拒绝完全在本地 |
| 4 | 是否来自本地 Grant 状态 | 是——但不是「撤销集合」，而是**上下文表就绪标志** `grants.ready=false` |
| 5 | 设备状态 / epoch / Kill Switch？ | 都不是。Kill Switch 不触达 Desktop；lease 未校验；epoch 源未被使用 |
| 6 | PG 里 Grant/Lease | grant 仍 `active`（Kill Switch 不改 grant）；lease `issued`（后因 ACK 丢失物化 `expired`） |
| 7 | Desktop SQLite Proposal | `expired`（由 :923 的 `expireProposal` 写入，是该分支独有行为） |
| 8 | 本地 Lease 是否仍有效 | 有效（未到期）——但**从未被校验**（`leaseRefusal` 在 guard 之后） |
| 9 | 是否存在错误码折叠映射 | **存在**。`!grantGuard()` 的所有原因（未就绪/未绑定用户/映射缺失/真撤销）统一折叠为 `GRANT_REVOKED`（:922-928 与 :996-999 两处） |

### 2.3 修复（最小、fail-closed 不变）

- `evaluateRemoteWriteGuard` 返回 `{ok:true} | {ok:false, reason}`，reason ∈ `invalid_input | context_not_ready | no_bound_user | grant_not_installed | user_mismatch | revoked`；
- confirm 两处按原因分流：
  - `context_not_ready` → **`AUTHORIZATION_UNAVAILABLE`**（「授权状态无法确认」），approve 阶段**不改提案状态**（与 `policyRefusal` 的既有纪律一致：瞬时断线重连后仍可确认）；
  - 其余（真实撤销证据）→ 维持 `GRANT_REVOKED` + `expireProposal`；
  - execute 阶段 `context_not_ready` 落库 `EXECUTION_FAILED`（`last_error_code` CHECK 不含 `AUTHORIZATION_UNAVAILABLE`，与 5.3B.1 的 `LEASE_EXPIRED` 同模式：库内稳定码、对外精确码）。
- 未把任何拒绝码映射成 `LEASE_EXPIRED` / `WRITE_DISABLED`；拒绝行为（fail-closed）与拦截位置完全不变，仅修正**准确性**。

新增锁定用例：`7b`（approve 阶段 → `AUTHORIZATION_UNAVAILABLE`、提案保持 `pending_approval`、零写入）、`28b`（execute 阶段 → 对外 `AUTHORIZATION_UNAVAILABLE`、库内 `EXECUTION_FAILED`、零写入）。

---

## 3. 冻结后的 DRAINING / Lease 语义（本轮冻结）

1. **DRAINING 停发新 Lease、不撤销已签发 Lease**；已签发 Lease 在**授权上下文就绪（在线）**时可执行。本轮新增正向证据：`DRAINING-ONLINE-EXECUTE`（gen16、outstanding=1 时释放屏障 → `executed`、records 1→2、ACK `completed`、随后 `disabled`）。
2. **完全离线（WSS + HTTPS + 已建立连接全部切断）时，Desktop fail-closed 拒绝执行已签发 Lease。这是「在线执行约束」，不是 Cloud 实时查询**：
   - 拒绝理由来自**本地连接态快照**（`grants.ready=false` / `writePolicy=unknown`），不依赖任何离线不可得的 Cloud 响应；
   - 拒绝码 `AUTHORIZATION_UNAVAILABLE`（无法确认），**不是** `GRANT_REVOKED`（无撤销证据）、**不是** `LEASE_EXPIRED`（lease 可能仍在有效期内，F1 实测剩余 6588ms）、**不是** `WRITE_DISABLED`（不由 Kill Switch 决定）。
3. 因此本实现的准确表述是「**已有 Lease 可在线执行（含 DRAINING 期间）；完全离线不可执行**」。5.3C.1 中「离线靠更早的 guard 拒绝」的观察成立，但当时贴的标签（GRANT_REVOKED /「更强 fail-closed」）在语义上是错的，本轮修正。

---

## 4. F0–F3 双链路真离线 E2E

### 4.1 隔离方法（可验证、不动主机网络）

```text
Desktop(:任意) ──HTTPS/WSS──▶ 隔离代理 127.0.0.1:3011 ──▶ Cloud 127.0.0.1:3001
                                    │ 控制口 :3012（cut / uncut / hold / inject / log）
测试控制面 + PostgreSQL(54329) ─────┴──▶ 直连，不经代理（Desktop 失联期间仍可激活 Kill Switch / 查库）
```

- **cut**：销毁**全部已建立** socket（HTTP keep-alive + 已升级 WSS）+ 拒绝新连接（ECONNRESET，等价拔网线；不是返回 5xx）。首版只拦新请求，F0 立即抓到「write 仍到达 Desktop」，已修（见 §10-1）。
- **hold**：把 `/device/leases` 的响应在**转发上游后缓冲**，release 时只投递缓冲——隔离状态下释放不需要再触碰上游。
- **反代同构**：Cloud `BASE_URL=http://127.0.0.1:3011`、私听 3001；代理改写 Host→`3011`、Origin 原样透传。这样 `lease.issuer`（=BASE_URL）与 Desktop `cloudBaseUrl` 逐字符一致，生产同构（Cloud 在反代公网口后）。
- **测试副本披露**（仓库源码与正式产物均未改）：
  - Desktop：`/tmp/bp532c/app-test` = `out/` 副本注入 `after_lease` 屏障（`BREWPHASE_TEST_BARRIER=1` 时写 `.hit` 并等 `.release` 文件）；正式 `out/main/index.js` 屏障符号 **0**（§9）。
  - Cloud：`/tmp/bp532c/cloud-dist` = `dist/` 副本把 `LEASE_TTL_MS` 8000 → 60000，**仅 F3 使用**（用于覆盖 kill/restart 动作耗时；8s TTL 下 TaskStop 延迟会超过窗口，见 §10-3）。仓库 `dist/` 仍为 8000。

### 4.2 F0 — 申请 Lease 前完全离线（PASS）

```text
基线：records 1 · proposals 3 · leaseRows 2
cut → linkState: online → backoff（proxy: blocked_wss 记录）
MCP create_record（测试侧直连 3001）→ {"error":{"code":"DEVICE_OFFLINE",...retryable:true}}
records 1 → 1；proposals 3 → 3；leaseRows 2 → 2（零新 Lease）
uncut → 重连 online
```

`DEVICE_OFFLINE` 来自 Cloud 的分发层（`link_dispatch_no_device`），请求未到达 Desktop，故无提案、无 Lease、无写入。
**旧入口审计**：`/device/leases` 仅 `mcp-leases/routes.ts:29` 一个签发入口；Desktop 侧唯一执行入口 `IPC.remoteWriteConfirm → confirmWriteWithLease → confirm()`，`execute` 仅在 `confirm` 内（:1043）被调用，无旁路。

### 4.3 F1 — 持有效 Lease 后完全离线（PASS）

```text
04_after_lease_barrier : hit=true；lease issued，剩余 7689ms
cut                    : linkState → backoff
kill activate          : draining generation=4 outstanding=1
08_barrier_released    : 剩余 6588ms（Lease 仍有效）——纯本地文件操作
09_offline_confirm     : refused / AUTHORIZATION_UNAVAILABLE
                         "the remote write policy could not be confirmed (link not connected or policy not synced); nothing was executed"
10_local_reconcile     : records 1→1；proposal=pending_approval（未误标）；PG lease=issued（ACK 因断网未达）
11_final_control       : disabled generation=4（drained_at 已写）；lease=expired
12_reconnected         : Desktop IPC 读到 disabled / generation=4
```

### 4.4 F2 — Lease 到期后完全离线（PASS，附语义说明）

```text
04 barrier hit：issued，剩余 7670ms
cut → draining generation=6 outstanding=1
08 lease_expired_offline：剩余 -1627ms（已过期）
09 释放（离线）→ refused / AUTHORIZATION_UNAVAILABLE
10 records 1→1；proposal=pending_approval
11 final：disabled generation=6；lease=expired
```

**如实记录**：离线 + 过期时，拒绝发生在本地的授权上下文 guard/policy 层，**早于** Lease deadline 校验，故离线路径上 `LEASE_EXPIRED` 仍不可达（与 5.3C.1 同一事实，本轮换成精确拒绝码）。「COMMIT 前拒绝过期 Lease」的本地校验证据为：本轮 UI 场景遗留的在线过期 Lease 释放 → `LEASE_EXPIRED "execution lease has too little time left to run this write"`（业务 SQL 之前），以及 5.3B.1 D2（`beforeCommit` 100ms 边界）。

### 4.5 F3 — 离线持 Lease 时 Cloud 重启（PASS）

```text
04 barrier hit：issued，剩余 59627ms（60s 测试 TTL）
cut → draining generation=10 outstanding=1
kill -9（TaskStop 硬杀）→ 3001 无监听；PG：draining|10（状态完整保留）
重启 → instanceId gw_853aa15c（前实例 gw_435d032e）；启动日志：
   remote_write_control_ready status=draining generation=10 outstanding=1   ← 未提前 disabled
03 释放（离线，剩余 44044ms）→ refused / AUTHORIZATION_UNAVAILABLE
04 records 1→1；proposal=pending_approval
05 lease 物化 expired → control disabled generation=10（drained_at 已写）
06 uncut → 重连 online
```

本轮 F3 修复了 5.3C.1 的观测缺口：释放后的 confirm 结果**被观测到**（AUTHORIZATION_UNAVAILABLE），不再依赖 Cloud 最终状态代替 Desktop 结果。

---

## 5. Cloud 与 SQLite 对账（四个独立事实）

| 事实 | 观测 | 结论 |
|---|---|---|
| 网络 | proxy log：`cut_on{destroyedSockets:N}`、`blocked_wss/blocked_http` 持续 | 隔离生效且可审计 |
| Lease | PG `issued` → （窗口后）`expired`；F1/F2/F3 的 ACK 从未到达 | 断网不影响 Cloud 对在途的追踪 |
| 业务数据 | records 始终 = 基线（F0/F1/F2/F3 全为零增量） | 拒绝发生在事务之前 |
| 提案 | F1/F2/F3 全部停在 `pending_approval`（TTL 内），无 `succeeded`、无 `failed` 误标 | 「无法确认」不改状态 |
| 控制面 | draining(outstanding=1) → disabled 的每次落点都在 lease `expired` 之后 | drain 语义未被离线事件破坏 |

---

## 6. Renderer → IPC → Main → Cloud 真实集成证据

链路：真实 Electron 窗口 → `window.brewphase.remoteWrite.control()`（preload）→ IPC `remote-write:control` → 主进程 `fetchRemoteWriteControl`（3s 超时、401/403→unauthorized）→ 代理 → Cloud `GET /device/remote-write/status` → 面板 `data-state` / 文案。
驱动：CDP（真实窗口、真实 IPC、真实网络），每次切换 tab 重挂载以触发新一轮 `load()`；读取 `[data-testid="remote-write-control"]` 的 `data-state` 与 `innerText`。

| # | 场景 | 注入方式 | `data-state` | UI 文案要点 |
|---|---|---|---|---|
| 1 | ENABLED | 真实 `enable`（gen13） | `enabled` | "Remote write is on…" `In flight: 0` |
| 2 | DRAINING outstanding=1 | 真实 activate + 在途 Lease（gen14） | `draining` | "Waiting for in-flight operations…" **`In flight: 1`** |
| 3 | DISABLED | 真实 drain 完成（gen14） | `disabled` | "fully stopped… nothing is in flight" |
| 4 | 网络不可用 | `cut` | `unknown` | "cannot be confirmed right now… This does not mean it is stopped." + "Not connected to Cloud, or the request failed" |
| 5 | 401 | 代理注入 401 | `unknown` | + "Device authorization is no longer valid" |
| 6 | API 超时 | 代理扣留响应 6s（客户端 3s 超时） | `unknown` | + "The query timed out" |
| 7 | 字段缺失 | `{generation:99}` | `unknown` | + "Cloud returned an incomplete payload" |
| 8 | 未知状态值 | `status:"bizarre-value"` | `unknown` | + "Cloud returned an incomplete payload"（按 malformed 处理） |
| 9 | 旧 generation | 注入 `generation:0`（真实 gen15） | 不适用 | 见下 |
| 10 | 恢复连接 | `inject-clear` + 重挂载 | `enabled` | gen15、Last synced 刷新 |

**关键不变量核对**：

- API 尚未返回时**不显示 enabled**：面板初始即 `unknown`（截图 S1 前后均可验）；
- 请求失败一律 `unknown`，且 `unknown ≠ disabled`（文案明确写「这不代表已停止」）；
- `unknown` 时**保留** `syncedAtMs` 语义（"Never synced successfully" 仅在从未成功过时出现）；
- DRAINING 不显示「已完全停止」（文案为 "may still complete"）；
- DISABLED 来自**当前有效**的服务端状态（gen 与 PG `mcp_remote_write_control` 一致）；
- 场景 9 的**真实 UI 触发点不存在**：面板 `load()` 只在挂载时执行一次，生产 UI 没有「同一挂载内二次查询」的交互，`mergeControlView` 的旧代数守卫是防御性不变量。本轮以两条真实链路证据覆盖：① 真实 IPC 双查（real gen15 → 注入 stale gen0，原始响应分别为 15/0）；② 纯函数单测（`remote-write-control-view.test.ts` 8 例含旧代数用例）。**不为测试而改产品交互**。

截图：`/tmp/bp532c/logs/ui-s1-enabled.png` … `ui-s10-recovered.png`（8 张，收尾随测试资源删除；结论已固化在上表）。

---

## 7. UI 四态与 UNKNOWN 验收结论

- 四态展示与拒绝码语义一致；`unknown` 的四种原因（unavailable / unauthorized / timeout / malformed）在真实链路上全部可区分；
- `data-tone`：disabled→danger、draining/unknown→warning、enabled→无（与 §6 表一致）；
- 面板不提供任何状态变更按钮（任务书要求不新增操作入口，未破坏）；
- **判定：VERIFIED（9/10 场景经真实 UI；场景 9 非 UI 可触发，以真实 IPC + 纯函数双证）**。

---

## 8. #9 未解决的硬约束（保持「有条件成立」）

1. 1 秒执行预算（`EXECUTION_BUDGET_MS`）**不是**强制上限，只是拒绝阈值；
2. SQLite `busy_timeout = 5s`，等锁可能超过预算；
3. fsync / 磁盘 IO / 进程暂停（SIGSTOP、系统休眠）可超过任何预算；
4. **COMMIT 最大耗时尚无可证明上界**；
5. 2 秒时钟偏差（`CLOCK_SKEW_TOLERANCE_MS`）是假设，无代码级硬约束；
6. Cloud 与 Desktop 的 monotonic clock **不可直接比较**（只做同机窗口换算）。

下阶段独立安全审计的研究方向（不在本轮实施）：

1. 各自主机 monotonic clock 的正确使用边界（哪些量必须同机、哪些必须跨机）；
2. Lease 剩余时长与网络传输耗时的联合计算（签发→收到→执行→COMMIT 的端到端预算）；
3. **可持久化的 Cloud drain deadline**（把「安全窗口」从进程内推导变成库内事实）；
4. Desktop 进程暂停/恢复（SIGSTOP、休眠、调试器断点）下的 lease 语义；
5. SQLite COMMIT 的执行边界（fsync 最坏耗时、WAL 检查点、外锁竞争）；
6. 是否需要在线提交授权（commit-time online authorization）或等价协调机制。

**不建议**：给 Cloud 增加 monotonic timestamp 字段后宣称跨机时钟问题解决——跨机单调时钟没有可比原点。

---

## 9. 全量测试与真实退出码

| 命令 | 结果 | 退出码 |
|---|---|---|
| Cloud `npx vitest run` | 97 文件；**1876 passed** | **0** |
| Desktop `npx vitest run`（第 1 次，与 Cloud 并行） | 152 passed / 1 failed（`remote-user-gate.test.ts` afterEach 10s 超时）/ 1 skipped；2585 passed | **1** |
| 同文件单跑 | 17/17 | 0 |
| Desktop `npx vitest run`（第 2 次，无并行） | 152 passed / 1 skipped；**2586 passed / 6 skipped** | **0** |
| Desktop `tsc --noEmit -p tsconfig.node.json` | clean | **0** |
| Desktop `tsc --noEmit -p tsconfig.web.json` | clean | **0** |
| Cloud `tsc --noEmit` | clean | **0** |
| Cloud `npm run build` | ok | **0** |
| Desktop `electron-vite build` | ok | **0** |

用例增量：Desktop 2584 → **2586**（+2：guard 原因拆分锁定用例）；Cloud 1876 不变（本轮未改 Cloud 源码）。
5.3B.1 D2 回归（`已过期的 Lease → LEASE_EXPIRED`、`beforeCommit 抛错整笔回滚`）与 Kill Switch Cloud 测试（`mcp-leases/kill-switch.test.ts`）均包含在上述全量内，全过。

生产产物检查（原始工作区 `electron-vite build`）：

```text
grep -c 'BREWPHASE_TEST_BARRIER|txBarrier|awaitBarrier|BREWPHASE_TX_HOLD' out/main/index.js → 0
grep -c 'device/leases'                                                    out/main/index.js → 2（协议路径）
```

---

## 10. 失败、重跑与 NOT RUN

| # | 项 | 分类 | 处理 |
|---|---|---|---|
| 1 | F0 首版：`cut` 只拦新请求，已建立的 WSS 仍通，写入照常到达 Desktop（提案 3→4） | **隔离缺口（测试夹具）** | 代理改为 track `liveSockets`，cut 时全部 destroyed；重跑 F0 PASS |
| 2 | F1 首版（网络层 hold）：cut 掐断在途 acquire → `LEASE_REQUIRED`，lease 未真正「到手」 | **会话设计缺陷** | 改为**进程内 after_lease 屏障**（补丁产物副本）；重跑 F1 PASS |
| 3 | F3 首版：TaskStop 延迟（~10s）> 8s TTL，Cloud 在 kill 前自然 drain 完成（drained_at 早于 kill），无法验证「未提前 disabled」 | **时序** | 测试副本 TTL→60s；重跑 F3 PASS（启动日志直接给出 draining gen10 outstanding=1） |
| 4 | WSS upgrade 403 `origin_not_allowed`：Electron 45 发目标 Origin（:3011），Cloud 白名单只有 BASE_URL（:3001） | 环境拓扑 | 采用反代同构（BASE_URL=3011、代理改写 Host、Origin 透传） |
| 5 | `lease.issuer` 与 Desktop `cloudBaseUrl` 不一致 → `LEASE_INVALID` | 环境拓扑 | 同上（issuer=BASE_URL=3011=cloudBaseUrl） |
| 6 | UI S6 读取过早（超时场景 3s，脚本 0.95s 就读） | 测试夹具 | 改为轮询落定（≤6s）；重跑 PASS |
| 7 | UI S2 释放顺序错：只放了代理 hold，未写 Desktop 屏障 release 文件，confirm 挂起、lease 自然过期 | 测试夹具 | 补写 `.release`；遗留的过期 lease 成为**在线 LEASE_EXPIRED** 的额外证据 |
| 8 | Desktop 全量首跑 1 failed（teardown 超时，与 Cloud 全量并行） | 环境负载 | 单跑 17/17；无并行重跑 2586 全过；两次都保留 |
| 9 | fixture 首版 `decrypt-failed`：safeStorage 条目按 app 身份区分，fixture 的 `app.name` 与 Desktop 不一致 | 测试夹具 | fixture package.json name 对齐 `brewphase-desktop`；跨进程解密探针验证后重跑 |

**NOT RUN / 不可达（如实列出）**：
- F2「离线 + 过期」的 `LEASE_EXPIRED` 分支：被更早的授权上下文拒绝覆盖，不可达（非缺陷，语义已冻结，§3）；
- UI 场景 9 的「同一挂载内二次 load」：生产 UI 无此交互，防御性不变量，仅纯函数 + 真实 IPC 覆盖（§6）；
- #9 的 fsync 最坏耗时与时钟偏差实测：属独立安全审计（§8）。

---

## 11. 修正后的 5.3C 验收矩阵

| # | 项 | 5.3C.1 | **5.3C.2** | 依据 |
|---|---|---|---|---|
| 1 | 停止签发 | VERIFIED | **VERIFIED** | 5.3C A/B/C/D/E/H/I（本轮无回归） |
| 2 | 已签发 Lease 全量追踪 | VERIFIED | **VERIFIED** | 5.3C H（API==DB）+ 本轮 F1/F2/F3 outstanding=1 ↔ PG issued 逐次一致 |
| 3 | 离线设备 | VERIFIED（`remote.disable()`） | **VERIFIED（真隔离）** | F0/F1/F2/F3：socket 级隔离 + 零写入 + 四个独立事实对账 |
| 4 | ACK 丢失不提前完成 drain | VERIFIED | **VERIFIED** | 5.3C E + 本轮 F1/F2/F3：ACK 全部因断网丢失，lease 保持 issued 至物化 expired，drain 未提前完成 |
| 5 | Cloud 重启状态恢复 | VERIFIED | **VERIFIED** | 5.3C G + 本轮 F3（`gw_853aa15c` 启动即 draining gen10 outstanding=1） |
| 6 | 与签发无未协调竞争 | VERIFIED | **VERIFIED** | 5.3C H（本轮 control 行锁未改） |
| 7 | 与 Grant Revoke 并发 | VERIFIED | **VERIFIED** | 5.3C I（本轮未改该路径） |
| 8 | DISABLED 只在排空后 | VERIFIED | **VERIFIED** | 5.3C A/B/C/D/E/G/I + 本轮 F1/F2/F3/DRAINING-ONLINE 每次 disabled 均在 outstanding=0 之后 |
| 9 | DISABLED 后不可能提交 | 有条件成立 | **有条件成立（保持）** | §8：1s 预算/2s 偏差/fsync/进程暂停均无硬约束；不计入 VERIFIED |
| 10 | UI 三态/四态准确 | VERIFIED（仅纯函数+接线） | **VERIFIED（真实 Renderer 集成）** | §6 十场景 + 8 张截图 + 真实 IPC；场景 9 限制已披露 |

**统计：VERIFIED 9、有条件成立 1（不计入）、PARTIAL 0、BLOCKED 0、NOT RUN 0（矩阵内）。**

**整体仍为 `P2-B2B-5.3C PARTIAL`**：与 5.3C.1 的判定相同，但 PARTIAL 的**内容已全部更换**——5.3C.1 遗留的 F 系列与 UI 缺口本轮全部闭合，剩下唯一未升级项是 #9（独立安全审计范畴）。

---

## 12. 收尾核验

| 项 | 结果 |
|---|---|
| Kill Switch（关 Gate） | 收尾时 control = `disabled`（gen16；写门关闭，`WRITE_DISABLED` 已实测） |
| 本轮容器 | `brewphase-audit-532-pg` 已删；历史容器未动 |
| 本轮凭证 | `/tmp/bp532c`（staging.env / client.json / 测试副本）整体删除 |
| 端口核验 | 3001 / 3011 / 3012 / 9497 / 54329 全空 |
| Production `/health` | `GET https://api.phase.commitbrew.com/health` → 200（只读） |
| 最终 HEAD / 分支 | `396a8817` / `audit/remote-mcp-write-idempotency` |
| 变更数量 | 126 项（新增本报告；未提交） |
| commit / push / Production 部署 | 0 / 0 / 0 |
