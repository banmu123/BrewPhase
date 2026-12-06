# Phase 3.4.2 报告 — 两项并发测试覆盖缺口补齐（矩阵 #10 / #12）

> 阶段：Phase 3.4.2（远程 MCP V1 多阶段审计的补证阶段，承接 3.4 / 3.4.1）
> 分支：`chore/remote-mcp-v1-audit`
> 仓库：`banmu123/BrewPhase`
> 报告日期：2026-12-06
> 阶段性质：以测试补充为主，**未修改任何生产代码**

---

## 1. Git 基线

- **基线 / 直接父提交**：`75f194df298e02560ea3905503d0f0097bcd61a6`
  （`docs(remote-mcp): Phase 3.4 验收报告一致性修正`，即 Phase 3.4.1 的提交）
- **开始前核验**（任务书 §二）：`git status --short` 为空、`git branch --show-current`
  = `chore/remote-mcp-v1-audit`、`git rev-parse HEAD` = `git rev-parse
  origin/chore/remote-mcp-v1-audit` = `75f194df298e02560ea3905503d0f0097bcd61a6`——
  分支正确、HEAD 等于基线、本地与远程一致、工作区干净。
- **本阶段提交**：`3dbda0936e2ce8205298ed6f541e072af75a5d74`
  （`test(remote-mcp): Phase 3.4.2 abort race and scope narrowing coverage`）
- **执行纪律**：未创建 PR、未合并 main、未切换分支、未覆盖此前提交；本阶段独立 commit，
  已推送 `origin/chore/remote-mcp-v1-audit`（`75f194d..3dbda09`），推送后
  `HEAD == origin`。本报告随后续 docs 提交入库（沿用 3.4 → 3.4.1 的报告入库模式）。

## 2. 修改文件

阶段提交 `3dbda09` 共 4 个文件，**+376 / −6**（`git diff --cached --numstat` 实测）：

| 文件 | 类型 | 变更 |
| --- | --- | --- |
| `cloud/tests/link/dispatch-race.test.ts` | 测试 | 新增 describe「AbortSignal 与正常 res 的竞态（矩阵 #10）」：rig 构造 + A/B 两测试（+218/−0） |
| `cloud/tests/mcp-oauth/grant-sync-consent.test.ts` | 测试 | 新增「scope 收窄 records+coffee → records（矩阵 #12）」测试；import 增 `okRes/reqFrames/REMOTE_TOOL_SCOPES`（+136/−1）；原扩张测试 :182 保留未动 |
| `Desktop/docs/REMOTE_MCP_PHASE_3_0_AUDIT.md` | 文档 | 第五节 #10、#12 两行状态列追加 3.4.2 证据（权威编号不重编，+2/−2） |
| `Desktop/docs/REMOTE_MCP_PHASE_3_4_REPORT.md` | 文档 | 头部修订行 + 新增「修订说明（Phase 3.4.2）」+ 第 4 节 #10/#12 行补证标记 + 脚注（+20/−3，全部为追加，历史记录不改写） |
| `Desktop/docs/REMOTE_MCP_PHASE_3_4_2_REPORT.md` | 文档 | 本报告（随后续 docs 提交入库） |

**未修改**：任何 `cloud/src/**` 或 `Desktop/src/**` 生产代码、任何 helper、协议、配置。

## 3. 矩阵 #10：AbortSignal 与正常 res 竞态（A/B 两分支）

**位置**：`cloud/tests/link/dispatch-race.test.ts:453` describe「AbortSignal 与正常 res 的竞态（矩阵 #10）」；
A 分支 `:554`、B 分支 `:596`。

**rig 构造（与任务书 §3.3 逐条对应）**：

- 真实 `createForwarder` + 真实 `createRequestRegistry` + 真实 PostgreSQL
  （`h.ctx.db.db`，供 `admitDispatch` 授权准入）+ 项目已有内存连接 Registry
  （`createMemoryConnectionRegistry`）。
- 传输层 `send` 只捕获实际发出的协议帧（解析后入 `outbound` 数组），不改帧内容。
- 请求必须经真实 `dispatchToolCall()` 建立，AbortSignal 监听走生产路径
  （`forwarder.ts` 派发 finally 中 `addEventListener("abort", …, {once:true})`）。
- `handleRes` 是 Forwarder 的公开生产入口——真链路由 `link-server.ts` 的
  `case "res"` 调用同一方法；被替换的只有传输时机，与 `sync-lag.test.ts` 的 rig 同类理由。
- **无 sleep、无固定毫秒延时**：用 `waitUntil(req 帧已写出)`（此时 dispatch 已挂在
  `await promise`、abort 监听已挂上）保证前置条件，随后在**同一同步执行窗口**内按指定顺序
  双调用 `handleRes(...)` / `controller.abort()`——两事件顺序完全由测试主动控制。
- 未新增任何生产测试钩子。

**A 分支（res 先完成，随后 abort）——`:554`，通过**：

| 断言 | 结果 |
| --- | --- |
| 最终结果为正常成功、数据 = res 数据（`{winner:"res"}`），不被 abort 覆盖 | ✅ `ok:true` |
| 不发 `cancel(client_cancelled)` | ✅ cancel 帧 0 条 |
| 不重复 settle（`link_request_completed` 恰 1 条） | ✅ |
| `pending/queued/user/device/connection` 三层计数精确全零 | ✅ |
| C：同 delivery_id 重复 res → `link_duplicate_res`、completed 仍 1；再 abort → cancel 仍 0、计数仍全零 | ✅ |
| 后续正常请求依然可用且计数归零 | ✅ |

**B 分支（abort 先完成，随后正常 res 迟到）——`:596`，通过**：

| 断言 | 结果 |
| --- | --- |
| 最终结果 `REQUEST_CANCELLED`，不被迟到成功覆盖 | ✅ `ok:false` + `error.code="REQUEST_CANCELLED"`，且 `not.toMatchObject({ok:true})` |
| 迟到 res 被忽略（走 `link_duplicate_res`，从未完成） | ✅ duplicate 1 条、completed 0 条 |
| 只发一条 `cancel(client_cancelled)`（id = 原 reqId） | ✅ 恰 1 条 |
| 不再次释放计数 | ✅ |
| `pending/queued/user/device/connection` 三层计数精确全零 | ✅ |
| C：再 abort → cancel 仍 1；再 res → duplicate 仍不完成；计数无负数、后续请求可用 | ✅ |

**说明**：计数断言用 `counts()` 精确 `toMatchObject({全零})`——registry 对 key≤0 即删键，
多减会误减相邻键，全零断言等价于「无悬挂、无负数」。两分支共用
`followUpDispatchOk()` 证明系统未被竞态破坏。

## 4. 矩阵 #12：Grant Scope 真正收窄

**位置**：`cloud/tests/mcp-oauth/grant-sync-consent.test.ts:231`
「scope 收窄 records+coffee → records：先撤后装、coffee 派发 SCOPE_DENIED（矩阵 #12）」。
**原扩张测试 `:182`（records → records+coffee）完整保留，断言未降低**。

**前提核验（不凭名称假设）**：测试首行锁死
`expect(REMOTE_TOOL_SCOPES.list_beans).toBe("coffee:read")`（`src/link/schemas.ts:127-136`
实测映射）与 `expect(REMOTE_TOOL_SCOPES.search_records).toBe("records:read")`。

**流程（真实 PostgreSQL + 真实 WSS + 真实 Consent HTTP，逐步断言）**：

1. `goOnline` 建立真实在线连接 → 第一次 consent（`records:read + coffee:read`）→
   收 `grant_update install` 帧 → `grantAck(epoch, applied=true)` → 302；记 `oldCtx`。
2. 第二次 consent 只选 `records:read` → 收 `grant_update revoke` 帧：
   **`op="revoke"`、`reason="scope_changed"`、`grant_ctx = oldCtx`**；
   且 revoke 帧到达时点 `oldCtx` 已从 inspect 槽位移除（revokeInstalled 先删映射后发帧的实现事实）。
3. `grantAck(epoch, true)` → 收 `grant_update install` 帧：**scopes 严格
   `["records:read"]`、`grant_ctx ≠ oldCtx`**。
4. **ack 前**：新槽位 `installed=false`，真实 `dispatchToolCall` 被拒
   **`GRANT_CONTEXT_INVALID`**——新 ctx 未确认前绝不标记 installed、绝不提前放行。
5. `grantAck` → 第二次 consent 302；断言帧序
   **`["install", "revoke", "install"]`**（先撤后装，旧 ctx 有效期内不装新权限）。

**最终状态断言（任务书 §4.3 A–D）**：

| 维度 | 断言 | 结果 |
| --- | --- | --- |
| A. DB | `scopes = ["records:read"]`（只 records）、`revoked_at = null`、`epoch = 2` 恰好（`:318`，两次授权只 +1，无多余增量）、Grant 仍存在 | ✅ |
| B. Context | 旧 ctx 不在 inspect；新 ctx `installed=true`、`grantCtx=narrowed`、`scopes` 只 records:read | ✅ |
| C1. records 工具 | `search_records` 正常派发：req 帧 `grant_ctx = narrowed ≠ oldCtx`（新 ctx 派发、旧 ctx 缓存不复用的键由 `remote-cache-and-state` 固化）→ 合法 `okRes` → 成功 | ✅ |
| C2. 被移除 scope | `list_beans` → **`SCOPE_DENIED`**；`reqFrames` 长度不变（**未发 req**、未触达 Desktop 业务层）；`counts()` 归零 | ✅ |
| D. 帧序 | revoke → ack → install → ack → 可派发（上文 1–5 步逐步等待断言，非事后一次性读取） | ✅ |

## 5. PostgreSQL / WSS 测试环境

- **PostgreSQL**：真库 `127.0.0.1:54329`（容器 `brewphase-pg-test`），测试库
  `brewphase_test`；#10 准入与 #12 Scope 事务均走真库，无 SQLite / 内存 mock 替代。
- **WSS**：`createLinkHarness` 以真实 `ws` 服务启动（ephemeral 端口），`goOnline` 为真实
  WS 客户端；#12 的 consent 走真实 HTTP `POST /mcp/oauth/consent`（302 流程）。
- **#10 的测试边界（如实声明）**：真 socket 上 res 到达是异步 I/O，与本地 `abort()` 无法在
  同一同步窗口排序——因此两事件顺序必须由 rig 控制。被替换的仅是传输时机；`dispatchToolCall`、
  AbortSignal 监听、`handleRes` 五分支、RequestRegistry、PG 准入全部为真实生产路径。
- **运行纪律**：`fileParallelism:false`——全部从 `cloud/` 目录执行（`cd cloud && npx vitest run ...`
  同一命令内）；从仓库根跑会并行共享 PG 导致连环 400。

## 6. 定向测试执行结果（区分三个来源）

**① 以前已有（Phase 3.4 阶段执行，仅作背景，非本阶段结果）**：

- 3.4 定向 8 文件 131/131、3.4 全量 1802——见 `REMOTE_MCP_PHASE_3_4_REPORT.md` §7。

**② 本阶段新增定向（单文件执行，均一次通过）**：

- `dispatch-race.test.ts` → **9/9 通过**（含新增 #10-A、#10-B，exit 0）
- `grant-sync-consent.test.ts` → **8/8 通过**（含新增 #12，exit 0）

**③ 本阶段定向 4 文件联跑（任务书 §六指定集合，`cloud/` 目录）**：

- `link-forward.test.ts` 41 + `dispatch-race.test.ts` 9 + `request-registry.test.ts` 24 +
  `grant-sync-consent.test.ts` 8 = **82/82 全部通过**（10.09s，exit 0）

## 7. Cloud 全量测试结果（本阶段执行）

- **89 文件 / 1805 测试全部通过**（251.85s，exit 0，`cd cloud && pnpm test`）。
- 计数核对：3.4 全量 1802 + 本阶段新增 3（#10-A、#10-B、#12）= **1805** ✅。
- Skip / Flaky：0；无环境失败隐瞒。

## 8. Typecheck / Lint

| 项 | 结果 |
| --- | --- |
| Cloud `pnpm typecheck`（`tsc --noEmit`） | ✅ 通过（exit 0） |
| Cloud `pnpm lint`（`eslint src tests`） | ✅ 通过（exit 0） |

（任务书 §六 仅要求 Cloud 三件套；本阶段无 Desktop 侧改动，未重跑 Desktop。）

## 9. 是否修改生产代码及理由

**未修改任何生产代码。**

- 新增测试对既有实现全部一次通过——未证明存在实际生产逻辑缺陷，故不触发任务书 §五
  「最小修复」的例外条款。
- 禁止清单逐项核对未触碰：协议版本 / ReqFrame / ResFrame / 15s·30s deadline /
  OAuth Session·Grant 撤销语义 / 8 工具白名单 / Kill Switch / Local MCP /
  DB Migration / 生产定时器 / 生产测试钩子 / 无关重构——全部原样。
- 本阶段全部改动 = 2 个测试文件 + 2 份审计文档（+1 份本报告）。

## 10. 15 项矩阵最终覆盖状态

权威编号与场景名仍以 `REMOTE_MCP_PHASE_3_0_AUDIT.md` 第五节为准（未重编）。
四分类计数与 3.4 一致：已有完整 **11** + 补断言 **1** + 新增 **3** + 暂无法覆盖 **0** = **15**。

本阶段变化仅证据强度，不改分类：

| # | 变化 | 最终证据 |
| --- | --- | --- |
| 10 | 「间接证据的已有完整」→「两顺序真实执行的完整覆盖」 | 单测（registry 恰一次）+ 单侧断言（704/724）**之上**，新增 `dispatch-race:453`：res 先 / abort 先两顺序在真实 `dispatchToolCall` 链路同步窗口内真实执行，A/B/C（重复事件）断言齐全，两分支 9/9 通过 |
| 12 | 「仅扩张方向」→「扩张 + 收窄双向完整覆盖」 | 保留 `grant-sync-consent:182` 扩张测试；新增 `:231` 收窄方向：真实 PG+WSS+Consent HTTP、revoke→ack→install→ack 帧序、DB 三断言、ack 前拒派发、收窄后 `SCOPE_DENIED` 且不发 req，8/8 通过 |
| 其余 13 项 | 无变化 | 维持 3.4/3.4.1 的状态与证据（AUDIT 第五节各行） |

**结论：15/15 全部有实际测试执行证据，无「无法覆盖」项，无证据不足遗留项。**

## 11. 剩余风险

1. **#10 为 rig 控制顺序**：两事件顺序由测试同步调用控制（真 socket 上无法同窗排序）。
   被替换的是传输时机而非被测逻辑——`handleRes` 即生产 `case "res"` 入口，等价性由
   实现结构保证；但没有「真实网络抖动下恰好同 tick」的端到端复现（该场景本身不可稳定构造）。
2. **#12 旧 ctx「不可派发」的断言形态**：revokeInstalled 先删映射后发帧，故旧 ctx 在
   revoke 帧到达时点已无槽位可派——以 inspect 断言旧 ctx 消失 + 新 ctx ack 前
   `GRANT_CONTEXT_INVALID` 双重覆盖「旧权限不可用」，而非直接对旧 ctx 派发 SCOPE_DENIED
   （收窄后的 SCOPE_DENIED 由新 ctx 上的 `list_beans` 断言承担）。
3. **承接 3.4 报告 §10 的历史项**：#15 非 OS 进程级重启、#13 rig 构造、平台条件 skip 29 项、
   E2E 覆盖面——均非本阶段引入，本阶段未触碰相关代码。
4. **Desktop 侧未重跑**：本阶段任务书仅要求 Cloud 验证；Desktop 无改动，沿用 3.4 全量绿
   （137 文件 / 2259 passed / 29 skipped，与 Remote MCP 无关的平台跳过）。

## 12. Git diff 和提交 SHA

- **基线 / 直接父提交**：`75f194df298e02560ea3905503d0f0097bcd61a6`
- **本阶段提交 SHA**：`3dbda0936e2ce8205298ed6f541e072af75a5d74`
  （`test(remote-mcp): Phase 3.4.2 abort race and scope narrowing coverage`）
- **diff 统计（`git diff --cached --numstat` 实测）**：4 个文件，**+376 / −6**

| 文件 | + | − |
| --- | --- | --- |
| `cloud/tests/link/dispatch-race.test.ts` | 218 | 0 |
| `cloud/tests/mcp-oauth/grant-sync-consent.test.ts` | 136 | 1 |
| `Desktop/docs/REMOTE_MCP_PHASE_3_0_AUDIT.md` | 2 | 2 |
| `Desktop/docs/REMOTE_MCP_PHASE_3_4_REPORT.md` | 20 | 3 |

- **提交前检查**：`git diff --check` 干净（无 CRLF 污染）；无临时文件、无测试数据库文件、
  无环境变量泄漏、无超范围生产代码变动（改动仅 2 测试 + 2 文档）。
- **推送状态**：阶段提交已推送 `origin/chore/remote-mcp-v1-audit`
  （`75f194d..3dbda09`），推送后 `HEAD == origin == 3dbda09…`；本报告随后续 docs 提交
  一并推送（同 3.4 → 3.4.1 报告入库模式），最终 `HEAD == origin`、工作区干净。
- 未创建 PR、未合并 main。

---

*Phase 3.4.2 完成。按任务书要求，本阶段结束后停止——不开始 Phase 3.5、不开始 Phase 4、
不合并 main。*
