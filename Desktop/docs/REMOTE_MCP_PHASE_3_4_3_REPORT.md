# Phase 3.4.3 报告 — 撤销语义对照表与审计口径文档收口（纯文档）

> 阶段：Phase 3.4.3（Remote MCP V1 的 Phase 3 文档尾项，承接 3.4 / 3.4.1 / 3.4.2）
> 分支：`chore/remote-mcp-v1-audit`
> 仓库：`banmu123/BrewPhase`
> 报告日期：2026-12-07
> 阶段性质：**只改文档**。未触碰 `cloud/src/**`、`Desktop/src/**`、测试、协议帧、Scope、工具列表、错误码、OAuth、WSS、Kill Switch、Local MCP、Migration

> **修订（Phase 3.4.4，2026-12-07）**：本报告 §4 表格第 ③ 行的
> 「`already_revoked` 幂等但重发通知」已被 3.4.4 的源码复核推翻——路由只**重试一次**
> 在线同步，`revokeInstalled()` 在发帧前就删除 `byGrantId` / `byCtx`，重试返回
> `not_installed`、不发帧。权威表述见 `REMOTE_MCP_SECURITY_OPERATIONS.md` §4.1.8.2 ③；
> 本报告其余内容保留原始记录，不改写。

---

## 1. Git 基线

- **基线 / 直接父提交**：`0b9e1932850e41618245ed5e2e5480442b80dbaf`
  （`docs(remote-mcp): Phase 3.4.2 验收报告`）
- **开始前核验**：`git branch --show-current` = `chore/remote-mcp-v1-audit`；
  `git rev-parse HEAD` = `git rev-parse origin/chore/remote-mcp-v1-audit` =
  `0b9e1932…`；`git status --short` 为空——分支正确、HEAD 与远程一致、工作区干净。
- **本阶段提交**：`docs(remote-mcp): clarify revoke semantics and audit outcomes`
  （本报告与该提交同时入库，`git log -1 --format=%H` 即其哈希）。
- **执行纪律**：未创建 PR、未合并 main、未切换分支、未改写任何既有提交；
  推送后 `HEAD == origin/chore/remote-mcp-v1-audit`。

## 2. 修改文件

| 文件 | 类型 | 变更（`git diff --numstat`） |
| --- | --- | --- |
| `Desktop/docs/REMOTE_MCP_SECURITY_OPERATIONS.md` | 权威文档 | +180 / −1：新增 §4.1.8（4 个子节、3 张表）、新增 §6.5.11（1 张表 + 4 条禁止）、§4.1 表后加指针、§4.1 硬规则 2 补错误码精度、册首补修订行 |
| `Desktop/docs/REMOTE_MCP_PHASE_3_0_AUDIT.md` | 状态收口 | +7 / −2：P2-3 / P2-4 两行**状态列追加**关闭标记（编号不重编）+ 一段收口说明 |
| `Desktop/docs/REMOTE_MCP_INDEX.md` | 索引 | +2 / −0：§5「唯一权威表落位」登记 §4.1.8 与 §6.5.11 |
| `Desktop/docs/REMOTE_MCP_PHASE_3_4_3_REPORT.md` | 报告 | 本文件（新增） |

删除只有 3 行：§4.1 硬规则 2 的句子改写（1 行）+ P2-3 / P2-4 两行的状态列改写（2 行）；
其余全部为追加。历史测试报告（3.4 / 3.4.2）与旧提交一字未动。

## 3. 新增 §4.1.8：撤销语义与影响范围对照表

位置：紧接着 §4.1.7 之后、§4.2 之前（编号未与任何既有章节冲突，见 §6）。
命名的理由：它描述的是**撤销矩阵各行的语义后果**，属于 §4.1「撤销矩阵」的下位，
不另起 §4.3 以免打断 §4.1 → §4.2 的原有阅读顺序，也不需要改动既有编号。

结构：

| 子节 | 内容 |
| --- | --- |
| §4.1.8.1 | 统一对照表：`操作 / 入口 / 数据库影响 / Session 影响 / Desktop 通知 / 离线行为 / 是否等于 Grant 撤销` 七列 × 六行 |
| §4.1.8.2 | 逐项准确语义：每种操作「做 / 不做 / 失败面」三段式，附源码函数锚点 |
| §4.1.8.3 | 五组不得混淆（写错的形状 → 直接后果） |
| §4.1.8.4 | 与 §4.1 的分工（语义 vs 顺序）+ 六种操作各自的测试落点 |

对照表结论（一行速览）：

| # | 操作 | 是否等于 Grant 撤销 | 是否发 `grant_update` |
| --- | --- | --- | --- |
| ① | RFC 7009 Token Revoke | 否（只撤一条 Session） | 否 |
| ② | Refresh Token 重放（宽限期外） | 否（只撤对应 Session） | 否 |
| ③ | 用户主动撤销 Grant | **是**（唯一以撤销 Grant 为目的的用户入口） | 是（提交后，等 ack） |
| ④ | CIMD `client_id_mismatch` | 是撤销 Grant，但**系统动作、跨用户** | 是（提交后，逐 Grant，≤8 并发） |
| ⑤ | Scope 收窄 / 再授权 | 否（Grant 仍 `active`，范围变小） | 是（先 revoke 旧 ctx，ack 后 install 新 ctx） |
| ⑥ | 设备撤销 | 否（Grant 与 Session 都不动） | 否（发 `bye` + close `4003`） |

## 4. 逐项源码核实证据

任务书要求「对照实际源码确认每种撤销语义，不允许仅根据旧设计文档推断」。
下表是本次核对的落点（函数级锚点，不用行号以避开既往的行漂移问题）：

| # | 源码锚点 | 核实到的关键事实 |
| --- | --- | --- |
| ① | `cloud/src/mcp-oauth/revoke-flow.ts` `revokeToken()`；`sessions.ts` `revokeMcpSession()` | 只按 `mcp_refresh_tokens.session_id` 撤一条 Session（`revoked_reason='client_revoke'`），`revokeMcpSession` 的 `WHERE id = ? AND revoked_at IS NULL` 不含 grant 维度；全文件**无** link/forwarder 调用 ⇒ 无 `grant_update`。无效 token 一律 200；有效 Access JWT → 400 `unsupported_token_type`；`client_id` 不符 → 401。撤后 access JWT 失效由 `cloud/src/mcp-http/authorize.ts` 第 5 步（按 `sid` 回查 Session）实现 |
| ② | `sessions.ts` `rotateMcpRefreshToken()`（`consumed_at` 分支）+ `MCP_REFRESH_REUSE_GRACE_MS = 30_000` | 宽限期外：事务内 `UPDATE mcp_sessions SET revoked_at, revoked_reason='refresh_reuse' WHERE id = 该 session`；宽限期内只写 `mcp_refresh_grace_reuse` 并拒绝。绑定校验（`client_id` / `resource`）在重放处置**之前**，避免错误客户端触发撤销。Grant 行零写入 |
| ③ | `cloud/src/mcp-grants/routes.ts` `POST /mcp/grants/:grantId/revoke` → `sessions.ts` `revokeMcpGrantAndSessions()` | `createRequireAuth` 用户 JWT；`SELECT … AND user_id = ? FOR UPDATE`（不存在与不属于同一 404）；同一事务内 `revoked_at` + `epoch = epoch + 1`（单条 UPDATE）+ 全部未撤销 Session → `grant_revoked` + `mcp_grant_revoked` 审计；审计失败整体回滚；`already_revoked` 幂等但重发通知；提交后 `grant-sync.ts` `revokeGrantFromOnlineDevice()` 才发 `grant_update{op:"revoke"}`，失败/离线只记账不回滚 |
| ④ | `cloud/src/mcp-oauth/cimd-registry.ts` `applyTerminalOnExistingRow()`；`sessions.ts` `revokeMcpGrantsAndSessionsByClient()`；`routes/mcp-oauth.ts` `onGrantsRevoked` → `grant-sync.ts` `revokeGrantsFromOnlineDevices()` | 先 `WHERE client_id = ? AND metadata_version = ?` 版本 CAS（`metadata_version + 1`、INVALID 哨兵），CAS 0 行零写入；命中 1 行后同事务撤该 `client_id` 下全部未撤销 Grant（`epoch+1`）与 Session + 一条 `user_id=NULL` 聚合审计；通知清单来自撤销 UPDATE 的 `RETURNING`；按 `deviceId` 分组、组内串行、组间 `MAX_CONCURRENT_REVOKE_NOTIFY = 8`；逐条 try/catch，单条失败不阻断 |
| ⑤ | `cloud/src/mcp-oauth/consent-flow.ts` grant upsert；`grant-sync.ts` `syncGrantToOnlineDevice()`；`link/forwarder.ts` `replaceGrant()` / `revokeInstalled()` | 同一行 upsert（唯一键 `user_id + client_id + resource`），`epoch` 仅在 scope 变化或从撤销态恢复时 +1；`replaceGrant` = `revokeGrant()` → 旧 ctx 未确认（`rejected`/`ack_timeout`）则直接返回，不 install；install 期间 `installed=false`，`dispatch` 拒绝；`mcp_devices.grant_epoch` 是设备级帧序号（每次 `grant_update` +1），与 `mcp_grants.epoch` 是两个概念；`/mcp` 每请求三交集计有效 scope |
| ⑥ | `cloud/src/mcp-devices/routes.ts` `DELETE /mcp-devices/:id` → `revokeDevice()` + `cleanupConnection()`；`link/link-server.ts` `disconnectDevice()`；`link/dispatch-guard.ts` 第 5 步 | `mcp_devices.status='revoked'`（终态、不删行），`mcp_grants` / `mcp_sessions` 零写入；提交后 `unbind` → `bye{reason:"revoked"}` → close `4003`（`REMOTE_CLOSE.DEVICE_REVOKED`）；无 `grant_update`；撤销后派发在路由已清时 `DEVICE_OFFLINE`，清理未生效窗口内 `DEVICE_REVOKED` |

## 5. 新增 §6.5.11：审计与投递结果的关系（P2-3 收口）

一句话规则：**审计记录证明本地业务执行或读取发生过，不代表调用方一定收到了执行结果。**

四条边界的来源与实现一致：

1. 执行前被拒绝 → 不写成功读取审计（依据 §6.5.4.1「受理前拒绝不记账」；
   越权/授权异常仍写 `success=false` 的行）。
2. 业务已执行、Cloud 先结算（超时 / 取消 / Grant 撤销）→ 本地审计**保留**。
3. 迟到的 `cancel` → 不删审计、不删已完成结果缓存（协议运行时 §8.7 原文：
   「忽略。不修改缓存、不改审计」）。
4. 调用方看到 `GRANT_REVOKED` / `REQUEST_CANCELLED` / `REQUEST_TIMEOUT` → 不得据此
   推断「没读过」，也不得为对齐结果改写审计。

引用的协议语义**不新增**：`cancel` 的四种接收态与「Cloud 只在 `req` 真的写出后才发
`cancel`」引自 `REMOTE_MCP_PROTOCOL_RUNTIME.md` §7.5；「完成后又收到 cancel」引自该文
§8.7。实现侧口径早已固化在 `Desktop/src/main/remote/request-handler.ts` 头注释
（「Remote Audit 记录的是本地事实」），本次只是把它写进安全文档的权威章节。

## 6. 编号与交叉引用检查

| 检查项 | 方法 | 结果 |
| --- | --- | --- |
| 章节编号冲突 | `grep -n "^### 4\.\|^#### 4\.1\.[0-9]\|^#### 6\.5\.[0-9]"` | §4.0 → §4.1 → §4.1.1…§4.1.7 → **§4.1.8** → §4.2 顺序连续；§6.5.1…§6.5.10 → **§6.5.11** 连续。无重号、无跳号 |
| 与 §4.1 撤销矩阵矛盾 | 逐行比对七列语义 | ③ 与「Web 撤销 grant」行一致（同事务撤 Session、提交后通知、离线靠回查）；⑥ 与硬规则 2 一致，仅补 `DEVICE_REVOKED` 的窗口精度 |
| RFC 7009 与 Grant revoke 分离 | 全文档 `RFC 7009` 命中 7 处 | 7/7 均表述为 Session 级、不发 `grant_update`、不动 Grant |
| CIMD 明确为跨用户 | §4.1.8.1 ④ 行 + §4.1.8.2 ④「通知范围」 | 明确「可能跨多个用户」「不能只通知触发本次请求的那个用户」 |
| 设备撤销与 Grant 撤销分离 | §4.1.8.1 ⑥ 行 + §4.1.8.2 ⑥ + §4.1 硬规则 2 | 三处一致：Grant/Session 零写入、`bye` + `4003`、重新配对后授权继续可用 |
| 表格列数一致 | 脚本逐块比对表头与数据行管道数 | 全文档 **344** 行表格数据，0 处列数不一致 |
| P2-4 可标记完成 | 对照 §4.1.8 是否覆盖「六种语义 × 影响面」 | 是，已标记（编号不重编） |
| P2-3 有明确文档落点 | §6.5.11 + `request-handler.ts` 注释互指 | 是，已标记 |

## 7. 验证命令与结果

| 命令 | 结果 |
| --- | --- |
| `git diff --check` / `git diff --cached --check` | **无输出**（无空白错误、无冲突标记） |
| `git diff --cached --stat` | 4 文件 / **+320 −3**（含本报告 +131） |
| `git diff --name-only \| grep -E "^(cloud/src\|Desktop/src\|cloud/tests\|Desktop/tests)/\|\.sql$"` | **无命中** |
| 表格列数脚本（python3，逐块比对管道数） | 0 处不一致 |
| 章节编号 grep | 无重号、无跳号（见 §6） |

## 8. 确认事项

- **未修改**：`cloud/src/**`、`Desktop/src/**`、任何测试文件、协议帧、Scope、
  工具列表、错误码、OAuth 流程、WSS 握手、Kill Switch、Local MCP。
- **未新增**：Migration、配置项、依赖、脚本。
- **未执行**：合并 main、创建 PR、开始新功能阶段。
- 本文档阶段的产物是**描述**，不是**改变**：所有断言都能在 §4 的源码锚点上复核。

## 9. 结论

Phase 3 的文档尾项已完成：六种撤销语义有了唯一权威对照（§4.1.8），审计与投递结果的
关系有了明确规则（§6.5.11），Phase 3.0 审计的 P2-3 / P2-4 以状态列追加的方式关闭，
编号与交叉引用全部通过检查。

*Phase 3.4.3 完成。按任务书要求，本阶段结束后停止——等待人工审核，不开始 Phase 3.5 / Phase 4。*
