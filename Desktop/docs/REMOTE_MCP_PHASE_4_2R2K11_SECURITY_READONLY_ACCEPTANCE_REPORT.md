# Phase 4.2-R2K11 — 安全与只读验收

> 结论：**负例 D（Scope 不足）与负例 H（只读副作用）均 PASS**，且 H 为内容级（六表 SHA-256 前后完全一致），不再是行数比较。**P0 Secret 轮换仍 BLOCKED**（GitHub 控制台操作只能由账户所有者完成）。八工具的实时证据取自**轮换前**的 Client Secret 所授权会话，按任务书该口径需注明。**P1-2 保持 OPEN**（B/F/G/ChatGPT 仍有独立验收要求）。

---

## 1. Git

| 项 | 值 |
|---|---|
| 基线 | `9b177116d8781d904e1fa148f26b60e610665c4f`（R2K10） |
| 远程基线 | `refs/heads/ops/remote-mcp-phase-4-2r2k10-mcp-complete-acceptance` = 同上 |
| 分支 | `ops/remote-mcp-phase-4-2r2k11-security-readonly-acceptance` |
| 工作区 | 起始 clean |
| 生产代码 | **零修改** |

## 2. P0：GitHub OAuth Secret 轮换 — BLOCKED

| 项 | 状态 |
|---|---|
| 当前 Staging `.env.production` | 仍为 R2K9 期间切换到的新 App 凭据；该 secret 曾在对话中出现 |
| GitHub 控制台轮换 | **未完成**（需账户所有者操作） |
| 旧备份 `.bak-r2k9` | R2K10 已替换为脱敏副本并删除原文件 |
| 本轮处置 | 未再索要 secret、未输出任何凭据、未改 `.env.production` |
| 影响 | 本报告中 D/H 的实时会话均**基于轮换前凭据**；轮换完成后需按同一流程复跑一次，才能把"使用轮换后凭据完成 OAuth"计入 PASS |

**判定：BLOCKED。** 不声称旧 secret 已失效——没有任何证据支持这一点。

建议交接方式（轮换后）：账户所有者把新值写入本机文件（如 `~/r2k11-gh-secret.txt`，权限 600），执行侧只读该文件写入 Staging、重启容器、实测 OAuth 回调，随后删除文件并核对 Git/日志/备份无明文。

## 3. P1：负例 D — Scope 不足（PASS）

授权实际内容：请求 `scope=records:read`，Token 响应的 `scope` 字段同样是 **`records:read`**（不是只看请求参数）。

| 工具 | HTTP | isError | 返回条目 | 含 R2K10 | 结论 |
|---|---|---|---|---|---|
| `search_records`（有效参数） | 200 | null | 1 | 是 | **允许** |
| `get_record`（真实 record_id） | 200 | null | 1 | 是 | **允许** |
| `list_record_tags` | 403 | — | 0 | 否 | 拒绝（缺 `tags:read`） |
| `list_beans` | 403 | — | 0 | 否 | 拒绝（缺 `coffee:read`） |
| `list_brews` | 403 | — | 0 | 否 | 同上 |
| `list_tastings` | 403 | — | 0 | 否 | 同上 |
| `list_canvases` | 403 | — | 0 | 否 | 拒绝（缺 `canvas:read`） |
| `get_canvas`（真实 canvas_id） | 403 | — | 0 | 否 | 同上 |

- 拒绝发生在 HTTP 层（403，空体），不是 `isError`、不是参数错误、不是设备离线；
- 两个允许的工具返回的是账户 A 的真实数据（含 `R2K10` 标识），未出现跨 Scope 数据泄漏；
- `tools/list` 仍返回八个工具，但其中六个调用被拒 —— 证明"列出 ≠ 允许调用"。

## 4. P2：负例 H — 只读副作用（PASS，内容级）

快照方法：同一数据库文件 `brewphase.db`，`select * from <table> order by rowid`，整表输出做 SHA-256；前后使用完全相同的表、列与排序。

| 表 | 前行数 | 后行数 | 前 SHA-256（前 16） | 后 SHA-256（前 16） | 结果 |
|---|---:|---:|---|---|---|
| records | 1 | 1 | `23144d63948d7555` | `23144d63948d7555` | **PASS** |
| record_tags | 1 | 1 | `6b5956e50d64c07a` | `6b5956e50d64c07a` | **PASS** |
| beans | 2 | 2 | `ea3ea93e7c5c2e08` | `ea3ea93e7c5c2e08` | **PASS** |
| brews | 3 | 3 | `71b46fe8e4736f00` | `71b46fe8e4736f00` | **PASS** |
| tastings | 1 | 1 | `923ff07564df636c` | `923ff07564df636c` | **PASS** |
| canvases | 1 | 1 | `c738463040db1a03` | `c738463040db1a03` | **PASS** |

- 前后 `diff` 为空（逐字节一致）；
- 八次调用全部 `200 / isError=null`，且返回内容含 `R2K10` 标识；
- 未修改、未恢复任何业务数据以凑一致。

### 预期系统副作用（与业务表分开统计）

| 对象 | 变化 | 说明 |
|---|---|---|
| `mcp_sessions` | 4 条，其中 1 条 revoked | R2K10 的 C 撤销 + 本轮两次新授权（全 scope / 窄 scope） |
| `mcp_grants` | 1 条 | 未因新会话而增加或整体撤销 |
| Cloud 审计 | 每次工具调用一条 `mcp_tool_call` | 属审计日志，非业务写入 |
| Desktop 连接 | `connection_count=1`，心跳持续 | 运行状态，非业务数据 |

## 5. 测试

| 项 | 命令 | 结果 |
|---|---|---|
| Cloud TypeScript | `npx tsc --noEmit` | **exit 0** |
| MCP OAuth 测试 | `npx vitest run tests/mcp-oauth` | **40 文件 / 959 passed，exit 0** |
| 工具权限测试 | 含在上面的 OAuth 套件内（scope 与 grant 相关用例） | 同上 |
| 本轮新增测试 | **无**（未改生产代码） | — |

未执行：Desktop 全量 E2E（与本轮改动无关，且 R2K5 仍有 12 条既有失败）。

## 6. 异常与安全影响

| 项 | 说明 |
|---|---|
| Secret 暴露未收口 | 最高优先级，BLOCKED；在轮换前，任何"OAuth 链路安全"结论都不完整 |
| 403 空体 | Scope 拒绝返回 HTTP 403 且 body 为空，未泄露 scope 名称或数据；记录为观察结果，不视为缺陷 |
| Token 有效期 | R2K9 签发的 access token 约 45 分钟后过期（八工具 401）；本轮改为每次验收前重新授权，未复用过期 token |

## 7. 风险状态

| 风险 | 状态 |
|---|---|
| P1-1 | CLOSED（保持） |
| **P1-2** | **OPEN** —— 八工具、C、D、E、H 已 PASS；B/F/G/ChatGPT 未完成；Secret 轮换未完成 |
| P1-3 | CLOSED |
| P1-4 | OPEN |
| P2-9 | OPEN |
| ChatGPT Client | BLOCKED（独立记录） |

## 8. 清理

| 项 | 结果 |
|---|---|
| 临时凭据 `/tmp/r2k11-token-full.json`、`/tmp/r2k11-token-narrow.json` | 已在使用后删除（0600，未打印） |
| 快照 `/tmp/r2k11-snap/before.txt`、`after.txt` | 仅含行数与哈希，未入 Git；随任务结束删除 |
| 临时 OAuth 脚本 | 仅存于 `/tmp`，未入 Git |

## 9. Staging 变化与回滚

本轮未改 Staging 配置、未重启服务、未部署新镜像。`instance_id`、设备连接均未变。回滚无需操作。

## 10. 证据分级

| 结论 | 依据 |
|---|---|
| Scope 实际授予 | Token 响应 `scope=records:read` |
| Scope 拒绝 | 六次 403（HTTP 层），两次 200 且含真实数据 |
| 只读 | 六表前后 SHA-256 完全一致 + diff 为空 |
| Secret | **无证据支持已轮换**（BLOCKED） |
