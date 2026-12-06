# Phase 3.4 报告 — Cloud / Desktop 并发集成测试与生命周期收敛验收

> 阶段：Phase 3.4（远程 MCP V1 多阶段审计的第 4 阶段）
> 分支：`chore/remote-mcp-v1-audit`
> 仓库：`banmu123/BrewPhase`
> 报告日期：2026-12-06
> 修订：Phase 3.4.1 文档一致性修正（15 项矩阵编号对齐审计文档第五节、Git 元数据与统计修正；未改任何生产代码或测试）
> 修订：Phase 3.4.2 证据补强（矩阵 #10 竞态两顺序、#12 scope 收窄方向——见下方「修订说明」及 `REMOTE_MCP_PHASE_3_4_2_REPORT.md`）

---

## 修订说明（Phase 3.4.2，2026-12-06）

Phase 3.4.1 复核发现第 4 节将 #10、#12 标为【已有完整】，但其证据是间接的：

- **#10**：此前只有 `request-registry` 单测（结算恰好一次）与 `link-forward` 单侧断言（abort 后恰一条 cancel），**没有在真实 `dispatchToolCall()` 链路上按确定性顺序实际执行「res 先到 / abort 先到」两个竞态分支**。
- **#12**：此前只有扩张方向（records → records+coffee）的帧序与 epoch 断言，**没有收窄方向（records+coffee → records）的真实 Consent HTTP + WSS + DB 证据**，也未验证收窄后旧 scope 派发被 `SCOPE_DENIED` 拒且不发 req。

Phase 3.4.2 补齐（**未改任何生产代码**；2 个测试文件 +354/−1，另 2 个文档文件 +22/−5）：

- **#10**：`cloud/tests/link/dispatch-race.test.ts:453` 新增 describe「AbortSignal 与正常 res 的竞态（矩阵 #10）」——`:554` A 分支（res 先 settle → 同步窗口内 abort：成功不被覆盖、cancel 0 条、completed 恰 1、三层计数全零）、`:596` B 分支（abort 先 fail → 迟到 res 走 `link_duplicate_res`：REQUEST_CANCELLED 不被覆盖、恰 1 条 cancel(client_cancelled)、completed 0）；两分支均含重复 abort / 重复 res 幂等断言与「后续请求可用」。
- **#12**：`cloud/tests/mcp-oauth/grant-sync-consent.test.ts:231` 新增「scope 收窄 records+coffee → records」——真实 PostgreSQL + 真实 WSS + 真实 Consent HTTP，帧序 revoke→ack→install→ack；DB 断言 scopes 只剩 `records:read`、`revoked_at` null、epoch 恰 2（:318）；ack 前 `installed=false` 且派发被 `GRANT_CONTEXT_INVALID` 拒；ack 后 `search_records` 走新 ctx（req 帧 `grant_ctx` ≠ 旧值）成功、`list_beans` 被 `SCOPE_DENIED` 拒且不发 req；前提锁死 `REMOTE_TOOL_SCOPES.list_beans === "coffee:read"`（先查映射，不凭名称假设）。原扩张测试（:182）保留未动。

**结论**：#10/#12 由「间接证据的已有完整」升级为「两顺序 / 双方向真实执行的完整覆盖」；四分类计数不变（11+1+3+0=15）。本节为追加修订，正文第 4/5 节保留 3.4 原始记录不改写。详见 `REMOTE_MCP_PHASE_3_4_2_REPORT.md`。

---

## 1. 本阶段基线 commit

- **基线 commit**：`e796a28deab3e09c8c7df17449bfb7f99283a318`
  （`feat(cloud): Phase 3.3 HTTP Deadline 决策冻结与预算安全加固`）
- **直接父提交**：`e796a28deab3e09c8c7df17449bfb7f99283a318` —— 与基线是同一提交，
  Phase 3.4 直接落在 Phase 3.3 之上。
  （`036978213ccacf26d9dd8283d9cd2b2f13abc854` 是更早的 Phase 3.2 提交，**不是**本阶段直接父提交。）
- **本阶段提交**：`3f6cbf19d7f83813d85ecc4e79b4761c55e301bb`
  （`test(remote-mcp): Phase 3.4 并发集成测试与生命周期收敛验收`）
- **分支与推送状态**：分支 `chore/remote-mcp-v1-audit`，已推送 GitHub，
  `HEAD == origin/chore/remote-mcp-v1-audit == 3f6cbf19d7f83813d85ecc4e79b4761c55e301bb`。
- **工作区状态**：提交后工作区干净（`git status --short` 为空）。
- 未创建 PR，未合并 main。

## 2. 修改文件清单

Phase 3.4 提交（`3f6cbf1`）共 8 个文件，+458 / −23：

| 文件 | 类型 | 变更 |
| --- | --- | --- |
| `cloud/src/link/forwarder.ts` | 生产 | §四 `dispatchToolCall` 第 5 步 `nowMono()` 双采样修复（+15/−5，合计 20 行 diff） |
| `cloud/tests/helpers/link-server.ts` | 测试设施 | `createLinkHarness` 增加 `nowMono` 注入选项（+4/−0） |
| `cloud/tests/link/link-forward.test.ts` | 测试 | §四 确定性回归测试 ×2 + 场景 #1 补强断言（+131/−0） |
| `cloud/tests/link/link-server.test.ts` | 测试 | 场景 #15 重启组合测试（+36/−0） |
| `cloud/tests/link/sync-lag.test.ts` | 测试 | 场景 #13 连接归属测试（+37/−0） |
| `cloud/tests/mcp-http/session-grant.test.ts` | 测试 | 场景 #14 同 Grant 双 Session 撤销测试（+58/−0） |
| `Desktop/docs/REMOTE_MCP_PHASE_3_0_AUDIT.md` | 文档 | Phase 3.4 状态、矩阵图例、15 行状态列、验收表更新（+19/−18） |
| `Desktop/docs/REMOTE_MCP_PHASE_3_4_REPORT.md` | 文档 | 本报告（+158/−0） |

不含本报告的 7 个文件：+300 / −23。

## 3. 生产代码修改及必要性

**唯一生产代码修改**：`cloud/src/link/forwarder.ts` — `dispatchToolCall` 第 5 步时间采样修正。

- **原缺陷**：第 5 步先调 `nowMono()` 用于 `link_request_dispatched` 日志字段，随后再次调用 `nowMono()` 传给 `requests.reserve()`。两次采样之间存在真实时间间隙，reserve 超时判定与日志/审计时间戳可能不一致；在慢调度下，reserve 可能用到比日志更晚的时间，导致超时预算被隐性侵蚀。
- **修复方式**：单次采样 `const monoNow = nowMono()`，加 `Number.isFinite` 双门校验，同一个已校验值同时用于日志字段与 `requests.reserve()`。
- **必要性**：属任务书 §四 明确授权的修正（确定性时间源一致性），且已通过变异验证（恢复双采样后确定性回归测试转红）。
- **未改动**：协议 / ReqFrame / 预算 / SDK / Kill Switch / Local MCP / RFC 7009 语义 / Migration / 生产测试钩子——全部保持原样（§八 边界）。

测试设施 `cloud/tests/helpers/link-server.ts` 增加 `nowMono` 注入选项，使 §四 回归测试能以确定性时间源驱动，不触碰任何生产钩子。

## 4. 15 项矩阵逐项测试位置

**编号与场景名称以 `Desktop/docs/REMOTE_MCP_PHASE_3_0_AUDIT.md` 第五节「并发场景测试矩阵（15 项）」为唯一权威来源**，本节与第五节均使用同一套编号。

四分类：**【已有完整】** / **【补断言】** / **【新增】** / **【暂无法覆盖】**（本阶段无暂无法覆盖项）。
分类计数：已有完整 **11** + 补断言 **1** + 新增 **3** + 暂无法覆盖 **0** = **15**。

| # | 场景（权威名称） | 测试位置（已核对实际断言） | 分类 |
| --- | --- | --- | --- |
| 1 | 排队时客户端断开 | `cloud/tests/link/link-forward.test.ts:655`「排队中的请求被取消 → 不发 req，返回 REQUEST_CANCELLED」（本阶段补强 :683-701 三层计数归零、:691 无 cancel 帧、:699 槽位复用） | 【补断言】 |
| 2 | 发送前 Grant 被撤销 | `cloud/tests/link/dispatch-race.test.ts:190`「撤销先手 → 不写 req、返回 GRANT_REVOKED、计数归零」 | 【已有完整】 |
| 3 | 发送后 Grant 被撤销 | `cloud/tests/link/dispatch-race.test.ts:263`「已写出 req → 以 GRANT_REVOKED 结算，迟到的 res 被忽略」 | 【已有完整】 |
| 4 | 在线 revoke ack 成功 | `cloud/tests/mcp-oauth/grant-revoke-sync.test.ts:92`「在线 + ack applied → 通知结果 revoked，设备收到 op:"revoke" 帧」+ `cloud/tests/mcp-oauth/grant-revoke-service.test.ts:87`（撤销 Grant + 全部关联 Session + 聚合审计，epoch 原子 +1） | 【已有完整】（3.1 落地后由「部分」转完整） |
| 5 | 在线但无 revoke ack | `cloud/tests/mcp-oauth/grant-revoke-sync.test.ts:135`「ack 超时（sweep 判定）→ failed/ack_timeout + syncLag；DB 撤销仍成立」+ `cloud/tests/link/grant-sync.test.ts:252`「撤销 ack 超时 → syncLag（设备上其它 grant 也停路由）」+ `cloud/tests/link/sync-lag.test.ts:202`「ack 超时 → 排队项立刻以 GRANT_CONTEXT_INVALID 结算」 | 【已有完整】 |
| 6 | 撤销前已离线 | `cloud/tests/link/grant-sync.test.ts:515`「离线设备 install / revoke 返回 offline，不发帧也不报错」+ `cloud/tests/mcp-oauth/grant-revoke-sync.test.ts:182`「设备离线 → skipped_offline；重连后 hello_ok 不含被撤销 Grant」 | 【已有完整】 |
| 7 | 撤销后 Desktop 重连 | Cloud `grant-revoke-sync.test.ts:182` + `cloud/tests/link/link-server.test.ts:1249/:1267`（E 段快照）；Desktop `Desktop/tests/unit/remote-grant-context.test.ts:63`「重连后的快照整体替换」——两侧分别固化 | 【已有完整】 |
| 8 | Cloud 撤销与派发并发 | `cloud/tests/link/dispatch-race.test.ts:190/:263` 两条真值表（撤销先手 / 登记先手），确定性屏障 = `pauseNextLookup()`（:58-97 可暂停 lookup 包装器，测试设施、生产不可见） | 【已有完整】 |
| 9 | 超时后迟到结果 | `cloud/tests/link/link-forward.test.ts:614`（REQUEST_TIMEOUT + `cancel(gateway_timeout)`，:631 reason 断言）+ `:636`（超时后迟到 res 不改变任何东西）；Desktop `Desktop/tests/integration/remote-admission.test.ts`「执行完成时已过 deadline → 不发 res、不落成功缓存、审计记超时」（`outcome.deliver=false`、`stage='expired'`）+ `remote-service.test.ts:1294` cancel 帧 P1-4（收到 cancel 状态零变化） | 【已有完整】 |
| 10 | 取消与正常响应几乎同时 | `cloud/tests/link/request-registry.test.ts:124`「完成必须恰好一次」（二次 settle 返回 false、fail 后 settle 无效=先到者赢）+ `cloud/tests/link/link-forward.test.ts:704`（abort 后恰一次 `cancel(client_cancelled)`）+ `:724`（超时与断线同时只结算一次、不二次释放） | 【已有完整】（3.4.2 补证：`dispatch-race.test.ts:453` res 先 / abort 先两顺序真实执行——见顶部修订说明） |
| 11 | 同 delivery_id 重复投递 | `Desktop/tests/integration/remote-service.test.ts:388`（同 id 同 hash → 回放 `meta.cached=true`、业务只执行一次）+ `:1406`（异 hash → PROTOCOL_VIOLATION、不覆盖原缓存）+ `cloud/tests/link/link-forward.test.ts:469`（重复 res 只完成一次） | 【已有完整】 |
| 12 | Grant scope 被收窄 | `cloud/tests/mcp-oauth/grant-sync-consent.test.ts:182`「scope 变化 → 先 revoke 旧 ctx，再 install 新 ctx」（epoch 断言 :228；3.4.1 时引用的 :180/:210 因 3.4.2 新增 2 行 import 顺移为 :182/:228）+ `:409`（ack 超时 → 仍 302，但该 grant 不可派发；原引 :274 同因顺移） | 【已有完整】（3.4.2 补证：`:231` 收窄方向真实 Consent HTTP + WSS + DB——见顶部修订说明） |
| 13 | 旧 connectionId 迟到响应 | `cloud/tests/link/sync-lag.test.ts:579` describe「迟到响应的连接归属（矩阵 #13）」/ `:584` 测试 | 【新增】 |
| 14 | 同 Grant 多 Session，撤一条 | `cloud/tests/mcp-http/session-grant.test.ts:86`「同一 Grant 撤一个 Session：S1 立即 401，S2 不受影响且仍可派发（矩阵 #14）」 | 【新增】 |
| 15 | Cloud 重启后重建连接与快照 | `cloud/tests/link/link-server.test.ts:1267`「重启（resetDb:false）后重连：快照排除被撤 Grant，grant_epoch 从 DB 续增（矩阵 #15）」 | 【新增】 |

**辅助回归验证（不占用 15 项矩阵编号）**：

- **§四 `nowMono()` 单次采样**：`cloud/tests/link/link-forward.test.ts:823` describe「Phase 3.4：单调时钟单次采样」，测试 `:841`（同一次派发只采样一次，排队预算与 deadline 同源）与 `:885`（派发窗口内时钟变坏，不存在第二次未校验采样）；已变异验证（恢复双采样即转红）。
- **P2-2 settledIds 512 环形窗口**：`cloud/tests/link/request-registry.test.ts:329`「settledIds 512 环形窗口（P2-2 行为固化）」单测试完整（入环、覆盖、淘汰顺序），Phase 3.4 复核完好无重复。

**新增测试理由（#13/#14/#15）**：

- **#13**：`handleRes` 的 `link_res_from_other_connection` 分支（`entry.connectionId !== connectionId` → warn 并忽略）在本阶段前零覆盖。真实 WSS 上该 mismatch 窗口不可稳定构造（连接顶替会先结算 entry），因此用本文件已有的 `createRig` 设施直接驱动 `forwarder.handleRes`——被替换的是构造时机，不是被测逻辑。
- **#14**：任务书指定的组合场景——同一 Grant 下 S1 被 RFC 7009 撤销、S2 不受影响且仍可派发，横跨 HTTP 撤销端点、Session 行、Grant epoch、Link 派发四层。
- **#15**：任务书要求「如当前测试设施不能真正重启 Cloud 进程，必须明确说明」——本阶段以 `createLinkHarness({resetDb:false})` 构造重启语义（同一 PG 库、新 LinkServer 实例、连接归零、快照与 `grant_epoch` 从库续读），非 OS 进程级重启；该限制在此明确声明。

## 5. 每项七维断言结论

七维：①初始状态 ②并发操作顺序 ③Cloud 终态 ④Desktop 终态 ⑤DB 终态 ⑥错误码 ⑦帧许可。
编号与场景名称同第 4 节（= 审计文档第五节）；N/A 均注明原因。各行内容与审计文档第五节逐列对应。

| # | ①初始状态 | ②并发操作顺序 | ③Cloud 终态 | ④Desktop 终态 | ⑤DB 终态 | ⑥错误码 | ⑦帧许可 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ✅ 设备并发槽位已满；A、B 两条请求正在执行；C 进入排队状态 | ✅ C 排队后触发 `AbortController.abort()` | ✅ C 按 `REQUEST_CANCELLED` 结算；A、B 完成后 pending/queued/user/device/connection 全部归零；后续新请求能正常复用槽位（:699 `dispatchAndReply` 复用成功） | ✅ Desktop 未收到 C 的 req（`reqFrames` 仍为 2） | N/A：请求本身不落业务数据库 | ✅ `REQUEST_CANCELLED`（非 DEVICE_OFFLINE） | ✅ C 不允许发 req、不允许发 cancel；断言 cancel 帧数量为 0（:691） |
| 2 | ✅ Grant 已装（installed），A 已 reserve 未写出 | ✅ 撤销（删映射→`rejectByGrantCtx`）↔ A 最终核对，`pauseNextLookup` 屏障停在核对点 | ✅ A 被撤销先手结算；最终核对发现 ctx 非当前 → 不发 req；计数归零 | N/A：纯 Cloud 侧竞争，无感知 | ✅ `revoked_at` 置位、`epoch+1`（由撤销事务保证） | ✅ `GRANT_REVOKED`（retryable:false） | ✅ ×req（投递屏障断言 req 帧仅 2 条） |
| 3 | ✅ A 已 `req` 在途（`reqFrames=1`） | ✅ 撤销 → A 的 `res` 迟到到达 | ✅ 撤销结算 A（GRANT_REVOKED）→ 迟到 res 被 `isSettled` 忽略、计数归零；撤销后同 grant 再派发 `GRANT_CONTEXT_INVALID` | ✅ 执行完、`res` 被丢 | ✅ `revoked_at` 置位 | ✅ `GRANT_REVOKED`（调用方） | ✅ grant_update revoke ✓ |
| 4 | ✅ Grant 已装、在线、已装入快照 | ✅ DB 撤销 → 发 `grant_update revoke` → ack(applied) | ✅ 撤销完成、无 syncLag、派发继续按 DB 拒 | ✅ ctx 移除、缓存 drop、ack true | ✅ `revoked_at` 置位、同事务撤 Sessions、epoch 原子 +1 | ✅ 后续派发 `GRANT_REVOKED` | ✅ grant_update revoke ✓ |
| 5 | ✅ 同上（在线、已装） | ✅ 发 revoke → ack 超时（`sweep` 推进，非真实等待） | ✅ `syncLag(ack_timeout)` → 整机停路由：排队项立即 `GRANT_CONTEXT_INVALID`、其它 grant 也停；fail-closed，DB 撤销不回滚 | N/A：不可知（可能已应用）——矩阵列即「不可知」 | ✅ `revoked_at` 已提交（不回滚） | ✅ `GRANT_CONTEXT_INVALID` / 撤销调用方 `ack_timeout` | ✅ ×req 直到新 hello_ok |
| 6 | ✅ 设备离线（无连接） | ✅ DB 撤销 → 通知返回 offline | ✅ 不伪造在线状态、返回 offline、不报错、不发帧；重连快照不含被撤 Grant | N/A：无帧、无感知 | ✅ `revoked_at` 置位 | ✅ `offline`（通知）/ 派发侧 `GRANT_REVOKED`、离线派发 `DEVICE_OFFLINE` | ✅ ×grant_update（断言 0 帧） |
| 7 | ✅ 设备曾离线被撤（含被撤 Grant 与存活 Grant） | ✅ 重连握手 → `hello_ok` | ✅ 快照按 `isNull(revokedAt)` 重建，不含被撤 Grant；`grant_epoch` 从 DB 续读 | ✅ 新 ctx 集合原子替换（`remote-grant-context:63`：不在新快照里的旧 ctx 立即失效、返回 `revokedContexts` 供清缓存） | ✅ 无变化（从库读） | ✅ 后续 `GRANT_CONTEXT_INVALID` | ✅ hello_ok 不含被撤项 |
| 8 | ✅ 在线、Grant 有效、请求已通过授权校验停在最终核对 | ✅ 撤销事务 ↔ `dispatchToolCall` 同步入：两条真值表分别固化（撤销先手→不发 req；登记先→撤销必命中） | ✅ 线性化于 `reserve()`/核对点，无第三种中间态 | N/A：视结果 | ✅ `revoked_at` 最终置位 | ✅ `GRANT_REVOKED` 或正常结果 | ✅ 依线性化结果（屏障断言 req 帧数） |
| 9 | ✅ A 在途、`deadlineMono` 已过（sweep 推进） | ✅ sweep 判超时 → Desktop `res` 迟到到达 | ✅ 超时结算 A + 发恰一条 `cancel(gateway_timeout)`；迟到 res 被当重复丢弃、计数归零 | ✅ 执行完；执行完成时已过 deadline → `deliver=false` 不发 res、不落成功缓存、审计记 REQUEST_TIMEOUT | N/A：无变化 | ✅ `REQUEST_TIMEOUT` | ✅ cancel ✓（仅 frameSent；reason=gateway_timeout 断言） |
| 10 | ✅ A 已发出（req 在途或已入缓存 done） | ✅ abort ↔ `res` 交错：`finish()` 单一收口，先到者赢，另一方 no-op | ✅ 恰好一次结算：二次 settle 返回 false、超时+断线同轮只结算一次、计数不为负 | ✅ 执行完成、结果写缓存（回放安全） | N/A：无变化 | ✅ `REQUEST_CANCELLED` 或正常结果 | ✅ cancel 至多 1 条（abort 获胜路径恰一条 `client_cancelled`；对未发出 id 断言 0 条） |
| 11 | ✅ A 已完成（settled 或缓存 done） | ✅ 同 id 同 hash 再投 / 同 id 异 hash 再投 | ✅ 重复 `res` → 忽略（只完成一次） | ✅ 同 hash → 缓存回放（`meta.cached=true`、业务只执行一次）；异 hash → PROTOCOL_VIOLATION、不覆盖原缓存 | N/A：无变化 | ✅ 正常 / `PROTOCOL_VIOLATION` | ✅ ×req（回放直接 res） |
| 12 | ✅ Grant 有效，scope A+B | ✅ 再授权只选 A（epoch+1）→ `replaceGrant`：先 revoke 旧 ctx 再 install 新 ctx | ✅ 未 ack 前 `installed=false` 不可派发（ack 超时→302 但不可派发） | ✅ 旧 ctx 撤销 + 缓存 drop，新 ctx 装入 | ✅ `scopes` 更新、`epoch+1`、`revoked_at=null` | ✅ 收窄前 scope → `SCOPE_DENIED` | ✅ grant_update revoke+install ✓ |
| 13 | ✅ 测试 rig 建立 conn-2 并在其上 reserve 请求（**不真实建立 conn-1 再替换**） | ✅ 用 conn-1 作为不同 connectionId 调用 `handleRes`（异属响应先到），再用 conn-2 正确响应完成 | ✅ warn `link_res_from_other_connection`；entry 仍 `sent`、计数不被错误释放、syncLag 不误标、无 grant_update；conn-2 正确 res 后 settle、计数归零 | N/A：Link 层行为（矩阵列即「—」） | N/A：不落业务数据库 | N/A：非错误路径，warn 后忽略 | ✅ 断言 grant_update 0 条 |
| 14 | ✅ 同 Grant 下 S1/S2 两 Session 同基线（同 grant_id、不同 sid） | ✅ RFC 7009 真端点撤 S1 → S2 继续 discover/tools-call | ✅ discover(S2)=200、tools/call 200、link 派发 calls +1 且 userId 正确 | N/A：Session 是 Cloud 侧概念，矩阵列即「无感知」 | ✅ `S1.revoked_at` 非空 / `S2.revoked_at` null / grant `revoked_at` null、epoch 不变 | ✅ S1 请求 401；S2 正常 | N/A：无帧（矩阵列即「无帧」） |
| 15 | ✅ 撤销已提交 + `grant_epoch=6` 后构造重启（`resetDb:false`，新 LinkServer 实例、连接数 0） | ✅ 重启后 Desktop 重连握手 | ✅ 快照仅含存活 Grant（被撤项排除）、`grant_epoch` 从 DB 续增不归零（5→6） | N/A：矩阵列「全量替换授权表」由 #7 的 Desktop 断言覆盖，本用例为 Cloud 侧重连 | ✅ 从库续读（无变化） | N/A：无错误路径 | ✅ handshake/hello_ok 帧字段断言 |

## 6. PostgreSQL 与 WSS 测试环境说明

- **PostgreSQL**：真库，本机 `localhost:54329`（容器 `brewphase-pg-test`），测试库 `brewphase_test`。Cloud 测试通过 `cloud/vitest.config.ts` 的 `globalSetup` 自动建表/重置；不接受 mock 代替事务测试。
- **WSS**：Link Server 在测试内以真实 `ws` 服务启动（ephemeral 端口），`OnlineDevice` 作为真实 WS 客户端收发帧；HTTP 侧经真实 Fastify 端口。
- **#13 的测试边界**：通过测试 rig **确定性驱动不同 connectionId 的响应归属检查**，验证非当前连接响应不会污染当前连接的 pending 请求——**该测试不是完整的真实 WSS 连接替换端到端复现**（真实 WSS 上 mismatch 窗口不可稳定构造：连接顶替会先结算 entry；被替换的是构造时机，不是被测逻辑）。
- **运行纪律**：`fileParallelism: false` — vitest 必须从 `cloud/` 目录执行；从仓库根跑会并行共享 PG 导致 authorize 400 连环失败（本阶段已踩坑并纠正）。
- **Desktop**：vitest 单元/集成测试 + Playwright E2E（`pnpm e2e`，globalSetup 自动重建 ChromeExtension dist）。

## 7. Cloud 全量测试结果

以下为 Phase 3.4 阶段实际执行的测试结果（由本阶段执行产生）：

- **定向（8 文件）**：131/131 通过
  - dispatch-race 7、grant-sync 24、sync-lag 10、grant-race 4、session-lifecycle 12、link-forward 41、request-registry 24、forwarding 9
- **全量**：**89 文件 / 1802 测试全部通过**（286.5s，exit 0）— 最终代码态（含全部新增测试与探针还原后）重跑。
- Skip/Flaky：0；无环境失败隐瞒。

## 8. Desktop 全量测试结果

以下为 Phase 3.4 阶段实际执行的测试结果（由本阶段执行产生）：

- **定向（4 文件）**：145/145 通过
  - remote-service、remote-cache-and-state、remote-grant-context、remote-admission
- **全量**：**137 文件 / 2259 passed / 29 skipped**（386.8s）
  - 29 个 skip 全为平台条件跳过（isWindows symlink/git、Native Host 二进制缺失、MCP bridge 仅 darwin/linux），经 grep 证实与 Remote MCP 无关。
- **E2E**：`pnpm e2e tests/e2e/remote-safety-panel.e2e.spec.ts` → **2 passed**（15.3s）：
  - 「安全面板：入口隐藏时，已开启的远程访问仍能从 UI 找到并关闭」
  - 「安全面板：从未开启时不渲染」

## 9. Typecheck / Lint 结果

Phase 3.4 阶段实际执行（由本阶段执行产生）：

| 项 | 结果 |
| --- | --- |
| Cloud `pnpm typecheck` | ✅ 通过 |
| Cloud `pnpm lint` | ✅ 通过 |
| Desktop `pnpm typecheck` | ✅ 通过 |

## 10. 剩余风险

1. **#15 非 OS 进程级重启**：`resetDb:false` 模拟重启（新 LinkServer 实例 + 同库），不覆盖 Electron/Node 进程崩溃恢复的内存态差异。属测试设施固有限制，已明确声明。
2. **#13 为 rig 构造**：mismatch 分支未经真实并发连接顶替路径端到端驱动（见第 6 节测试边界声明）；真实路径的等价性由「连接顶替先结算 entry」的实现事实保证，但无帧级端到端复现。
3. **平台条件 skip 29 项**：Windows 上无法执行 symlink/git/Native Host/darwin-bridge 相关用例，属环境限制，非本阶段引入。
4. **E2E 覆盖面**：remote-safety-panel 2 例通过，但未覆盖全部 15 场景的 UI 端（任务书仅要求「存在现成 remote-safety-panel E2E 则执行」）。

## 11. 未解决问题及是否阻断 V1

- **未解决问题**：无新增未解决问题。
- **已知历史项**（承接前序阶段，非本阶段引入）：
  - `safeStorage.isEncryptionAvailable` 弃用警告 — 不阻断 V1。
  - 画布名称点击卡死（诊断打点已埋，无现场） — 与 Remote MCP 无关，不阻断 V1。
- **分类计数（=15）**：原有完整 **11**（#2-#12）+ 本阶段补充断言 **1**（#1）+ 本阶段新增 **3**（#13/#14/#15）+ 暂无法覆盖 **0** = **15**。
- **是否阻断 V1**：**否**。15/15 场景落地，两端全量绿，typecheck/lint 绿，E2E 绿。

## 12. Git diff 摘要与提交 SHA

- **基线 / 直接父提交**：`e796a28deab3e09c8c7df17449bfb7f99283a318`
- **本阶段提交 SHA**：`3f6cbf19d7f83813d85ecc4e79b4761c55e301bb`
  （`test(remote-mcp): Phase 3.4 并发集成测试与生命周期收敛验收`）
- **diff 统计（`git show --numstat` 实测）**：8 个文件，**+458 / −23**

| 文件 | + | − |
| --- | --- | --- |
| `Desktop/docs/REMOTE_MCP_PHASE_3_0_AUDIT.md` | 19 | 18 |
| `Desktop/docs/REMOTE_MCP_PHASE_3_4_REPORT.md` | 158 | 0 |
| `cloud/src/link/forwarder.ts` | 15 | 5 |
| `cloud/tests/helpers/link-server.ts` | 4 | 0 |
| `cloud/tests/link/link-forward.test.ts` | 131 | 0 |
| `cloud/tests/link/link-server.test.ts` | 36 | 0 |
| `cloud/tests/link/sync-lag.test.ts` | 37 | 0 |
| `cloud/tests/mcp-http/session-grant.test.ts` | 58 | 0 |

- 不含本报告的 7 个文件：**+300 / −23**。
- **推送状态**：已推送 `origin/chore/remote-mcp-v1-audit`（`e796a28..3f6cbf1`），推送后 `HEAD == origin`；工作区干净。未建 PR、未合并 main。

---

*Phase 3.4 完成（本文档经 Phase 3.4.1 文档一致性修正、Phase 3.4.2 证据补强修订——修订均为追加，正文保留原始记录）。按任务书要求，本阶段结束后停止——不开始 Phase 3.5 / Phase 4、不公开发布、不合并 main。*
