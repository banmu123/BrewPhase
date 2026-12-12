# Remote MCP 写入撤销契约（唯一权威）

> **状态**：生效（P2-B2B-5.5A 冻结）
> **契约版本**：`REMOTE_WRITE_CONTRACT_VERSION = 1`
> **适用范围**：BrewPhase Desktop 远程访问设置页、Remote MCP 三个写工具与
> `get_write_status` 的 Tool description、`/device/remote-write/status` API、
> 以及任何对外描述「Kill Switch / 远程写入撤销」的产品文案。
>
> 本文件是**唯一权威**。UI 文案、MCP Tool description、API 字段说明与本文
> 冲突时，以本文为准，并且必须在同一个变更里改齐（见 §7）。

---

## 0. 为什么需要这份契约

P2-B2B-5.4 用真实进程故障注入**证伪**了此前隐含的产品承诺。

实验（隔离 Staging、真实 Electron + 真实 SQLite + 真实 Cloud，8s Lease）：

```
1797045528398  beforeCommit 校验通过（独立连接读到：records=1、提案仍 approved → 事务未提交）
1797045528533  SIGSTOP（Desktop 主进程冻结）
1797045536382  Lease expires_at 到期
1797045851499  Cloud 将 Kill Switch 落库为 DISABLED（drained_at_ms）
1797045852093  观察点：status=disabled / outstanding=0；独立连接仍读到 records=1、approved
1797045852162  SIGCONT
1797045852427  旧事务继续 COMMIT：decision=executed，records 1→2，提案 succeeded
```

结论：**COMMIT 发生在 Cloud DISABLED 之后 663ms**。这条路径不需要新 Lease，
也不需要新授权——它是同一个已经通过本地授权检查、尚未提交的事务在恢复后
继续执行。

因此，任何形如「DISABLED 之后不可能再提交」的承诺都是**错误的**，必须停止使用。

---

## 1. 状态定义（ENABLED / DRAINING / DISABLED）

控制面三态由 Cloud 的 `mcp_remote_write_control` 单行状态机维护
（`enabled → draining → disabled → enabled`），Desktop 侧只投影、不判定。

### 1.1 ENABLED

**是**：

- Cloud 允许签发新的执行 Lease（`POST /device/leases` 正常返回）；
- 已获得有效 Lease 且通过本地两步确认的操作，按当前流程执行；
- 「允许签发」不等于「一定成功」：参数、Grant、策略、业务约束都可能拒绝。

**不是**：

- 不是「所有写入都会成功」；
- 不是「已授权的事务一定已提交」。

### 1.2 DRAINING

**是**：

- Cloud **停止签发新的 Lease**（签发入口返回 `WRITE_DISABLED` / 等价拒绝）；
- 已经签发、仍在安全窗口内的 Lease **不会**因为进入 DRAINING 而被撤回；
- Desktop 在线、授权上下文有效时，已有 Lease **仍可能执行完毕**（5.3C 场景 C/D 实测）；
- 已经通过本地授权检查、尚未 COMMIT 的 SQLite 事务**可能继续存在**。

**不是**：

- 不是「在途操作全部已结束」；
- 不是「新写入一定被拒绝」——已有 Lease 的写入仍可能成功。

**必须明确告诉用户**：设备离线或进程暂停时，操作结果可能延迟确认。

### 1.3 DISABLED

**准确含义（三项，缺一不可）**：

1. Cloud **已停止**签发新的 Lease；
2. Cloud 已按 `expires_at + 3s` 规则把在途 Lease 从 `outstanding` 统计中排除，
   `outstanding = 0` 表示**租约账已排空**；
3. `drained_at_ms` 已落库，状态可达 DISABLED。

**明确不表示**：

- ❌ 不表示所有 Desktop 的本地事务都已 COMMIT 或 ROLLBACK；
- ❌ 不表示此前已通过授权检查的事务不会在设备恢复后继续提交；
- ❌ 不表示「绝对停止所有写入」；
- ❌ 不表示「立即撤销所有本地授权」；
- ❌ 不表示「此后绝不可能发生业务提交」；
- ❌ 不表示「已确认所有设备都不再持有可恢复的事务」。

### 1.4 UNKNOWN（Desktop 视图态，不是 Cloud 状态）

- 表示「此刻无法确认 Cloud 的状态」：未连接、401、超时、字段缺失、未知状态值；
- **不等于** DISABLED，**不等于** ENABLED；
- 必须显示最近一次成功同步时间（若有）；
- 不得用缓存的上一次 DISABLED 冒充当前状态。

---

## 2. 两个必须分开的概念

| 概念 | 含义 | 谁维护 | 能否证明 |
|---|---|---|---|
| **Cloud Lease Accounting Drained** | Cloud 侧的租约统计已排空：没有 `issued` 且在安全窗口内的 Lease | Cloud（PostgreSQL 单行 + `expires_at + 3s`） | ✅ 已实现，可查询（`outstanding`、`drained_at_ms`） |
| **All Desktop Transactions Terminated** | 每一台设备上，每一个已通过授权检查的 SQLite 事务都已 COMMIT 或 ROLLBACK | 无任何组件持有此信息 | ❌ **当前架构无法证明** |

当前系统**只实现了前者**。

> **DISABLED = Cloud Lease Accounting Drained**
> **DISABLED ≠ All Desktop Transactions Terminated**

这句话是本契约的核心。任何界面、文档、API 说明都不得把两者混为一谈。

---

## 3. 禁止表述清单

以下表述在**任何**面向用户或 MCP 客户端的位置都禁止出现（中英同禁）：

| 禁止（中文） | 禁止（英文） |
|---|---|
| 远程写入已完全停止 | remote write is fully stopped / all writes stopped |
| 立即撤销 / 即时撤销 | instant / immediate revocation |
| 此后绝不写入 | no further commits / will never write again |
| 在途操作全部结束 / 已完成 | all outstanding transactions completed |
| DISABLED 意味着不会再有写入 | disabled means no further writes |
| 精确一次 / 恰好一次 | exactly-once |

替代说法（必须使用）：

- 「已停止签发新的写入授权。」
- 「服务端租约窗口已结束，但此前已通过本地授权检查的操作，仍可能在设备恢复后完成提交。」
- 「这是尽力而为的租约式撤销，不是绝对即时撤销。」

---

## 4. 时间与安全窗口（事实，不是承诺）

| 量 | 值 | 是否被强制 |
|---|---|---|
| Lease TTL | 8s（`LEASE_TTL_MS`） | 签发时写入，不可续期 |
| Desktop COMMIT 前最小剩余 | 100ms（`LEASE_COMMIT_MARGIN_MS`） | 仅一次检查，之后无再校验 |
| Cloud 判死 | `expires_at + 3s`（1s 执行预算 + 2s 时钟偏差） | 常量，无监控、无强制中断 |
| SQLite | WAL + `synchronous=NORMAL` + `busy_timeout=5000` | COMMIT 不逐次 fsync；最大耗时不可证 |

**`beforeCommit` 返回后到 COMMIT 之间没有任何再校验**，也没有 watchdog 能中止
超预算的事务。因此：

- 「1 秒执行预算」是**假设**，不是强制上限；
- 「2 秒时钟偏差」是**假设**，没有被系统监测；
- 进程暂停（SIGSTOP / 休眠 / VM 暂停）在理论上**无界**；
- macOS 的 `mach_absolute_time` **不随系统休眠推进**——合盖休眠是日常可触发的
  同构场景（Windows QPC 行为不同，未在本契约中覆盖）。

---

## 5. 各表面的落地要求

### 5.1 Desktop 设置页（四态）

| 状态 | 主文案 | 必须附带的说明 |
|---|---|---|
| ENABLED | 远程写入已启用：系统可以签发新的写入授权。 | — |
| DRAINING | 正在停止新的写入授权：已停止签发，此前已取得授权的操作仍可能完成。 | 设备离线或进程暂停时，操作结果可能延迟确认。 |
| DISABLED | 已停止签发新的写入授权。 | 服务端租约窗口已结束，但此前已通过本地授权检查的操作，仍可能在设备恢复后完成提交。 |
| UNKNOWN | 当前无法确认远程写入状态（未连接或查询失败）。这不代表远程写入已关闭。 | 原因行 + 最近同步时间 |

文案键：`settings.remote.control{Enabled,Draining,Disabled,Unknown}` 与
`control{Draining,Disabled}Note`。

### 5.2 MCP Tool descriptions

`create_record` / `update_record` / `create_tag` 必须同时说明：

1. 写操作需要用户两步确认 + Cloud 签发短时 Lease；
2. Kill Switch 只阻止**新的** Lease；
3. 已授权未提交的操作可能在设备恢复后完成；
4. 超时或 ACK 丢失**不等于**业务失败；
5. 不得因为 Lease expired 就自动重建同一业务操作。

`get_write_status` 必须说明：

- 它给的是 **Proposal 状态**，不是 Lease 状态；
- Lease expired ≠ Proposal 失败；
- `outcome_unknown` 的四个字段（`ok:true`、`may_have_committed:true`、
  `retryable:false`、`next_action:'verify_business_state'`）语义；
- 查询它是判断能否安全重试的**唯一**途径。

> 两侧（`cloud/src/mcp-http/tools.ts` 与
> `Desktop/src/shared/mcp/tool-schemas.ts`）描述必须**逐字符一致**，
> 由 `cloud/tests/mcp-http/schema.test.ts` 钉死。

### 5.3 `/device/remote-write/status`

既有字段（`status` / `generation` / `outstanding` / `activated_at_ms` /
`drained_at_ms` / `now`）语义不变。新增三个**纯增量**语义字段：

```jsonc
{
  "revocation_semantics": "lease_accounting_only",
  "lease_accounting_drained": true,          // = (status === 'disabled')
  "previously_authorized_commit_may_complete": true  // 恒定，能力边界而非瞬时量
}
```

兼容规则：

- 旧客户端只读既有字段，多余键被忽略 → 不受影响；
- 新客户端必须容忍缺字段：缺 `revocation_semantics` 或值不认识时按
  **「无强保证」**处理；缺 `previously_authorized_commit_may_complete`
  时按 `true` 处理；
- 不得把 `lease_accounting_drained: true` 解读为「所有本地事务已终止」。

### 5.4 用户知情确认

启用远程访问前必须完成**版本化确认**：

- 存储：`remote/state.json` 的 `writeContract = { version, acceptedAtMs, userId }`；
- 判据：`version` 精确等于当前契约版本，且 `userId` 等于本机绑定的账户
  （`remoteWriteContractSatisfied`，fail-closed）；
- 未确认：`enable()` 拒绝、`connectIntent()` 为 false（启动自动连接也不建立）；
- 版本升级：旧确认一律不算，必须重新确认；
- 换账户：旧确认不继承（`userId` 不匹配）；
- 撤回：目前没有独立的「撤回确认」入口——关闭远程访问即可停止出站；
  要让确认失效需清除该字段（重新配对/忘记设备会重建设备目录）。这一点
  在报告 §4 中如实披露为 PARTIAL。

---

## 6. 客户端允许/禁止的推断

| 客户端看到的 | 允许推断 | 禁止推断 |
|---|---|---|
| `status=enabled` | 可以申请新 Lease | 写入一定会成功 |
| `status=draining` | 新 Lease 会被拒 | 在途写入一定失败 / 一定完成 |
| `status=disabled` | 不再签发新 Lease；租约账已排空 | 不会再有任何 COMMIT |
| `outstanding=0` | Cloud 侧无未结算租约 | 所有设备都已停止执行 |
| `UNKNOWN` / 查询失败 | 什么都不能推断 | 已关闭 / 已开启 |
| Proposal `succeeded` | 业务已提交（可读 `entity_id`） | — |
| Proposal `expired` / Lease `expired` | 该提案不再可确认 | 业务一定没提交 |
| Proposal `outcome_unknown` | 结果未知，可能已提交 | 失败，可以重试 |

---

## 7. 变更流程

修改本契约中任何**用户可见**的限制时：

1. `REMOTE_WRITE_CONTRACT_VERSION` +1（改错别字/语序不升）；
2. 同一变更内改齐：本文、`settings.ts`（zh/en）、四个 MCP Tool description、
   API 字段说明、以及 §3 清单的搜索结果；
3. 跑 `schema.test.ts`（描述 parity）与 Desktop 全量测试；
4. 旧版本确认自动失效，用户需重新确认——这是**设计意图**，不是回归。

---

## 8. 已知未闭合项（不在本契约内）

| 项 | 状态 | 归属 |
|---|---|---|
| COMMIT 最大执行时间上界 | 不可证 | 需要架构级方案（在线提交授权 / 设备确认型撤销） |
| 进程暂停的无界窗口 | 不可证（已实测可跨 DISABLED） | 同上 |
| macOS 休眠的时钟行为 | 已确认 `mach_absolute_time` 不推进休眠；真实休眠实验 NOT RUN | 需独立平台验证 |
| ACK 丢失导致 Cloud `expired` 而业务已提交 | 已实测（5.3D C4/C5） | P1：Desktop ACK outbox + 启动重试 |
| 撤回同意的独立入口 | 未实现（PARTIAL） | 产品决策 |

这些项**不会**因为本契约的冻结而消失；本契约只是把对外承诺降到与真实能力一致。
