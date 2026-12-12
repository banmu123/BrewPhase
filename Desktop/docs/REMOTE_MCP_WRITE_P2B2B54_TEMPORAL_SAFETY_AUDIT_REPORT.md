# P2-B2B-5.4 — Lease Temporal Safety & Commit-Time Authorization Audit

**终态：`#9 NOT PROVEN / FALSIFIED（严重安全发现）`**

```text
核心命题（5.4 原文）:
  「Cloud 将 Kill Switch 标记为 DISABLED 后，不存在任何此前已经获得授权、
    但仍可能在未来完成 SQLite COMMIT 的 Desktop 执行路径。」

结论: 已被真实实验证伪（非理论推演）。
  SIGSTOP 冻结 Desktop 于 beforeCommit 已通过、SQLite 事务未 COMMIT 的位置，
  Cloud 真实进入 DISABLED 之后 SIGCONT，旧路径**继续完成了 COMMIT**：
  records 1 → 2，提案 succeeded，entity_id 一致。
  该 COMMIT 发生在 DISABLED 之后 265ms（SIGCONT 后 265ms；drained_at 后 663ms）。

因此:
  #9 不得标记 VERIFIED；当前 DISABLED 语义 = CONDITIONALLY VALID
  （仅在「Desktop 暂停/执行时长有上界」的假设下成立，而该上界当前无强制手段）。
```

**这不是测试抖动**：时间线、双侧证据、独立连接读一致；且 5.3D 的 G 用例已证明
COMMIT 是唯一不可原子化的边界。本轮的贡献是把「理论窗口」变成**实测的迟到提交**。

---

## 1. 审计基线与工作区保护

| 项 | 值 |
|---|---|
| 工作区 | `/tmp/bp-audit`（唯一操作目录） |
| 分支 / HEAD | `audit/remote-mcp-write-idempotency` / `396a8817` |
| 开工变更 | 127 项 |
| 收工变更 | 128 项（新增本报告；**源码 / Migration / 构建配置 / 正式产物零改动**） |
| 历史报告 | 5.3B.1 / 5.3C / 5.3C.1 / 5.3C.2 / 5.3D 五份在开工前读取 |
| Migration | 0007 / 0008 |
| 主工作区 | `promo/mcp-directory-submission` 未触碰 |
| 正式产物屏障 | `BREWPHASE_STOP_POINT` = **0**（只存在于 `/tmp/bp54/app-test` 副本） |
| commit / push / Production 写 | 0 / 0 / 0（Production 仅 `/health` 只读 GET） |

**拓扑**：本阶段为**直连**（Cloud `BASE_URL=http://127.0.0.1:3001`，Desktop `cloudOrigin` 同值），
不经代理——排除代理对时间线的任何影响。Cloud 使用仓库 `dist`（TTL 8s，未做任何 TTL/grace 放大）。

---

## 2. Lease 完整时间模型（代码实读，非引用旧报告）

### 2.1 Cloud 侧

| 量 | 来源 | 持久化 | 说明 |
|---|---|---|---|
| `issued_at_ms` / `expires_at_ms` | `issueLease` 用 `Date.now()` 写入 | 是（`mcp_execution_leases`） | TTL 8_000ms |
| Lease 判死 | `expires_at_ms + DRAIN_GRACE_MS <= now`（`isLeaseDead`） | — | `DRAIN_GRACE_MS = EXECUTION_BUDGET_MS(1000) + CLOCK_SKEW_TOLERANCE_MS(2000) = 3000` |
| `countOutstanding` | 同一谓词 `expires_at+3000 > now` | — | 与判死共用，避免两套边界 |
| `drainGrant` | 同一谓词 | — | revoke 的三态推进 |
| Kill Switch `activated_at_ms` / `drained_at_ms` | `activateKillSwitch` / `settleControl` 写 | 是（`mcp_remote_write_control`） | `disabled` 仅当 `draining` 且 `outstanding=0` |
| 物化「expired」 | `sweepExpired`（60s 周期 + 每次 device status） | 是 | 物化不等于安全性，只是状态维护 |

**时间源**：全部是**应用进程的墙上时钟** `Date.now()`（`now` 可注入，仅测试用）。PostgreSQL 只存
毫秒整数，**不参与时间判定**（没有 `now()` 比较）；因此「PG 时间与 Cloud 进程时间是否一致」在判定路径上
**不存在**——判定完全依赖 Cloud 进程的墙钟。这一点的代价是：Cloud 进程时钟回拨/前跳会直接改变
判死时刻（见 §4）。

### 2.2 Desktop 侧

| 量 | 来源 | 说明 |
|---|---|---|
| Lease 接收 | `confirmWriteWithLease` 内 `await client.acquire()` | payload **只在内存** |
| 剩余时长 | `remaining = lease.expires_at_ms - Date.now()`（**墙上时钟**做一次换算） | 仍是跨机比较：Cloud 写入的绝对毫秒 vs Desktop 墙钟 |
| 本地 deadline | `activeLeaseDeadlineMono = performance.now() + remaining` | **单调时钟**；之后只用它，系统改时间不再影响 |
| 业务 SQL 前校验 | `performance.now() >= activeLeaseDeadlineMono` → `LeaseExpiredError` | 同步，无 await |
| COMMIT 前校验 | `performance.now() + 100 >= deadline` → 抛错回滚 | `LEASE_COMMIT_MARGIN_MS=100` |
| 重启 | 内存 lease 丢失 | 旧 Lease payload 不复活（5.3D A/B 实证） |

**时钟 API（目标平台）**：Electron 主进程 Node 的 `performance.now()`。
macOS 上为 `mach_absolute_time`（**不含休眠时间**：系统 sleep 期间不前进）；
Windows 上为 QPC（`QueryPerformanceCounter`，通常包含休眠，但**依赖平台/硬件**）。
**不能假设两者对 sleep/hibernate 的行为一致**——本轮只在 macOS 实测（见 §6）。

### 2.3 现有安全窗口的真实结构

```text
Desktop:    beforeCommit（monotonic: now+100ms < deadline）
                ↓  ← 此处到 COMMIT 之间【无任何再校验】
SQLite:     COMMIT（WAL 模式，synchronous=NORMAL → 提交不逐次 fsync）
Cloud:      判死 = expires_at + 3000（1s 执行预算 + 2s 时钟偏差）
```

窗口成立的前提是：**「beforeCommit 通过 → COMMIT 完成」的耗时 ≤ 100ms + 1s 预算 + 2s 偏差**。
本阶段的任务就是检验这个前提是否被强制——答案见 §5。

---

## 3. beforeCommit 到 SQLite COMMIT 的真实路径

```
runClaimedWriteOperation(db, req, execute, beforeCommit)      // db.transaction(..., {behavior:'immediate'})
  better-sqlite3: BEGIN IMMEDIATE                             // 写锁取得（busy_timeout=5000 只作用于此处等锁）
  → claimForExecution（条件 UPDATE → executing）
  → execute(scoped)：performance.now() >= deadline 检查 → 业务 SQL（插入 records 等）
  → markSucceeded（同一事务内 UPDATE → succeeded）
  → beforeCommit()：performance.now()+100 >= deadline 检查
  → 事务回调 return  ← 【测试屏障 F 在此；SIGSTOP 点】
  better-sqlite3: COMMIT                                      // WAL 追加 + （NORMAL 下不强制 fsync）
```

**关键事实**：`beforeCommit` 返回后到 `COMMIT` 之间**只有一次函数返回**，没有任何
`await`、没有重新读取 lease、没有重新读取 Cloud 状态。一旦进程恢复（SIGCONT），
执行路径**不会重新评估**授权是否仍然有效——它只是继续返回并提交。

`busy_timeout(5000)` **不覆盖** COMMIT 本身：它只影响 `BEGIN IMMEDIATE` 与写语句在遇到
其他连接持锁时的排队；本路径已在事务内持锁，所以 5s 与「COMMIT 耗时」无关。

`synchronous=NORMAL` + WAL：每次 COMMIT **不**执行 fsync（只在 checkpoint/关闭时同步）——
所以「COMMIT 返回」比「落盘持久」更早；本审计中的迟到提交是**逻辑提交**（其他连接可见），
与磁盘持久性是两个问题（§7）。

---

## 4. 跨设备时间协议的重评估

| 问题 | 结论 |
|---|---|
| Cloud 签发 → Desktop 收到 | 走 HTTPS；剩余时长按 **Desktop 墙钟**与 Cloud 写入的绝对毫秒相减 |
| 网络传输延迟 | 消耗剩余时长（保守方向），**不构成安全风险**（只会让 Desktop 更早放弃） |
| Desktop monotonic deadline | 只防「用户改系统时间」，**不防进程暂停**（暂停期间 monotonic 不前进——这正是漏洞的另一面：暂停期间「时间感」停止，恢复后本地认为还很宽裕） |
| Cloud 墙钟判死 | 进程时钟回拨 → 判死推迟（更保守）；前跳 → 判死提前（**更危险**：DB 里 drain 完成而 Desktop 仍持有效 deadline） |
| OS sleep / hibernate | macOS `mach_absolute_time` 不计休眠 → 恢复后 Desktop deadline 仍然「有效」，而 Cloud 墙钟已走完窗口（**与 SIGSTOP 同构**） |
| Cloud 重启 | 判死/物化全部基于 PG 的毫秒整数，重启后一致（5.3D C2 实证） |
| Desktop 重启 | lease 丢失（5.3D A/B 实证），旧 payload 不复活 |
| Cloud 多实例 | 判定是「墙钟 + PG 行」，多实例共享同一 PG；只要各实例时钟偏差在假设内即一致——**假设未监测** |

**结论**：跨机 monotonic 数值不可比，这一点在本设计中**已被正确绕开**（Desktop 只用同机单调差），
真正缺的不是「再加一个 Cloud monotonic 字段」，而是**「beforeCommit 之后的执行时长上界」**。
本审计证明该上界**不存在强制手段**。

---

## 5. 核心证伪实验：SIGSTOP 跨越 DISABLED（**FALSIFIED**）

### 5.1 构造

- 真实 Electron Desktop（测试副本，仅注入 F 屏障）+ 真实 SQLite（WAL）+ 真实 Cloud + PG。
- 屏障位置由代码保证：`beforeCommit?.()` 已返回（monotonic 校验已通过）、业务 SQL 已执行、
  `markSucceeded` 已执行、事务**未 COMMIT**。
- 进程控制：`lsof -t -iTCP:9497` 取主进程 PID → `kill -9` 不用于此实验，改用 `SIGSTOP`/`SIGCONT`。

### 5.2 实测时间线（全部为真实毫秒，来自日志与 PG）

```text
1797045528398   beforeCommit 已通过（屏障命中；提案 approved；独立连接 records=1，看不到新行）
1797045528533   SIGSTOP 主进程（osPid 660）
                ↓  冻结期间：CDP 完全无响应约 5 分钟（见 §5.3 关于 frozen_check 的说明）
1797045536382   Lease expires_at（8s TTL）
1797045851499   Cloud control drained_at_ms（DISABLED 落库）
1797045852093   审计观察点读到 status=disabled / generation=4 / outstanding=0
                ↓  独立 SQLite 连接：records 仍 =1，提案仍 =approved（事务未提交）
1797045852162   SIGCONT
1797045852427   确认返回 kind=executed（COMMIT 完成，其他连接可见 records=2）
```

**结果**：`records 1 → 2`；提案 `approved → succeeded`；`entity_id` 一致；
租约终态 `expired`（8s TTL 早已过期，`result` 为空）。**COMMIT 发生在 DISABLED 之后 663ms。**

### 5.3 关于「进程确实被暂停」的证据与一个假阴性

- 直接证据：SIGSTOP 后 CDP 请求挂起约 5 分钟（`/json/list` 的 fetch 直到 undici 超时才失败），
  这**只可能**发生在主进程被冻结时（该进程同时是 CDP 服务与事务持有者，PID 一致：spawn=660，lsof=660）。
- **留档**：脚本的 `frozen_check` 打印 `false`，因为我的判定只匹配 "timeout"，而实际是
  fetch 层超时以另一个消息失败。**该字段是假阴性，不作为证据**；真正的证据是 5 分钟无响应 +
  独立连接在冻结期间看不到未提交事务。
- 这也解释了时间线里 `activate` 比 SIGSTOP 晚 5 分钟：脚本卡在被冻结的 CDP 调用上，
  直到超时才继续。**暂停时长因此远超窗口（约 5.4 分钟），证伪更强。**

### 5.4 为什么这不是「重试」或「新授权」

- 恢复后**没有**重新 acquire、没有新的 confirm、没有新的 lease——是**同一个未提交事务**继续返回。
- 决策 `executed` 的 entity_id 与冻结前事务内生成的业务行 id 一致；
  该行 `created_at=1797045528395`（**事务内插入时刻**，即冻结前），
  但它的**可见性**直到 SIGCONT 后才出现——这正是「写已发生、提交跨窗口」的直接证据。
- 备注：`created_at` 是业务插入时的墙钟，**不能**用作提交时间；提交时间以
  「独立连接何时第一次看到该行」为准（本实验：SIGCONT 之后）。

### 5.5 变体覆盖

| 变体 | 状态 | 说明 |
|---|---|---|
| B：跨完整 `expires_at + 3s`（到 DISABLED） | **VERIFIED（即本轮主实验）** | 见 §5.2 |
| A：仅跨 `expires_at`、未到 grace | 未单独跑 | 主实验已跨过更晚的边界；A 是其真子集（若 B 可提交，A 必可） |
| C：真实 sleep/hibernate | **NOT RUN** | 无法在审计环境安全触发主机休眠；SIGSTOP 是**更强**构造（休眠若不推进 monotonic，结果同构） |
| D：Windows | **NOT RUN** | 仅 macOS 实测；Windows QPC 对休眠的行为不同，需单独验证 |
| E：冻结期间 Cloud 重启 | **NOT RUN** | 5.3D C2/C4 已证 PG 状态恢复；冻结下的组合未跑 |
| F：Revoke + Kill Switch 并发 | **NOT RUN（本阶段）** | 5.3D C5 已覆盖并发终态；未与 SIGSTOP 组合 |

---

## 6. sleep / hibernate 可执行场景（分析，非实测）

macOS `mach_absolute_time` 在系统睡眠期间**不前进**。若用户在 `beforeCommit` 通过后合盖睡眠：
- Cloud 墙钟继续走 → lease 过期 → drain 完成 → DISABLED；
- Desktop 恢复后 monotonic 只前进了「清醒时间」，`deadline` 仍然有效 → 继续 COMMIT。
**与 SIGSTOP 完全同构**，且这是**普通用户操作**（合盖），不是人为攻击。
Windows QPC 通常在睡眠期间继续计数（取决于平台），因此更接近「暂停期间时间照走」→ 恢复后会
在业务 SQL 前/COMMIT 前**因 deadline 过期而拒绝**；但**尚无实测**，列为 NOT RUN。
**结论**：至少 macOS 上，「合盖跨窗口提交」是可复现的产品级场景，而不是极端假设。

---

## 7. SQLite COMMIT / fsync 安全边界

| 项 | 实测/结论 |
|---|---|
| journal_mode | WAL（`client.ts:27`） |
| synchronous | **NORMAL** —— 每次 COMMIT **不** fsync；持久化推迟到 checkpoint |
| busy_timeout | 5000ms，只作用于等锁；本路径已持写锁，不覆盖 COMMIT |
| COMMIT 调用 | better-sqlite3 同步返回；无独立可观测耗时埋点 |
| 可实测延迟范围 | 本实验：屏障 → SIGSTOP 135ms；SIGCONT → decision 265ms（含 ACK 发起，不含网络） |
| 可强制的时间上限 | **无**。没有看门狗、没有 COMMIT 超时、没有 worker 隔离 |
| 不可证明的最坏耗时 | fsync/checkpoint、磁盘 IO 阻塞、VM 暂停、SIGSTOP、休眠——**全部无上界** |
| 慢 I/O 注入 | **NOT RUN**：不改配置无法注入 fsync 延迟；且 NORMAL 模式下 COMMIT 不含 fsync，注入点不适用 |

**结论**：不能给出「COMMIT 最大耗时」的数学上界；也不能用本轮的 265ms 观测值代替。
本实验证明的是**存在无界暂停窗口**（SIGSTOP/~5 分钟），而不是「COMMIT 一定很快」。

---

## 8. Cloud 重启与 Lease 过期恢复

- 判死/物化/控制状态全部在 PG，重启后一致（5.3D C2：`gw_93dde26d → gw_414c8955`，启动即 draining/outstanding 恢复）。
- 本轮主实验的 lease 在冻结期间自然过期（`expires_at=1797045536382`），Cloud 按同一谓词
  `outstanding → 0 → disabled`；**租约过期并不阻止 Desktop 恢复后继续提交**（正是证伪点）。
- 迟到完成后 Desktop 发 ACK → Cloud 对 `expired` 终态幂等返回，`result` 保持为空（§10）。

---

## 9. 1 秒预算与 2 秒时钟偏差的真实性

| 假设 | 是否强制？ | 依据 |
|---|---|---|
| `EXECUTION_BUDGET_MS=1000` | **否** | 仅用于推导 `DRAIN_GRACE`；无看门狗、无计时中断 |
| `CLOCK_SKEW_TOLERANCE_MS=2000` | **否** | 常数假设，无 NTP/偏差监测；Cloud 进程时钟前跳会破坏它 |
| `LEASE_COMMIT_MARGIN_MS=100` | **仅一次检查** | 在 `beforeCommit` 内执行一次；之后到 COMMIT 无复核 |
| `busy_timeout=5000` | 是（等锁） | 与提交时长无关 |
| fsync 耗时 | **不可证** | NORMAL 模式不逐次 fsync；checkpoint 不可控 |

**因此，3 秒 grace 的语义是「在正常执行假设下足够」，不是「保证晚于最后一次可能提交」。**

---

## 10. ACK 丢失与状态一致性旁路

1. `get_write_status` 在 ACK 丢失时仍能正确报告 `succeeded`（5.3D G/H 实证）——业务结果可查。
2. Lease `expired` **可能**被 MCP 客户端误读为「业务失败」，但状态工具不返回 lease 状态，
   返回的是提案状态（succeeded + entity_id + replayable），误导风险低。
3. 由于提案终态是 `succeeded`，客户端重发会得到 `replayed`，**不会重复写入**（5.3D G/H 实证）。
4. ACK 丢失**不会**被映射成 `EXECUTION_FAILED`（5.3D §10：该映射在真实链路不可达）。
5. Revoke 的 WSS 同步在 Desktop 卡死时 `ack_timeout` 后仍是安全状态（只影响同步体验，5.3D C5）。
6. ACK 超时**不会**让 Grant/Kill Switch 提前进入终态（`drainGrant` 只按时间窗判定）。
7. **建议（设计，不实施）**：在业务 COMMIT 的**同一事务**内写 ACK outbox 行；后台与启动恢复重试；
   Cloud 现有幂等 completion 直接接收；成功后标记 outbox 完成；持续失败保留可恢复状态。
   这修复的是**观测一致性**，与 §5 的时间上界问题是两件事，不能互相替代。

---

## 11. #9 的最终结论：**NOT PROVEN / FALSIFIED**

- 核心命题被真实实验证伪（§5）：**DISABLED 之后仍存在完成 COMMIT 的旧授权路径**。
- 因此 #9 **不得**升级为 VERIFIED；当前 `DISABLED` 语义是
  **CONDITIONALLY VALID**，且假设清单如下（每一条都**没有**强制手段）：
  1. Desktop 进程从 `beforeCommit` 到 COMMIT 的暂停时长有上界；
  2. 该上界 ≤ 100ms + 1s 预算 + 2s 偏差所覆盖的窗口；
  3. 系统不休眠、不 SIGSTOP、不被 VM 暂停、磁盘不长时间阻塞；
  4. Cloud 进程时钟不前跳。
- 在 macOS 上，第 3 条被**普通用户操作（合盖休眠）**打破（§6 分析）。

---

## 12. 产品安全语义建议（分析，不在本阶段实施）

| 方案 | 安全性 | 可用性代价 | 结论 |
|---|---|---|---|
| **A. 有条件 DISABLED** | 仅在上述假设下成立 | 无 | 可作为**当前**语义，但必须在文档/UI 明确「不代表绝对无法再写入」 |
| **B. 设备确认型 DISABLED** | 强：只有收到设备明确完成/取消才 disabled | 离线设备可能长期 DRAINING；需要设备在线 | **推荐作为目标语义**（离线场景退化为 DRAINING，诚实且安全） |
| **C. 在线提交授权** | 强（需解决「授权检查↔本地 COMMIT」的新 TOCTOU：仍要上界或两阶段提交） | 每次提交需在线；断网不可写；增加延迟 | 若产品要「绝对停止」，C 是唯一不依赖执行上界的路径，但实现复杂（两阶段/协调器） |
| **D. 不提供绝对语义** | 诚实 | 无 | 与 A 等价，只是 UI 口径不同；建议与 A 合并：**A 的语义 + D 的文案** |

**本阶段结论**：不建议直接改架构；建议**先采用 A + D 的对外口径**（明确「DISABLED = 不再签发 +
在途租约按窗口收敛」，**不承诺**「此后绝无提交」），并把 B/C 作为下一阶段架构选项评估。

---

## 13. 不可证明的边界

1. `COMMIT` 最大耗时（fsync、checkpoint、IO 阻塞）——**不可证**；
2. 进程暂停时长（SIGSTOP、休眠、VM 暂停）——**无上界**，且 macOS 休眠不推进 monotonic；
3. Cloud 进程时钟偏差（NTP 中断、手动改表、虚拟机时钟漂移）——**未监测**；
4. 跨平台一致性（Windows QPC 对休眠）——**未实测**；
5. 「迟到提交」与「ACK 记录缺失」的叠加（§10）——观测口径不一致。

---

## 14. 下一阶段架构任务与验收标准

| # | 任务 | 验收标准 | 优先级 |
|---|---|---|---|
| 1 | 产品语义落地：A + D 文案（文档/UI/MCP 工具描述） | 文档与 UI 不再声称「DISABLED 后绝无写入」；状态工具明确「无法确认是否已停止」 | P0（发布前） |
| 2 | ACK outbox（§10.7 设计） | ACK 丢失后 Cloud 在有限时间内收到重试；`get_write_status` 与 Cloud lease 终态一致 | P1 |
| 3 | 设备确认型 DISABLED（方案 B） | 离线设备时 control 保持 DRAINING；设备上线确认后收敛；重启不丢 | P1（若产品要强语义） |
| 4 | COMMIT 上界工程化（若坚持方案 A 的强口径） | 引入可强制的提交预算（如 worker + 看门狗 / 两阶段）或有实测上界的平台约束 | P2 |
| 5 | 跨平台休眠验证（Windows QPC / macOS sleep） | 真实 sleep 场景复现或排除迟到提交 | P2 |
| 6 | Cloud 时钟监测 | 记录/告警 Cloud 进程时钟跳变；或改为 PG `now()` 判定 | P2 |

---

## 15. 收尾与最终回答

| 项 | 结果 |
|---|---|
| Kill Switch | 收尾 `disabled`（gen4） |
| 本轮容器 / 目录 | `brewphase-audit-54-pg` 已删；`/tmp/bp54` 已删；历史容器未动 |
| 端口 | 3001 / 54329 / 9497 全空 |
| Production `/health` | 只读 GET → 200 |
| HEAD / 分支 / 变更 | `396a8817` / `audit/remote-mcp-write-idempotency` / 128 项（仅新增本报告） |
| commit / push | 0 / 0 |

**六个必答问题**：

1. **#9 能否升级 VERIFIED？** 不能。产出的证据是**证伪**，不是证明。
2. **SIGSTOP 跨安全窗口能否产生迟到 COMMIT？** **能，已实测**：DISABLED 后 663ms 完成提交，records +1。
3. **当前 DISABLED 语义是否无条件安全？** **否**。仅在「执行/暂停时长有上界」的假设下成立，而上界无强制手段；
   且 macOS 合盖休眠是该假设的日常破坏者。
4. **ACK 丢失是否需要独立可靠性改进？** 需要，但它是**观测一致性**问题（P1），与时间安全问题是两件事，不能互相替代。
5. **当前远程写入是否具备发布条件？** **有条件**：若按 A+D 口径发布（明确不承诺绝对最终停止），可以；
   若按「DISABLED = 绝对停止」口径，则**不具备**。
6. **真正的发布阻塞项**：① 对外语义必须改为有条件（文档/UI/MCP 描述，P0）；
   ② 若产品坚持强语义，必须实现方案 B（设备确认）或 C（在线提交授权），这是**唯一**能消除无界暂停窗口的路径。
