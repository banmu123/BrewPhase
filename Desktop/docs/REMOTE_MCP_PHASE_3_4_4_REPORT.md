# Phase 3.4.4 报告 — 审计与幂等撤销文档精度修正（纯文档）

> 阶段：Phase 3.4.4（承接 3.4.3 的只读源码复核，修正两处语义表述）
> 分支：`chore/remote-mcp-v1-audit`
> 仓库：`banmu123/BrewPhase`
> 报告日期：2026-12-07
> 基线：`a9ebfd2f57c719d258039a3157e53dace881b0f2`
> 性质：**只改文档**。未触碰 `cloud/src/**`、`Desktop/src/**`、测试、协议帧/版本、
> Scope、八个只读工具、错误码、OAuth、WSS、Kill Switch、Local MCP、Migration

> **修订（Phase 3.4.5，2026-12-07）**：本报告有三处边界需收紧，逐条见 §10——
> (1) `cloud/src/mcp-grants/routes.ts` 的路由注释当时仍在宣称「重发通知」，已在 3.4.5
> 同步纠正；(2) §3.1 新文里「无 link / 设备离线也会补发帧」的枚举不成立，设备离线
> 是 `skipped_offline`、重连按数据库重建快照，不是可重放的通知队列；(3) 缓存回放的
> 审计判据是 `cached.ok`（失败继承 `cached.error.code`），**不是**恒为成功。
> 运行时行为一字未改。

---

## 1. 修正原因

3.4.3 的两处表述在**逐句对照源码**后不成立：

1. **`already_revoked` 被写成「仍重发一次通知」**。实际链路上，「再执行一次同步」
   与「再发一帧」不是同一件事：`revokeInstalled()` 在**发帧之前**就删掉了
   `byGrantId` / `byCtx`，所以首次撤销成功之后，重试只能得到 `not_installed`，
   不会产生第二条 `grant_update`。把两者混称会让读者以为存在「重复发帧」，
   进而误判 Desktop 会重复 ack、重复 drop 缓存。
2. **审计表述把「Cloud 已结算」直接等同于「本地写成功审计」**，并且 §6.5.4.1
   保留了「取消（业务已开始，结果丢弃）→ `success=true`」这一行。V1 的 Remote
   handler 是同步的，执行期间根本处理不了 cancel；同时「执行完成但越过本地
   deadline」的分支会写 `success=false` / `REQUEST_TIMEOUT`，不是成功审计。
   统一写成「保留成功审计」既掩盖了这条分支，也让人误以为 `success` 可以由
   Cloud 的结果推出。

两处都不是文字润色，而是**会误导实现**的语义错误：前者诱发「重试必然补帧」的错误
假设，后者诱发「按调用方错误码回填审计」的错误做法。

## 2. 已修改文件

| 文件 | 变更 | 内容 |
| --- | --- | --- |
| `Desktop/docs/REMOTE_MCP_SECURITY_OPERATIONS.md` | 修改 | 册首加 3.4.4 修订行；§4.1.8.1 ③ 行补「ctx 仍在才发帧」；§4.1.8.2 ③ 重写「幂等」条；§6.5.4.1 合并两条 cancel 行为一条并加 V1 可达性说明；§6.5.11 按本地 deadline 分支重写（5 行表 + 5 条禁止 + 1 条澄清） |
| `Desktop/docs/REMOTE_MCP_PHASE_3_0_AUDIT.md` | 追加 | P2 收口状态后追加 3.4.4 精度修正说明；P2-3 / P2-4 状态不变 |
| `Desktop/docs/REMOTE_MCP_PHASE_3_4_3_REPORT.md` | 追加 | 头部加修订声明，标记其 §4 表格 ③ 行的「重发通知」已被本阶段推翻（正文保留原始记录） |
| `Desktop/docs/REMOTE_MCP_PHASE_3_4_4_REPORT.md` | 新增 | 本报告 |

未修改：协议文档（`REMOTE_MCP_PROTOCOL_RUNTIME.md` 仅被引用）、3.4 / 3.4.2 / 3.4.3
报告、任何源码与测试。

## 3. 原文与新文的语义区别

### 3.1 `already_revoked` 的同步语义

| | 原文（3.4.3） | 新文（3.4.4） |
| --- | --- | --- |
| 句子 | 「已撤销再撤返回 `already_revoked`（200），不重复递增 epoch、不重复审计；但仍**重发**一次通知——客户端重试往往正是上一次『数据库已撤、通知失败』的重放。」 | 「不重复递增 `epoch`、不撤销 Session、不写 `mcp_grant_revoked` 审计（事务内提前返回）。路由**仍会执行一次**尽力而为的在线同步尝试，但这不等于『重发一帧』：`forwarder.revokeGrant` 先按 `grant_id` 查当前连接是否仍持有该 ctx，查不到即返回 `not_installed`；`revokeInstalled` 在**发帧之前**就删掉了 `byGrantId` / `byCtx`……只有当上一次同步根本没走到『删 ctx』这一步、且重试时原在线连接仍保留该 ctx（典型是 `inspectForwarder()` 临时失败）时，后续重试才可能真正发出帧（**3.4.5 修正**：原写的「无 link / 设备离线」不成立，离线不是可重放队列）。`not_installed` **不是撤销失败**。」 |
| 差异 | 承诺「重发通知」 | 只承诺「重试一次同步」；发不发帧由 Forwarder 是否仍持有 ctx 决定 |
| 风险消除 | 会被读成「必然补帧」 | `not_installed` 是正常结果，且数据库撤销独立于通知 |

§4.1.8.1 表格 ③ 行的「Desktop 通知」列同步补上限定：
「已撤销重试只在 Forwarder 仍持有该 ctx 时才真正发帧（否则 `not_installed`）」。

### 3.2 审计 `success` 与调用方结果

| | 原文（3.4.3） | 新文（3.4.4） |
| --- | --- | --- |
| §6.5.4.1 | 两行：「取消（业务开始前）→ 不记」「取消（业务已开始，结果丢弃）→ 记 `success=true`」 | 一行：「取消（`cancel`）→ **不新增审计**」，并加可达性说明：V1 同步 handler 执行期间无法处理 cancel；完成后再收到一律忽略；未来异步 handler 需重新定义，当前不实现不承诺 |
| §6.5.11 | 四行，其中「业务已执行，Cloud 因超时/取消/撤销先结算」统一写「**保留**这条成功审计」 | 五行按**本地分支**组织：成功且未过本地 deadline → `success=true`；执行期间越过本地 deadline → `success=false` + `REQUEST_TIMEOUT` + 不发 `res`；业务错误未超时 → `success=false` + 对应错误码；完成后收到 cancel → 不改写审计、不删缓存；执行前被拒绝 → 不写成功审计 |
| 核心变化 | 由 Cloud 的结果描述审计 | 由**本地执行结果 + 本地 deadline** 决定审计；Cloud 结算只决定「调用方看到什么」 |

新增的禁止条款把边界钉死：不得由 `REQUEST_TIMEOUT` / `REQUEST_CANCELLED` /
`GRANT_REVOKED` 反推 `success`（既不能推 true，也不能推 false），也不得把
「Cloud 取消」解释成「本地读取一定没发生」。

## 4. 源码证据 A：`revokeInstalled()` 删除上下文 → `not_installed`

链路：`routes.ts` → `revokeMcpGrantAndSessions()` → `revokeGrantFromOnlineDevice()`
→ `forwarder.revokeGrant()` → `revokeInstalled()`。

| # | 事实 | 源码位置与关键行 |
| --- | --- | --- |
| 1 | 路由对 `already_revoked` 仍执行同步 | `cloud/src/mcp-grants/routes.ts`：`revokeMcpGrantAndSessions()` 返回后无条件 `const sync = await revokeGrantFromOnlineDevice(ctx, { userId, grantId, reason: "user_revoke" })`；只有 `!outcome.ok`（`not_found`）才 404 提前返回 |
| 2 | 已撤销时零写入、零审计 | `cloud/src/mcp-oauth/sessions.ts` `revokeMcpGrantAndSessions()`：`FOR UPDATE` 读到 `grant.revokedAt !== null` 即 `return { ok: true, kind: "already_revoked", … }`——不执行 Grant UPDATE、不撤 Session、不写 `mcp_grant_revoked` |
| 3 | `not_installed` 是独立状态，不算失败 | `cloud/src/mcp-oauth/grant-sync.ts` `revokeGrantFromOnlineDevice()`：`if (outcome.reason === "not_installed") return { status: "not_installed", … }`；路由只对 `failed` / `skipped_offline` 记 warn |
| 4 | 先查 ctx，查不到直接返回 | `cloud/src/link/forwarder.ts` `revokeGrant`：`const grantCtx = conn.byGrantId.get(input.grantId); if (!grantCtx) return { ok: false as const, reason: "not_installed" as const };` |
| 5 | **发帧之前**就删除上下文 | `forwarder.ts` `revokeInstalled()`：`conn.byGrantId.delete(grantId); conn.byCtx.delete(grantCtx);` → `requests.rejectByGrantCtx(...)` → `bumpGrantEpoch()` → `sendGrantUpdateAndAwait({ op: "revoke" })` |
| 6 | 只有「没走到删 ctx」的路径才可能补发 | `revokeGrantFromOnlineDevice()` 的前置分支：无 `ctx.link` → `skipped_no_link`；`inspectForwarder()` 抛错 → `failed(inspect_failed)`；该用户无在线连接 → `skipped_offline`；`lookupConnByDevice` 返回 null（无路由 / rotating）→ `reason: "offline"`。这些路径不触碰连接上的 ctx 表 |

结论：**「再执行一次同步」成立，「必然再发一帧」不成立**；`not_installed` 既不表示
撤销失败，也不影响数据库撤销。

## 5. 源码证据 B：`request-handler.ts` 的 deadline 分支与审计

| 分支 | 代码事实（`Desktop/src/main/remote/request-handler.ts`） | 审计 |
| --- | --- | --- |
| 缓存回放 | `cached.state === 'done'` → `safeAudit({ success: cached.ok, errorCode: cached.ok ? null : cached.error.code })`，`deliver: true` | `success` 取自已缓存结果 |
| 执行后越过本地 deadline | `if (deps.nowMono() >= expiresAtMono) { deps.cache.drop(key); safeAudit({ success: false, errorCode: 'REQUEST_TIMEOUT' }); return { …, deliver: false, stage: 'expired' } }` | `success=false` / `REQUEST_TIMEOUT`；占位一并丢弃 |
| 业务失败且未超时 | `if (!outcome.ok) { deps.cache.put(key, { ok: false, … }); safeAudit({ success: false, errorCode: code }); return { …, deliver: true } }` | `success=false` + 映射后的 Remote 码 |
| 成功且未超时 | `deps.cache.put(key, { ok: true, … }); safeAudit({ success: true, errorCode: null, … }); return { …, deliver: true }` | `success=true` |

另有两处结构事实支撑「V1 无法在执行期间处理 cancel」：

- `createRequestHandler` 返回的 `handle(req)` **全同步**：从 `beginInflight` 到
  `put` / `drop` 之间没有 `await`；`executeTool()` 本身是同步函数
  （`export function executeTool(...): ExecuteToolResult`，非 `Promise`）。
- `Desktop/src/main/remote/remote-service.ts` `handleCancel()`：只写一条
  `remote_cancel_ignored_sync_handler` 日志——不清 `ResultCache`、不改审计、
  不动 grant 上下文（源码注释明确「状态零变化的知情通知」）。

因此 `deliver=false` 的唯一来源是「执行完成时已过本地 deadline」（`handleReq` 里
`if (!outcome.deliver) { log(...); return }`），与 Cloud 的结算无关。

## 6. §6.5.4.1 与 §6.5.11 是否一致

一致，且两节的分工明确：

| 判据 | §6.5.4.1（逐阶段口径） | §6.5.11（审计 vs 投递） |
| --- | --- | --- |
| 准入期 deadline 已过 | 不记（未进入业务层） | 同：归入「执行开始前被拒绝」一行 |
| 执行完越过本地 deadline | 由 §6.5.11 细化，本表不再展开 | 记 `success=false` / `REQUEST_TIMEOUT`，不发 `res` |
| 取消 | 不新增审计（V1 无法执行中取消） | 完成后收到 cancel：不改写审计、不删缓存 |
| 单出口 | 「一次 `req` 至多一行审计」 | 同一前提，未引入第二处写审计 |

两节没有互相矛盾的行：§6.5.4.1 的「准入失败：deadline 已过」（不记）与 §6.5.11 的
「执行期间越过本地 deadline」（记 `success=false`）是两个**不同时点**的事实，
§6.5.11 已把它们拆成表里的两行。

## 7. P2-3 / P2-4 最终关闭证据

| 项 | 状态 | 证据 |
| --- | --- | --- |
| P2-3（审计口径） | **已完成**（3.4.3 关闭，3.4.4 精度修正后仍成立） | `REMOTE_MCP_SECURITY_OPERATIONS.md` §6.5.11：规则句 + 5 行本地分支表 + 5 条禁止；§6.5.4.1 取消行已改为 V1 可达表述；与 `request-handler.ts` 头注释及 `deliver=false` 分支互指 |
| P2-4（撤销语义对照表） | **已完成**（3.4.3 关闭，3.4.4 修正 ③ 的重试语义） | 同文档 §4.1.8：七列 × 六行对照表 + 逐项语义 + 五组不得混淆 + 测试落点；③ 的「重发通知」已改为「重试同步、ctx 已移除则 `not_installed`」 |

`REMOTE_MCP_PHASE_3_0_AUDIT.md` 仅追加一段修订说明，P2 表的编号与原有审核记录未改。

## 8. 范围证明与验证

```
$ git diff --cached --name-only
Desktop/docs/REMOTE_MCP_PHASE_3_0_AUDIT.md
Desktop/docs/REMOTE_MCP_PHASE_3_4_3_REPORT.md
Desktop/docs/REMOTE_MCP_PHASE_3_4_4_REPORT.md
Desktop/docs/REMOTE_MCP_SECURITY_OPERATIONS.md
```

| 检查 | 结果 |
| --- | --- |
| `git diff --check` | 无输出（无空白错误、无冲突标记） |
| `git diff --cached --name-only` | 仅 `Desktop/docs/*.md` 四个文件 |
| 源码 / 测试 / Migration 变更 | 无（同一命令按 `^(cloud/src\|Desktop/src\|cloud/tests\|Desktop/tests)/\|\.sql$` 过滤零命中） |
| 章节编号 | §4.1.8 / §6.5.4.1 / §6.5.11 编号未变，未新增章节号，无重号跳号 |
| 交叉引用 | §6.5.11 引用的「协议运行时 §7.5 / §8.7」均在 `REMOTE_MCP_PROTOCOL_RUNTIME.md` 存在且未修改 |
| 关键句复核 | §4.1.8.2 ③、§6.5.4.1 取消行、§6.5.11 五行表逐句对照第 4 / 5 节的源码事实 |

## 9. 结论

两处语义已按实际代码收口：`already_revoked` 只承诺「重试一次同步」而非「必然补帧」；
审计的 `success` / `error_code` 只由本地执行结果与本地 deadline 决定，与 Cloud 的
结算结果解耦。P2-3 / P2-4 保持已完成，文档与实现一致，范围仅限 `Desktop/docs/`。

*Phase 3.4.4 完成。按任务书要求停止，不开始 Phase 4。*

---

## 10. 修订说明（Phase 3.4.5 审核发现的三处边界）

| # | 问题 | 原文（3.4.4 当时） | 修正后语义 | 落点 |
| --- | --- | --- | --- | --- |
| 1 | 路由注释与 Forwarder 实现不一致 | `cloud/src/mcp-grants/routes.ts` 注释：「不重复递增 epoch、不重复写审计；但**仍会**重发一次在线通知……重发一次 `grant_update op:"revoke"` 能把丢掉的通知补上」 | 已撤销再撤仍返回 `already_revoked`；不重复更新 Grant 行、不撤 Session、不写撤销审计；路由**仍执行一次尽力而为的在线同步尝试**，是否真正发帧取决于 Forwarder 是否仍持有该 ctx；ctx 已移除时返回 `not_installed`，不代表数据库撤销失败；**不承诺**重复请求必然补发通知帧 | 源码注释（仅注释，无逻辑改动） |
| 2 | 离线重连被写成「补发通知」的机制 | §3.1 表格新文：「（无 link、取连接失败、设备离线）……后续重试才可能真正发出帧」 | 只有先前同步**未执行到 `revokeInstalled()` 删除 ctx**、**且**重试时原在线连接仍保留该 ctx（典型是 `inspectForwarder()` 临时失败），才可能真正发帧。`skipped_offline` **不是可重放的通知队列**：设备重连时 `hello_ok.grants` 按数据库重建，已撤销 Grant 不在快照中 | `REMOTE_MCP_SECURITY_OPERATIONS.md` §4.1.8.2 ③（§4.1.8.1 ③ 行同步核对） |
| 3 | 缓存回放被写成「恒为成功」 | §6.5.4.1 表格：「缓存命中（回放）→ `success=true`、`error_code` 为空」 | 实现是 `success: cached.ok`、`errorCode: cached.ok ? null : cached.error.code`：成功回放记成功；**失败回放记失败**并保留原 Remote 错误码；回放不重新执行业务工具；不得一概记为成功 | `REMOTE_MCP_SECURITY_OPERATIONS.md` §6.5.4.1（§6.5.11 加交叉引用） |

三项均为**表述收紧**：不改任何条件、返回值、缓存行为、审计写入或通知路径。
P2-3 / P2-4 的完成状态不变。
