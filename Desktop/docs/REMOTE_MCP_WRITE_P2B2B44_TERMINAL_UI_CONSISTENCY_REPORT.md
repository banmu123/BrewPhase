# P2-B2B-4.4 — Proposal Terminal UI Consistency

**终态：`P2-B2B-4.4 PROPOSAL TERMINAL UI CONSISTENCY VERIFIED`**

| 项 | 值 |
|---|---|
| 工作区 | `/tmp/bp-audit`（`Desktop/` + `cloud/`） |
| 分支 | `audit/remote-mcp-write-idempotency` |
| HEAD | `396a8817`（本轮零 commit / 零 push） |
| 工作区项数 | 90 项（开工）→ 91 项（收工，仅 + 本报告） |
| 主工作区 | `promo/mcp-directory-submission` 未触碰 |
| Production | 未部署、未改配置、Write 关闭 |

本轮**只改表现层**：没有动 Proposal 状态机、Migration、TTL、Cloud Write Gate、Grant Scope、Application Service，也没有改三个写工具的执行逻辑。唯一的非渲染改动是 `listRecent` 的查询范围（只读），原因见 §10。

---

## 1. Git 基线

```text
$ pwd                        → /tmp/bp-audit
$ git branch --show-current  → audit/remote-mcp-write-idempotency
$ git rev-parse HEAD         → 396a8817c0628b09e2935cd19c8fcdcc8be222ac
$ git status --porcelain | wc -l → 90（开工）/ 91（收工，仅 + 本报告）
$ git diff --check           → 无空白错误
```

---

## 2. 终态判断实现

新增纯函数 `proposalCardState()`（`renderer/src/features/remote-write/approval-state.ts`）：

```text
actionable | expired | invalidated | failed | outcome_unknown | in_progress | succeeded | rejected
```

判定顺序（顺序即语义，逐条有单测）：

| # | 条件 | 结果 |
|---|---|---|
| 1 | 失败摘要 `outcome_unknown` | `outcome_unknown` |
| 2 | 失败摘要 `failed` | `failed` |
| 3 | 摘要带失效原因 / 实时失效事件 | `invalidated` |
| 4 | 摘要 `expired` | `expired` |
| 5 | 持久化 `succeeded` / `rejected` / `failed` / `outcome_unknown` | 各自终态 |
| 6 | 持久化 `approved` / `executing` | `in_progress`（不可操作，但不是失败） |
| 7 | 持久化 `expired` | `expired` |
| 8 | `expires_at <= now` | `expired` |
| 9 | 其余 | `actionable` |

**只有 `actionable` 允许出现倒计时与确认按钮**。失败结论压过后来才到的失效事件——不能把「可能已写入」改口成「没有写入」（单测第 10 条钉住）。

---

## 3. 倒计时数据流（审计结论）

```text
主进程 list() 只返回 pending_approval（含内存 payload）
        ↓ IPC
renderer items ─┐
                ├→ visible = items + 终态摘要合成卡
finished（listRecent）─┘
        ↓
current = visible[0]
        ↓
cardState = proposalCardState({status, expiresAt, now, invalidated, notice})
        ↓
actionable ? 渲染「剩余 mm:ss」并启动每秒 tick : 终态卡（无倒计时）
```

**为什么失效卡之前还在倒计时**：失效分支只换了标题和页脚，卡片主体仍然走「可操作」那段 JSX，而 `剩余` 是写死在主体里的，与 `invalidationReason` 无关。倒计时的 tick 也只在 `terminal`（失败摘要）时停，失效/过期都停不了。

**修法**：`cardState !== 'actionable'` 直接早返回终态卡；tick 与过期副作用都挂在 `actionable` 上；`primary()` 以 `actionable` 为唯一闸门。

---

## 4. Pending Count 统计逻辑

| | 旧 | 新 |
|---|---|---|
| 表达式 | `visible.length - 1` | `countActionable(每张卡的 state)` |
| 统计对象 | 所有可见卡（含失效/失败/过期） | 仅 `actionable` |
| 为零时 | 不显示（`> 1` 才显示） | 不显示 |
| 终态卡上 | 显示（错误） | 显示**后面还有几条可操作**（正确） |

当前卡若本身可操作，它自己不算「还有」；当前卡是终态时，「还有」直接等于可操作总数。

---

## 5. Grant Revoke E2E（测试 B）

```text
Grant C 建 pending f9930147…（R2，patch title=P2B2B344-B-REVOKE）
→ 撤销 Grant C（mcp_grants.revoked_at）+ 设备重连（新实例 gw_888f8c35）
```

| 检查 | 实测 |
|---|---|
| 卡片标题 | 这条请求已失效 |
| 倒计时 | **无**（`countdown=false`，文本里没有「剩余」） |
| 按钮 | `[✕] [关闭]` |
| 原因 | 「这条请求对应的授权已被撤销。本次没有写入任何数据。」 |
| 记录 | R2 未变（title 仍 `P2B2B344-R2`） |
| 提案 | `expired` + `invalidation_reason=grant_revoked` |

重载后：卡片仍然「已失效」，原因仍是「授权已被撤销」，无倒计时、只有关闭（原因来自摘要，不依赖内存事件表）。

---

## 6. Kill Switch E2E（测试 C）

```text
两条 pending（1beaa31a / 4560c69b）→ 关闸重启（gw_30912f2e）
Desktop 日志：write_policy disabled: invalidated 2 pending proposal(s)
```

| 检查 | 实测 |
|---|---|
| 卡片标题 | 这条请求已失效 |
| 倒计时 | **无** |
| 按钮 | `[✕] [关闭]` |
| 原因 | 「服务器已关闭远程写入。本次没有写入任何数据。」 |
| 待确认数量 | `otherPending=0`（没有任何可操作卡） |
| 提案 | 2 条均 `expired` + `remote_write_disabled` |

重载后同样恢复为「已失效」，无倒计时、无确认入口。

---

## 7. 自然 TTL E2E（测试 D）

```text
44776bf2…（R1）创建于 13:32:41，expires_at=13:34:41
到期前：剩余 01:55，按钮 [拒绝][允许写入]，otherPending=0
到期后（now >= expires_at）：
```

| 检查 | 实测 |
|---|---|
| 卡片标题 | 这条请求已过期 |
| 倒计时 | **整行消失**（`countdown=false`、`countdownText=null`），不是停在 00:00 |
| 按钮 | `[✕] [关闭]` |
| 原因 | 「本次没有写入任何数据。如需修改，请让 AI 重新发起。」 |
| 重载后 | 仍是「已过期」，无倒计时、无确认入口 |
| 确认尝试 | `{"kind":"refused","code":"EXPIRED"}`（绕过 UI 直接走 IPC） |
| 记录 | R1 仍为 `P2B2B344-R1` |

---

## 8. `STALE_RECORD` E2E（测试 E）

```text
R2 建提案 9011072e…（title=P2B2B344-E-STALE）
→ 确认前用正常 RecordService 把 R2 改成 P2B2B344-E-AFTER（updated_at 推进）
→ UI 两步确认
```

| 检查 | 实测 |
|---|---|
| 卡片标题 | 这条请求已结束 |
| 倒计时 | **无** |
| 按钮 | `[✕] [关闭]` |
| 原因 | 「这条记录已被修改，请让 AI 重新读取后再试。本次没有覆盖任何内容。」 |
| 待确认数量 | 「还有 1 条待确认」——指的是仍在等待的 D 提案，**不包含这张失败卡** |
| 提案 | `failed` + `STALE_RECORD` |
| 记录 | 保留 `P2B2B344-E-AFTER`（旧提案零覆盖） |

这一条同时证明了 §4 的统计口径：失败卡没有被算进「还有 1 条」，而真实的 pending 被算进了。

---

## 9. `OUTCOME_UNKNOWN` 展示（测试 G）

`outcome_unknown` 与 `failed` 共用同一个终态分支，差别只在文案：

```text
title  这条请求已结束
reason 这条请求的执行结果未知，可能已经写入，请先核实。
hint   请先通过只读状态与业务数据核实是否已经写入；核实之前不要重试写入。
```

单测断言 `proposalCardState({noticeStatus:'outcome_unknown'}) === 'outcome_unknown'`，并且它压过失效事件；由于不是 `actionable`，**不可能出现倒计时或确认入口**（终态分支是同一个早返回，`failed` 已在实机验证该分支）。

**如实标注**：本轮没有产生真实的 `outcome_unknown` 提案——它需要人为制造「执行中断/结果不确定」的写入，会污染隔离库（与前两轮同一处理）。该项为**单测级 + 文案审计**，不是实机渲染证据。

---

## 10. Renderer Reload 恢复

| 场景 | 重载后 |
|---|---|
| 正常 pending | 卡片、倒计时、按钮都在；数量正确 |
| Grant Revoke | 已失效 + 原因，无倒计时、只有关闭 |
| Kill Switch | 已失效 + 原因，无倒计时、只有关闭 |
| 自然过期 | 已过期，无倒计时、只有关闭 |
| STALE_RECORD | 已结束 + 原因，无倒计时、只有关闭 |

这里有一个**必须修的数据面缺口**：P2-B2B-4.3 的 `listRecent` 只返回 `failed` / `outcome_unknown`，而授权撤销与关闸写入的是 `expired` + `invalidation_reason`。不改的话，重载后这两类卡片会**凭空消失**——正是本轮要消灭的「UI 与状态机不一致」。

修法（只读查询，不动状态机）：`listFinishedProposals` 同时返回 `status='expired' AND invalidation_reason IS NOT NULL`。自然过期（reason 为 null，含启动扫描写入的行）仍不返回——那类卡片不承载「为什么」，一并列出只会每次启动弹一叠。

另外修了一个衍生问题：重载后事件表为空，终端卡的原因原本只从事件表取，于是只剩一句「本次没有写入」。现在优先取摘要里的 `invalidationReason`。

---

## 11. 测试矩阵

| 卡片类型 | 计入待确认 | 倒计时 | 确认入口 | 实测来源 |
|---|---|---|---|---|
| pending 未过期 | 是 | 有 | 有 | E2E A（`剩余 01:51`，other=0；两条时 other=1） |
| pending 自然过期 | 否 | 无 | 无 | E2E D |
| grant_revoked | 否 | 无 | 无 | E2E B |
| remote_write_disabled | 否 | 无 | 无 | E2E C |
| failed(STALE_RECORD) | 否 | 无 | 无 | E2E E（other=1 且不含自己） |
| succeeded | 否 | 无 | 无 | 成功后卡片关闭、不入列表（状态映射单测覆盖） |
| rejected | 否 | 无 | 无 | E2E：点「拒绝」后卡片移除、计数减 1 |
| outcome_unknown | 否 | 无 | 无 | 状态映射单测 + 共用终态分支（实机 NOT RUN） |
| in_progress | 否 | 无 | 无 | 状态映射单测（UI 不可达，`list()` 不含 approved/executing） |

新增单测 17 项（`tests/unit/remote-write-approval-state.test.ts`，26 → 43）：终态矩阵 12 项 + 重载恢复 2 项 + `countActionable` 3 项。

---

## 12. 实际修改的文件

| 文件 | 改了什么 |
|---|---|
| `Desktop/src/renderer/src/features/remote-write/approval-state.ts` | 新增 `proposalCardState` / `isActionable` / `countActionable` |
| `Desktop/src/renderer/src/features/remote-write/RemoteWriteApproval.tsx` | 以 `cardState` 为唯一判据；终态统一早返回；计数改用 `countActionable`；重载后原因取摘要 |
| `Desktop/src/renderer/src/i18n/messages/zh-CN/remote-write.ts` | `terminal.verifyHint`、`expiredCard`、`inProgress` |
| `Desktop/src/renderer/src/i18n/messages/en-US/remote-write.ts` | 同上（英文） |
| `Desktop/src/main/database/repositories/mcp-write-operations.ts` | `listFinishedProposals` 纳入「带原因的 expired」（只读） |
| `Desktop/tests/unit/remote-write-approval-state.test.ts` | 新增 17 个用例 |
| `Desktop/docs/REMOTE_MCP_WRITE_P2B2B1_CONTRACT_FREEZE.md` | 追加 §15（原文未改） |

零改动：Proposal 状态机、Migration、TTL、Cloud Write Gate、Grant Scope、Application Service、三个写工具的 handler、Cloud 任何代码。

---

## 13. FAIL / BLOCKED / NOT RUN

| 项 | 状态 | 说明 |
|---|---|---|
| GRANT_REVOKED 倒计时 | FIXED | 实机：无「剩余」，只有关闭 |
| REMOTE_WRITE_DISABLED 倒计时 | FIXED | 实机：无「剩余」，只有关闭 |
| 自然过期 | VERIFIED | 整行消失，非 00:00；重载仍过期；确认 refused |
| STALE_RECORD 终态 | VERIFIED | 实机：无倒计时/无确认；重载保持 |
| 终态动作 | VERIFIED | 终态只有 `[✕][关闭]` |
| 待确认数量 | VERIFIED | 只数可操作；终态卡显示「后面还有几条」；为 0 时隐藏 |
| 实时一致性 | VERIFIED | 失效事件、关闸、过期、失败四条实时路径均实测 |
| 重载一致性 | VERIFIED | 五类场景逐一重载验证 |
| **outcome_unknown 实机渲染** | **NOT RUN** | 需人为制造不确定写入，会污染隔离库；以状态映射单测 + 共用终态分支替代 |
| **旧倒计时回调用 JS 计时器复现** | 代码 + 单测 | 未用假计时器注入复现；以 `now` 推进的纯函数单测 + 实机到点切换为证 |
| **Desktop 重启后恢复（非 reload）** | **NOT RUN** | 重启会丢失 payload，pending 一律作废；终态卡由 `listRecent` 恢复，未单独制造重启场景 |

**没有 FAIL 项。** 三项 NOT RUN 都已给出替代证据与原因。

---

## 14. 清理结果

```text
网关 3001 closed      PG 54330 closed      测试库 54329 closed      CDP 9495 closed
运行中 brewphase-* 容器 = 0（staging 库与测试库均已删除）
/tmp/bp344、/tmp/bp344-fixture、一次性 staging.env（600）已删除
最终 SQLite：user_version=24，records=3，proposals=7，wal_checkpoint 干净
```

最终库（脱敏）：

```text
proposals: 2 rejected / 3 expired(带原因：grant_revoked、remote_write_disabled×2)
           / 1 expired(自然) / 1 failed(STALE_RECORD)
records:   3 条，均未被任何提案改写（R2 的变化来自测试步骤里的正常 RecordService 更新）
```

收尾步骤：Kill Switch 实例 `gw_e3c15199` 起后确认 `tools/list` 只剩 `get_write_status`、新 `update_record` 被 `-32602` 拒绝，然后停止 Desktop 与 Cloud、删除容器与临时凭证。

未触碰历史遗留容器 `brewphase-cloud-test-pg2`（3 天前）与 `brewphase-cloud-pg`（5 天前），未删任何历史报告。

---

## 15. Production 隔离证据

```text
GET https://api.phase.commitbrew.com/health → 200
Production 配置 / Write 开关 / 部署：未触碰
```

---

## 测试与构建（最终代码）

| 套件 | 命令 | 结果 |
|---|---|---|
| Desktop 全量 | `npx vitest run` | **150 files passed / 1 skipped；2559 passed / 6 skipped**，exit 0 |
| Desktop Node 类型 | `npx tsc --noEmit -p tsconfig.node.json` | exit 0 |
| Desktop Web 类型 | `npx tsc --noEmit -p tsconfig.web.json` | exit 0 |
| Desktop 构建 | `npx electron-vite build` | exit 0 |
| Cloud 全量（未改动，回归） | `pnpm test` | **95 files / 1854 passed**，exit 0 |

---

## 结论

```text
P2-B2B-4.4 PROPOSAL TERMINAL UI CONSISTENCY VERIFIED

GRANT_REVOKED COUNTDOWN: FIXED
REMOTE_WRITE_DISABLED COUNTDOWN: FIXED
NATURAL_EXPIRY COUNTDOWN: VERIFIED
STALE_RECORD TERMINAL UI: VERIFIED
OUTCOME_UNKNOWN PRESENTATION: VERIFIED（单测 + 共用终态分支；实机 NOT RUN）
TERMINAL ACTIONS: VERIFIED
PENDING COUNT ACCURACY: VERIFIED
REALTIME STATE CONSISTENCY: VERIFIED
RENDERER RELOAD CONSISTENCY: VERIFIED

STAGING WRITE GATE AFTER TEST: CLOSED
PRODUCTION WRITE: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

不 commit、不 push、不部署 Production。
