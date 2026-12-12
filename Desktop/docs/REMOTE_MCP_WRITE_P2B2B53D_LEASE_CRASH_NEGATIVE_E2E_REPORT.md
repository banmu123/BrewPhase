# P2-B2B-5.3D — Lease Crash Recovery & Per-Tool Negative E2E

**终态：`P2-B2B-5.3D PARTIAL`**

```text
DESKTOP CRASH MATRIX A–I : 9/9 PASS（真实 SIGKILL、真实 SQLite、integrity_check=ok）
CLOUD CRASH MATRIX C1–C5 : 5/5 PASS（每次重启均核验新实例/状态恢复）
逐工具负例（3 × 13）      : PASS（真实 MCP→Cloud→WSS→Desktop→SQLite；仅共享 validator 不算）
重复写入                  : 未发现（9 个崩溃点 + 3 项 ACK 场景，业务行增量均 ≤1 且与提案一致）
ACK / 重试语义            : Cloud 幂等（终态不改、迟到 ACK 不复活）；Desktop 不重发、不重复执行
#9                        : 仍为「有条件成立」，本轮不解
可进入独立安全审计         : 是（数据一致性与崩溃矩阵已闭合；剩余为时间上界类证明）
```

**为什么是 PARTIAL**：崩溃矩阵与逐工具负例本身全部通过，但矩阵内仍有两个**架构上不可真实构造**的状态
（`executing` 持久化 / 跨崩溃 `approved`）、C1 的 instanceId 未逐次留档、以及 #9 的时间上界问题未解——
按「不能把逻辑上成立写成已验证」的纪律，整体保持 PARTIAL。

---

## 1. 工作区保护和基线

| 项 | 值 |
|---|---|
| 工作区 | `/tmp/bp-audit`（唯一操作目录） |
| 分支 / HEAD | `audit/remote-mcp-write-idempotency` / `396a8817` |
| 开工变更 | 126 项（46 M + 80 ??） |
| 收工变更 | 127 项（新增本报告；**源码零改动**——本轮只读审计 + 测试副本补丁） |
| 历史报告 | 5.3B.1 / 5.3C / 5.3C.1 / 5.3C.2 四份均在开工前读取 |
| Migration | 0007（execution_lease）/ 0008（remote_write_control）存在 |
| 主工作区 | `promo/mcp-directory-submission` 未触碰 |
| commit / push / Production | 0 / 0 / 0（Production 仅 `/health` 只读 GET） |

**本轮为纯审计轮**：仓库源码、Migration、Desktop 正式产物零改动；所有测试屏障只存在于
`/tmp/bp53d/app-test`（`out/main/index.js` 副本）与 `/tmp/bp53d/cloud-dist`（`dist` 副本，TTL 覆盖 60s）。
正式 `out/main/index.js` 中 `BREWPHASE_CRASH_POINT` 符号 = **0**。

---

## 2. 真实 Lease 执行调用链（15 环，逐环核实）

| # | 环节 | 数据在哪 | 状态谁维护 | 事务边界 | 崩溃后可恢复？ | 允许重试？ | 重复写风险 |
|---|---|---|---|---|---|---|---|
| 1 | Cloud MCP tool handler | 无持久化 | Hono 请求上下文 | 无（纯路由） | — | 客户端重发 | 无（尚未提案） |
| 2 | Lease 签发 `issueLease` | PG `mcp_execution_leases` | Cloud | **单事务**：control 行锁→grant 行锁→校验→物化过期→在途检查→INSERT | 是（行已提交） | 同 proposal 在途时**拒绝新签**（实测二次 acquire 返回**同一张** lease） | 无（唯一部分索引兜底） |
| 3 | WSS Delivery | 内存（request-registry） | Cloud 连接 | 无 | 连接断=投递失败 | 客户端重发（新提案） | 无 |
| 4 | Desktop Lease 接收 | **仅内存**（`activeLeaseDeadlineMono`） | Desktop 主进程 | 无 | **不恢复**（重启即失） | 需重新 acquire | 无 |
| 5 | 第一次确认（approve） | SQLite `mcp_write_operations.status` | Desktop | `approveProposal` 单条 UPDATE（事务外） | 是（approved 可重试） | 是 | 无（后续 claim 条件 UPDATE 抢占） |
| 6 | 第二次确认（confirm+lease） | 同上 | Desktop | 校验同步、无 IO 等待 | 是 | 是 | 无 |
| 7 | Lease 校验 `leaseRefusal` | 内存 lease + SQLite 行 | Desktop | 无 | — | — | 十字段逐字符比对（实测 10 类不匹配全拒） |
| 8 | `BEGIN IMMEDIATE` | SQLite WAL | SQLite | 写锁立刻取得 | 崩溃=回滚 | 是 | 串行化 |
| 9 | 业务 SQL | SQLite 业务表 | 业务服务 | 同一事务 | 崩溃=回滚 | 是 | 与 10/11 同事务，原子 |
| 10 | Proposal succeeded | SQLite 同事务 | Desktop | 同一事务 | 崩溃=回滚 | 是 | 同上 |
| 11 | `beforeCommit` | 内存 deadline | Desktop | 同一事务内、同步 | 崩溃=回滚 | 是 | 同上 |
| 12 | SQLite COMMIT | WAL + 主库 | SQLite | 提交点 | 已提交=持久 | 重放走 `succeeded→replayed` | **唯一不可原子化的边界**（见 G） |
| 13 | Desktop ACK `client.complete` | 网络（void 调用，**不重试**） | Desktop | 无 | 不恢复 | 不自动重试 | 无（COMMIT 后无业务动作） |
| 14 | Cloud Lease 终态 | PG | Cloud | 单事务（lease 行锁→drainGrant） | 是 | **幂等**（终态不改） | 无 |
| 15 | `get_write_status` | SQLite 只读 | Desktop | 无 | — | — | 纯读 |

**特别检查结论**：
- Lease payload **只存在内存**（步骤 4），Desktop 无 lease 表；重启即不可用（A/B 实证）。
- 启动扫描：`pending_approval`/`approved` 一律 `expired`（正文在内存，重启即失）；`executing` → `outcome_unknown`（架构上不可持久化，见 §3-I）；`succeeded` 不动。
- Cloud 重启后 issued Lease 从 PG 恢复且**可继续使用**（C1 实测：重启后 lease 仍 issued 剩余 45s，无第二张）。
- ACK 重试幂等（C3：终态 lease 连续两次 ACK 均 200 `{ok:true}`，状态不变）；Desktop **不重试** ACK。
- **不存在**「先更新 Proposal、后更新业务数据」的路径：二者在同一 `BEGIN IMMEDIATE` 内（E/F 实证回滚）。
- **不存在**绕开 `confirmWriteWithLease()` 的写入入口：`/device/leases` 仅一处签发；Desktop `execute` 仅由 `confirm` 调用（5.3C.2 已核，本轮复核未变）。

---

## 3. Desktop Crash Matrix A–I（真实 SIGKILL）

方法：测试副本在 6 个点注入**同步文件屏障**（`after_lease` / `C` / `D` / `E` / `F` / `before_ack`），
命中后写 `.hit` 并忙等；驱动以 `lsof -t -iTCP:9497` 取主进程 PID 后 `kill -9`；重启为新进程（启动扫描运行）。
每个用例后：`PRAGMA integrity_check`、records 计数、Proposal 行、PG lease 行四方对账。

| 用例 | 崩溃点 | 崩溃时库内状态 | 重启后 | verdict |
|---|---|---|---|---|
| **A** | Lease 已签发，Desktop **未收到**（响应被扣留） | proposal pending；lease issued | proposal=expired（启动扫描）；records 0；integrity ok；lease 1 行；再确认→`EXPIRED` | PASS |
| **B** | `after_lease`（已收到 Lease，未开始事务） | pending；lease issued（剩余 7623ms） | expired；records 0；integrity ok；lease 未复活、不可执行 | PASS |
| **C** | `BEGIN IMMEDIATE` 后、业务 SQL 前 | 事务内 claim 已执行（外部只见 approved） | 整笔回滚：records 0；proposal 未 executing/succeeded；integrity ok | PASS |
| **D** | 业务 SQL 已执行、`markSucceeded` 前 | 事务内已有业务行 | 回滚：records 0；proposal 未 succeeded | PASS |
| **E** | `markSucceeded` 已执行、`beforeCommit` 前 | 事务内 proposal=succeeded | **succeeded 随事务回滚**：records 0；无「半提交」 | PASS |
| **F** | `beforeCommit` 通过、COMMIT 前 | 事务内一切就绪 | 回滚：records 0；proposal 非 succeeded；lease 按窗口收敛 | PASS |
| **G** | COMMIT 完成、ACK 未发 | 已持久化 | records **恰好 +1**；proposal succeeded + entity_id 一致；integrity ok；重放→`replayed`（records 不变）；lease 仍 issued→expired | PASS |
| **H** | ACK 响应丢失（Cloud 已提交） | lease completed；proposal succeeded | 重启后 records 仍 +1（**不重复执行**）；重放 replayed；**重复 ACK ×2** 均 200 且状态不变 | PASS |
| **I** | 重启恢复各状态 | — | pending→**expired**；confirm→`EXPIRED`；succeeded 不动且可 replay；failed/expired 不动 | PASS |

**I 的不可构造项（如实披露）**：
- `executing` 持久化：claim 在事务内，崩溃=回滚，**该状态在物理上不可跨崩溃存在**；启动扫描的 `outcome_unknown` 分支由代码 + 单测覆盖，E2E 无法真实构造。
- 跨崩溃 `approved`：approve→execute 之间无 await，窗口不存在；C/D/E/F 崩溃后行回滚为 `approved`，随即被启动扫描作废（等价覆盖）。
- **反例留档**：首次 I 尝试在同一进程内「重启」（两次 `launch` 共用同一 PID），pending 未被扫描、随后被执行——据此确认「启动扫描只在真实新进程运行」，该次结果作废并重做。

---

## 4. Cloud Crash Matrix C1–C5

| 用例 | 方法 | 结果 | verdict |
|---|---|---|---|
| **C1** | Lease 事务已提交、响应被扣留 → 二次 acquire → `kill -9` → 重启 | 首次 lease issued（剩余 59615ms）；**二次 acquire 返回同一张 lease**（count 恒为 1，无第二张有效 Lease）；重启后 lease 仍 `issued`（剩余 45174ms）可读 | PASS |
| **C2** | DRAINING + outstanding=2 → `kill -9`（gw_93dde26d）→ 重启 | 新实例 **gw_414c8955**，启动日志 `draining generation=2 outstanding=2`；未提前 DISABLED；收敛 2→1→0 → `disabled` gen2（drained_at 写入） | PASS |
| **C3** | ACK 事务已提交、HTTP 响应丢失 → 重复 ACK | lease `completed` 持久化；重复 ACK ×2 均 `200 {ok:true}`，终态不变、无第二条业务操作 | PASS |
| **C4** | ACK 前 `kill -9` Cloud → 重启 | 重启后 lease 仍 `issued`（45s 剩余）——**不假装完成**；Desktop 侧 proposal succeeded（COMMIT 已发生）、replay→replayed、records 不变 | PASS |
| **C5** | 确定性屏障（`before_ack`）下，ACK + Grant Revoke + Kill Switch 并发 | revoke→`revoking`、activate→`draining gen4`；释放→executed；收敛：**grant=revoked、control=disabled gen4、outstanding=0**；lease 终态 `expired`（见下）；records **恰好 +1**；无任何终态回退 | PASS |

**C5 的两个真实发现（重要）**：
1. **revoke 的 WSS 同步被主进程忙等阻塞**：Cloud 日志 `mcp_grant_revoke_sync_failed reason=ack_timeout`（3.2s）——revoke 仍返回 200/revoking（异步收敛），但「撤销的在线同步」在 Desktop 卡死时降级为轮询式收敛。
2. **迟到 ACK 不复活终态**：C5 的 ACK 在 lease 物化 `expired` 之后才到达，`completeLease` 命中终态分支**幂等返回 ok**，lease 保持 expired、`result=null`。业务已提交（proposal succeeded/entity_id 一致）——**Cloud 侧的「completed」记录可能永久缺失**，这是审计可见性缺口，不是安全性缺口（写入发生在窗口内）。
3. C1 的重启**已核验 health 与 PG 状态，但 instanceId 未逐次留档**（脚本未捕获）——记为 PARTIAL 细节，C2 以两条 instanceId 完整覆盖。

---

## 5. 逐工具负例矩阵（真实链路）

方法：`MCP tools/call → Cloud 授权/派发 → WSS → Desktop propose → confirm（真实 acquire）→ Lease 十字段校验 → SQLite`。
Lease 由 Cloud **真实签发**，代理只在响应中**按字段篡改**（不伪造签名/不替代 validator）；`no_lease` 用 503 注入。

### 5.1 三工具共同结果（create_record / create_tag / update_record 各自独立跑）

| 用例 | create_record | create_tag | update_record | records 增量 | 提案状态 |
|---|---|---|---|---|---|
| 无 Lease（acquire 503） | `LEASE_REQUIRED` | `LEASE_REQUIRED` | `LEASE_REQUIRED` | 0 | pending_approval |
| Lease 已过期 | `LEASE_REQUIRED`（客户端时钟检查先拒） | 同左 | 同左 | 0 | pending_approval |
| grant_id 不符 | `LEASE_INVALID` | 同左 | 同左 | 0 | pending_approval |
| client_id 不符 | `LEASE_INVALID` | 同左 | 同左 | 0 | pending_approval |
| device_id 不符 | `LEASE_INVALID` | 同左 | 同左 | 0 | pending_approval |
| user_id 不符 | `LEASE_INVALID` | 同左 | 同左 | 0 | pending_approval |
| proposal_id 不符 | `LEASE_INVALID` | 同左 | 同左 | 0 | pending_approval |
| tool_name 不符 | `LEASE_INVALID` | 同左 | 同左 | 0 | pending_approval |
| params_digest 不符 | `LEASE_INVALID` | 同左 | 同左 | 0 | pending_approval |
| grant_epoch 旧值 | `LEASE_INVALID` | 同左 | 同左 | 0 | pending_approval |
| issuer 不符 | `LEASE_INVALID` | 同左 | 同左 | 0 | pending_approval |
| audience 不符 | `LEASE_INVALID` | 同左 | 同左 | 0 | pending_approval |
| Kill Switch DRAINING | `-32003 WRITE_DISABLED`（Cloud 拦截，无提案） | 同左 | 同左 | 0 | 无 |
| Grant 已 revoked | revoke 200 `revoked` → MCP **401**（session/grant 均废） | 同左 | 同左 | 0 | 无 |

每例额外核对：**Cloud lease 行恰 1 条且未错误标记 completed**（拒绝后被 Desktop ACK 为 `aborted`）；**其他 Grant/Proposal/Lease 不受影响**（全局状态计数只有 pending 增加，无终态被改写）。

### 5.2 工具特有项

- **create_tag**：首建 `created`；同名复用 `existing_reused` 且 **entity_id 完全相同**（`6c4dba5f…`）——Migration 24 的 `result_kind` 语义未被破坏。
- **update_record**：`STALE_RECORD` 专项——A 提案（快照 v1）与 B 提案（先执行，写入 'B wins'）竞争，A 确认被拒 **`STALE_RECORD`**（不是 `GRANT_REVOKED`），业务字段保持 B 的值；提案 `failed / last_error_code=STALE_RECORD`；`get_write_status`：`validation_failed`、`may_have_committed=false`、`retryable=true`。
- **字段级零变更**：所有负例后锚点记录的 `note` 仍为 `'B wins'`——非法 Lease 不产生任何字段修改。

---

## 6. SQLite 与 PostgreSQL 对账（崩溃矩阵全程）

| 断言 | 证据 |
|---|---|
| `integrity_check=ok` | A–I 每个用例重启后均执行 `pragma integrity_check` → ok |
| records 与 proposal 要么同进要么同退 | C/D/E/F（崩溃→0 行 + 非 succeeded）；G/H（+1 行 + succeeded + entity_id 一致） |
| 无「只有业务数据、没有 Proposal 终态」 | E/F 明确验证 succeeded 随事务回滚 |
| 无「Proposal succeeded 但业务数据缺失」 | G 的 entity_id 可回查、records 恰 +1 |
| PG lease 不重复 | 所有拒绝与崩溃用例：每 proposal 恰 1 条 lease 行 |
| lease 不错误完成 | 崩溃用例的 lease 终态为 `expired`/`aborted`，`result` 为空；只有真实 ACK 的 G/H 为 `completed` |

---

## 7. ACK 丢失与重试行为

- **Desktop 不重试 ACK**（`void client.complete(...)`，无重试队列）→ ACK 丢失的后果是 **Cloud 侧 lease 终态缺失**（物化 expired），业务结果以 Desktop 提案为准。
- **Cloud 幂等**：`completeLease` 对终态行直接返回 `{ok:true}` 并推进一次 drain；实测两次重复 ACK 状态零变化。
- **业务不重复**：G（COMMIT 后崩溃）与 H（ACK 响应丢失）都验证了 records 恰 +1、重放 `replayed`。
- **监控缺口（如实记录）**：ACK 迟到/丢失会让 Cloud 的 lease 记录与业务真实结果不一致（C5、C4）。建议后续把 ACK 结果并入 proposal 状态同步或增加 ACK 重试。

---

## 8. Desktop 重启恢复（I 的细节）

| 状态 | 重启后行为 | 依据 |
|---|---|---|
| pending_approval | → expired（正文只在内存） | I 实测；confirm → `EXPIRED` |
| approved | → expired（启动扫描） | 代码 + C/D/E/F 的回滚行被扫描作废 |
| succeeded | 不变；confirm → `replayed` | I / G / H |
| failed / expired / invalidated | 不变 | I 的全局状态计数 |
| outcome_unknown | **不可真实构造**（见 §3）；扫描分支由单测覆盖 | 设计使然 |

**旧 Lease payload 不复活**：Desktop 无 lease 持久化，重启后 `activeLeaseDeadlineMono=null`，任何确认先被 guard/leaseRefusal 拒绝。

---

## 9. Cloud 重启恢复

- 状态全在 PG：`mcp_remote_write_control`（generation/status/时间戳）、`mcp_execution_leases`、`mcp_grants`。
- C2 启动日志逐字证明：`remote_write_control_ready status=draining generation=2 outstanding=2`。
- 无内存单例依赖；instanceId 每次重启改变（C2：`gw_93dde26d → gw_414c8955`）。

---

## 10. 错误状态与重试语义审计（§5 专项）

1. `AUTHORIZATION_UNAVAILABLE` 在 execute 阶段落库为 `EXECUTION_FAILED`（5.3C.2 的改动）——**该组合在真实链路中不可达**：approve 阶段的 guard 与 execute 阶段的 guard 之间**没有 await**，同一同步块内授权上下文不可能由「就绪」变为「未就绪」。实测的离线拒绝全部停在 approve 阶段。
2. 真实拒绝后的状态：提案保持 **`pending_approval`**，`last_error_code` 为空；`get_write_status` 返回 `may_have_committed=false / retryable=false / next_action=confirm_in_desktop`——语义准确，AI 不会被误导为「已执行」。
3. `EXECUTION_FAILED` 与真实提交失败语义一致（事务内异常=已回滚）；`failureClassFor` → `execution_failed_no_commit`。
4. `OUTCOME_UNKNOWN` 未被误归：`may_have_committed=true / retryable=false / verify_business_state` 原样保留。
5. **最小修复建议（本轮不实施）**：若未来 confirm 路径引入 await（异步化），execute 阶段 guard 失败才可能真实发生；届时需新增 Migration 把 `AUTHORIZATION_UNAVAILABLE` 纳入 `last_error_code` CHECK（重建 `mcp_write_operations`，含数据回填与双读兼容期），并把 `failureClassFor` 映射为 `rejected_before_execution`。当前**不建议**为未达路径改表。

---

## 11. 全量测试与真实退出码

| 命令 | 结果 | 退出码 |
|---|---|---|
| Cloud `npx vitest run` | 97 文件；**1876 passed** | **0** |
| Desktop `npx vitest run` | 152 passed / 1 skipped；**2586 passed / 6 skipped** | **0** |
| Desktop `tsc --noEmit`（node / web） | clean / clean | 0 / 0 |
| Cloud `tsc --noEmit` | clean | 0 |
| Cloud `npm run build` | ok | 0 |
| Desktop `electron-vite build` | ok；产物 `BREWPHASE_CRASH_POINT` = **0** | 0 |

本轮用例数与 5.3C.2 相同（纯审计轮、源码零改动）。

---

## 12. 首跑失败与重跑记录

| # | 项 | 分类 | 处理 |
|---|---|---|---|
| 1 | C1 首版：hold 的缓冲对象跨用例残留，第二次 acquire 直通并执行 | 测试夹具 | 代理 `/hold` 清理陈旧缓冲；重做 C1 |
| 2 | C1 二次 acquire 返回**同一张** lease（非新签）——原以为是缺陷 | **设计事实** | 记录为幂等重签（count 恒 1）；不影响判定 |
| 3 | 负例首轮：MCP token 过期 / Desktop grants=0 → 全部提案失败 | 测试夹具 | 每工具前重新 provision + 强制重连；重跑全绿 |
| 4 | 负例 `grant_revoked`：被 DRAINING 门控抢先（-32003） | 测试夹具 | 专用 `revoked.mjs`：等 disabled→enable→revoke→MCP；40/40 正确 |
| 5 | 负例 `expired`：客户端时钟检查先拒（LEASE_REQUIRED） | 语义事实 | 如实记录：`LEASE_EXPIRED` 需要 <250ms 窗口，E2E 不可稳定复现（5.3B.1 在进程内覆盖） |
| 6 | stale 首跑：门控 disabled + token 过期 | 测试夹具 | 复位后重跑；`STALE_RECORD` 证据成立 |
| 7 | e5 首跑：写入在 cut 前完成（无屏障） | 测试夹具 | 改用 `after_lease` 屏障；状态证据成立 |
| 8 | Desktop 崩溃矩阵每次 `launch` 与 `kill` 的编排：同调用内两次 launch 共用进程 | 测试夹具 | 每次用例独立进程；该反例写入 §3-I |
| 9 | 多次 `ECONNREFUSED 9497` 噪声（CDP 早于应用就绪） | 测试夹具 | 统一 waitOnline 轮询；不影响结果 |

**NOT RUN / PARTIAL**：
- `executing` 持久化 / 跨崩溃 `approved`（不可真实构造，§3）；
- C1 的 instanceId 未逐次留档（C2 已完整覆盖）；
- 「进程暂停后跨越安全窗口提交」的构造性测试：本轮**未做**（需要 SIGSTOP 长暂停 + 时钟推进；属 #9 独立审计）。

---

## 13. 未解决安全问题

1. **#9 时间上界**（见 §14）：全部保留。
2. **ACK 终态缺失**：ACK 迟到/丢失 → Cloud lease 物化 expired 而业务已提交（C4/C5 实测），监控口径不一致。
3. **revoke 在线同步依赖 Desktop 事件循环**：主进程卡死时 revoke 降级为 `ack_timeout`（C5）。
4. `EXECUTION_FAILED` 作为 `AUTHORIZATION_UNAVAILABLE` 的落库替身：当前不可达，但一旦 confirm 异步化即成真问题（§10.5 已给迁移方案草案）。

---

## 14. 对 #9 的明确保留

**#9「DISABLED 之后不可能再产生业务提交」仍为「有条件成立」，本轮不解**：
1 秒执行预算非强制上限；`busy_timeout=5s`；fsync/IO 可超过任何样本耗时；COMMIT 最大耗时可证性缺失；
进程暂停（SIGSTOP/休眠）可跨越安全窗口；2 秒时钟偏差是假设；Cloud 与 Desktop 的 monotonic clock 不可直接比较。
**崩溃矩阵提供的是新的边界证据（EMPTY→COMMIT 的每个点都验证了回滚或持久化），不是最大提交时间的证明。**

---

## 15. 收尾

| 项 | 结果 |
|---|---|
| Kill Switch | 收尾置 `disabled`（写门关闭） |
| 本轮容器 | `brewphase-audit-53d-pg` 已删；历史容器未动 |
| 本轮凭证 | `/tmp/bp53d`（staging.env / client.json / 副本 / 日志）整体删除 |
| 端口 | 3001 / 3011 / 3012 / 9497 / 54329 全空 |
| Production `/health` | 只读 GET → 200 |
| 最终 HEAD / 分支 | `396a8817` / `audit/remote-mcp-write-idempotency` |
| 变更数量 | 127 项（新增本报告） |
| commit / push | 0 / 0 |
