# P2-B2B-5.2.1 — Concurrency & Idempotency Boundary Closure

**终态：`P2-B2B-5.2.1 CONCURRENCY BOUNDARY CLOSURE VERIFIED`**

```text
PROPOSAL DUPLICATE TRANSACTION SAFETY: VERIFIED
EXPIRED PROPOSAL REUSE RESPONSE: FIXED
GET_WRITE_STATUS CONSISTENCY: VERIFIED
OUTCOME_UNKNOWN NO-BLIND-RETRY: VERIFIED
CROSS CLIENT SEMANTICS: PRESERVED
CROSS-TOOL REGRESSION: PASS

WSS DELIVERY REPLAY: NOT SUPPORTED

STAGING WRITE GATE AFTER TEST: CLOSED
PRODUCTION WRITE: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

| 项 | 值 |
|---|---|
| 工作目录 | `/tmp/bp-audit` |
| 分支 / HEAD | `audit/remote-mcp-write-idempotency` / `396a8817c0628b09e2935cd19c8fcdcc8be222ac` |
| `git status` 开工 / 收工 | 96 / 97（本轮**修改 4 个既有文件**，新增 1 项即本报告；除报告外无新仓库文件） |
| 零 commit / 零 push / 零部署 | ✅ |
| 主工作区 `promo/mcp-directory-submission` | 未触碰 |

本轮改动（均在原工作区，未提交，与历轮交付方式一致）：

| 文件 | 改动 |
|---|---|
| `Desktop/src/main/database/repositories/mcp-write-operations.ts` | 新增 `isEffectivelyExpired()`；`findActiveDuplicate` 增加 `now` 参数并过滤自然过期的行 |
| `Desktop/src/main/application/remote-write/remote-write-service.ts` | `propose()` 的「去重检查 + 创建」合并进**同一个 `BEGIN IMMEDIATE`**；同 id 已过期 → `EXPIRED` 拒绝；`getStatus` 有效状态改用同一判定函数 |
| `Desktop/src/main/remote/request-handler.ts` | `writeRefusalCode` 增加 `EXPIRED → NOT_FOUND` 映射（远端错误码表没有终态档，NOT_FOUND 语义最近，原因随 message 与原始 code 下发） |
| `Desktop/tests/integration/remote-write-service.test.ts` | 新增 7 个用例（§13） |

---

## 1. Git 基线

```text
$ git branch --show-current → audit/remote-mcp-write-idempotency
$ git rev-parse HEAD        → 396a8817c0628b09e2935cd19c8fcdcc8be222ac
$ git status --porcelain    → 开工 96 项 / 收工 97 项
  （本轮改的是 4 个既有文件的内容；多出的 1 项只有本报告本身）
$ git diff --stat | tail -1 → 32 files changed, 1505 insertions(+), 95 deletions(-)
$ git diff --check          → 干净
$ git worktree list         → 主工作区 5a53721b [promo/mcp-directory-submission] 未触碰
```

---

## 2. Proposal 去重的事务结构（7 问）

| # | 问题 | 修复前 | 修复后 |
|---|---|---|---|
| 1 | `findActiveDuplicate` 是否在事务内执行 | **否**（独立 autocommit 读） | **是**，在 gate 事务（`BEGIN IMMEDIATE`）内 |
| 2 | 查询与 INSERT 是否同一连接 | 是（同一 `this.db`），但不在同一事务 | 是，且同一事务句柄 `tx` |
| 3 | `BEGIN IMMEDIATE` 是否发生在重复查询之前 | 否（根本没有） | **是**——gate 的第一件事就是拿写锁 |
| 4 | 两个并发请求是否可能同时查到「无匹配」 | 进程内不可能（单线程同步）；跨连接可能，且库不拦 | 拿到写锁才能查询 → 天然串行 |
| 5 | 查询与 INSERT 之间有无可观察竞争窗口 | 进程内无可观察窗口，但**这是进程级事实，不是数据库事实** | 写锁覆盖两步，窗口在数据库层关闭 |
| 6 | 表上还有没有其他唯一性约束 | 只有主键 `proposal_id`；去重键无 UNIQUE（5.2 已实测可插重复行） | 未新增约束（见 §3 决策） |
| 7 | 5.2 的 A/B 并发测试靠什么串行化 | Node 事件循环 + better-sqlite3 同步语句 | 同上 + **BEGIN IMMEDIATE 库级防线** |

---

## 3. 唯一约束审计结论（为什么选择事务化而不是加索引）

任务书允许两种路线；本轮选 **A-lite：把检查与创建放进同一个 `BEGIN IMMEDIATE`**，不加任何唯一索引。理由：

1. **部分唯一索引不可行**。任务书明确禁止「忽略状态生命周期的全局唯一索引」；而可行的部分索引
   `WHERE status IN ('pending_approval','approved','outcome_unknown')` 会被**惰性过期**打败：
   自然过期的行 `persisted_status` 仍是 `pending_approval`，会永久占住索引键，挡住合法的新提案。
   要让部分索引正确，就必须在过期时物化状态——那意味着在 MCP 请求入口做额外写（§4.3 明确不优先）。
2. **事务化后约束失去必要性**。两个并发创建会在 `BEGIN IMMEDIATE` 上串行，第二个必然看到第一个
   已提交的行（WAL 读已提交数据），从而走 `deduped` 分支——唯一约束要防的那个窗口已经不存在。
3. **不碰冻结语义**。去重键 `(grant_id, client_id, tool_name, params_digest)`、跨 Client 独立提案、
   `outcome_unknown` 拒绝重试，全部原样保留。
4. **迁移零成本**。不新增 migration、不改表结构、对历史数据无要求。

---

## 4. 同参数 Proposal 原子创建保证

### 4.1 结构证据（代码）

`propose()` 中间段：

```ts
const gate = this.db.transaction((tx): GateOutcome => {
  const existing = getProposal(tx, proposalId)          // 同 id 检查
  if (existing) { …同内容/冲突/过期… }
  const duplicate = findActiveDuplicate(tx, {…}, now)   // 去重键检查（已过滤过期行）
  if (duplicate) { …复用 / outcome_unknown… }
  return { kind: 'created', operation: createProposal(tx, {…}) }
}, { behavior: 'immediate' })
```

事务内只有读与一次 INSERT；`payloads.set`、`onProposal`、渲染通知全部留在提交之后。

### 4.2 行为证据（测试 7）

外部连接先 `BEGIN IMMEDIATE` 并插入一条同去重键活动行（未提交），然后调用 `propose()`：

```text
propose 阻塞 → SQLITE_BUSY（busy_timeout 5s）
外部连接 COMMIT 后再调 propose
→ 去重查询能看到外部提交的行 → 命中（payload 缺失 → PAYLOAD_UNAVAILABLE）
→ mcp_write_operations 行数 = 1（没有插出第二条）
```

这条用例同时证明了两件事：**创建发生在写锁事务内**（否则不会被阻塞），
且**去重查询也在同一事务里**（拿锁后才执行，所以能看到外部先提交的行）。

### 4.3 真实并发复测（10 并发）

```text
elapsed 71ms   distinct proposal_id = 1   deduped = [false, true ×9]
mcp_write_operations delta = 1
```

与 5.2 的结论一致，且现在有库级防线背书。

---

## 5. 自然过期 Proposal 的复用行为（核心修复）

修复前（5.2 §11.1 记录的缺陷）：

```text
persisted_status = pending_approval，expires_at 已过
→ 重放同参数请求返回 { status: "pending_approval", deduped: true }   ← 误报
```

修复后（**真实 Desktop + 真实 Cloud + 真实 120s TTL 等待**）：

| 工具 | 旧行为 | 重放结果 |
|---|---|---|
| create_record | `10171bfc-…` pending（已过期） | **新提案 `737b19b2-…`，deduped=false** |
| create_tag | `36a340be-…` pending（已过期） | **新提案 `0c4baea7-…`，deduped=false** |
| update_record | `87492697-…` pending（已过期） | **新提案 `74de71ed-…`，deduped=false** |

```text
三条旧提案 get_write_status → expired / may_have_committed=false / retryable=true（三条一致）
三条新提案 expires_at = now + ~110s（TTL 120s 正常刷新）
```

- 旧行的 `persisted_status` 仍是 `pending_approval`（惰性物化，零写入），
  但**有效状态**三处（get_write_status / confirm / 去重过滤）都是 `expired`；
- 没有产生重复业务数据：旧行从未被确认，新提案也未确认；
- 无副作用：重放路径是纯只读判断 + 一次正常 INSERT，没有为了返回 expired 而做额外迁移或改写。

---

## 6. 新旧 Proposal 的响应

| 场景 | 响应 |
|---|---|
| 未过期同参数（无显式 id） | `{ ok, proposal_id: 既有, deduped: true, status: 既有有效状态 }` |
| 已过期同参数（无显式 id） | **新建提案**：`{ ok, proposal_id: 新, deduped: false, status: pending_approval }`（旧行不动） |
| 同显式 id、同参数、未过期 | 复用原提案（deduped=true） |
| 同显式 id、同参数、已过期 | **`refuse EXPIRED`**，携带该 proposalId；message 明确「send a new request instead of reusing this proposal id」；不新建（主键占用）、不误报 pending |
| 同显式 id、不同参数 | `PROPOSAL_CONFLICT`（不变） |
| 同参数、outcome_unknown | `OUTCOME_UNKNOWN` 拒绝 + 既有 proposalId（不变） |

MCP 错误映射：`EXPIRED → NOT_FOUND`（远端错误码表无终态档；NOT_FOUND 表示「你引用的活动提案已不存在」，
原始 refusal code 与完整 message 一并下发，AI 能区分「过期」与「从来没见过」）。

---

## 7. get_write_status 一致性

有效状态判定收敛到**同一个函数** `isEffectivelyExpired()`（`status ∈ {pending_approval, approved}`
且 `expires_at <= now`），三处共用：

```text
get_write_status 有效状态   ← isEffectivelyExpired(row, now)
confirm() 的拒绝检查        ← 同一函数（原内联条件替换）
findActiveDuplicate 活动过滤 ← 同一函数的 WHERE 版本
```

E2E 交叉验证：三条过期提案在重放时**没有**返回 pending；同批次的 get_write_status 全部 expired。
「状态查询说 expired、重复请求说 pending」的自相矛盾已消除。

---

## 8. outcome_unknown 重试边界

| 检查 | 结果 |
|---|---|
| 同参数再次请求 | `OUTCOME_UNKNOWN` 拒绝，携带既有 proposalId，**不新建**（集成测试 #4） |
| `expires_at=null` 不受新过滤影响 | ✅（测试 #4 在 120s TTL 下构造，行未被当作过期处理） |
| `get_write_status` | `may_have_committed=true`、`retryable=false`（既有契约，未改动） |
| 真实 E2E | 引用 `P2B2B21_OUTCOME_UNKNOWN_HARDENING_REPORT`（此前已用真实链路验证），本轮未重跑 |

---

## 9. Delivery ID 实际机制（沿用 5.2 审计，本轮无代码改动）

```text
生成：Cloud makeDeliveryId()（每请求新 id，永不复用）
登记：Cloud request-registry（pending 表；finish 唯一收口；无重试/重发）
重连：新连接重新 hello；迟到 res 被丢弃（link_duplicate_res / link_unknown_res）
Desktop：结果缓存键 (grant_ctx, delivery_id)；写工具在准入链 5b 分流，
        早于 request_hash 校验 / 结果缓存 / 在途占位
```

六类场景的区分（结论均沿用 5.2，本轮未发现新风险面）：

| 场景 | 现状 |
|---|---|
| 同一 MCP 请求重复提交 | 提案层去重（deduped=true） |
| 不同 MCP 请求、参数相同 | 提案层去重（同一 proposal_id） |
| 同一 WSS Delivery ID 重复发送 | Cloud 不会发生（无重发）；若外部注入：读路径缓存回放/拒绝，写路径落进提案去重 |
| 不同 Delivery ID、同一 Proposal | 正常：deduped=true |
| Desktop 已处理但响应丢失 | Cloud 端按超时收口（INTERNAL_ERROR，不可重试）；Desktop 侧结果在缓存中，等下一次同 id 查询回放 |
| Desktop 未处理但 Cloud 不知道 | 同上，超时收口；不会自动重投 |

---

## 10. WSS Delivery Replay 支持结论

```text
WSS DELIVERY REPLAY: NOT SUPPORTED
```

按任务书 §5 的边界执行：**当前协议没有可利用的重复派发路径**——Cloud 的 request-registry
没有重试/重发逻辑，超时即收口，因此「重放后是否安全」没有真实触发器。选择方案 A
（保持不支持并文档化），不为全绿引入未设计的幂等协议。

如果未来要加重试，至少需要补三层东西（本轮只记录，不实现）：

1. **稳定的 Delivery ID**：跨连接、跨 Desktop 重启不变（现在是每请求新生成）；
2. **持久化 Receipt**：`(grant_ctx, delivery_id) → 结果` 落 SQLite，且与 Proposal 同事务写入；
   内存 Map 不算数；
3. **响应重放与 outcome_unknown 的交互**：已成功 → 重放缓存；已失败 → 重放错误（不重试）；
   outcome_unknown → 拒绝重放并指向 get_write_status；数据保留期限与清理策略需另定。

同时必须保留：用户**独立发起两次相同操作**永远是两条提案（跨 Client 语义不因去重被合并）。

---

## 11. 跨 Client 去重语义（保持不变）

```text
Client A（bp521-client-a）与 Client B（bp521-client-b）发完全相同的 create_record 参数：
A: deduped=false（本 client 内新提案）
B: deduped=false（独立提案，不同 id）
mcp_write_operations 按 client 计数：A=11、B=1
```

Delivery 层未来若加重放，缓存键仍含 `grant_ctx`，跨 Client 不会互相命中——语义未被本轮触碰。

---

## 12. 三个写工具回归（真实 Desktop + 真实 Cloud）

| 工具 | 正常创建 | 有效重复（未过期） | 过期重复（真实 120s 等待） | 状态查询 | 跨 Grant/Client |
|---|---|---|---|---|---|
| create_record | ✅ pending | ✅ 同 id，deduped=true | ✅ 新提案 deduped=false | ✅ 旧 expired / 新 pending | ✅ B 独立提案 |
| create_tag | ✅ pending → 确认 executed（`result_kind` 路径不变） | ✅ 同 id，deduped=true | ✅ 新提案 deduped=false | ✅ | ✅（B 无 tags:create，工具面正确收敛） |
| update_record | ✅ pending（含 Desktop 版本快照） | ✅ 同 id，deduped=true | ✅ 新提案 deduped=false（新快照） | ✅ | ✅ |

配套回归：`get_write_status`（§7）、TTL 刷新（新提案 `expires_at = now + ~110s`）、
Unknown Field Strip（未改动）、Grant Ownership（未改动）、Parameter Digest（未改动）、
Kill Switch（§14 关闸验证）、Proposal Invalidation（未改动）、Outcome Unknown（§8）。

---

## 13. 测试真实命令与退出码

按任务书要求记录 **Vitest 自身退出码**（`VITEST_EXIT=...; exit $VITEST_EXIT`，不经 tail 包装）：

```text
$ cd /tmp/bp-audit/Desktop && npx vitest run
VITEST_EXIT=0
Test Files  151 passed | 1 skipped (152)
      Tests  2570 passed | 6 skipped (2576)      ← 修复前基线 2563 + 本轮 7 个新用例
Duration  196.33s

$ cd /tmp/bp-audit/cloud && npx vitest run
VITEST_EXIT=0
Test Files  95 passed (95)
      Tests  1854 passed (1854)
Duration  129.72s

$ cd /tmp/bp-audit/Desktop && npx tsc --noEmit -p tsconfig.node.json   → exit 0
$ cd /tmp/bp-audit/Desktop && npx tsc --noEmit -p tsconfig.web.json    → exit 0
$ cd /tmp/bp-audit/cloud  && npx tsc --noEmit                          → exit 0
$ cd /tmp/bp-audit/cloud  && npm run build                             → exit 0
$ cd /tmp/bp521/app        && npx electron-vite build                  → exit 0（产物屏障符号 0）
```

本轮新增 7 个用例（全部在 `tests/integration/remote-write-service.test.ts`，42 个用例全过）：

| # | 用例 |
|---|---|
| 1 | 未过期同参数 → 复用原提案（1 行） |
| 2 | 自然过期后同参数 → 新提案（deduped=false、TTL 刷新），旧行 get_write_status=expired |
| 3 | 显式同 id 已过期 → EXPIRED 拒绝（携带 proposalId），不新建 |
| 4 | outcome_unknown 同参数 → 仍拒绝，不新建（expires_at=null 不受过滤影响） |
| 5 | 跨 Grant 隔离 → 各自新提案 |
| 6 | findActiveDuplicate 过滤矩阵：过期 pending/approved 不命中、活动命中、outcome_unknown（null）命中；默认 now 时四行只剩 outcome_unknown |
| 7 | 原子性：外部写锁下 propose 阻塞至 SQLITE_BUSY；锁释放后查询可见外部行 → PAYLOAD_UNAVAILABLE，行数不变 |

无抖动：两端全量各只跑一次，一次通过；无「重跑只留绿灯」。

---

## 14. 清理结果

```text
Staging Write Gate：已关闭（换实例 gw_d359575c，Kill Switch=1）
写请求拒绝：tools/list → ['get_write_status']；create_record → -32602 Tool not found
Desktop：已停止（9497 释放）
Cloud：已停止（3001 释放）
Staging PostgreSQL：容器 bp521-pg 已删除
Cloud 测试库：容器 brewphase-cloud-test-pg 已删除
测试 User / Grant / Session / Refresh Token / Device Token / 私钥：随容器与 userData 删除
临时 SQLite / userData / fixture：/tmp/bp521* 已删除
端口：3001 / 9497 / 54329 / 54330 均无监听
容器：运行中 0；历史已退出容器 brewphase-cloud-test-pg2 / brewphase-cloud-pg 未触碰
脱敏证据：/tmp/bp521-evidence/（6 份日志；已校验无 JWT）
Production：GET https://api.phase.commitbrew.com/health → 200 {"status":"ok"}
```

---

## 15. Production 隔离

未部署、未改配置、未连生产数据；唯一出网是只读 `GET /health` → 200。
Cloud 全程 `NODE_ENV=staging` + `staging-isolated` + 本机 BASE_URL；
主工作区未读写；全部改动留在 `/tmp/bp-audit` 未提交工作区。

---

## 16. FAIL / BLOCKED / NOT RUN

| 项 | 状态 | 说明 |
|---|---|---|
| 核心修复（过期复用） | ✅ FIXED | 三工具真实 E2E + 120s 真实等待 |
| 事务化（去重+创建） | ✅ VERIFIED | gate 事务 + 测试 7 的 SQLITE_BUSY 串行化证据 |
| outcome_unknown E2E 重跑 | ⏭ 未重跑 | 本轮以集成测试 #4 + 既有 `P2B2B21` 真实链路报告为准，未人为制造不可逆写入 |
| Delivery Replay | ⛔ NOT SUPPORTED | 协议无重发路径；边界与未来要求已文档化（§10） |
| 唯一索引 | ➖ 未采用 | 按任务书决策规则选事务化，理由见 §3 |

### 16.1 必须记录的一个 harness 观察

配对过程中，我手工发的 `POST /mcp-devices/:id/confirm` 返回过一次 401（invalid_token），
但 **60ms 后同一端点收到了一次 200**（Cloud 日志两条记录都在）。查证后确认：
`confirmRegistration()` 的完整流程本来就会由 **Desktop 自己**携带用户凭据调用 confirm
（`registration.ts:354` → `POST /mcp-devices/:id/confirm`），我的手工调用是**多余的**，
它的 401 是 harness 侧的一次性杂音，设备最终 `active`、凭据领取成功、link online、
grants=2，端到端状态一致。结论不变，但「配对必须靠手工 curl 确认」这个印象是错的——
下一轮起只需要 Desktop 侧的 `confirmRegistration()`。

---

## 17. 下一阶段衔接（P2-B2B-5.3）

本阶段把「重复请求」的边界收敛完毕。下一阶段 `Grant Revocation Race & Confirmation
Authorization` 要验证的是另一件事：**Cloud 撤销授权 → Desktop 收到撤销事件**之间的真实时间窗，
以及确认动作在该窗口内的授权判定。本节的「确认时 Grant Guard 复查」只是本地防线，
不构成「分布式撤销竞态已解决」的证明。
