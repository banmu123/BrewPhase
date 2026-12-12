# P2-B2B-5.3C — Kill Switch Drain & In-flight Lease Revocation

**结论：`P2-B2B-5.3C KILL SWITCH DRAIN — PARTIAL`**

核心问题（“Kill Switch 返回 disabled 时，能否证明任何已签发 Lease 都不可能再提交？”）本轮已能回答：
**能——但只在“无在途 Lease 且已过安全窗口”这一条件下，且这个条件现在由数据库计数强制，不再靠注释。**
10 项验收里 8 项取得真实证据，2 项（离线设备的独立执行尝试、UI 展示）未跑，故仍标 PARTIAL。

- 工作区 `/tmp/bp-audit`，分支 `audit/remote-mcp-write-idempotency`，HEAD `396a8817`
- 开工 `git status` **113** → 收工 **117**（+4：migration SQL、`control.ts`、`control-routes.ts`、`kill-switch.test.ts`；报告另计为 118）
- 零 commit / 零 push / 零部署；主工作区未触碰；Production 仅 `GET /health` → **200**

---

## 1. 原有 Kill Switch 审计（改动前）

| 问题 | 审计结果 |
|---|---|
| 启用入口 | 只有环境变量 `BREWPHASE_REMOTE_WRITE_KILL_SWITCH=1`，**进程启动时**读一次 |
| 作用域 | 单个 Cloud 进程（env 是进程级）；多实例共享数据库时**不共享**该状态 |
| 持久化位置 | 无。进程重启后状态由 env 重新决定 |
| `tools/list` 过滤 | `createMcpHttpHandler` 工厂内同步计算 `evaluateRemoteWriteGate(...)`，工厂是同步函数 → 每请求重算，但只读 env |
| 直接调用写工具 | 写工具根本不注册 → SDK 返回 `-32602 Tool not found`（不是显式的 WRITE_DISABLED） |
| Lease 签发检查 | `issueLease` 事务**之前**调用同一个 env gate；事务内不再检查 |
| 已签发 Lease | 不受影响，无法撤回；只能等 TTL + grace 自然到期 |
| 最终关闭判定 | 不存在。env=1 期间永远“关闭”，但没有任何 `DISABLED` 概念 |
| 重启恢复 | 只能靠运维记得继续传 env；漏传即恢复写入 |

**结论**：原实现的作用域是「进程 + 启动时配置」，不是「整个 Cloud 环境」；`disabled` 语义不存在，
因此“关闭成功”无法被证明，也无法被查询。

---

## 2. 最终状态机

```text
                    activate(reason)
        enabled ─────────────────────▶ draining
           ▲                              │
           │                              │ settle: outstanding == 0
           │ enable（仅从 disabled）       ▼
           └────────────────────────── disabled
                 generation + 1
```

| 状态 | 含义 | 签发新 Lease | 写工具 | 在途 Lease |
|---|---|---|---|---|
| `enabled` | 正常 | 允许 | 可见可调 | 正常执行 |
| `draining` | 已停发，在排空 | **拒绝** | 不可见，直调 `WRITE_DISABLED` | 仍可执行（受 TTL/COMMIT 校验约束） |
| `disabled` | 已排空 | 拒绝 | 同上 | 已全部完成/取消/过安全窗口 |

不允许的迁移（实现层面拒绝）：

- `draining → enabled`：`enableRemoteWrite` 只接受 `disabled`，否则 `409 NOT_DISABLED`；
- 重启把 `draining` 当 `enabled`：启动时只从库里读，env 未设时**不会**回写 `enabled`；
- `enabled → disabled` 直接跳：`settleControl` 只在 `draining` 分支里翻转。

---

## 3. 持久化与 Migration

**Migration 0008**（`0008_remote_write_control.sql`）新增单行表：

```sql
create table mcp_remote_write_control (
  scope text primary key,                 -- 'global'（单行 = 单库 = 单 Cloud 环境）
  status text not null default 'enabled',  -- check: enabled|draining|disabled
  generation integer not null default 1,   -- check: >= 1
  activated_at_ms bigint,
  drained_at_ms bigint,
  reason text,
  updated_at timestamptz not null default now()
);
insert ... values ('global') on conflict do nothing;
```

- 不触碰 0007 的 `mcp_execution_leases`，不加外键、不重建任何表；
- 全新库初始即 `enabled`（真正的启用仍由 env 四条件把关）；
- 已有库由 `insert ... on conflict do nothing` 补齐单行，无数据迁移风险；
- 测试 helper `resetDb` 会把该行复位到 `enabled/gen=1`——否则上一个用例的 `disabled` 会跨用例泄漏。

**启动恢复**（`initializeControl`）：

```text
sweepExpired()                        // 先把过窗口的 issued 物化
if env.KILL_SWITCH == '1' && status == 'enabled' → activate('env:...')
else                                           → settleControl()
```

即：env 只能让状态**更严格**，永远不能把 `draining/disabled` 拉回 `enabled`。
场景 G 的日志里，重启后第一行就是 `remote_write_control_ready status=draining`。

---

## 4. 签发与 Kill Switch 的事务序列化

`issueLease` 的事务顺序（改动后）：

```text
BEGIN
  SELECT status FROM mcp_remote_write_control WHERE scope='global' FOR UPDATE   ← 第一把锁
    status != 'enabled' → 返回 WRITE_DISABLED（事务结束，不签）
  SELECT ... FROM mcp_grants WHERE id=$1 AND user_id=$2 FOR UPDATE             ← 第二把锁
  ...
  INSERT mcp_execution_leases(status='issued')
COMMIT
```

激活：`BEGIN → SELECT control FOR UPDATE → UPDATE status='draining', generation+1 → COMMIT`

锁序：**control → grant**。其余路径不反向持锁：

| 路径 | 持锁顺序 |
|---|---|
| 签发 | control → grant |
| 激活 / 收敛 / 重新启用 | control |
| Grant 撤销 | grant |
| Lease ACK | lease → grant |

因此无环。多进程共享同一数据库时，状态与锁都在 PostgreSQL，进程数不影响语义。

---

## 5. drain 与安全窗口

沿用 5.3B.1 的判定，不再另造一套：

```text
Desktop：COMMIT 前要求 performance.now() + 100ms < expires_at（已实测 max 31ms 端到端）
Cloud  ：isDead  ⇔  expires_at_ms + DRAIN_GRACE_MS(3000) <= now
         DRAIN_GRACE_MS = EXECUTION_BUDGET_MS(1000) + CLOCK_SKEW_TOLERANCE_MS(2000)
outstanding = count(leases WHERE status='issued' AND expires_at_ms + grace > now)
```

`countOutstanding` 与 `drainGrant` 共用同一个谓词，`settleControl` 只在 `outstanding === 0` 时翻转 `disabled`。
**ACK 丢失/设备离线都不会让计数变 0**——计数只看“是否仍可能提交”，不看“是否回过话”。

---

## 6. A–I 真实 E2E

环境：本机 Staging（Cloud `gw_*` + PostgreSQL 54330 + 真实 WSS + 真实 Desktop + 真实 SQLite）。
Cloud 侧只有两个测试开关（TTL 覆盖、ACK 丢弃），都在测试副本里；Desktop 侧只有屏障（同步 `before_commit`、异步 `after_lease`），
生产构建 `txBarrier|awaitBarrier|BREWPHASE_TX_HOLD` = **0**。

### A. 无在途关闭

```
status      : enabled gen=1 outstanding=0
activate    : draining gen=2 outstanding=0  (changed=true)
status(+26ms): disabled gen=2 drained_at_ms 已写
tools/list  : ["get_write_status"]
直调写工具   : {"code":-32003,"message":"WRITE_DISABLED","data":{"tool":"create_record"}}
```

### B. Lease 已签发但未交付

```
lease       : fcf6b008… status=issued   (ghost 设备，从不执行)
activate    : draining gen=6 outstanding=1   ← 不假装 disabled
新签        : {"error":"WRITE_DISABLED"}
status 立即  : draining outstanding=1
+11.5s      : disabled, lease=expired
```

### C. Lease 已送达但尚未执行（`after_lease` 异步屏障）

```
after_lease.hit : pid 23755 proposal cc82ef27
cloud lease      : issued
desktop proposal : pending_approval          ← confirm 还没开始
activate         : draining gen=8 outstanding=1
status           : draining（不是 disabled）
release → confirm: executed（Lease 有效期内），entity 687fac1d…，records 0→1
+2.2s            : disabled, outstanding=0
```

### D. SQLite 事务正在执行（`before_commit` 同步屏障）

```
before_commit.hit : pid 25548
另一连接读         : approved                 ← 未提交
activate          : draining gen=12 outstanding=1
release → confirm : executed，records 1→2
+3.1s             : disabled, outstanding=0
```

> 附带证据：第一次 D 误把 `after_lease` 也开着，confirm 在屏障里等到 Lease 过期，返回
> `LEASE_EXPIRED "has too little time left to run this write"`，**零写入**——与 5.3B.1 的 D2 一致。

### E. COMMIT 完成但 ACK 丢失

```
confirm     : executed 26ms，records 2→3
ACK         : 被测试屏障丢弃（503），lease 停在 issued
activate    : draining gen=14 outstanding=1
status      : draining（不是 disabled）
+13s        : disabled；records 仍 3；proposal=succeeded/entity 正常
```

### F. 离线设备持有 Lease

| 子项 | 结果 |
|---|---|
| Lease 已签发、设备从不出现 | **B 即此形态**：Cloud 不因设备离线把 Lease 当已撤销，等满 TTL+grace 才 disabled |
| 离线 Desktop 尝试确认 | 5.3B.1 F1：`GRANT_REVOKED`，零 Lease、零写入 |
| 离线绕过 COMMIT 前校验 | 本地校验与网络无关，5.3B.1 D2（Lease 过期 → ROLLBACK）即为该路径 |
| 安全截止前不提前 DISABLED | B 实测 11.5s 窗口内始终 draining |
| **本轮独立重跑 F** | **NOT RUN**（时间用于 A–E/G–I；F 的证据来自 B + 5.3B.1，不冒充本轮 E2E） |

### G. Cloud 重启（真实 kill -9）

```
draining gen=16 outstanding=1
kill -9 → port free → 重启
instanceId : gw_dd788cca → gw_400e311c（不同，重启真实生效）
启动日志    : status=draining
status      : draining gen=16 outstanding=1   ← 未提前 disabled
新签        : WRITE_DISABLED
+10s        : disabled；lease=expired
```

### H. 签发与激活并发

每轮：8 个并发签发 + 同时激活；判据是**“激活返回的 outstanding 必须等于库内计数”**（否则说明有 Lease 逃过统计）。

| 轮次 | 成功签发 | API outstanding | DB outstanding | 激活后新签 |
|---|---|---|---|---|
| 1 | 1 | 1 | 1 | WRITE_DISABLED |
| 2 | 0 | 0 | 0 | WRITE_DISABLED |
| 3 | 0 | 0 | 0 | WRITE_DISABLED |

三轮都满足 `API == DB`；激活提交后没有任何一次成功签发。

### I. 与 Grant Revoke 并发

```
lease issued (grant C)
revoke → {"status":"revoking"}
activate → draining gen=20 outstanding=1
两者并存: grant_C=revoking, lease=issued
新签 → WRITE_DISABLED
+13s : grant_C=revoked, lease=expired, control=disabled gen=20
```

一个 Lease 同时被两个状态机统计，没有出现“被任一方重置为可执行”的情况。

---

## 7. API 与 UI

**运维面**（`x-operator-token`，未配置 `BREWPHASE_OPERATOR_TOKEN` 时端点直接 404，不是空令牌放行）：

| 端点 | 语义 |
|---|---|
| `POST /internal/remote-write/kill-switch` | `enabled → draining`；幂等（已 draining/disabled 时 `activated:false`、generation 不变） |
| `GET  /internal/remote-write/status` | 先 sweep 再 settle，返回真实 `status/generation/outstanding/activated_at_ms/drained_at_ms` |
| `POST /internal/remote-write/enable` | 仅 `disabled → enabled`，否则 `409 NOT_DISABLED` |

**设备面**：`GET /device/remote-write/status`（只读，device_token），返回同样的 6 个字段——
用 MCP access token 访问 → **401**（实测）。

**UI**：本轮**没有**新增任何界面元素。这里必须如实说明：

- 现状是“没有展示”，因此**不存在把 DRAINING 显示成 DISABLED 的错误**；
- 但也**没有**做到需求 §7.8 的“UI 区分两者”。Desktop 的 `remote.status()` 还没有接这个字段。
- 该项判 **NOT RUN**，不计入通过。

---

## 8. 回归结果（真实退出码）

| 命令 | 结果 | 退出码 |
|---|---|---|
| Cloud `npx vitest run`（第 1 次） | 97 文件中 **1 failed**：`compat.test.ts` 的“新表清单”少了一张 `mcp_remote_write_control` | **1** |
| 修复后单跑 `compat.test.ts` | 5/5 | 0 |
| Cloud `npx vitest run`（第 2 次） | 97 文件；**1876 passed** | **0** |
| Desktop `npx vitest run` | 151 passed / 1 skipped；**2576 passed / 6 skipped** | **0** |
| Cloud `tsc --noEmit` | clean | 0 |
| Desktop `tsc`（node / web） | clean / clean | 0 / 0 |
| Cloud `npm run build` | ok | 0 |
| Desktop `electron-vite build` | ok | 0 |

用例增量：Cloud 1866 → **1876**（+10：Kill Switch 状态机 10 例）；Desktop 不变（本轮未改 Desktop 产品代码）。

生产产物检查（原始工作区构建）：

```
txBarrier / awaitBarrier / BREWPHASE_TX_HOLD → 0
BREWPHASE_TEST_*                             → 1（仅既有 BREWPHASE_TEST_ISOLATION）
```

---

## 9. 失败、重试、无效重启与 NOT RUN

| # | 项 | 分类 | 处理 |
|---|---|---|---|
| 1 | Cloud 全量首跑 `compat.test.ts` 新表清单失败 | 测试期望 | 补 `mcp_remote_write_control`；第二次全量 1876 全过，两次都记录 |
| 2 | 场景 B 第一次：未先 `enable`（上轮残留 disabled），签发返回 WRITE_DISABLED，脚本误读了空 lease | 测试流程 | 先 `enable` 后重跑，得到完整时间线 |
| 3 | 场景 D 第一次：`after_lease` 屏障未预释放，confirm 在屏障里等到 Lease 过期 | 测试夹具 | 屏障改为**每个 id 独立 release 文件**；D 重做（过期那次作为附带证据保留） |
| 4 | `identity.env` 变量名生成成 `BP53C_B` 而非 `GRANT_B` | 测试夹具 | 追加显式变量后重跑 |
| 5 | 激活接口一度在响应里直接 settle，A 场景看不到 DRAINING | 语义修正 | 改为返回 `draining`，由下一次 status 收敛；单测同步 |
| 6 | `mcp_sessions.resource` 与测试 issuer 不一致导致 401/403 | 测试夹具 | 用例内把 grant/session 的 resource 对齐到 3999 |
| 7 | 若干次 Cloud 重启 `EADDRINUSE` | 测试环境 | 全部先确认端口 free 再启动；G 场景以**不同 instanceId** 证明重启生效 |

**NOT RUN**：

- F 的独立重跑（离线执行尝试、离线期间激活的完整时间线）；
- UI 展示（DRAINING / DISABLED 的界面区分）；
- `disabled → enabled → 再激活` 的长周期回归（只做了单次 enable + generation 递增）；
- 多 Cloud 进程同时在线时对 control 行的竞争压测（H 用单进程并发 HTTP 覆盖）。

---

## 10. 尚存的设计风险

1. **`disabled` 的判据依赖时钟偏差假设**（2s）。若两端时钟漂移超限，`expires_at + 3s` 可能早于真实可提交时刻。
   建议下一阶段把 Cloud 的单调时间戳写进 Lease，并在 Desktop 侧做一次显式偏差估计。
2. **Kill Switch 仍不能“点击即停”**：已签发 Lease 在有效期内仍可提交（C/D 实测）。这是现有协议的正确语义，
   想做到即时停止需要“提交前在线请批”，会引入事务内网络调用——不在本阶段。
3. **收敛依赖请求或 60s 定时器**：最坏情况下 `draining` 会持续 `TTL + grace + 60s`。
   若产品要求更快的最终态，需要更短的 sweep 周期（代价是空闲轮询）。
4. **单行 = 全局**：当前作用域是“整个 Cloud 环境（同一数据库）”。若未来要多环境共库，需要按 scope 分区。
5. **ACK 无重传**：`disabled` 之后到达的 ACK 会走幂等分支并触发一次 drain，但不会缩短窗口。

---

## 11. 收尾

| 项 | 结果 |
|---|---|
| Desktop / Cloud 进程 | 已停止（9497 / 3001 无监听） |
| 端口 3001 / 9497 / 54329 / 54330 | 全部无监听 |
| 本轮容器 `bp53c-pg`、`brewphase-cloud-test-pg` | 已删除 |
| 历史已退出容器 | `brewphase-cloud-test-pg2`、`brewphase-cloud-pg` 未触碰 |
| `/tmp/bp53c`、`/tmp/bp53c-fixture` | 已删除 |
| 脱敏证据 | `/tmp/bp53c-evidence/`（42 文件，1.4MB，无 JWT / device token / operator token） |
| Production | 仅 `GET /health` → 200 |
| Git | `396a8817`，`git status` 117 项（+报告=118），零 commit / 零 push |

---

## 12. 逐条对照验收标准

| # | 标准 | 判定 | 依据 |
|---|---|---|---|
| 1 | 激活之后不能签发新 Lease | **VERIFIED** | B/C/D/E/H/I 全部返回 WRITE_DISABLED；H 三轮并发热竞争 |
| 2 | 已签发 Lease 全部被追踪 | **VERIFIED** | 激活返回的 outstanding 与库内计数逐轮相等（H）；B/C/D/E/I 计数与状态一致 |
| 3 | 离线设备不能绕过本地截止时间 | **PARTIAL** | 本地 COMMIT 前校验与网络无关（5.3B.1 D2 实证），本轮未独立重跑离线执行 |
| 4 | ACK 丢失不会提前完成 drain | **VERIFIED** | E：ACK 被丢弃后仍 draining，等满窗口才 disabled |
| 5 | Cloud 重启后状态正确恢复 | **VERIFIED** | G：`gw_dd788cca → gw_400e311c`，仍 draining/outstanding 1 |
| 6 | 与 Lease 签发无未协调竞争 | **VERIFIED** | control 行锁（签发第一把锁）；H 的 `API == DB` 不变量 |
| 7 | 与 Grant Revoke 并发无回退 | **VERIFIED** | I：两个状态机各自收敛，Lease 未被复活 |
| 8 | `DISABLED` 只在排空后产生 | **VERIFIED** | A/B/C/D/E/G/I 的每次 disabled 都发生在 outstanding=0 之后 |
| 9 | `DISABLED` 之后不能再产生业务提交 | **VERIFIED（构造 + 实证）** | disabled 要求无 `issued && within grace`；Desktop 只在 `expires_at` 前提交（5.3B.1 D2） |
| 10 | UI/API 不把 DRAINING 误报为 DISABLED | **PARTIAL** | API VERIFIED（三态 + 计数）；UI 未实现展示（不误报，但也不区分） |

因此：**8 项 VERIFIED、2 项 PARTIAL/NOT RUN → 整体仍为 `PARTIAL`**。
要把 Kill Switch 升级为 VERIFIED，只差两件事：F 的独立离线 E2E、以及把 `draining/disabled` 接到 Desktop UI。
两者都不涉及安全语义变更，建议作为 `P2-B2B-5.3C.1` 的收口项。

不 commit、不 push、不部署。
