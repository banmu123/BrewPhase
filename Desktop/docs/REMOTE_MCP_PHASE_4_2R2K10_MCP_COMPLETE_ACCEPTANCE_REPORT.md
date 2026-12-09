# Phase 4.2-R2K10 — MCP 完整数据与安全验收

> 结论：**八工具用账户 A 的真实非空数据全部通过**（200 + `isError=null` + 返回内容含 `R2K10` 标识 + 条目数与本机 SQLite 逐项一致）；**负例 C（Session 撤销）通过**。账户 B 因缺少第二个 Cloud 身份 **BLOCKED**，连带 F/G 无法执行；D 需窄 scope 再授权，**NOT RUN**；H 仅做到行数+摘要的单向快照，**PARTIAL**。**P1-2 仍 OPEN**。

---

## 1. Git

| 项 | 值 |
|---|---|
| 基线 | `86abd882613cae494a619b3eecfcdd5789462573`（R2K9） |
| 分支 | `ops/remote-mcp-phase-4-2r2k10-mcp-complete-acceptance` |
| 生产代码 | **零修改**（仅文档修正与脚本修正） |

## 2. P0：Secret 安全收尾

| 项 | 状态 |
|---|---|
| 当前 `.env.production` | 使用**新 App** `Ov23lixRA56107zpTmKi` 的 secret（长度 40，sha256 前 8 位 `42dc5673`）——**该 secret 曾在对话中出现，仍处于启用状态** |
| 旧备份 `.bak-r2k9` | 含**旧 App** `Ov23lize2CrauChW5Lrq` 的 secret（sha256 前 8 位 `1b27da1c`），与暴露值不同 |
| 备份处理 | 已生成脱敏副本 `.env.production.bak-r2k9.sanitized`（secret 行替换为 `<redacted>`），**删除**原备份；其余配置项完整保留 |
| **未完成** | **GitHub 侧 Secret Reset 未执行**——只能在账户所有者的 GitHub 控制台完成。完成前，暴露值仍可用于该 App |

不输出任何 secret 明文；本报告与 Git 中不含凭据。

## 3. P1：R2K9 口径纠正（已落盘）

| 项 | 修正 |
|---|---|
| 撤销语义 | 粒度是 **Session**（`mcp_sessions`），不是 Grant；已在 R2K9 报告顶部加更正块 |
| 4096 上限 | 只让长 token 通过**长度校验**，不代表 Access JWT 可被撤销；有效 Access JWT 仍 `unsupported_token_type` |
| 工具口径 | HTTP 200 ≠ 业务成功；R2K9 中 `get_record`/`get_canvas` 的 `isError=true` 是**参数错误用例**，本轮用有效 ID 重测 |
| `inspector-login.sh` | 改 `#!/bin/bash` + `set -o pipefail`，用 `$?` 保留 Inspector 真实退出码并 `exit $STATUS`，不再被 `tee` 掩盖 |

## 4. P2：账户 A 测试数据（真实业务 API 创建，非 SQL）

| 实体 | 标识 | 创建方式 |
|---|---|---|
| Record | `R2K10-ACCOUNT-A-RECORD` | `records.create`（carrier=text） |
| Tag | `R2K10-ACCOUNT-A-TAG` | `records.createTag` |
| 关联 | Record ↔ Tag | `records.update`（tagIds） |
| Bean | `R2K10-ACCOUNT-A-BEAN`、`-2`（带 roastDate） | `coffee.createBean` |
| Brew | `-BREW`、`-2`、`-3` | `coffee.createBrew` |
| Tasting | 由 Brew 镜像生成（roastDate 存在时） | 应用内既有逻辑 |
| Canvas | `R2K10-ACCOUNT-A-CANVAS` | `canvas.create` |

本机 SQLite：records 1 / record_tags 1 / beans 2 / brews 3 / tastings 1 / canvases 1。

**账户 B：BLOCKED** —— 需要第二个 Cloud 身份（另一 GitHub/Google 账号）；本轮未创建，也未伪造第二用户。

## 5. P3：八工具有效参数验收（8/8 PASS）

| 工具 | 参数 | HTTP | isError | items | 含 `R2K10` | 本机库 |
|---|---|---|---|---|---|---|
| `search_records` | `query=R2K10` | 200 | null | 1 | 是 | records 1 |
| `get_record` | 真实 `record_id` | 200 | null | 1 | 是 | 同上 |
| `list_record_tags` | — | 200 | null | 1 | 是 | tags 1 |
| `list_beans` | — | 200 | null | 2 | 是 | beans 2 |
| `list_brews` | — | 200 | null | 3 | 是 | brews 3 |
| `list_tastings` | — | 200 | null | 1 | 是 | tastings 1 |
| `list_canvases` | — | 200 | null | 1 | 是 | canvases 1 |
| `get_canvas` | 真实 `canvas_id` | 200 | null | 1 | 是 | 同上 |

字段覆盖：`get_record` / `get_canvas` 均返回完整对象（非列表包装），不再使用错误参数。

## 6. 负例 C：Revoked Session / Refresh Token（PASS）

| 步骤 | 结果 |
|---|---|
| 撤销前 Session | 2 条：`871de2ff`（未撤销）、`12f12b34`（未撤销） |
| `POST /mcp/oauth/revoke`（refresh token + client_id） | **HTTP 200**，空体 |
| 撤销后 Session | `871de2ff` → `revoked=true`，`revoked_reason=client_revoke`；`12f12b34` **仍为 false** |
| 同一 Access JWT 调用 `/mcp` | **401**（八个工具全部 401） |
| `mcp_grants` | 计数仍为 **1**，Grant 未被整体撤销 |
| 结论 | 撤销粒度确实是 Session；同 Grant 下另一 Session 不受影响 |

凭据处理：refresh token 存于 `/tmp/r2k9-token.json`（0600），未打印、未入 Git；验收后删除。

## 7. 负例 D：Scope 不足（NOT RUN）

需要第二条只含 `records:read` 的授权。本轮未执行（避免再消耗一次人工同意后仍未覆盖 C/D 全部组合）。源码映射已核对：`records:read → search_records/get_record`，`coffee:read → list_beans/list_brews/list_tastings`，`canvas:read → list_canvases/get_canvas`。

## 8. 负例 E：Desktop Offline（PASS，R2K9 证据）

停 App → `connection_count=0` → `DEVICE_OFFLINE`；重启后自动恢复、同一 token 200。本轮未重复，因 token 已按 C 撤销。

## 9. 负例 F / G：BLOCKED

- 二者都依赖**账户 B** 的独立身份与隔离设备；
- 任务书禁止撤销账户 A 唯一 active 设备，也禁止改库伪造归属；
- 因此 F（设备撤销）与 G（多用户隔离）**未执行**，不是通过。

## 10. 负例 H：只读副作用（PARTIAL）

| 项 | 结果 |
|---|---|
| 读取前行数 | records 1 / tags 1 / beans 2 / brews 3 / tastings 1 / canvases 1 |
| 读取后行数 | 完全一致 |
| 读取后内容摘要（sha256 前 12） | records `23144d63948d`、tags `6b5956e50d64`、beans `ea3ea93e7c5c`、brews `71b46fe8e473`、tastings `923ff07564df`、canvases `c738463040db` |
| 缺口 | **未在工具调用前记录摘要**，无法做前后内容级 diff；因此只标 PARTIAL，不声称"证明未修改" |

## 11. Cloud 与 Desktop 数据来源

- Cloud `mcp_tool_call` 日志逐条含 `tool` / `status=ok` / `durationMs`（0.6–1.8s）/ `grantId`；
- 工具返回的条目数与本机 SQLite 表行数逐项相等，且内容含 `R2K10` 专用标识；
- 设备 `6dabaf77` 为当前唯一 active 设备，归属账户 A。

## 12. 数据库副作用

| 项 | 值 |
|---|---|
| 业务表 | 无写入（八次只读调用前后行数一致） |
| `mcp_sessions` | 2 条，1 条被 C 正常撤销（预期行为） |
| `mcp_grants` | 1 条，未变 |
| `mcp_oauth_clients` | 1 条（cimd） |

## 13. ChatGPT

**BLOCKED**：需账户所有者在 ChatGPT 界面添加 `https://api.phase.commitbrew.com/mcp` 并授权。与 Inspector/本机客户端互不折算。

## 14. 测试执行

| 项 | 结果 |
|---|---|
| `cloud tsc --noEmit` | 0 error |
| `tests/mcp-oauth` | 40 文件 / 959 passed（R2K9 修复基线，本轮未改生产代码） |
| 本轮新增测试 | 无（无生产代码改动） |

## 15. 风险状态

| 风险 | 状态 |
|---|---|
| P1-1 | CLOSED（保持） |
| **P1-2** | **OPEN** —— 八工具真实数据 + C 已 PASS；D/F/G/H 未完成；ChatGPT BLOCKED |
| P1-3 | CLOSED |
| P1-4 | OPEN |
| P2-9 | OPEN |
| ChatGPT Client | BLOCKED（独立记录） |

## 16. 遗留与下一步

1. **GitHub Secret Reset**：由账户所有者在控制台执行，然后以文件方式交接新值更新 Staging（不经聊天）。
2. 账户 B：需第二个 Cloud 身份 → 之后可完成 F/G。
3. 负例 D：一次 `scope=records:read` 授权即可。
4. H 补全：在工具调用**前后**各取一次内容摘要。

## 17. 回滚

本轮无生产代码改动；`git revert` 仅回滚文档与脚本。Staging 仅清理了一个含旧 secret 的备份（已保留脱敏副本）。

## 18. 证据分级

| 结论 | 依据 |
|---|---|
| 六类测试数据 | 应用 API 返回的对象 ID + 本机 SQLite 行数/内容 |
| 八工具真实读取 | `status=200` + `isError=null` + `items` 数 == 本机行数 + 含 `R2K10` |
| C 撤销 Session | revoke 200 + `revoked_reason=client_revoke` + 同 Grant 另一 Session 未变 + Access JWT 401 |
| H 只读 | 前后行数一致 + 读取后摘要（缺前摘要，故 PARTIAL） |
| B/F/G/D | **无证据（BLOCKED / NOT RUN）** |
