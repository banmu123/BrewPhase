# P2-B2B-5.6 — Durable ACK Outbox 报告

> 阶段目标：让「已经 COMMIT 的业务操作」拥有一份**持久、可恢复、不会重放业务**
> 的完成确认交付路径。
>
> 本阶段**不**增加写入能力、**不**改变撤销语义、**不**承诺强撤销。
> 权威语义见 `Desktop/docs/REMOTE_MCP_WRITE_REVOCATION_CONTRACT.md`（5.5A 冻结）。

---

## 0. 基线与隔离（与任务书的差异，必须先说明）

任务书写的基线是「5.5A 未提交、HEAD `396a8817`、139 项工作区变更」。
实际核验结果不同——**5.5A 已在上一轮被明确要求提交并推送**：

| 项 | 任务书预期 | 实际（已核验） |
|---|---|---|
| 5.5A 状态 | 未提交，139 项变更 | **已提交并推送** `cdb0d49b`，工作区 0 变更 |
| HEAD | `396a8817` | `cdb0d49b`（`cdb0d49b` 之上无新提交） |
| 远程 | 无 | `origin/audit/remote-mcp-write-idempotency` = `cdb0d49b` |

因此「导出补丁再应用」的隔离方式不再需要，改用**更强**的证明：

| 证明项 | 结果 |
|---|---|
| 新 worktree | `/tmp/bp-ack-outbox`，分支 `audit/remote-write-ack-outbox`（新建，未覆盖任何已有分支） |
| 基点 | `cdb0d49b` |
| 5.5A 完整性 | 新 worktree 的 **tree 哈希 = `5c808e345ee9840e973da455b0289fcde7f108fd`**，与 `cdb0d49b^{tree}` 逐字节相同 |
| 原工作区 `/tmp/bp-audit` | HEAD `cdb0d49b`、**0 项变更**（未被触碰） |
| 主工作区 `promo/mcp-directory-submission` | HEAD `5a53721b`、仍为 3 个既有未跟踪文档（本轮未进入、未改动） |
| 本轮 worktree 改动 | **15 个文件（10 改 + 5 新增）**，另有 `node_modules` 软链（不入库） |

`/tmp/bp-audit` 与 `/tmp/bp-ack-outbox` 是同一仓库的两个 worktree（共享 `.git`），
但 HEAD 各自独立——本阶段所有改动只存在于 `audit/remote-write-ack-outbox`。

---

## 1. 原始问题

旧实现（5.5A 及之前）在 `remote-service.confirmWriteWithLease` 里：

```ts
void client.complete(acquired.lease, completed ? 'completed' : 'aborted', decision.kind)
```

`void` + 内部 `catch {}` 意味着：**业务已 COMMIT，但 ACK 发没发出去、丢没丢，
没有任何人知道**。进程在「COMMIT 之后、HTTP 之前」退出，这次完成确认就永久消失，
Cloud 只能等 `expires_at + 3s` 把它物化成 `expired`——于是出现 5.3D 已实测过的
「业务 succeeded / Lease expired」这对不一致。

本阶段要消除的是**这个丢失窗口**，不是「撤销后绝不迟到提交」（那是 5.4 已证伪的命题）。

---

## 2. 5.5A 冻结语义（未改动）

`DISABLED = Cloud Lease Accounting Drained ≠ All Desktop Transactions Terminated`

| 状态 | 新授权 | 已有 Lease | 旧事务可能迟到提交 |
|---|---|---|---|
| ENABLED | 可签发 | 可执行 | 可能 |
| DRAINING | 停发 | 仍可执行 | 可能 |
| DISABLED | 停发 | 不新增，已通过检查的可继续 | 可能 |
| UNKNOWN | 未知 | 未知 | 未知 |

Outbox 只补发**已提交操作**的完成通知，不是重新授权、不是续租、不是重放业务。
5.5A 的确认版本（v1）、账户绑定、多设备独立、撤回规则、四态文案、MCP 描述、
API 语义字段**全部未改**；`docs/REMOTE_MCP_WRITE_REVOCATION_CONTRACT.md` 未被编辑。

---

## 3. 业务 COMMIT 的真实位置（读码结论，非推断）

`Desktop/src/main/application/mcp-tools/write-operation-runner.ts`：

```
db.transaction(fn, { behavior: 'immediate' })
  ├─ getProposal + 逐项比对（grant / tool / digest）
  ├─ claimForExecution（条件 UPDATE，changes 为唯一判据）
  ├─ execute(scoped)          ← 业务 SQL（含写锁内 Lease 复核）
  ├─ markSucceeded(scoped)    ← Proposal → succeeded（同一事务）
  ├─ beforeCommit(scoped)     ← **COMMIT 前最后一个同步钩子**
  └─ return → COMMIT
```

`beforeCommit` 是唯一满足「业务已写、状态已置、事务未提交」且**同步**的位置。
本阶段把 Outbox 插入放在这里（`remote-write-service.execute()` 的回调内、Lease
截止校验之后），没有改事务边界、没有加 await、没有发 HTTP。

---

## 4. 原子性证明

### 4.1 机制

```ts
// remote-write-service.ts — beforeCommit 回调内
if (this.activeLeaseId !== null) {
  enqueueAckOutbox(scoped, {
    leaseId: this.activeLeaseId,
    proposalId: row.proposalId,
    result: 'completed',
    operationStatus: 'executed',
    now: this.now()
  })
}
```

`enqueueAckOutbox` 用同一个 `scoped`（事务句柄）执行 `INSERT ... ON CONFLICT DO NOTHING`，
失败即抛——异常会把整笔事务回滚。

### 4.2 三态一致性

| 情况 | 业务数据 | Proposal | Outbox | 证据 |
|---|---|---|---|---|
| COMMIT 成功 | 已提交 | succeeded | 已持久化 | Service 层测试：`records=1`、`succeeded`、outbox 1 行且 `lease_id` 一致 |
| COMMIT 前抛错 | 回滚 | 回滚 | 不存在 | 单测：事务内 enqueue 后 throw → records 0、outbox 0 |
| Outbox INSERT 失败 | 回滚 | 回滚 | 不存在 | 单测：leaseId=null 触发 NOT NULL → 业务行也不存在 |
| COMMIT 后进程崩溃 | 已提交 | succeeded | **仍存在**（重启后可读） | 重启模拟：新 Worker 实例在同一个库上删除该行 |

没有采用「先提交业务、再另开事务写 outbox」——那正是要消除的丢失窗口。

---

## 5. 数据库迁移

**Migration 25**（`mcp-ack-outbox`），在 Desktop 的数组式迁移里追加，不改历史迁移：

```sql
create table if not exists mcp_ack_outbox (
  outbox_id text primary key not null,
  lease_id text not null,
  proposal_id text not null,
  result text not null,
  operation_status text not null,
  created_at integer not null,
  attempts integer not null default 0,
  next_attempt_at integer not null,
  last_attempt_at integer,
  last_error text,
  last_http_status integer,
  permanent_error text,
  check (result in ('completed', 'aborted'))
);
create unique index if not exists uq_ack_outbox_lease on mcp_ack_outbox (lease_id);
create index if not exists idx_ack_outbox_due on mcp_ack_outbox (next_attempt_at);
```

设计理由：

| 决策 | 理由 |
|---|---|
| `lease_id` 唯一 | 一个 Lease 只允许一条完成确认；重复入队是 no-op，不会产生两条并发 ACK |
| `next_attempt_at` 单列索引 | Worker 只扫「到期」的行，不扫全表 |
| 不存 token / secret | 凭据每次从内存取；表里没有任何可用来冒充设备的材料 |
| 不存业务参数 | 这一行只说「哪个 Lease 的完成确认还没送到」，无法据此重放任何写操作 |
| `permanent_error` 单独一列 | 与「暂时失败」区分：保留行、停止重试、可供诊断，而**不**代表业务失败 |

升级测试：`user_version=20` 的旧库顺序补跑 21–25 后，`mcp_ack_outbox` 与两个索引
都存在；重复 `migrate()` 不抛错、版本不变。

---

## 6. Worker 生命周期

```
业务事务 COMMIT
   └─ outbox 行已存在（同一事务）
        ├─ 立即：confirmWriteWithLease 返回后 void drainOnce()   ← 不等网络
        ├─ 上线：hello_ok → transition('online') → drainOnce() + 每 30s 清扫
        └─ 启动：start() 通过身份门禁后 drainOnce()（离线则失败保留）
```

单循环：`draining` 布尔做进程内互斥，同一条待办不会被两个协程抓走。
`stop()` / `disable()` / 门禁判为 disabled 时停掉 30s 闹钟——**行不删**，
下次开启或重启继续。用户关掉远程访问期间不发任何出站请求。

---

## 7. 重试与幂等规则

| Cloud 响应 | 分类 | 本地动作 |
|---|---|---|
| `200 {ok:true}`（含「已是终态」的幂等返回） | delivered | 删除该行 |
| `401` / `403` | retry | 保留，固定 30s 后重试（等身份恢复） |
| `404 NOT_FOUND` / `BINDING_MISMATCH` | **permanent** | 保留行 + `permanent_error`，不再重试 |
| `400 invalid_arguments` | **permanent** | 同上（属实现缺陷，重试无意义） |
| `5xx` / 超时 / 连接重置 | retry | 保留，`1s × 2^attempts`，上限 60s |
| 无 deviceToken | retry | 保留，不发请求 |

**只有 2xx 算送达**；没有任何「4xx 一律当成功」的捷径。
ACK 带 3s 硬超时（`ACK_TIMEOUT_MS`），避免一条请求挂住整个队列。

重复投递的安全性由 Cloud 保证：`completeLease` 对非 `issued` 的 Lease 只推进
drain、不改终态（5.3D C3/C5 已实测），因此「Cloud 已处理、Desktop 删行前崩溃」
再发一次是幂等的。

---

## 8. 崩溃恢复路径

| 崩溃点 | 结果 | 恢复方式 |
|---|---|---|
| COMMIT 前 | 业务/提案/outbox 全无 | 无待办，可安全重试 |
| COMMIT 后、HTTP 前 | outbox 行在库里 | 下次启动/上线 drain |
| HTTP 发出、响应丢失 | 行仍在（结果未知） | 重试；Cloud 幂等 |
| Cloud 已处理、删行前 | 行仍在 | 重发同一 ACK，不重复执行业务 |
| Worker 中途退出 | 无 in-flight 持久状态，行仍在 | 新实例继续；`attempts` 只增不减 |

没有「永久停在 in-flight」的状态：本表只有「待发 / 永久失败」两种可见形态。

---

## 9. 测试与真实退出码

### 9.1 汇总

| 命令 | 首跑 | 最终 | 退出码 |
|---|---|---|---|
| Desktop `npx vitest run` | 1 文件失败（`mcp-protocol.integration`，缺 `out/mcp/stdio.mjs`） | **155 files / 2642 passed, 6 skipped** | **0** |
| Cloud `npx vitest run` | 环境失败（无测试 Postgres） | **97 files / 1881 passed** | **0** |
| Desktop `tsc -p tsconfig.node.json` | — | 无错误 | **0** |
| Desktop `tsc -p tsconfig.web.json` | — | 无错误 | **0** |
| Cloud `tsc --noEmit` | — | 无错误 | **0** |
| Cloud `npm run build` | — | 成功 | **0** |
| Desktop `electron-vite build` | — | 成功 | **0** |
| 正式产物屏障符号 | — | `BREWPHASE_*_POINT` / `TEST_BARRIER` = **0** | — |

Desktop 用例从 2609 → **2642**（+33），全部是本阶段新增，无删除、无跳过：

| 文件 | 数量 | 覆盖 |
|---|---|---|
| `tests/integration/remote-ack-outbox.test.ts`（新） | 18 | A 原子性 / B 交付与退避 / C 不碰业务 / D 并发与重启 |
| `tests/unit/lease-client-complete.test.ts`（新） | 10 | 200/401/403/404×2/400/500/无凭据/连接拒绝/ws 归一化 |
| `tests/integration/remote-write-service.test.ts`（+） | 5 | 3 条 Service 层原子性 + 2 条启动/上线投递接线 |
| 迁移测试（改） | 0 | 版本断言 24 → 25，并断言新表由旧库升级建出 |

### 9.2 首跑失败（保留 + 定位）

1. **`mcp-protocol.integration.test.ts` — SdkError: Connection closed**
   根因：新 worktree 没有构建产物 `out/mcp/stdio.mjs`（该文件不入库）。
   处理：`npm run mcp:build` 后单跑 7/7 通过，全量重跑无失败。
   与代码改动无关，属环境缺失。

2. **2 条新接线测试超时（开发中，非最终）**
   根因：`cloudOrigin` 在测试里是 `ws://`，`fetch` 抛 `unknown scheme`，ACK 永远
   `retry network`。这是**实现层的真实脆弱点**（生产是 https 才没暴露），
   已在 `createLeaseClient` 里加入 `ws→http / wss→https` 归一化，并补一条单测。

3. **Cloud 首跑 global-setup 失败**
   根因：上一阶段收尾删掉了测试 Postgres。启动新容器（`brewphase-audit-56-pg`）后
   1881/1881 通过。属环境缺失。

---

## 10. 明确未修改的部分

| 范围 | 状态 |
|---|---|
| Lease 签发 / 校验 / 过期规则 | 未改 |
| DRAINING / DISABLED 状态转换、Kill Switch 时间判定 | 未改 |
| `LEASE_COMMIT_MARGIN_MS` / `LEASE_TTL_MS` / drain grace | 未改 |
| 业务 SQL、事务开始/提交/回滚语义 | 未改（只在同一事务内多插一行） |
| 5.5A 确认版本、账户绑定、多设备、撤回、四态文案、MCP 描述、API 字段 | 未改 |
| MCP 写入工具面 / 工具数量 | 未改 |
| `promo/mcp-directory-submission`、Registry 信息 | 未触碰 |
| Production | 未调用、未部署、未写入 |

---

## 11. 剩余风险

| # | 风险 | 影响 | 现状 |
|---|---|---|---|
| R1 | `operation_status` 固定写 `executed` | 旧实现发的是 `decision.kind`（可能是 `already_applied`/`replayed`）；Cloud 的 `result` 列因此少了这层区分 | 已知精度损失；不影响 Lease 终态与业务正确性。若要恢复，需要把 decision 提前到事务内可知——当前架构做不到 |
| R2 | `aborted` ACK 未持久化 | 未执行（回滚）的租约若 ACK 丢失，只能等 `expires_at+3s` 排空 | 有意为之：没有业务提交，不需要持久待办；Cloud 会自行收敛 |
| R3 | 跨进程重复投递 | 两个进程同时 drain 可能各发一次同一 ACK | Cloud 幂等（终态不改），删除为主键精确删除；不产生第二条业务操作 |
| R4 | 永久失败无 UI | `permanent_error` 行只在库里可查 | 无界面入口；建议下一步在设置页加「待确认的完成通知（N）」只读计数 |
| R5 | 退避只在在线/启用时推进 | 长期离线时 `next_attempt_at` 不会被推进（也不该推进） | 恢复上线后立即重试；不会丢 |
| R6 | 30s 清扫是固定间隔 | 大量待办时最坏延迟 30s | 可接受；`confirm` 后已立即尝试一次 |
| R7 | #9 仍「有条件成立」 | 与本阶段无关，未被改变 | 5.4 结论继续有效：DISABLED 后仍可能迟到提交 |

---

## 12. Preview/Beta 的真实可承诺范围

可以说：

- 远程写入使用**有时限的执行租约**，每次写入需本机两步确认；
- Kill Switch 会**停止签发新租约**，并按 TTL + 宽限窗口排空 Cloud 侧租约账；
- 业务提交后，完成通知会**持久化并自动重试**，重启/断网后可恢复；
- 已提交的操作不会因为 ACK 丢失而被重复执行。

不能说：

- 「DISABLED 之后不会再有提交」（5.4 已证伪）；
- 「ACK 一定能在 X 秒内送达」（网络与 Cloud 可用性不受控）；
- 「exactly-once」（本阶段没有、也不声称提供）。

---

## 13. 必答问题

**如果业务 COMMIT 已成功，但 Desktop 一直无法向 Cloud 完成 ACK，系统会如何表现？**

1. **本地业务数据已提交**：records/tags 等业务行存在，重启后仍在。
2. **Proposal 的业务状态保持 `succeeded`**：不会因为 ACK 失败被改写成 failed。
3. **ACK Outbox 保留**：`mcp_ack_outbox` 里有一行，`attempts` 递增，`next_attempt_at`
   按退避推进；永久失败时 `permanent_error` 有值但行仍保留。
4. **Cloud Lease Accounting 的最终状态可能暂时未知**：租约可能仍是 `issued`，
   直到收到 ACK 或 `expires_at + 3s` 后被物化为 `expired`。
5. **系统恢复后继续发送完成通知**：进程重启、WSS 重新上线、用户重新开启远程访问，
   都会触发扫描与重试。
6. **不会因为 ACK 未完成而重新执行原业务操作**：Worker 只调
   `/device/leases/:id/complete`，不申请 Lease、不调用任何写工具。

对外可解释的口径：**「写入已完成；完成确认尚未送达，系统会在恢复后自动补发。」**
而不是「写入失败，请重试」。

---

## 14. 最终结论

| 验收项 | 状态 | 依据 |
|---|---|---|
| 5.5A 变更在隔离快照中完整保留 | ✅ PASS | tree 哈希逐字节相同 |
| 原工作区与 promo 未修改 | ✅ PASS | 0 变更 / 3 个既有未跟踪文档未动 |
| 业务数据 + succeeded + outbox 同事务 | ✅ PASS | Service 层测试 + 事务回滚测试 |
| COMMIT 前崩溃不留孤立业务数据 | ✅ PASS | 事务内 throw / INSERT 失败两条 |
| COMMIT 后崩溃可恢复 ACK | ✅ PASS | 重启模拟（新 Worker 处理遗留行） |
| Cloud 重复 ACK 幂等 | ✅ PASS | Cloud `completeLease` 终态不改（5.3D C3/C5 + 本轮路由未改） |
| ACK 失败不触发业务重放 | ✅ PASS | Worker 无业务调用；测试断言 records 不变 |
| 启动与网络恢复自动扫描 | ✅ PASS | 接线测试：启动 + 上线后真实投递一次 |
| 认证不可用不丢 Outbox | ✅ PASS | 401 → retry 30s，行保留 |
| 5.5A 冻结语义无回退 | ✅ PASS | 契约/文案测试全过；产物中旧强语义文案 0 处 |
| Desktop / Cloud 回归 | ✅ PASS | 2642 / 1881，退出码 0 |
| 报告完整记录证据与限制 | ✅ PASS | 本文 |

**阶段结论：P2-B2B-5.6 PASS**（范围限定：ACK 交付可靠性；不含撤销时间保证）。

### 最终提交状态（本节为事后补记，与上文的执行时状态分开）

| 时点 | 状态 |
|---|---|
| 报告成文时 | 改动只在 `/tmp/bp-ack-outbox` 工作区，未 commit / 未 push |
| **最终** | 已提交 **`cb677163`**（15 文件，+1712 / −15）并推送到 `origin/audit/remote-write-ack-outbox`，ahead/behind `0/0` |

未 merge、未部署、未触碰 `promo/mcp-directory-submission` 与主工作区。
（5.6.1 报告中上一行「14 文件 / 10 改 + 4 新增」以及「未 push」的旧描述已在此更正；
执行过程的首跑失败记录保持不变，见 §9.2。）
