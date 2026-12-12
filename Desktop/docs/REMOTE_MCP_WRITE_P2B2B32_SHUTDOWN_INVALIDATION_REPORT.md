# BrewPhase Remote MCP — P2-B2B-3.2 紧急停止与待确认提案失效

- 分支：`audit/remote-mcp-write-idempotency`
- HEAD：`396a8817`（未 commit / 未 push）
- 工作区：`/tmp/bp-audit`
- 日期：2026-12-10 17:15–17:40（GMT+8）

```text
P2-B2B-3.2 EMERGENCY SHUTDOWN & PROPOSAL INVALIDATION COMPLETE

REMOTE WRITE PERMISSION: CLOSED
STAGING E2E: BLOCKED
PRODUCTION CONFIGURATION: UNCHANGED
```

> 结论先行：本阶段把「Cloud 关闭写入」从**只挡新请求**推进到**能作废已有的待确认提案**，并让「授权状态无法确认」成为一个独立的、fail-closed 的确认前条件。仍未解决的是 Cloud↔Desktop 之间最后一段网络竞态（§7.3），以及真实 Staging 端到端（仍 BLOCKED）。

---

## 1. 原始 Kill Switch 行为（改动前）

### 1.1 三处入口读的是**同一个**不可变配置对象

| 位置 | 行为 | 证据 |
|---|---|---|
| 配置解析 | 进程启动时 `loadEnv` 解析一次，业务代码禁止读 `process.env` | `cloud/src/env.ts:398`、文件头注释 `cloud/src/env.ts:7` |
| `tools/list` | 每个 MCP 请求重新计算 gate，输入是 `ctx.env` 的字段 | `cloud/src/mcp-http/handler.ts:222` |
| `tools/call` 回调 | 同一请求内已算好的 `writeEnabled` 再做一次判定 | `cloud/src/mcp-http/handler.ts:142` |
| WSS 派发 | 链路构造时算一次，注入 forwarder | `cloud/src/link/link-server.ts:370`、`cloud/src/link/forwarder.ts:999` |
| 派发准入 | 写工具 + `!writeEnabled` → `TOOL_NOT_ALLOWED` | `cloud/src/link/dispatch-guard.ts:162`（改动前） |

因此**不存在"三处各自维护一份配置副本"的问题**——它们是同一个冻结快照的同一次纯函数求值。所谓"生效时机不一致"实为**读取时机**不同（每请求 vs 构造时），而因为快照不可变，三者结果恒等。

### 1.2 真正的限制：改 env 必须重启

Cloud 没有运行时配置源（无配置中心、无 DB 开关表）。`ctx.env` 在进程生命周期内不变，所以：

- **紧急回滚 = 改环境变量 + 重启进程**；
- 重启会断开所有 WSS 连接 → Desktop 全部重连 → 每条新连接重新握手；
- 这就是 Kill Switch 的**传播路径**，也是本阶段设计策略帧的时序基础。

### 1.3 改动前的两个真实缺口

| 缺口 | 后果 | 证据（改动前） |
|---|---|---|
| 已创建的 pending proposal 不失效 | Kill Switch 打开后，用户仍可在 Desktop 点两步确认，把数据写进本地库 | 全库无「按策略失效提案」的代码路径 |
| Grant 撤销只挡确认，不作废提案 | Grant 撤销后卡片仍挂在界面，用户点了才失败 | `remote-service.ts` 只把 ctx 写入 `revokedContexts`（`handleGrantUpdate`），未触达 `mcp_write_operations` |

---

## 2. 新的 Gate 统一机制

### 2.1 结构事实：单一 `Env` + 单一判定函数

本阶段**没有**新增第二份配置来源，而是把"同一判定"显式化并补上派发前的**能力前提**：

```text
Env（loadEnv 一次解析）
   └── evaluateRemoteWriteGate(...)  ← 唯一判定函数（纯函数）
         ├── handler：每请求求值 → tools/list 过滤 + tools/call 第 0 道
         └── link-server：构造时求值 → forwarder → admitDispatch 第 4 步
```

新增的写派发前提被抽成纯函数 `writeDispatchRefusal`（`cloud/src/link/dispatch-guard.ts:114`），由 `admitDispatch` 调用（`:191`）：

```ts
if (!isRemoteWriteTool(tool)) return null;
if (!writeEnabled) return "remote write is disabled on this gateway";
if (!capabilities.includes("write.v1")) return "this device does not support remote write policy";
```

### 2.2 生效范围与传播延迟（如实）

| 动作 | 生效范围 | 延迟 |
|---|---|---|
| 改 `BREWPHASE_REMOTE_WRITE_KILL_SWITCH=1` + 重启 | 新 `tools/list`、新 `tools/call`、新 WSS 派发**同时**关闭；已建提案在 Desktop 重连时被作废 | 一个重启周期；重连后立即 |
| 只改 env 不重启 | **不生效**（`ctx.env` 冻结） | 不适用 |
| 多实例 | 需要**同一份配置的滚动部署**；混跑旧配置的实例仍会接受新写请求 | 未验证（见 §16） |

**如何确认所有实例都已停止接受新写请求**（运维口径，写入报告不装作已实现自动化）：
1. 对每个实例的 `/mcp` 发一次写工具 `tools/call`，期望 `TOOL_NOT_ALLOWED`；
2. 核对每个实例的 `tools/list` 里不出现三个写工具；
3. 核对实例启动时间晚于配置变更时间。

### 2.3 能力前提：为什么旧 Desktop 收不到写请求

`hello.capabilities` 在**签名覆盖**范围内（`cloud/src/link/schemas.ts:309,349-368`）。本阶段：

- Desktop 的 hello 增加 `write.v1`（`Desktop/src/shared/contracts/remote.ts:135`）；
- Cloud 把 capabilities 存进连接信息（`cloud/src/link/connection-registry.ts:44`，写入点 `cloud/src/link/link-server.ts:843`）；
- 写派发要求 `write.v1`（`dispatch-guard.ts:114-131`）。

旧 Desktop 不声明该能力 → 永远收不到写请求 → 也就不存在"它不认识失效帧却还能确认提案"的场景。这是 §6 兼容性要求的**结构性**答案，而不是靠文案承诺。

---

## 3. 新控制事件：为什么是 `write_policy` 帧

### 3.1 三个候选与被否原因

| 方案 | 否决/采纳理由 |
|---|---|
| 扩 `hello_ok` 字段 | 两端 `hello_ok` 都是 `.strict()`（`Desktop/src/shared/contracts/remote.ts:280-296`、`cloud/src/link/schemas.ts:431`）。加字段 → 旧 Desktop 整帧被拒 → 4009 断连，**只读能力一起废掉**。否决。 |
| 复用 `grant_update` `op:"revoke"` | 语义是"撤销某条授权"，会连带停掉该 grant 的**只读**工具；全局关闭写入不该杀掉读取。否决。 |
| **新增 `write_policy` + `write_policy_ack`** | 旧 Desktop 帧分发 `default` 分支只记一条日志、状态不变（`Desktop/src/main/remote/remote-service.ts:1184-1186`），前向兼容；再由 `write.v1` 能力保证它永远收不到写请求。**采纳。** |

### 3.2 帧结构

```jsonc
// Cloud → Desktop（握手后紧跟 hello_ok 下发，且每次重连都发）
{ "v":1, "type":"write_policy", "ts":1730…, "policy_epoch":1730…, "enabled":false, "reason":"kill_switch" }

// Desktop → Cloud
{ "v":1, "type":"write_policy_ack", "ts":1730…, "policy_epoch":1730…, "applied":true, "reason":"" }
```

- `policy_epoch` = Cloud 进程启动时刻（`cloud/src/link/link-server.ts:386`）。同一连接内恒定，重启必换新值——因此"不小于本机已应用值"即可排除陈旧帧，不需要持久计数器。
- 发送点：`link-server.ts:953`，与 `hello_ok` 同一个同步块、中间无 `await`（顺序有测试锁死，见 §9 用例 1）。
- ack 只做可观测性，**不参与**授权判定（`link-server.ts:764`）；`applied:false` 只记 warning。

### 3.3 三条处理规则（Desktop 侧）

`handleWritePolicy`（`remote-service.ts:1455`）：

1. **畸形帧**：状态一点不改；能读出 epoch 就 ack `applied:false`，读不出就不 ack（等同没收到，重连会再发）。
2. **陈旧帧**（epoch 小于已应用）：忽略并 ack `applied:true, reason:"stale_ignored"`——回退到旧策略才是错的，ack false 反而会让 Cloud 把整台设备标记为同步失败。
3. **正常帧**：原子替换策略；`enabled:false` 时立刻 `invalidateAll('remote_write_disabled')`。

---

## 4. Remote Proposal 来源识别

### 4.1 结论：整张表都只可能是 Remote

| 事实 | 证据 |
|---|---|
| `mcp_write_operations` 仅由 Remote 路径写入 | `RemoteWriteService.propose` 是唯一生产写入点；Local MCP 写工具直接调 `TOOL_HANDLERS`，不产生提案 |
| 每条行都带 `grant_id`（NOT NULL） | `migrations.ts:922-944` |
| Seed 也走 `propose()`（仅隔离目录） | `src/main/dev/remote-write-seed.ts` 四道门 |

因此"全局失效"= "所有未执行的 Remote 提案失效"，**不需要**新增来源列，也**不可能**误伤 Local 数据。

### 4.2 Migration 23：只加一列

```sql
alter table mcp_write_operations add column invalidation_reason text
  check (invalidation_reason is null or invalidation_reason in (
    'remote_write_disabled','grant_revoked','device_revoked','account_changed','expired'));
```

（`Desktop/src/main/database/migrations.ts:1028` 注册为 version 23）

为什么**不**复用 `last_error_code`：一次失效不是一次执行。塞进错误码会让 `failureClassFor` 把"关闭写入"归类成执行失败，直接影响"能否重新提案"的判断——语义正好搞反。历史 Migration 21 / 22 一个字未改。

---

## 5. 失效语义

### 5.1 范围与条件更新

`invalidateProposal` / `invalidateProposals`（`mcp-write-operations.ts:315,347`）只从两个**未执行**状态出发：

```sql
WHERE status IN ('pending_approval','approved')  -- 条件写死在 WHERE
```

`executing` / `succeeded` / `failed` / `outcome_unknown` / 已 `expired` 一行都不动；每次更新返回 `changes`，重复事件第二次必然是 0（幂等）。

### 5.2 四类触发

| 触发 | 入口 | 范围 | 原因码 |
|---|---|---|---|
| Cloud 关闭写入 | `write_policy enabled:false` | 全部未执行 | `remote_write_disabled` |
| Grant 撤销（增量帧） | `grant_update op:"revoke"` | 该 grant | `grant_revoked` |
| Grant 消失（全量快照） | `hello_ok` 后差集 | 快照外的 grant | `grant_revoked` |
| 设备被撤销 | 关闭码 **4003** | 全部未执行 | `device_revoked` |
| 退出登录 / 换账号 | `prepareForSignOut` | 全部未执行 | `account_changed` |

**为什么 Grant 消失要用差集**：断线会清空内存 grant 表（`resetConnectionState` → `resetGrantContext`），重连后"旧快照"是空表，比较 `revokedContexts` 永远为空。稳定依据只能是**库里的 `grant_id` 与当前快照的差集**（`invalidateGrantsExcept`，`remote-write-service.ts:483`，调用点 `remote-service.ts:1265`）。

### 5.3 一处刻意的例外

`confirm()` 发现"策略无法确认"时**不改状态**（`remote-write-service.ts:592-602`）：可能只是瞬时断线，重连后 TTL 内仍可确认。只有"明确关闭"才顺手失效。两者对用户的话术因此不同。

---

## 6. WSS 确认与恢复

| 场景 | 行为 | 依据 |
|---|---|---|
| Desktop 离线时 Cloud 关闭 | 重连后 `hello_ok` + `write_policy(enabled:false)` → 老的 pending/approved 全被作废 | 策略每次握手必发 |
| 消息丢失 | 无需补发：策略随每次握手重发，且**连接断开时策略回到未知**（`resetConnectionState`，`remote-service.ts:986`） | 断线 = 无法确认 = 拒绝 |
| 消息重复 | 幂等：第二次 `changes=0`，不重复通知 | §5.1 |
| 消息乱序 | 同一连接内 TCP 有序；跨连接的旧 epoch 被 `stale_ignored` 挡住 | §3.3 |
| 旧 Desktop 不支持 | 它没有 `write.v1` → Cloud 不派发写请求 → 没有待确认提案 | §2.3 |
| ack 缺失 | Cloud 只记日志，不改变自身判定；Desktop 侧已 fail-closed | `link-server.ts:764` |

**断线即失效策略**是本阶段最关键的一条安全性质：`writePolicy` 在 `resetConnectionState()` 里被重置为 `UNKNOWN_WRITE_POLICY`。断线后用户仍能看到卡片，但点确认会得到"无法确认授权状态"，**不会**沿用断线前的"允许"。

---

## 7. SQLite 条件更新与事务竞态

### 7.1 确认前的检查顺序（`remote-write-service.ts:570-678`）

```text
1. 状态机（succeeded/rejected/expired/outcome_unknown/executing/failed 各自终态回答）
2. TTL
3. 正文是否还在内存（PAYLOAD_UNAVAILABLE）
4. 写入策略：known? → enabled?          ← 新增
5. Grant Guard（grantId → ctx → 未撤销 → 同一用户）
6. 条件更新 pending_approval → approved（changes 必须 = 1）
7. 执行前**再次**检查策略与 Guard      ← 新增（紧挨 execute，中间无 await）
8. runClaimedWriteOperation：BEGIN IMMEDIATE → approved→executing（changes=1）→ handler → COMMIT
```

策略检查放在 Guard **之前**是有意的：断线时两者都失败，但"无法确认授权状态"是事实，"授权已被撤销"是断言——只能说事实。

### 7.2 两个方向的竞态

```text
A) 用户点确认 → approved → 失效事件到达 → 事务尚未开始
   失效把 approved → expired（条件 UPDATE）；随后 claim 的 WHERE status='approved' 命中 0 行
   → refuse，业务表零行。测试覆盖：§9 用例 3、11

B) 业务事务已 claim（executing，未提交）→ 失效事件到达
   better-sqlite3 单连接串行：失效 UPDATE 必须等事务结束；
   事务提交后状态已是 succeeded → WHERE status IN (pending,approved) 命中 0 行 → 不动
   → **不撤销已提交事务**，也不产生重复写入
```

### 7.3 未消除的竞态（如实）

Cloud 侧撤销 → WSS 帧抵达 Desktop 之间存在网络窗口。若用户恰好在该窗口内点确认，Desktop 看到的仍是"策略允许 + Grant 未撤销"。当前**没有**分布式锁或两阶段提交，因此：

- 不能声称"撤销与本地执行之间零竞态"；
- 缓解：确认前的第二道检查把窗口压到"同一同步块内"，且 Grant 撤销后 Cloud 会 `rejectByGrantCtx` 结算在途请求；
- 剩余风险登记为 `ACCEPTED, NOT ELIMINATED`（见 §16）。

---

## 8. UI 失效表现

### 8.1 状态机（纯函数，`approval-state.ts`）

```ts
type ApprovalState = { step: 1|2; expired: boolean; blocked: boolean }
action 'block' → { step: 1, blocked: true }   // 复核态也会被拉回第一步
primary 在 blocked || expired 时 → effect 'none'（永不返回 'request-write'）
```

### 8.2 渲染层（`RemoteWriteApproval.tsx`）

- 订阅 `remote-write:invalidated`（preload：`onInvalidated`），按 `proposalIds` 记录原因并 `dispatch('block')`；
- 失效后：标题变「这条请求已失效」，页脚只剩「关闭」（Modal 自带的「✕」保留），**没有任何确认控件**；
- 正文显示原因 + 「本次没有写入任何数据。」；
- 卡片不立即消失：远程流程里"请求凭空不见"比"被作废"更难理解，也容易被误读成已写入；
- `requestWrite` 与 `primary` 都额外判一次 `invalidated[current.proposalId]`（双保险）。

### 8.3 六类原因文案（中英）

| 原因码 | 中文 | English |
|---|---|---|
| `remote_write_disabled` | 服务器已关闭远程写入。 | Remote write has been turned off on the server. |
| `grant_revoked` | 这条请求对应的授权已被撤销。 | The grant behind this request has been revoked. |
| `device_revoked` | 这台设备已被撤销授权。 | This device is no longer authorized. |
| `account_changed` | 账号已退出或切换。 | The account was signed out or switched. |
| `expired` | 请求已过期。 | The request expired. |

确认时的两个拒绝码另有文案（不复用"操作失败"）：
`REMOTE_WRITE_DISABLED` →「服务器已关闭远程写入，本次没有执行。」；
`AUTHORIZATION_UNAVAILABLE` →「当前无法确认授权状态（连接已断开或策略尚未同步），本次没有执行。」

---

## 9. 14 项故障与恢复测试

真实 SQLite 临时库 + 真实 RemoteService 状态机（可控 socket），断言同时核对 **operation 状态 / 业务表行数 / 事件 / UI 可确认性 / 重启后状态**。

| # | 用例 | 结果 | 关键证据 |
|---|---|---|---|
| 1 | 握手后必发策略帧，且紧跟 `hello_ok` | PASS | `tests/link/write-policy.test.ts`：`policyIndex === helloIndex + 1` |
| 2 | Gate 关闭时 `enabled:false`，与 `evaluateRemoteWriteGate` 同值 | PASS | 同上 |
| 3 | Staging 四条件齐备时 `enabled:true` | PASS | 同上 |
| 4 | 畸形 ack 不断连 | PASS | 同上 |
| 5 | 全局失效 pending（业务表 0 行，payload 清空） | PASS | `remote-write-invalidation.test.ts` |
| 6 | 全局失效 approved | PASS | 同上 |
| 7 | Grant 撤销只失效该 Grant | PASS | 同上 |
| 8 | 重复失效幂等（第二次 0） | PASS | 同上 |
| 9 | `succeeded/outcome_unknown/persistent executing` 不动 | PASS | 同上 |
| 10 | 策略未知 → `AUTHORIZATION_UNAVAILABLE`，仍 pending | PASS | 同上 |
| 11 | 策略明确关闭 → `REMOTE_WRITE_DISABLED` + 失效 | PASS | 同上 |
| 12 | 断线后策略回未知，确认被拒 | PASS | `remote-write-policy-link.test.ts` |
| 13 | 4003 关闭 → 全部失效 `device_revoked` | PASS | 同上 |
| 14 | 重连快照缺该 grant → 失效 `grant_revoked` | PASS | 同上 |
| 15 | 本地写入不受失效影响 | PASS | `remote-write-invalidation.test.ts`（本地记录仍在） |
| 16 | UI：pending → 失效终态，确认控件消失，重载后不可确认 | PASS | 真机 CDP（§10.3） |
| 17 | Migration 23 升级 / CHECK / 重复执行 | PASS | `remote-write-migration22-recovery.test.ts`（14 项） |

未做的两项（如实）：

- **真实 SIGKILL 进程注入**：NOT RUN（本阶段无可用注入点，留给故障专项；P2-B2B-1 已给矩阵）。
- **Cloud 端到端写入**：BLOCKED（无 Staging，生产写权限仍关闭）。

---

## 10. 验证结果

### 10.1 自动化

| 项 | 结果 |
|---|---|
| Cloud `pnpm typecheck` | exit 0 |
| Cloud `pnpm build` | exit 0 |
| Cloud 全量（真实 PostgreSQL 16，临时容器） | **94 文件 / 1844 passed / 0 failed**，exit 0 |
| Cloud 纯逻辑套件（`vitest.write.config.ts`） | 4 文件 / 33 passed |
| Desktop `tsc -p tsconfig.node.json` | exit 0 |
| Desktop `tsc -p tsconfig.web.json` | exit 0 |
| Desktop `pnpm mcp:build` | exit 0 |
| Desktop `electron-vite build` | exit 0 |
| Desktop 全量 | **149 文件通过 / 1 跳过；2511 passed / 6 skipped / 0 failed**，exit 0 |

### 10.2 新增/修改测试

- 新增 `tests/integration/remote-write-invalidation.test.ts`（10 项）
- 新增 `tests/integration/remote-write-policy-link.test.ts`（8 项）
- 新增 `cloud/tests/link/write-policy.test.ts`（4 项）
- 扩展 `tests/unit/remote-write-approval-state.test.ts`（+4 项，共 26）
- 扩展 `cloud/tests/mcp-http/write-gate.test.ts`（+4 项，共 14）
- 扩展 `tests/integration/remote-write-migration22-recovery.test.ts`（+2 项，迁移版本断言 22→23）
- 更新 `tests/integration/mcp-write-operations.test.ts`（版本断言 22→23）

### 10.3 真机（Electron + CDP，隔离 userData）

**失效终态**（`BREWPHASE_REMOTE_WRITE_SEED=invalidate`）：

```text
BEFORE  标题「远程写入请求」  按钮 [✕, 拒绝, 允许写入]
AFTER   标题「这条请求已失效」 按钮 [✕, 关闭]
        alert「服务器已关闭远程写入。 本次没有写入任何数据。」
CHECKS  cardStillVisible/titleIsInvalidated/confirmGone/onlyCloseControls/reasonShown/noWriteHint 全 true
RELOAD  无卡片，无任何可确认控件
DB      records = 0；ops = [{status:'expired', invalidation_reason:'remote_write_disabled'}]
        user_version = 23
```

**两步确认未回归**（`SEED=create_record`）：

```text
STEP1  [✕, 拒绝, 允许写入]
STEP2  「再确认一次」 [✕, 返回, 确认写入]      ← 第一次点击只进复核态
点击确认 → 「授权已被撤销，本次写入没有执行。」  ← 离线 Seed 无真实 Grant，guard fail-closed
DB     records = 0；op = expired
```

> 这里如实记录一个**既有事实**（非本轮回归）：从 P2-B2B-2 起 `RemoteWriteService` 的 guard 是必填依赖，离线 Seed 没有真实 grant 上下文，因此真机点到底也会被 `GRANT_REVOKED` 挡住。Seed 只能验证"卡片与两步流程"，**不能**验证真实写入；真实写入必须由 Cloud 派发的提案完成（Staging BLOCKED）。

---

## 11. Migration 变更与兼容性

| 检查 | 结果 |
|---|---|
| 空库直达 v23，两列都在、默认 NULL | PASS |
| 旧库 v22 + 已有行 → 升级后行完整、`invalidation_reason` 为 NULL | PASS |
| 旧库 v21 + 已有行 → 连跳 22、23，`last_error_code` 保留 | PASS |
| CHECK 拒绝未定义原因码；合法值与 NULL 可写 | PASS |
| 重复 `migrate()` 不改版本、不删数据 | PASS |
| 历史 Migration 21 / 22 SQL | 零改动 |

---

## 12. Local 操作未受影响的证据

1. `mcp_write_operations` 只由 Remote `propose()` 写入（§4.1），Local 写工具不经过该表；
2. 用例「失效全部 Remote 提案后，本地直接创建的记录仍在」：先 `RecordService.createFromDraft` 写 1 行 → `invalidateAll` → `records` 仍 1 行、标题仍在；
3. 真机：失效场景下 `records = 0`（Seed 只造提案不写业务表），正常场景确认被拒后同样 `records = 0`——失效逻辑没有触碰业务表。

---

## 13. 生产配置未变化的证据

```text
$ git diff --name-only -- cloud/deploy/            → 空
$ git diff -U0 Desktop/src/shared/contracts/remote.ts | grep '^[-+].*(REMOTE_TOOLS|REMOTE_SCOPES|LOCAL_ALLOWED)'
                                                    → 空（白名单值未变）
$ git diff --name-only -- Desktop/src/main/remote/remote-policy.ts → 空
$ git diff -U0 cloud/src/link/schemas.ts cloud/src/mcp-http/tools.ts | grep '^[-+].*allowed_tools'
                                                    → 空（allowed_tools 未变）
```

`cloud/src/link/schemas.ts` 的改动只是新增 `WritePolicyFrame` 与 `writePolicyAckSchema`；`cloud/src/mcp-http/tools.ts` 的改动是 P2-B2B-3 既有的写工具注册表（本轮未再动）。`remote.ts` 的改动是新增 `write.v1` 能力与策略帧 schema，不含任何白名单值变化。

---

## 14. 尚未执行 / BLOCKED

| 项 | 状态 | 原因 |
|---|---|---|
| Staging 端到端（Cloud→WSS→Desktop 真实写） | **BLOCKED** | 无独立 Staging（无独立 API/DB/OAuth Client/测试账号），生产写权限保持关闭 |
| 真实 SIGKILL 进程注入 | **NOT RUN** | 留给故障专项；本阶段用真实 SQLite 模拟持久状态，未冒充进程崩溃 |
| Cloud↔Desktop 撤销竞态消除 | **NOT ELIMINATED** | 无分布式锁；窗口已压到"确认前同一同步块"，剩余风险记为 ACCEPTED |
| 多实例配置一致性验证 | **NOT VERIFIED** | 需要多实例部署；当前只有单实例启动断言 |
| 真实客户端（Claude/Grok/ChatGPT）对 `write_policy` 的体验 | **NOT RUN** | 写链路未开闸，客户端看不到写工具 |
| 打包版 Seed 排除回归 | 沿用 P2-B1.1 结论 | 本轮未改四道门，未重复真机验证 |

---

## 15. 单点紧急回滚步骤（运维）

1. Cloud：设置 `BREWPHASE_REMOTE_WRITE_KILL_SWITCH=1`，重启实例；
2. 每个实例各发一次写工具 `tools/call`，期望 `TOOL_NOT_ALLOWED`；
3. 所有在线 Desktop 重连后收到 `write_policy(enabled:false)`，未执行提案被置 `expired`（原因 `remote_write_disabled`）；
4. 早于重连、仍在 TTL 内的提案：用户点确认会得到"服务器已关闭远程写入"，**不会写入**；
5. 只读工具、已提交业务数据、本地记录均不受影响。

无需回滚数据库：Migration 23 只加列，旧代码读写不受影响（旧代码的 `insert` 不写该列 → NULL，CHECK 通过）。

---

## 16. 剩余风险登记

| 风险 | 级别 | 说明 |
|---|---|---|
| 撤销 → 帧抵达之间的确认竞态 | 中 | 窗口内确认仍会执行一次；无分布式锁。已有两道本地检查 + Cloud 在途结算，不声称已消除 |
| 断线期间卡片仍显示 | 低 | 点确认会 fail-closed；TTL 120s 内自然消失 |
| 多实例混跑旧配置 | 中 | 需要同配置滚动部署；未验证自动化探测 |
| Seed 的失效场景延迟 8s | 低 | 仅验收脚本时序，代码在 `if (!app.isPackaged)` + 四道门之后；Seed 删除条件不变（P2-B2B-7 通过后连同调用点删除） |
| `write.v1` 之外的旧客户端 | 低 | 结构上收不到写派发；只读不受影响 |
