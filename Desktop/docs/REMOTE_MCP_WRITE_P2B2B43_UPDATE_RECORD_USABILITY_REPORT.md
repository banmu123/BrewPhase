# P2-B2B-4.3 — Update Contract Usability & Terminal Proposal UX

**终态：`P2-B2B-4.3 UPDATE RECORD USABILITY & TERMINAL STATE VERIFIED`**

| 项 | 值 |
|---|---|
| 工作区 | `/tmp/bp-audit`（`Desktop/` + `cloud/`） |
| 分支 | `audit/remote-mcp-write-idempotency` |
| HEAD | `396a8817`（本轮零 commit / 零 push） |
| 工作区项数 | 89 项（开工）→ 90 项（收工，仅 + 本报告） |
| 主工作区 | `promo/mcp-directory-submission` 未触碰 |
| Production | 未部署、未改配置、Write 关闭 |

本轮**有产品代码改动**，范围限定在两个已知缺口：版本快照改由 Desktop 生成、失败提案的终态呈现。没有新增工具、没有新增 scope、没有改 State Machine。

---

## 1. `expected_updated_at` 的旧实现审计

| 问题 | 旧答案（读代码得出） |
|---|---|
| 谁生成 | **调用方**（AI）。Schema 里是必填 `z.number().int()` |
| 在哪验证 | `RecordService.updateForMcp`：`current.updatedAt !== expectedUpdatedAt → STALE_RECORD`（`record-service.ts:346-354`） |
| Proposal 是否存版本快照 | 存了，但存的是**调用方给的数字**，与真实记录版本没有绑定关系 |
| 二次确认是否重比版本 | 是，`execute()` → `runHandler` → `updateForMcp` 在事务内重读记录比较 |
| Proposal 是否有目标 record | 有，`params.record_id`，且 `propose()` 会做一次只读存在性检查 |
| 能否从可信上下文取 Record | 能。`getRecord(this.db, recordId)` 就在 Desktop 主进程里，一直可用 |
| `STALE_RECORD` 如何影响 Proposal | `execute()` 的 catch → `failProposal(..., 'STALE_RECORD')`，终态 `failed`，`failure_class=validation_failed` |
| 为什么 UI 没反映终态 | `list()` 只返回 `pending_approval`；渲染层在确认被拒后只设了 `errorKey`，没有把卡片切终态，也没有任何「刚结束」的数据来源——卡片就一直停在原地 |

**根因是两件事**：版本号来自不受信的一方（可用性问题）；终态只存在于数据库，界面没有获取它的通道（一致性问题）。

---

## 2. 新旧调用合约差异

```text
旧：update_record({ record_id, expected_updated_at, patch })
新：update_record({ record_id, patch })            ← expected_updated_at 可选、废弃
```

| 维度 | 旧 | 新 |
|---|---|---|
| 必填字段 | `record_id` + `expected_updated_at` + `patch` | `record_id` + `patch` |
| 版本来源 | 调用方 | Desktop 读 `records.updated_at` |
| 调用方伪造值 | 直接生效 | 被覆盖，不进快照/摘要/锁 |
| 实际需要 scope | 隐含 `records:read`（否则拿不到版本） | 仅 `records:update`（**未新增 scope**） |
| 旧客户端 | — | 继续传不报错，值被忽略（字段仍在 schema 里，`.strict()` 不会拒） |

Cloud 与 Desktop 两侧 schema 与描述逐字一致（一致性测试通过）；JSON Schema 的 `required` 里已不含 `expected_updated_at`。

---

## 3. 服务端可信版本快照

`propose()` 里，在**算摘要之前**插入一段（`remote-write-service.ts`）：

```ts
if (toolName === 'update_record') {
  const recordId = params.record_id as string
  const current = getRecord(this.db, recordId)
  if (!current) return refuse('NOT_FOUND', `record ${recordId} not found`)
  params = { ...params, expected_updated_at: current.updatedAt }   // 覆盖外部值
}
const paramsDigest = digestParams(params)
```

要点：

1. **来源可信**：读的是本机 SQLite，读者是主进程，不经过网络；
2. **覆盖而非合并**：调用方传 `1` 也好、传真值也好，都被替换为当前版本；
3. **一次读取两用**：存在性检查与取版本是同一次读，不存在的记录在建提案前就 `NOT_FOUND`（不留幽灵提案）；
4. **摘要包含快照**：`params_digest` 因此变成「同一 record + 同一 patch + 同一版本」，重复请求的语义更准（§4）；
5. **身份边界未变**：仍然只接受认证上下文的 `grantId` / `clientId`，`record_id` 必须在本机库里——不能凭 id 跨设备读别人的库。

---

## 4. Proposal 的版本持久化

| 问题 | 答案 |
|---|---|
| 存在哪 | `payloads` Map 里的规范化 `params`（`expected_updated_at` = 快照） |
| 是否落库成列 | 否。落库的是它的哈希（`params_digest`），可用于核对「提案基于哪个版本」 |
| 为什么不加列 | payload 本身就是内存态：进程重启后正文消失，提案一律 `expireProposal`（`PAYLOAD_UNAVAILABLE`），加一列只会变成永远读不到的死字段 |
| 重启后能否执行 | 不能，且是设计如此（`recoverOnStartup` 把 pending/approved 全置 `expired`） |

也就是说：**快照与它保护的内容同生命周期**，不存在「快照还在、正文没了」的半截状态。

---

## 5. 第二次确认时的乐观锁

```text
confirm()
  → 状态/TTL/Grant 三重校验
  → runClaimedWriteOperation（BEGIN IMMEDIATE）
       ├ 条件 UPDATE: approved → executing（changes===1 才算抢到）
       ├ runHandler → updateForMcp
       │     current = getRecord(scoped, recordId)
       │     current.updatedAt !== params.expected_updated_at  →  STALE_RECORD
       ├ markSucceeded（与业务写入同一事务）
       └ 任一步抛错 → 整笔回滚，提案回 approved 或落 failed
```

读与写在同一事务里，中间没有 await，也没有「先比较、后另开事务写」的窗口。比较失败时业务写入根本没有发生——不是「写了再回滚」，是**从未执行**。

---

## 6. 最小 Scope 验证

Grant A：`records:update` + `proposals:read`。**无** `records:read` / `records:create` / `tags:create`。

```text
tools/list（开闸）→ count 2
  - get_write_status   readOnly=true
  - update_record      readOnly=false

create_record / create_tag / get_record 直调 → 403
```

整轮 E2E 没有调用过任何读工具，也没有为了拿版本号而扩权——因为版本号已经不需要 AI 提供了。

---

## 7. 正常更新 E2E（测试 A）

```json
{"record_id":"d0057ddb-bb32-48a2-a26f-b540322419a4",
 "patch":{"title":"P2B2B343-REMOTE-UPDATE-TEST"}}
```

```text
→ pending_approval  d1d49dcb-2064-4d85-bc8c-1e815b613ab4  executed:false
  记录未变：title=P2B2B343-UPDATE-TARGET  updated_at=1796908468475
→ UI「允许写入」→ 复核态（记录仍未变）
→ UI「确认写入」→ succeeded
```

结果：

| 字段 | 前 | 后 |
|---|---|---|
| `title` | P2B2B343-UPDATE-TARGET | **P2B2B343-REMOTE-UPDATE-TEST** |
| `note` | 原始内容一 | 原始内容一（保留） |
| `carrier` | text | text（保留） |
| `created_at` | 1796908468475 | **1796908468475**（未重置） |
| `updated_at` | 1796908468475 | 1796908490352 |
| `records` | 3 | 3 |

`entity_id` = `d0057ddb…`，与 SQLite 一致。

---

## 8. `STALE_RECORD` E2E（测试 B）

```text
1. 用 R2 建提案（不传版本）     43c23690…  pending
2. 确认前用正常 RecordService 把 R2 改成 P2B2B343-STALE-AFTER
   → updated_at 1796908495049
3. UI 两步确认
```

```text
DB        R2 title=P2B2B343-STALE-AFTER  updated_at=1796908495049（旧提案未覆盖）
proposal  failed  last_error_code=STALE_RECORD
查询      status=failed  may_have_committed=false  retryable=true
          error_code=STALE_RECORD  failure_class=validation_failed
重复确认  {"kind":"refused","code":"EXECUTION_FAILED"}  ← 终态不会被再次执行
records   3（无部分更新、无新增）
```

版本冲突通过**正常服务路径**制造，没有直接改 `updated_at`。

---

## 9. UI 终态展示

确认被拒的同一刻（无需刷新、无需重开）：

```text
title   这条请求已结束
buttons [✕] [关闭]                  ← 没有「允许写入」/「确认写入」
text    修改记录 | P2B2B343-STALE-TARGET · 787ca1c0…
        这条记录已被修改，请让 AI 重新读取后再试。本次没有覆盖任何内容。
        这条请求不会再次执行；如需修改，请让 AI 重新发起。
        ← 没有「剩余 01:23」
```

对照修前：卡片仍显示倒计时与可点的「确认写入」。现在倒计时被移除（`terminal` 时不起 tick、不渲染剩余），按钮只剩关闭。

机制：确认返回 `refused` 后立刻调 `remoteWrite.listRecent()`（只读 IPC），主进程按 `updated_at` 返回近期 `failed` / `outcome_unknown` 的摘要，渲染层据此把卡片切成终态。

---

## 10. Reload 后状态恢复

```text
$ ui.cjs reload        → RELOADED
snap
title   这条请求已结束
buttons [✕] [关闭]
text    这条记录已被修改…本次没有覆盖任何内容。 / 这条请求不会再次执行…
```

修前：`list()` 只返回 pending，重载后卡片**直接消失**——用户会以为「可能写成功了」。现在终态由主进程提供，重载后仍然可见。

代价（如实记录）：重载后的卡片没有「记录标题 → 新标题」的对比行，因为 payload 只存在内存里、`listRecent` 刻意不返回参数。结论与原因仍然完整。

---

## 11. Grant Revoke（测试 D）

用与 A 同用户同设备的 Grant C（`records:update` + `proposals:read`）建一条 pending 提案 `91784519…`，然后在 Cloud 侧撤销该 Grant 并让设备重连：

```text
proposal  91784519  →  expired  invalidation_reason=grant_revoked
记录      title 仍为 P2B2B343-REMOTE-UPDATE-TEST  updated_at 未变
UI        「这条请求已失效 / 这条请求对应的授权已被撤销。本次没有写入任何数据。」
          buttons [✕] [关闭]
确认      {"kind":"refused","code":"EXPIRED"}
Grant C   tools/list → 403（invalid_token）
```

旧 Proposal 不能被确认执行，原记录零变化。

---

## 12. `get_write_status` 结果

| 场景 | 返回 |
|---|---|
| 正常成功 `d1d49dcb` | `succeeded`，`entity_id=d0057ddb…`，`may_have_committed=true`，无 `result_kind` |
| 陈旧版本 `43c23690` | `failed`，`error_code=STALE_RECORD`，`may_have_committed=false`，`retryable=true` |
| 另一 Grant 查询 A 的提案 | `NOT_FOUND`，与「不存在」逐字相同 |
| 重复查询 3 次 | `records=3 / proposals=5`、title、status 全部未变 |

---

## 13. 字段保留验证（测试 C）

一次调用同时塞入伪造版本与身份字段：

```json
{"record_id":"d0057ddb…","expected_updated_at":1,
 "patch":{"note":"字段边界验收"},
 "grant_id":"forged-grant","user_id":"forged-user","device_id":"forged-device",
 "approved":true,"confirm":true,"auto_approve":true}
```

```text
→ pending 576904a6…（伪造值未报错，被剥离/覆盖）
→ 同 patch 不传版本 → 同一个 proposal_id，deduped:true（摘要一致）
→ 两步确认 → succeeded
```

落库核对：

```text
title      P2B2B343-REMOTE-UPDATE-TEST   ← 未被 version/created_at 影响
note       字段边界验收                    ← 只有合法字段生效
carrier    text                           ← 不可改，保持
created_at 1796908468475                  ← 未重置
grant_id   2bb8487d…（Grant A 真实 id）   ← 伪造 grant_id 无效
client_id  p2b2b343-client-a
records    3
```

伪造 `expected_updated_at: 1` 既没有导致 `STALE_RECORD`（说明快照来自 Desktop），也没有放宽锁（快照就是真实当前版本）。

---

## 14. 历史工具回归

| 项 | 结果 |
|---|---|
| `create_record` | 不出现；直调 403（无 `records:create`） |
| `create_tag` | 不出现；直调 403（无 `tags:create`） |
| `get_record` / 读工具 | 不出现；直调 403（无 `records:read`） |
| `get_write_status` | 正常；`readOnlyHint=true` |
| Proposal TTL | 未变（120s，`createdAt+ttl`） |
| `result_kind` | `update_record` 提案为 null，状态查询不输出（符合 4.2） |
| Unknown Field Strip | 顶层与 `patch` 内均剥离，摘要不受影响 |
| Grant Ownership | 所有提案 `grant_id` / `client_id` 与认证上下文一致 |
| Proposal Deduplication | 同版本命中同一条（`deduped:true`）；版本变化后生成新提案 |
| SQLite Transaction | 全链路仍是 `BEGIN IMMEDIATE` + 条件 UPDATE 抢占 |
| Optimistic Lock | 见 §5、§8 |
| Kill Switch | 见 §15 |

没有修改 `create_record` / `create_tag` / `get_write_status` 的任何实现。

---

## 15. Kill Switch

```text
1. 用 Grant A 建 pending 8ae7e300…
2. 关闸重启（新实例 gw_4e55c38c，KILL_SWITCH=1）
3. Desktop 日志：write_policy disabled: invalidated 1 pending proposal(s)
```

| 检查 | 结果 |
|---|---|
| 提案 | `expired` + `invalidation_reason=remote_write_disabled` |
| 记录 | title `P2B2B343-REMOTE-UPDATE-TEST`，`updated_at=1796908519355` 未变 |
| `tools/list` | 只剩 `get_write_status` |
| 新写 | `-32602 Tool update_record not found` |
| 旧 succeeded | 正常返回 `succeeded` + `entity_id` |

---

## 16. 测试结果（最终代码）

| 套件 | 命令 | 结果 |
|---|---|---|
| Desktop 全量 | `npx vitest run` | **150 files passed / 1 skipped；2542 passed / 6 skipped**，exit 0 |
| Desktop Node 类型 | `npx tsc --noEmit -p tsconfig.node.json` | exit 0 |
| Desktop Web 类型 | `npx tsc --noEmit -p tsconfig.web.json` | exit 0 |
| Desktop 构建 | `npx electron-vite build` | exit 0 |
| Cloud 全量（真实 PostgreSQL） | `pnpm test` | **95 files / 1854 passed**，exit 0 |
| Cloud 纯逻辑 | `npx vitest run --config vitest.write.config.ts` | 43 passed |
| Cloud 类型 / 构建 | `pnpm typecheck` / `pnpm build` | exit 0 / exit 0 |

新增 6 个集成用例（`tests/integration/remote-status-query.test.ts`，真实 SQLite + 真实 Grant 上下文）：

1. 不传 `expected_updated_at` → 建提案、确认成功、字段保留
2. 伪造版本 → 被忽略，且与不传版本的摘要一致（`deduped:true`），确认成功
3. 提案后记录被改写 → `STALE_RECORD`、记录保留新值、提案 `failed`
4. 摘要含快照 → 同版本去重、版本变化生成新提案
5. 目标不存在 → 建提案前 `NOT_FOUND`，不新增提案行
6. `listRecent()` → 含 failed（带 `STALE_RECORD`）、不含 pending、摘要里没有正文

全量数字从 2536 → 2542（+6），与新增用例数一致。

---

### 本轮实际修改的文件

| 文件 | 改了什么 |
|---|---|
| `Desktop/src/main/application/remote-write/remote-write-service.ts` | `propose()` 注入可信版本快照（覆盖外部值）；新增 `listRecent()` |
| `Desktop/src/main/database/repositories/mcp-write-operations.ts` | 新增 `listFinishedProposals()`（近期 failed / outcome_unknown） |
| `Desktop/src/shared/mcp/tool-schemas.ts` | `expected_updated_at` 改可选；`update_record` 描述改写 |
| `cloud/src/mcp-http/tools.ts` | 同步 schema 与描述（与 Desktop 逐字一致） |
| `Desktop/src/shared/contracts/remote-write.ts` | 新增 `RemoteWriteFinishedNotice` |
| `Desktop/src/shared/contracts/index.ts` | `RendererApi.remoteWrite.listRecent` |
| `Desktop/src/shared/contracts/validation/ipc.ts` | 新增只读通道 `remote-write:list-recent` |
| `Desktop/src/main/ipc/register.ts` | 注册该通道 |
| `Desktop/src/preload/index.ts` | 暴露 `listRecent()` |
| `Desktop/src/renderer/src/features/remote-write/RemoteWriteApproval.tsx` | 终态卡、失败即时切换、重载恢复、关闭语义 |
| `Desktop/src/renderer/src/i18n/messages/{zh-CN,en-US}/remote-write.ts` | `terminal.*` 文案 |
| `Desktop/tests/integration/remote-status-query.test.ts` | 新增 6 个版本快照/终态用例 |
| `Desktop/docs/REMOTE_MCP_WRITE_P2B2B1_CONTRACT_FREEZE.md` | 追加 §14（原文未改） |

零改动：`create_record` / `create_tag` / `get_write_status` 的实现、状态机枚举、scope 集合、Cloud 路由与 Gate 判定。

---

## 17. 清理与 Production 隔离

```text
网关 3001 closed      PG 54330 closed      测试库 54329 closed      CDP 9494 closed
运行中 brewphase-* 容器 = 0（staging 库与测试库均已删除）
/tmp/bp343、/tmp/bp343-fixture、一次性 staging.env（600）已删除
最终 SQLite：user_version=24，records=3，proposals=5，wal_checkpoint 干净
```

最终库（脱敏）：

```text
d0057ddb… P2B2B343-REMOTE-UPDATE-TEST  字段边界验收  created 1796908468475 / updated 1796908519355
787ca1c0… P2B2B343-STALE-AFTER        原始内容二     created 1796908468477 / updated 1796908495049
9ad3780d… P2B2B343-BYSTANDER          旁观者         created/updated 1796908468479（未触碰）

proposals: 2 succeeded / 1 failed(STALE_RECORD) / 1 expired(grant_revoked) / 1 expired(remote_write_disabled)
```

未触碰历史遗留容器 `brewphase-cloud-test-pg2`（3 天前）与 `brewphase-cloud-pg`（5 天前），未删任何历史报告。

```text
GET https://api.phase.commitbrew.com/health → 200
Production 配置 / Write 开关 / 部署：未触碰
```

---

## 18. FAIL / BLOCKED / NOT RUN

| 项 | 状态 | 说明 |
|---|---|---|
| 最小 Scope 即可更新 | PASS | 2 个工具，无 `records:read` |
| 服务端版本快照 | PASS | 伪造值被覆盖，摘要随之变化 |
| 陈旧版本拒绝 | PASS | `STALE_RECORD`，旧提案零覆盖 |
| 终态 UI | PASS | 即时切换、无倒计时、只剩关闭 |
| Reload 恢复 | PASS | `listRecent` 恢复终态卡 |
| Grant Revoke | PASS | `grant_revoked` + 拒绝确认 + 记录不变 |
| **并发双确认** | **NOT RUN** | 需要两个同时到达的 confirm；单用户 UI 下无法自然产生，未做人造并发 |
| **DB 写失败回滚** | **NOT RUN** | 需构造 SQLITE_BUSY / 磁盘错误，会污染隔离库 |
| **旧客户端二进制兼容** | **NOT RUN** | 只有 schema 层兼容结论（字段仍可选）+ 单测，无旧二进制复现 |
| **`patch.url` / `tag_ids` 分支** | **NOT RUN** | 与 3.3B.3 相同：避免外部抓取与标签预置，本轮未重跑 |

**没有 FAIL 项。**

### 两个遗留的界面瑕疵（未修，如实记录）

1. **失效卡仍显示「剩余 mm:ss」**：`grant_revoked` / `remote_write_disabled` 的卡片按钮已正确收成「关闭」，但倒计时那一行还在（`剩余 01:39`）。这是 P2-B2B-3.2 的既有呈现，与「已失效」语义不一致，属外观问题，不构成可执行入口。
2. **「还有 N 条待确认」把终态卡也计入了**：终态卡与待确认卡共用一个队列，这句文案在同时存在两类卡时会多算。

两处都在渲染层，改动小但需要重新走一遍失效链路才能验证；本轮按「不改状态机、只修两个目标缺口」的范围约束没有动，记在这里供下一轮决策。

---

## 结论

```text
P2-B2B-4.3 UPDATE RECORD USABILITY & TERMINAL STATE VERIFIED

MINIMAL SCOPE UPDATE: PASS
SERVER-SIDE VERSION SNAPSHOT: VERIFIED
NO RECORDS:READ REQUIRED: VERIFIED
OPTIMISTIC LOCK: VERIFIED
STALE RECORD REJECTION: VERIFIED
TERMINAL PROPOSAL UI: VERIFIED
RELOAD STATE CONSISTENCY: VERIFIED
GRANT REVOKE: VERIFIED
GET_WRITE_STATUS: PASS
CROSS-TOOL REGRESSION: PASS

STAGING WRITE GATE AFTER TEST: CLOSED
PRODUCTION WRITE: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

不 commit、不 push、不部署 Production。
