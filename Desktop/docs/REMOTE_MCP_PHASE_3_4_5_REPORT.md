# Phase 3.4.5 报告 — 撤销重试与审计回放口径一致性收尾

> 阶段：Phase 3.4.5（3.4.4 的补充审核修正）
> 分支：`chore/remote-mcp-v1-audit`
> 仓库：`banmu123/BrewPhase`
> 基线：`64b5714b9d144ce15ddef617a97cd7249ec94aaa`
> 报告日期：2026-12-07
> 性质：**只改一条源码注释 + 文档**。运行时行为零改动

---

## 1. Git 基线

- 开始前核验：`git branch --show-current` = `chore/remote-mcp-v1-audit`；
  `git rev-parse HEAD` = `git rev-parse origin/chore/remote-mcp-v1-audit` =
  `64b5714b…`；`git status --short` 为空。
- 最终 HEAD：本报告与全部改动同一提交
  （`docs(remote-mcp): align revoke and audit replay semantics`），
  `git log -1 --format=%H` 即其哈希；推送后 `HEAD == origin/chore/remote-mcp-v1-audit`。

## 2. 修改文件与变更范围

| 文件 | 类型 | 变更 |
| --- | --- | --- |
| `cloud/src/mcp-grants/routes.ts` | 源码注释 | +14 / −5，**仅** `POST /mcp/grants/:grantId/revoke` 上方的文档块；无代码行变更 |
| `Desktop/docs/REMOTE_MCP_SECURITY_OPERATIONS.md` | 文档 | +18 / −4：§4.1.8.2 ③ 收紧离线重试边界；§6.5.4.1 缓存回放行改为 `cached.ok` 并加判据说明；§6.5.11 加缓存回放交叉引用 |
| `Desktop/docs/REMOTE_MCP_PHASE_3_4_4_REPORT.md` | 文档 | +21 / −1：头部加 3.4.5 修订声明；§3.1 收紧「补发帧」的枚举；新增 §10 三项边界表 |
| `Desktop/docs/REMOTE_MCP_PHASE_3_4_5_REPORT.md` | 文档 | 本文件（新增） |

## 3. 三项问题：原文与修正后语义

### 3.1 路由注释仍宣称「重发通知」

| | 内容 |
| --- | --- |
| 原文 | 「幂等：已撤销的 Grant 再次撤销返回 `already_revoked`（200）——不重复递增 epoch、不重复写审计；但**仍会**重发一次在线通知。这不是多余：客户端重试常常正是上一次『DB 已撤、通知失败』的重放，重发一次 `grant_update op:"revoke"` 能把丢掉的通知补上（设备没装这条 grant 时转发层返回 `not_installed`，零成本）。」 |
| 修正后 | 已撤销再撤仍返回 `already_revoked`；**不重复更新 Grant 行（不递增 `epoch`）、不重复撤销 Session、不重复写 `mcp_grant_revoked` 审计**；路由**仍执行一次尽力而为的在线同步尝试**，但**是否真正发帧**取决于 Forwarder 是否仍持有该 ctx——`revokeInstalled()` 在发帧前就删除 `byGrantId` / `byCtx`，因此重复请求不会再产生 `grant_update`；`not_installed` 不代表数据库撤销失败；**不承诺**重复请求必然补发通知帧 |

### 3.2 离线重连被写成「补发通知」的机制

| | 内容 |
| --- | --- |
| 原文 | 「只有当上一次同步根本没走到『删 ctx』这一步（无 link、取连接失败、设备离线）时，后续重试才可能真正发出帧。」 |
| 修正后 | 只有先前同步**未执行到 `revokeInstalled()` 删除 ctx 的步骤**、**且**重试时原在线连接仍保留该 ctx（典型是 `inspectForwarder()` 的临时失败），后续重试才可能真正发出帧。`skipped_offline` **不是可重放的通知队列**：设备重连时 `hello_ok.grants` 按数据库重建，已撤销的 Grant 不会出现在快照里——普通离线重连不恢复旧 ctx，也不补发撤销帧 |

### 3.3 缓存回放的审计 `success` 判据

| | 内容 |
| --- | --- |
| 原文 | §6.5.4.1 表格：「缓存命中（回放）→ `success=true`、`error_code` 为空」 |
| 修正后 | `success = cached.ok`；`error_code`：成功为空，失败继承 `cached.error.code`；按缓存结果记录、**不重新执行**业务工具；**不得**把所有缓存命中一概记为成功 |

## 4. 源码证据（文件 / 函数 / 分支）

| 项 | 位置 | 实际事实 |
| --- | --- | --- |
| A | `cloud/src/mcp-grants/routes.ts` `routeMcpGrants()` 的 `POST /mcp/grants/:grantId/revoke` | `outcome.ok` 为真（含 `already_revoked`）时无条件调用 `revokeGrantFromOnlineDevice(...)`；仅 `!outcome.ok` 抛 `grantNotFound()` |
| A | `cloud/src/mcp-oauth/sessions.ts` `revokeMcpGrantAndSessions()` | `FOR UPDATE` 读到 `grant.revokedAt !== null` → 直接 `return { kind: "already_revoked" }`：不执行 Grant UPDATE、不撤 Session、不写 `mcp_grant_revoked` |
| A | `cloud/src/mcp-oauth/grant-sync.ts` `revokeGrantFromOnlineDevice()` | 无 link → `skipped_no_link`；`inspectForwarder()` 抛错 → `failed/inspect_failed`；该用户无连接 → `skipped_offline`；`not_installed` 单独返回，不是 `failed` |
| A | `cloud/src/link/forwarder.ts` `revokeGrant()` | `conn.byGrantId.get(grantId)` 为空 → `{ ok: false, reason: "not_installed" }`，不发帧 |
| A | `cloud/src/link/forwarder.ts` `revokeInstalled()` | 先 `delete byGrantId` / `delete byCtx` → `rejectByGrantCtx(...)` → `bumpGrantEpoch()` → `sendGrantUpdateAndAwait({ op: "revoke" })`。**删 ctx 在发帧之前** |
| A | 设备重连路径 | `hello_ok.grants` 快照按数据库重建（`grant-sync.ts` 头注释与 `forwarder` 快照逻辑）；已撤销 Grant 不在快照内 |
| C | `Desktop/src/main/remote/request-handler.ts` 缓存命中分支 | `cached.state === 'done'` → `safeAudit({ toolName, success: cached.ok, errorCode: cached.ok ? null : cached.error.code })`，`deliver: true`，`stage: 'cached'`；不调用 `executeTool` |

## 5. 运行时行为未改变的声明

- `cloud/src/mcp-grants/routes.ts`：`git diff` 只命中 `/** … */` 注释块。控制流、
  条件、返回值、异常处理、限流、鉴权、数据库调用与审计写入**一行未动**。
- 未修改 `revokeInstalled()` / `revokeGrant()` / `request-handler.ts` 的任何实现。
- 未修改工具数量与 Schema、OAuth / Grant / Session / WSS / 设备认证 / 调度、
  Migration、数据库结构、协议字段。
- 因此 Cloud CI 的 typecheck / lint / test / build 与改动前**应当**等价；任何差异
  只可能来自环境或既有偶发，不会被本改动解释。

## 6. P2-3 / P2-4 状态

**不变，仍为已完成**：3.4.5 只收紧表述（离线重试边界、缓存回放判据、路由注释），
不改变两条权威落点（`REMOTE_MCP_SECURITY_OPERATIONS.md` §4.1.8 / §6.5.11）的结论。
`REMOTE_MCP_PHASE_3_0_AUDIT.md` 本阶段未修改。

## 7. 验证结果

| 检查 | 命令 / 方法 | 结果 |
| --- | --- | --- |
| 空白与冲突标记 | `git diff --check`、`git diff --cached --check` | 均无输出 |
| 变更文件清单 | `git diff --cached --name-only` | 3 个已跟踪文件 + 本报告；无测试、无 Migration、无协议文件 |
| 注释 vs 文档语义 | 逐句比对 §3.1 的六条要求与 `SECURITY_OPERATIONS.md` §4.1.8.2 ③ | 一致（`already_revoked` / 不重复写 / 重试同步 / 取决于 ctx / `not_installed` 非失败 / 不承诺补帧） |
| 离线重连描述 | 对照 `hello_ok` 快照重建与 `skipped_offline` | §4.1.8.1 ③ 行与 §4.1.8.2 ③ 均不再把离线写成补发机制 |
| 缓存回放表格 | 对照 `request-handler.ts` 的 `cached.ok` 分支 | 表格 `success` 列 = `cached.ok`，`error_code` 列 = 失败继承 `cached.error.code` |
| §6.5.4.1 ↔ §6.5.11 | 交叉阅读 | §6.5.11 新增「缓存回放不在本表内」并指向 §6.5.4.1，无重复定义 |
| 章节编号 | `grep` 章节头 | 未新增章节号；§4.1.8 / §6.5.4.1 / §6.5.11 编号不变 |
| 表格列数 | 脚本逐块比对管道数 | 无列数不一致 |

## 8. CI

- 触发条件：`cloud-ci.yml` 的 `push.paths` 含 `cloud/**`，本提交修改了
  `cloud/src/mcp-grants/routes.ts`，**应当**触发 `Cloud CI`
  （`Typecheck · Lint · Test · Build` + Docker 作业）。
- 该 workflow 的步骤：`pnpm install --frozen-lockfile` → `pnpm typecheck` →
  `pnpm lint` → `pnpm test`（真实 PostgreSQL 16）→ `pnpm build` → 校验 dist 迁移资产。
- 本报告与触发提交是**同一提交**，无法把运行结果写进自身；该提交对应的
  GitHub Actions run 结果是本次交付说明的一部分，状态以 Actions 页面为准。
  若失败，必须区分「环境/基础设施故障」与「真实测试失败」，不以本地通过代替结论。

## 9. 未执行事项

- 未开始 Phase 4.0；未合并 main；未创建 PR。
- 未重构任何无关代码；未修改历史报告中与本次三处问题无关的结论
  （3.4.4 报告只追加 §10 与两处对应修订）。
- 未修改任何测试、Migration、协议文档内容。

*Phase 3.4.5 完成。*
