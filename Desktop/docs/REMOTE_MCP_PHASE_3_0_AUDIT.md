# BrewPhase Remote MCP V1 — Phase 3.0 审计报告：Grant 撤销与请求生命周期

> 状态：**只读审计 + 技术设计冻结建议**（待人工审核后才启动 Phase 3.1）
> 基线：分支 `chore/remote-mcp-v1-audit`，HEAD `16f0ba0022a7e5463cac5b3f9644503e0d98aab0`
> 审计日期：2026-12-06。本报告不附带任何代码改动、Migration 或提交。

---

## 一、当前实现清单

分类口径：**已完整实现 / 已实现但没有业务调用点 / 部分实现 / 完全缺失**。

### 1.1 Grant 撤销链路（Cloud）

#### 已完整实现（作为底层能力）

| 能力 | 文件:函数 | 关键位置 | 调用链 | 测试 |
|---|---|---|---|---|
| 每次派发重读数据库、拒绝已撤 Grant | `cloud/src/link/dispatch-guard.ts: admitDispatch` | `:120-145`（`revokedAt !== null → GRANT_REVOKED`） | `dispatchToolCall` 第 3 步 → `admitDispatch` | `tests/link/link-forward.test.ts`（Grant 已撤派发拒绝）、`link-server.test.ts` |
| 握手快照过滤已撤 Grant | `cloud/src/link/handshake.ts`（查询） | `:259` `isNull(mcpGrants.revokedAt)` | 握手 → `toGrantSnapshots` → `hello_ok.grants[]` → `forwarder.onConnectionReady` | `tests/link/link-server.test.ts`（hello 快照） |
| 连接上卸载 Grant（停路由→结算在途→发帧→等 ack→失败置 syncLag） | `cloud/src/link/forwarder.ts: revokeInstalled` | `:728-786`（顺序不可交换，注释明示） | `revokeGrant`/`installGrant`(scope_changed)/`replaceGrant` → `revokeInstalled` | `tests/link/grant-sync.test.ts`、`dispatch-race.test.ts`、`sync-lag.test.ts` |
| 撤销期间结束在途/排队请求 | `request-registry.ts: rejectByGrantCtx` | `:421-428`；forwarder `:744` | `revokeInstalled` 第 2 步 | `tests/link/request-registry.test.ts:248`、`dispatch-race.test.ts` |
| 设备离线时不伪造通知 | `forwarder.ts: revokeGrant` | `:873-891`（offline / not_installed 明确返回） | 见下「调用点」 | `grant-sync.test.ts:296` |
| scope 变更 → revoke+install 重装 | `forwarder.ts: replaceGrant` | `:893-906` | 再授权（consent）→ `routes/mcp-oauth.ts:934 syncGrantToOnlineDevice` → `grant-sync.ts:108-110` → `replaceGrant` | `tests/mcp-oauth/grant-sync-consent.test.ts:210`、`grant-race.test.ts` |
| 单 Session 撤销（RFC 7009） | `mcp-oauth/revoke-flow.ts: revokeToken` → `sessions.ts: revokeMcpSession` | revoke-flow `:135`；sessions `:867-889` | `POST /mcp/oauth/revoke`（`routes/mcp-oauth.ts:1031`）→ `revokeToken` → `revokeMcpSession` | `tests/mcp-oauth/revoke-route.test.ts`、`session-lifecycle.test.ts` |
| Grant+Session 同事务撤销（client_id_mismatch 系统语义） | `sessions.ts: revokeMcpGrantsAndSessionsByClient` | `:967-1003`（Grant UPDATE `epoch+1` → Session UPDATE → 聚合同审计，同事务） | `cimd-registry.ts: applyTerminalOnExistingRow:731` | `session-lifecycle.test.ts`（含事务回滚 `:264-277`）、`grant-race.test.ts` |
| 撤销后 Desktop 侧消费 `grant_update revoke` | `Desktop/src/main/remote/remote-service.ts: handleGrantUpdate` | `:1202-1237`（`cache.dropGrantContext` + `revokedContexts` + ack） | 帧 → `applyGrantUpdate`（`grant-context.ts`） | `Desktop/tests/integration/remote-service.test.ts:470,502,1031`、`remote-admission.test.ts:524`、`unit/remote-grant-context.test.ts` |
| Desktop 撤销态拒绝请求 | `request-handler.ts` | `:191-196` `isGrantRevoked → GRANT_REVOKED`（准入链第 4 步，缓存之前） | `remote-service.ts:710` `revokedContexts.has` | `remote-admission.test.ts` |
| Grant epoch 持久化递增（重启不归零） | `forwarder.ts: bumpGrantEpoch` | `:627-636`（`UPDATE ... RETURNING`） | install/revoke 前置 | grant-sync / link-server 测试 |

#### 已实现但没有业务调用点

| 能力 | 文件:函数 | 证据 | 现状 |
|---|---|---|---|
| **按 Grant 撤销全部 Session** | `cloud/src/mcp-oauth/sessions.ts: revokeMcpSessionsByGrant` | `:906-933`；全仓 grep：src 内 **0 个调用点**（仅 `tests/mcp-oauth/session-lifecycle.test.ts`、`grant-race.test.ts` 直接调） | 函数 doc 自述「供**未来**的『Web 撤销授权』使用」——即入口尚未建 |
| **面向连接的 Grant 撤销** | `cloud/src/link/forwarder.ts: revokeGrant` | src 内调用点仅两处：① `replaceGrant:895`（scope 变更内部复用）② `link-server.ts:1217` 暴露 wrapper（供测试 `h.link.revokeGrant`） | 能力就绪，**无面向用户的撤销入口** |

#### 部分实现

| 项 | 说明 |
|---|---|
| Grant 级撤销的「数据库状态」写入方 | 全仓只有 **2 个** `mcp_grants` 写入方：① `consent-flow.ts:836-862`（创建/再授权 upsert，清 `revoked_at`）② `sessions.ts:975`（仅 client_id_mismatch）。**没有**「撤销这一条 grant」的 UPDATE/DELETE |
| 撤销 → 在线 Desktop 通知 | 通知**机制**完整（`grant_update op:"revoke"`，协议 `contracts/remote.ts:306`，Cloud 发帧 `forwarder.ts:764`，Desktop 处理 `remote-service.ts:1233`）；但**唯一会写 `mcp_grants.revoked_at` 的业务路径（cimd mismatch）不发任何通知**——`cimd-registry.ts` 全文无 link/forwarder 调用（grep 0 命中） |
| RFC 7009 撤销 → Desktop | `revokeToken` 只撤单条 Session，不触碰 Grant、不通知 Desktop——**这是正确语义**（Session 是 Cloud 侧逐请求回查的判据，`mcp-http/authorize.ts:140`），不是缺陷，但报告需明确两者边界 |

#### 完全缺失

1. **Grant 级撤销业务入口**（用户在某处点「撤销这个客户端的授权」→ 同事务撤 Grant+Sessions → 通知在线设备 → 离线设备重连生效）。这正是 Phase 3.1 的主体。

#### 8 个问题的直接回答

1. **当前是否存在真正的 Grant 级撤销业务入口？** —— **否**。`mcp_grants.revoked_at` 只会被 client_id_mismatch 系统路径写（`sessions.ts:975`）；没有面向用户的入口。
2. **哪些入口只撤 Session、哪些撤整个 Grant？** —— 只撤 Session：`POST /mcp/oauth/revoke`（RFC 7009，`revoke-flow.ts:135`）与 refresh-reuse（`sessions.ts:602`）。撤 Grant+Session：仅 `revokeMcpGrantsAndSessionsByClient`（cimd mismatch，`cimd-registry.ts:731`）。撤 Grant-only：不存在。
3. **`revokeMcpSessionsByGrant()` 有业务调用点吗？** —— **没有**（src 0 调用；仅测试）。
4. **`forwarder.revokeGrant()` 有业务调用点吗？** —— 有**内部**调用（`replaceGrant` 的 scope 变更链路，属业务），但**没有独立的撤销业务入口**；wrapper 仅测试在用。
5. **Grant DB 状态改变后是否立即阻止新 MCP 请求？** —— **是，fail-closed**。`admitDispatch` 每次派发重读 `mcp_grants`（`dispatch-guard.ts:120-145`），`revokedAt !== null → GRANT_REVOKED`；注释 `:36-47` 明确「hello_ok 快照 / JWT 旧快照 / registry 状态都不能信」。双保险：握手快照也过滤（`handshake.ts:259`）。
6. **Grant 撤销能否通知在线 Desktop？** —— **机制在、链路缺**。`revokeInstalled` 完整实现「停路由→结算在途→`grant_update revoke`→等 ack」（`forwarder.ts:728-786`）；但现有写 `revoked_at` 的路径都不调它。scope 变更（re-consent）是当前唯一会走到通知的业务场景。
7. **Desktop 离线时撤销是否持久化并在下次连接生效？** —— **是**（若撤销发生在 DB）。DB 写入后：重连握手 `hello_ok` 按 `isNull(revokedAt)` 重建（`handshake.ts:259`），被撤 Grant 不进快照；即便 Desktop 残留旧 ctx，派发仍被 `admitDispatch` 拒。grant-sync 模块头注释（`:14-18`）明示「顺序不可交换也不可回滚：设备离线时授权依然成立，下次握手按数据库重建」。
8. **Cloud 重启 / Desktop 重连 / 连接替换是否重载正确快照？** —— **是**。Cloud 重启：`grant_epoch` 持久化（`bumpGrantEpoch`，`forwarder.ts:624-626` 注释明示「重启回到 0 结构上不存在」），重连握手按 DB 重建；连接顶替：`link-server.ts:855-862` supersede → 新连接握手 → `onConnectionReady` 原子替换授权表（`:901-911` 同步屏障注释）。

#### 必须验证的安全顺序（7 步对照）

| 任务要求 | 现状 |
|---|---|
| 1. DB 事务提交 Grant 撤销 | cimd 路径 ✅（`cimd-registry.ts:717-735` 单事务）；**用户入口缺失** ❌ |
| 2. 同事务撤 Sessions | cimd 路径 ✅（`sessions.ts:980-985`，锁序 `mcp_oauth_clients → mcp_grants → mcp_sessions`）；`revokeMcpSessionsByGrant` 支持传 tx 但无人调用 |
| 3. 提交后每次派发都拒绝 | ✅ `dispatch-guard.ts:143-145`（内存不做授权依据，逐次读库） |
| 4. 对在线 Desktop 发 `grant_update revoke` | 机制 ✅（`revokeInstalled`）；**cimd 路径不发** ❌（P1-2） |
| 5. 撤销期间排队/在途请求明确收敛 | ✅ `rejectByGrantCtx`（先删映射→再结算→后发帧，`forwarder.ts:736-756`）+ 派发侧 reserve-before-final-check 线性化（`:1025-1056` 注释含真值表） |
| 6. Desktop 收 revoke 清上下文与结果缓存 | ✅ `remote-service.ts:1228-1233`（`dropGrantContext` + `revokedContexts.add`）+ 派发准入 `:191` |
| 7. 离线时旧授权不在重连后恢复 | ✅ `handshake.ts:259` + `admitDispatch` 双保险 |

**结论：数据库状态与服务端派发检查（第 3 步）作为最终安全边界已经成立且 fail-closed；缺口集中在「用户级撤销入口」与「cimd 路径的通知」，均不构成「撤销后仍能读」的直接漏洞。**

---

### 1.2 请求生命周期

#### A. clientDeadline

| 结论 | 依据 |
|---|---|
| **SDK 无法提供可靠的客户端截止时间** | 依赖 `@modelcontextprotocol/server@2.4.0`。工具回调上下文 `mcpReq` 字段全集（`node_modules/.../dist/mcp-BCJHyo7l.d.mts:2119-2218`）：`id / method / _meta / envelope / inputResponses / droppedInputResponseKeys / requestState / signal / send / notify`——**无 deadline**；`RequestMeta` 仅 `progressToken` 相关（`src-DdvbAHrR.mjs:698`）；对整个 SDK dist grep `deadline` **0 命中**。`factoryCtx.requestInfo` 是 WHATWG `Request`（原始 HTTP 请求），只有 `signal`/headers 等 |
| Cloud 预算机制已就绪但无人传 clientDeadline | `forwarder.ts:64` 输入含 `clientDeadline?`；`computeDeadline`（`:1247-1258`）语义正确：`min(now+15s 工具预算, now+30s 硬上限, clientDeadline)`——**只能收紧不能延长** ✅。但 `mcp-http/handler.ts:180-191` 调 `dispatchToolCall` 只传 `signal`，**生产中 `clientDeadline` 恒为 undefined** |
| 非法值防御目前无人需要，但 `computeDeadline` 有隐患 | `Math.min(budgeted, NaN) = NaN` → `deadlineMono=NaN` → `sweep` 的 `nowMono >= NaN` 恒 false → **永不清超时**。当前无生产调用者所以未爆；Phase 3.3 接线时必须加 `Number.isFinite` + clamp |
| HTTP 断开信号链完整 | `routes/mcp-http.ts:164` 取 `c.req.raw` → `guards.ts:169-176 withBoundedBody` 重建 Request 时显式透传 `signal: request.signal` ✅ → `handler.ts:219 factoryCtx.requestInfo.signal` → `:179 combineSignals(requestSignal, mcpCtx.mcpReq.signal)`（HTTP 断开 ∪ 协议 cancelled 通知） |

**Phase 3.3 决策输入（不伪造）**：SDK 无字段 → 可选方案只有 ① 客户端在 `_meta` 放自定义键（不可信输入，仅允许**缩短**服务端预算，须 finite/clamp 校验）② 专用 HTTP 头（同上）③ **不实现**，文档化「Cloud 用 15s/30s 自有预算，客户端断开经 signal 传播」。不得把客户端时间直接当服务端硬期限。

#### B. AbortSignal 与 cancel（9 问）

路径：`MCP HTTP Request → AbortSignal → dispatchToolCall → RequestRegistry → Cloud cancel 帧 → Desktop handleCancel → 占位/结果缓存`。

1. **HTTP 客户端断开时排队请求立即结算且绝不发送？** —— **是**。三道：① 进入前 `input.signal?.aborted → REQUEST_CANCELLED`（`forwarder.ts:929`，不查库不占计数）；② `reserve()` 之后、任何 await 之前挂 `onAbort`（`:1063-1092`，注释说明晚挂会漏）；③ `onAbort → requests.fail` 把 `queued` 项从队列摘除（`request-registry.ts:266-269`），`promote()` 不可能再取到。测试：`link-forward.test.ts:655`（排队取消不发 req）、`dispatch-race.test.ts:328,382,415`
2. **Cloud 只发一次 cancel？** —— **是**。发送全部经 `finish()` 的 `state === 'settled'` 闸门（`request-registry.ts:261`），`settle/fail` 第一个调用者赢；`onAbort` 与 `sweep` 都只在 `fail()`/`finish()` 返回 true 时发帧（`forwarder.ts:1070,1156`）。测试：`link-forward.test.ts:683`
3. **Cloud 已取消后迟到响应被忽略？** —— **是**。`handleRes`（`forwarder.ts:536-584`）：`requests.get()` 对已结算返回 undefined → `isSettled` 区分「重复 res」(debug) 与「未知 id」(warn)，均不改状态；另校验 `entry.connectionId !== connectionId`（`:562-569`）防旧连接迟到 res 污染
4. **Desktop 收到 cancel 后处理有实际变化吗？** —— **没有**。`remote-service.ts:1239-1246 handleCancel`：schema 校验后仅打日志，`void parsed.data.id`。见 5
5. **`handleCancel()` 只记日志，是否存在真实需要清理的状态？** —— **v1 结构上没有**：27 个 handler 全同步，`beginInflight → put/drop` 在同一同步块内完成（`request-handler.ts:310-379`），cancel 帧到达时执行必已结束、占位已被结果替换；**但其注释「这里只清占位」与实现不符**（什么都没清），属误导性注释（P2）。**不建议**为了「看起来有处理」调 `cache.drop()`：会删掉已完成的幂等回放结果、造成同 delivery_id 重复执行与重复审计——任务书的警告完全成立
6. **同步 Handler 无法中断时 cancel 的语义？** —— 已定义且自洽：Cloud **先结算**（`REQUEST_CANCELLED` 返回给调用方）→ 尽力发 cancel（§7.3 best-effort）→ Desktop 侧执行照常完成、结果照常写缓存（供同 delivery_id 幂等回放）、迟到 `res` 被 Cloud 忽略。**无双重结算**（见 8）。v2 异步工具落地时才需要真正的中断语义（`request-handler.ts:259-268` 注释已预告 waiter 设计推迟到 v2）
7. **会误删已完成的结果缓存吗？** —— **不会**。`handleCancel` 不碰缓存；唯一的 `cache.drop()` 调用点是过期路径（`request-handler.ts:338`，条件精确：执行完成时已过 deadline、`deliver=false`、占位与结果一起丢）
8. **取消与正常响应同时发生会双重结算吗？** —— **结构上不可能**。`finish()` 单一收口 + `released` 标志（`request-registry.ts:38-41, 245-251, 260-284`），`settle`/`fail`/`onConnectionLost`/`rejectByGrantCtx` 全部经过它；计数归还恰好一次
9. **超时/断线/Grant 撤销/用户取消是否一致的生命周期规则？** —— **是**，全部 funnel 到 `finish()`，错误码分流明确：`REQUEST_TIMEOUT`（sweep）/ `DEVICE_OFFLINE`（onConnectionLost）/ `DEVICE_UNAUTHORIZED`（轮换、连接被顶替）/ `GRANT_REVOKED`（rejectByGrantCtx）/ `REQUEST_CANCELLED`（onAbort）/ `DEVICE_BUSY`（排队预算耗尽、队列满）。测试：`request-registry.test.ts` 全量、`dispatch-race.test.ts`、`sync-lag.test.ts`

#### C. deadline 与请求占位

| 检查项 | 结论 | 位置 |
|---|---|---|
| Cloud deadline 计算与 sweep | ✅ 有生产调用点：`link-server.ts:377-390` 每 **250ms** `forwarder.sweep(nowMono())`；`sweep` 内区分 `timedOut`（发 cancel，仅 `frameSent`）与 `queueExpired`（不发 cancel）+ ack 超时 → `markSyncLag` 整机停路由 | `request-registry.ts:353-382`、`forwarder.ts:1143-1188` |
| Desktop epoch→monotonic | ✅ 单次换算，锚定换算时刻：`req.deadline_ms - nowEpoch()` 剩余预算 → `expiresAtMono = nowMono() + remaining`（`request-handler.ts:152-174`，注释解释为何不能用 `startedMono`）；系统时间改动既不延长也不缩短（ST-9） | |
| 执行完成丢弃迟到结果 | ✅ 11b：`nowMono >= expiresAtMono` → **丢结果 + 丢占位 + 不发 res**（`deliver=false`）+ 审计 `REQUEST_TIMEOUT`（`request-handler.ts:333-351`）；调用方 `remote-service.ts:1184-1187` 据 `deliver` 拦截 | |
| 超时后 inflight 占位清理 | ✅ Cloud：`finish()` 摘表；Desktop：过期路径 `cache.drop(key)`（`:338`），注释解释留占位会让同 delivery_id 永久被拒 | |
| 断线 / Kill Switch / Grant revoke 清理 | ✅ Cloud：`onConnectionLost`（`:527`）、`rejectByGrantCtx`（`:744`）、`shutdown()`（`:1225-1232`）；Desktop：`resetConnectionState`（`remote-service.ts:853-870`，8 项清单含 `cache.clear` + `resetGrantContext` + `revokedContexts.clear`）、`enterBlocked`（`:879-904`）、disable 路径（`:2357,2503,2559`）、hello_ok 重装（`:1119-1120`）；入站帧在开关关闭时直接丢弃（`:1039-1042`） | |
| ResultCache TTL sweep 实际调用点 | ❌ **没有**。`cache.sweep()` 全仓仅 `Desktop/tests/unit/remote-cache-and-state.test.ts:148,155` 调用；生产代码 0 调用点 → **TTL（`REMOTE_CACHE_TTL_MS`）实际不生效**，淘汰只靠 LRU 双上限（`maxEntries/maxBytes`）与显式 `clear()`。功能影响小（上限兜底在），但「TTL」承诺与实现不符 | `result-cache.ts:177-183` |

---

## 二、风险清单

### P0

**无。** 现有安全边界（逐次读库的 `admitDispatch` + 握手快照过滤 + fail-closed syncLag + 恰好一次结算的 RequestRegistry）经审计未发现「撤销后仍可读」「双重结算」「已取消请求被发出」类漏洞。

### P1

| # | 风险 | 证据 | 归属阶段 |
|---|---|---|---|
| P1-1 | **用户级 Grant 撤销入口完全缺失**：用户无法撤销某个 MCP 客户端的授权；`revokeMcpSessionsByGrant` / `forwarder.revokeGrant` 两个底层能力均已就绪但无编排入口（「能力在、入口空」是本阶段最大缺口） | `sessions.ts:906`（0 业务调用点）、`forwarder.ts:873`（仅内部/测试） | 3.1 |
| P1-2 | **唯一写 `revoked_at` 的路径（cimd mismatch）不通知在线 Desktop**：纵深防御缺口——DB 边界仍兜底（派发必拒），但在线设备会继续持有旧 ctx 直到下次握手，且用户看不到授权已失效 | `cimd-registry.ts:706-756`（无 link 调用，grep 0 命中） | 3.1 |
| P1-3 | **clientDeadline 未传递且 SDK 无字段**：HTTP 客户端的等待期限不进入 Cloud 预算（当前恒 undefined）；同时 `computeDeadline` 对 NaN/Infinity 无防御（NaN → 永不超时） | `handler.ts:180-191`、`forwarder.ts:1247-1258`、SDK dist grep deadline=0 | 3.3 |
| P1-4 | **Desktop `handleCancel` 零测试 + 注释与实现不符**：mock-gateway 有 `sendCancel` 辅助（`tests/helpers/mock-gateway.ts:259,875`）但没有任何 Desktop 测试向服务发 cancel 帧；`remote-service.ts:1242` 注释声称「只清占位」而实现不清任何东西——后人极易据此「补」出一个 `cache.drop()` 造成幂等回放被破坏 | grep `sendCancel` 仅命中 helper 定义 | 3.2 |
| P1-5 | **ResultCache TTL sweep 无生产调用点**：`REMOTE_CACHE_TTL_MS` 承诺不成立（仅 LRU 上限兜底）；若将来 inflight 占位因异常路径滞留，也没有基于时间的兜底清除 | `result-cache.ts:177` 仅测试调用 | 3.2 |

### P2

| # | 风险 | 证据 | 归属阶段 |
|---|---|---|---|
| P2-1 | `handleReq` 无顶层 try/catch：`executeTool` 内部已全捕获（`tool-executor.ts:149,177-189`），残余风险低，但若未来 handler 引入未捕获同步异常 → 占位滞留 + 无 res + 异常冒泡到 WS onmessage（`link-client.ts:192` 无 catch） | `remote-service.ts:1181` | 3.2 |
| P2-2 | `settledIds` 512 环形窗口：超窗重复 res 会被归为「未知 id」（warn 噪音），行为仍正确（均忽略） | `request-registry.ts:277-282` | 3.4（断言即可，不改实现） |
| P2-3 | 撤销后 Desktop 已执行的请求仍会写「成功」审计（调用方已看到 `GRANT_REVOKED`/`REQUEST_CANCELLED`）——审计如实记录「读发生过」，但口径需在文档写明，避免误读 | `request-handler.ts:284,380` | 3.2（文档）→ ✅ **3.4.3 关闭**：安全运维 §6.5.11 |
| P2-4 | 合并撤销语义分散在三处（RFC7009 / cimd / scope replace），缺少一张权威的「撤销语义 × 影响面」对照表，后续实现者容易把 RFC 7009 端点改成 Grant 撤销（任务书明确禁止） | `revoke-flow.ts` vs `sessions.ts:967` vs `grant-sync.ts` | 3.1（文档/结构）→ ✅ **3.4.3 关闭**：安全运维 §4.1.8 |

> **P2 收口状态（Phase 3.4.3，文档级）**：P2-3 → `REMOTE_MCP_SECURITY_OPERATIONS.md`
> §6.5.11 明确「审计证明本地执行发生过，不代表调用方收到结果」；P2-4 → 同文档
> §4.1.8 的六种撤销语义对照表（逐条对照源码核实）。两条均**未改生产逻辑**，
> 编号不重编。

> **Phase 3.4.4 精度修正（2026-12-07，仍为文档级）**：§4.1.8.2 ③ 的「仍重发一次
> 通知」改为「重试一次尽力而为的在线同步」——`revokeInstalled()` 在发帧前删除
> `byGrantId` / `byCtx`，重试返回 `not_installed` 且不发帧；§6.5.4.1 删除不可达的
> 「业务已开始、结果丢弃 → `success=true`」；§6.5.11 按本地 deadline 分支重写审计
> 判据。**P2-3 / P2-4 保持已完成**，编号不变。

---

## 三、最小修改文件清单（Phase 3.1 预计）

> 原则：复用已就绪的底层能力，不重写；每个文件给出「为什么必须改」。

### Phase 3.1 — Grant 撤销业务入口、数据库事务与在线通知

| 文件 | 为什么必须改 |
|---|---|
| `cloud/src/mcp-oauth/sessions.ts` | 新增（或扩展）一个**单事务**撤销函数：`UPDATE mcp_grants SET revoked_at, epoch+1` + 调用已存在的 `revokeMcpSessionsByGrant(tx, …)` + 聚合审计——三者同事务、锁序遵守 `mcp_grants → mcp_sessions`（与 `revokeMcpGrantsAndSessionsByClient` 一致）。现有两个函数都「各自只做一半」 |
| `cloud/src/routes/mcp-oauth.ts`（或新 route 文件） | 新增**独立业务入口**（例如 `POST /mcp/grants/:id/revoke`，需认证 + 归属校验）。**严禁**改写 `POST /mcp/oauth/revoke`（RFC 7009 语义，`revoke-flow.ts` 一行不动） |
| `cloud/src/mcp-oauth/grant-sync.ts` | 新增撤销同步编排：DB 提交**之后**调 `link.revokeGrant`（复用「先 DB 后通知、通知失败不回滚」的既有模式，头注释 `:14-18` 已写明该纪律）；离线设备按既有语义返回 offline（下次握手按 DB 重建） |
| `cloud/src/mcp-oauth/cimd-registry.ts` | P1-2：mismatch 事务提交后补一次撤销通知（与 3.1 入口共用 grant-sync 撤销编排），消除「DB 撤了、设备不知道」的纵深缺口 |
| `cloud/src/link/forwarder.ts` | 大概率**零改动**（`revokeGrant`/`revokeInstalled` 已完整）；仅当需要「通知前校验 DB 状态」时加一行防御——以实际实施为准，不预设 |

### Phase 3.2 — 请求取消与 Desktop 生命周期收敛

| 文件 | 为什么必须改 |
|---|---|
| `Desktop/src/main/remote/remote-service.ts` | `handleCancel` 注释纠正（v1 无状态可清是**设计事实**，不是遗漏）+ 补一条可断言的日志字段；`handleReq` 顶层 try/catch（P2-1）兜底返回 `INTERNAL_ERROR` res |
| `Desktop/src/main/remote/result-cache.ts` | TTL 承诺二选一：接线 sweep（在既有心跳/定时器上调用）或删除 TTL 声明改为「仅 LRU 上限」——不得两头都留 |
| `Desktop/src/main/remote/request-handler.ts` | 仅文档级：撤销/取消后审计口径注释（P2-3）。**不改**准入顺序、不改 `cache.drop()` 条件 |
| `cloud/src/link/request-registry.ts` | 大概率零改动；仅测试断言补强（P2-2 行为固化） |

### Phase 3.3 — MCP HTTP deadline 传递与预算验证

| 文件 | 为什么必须改 |
|---|---|
| `cloud/src/mcp-http/handler.ts` | 唯一的 `dispatchToolCall` HTTP 调用点（`:180`）——**冻结方案③：明确不传 clientDeadline**，取消只经 `signal` 传播（已由注释与回归测试固化，零逻辑改动） |
| `cloud/src/link/forwarder.ts` | ✅ 已实施：`computeDeadline` 非有限值防御（clientDeadline 非有限忽略、有限值 clamp 进 `[now, budgeted]`、30 秒绝对上限参与取小、内部参数 `RangeError` fail-fast）+ `createForwarder` 构造期预算校验 + `deadlineMono` 进 Registry 前的有限性闸 |
| `cloud/src/link/schemas.ts` | 未改：无新常量（15s / 30s 保持原值） |

### Phase 3.4 — Cloud / Desktop 并发集成测试

| 文件 | 为什么必须改 |
|---|---|
| `cloud/tests/link/dispatch-race.test.ts`、`grant-sync.test.ts`、`sync-lag.test.ts` | 承载矩阵第 2/3/5/6/7/8/13/14 项（已有夹具，增补用例） |
| `cloud/tests/mcp-oauth/grant-race.test.ts`、`session-lifecycle.test.ts` | 承载第 12/14/15 项（事务并发 + 单 Session 撤销 + 重启快照） |
| `Desktop/tests/integration/remote-service.test.ts`（mock-gateway 已有 `sendCancel`） | 承载第 4/9/10/11 项的 Desktop 侧（cancel 帧、迟到 res、重复投递） |
| `cloud/tests/link/link-forward.test.ts` | 承载第 1/9/10 项（断开、超时、取消竞态） |

**不修改**：Kill Switch（`accessEnabled` 链路）、8 工具面、Local MCP、OAuth Session 语义、WSS 握手认证、`REMOTE_ACCESS_VISIBLE`、任何 Migration 之外的 schema——见第四节约束。

---

## 四、Phase 3.1—3.4 实施计划

按任务书建议拆分，按审计结果微调（3.1 增加 cimd 通知补课；3.3 增加 NaN 防御）。

### Phase 3.1 — Grant 撤销业务入口、DB 事务与在线通知
1. `sessions.ts` 单事务撤销函数（Grant UPDATE `epoch+1` → `revokeMcpSessionsByGrant(tx)` → 聚合审计，审计失败整体回滚）；
2. 独立业务路由（认证 + grant 归属校验 + 限流），语义与 RFC 7009 彻底分离（P2-4 权威对照表进 `REMOTE_MCP_SECURITY_OPERATIONS.md`）；
3. `grant-sync` 撤销编排：DB 提交 → `link.revokeGrant`（在线等 ack、离线跳过、失败置 syncLag 由既有机制兜底）→ **绝不因通知失败回滚 DB**；
4. cimd mismatch 补通知（P1-2）；
5. 测试：事务回滚、离线撤销、撤销后派发 `GRANT_REVOKED`、重连快照不含被撤 Grant、通知 ack 超时 → syncLag。

### Phase 3.2 — 请求取消与 Desktop 生命周期收敛
1. `handleCancel` 语义定稿写入代码注释 + 单测（发 cancel 帧 → 断言状态零变化、后续同 id 投递行为、缓存不被删）；
2. `handleReq` 顶层 try/catch（P2-1）；
3. TTL 二选一（P1-5）；
4. 审计口径文档（P2-3）。

### Phase 3.3 — MCP HTTP deadline 传递与预算验证（已完成）
1. **协议冻结决策**（见第七节第 4 条）：SDK 无字段 → 选定方案③（不实现客户端 deadline）；
2. `computeDeadline` finite/clamp 防御 + 单测（NaN、±Infinity、超 30s、早于 now、内部参数 fail-fast）✅——见 `cloud/tests/link/compute-deadline.test.ts`；
3. 不接线（方案③）：`handler.ts` 零逻辑改动；回归断言「`X-Deadline` 头与 `_meta.deadline` 不改变 `req.deadline_ms`」在 `cloud/tests/mcp-http/forwarding.test.ts`。

### Phase 3.4 — Cloud / Desktop 并发集成测试（已完成）
按第五节矩阵 15 项逐条落地（每项 7 列断言），补 P2-2 行为固化；全量回归。
**验收状态（2026-12-06）**：15/15 项断言落地全绿——§4 `nowMono()` 单次采样修复 + 确定性回归（变异验证过）；#13/#14/#15 三项本阶段新增组合测试、#1 补断言、#4 随 3.1 落地转为完整；P2-2 环形窗口测试完好无重复。两端全量：Cloud 89 文件 1802 测试、Desktop 137 文件 2259 测试全绿。详见 `Desktop/docs/REMOTE_MCP_PHASE_3_4_REPORT.md`。

**依赖顺序**：3.1 与 3.2 可并行（互不触碰对方文件）；3.3 依赖 3.1 无；3.4 依赖前三者（矩阵中第 2/3/7 项需要 3.1 的入口）。

---

## 五、并发场景测试矩阵（15 项）

列含义：**初始 → 操作顺序 → Cloud 预期 → Desktop 预期 → DB 预期 → 错误码 → 帧许可**（帧：`req`=允许发请求帧，`cancel`=允许发取消帧，`grant_update`=允许发授权帧，×=禁止）。
状态列按 Phase 3.4 实际断言取证四分类：**已有测试且完整**（读过实际断言，不重复新增）／**已有测试+本阶段补充断言**／**本阶段新增测试**／**暂无法覆盖及原因**（本阶段无）。

| # | 场景 | 初始状态 | 并发操作顺序 | Cloud 预期 | Desktop 预期 | DB 预期 | 错误码 | 帧许可 | 状态 |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 排队时客户端断开 | 设备并发槽位已满；A、B 两条请求正在执行；C 进入排队状态 | C 排队后触发 AbortController.abort()（HTTP 断开 signal abort） | `finish(C)` 按 `REQUEST_CANCELLED` 立即结算、摘队列、不占计数；A、B 完成后 pending/queued/user/device/connection 全部归零、后续新请求可复用槽位 | Desktop 未收到 C 的 req | N/A：请求本身不落业务数据库 | `REQUEST_CANCELLED` | ×req ×cancel（断言 cancel 帧 0 条） | 已有测试+本阶段补断言（link-forward:655「排队中的请求被取消 → 不发 req，返回 REQUEST_CANCELLED」：REQUEST_CANCELLED、不发 req、无 cancel 帧、三层计数全零、后续请求可复用槽位） |
| 2 | 发送前 Grant 被撤销 | Grant 已装（installed），A 已 reserve 未写出 | 撤销（删映射→`rejectByGrantCtx`）↔ A 最终核对 | A 被撤销先手结算；最终核对发现 ctx 非当前 → 不发 req | 无感知 | `revoked_at` 置位、`epoch+1` | `GRANT_REVOKED` | ×req（cancel 仅对 frameSent） | 已有测试且完整（dispatch-race:190「撤销先手 → 不写 req、返回 GRANT_REVOKED、计数归零」） |
| 3 | 发送后 Grant 被撤销 | A 已 `req` 在途 | 撤销 → A 的 `res` 迟到到达 | 撤销结算 A（GRANT_REVOKED）→ 迟到 res 被 `isSettled` 忽略 | 执行完、`res` 被丢；ctx 已被 revoke 帧清除 | `revoked_at` 置位 | `GRANT_REVOKED`（调用方） | grant_update revoke ✓ | 已有测试且完整（dispatch-race:263「已写出 req → 以 GRANT_REVOKED 结算，迟到的 res 被忽略」） |
| 4 | 在线 revoke ack 成功 | Grant 已装，在线 | DB 撤销 → 发 `grant_update revoke` → ack(applied) | 撤销完成、无 syncLag、派发继续按 DB 拒 | ctx 移除、缓存 drop、ack true | `revoked_at` 置位（同事务撤 Sessions） | 后续派发 `GRANT_REVOKED` | grant_update revoke ✓ | 已有测试且完整（3.1 落地后由「部分」转完整：grant-revoke-service 事务 + grant-revoke-sync:92 ack applied） |
| 5 | 在线但无 revoke ack | 同上 | 发 revoke → ack 超时（sweep 判定） | `markSyncLag(ack_timeout)` → **整机停路由**（所有派发 `GRANT_CONTEXT_INVALID`）；fail-closed | 不可知（可能已应用） | `revoked_at` 已提交（不回滚） | `GRANT_CONTEXT_INVALID` | ×req 直到新 hello_ok | 已有测试且完整（grant-revoke-sync:135「ack 超时（sweep 判定）→ failed/ack_timeout + syncLag；DB 撤销仍成立」+ grant-sync:252「撤销 ack 超时 → syncLag（其它 grant 停路由）」+ sync-lag:202「ack 超时 → 排队项立刻 GRANT_CONTEXT_INVALID」） |
| 6 | 撤销前已离线 | 设备离线（无连接） | DB 撤销 → 通知返回 offline | 不伪造在线状态、返回 offline、不抛错；派发按 DB 拒 | 无帧 | `revoked_at` 置位 | `DEVICE_OFFLINE`（派发）/ `GRANT_REVOKED`（撤销后） | ×grant_update | 已有测试且完整（grant-sync:515「离线设备 install / revoke 返回 offline，不发帧也不报错」+ grant-revoke-sync:182 skipped_offline） |
| 7 | 撤销后 Desktop 重连 | 设备曾离线被撤 | 重连握手 → `hello_ok` | 快照按 `isNull(revokedAt)` 重建，不含被撤 Grant | 新 ctx 集合原子替换（同步屏障），旧 ctx 消失 | 无变化 | 后续 `GRANT_CONTEXT_INVALID` | hello_ok 不含被撤项 | 已有测试且完整（Cloud grant-revoke-sync:182 + link-server E 段 :1249/:1267；Desktop remote-grant-context:63 整体替换——两侧分别固化，跨进程组合理由见 3.4 报告） |
| 8 | Cloud 撤销与派发并发 | 在线，Grant 有效 | 撤销事务 ↔ `dispatchToolCall` 同步入 | 线性化于 `reserve()`：要么撤销先结算（不发 req），要么登记先（撤销必命中）——真值表见 forwarder:1037-1042 | 视结果 | `revoked_at` 最终置位 | `GRANT_REVOKED` 或正常结果 | 依线性化结果 | 已有测试且完整（dispatch-race:190/:263 两条真值表 + pauseNextLookup 确定性屏障） |
| 9 | 超时后迟到结果 | A 在途，`deadlineMono` 已过 | sweep 判超时 → Desktop `res` 迟到 | 超时结算 A + 发 `cancel(gateway_timeout)`；迟到 res 被忽略 | 执行完；若自身也过期 → `deliver=false` 不发 res、丢占位 | 无变化 | `REQUEST_TIMEOUT` | cancel ✓（仅 frameSent） | 已有测试且完整（link-forward:614/631/636 + Desktop remote-admission「执行完成时已过 deadline」deliver=false + remote-service:1294 cancel 帧 P1-4） |
| 10 | 取消与正常响应几乎同时 | A 已发出 | abort ↔ `res` 同 tick 竞态 | `finish()` 单一收口：先到者赢，另一方 no-op；恰好一次 cancel | 执行完成、结果写缓存（回放安全） | 无变化 | `REQUEST_CANCELLED` 或正常 | cancel 至多 1 条 | 已有测试且完整（request-registry:124「完成必须恰好一次」+ link-forward:704 恰一次 cancel、:724 双路径只结算一次）；3.4.2 补证两顺序真实执行（dispatch-race:453「AbortSignal 与正常 res 的竞态」——A :554 res 先 settle→随后同窗 abort：成功不被覆盖、cancel 0 条、completed 恰 1、counts 全零；B :596 abort 先 fail→迟到 res 走 `link_duplicate_res`：REQUEST_CANCELLED 不被覆盖、恰 1 条 cancel(client_cancelled)、completed 0；两分支均含重复 abort/重复 res 幂等 + 三层计数精确归零 + 后续请求可用。rig 只替换传输层捕获帧，dispatchToolCall/AbortSignal/handleRes/真实 PG 准入全真） |
| 11 | 同 delivery_id 重复投递 | A 已完成（settled 或缓存 done） | 同 id 同 hash 再投 / 同 id 异 hash 再投 | Cloud：重复 `res` → debug 忽略；Desktop：同 hash → 缓存回放，异 hash → 拒绝不覆盖 | 回放不重复执行（审计如实 +1 行） | 无变化 | 正常 / `PROTOCOL_VIOLATION` | ×req（回放直接 res） | 已有测试且完整（remote-service:388 同 hash 回放、:1406 异 hash PROTOCOL_VIOLATION + link-forward:469 重复 res 忽略） |
| 12 | Grant scope 被收窄 | Grant 有效，scope A+B | 再授权只选 A（epoch+1）→ `replaceGrant` | 旧 ctx revoke + 新 ctx install，未 ack 前 `installed=false` 不可派发 | 旧 ctx 撤销 + 缓存 drop，新 ctx 装入 | `scopes` 更新、`epoch+1`、`revoked_at=null` | 收窄前 scope → `SCOPE_DENIED` | grant_update revoke+install ✓ | 已有测试且完整（grant-sync-consent:182「scope 变化 → 先 revoke 旧 ctx，再 install 新 ctx」，epoch 断言 :228）；3.4.2 补收窄方向（grant-sync-consent:231「scope 收窄 records+coffee → records」——真实 PostgreSQL + 真实 WSS + 真实 Consent HTTP；帧序 revoke→ack→install→ack；DB 断言 scopes 只剩 `records:read`/`revoked_at` null/epoch 恰 2（:318）；ack 前 `installed=false` 且派发被 `GRANT_CONTEXT_INVALID` 拒；ack 后 `search_records` 走新 ctx（req 帧 `grant_ctx`≠旧值）成功、`list_beans` 被 `SCOPE_DENIED` 拒且不发 req；前提锁死 `REMOTE_TOOL_SCOPES.list_beans==="coffee:read"`——先查映射不凭名称假设。旧扩张测试保留未动） |
| 13 | 旧 connectionId 迟到响应 | 连接被顶替，旧 conn 的 res 迟到 | 新连接已握手 → 旧 conn `res` 到达 | `entry.connectionId !== connectionId` → 忽略 + warn，**不污染新连接** | — | 无变化 | 无（忽略） | × | 本阶段新增测试（sync-lag「迟到响应的连接归属」：`link_res_from_other_connection` 此前零覆盖，rig 确定性构造） |
| 14 | 同 Grant 多 Session，撤一条 | Grant 有效，Session S1/S2 | 撤 S1（RFC 7009 单条） | S1 逐请求 401/403；S2 与 Grant 不受影响、派发照常 | 无感知（Session 是 Cloud 侧概念） | 仅 `S1.revoked_at`；Grant 不动 | S1 请求 `UNAUTHORIZED`；S2 正常 | 无帧 | 本阶段新增测试（session-grant「同一 Grant 撤一个 Session」：RFC 7009 撤 S1 → S1 401 + S2 仍可派发 + DB 仅 S1、Grant/epoch 不动） |
| 15 | Cloud 重启后重建连接与快照 | 撤销已提交，进程重启 | 新进程 ← Desktop 重连 → `hello_ok` | `grant_epoch` 从 DB 续增（不归零），快照不含被撤 Grant | 全量替换授权表 | 无变化 | 后续 `GRANT_CONTEXT_INVALID` | hello_ok ✓ | 本阶段新增测试（link-server E「重启 resetDb:false 重连」：快照排除被撤 Grant + grant_epoch 从 DB 续增不归零） |

---

## 六、保持不可变的约束（本审计核对结果）

| # | 约束 | 核对 |
|---|---|---|
| 1 | Remote MCP 仍为 Desktop 在线模式 | ✅ 未触碰（派发依赖 registry 在线连接） |
| 2 | Cloud 不持久化业务数据 | ✅ `mcp_grants/mcp_sessions` 仅授权元数据 |
| 3 | 不允许任意 SQL/文件/Shell | ✅ 8 工具白名单 `isRemoteTool`（dispatch-guard:152） |
| 4 | 仅 8 个只读工具 | ✅ `hello_ok.allowed_tools = REMOTE_TOOLS`（link-server:889） |
| 5 | 不新增 Knowledge Network 工具 | ✅ |
| 6 | Local MCP 不受影响 | ✅ 本阶段零改动 |
| 7 | Session 撤销 ≠ Grant 撤销 | ✅ 现状分离正确；P2-4 要求文档固化，**不合并端点** |
| 8 | WSS 设备握手认证与 OAuth 用户认证独立 | ✅（admission vs authorizeMcpRequest 两条链） |
| 9 | Cloud 授权检查 fail-closed | ✅ `admitDispatch` 逐次读库 + syncLag 整机停路由 |
| 10 | 不改变 Kill Switch | ✅ 本审计零改动；3.x 各阶段同样冻结 |

---

## 七、Phase 3 技术设计冻结建议（待人工审核）

1. **Grant 撤销入口形态**：独立端点（非 RFC 7009），单事务「Grant `revoked_at`+`epoch+1` → Sessions 批撤 → 聚合审计」，锁序 `mcp_grants → mcp_sessions`；通知走 `grant-sync` 既有纪律（先 DB 后通知、失败不回滚、离线跳过）。**是否复用 `revokeMcpSessionsByGrant` 传 tx，冻结为「是」**（其 doc 注释正是为此设计）。
2. **通知失败的定性**：ack 超时 → `syncLag` 整机停路由（已有机制），**不回滚 DB**——冻结为与 grant-sync 完全一致。
3. **cimd mismatch 补通知**：冻结为「补」，与用户撤销共用编排；理由：P1-2 纵深缺口且实现零新增机制。
4. **clientDeadline**：**已冻结为方案③并实施（Phase 3.3）**——MCP HTTP v1 不接受客户端自定义 deadline（不加 `X-Deadline` 类 Header、不读 `_meta.deadline`、不改 SDK）。SDK 2.4.0 无字段是硬事实；客户端取消经 `AbortSignal` 传播，预算由服务端 15s/30s 自管，`computeDeadline` 对非有限 clientDeadline 一律忽略、有限值只允许缩短。若将来有真实客户端诉求再评估接线，且仅允许「只缩短 + finite/clamp」。
5. **`handleCancel`**：冻结为「v1 语义 = 状态零变化的知情通知」，修正注释、补测试；**禁止**加 `cache.drop()`。异步中断留给 v2（与 `request-handler.ts:259` 的 waiter 预告一致）。
6. **ResultCache TTL**：冻结为二选一，实施时择一，不允许「声明但不生效」继续存在。
7. **审计口径**：撤销/取消后已执行读取照常记审计（如实），文档写明「审计行 ≠ 调用方收到的结果」。
8. **测试矩阵 15 项**为 Phase 3.4 验收基线；标注「新增」的 4 项（#7、#11、#13、#14 组合断言）依赖 3.1/3.2 落地。

### 验收标准（分阶段）

| 阶段 | 必须通过的测试 | 环境 | 数据库 | 回归范围 |
|---|---|---|---|---|
| 3.1 | 新增：事务回滚、入口归属校验、撤销后派发 `GRANT_REVOKED`、离线撤销、重连快照排除、ack 超时 syncLag；既有 `mcp-oauth/*`、`link/*` 全绿 | Node 20 + pnpm | **PostgreSQL**（本机 `127.0.0.1:54329`，Docker 需在跑——Phase 0 起该环境多次缺席，须先验证；不接受 mock 代替事务测试） | `pnpm -C cloud test` 全量；Desktop 零改动 |
| 3.2 | 新增：cancel 帧零状态变化断言、重复投递回放、TTL/LRU 二选一行为、`handleReq` 异常兜底；既有 `remote-*` 全绿 | Node 20 | 无需（Desktop SQLite 单测） | `pnpm -C Desktop test` 全量（含 Local MCP 回归）+ typecheck |
| 3.3 | 新增：`computeDeadline` NaN/负/超限 clamp 单测；若接线：「只缩短」集成断言（更晚的 clientDeadline 不延长预算） | Node 20 | 无需 | `cloud/src/link` 相关套件 + `mcp-http` 既有测试 |
| 3.4 ✅ | 15 项矩阵逐条落地全绿（7 列断言齐全）；P2-2 固化 | Node 20 + PostgreSQL | PostgreSQL | 两端全量：`pnpm -C cloud test` + `pnpm -C Desktop test` + `pnpm -C Desktop typecheck` + `remote-safety-panel` E2E——2026-12-06 实测全绿，详见 3.4 报告 |

**通用红线**：不改 Kill Switch、不动 8 工具面、不合并 RFC 7009 与 Grant 撤销语义、不创建超出上述清单的 Migration、每阶段独立 commit 不合并 main。
