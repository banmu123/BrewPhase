# BrewPhase Remote MCP — P2-B2B-2.1 Outcome Unknown Semantics Hardening Report

- 日期：2026-12-10（GMT+8）
- 工作区：`/tmp/bp-audit`，分支 `audit/remote-mcp-write-idempotency`，HEAD `396a8817`
- 基线：13 处修改 + 31 项未跟踪产物（P2-B1.1/B2A/B2B-1/B2B-2 全部保留），`git diff --check` exit 0
- 本轮不 commit / push；主工作区 `promo/mcp-directory-submission` 未触碰；无生产写权限、无部署

```text
P2-B2B-2.1 OUTCOME UNKNOWN SEMANTICS COMPLETE
CLOUD WRITE DISPATCH: NOT ENABLED
REMOTE WRITE PERMISSION: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

---

## 1. 原始错误传播链（源码实读）

```text
RemoteWriteService.propose() 命中同键 outcome_unknown
  → remote-write-service.ts（本轮修复前）：refuse('OUTCOME_UNKNOWN', msg)   ← 无 proposalId
  → request-handler.ts:140 writeRefusalCode('OUTCOME_UNKNOWN') → 'INVALID_ARGUMENTS'
  → request-handler.ts:216 rejectWrite() → res{ ok:false, error{code:'INVALID_ARGUMENTS', retryable:false} }
  → WSS res 帧（cloud/src/link/schemas.ts:522-549：ok:false 必须带 error）
  → cloud/src/mcp-http/handler.ts:94 errorResult({code:'INVALID_ARGUMENTS',...})
  → MCP Result：{ content:[{text:'{"error":{…,"code":"INVALID_ARGUMENTS"}}'}], isError:true }
  → AI 客户端：看到「参数错误」→ 可能修改/不修改参数后机械重试写入
```

**核实结论（任务书三节八问）**：

1. DB 中真实状态：`mcp_write_operations.status = 'outcome_unknown'`（`schema.ts:485-494` CHECK 八态；`markOutcomeUnknown` 仅由启动扫描从持久 executing 转入，`mcp-write-operations.ts:250-258`）。
2. `last_error_code`（migration 22）在 outcome_unknown 行上为 **NULL**——`markOutcomeUnknown` 只改 status/expire，**不落码**（`:250-258`），所以失败分类只能由 status 本身判定。
3. `failureClassFor('OUTCOME_UNKNOWN')` 原本正确返回 `outcome_unknown`（`remote-write-service.ts:134`），但**隐式 default 把任何未识别码落到 `execution_failed_no_commit`**（可重试类）——隐藏风险。
4. 误导映射发生在 `request-handler.ts:140-154 writeRefusalCode()` 的 `case 'OUTCOME_UNKNOWN': return 'INVALID_ARGUMENTS'`。
5. 该错误码**会**进入 `isError:true` 的 MCP 工具结果（`errorResult`），但不是 JSON-RPC error（不改变 HTTP 状态，§6.4 既有约定）。
6. 旧实现中**没有**任何 structuredContent 表达真实状态——AI 只能看到错误文本里的 `INVALID_ARGUMENTS`。
7. AI 客户端**不能**区分 outcome_unknown 与真正的参数错误（两者 code 相同）。
8. 因此旧实现存在「AI 把结果未知误判为参数错误 → 重试 → 潜在重复写入」的真实语义缺陷（尽管 propose 层会再次拦下 outcome_unknown，但这依赖 AI 不绕开同参数重试）。

## 2. 修复方案（任务书四节 10 条逐条落实）

| 条 | 实现 |
|---|---|
| 区分 INVALID_ARGUMENTS | `writeRefusalCode()` 删除 OUTCOME_UNKNOWN→INVALID_ARGUMENTS 分支（`request-handler.ts:140-160`）；真参数错误仍走 `INVALID_ARGUMENTS`（`:142-143`） |
| 真实参数校验保留 | `remote-write-service.ts` strict 校验的 `VALIDATION_ERROR` 经 `writeRefusalCode` → `INVALID_ARGUMENTS` + `isError:true`（测试：真正参数错误不伪装） |
| outcome_unknown 保留真实状态 | `res.ok:true + data.status:'outcome_unknown'`（`:216-245`）——`okResult` 双通道让 AI 收到结构化状态 |
| 告知可能已提交 | `may_have_committed: true` |
| 禁止自动重试 | `retryable: false` + `next_action:'verify_business_state'` |
| 不返回 executed:false | 状态对象**不含** `executed` 字段（序列化测试显式断言 `not.toContain('"executed":false')`） |
| 不清 proposal | 该分支只写一行审计，不动任何状态；原 `outcome_unknown` 行不变 |
| 不自动新建 proposal | `propose()` 命中 outcome_unknown 直接 refuse，不 INSERT；测试断言表行数不变 |
| 不再次执行 Handler | 流程在 request-handler 层返回，根本不到 `runClaimedWriteOperation` |
| 未知错误保守 | `failureClassFor` 全部 13 码显式分类，`default → 'outcome_unknown'`（不可自动重试），去掉隐式可重试出口 |

`ProposeResult` 的 refused 分支新增可选 `proposalId`（仅 OUTCOME_UNKNOWN 携带既有 id，`remote-write-service.ts:89-101, 154-166`），供 AI 核实真实业务状态——**不是新提案、不触发重放**。

## 3. 13 个错误码 × failureClassFor 矩阵（任务书五节）

| Error Code | Failure Class | Business Commit | Retryable | External Result | Recovery |
|---|---|---|---|---|---|
| `VALIDATION_ERROR` | validation_failed | 否（propose 期未建提案；执行期事务回滚） | 修正后可重试 | `INVALID_ARGUMENTS` / isError | 修参数再调用 |
| `STALE_RECORD` | validation_failed | 否（乐观锁冲突，事务回滚） | 重读后可重试 | getStatus.failed + code | `get_record` 重读再改 |
| `MISSING_REFERENCE` | validation_failed | 否 | 补齐引用后可重试 | getStatus.failed + code | 检查 record/tag id |
| `NOT_FOUND` | rejected_before_execution | 否 | 可 | `NOT_FOUND` / isError | 确认目标存在 |
| `NOT_PENDING` | rejected_before_execution | 否 | 可 | getStatus.failed | 读取当前状态 |
| `EXPIRED` | rejected_before_execution | 否 | 可（重新发起） | getStatus.expired | 重试前先看 expires_at |
| `REJECTED` | rejected_before_execution | 否 | 需用户再次确认 | getStatus.rejected | 用户明确同意后重试 |
| `GRANT_REVOKED` | rejected_before_execution | 否 | 授权恢复后可重试 | `GRANT_REVOKED` / isError | 重新授权 |
| `PAYLOAD_UNAVAILABLE` | rejected_before_execution | 否 | 可（客户端重发） | getStatus.failed | 重新发起（带正文） |
| `ALREADY_EXECUTING` | rejected_before_execution | 否（正在执行） | 等结果后再判 | getStatus.failed | 查询终态，勿立即重试 |
| `PROPOSAL_CONFLICT` | rejected_before_execution | 否 | 换 id/修参后可重试 | `PROTOCOL_VIOLATION` / isError | 不要复用 proposal id |
| `EXECUTION_FAILED` | execution_failed_no_commit | **否**（事务内异常，BEGIN IMMEDIATE 回滚有证据） | 可 | getStatus.failed + code | 检查业务错误后重试 |
| `OUTCOME_UNKNOWN` | outcome_unknown | **可能已提交** | **否** | `ok:true` + structuredContent.status | **先核实业务状态** |
| （未识别新码） | **outcome_unknown（保守 default）** | 未知 | **否** | 同 outcome_unknown | 人工核实 |

> 不按 JS 异常类型推断提交结果：只有事务内的 `ApplicationError` 经回滚路径才能判为未提交；COMMIT 后 / 响应丢失等场景一律靠持久化 status 判定，不能证明时走 outcome_unknown。MIGRATION 22 已有行的 NULL `last_error_code` 仍可读取（旧行 status 不受影响），历史 Migration 21 未改。

## 4. 重复请求测试（真实隔离 SQLite，9 项全过）

`tests/integration/remote-outcome-unknown-duplicates.test.ts`：pending 复用、approved 复用真实状态（不伪装 pending）、succeeded 新建独立提案且原终态不变、failed 新建原行保留、**outcome_unknown 走 ok:true 状态语义且表行数恒 1**、响应丢失后 getStatus 读库真实状态、三个不同 delivery 同参只建一个提案、outcome_unknown 后同参不建第二个且业务零行、真正 INVALID_ARGUMENTS 不伪装。

每条断言均核对 `mcp_write_operations` 行数/状态与 `records`/`recordTags` 业务表行数，不只看错误字符串。

## 5. MCP 序列化级测试（6 项全过，真实包装函数非 mock）

`tests/integration/remote-outcome-unknown-serialization.test.ts` 直接 import **生产函数** `cloud/src/mcp-http/result.ts` 的 `okResult/errorResult`（`cloud/src/mcp-http/handler.ts:12` 已改为 import 同一份），测试对真实返回对象做 JSON.stringify 后断言：

- pending：`status/proposal_id/executed:false/structuredContent` 双通道；
- 参数错误：`isError:true` + `INVALID_ARGUMENTS`，无 structuredContent；
- **outcome_unknown**：`status:"outcome_unknown"`、`may_have_committed:true`、`retryable:false`、`next_action:"verify_business_state"`，且**不含** `"executed":false`、**不含** `INVALID_ARGUMENTS`；
- failed 未提交：`error_code/failure_class` 可见；
- succeeded 查询：`replayable:true`；
- 13 码失败分类全矩阵 + 未知码保守。

## 6. 修改文件清单

| 文件 | 改动 |
|---|---|
| `Desktop/src/main/remote/request-handler.ts` | `writeRefusalCode` 去误导映射；OUTCOME_UNKNOWN 专走 `ok:true` 结构化状态；不返回 executed:false |
| `Desktop/src/main/application/remote-write/remote-write-service.ts` | `ProposeResult` 带既有 proposalId；`failureClassFor` 全 13 码显式 + 保守 default |
| `cloud/src/mcp-http/result.ts`（新增） | `okResult/errorResult` 从 handler.ts 抽成纯函数（生产与测试共用，等价重构） |
| `cloud/src/mcp-http/handler.ts` | 删除内联包装函数、import 新文件（行为零变化） |
| `tests/integration/remote-outcome-unknown-duplicates.test.ts`（新增） | 重复请求 9 项 |
| `tests/integration/remote-outcome-unknown-serialization.test.ts`（新增） | 序列化 6 项 |
| `tests/integration/remote-write-split.test.ts` | 更新 1 条 outcome_unknown 断言（旧期望 INVALID_ARGUMENTS → 新状态语义） |

## 7. 验证结果

| 项 | 结果 |
|---|---|
| `tsc --noEmit -p tsconfig.node.json` / `-p tsconfig.web.json` | exit 0 |
| `electron-vite build` | exit 0 |
| `vitest run`（全量） | **147 文件通过 / 1 跳过（148）；2487 passed / 6 skipped / 0 failed** |
| `git diff --check` | exit 0 |

## 8. Cloud diff 的如实说明（不宣称完全零 diff）

**生产配置零 diff**：`allowed_tools`、`REMOTE_TOOLS`、`REMOTE_SCOPES`、`LOCAL_ALLOWED_REMOTE_SCOPES`、OAuth consent、WSS 生产分发、部署配置全部未改；未注册任何对外写工具。

**Cloud 代码有 2 处等价重构**（任务书八节未禁止）：`cloud/src/mcp-http/result.ts` 新增 + `handler.ts` 改 import。这是为满足「真实 MCP Result 构造和序列化测试、不能 mock 手写预期」——把生产包装函数原样抽为纯函数供测试直接 import；`okResult/errorResult` 函数体逐字保留，行为零变化。测试实测该函数输出即客户端可见结构。

## 9. 尚未完成 / NOT VERIFIED

- 真实 MCP 客户端（Claude/Grok/ChatGPT）对新状态的自然语言理解与轮询行为：NOT VERIFIED（无真实客户端联调；本轮只验证到 MCP Result 序列化边界）。
- Cloud→WSS→Desktop 完整写链与 Staging：BLOCKED（一如既往，Staging 未就绪）。
- 真实 SIGKILL 进程故障注入：NOT RUN（本轮仅 DB 状态模拟）。
- 完整 13 码中部分码（如 `ALREADY_EXECUTING`）只在类型层与矩阵测试覆盖，未逐一触发生产路径。

---

最终 Git 状态：HEAD `396a8817` 未变、无 commit/push；P2-B1.1/B2A/B2B-1/B2B-2 全部改动与未跟踪文件保留；主工作区未触碰。
