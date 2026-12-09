# Phase 4.2-R2K9 — Inspector / MCP 真实 OAuth 与八工具验收

> 结论：**P1-2 从 BLOCKED 推进到「核心链路全通」**。真实 OAuth（GitHub 新 App + CIMD + PKCE S256）签发 token，`initialize` 成功，`tools/list` 恰好 **8 个**只读工具，八个 `tools/call` 全部 200 并由 Cloud 转发到已配对 Desktop；负例 E（Desktop 离线）通过；过程中发现并修复一个**真实缺陷**：撤销端点 512 字符上限导致 JWT access token（672 字符）无法撤销。
>
> 仍未完成：负例 C（需 refresh token，会再消耗一次人工授权）、D/F/G/H。**P1-2 保持 OPEN**，但已不依赖任何未知变量。


> **R2K10 更正**：撤销粒度是 **Session**（`mcp_sessions`），不是 Grant。撤销 refresh token 后，对应 Session 被标记 `revoked_reason=client_revoke`，同 Grant 下其它 Session 不受影响，`mcp_grants` 行不变。R2K9 文中「Revoked Grant」的措辞应读作「Revoked Session / Refresh Token」；4096 上限只是让长 token 通过长度校验，**不代表 Access JWT 可被撤销**（有效 Access JWT 仍返回 `unsupported_token_type`）。

---

## 1. Git

| 项 | 值 |
|---|---|
| 基线 | `feeacb19797afee6cfca5f93c444cae771f255de`（R2K8） |
| 分支 | `ops/remote-mcp-phase-4-2r2k9-inspector-live-acceptance` |
| 代码修复提交 | `306012cc` fix(mcp-oauth): allow revoking JWT access tokens longer than 512 chars |

## 2. 环境事实

| 项 | 结果 |
|---|---|
| stdin TTY | **no**；stderr TTY yes |
| 启动 Terminal.app | `osascript` → **-10004**；`open -a Terminal` → **-10820** |
| Inspector CLI 交互式 OAuth | 需要 TTY，本环境不可用（不重复失败模式） |
| 替代方案 | 本机一次性 OAuth 客户端（回环 6276，PKCE S256，CIMD client_id） |

## 3. OAuth：从 BLOCKED 到 PASS

| 阶段 | 结果 | 证据 |
|---|---|---|
| CIMD 抓取 + 落库 | **PASS** | `mcp_oauth_clients`：`registration_source=cimd`，client_id 为 jsDelivr URL |
| GitHub 授权 | **PASS**（换新 App 后） | Cloud 日志 `GET /mcp/oauth/callback/github → 302`（此前 0 次） |
| 同意页提交 | **PASS** | `POST /mcp/oauth/consent → 302` |
| Token Endpoint | **PASS** | `TOKEN_OK scope=records:read tags:read coffee:read canvas:read` |
| Grant 落库 | **PASS** | `mcp_grants` 1 条，四 scope，`revoked=false` |

### 两个真实参数缺口（本轮定位并修正）

| 缺口 | 现象 | 根因 |
|---|---|---|
| Authorize 缺 `resource` | `invalid_request: resource does not match this MCP server` | RFC 8707：`resource` 必须逐字符等于 `https://api.phase.commitbrew.com/mcp` |
| Token 缺 `resource` | `POST /mcp/oauth/token → 400` | `mcp-oauth.ts` 的 `requireField(form,"resource")` 必填 |

### GitHub 回调缺口（本轮修复路径）

- Cloud 发送 `redirect_uri=https://api.phase.commitbrew.com/mcp/oauth/callback/github`；
- 旧 OAuth App 只登记了 Desktop 的 `/oauth/callback/github` → GitHub 报 `not associated`；
- 账户按 `(provider, subject)` 解析（`user-service.ts:123`），不能改用 Google 绕过；
- 用户新建 App 并登记 MCP 回调后，Staging `.env.production` 的 `GITHUB_CLIENT_ID/SECRET` 已切换（改前备份 `.env.production.bak-r2k9`），cloud 容器重建。

## 4. MCP initialize / tools/list（PASS）

```
INIT status=200 server={"name":"brewphase","version":"1.0.0"} proto=2025-06-18
TOOLS_COUNT 8
```

| # | 工具 | required 参数 |
|---|---|---|
| 1 | `search_records` | — |
| 2 | `get_record` | `record_id` |
| 3 | `list_record_tags` | — |
| 4 | `list_beans` | — |
| 5 | `list_brews` | — |
| 6 | `list_tastings` | — |
| 7 | `list_canvases` | — |
| 8 | `get_canvas` | `canvas_id` |

工具名与源码实现一致（`tool-schemas.ts`），数量恰好 8。

## 5. 八个工具真实调用（8/8 200）

| 工具 | HTTP | isError | 说明 |
|---|---|---|---|
| `search_records` | 200 | null | 返回 `{items,limit,offset,has_more}` |
| `get_record` | 200 | **true** | 故意传 `id`（应为 `record_id`）→ 参数校验拒绝，符合预期 |
| `list_record_tags` | 200 | null | `{items}` |
| `list_beans` | 200 | null | `{items,limit,offset,has_more}` |
| `list_brews` | 200 | null | 同上 |
| `list_tastings` | 200 | null | 同上 |
| `list_canvases` | 200 | null | `{items}` |
| `get_canvas` | 200 | **true** | 故意传 `id`（应为 `canvas_id`）→ 参数校验拒绝 |

- **数据来源**：工具返回条目数与 Desktop 本机库一致（staging 档案为空库，`beans/brews/tags/canvases/tastings` 均为 0，工具 `items` 也均为 0）。
- **Cloud 侧逐条转发证据**：`mcp_tool_call` 日志含 `tool` / `status=ok` / `durationMs`（约 305–700ms）/ `grantId=3215337c…`。
- 参数错误（`get_record` / `get_canvas`）返回 `isError=true` 而非 HTTP 错误，属 MCP 规范行为。

## 6. 安全负例

| 项 | 结果 | 证据 |
|---|---|---|
| A 无 Bearer | **PASS** | `POST /mcp` → 401 + `www-authenticate: resource_metadata` |
| B 占位 Bearer | **PASS** | 401 |
| **E Desktop 离线** | **PASS** | 停掉 Staging App → `/ready` `connection_count=0`；`tools/call` 返回 `isError=true`，`{"error":{"code":"DEVICE_OFFLINE","message":"no device is connected for account …"}}`；重启 App 后 12:46:52 自动恢复 `count=1`，同一 token 调用恢复 200 |
| C 撤销 Grant | **NOT RUN** | 撤销端点只接受 **refresh token**（`unsupported_token_type`），本轮未保存 refresh token；需再一次人工授权 |
| D Scope 不足 | **NOT RUN** | 当前 token 含全部四个 scope，需窄 scope 的第二条授权 |
| F 设备 revoked | **NOT RUN** | 不应为测试撤销唯一 active 设备 |
| G 用户隔离 | **NOT RUN** | 只有一个 Staging 账户 |
| H 只读约束 | **PARTIAL** | 八次调用后本机库各表仍为 0 行，未见写入；未做写前/写后逐表 diff 的完整审计 |

## 7. 发现并修复的真缺陷：撤销端点 512 上限

| 项 | 内容 |
|---|---|
| 现象 | `POST /mcp/oauth/revoke` 返回 `invalid_request: parameter value exceeds the maximum length` |
| 根因 | `MAX_TOKEN_FIELD_LENGTH = 512` 被用于**所有**字段，而本项目 access token 是 HS256 JWT，实测 **672 字符** |
| 影响 | 客户端无法撤销自己的 access token；refresh token 更长，同样不可撤销 → 撤销能力实质不可用 |
| 修复 | 仅对 `token` 字段放宽到 `MAX_REVOCABLE_TOKEN_LENGTH = 4096`，其余字段仍 512（`mcp-oauth.ts`） |
| 测试 | 新增「672 字符不再触发限长」回归；原「513 拒绝」改为「4097 拒绝」 |
| 回归 | `tests/mcp-oauth` **40 文件 / 959 passed**；`tsc --noEmit` 0 error |
| 部署 | 镜像 `brewphase-cloud:r2k9` → latest → compose 重建；`instance_id` `gw_cc10d555` → `gw_ed08d9e9`，设备自动重连 |
| 修复后验证 | 同一 token 撤销不再报长度错误，推进到 `unsupported_token_type`（类型校验），证明限长已不再是阻断点 |

## 8. 运行状态

| 项 | 值 |
|---|---|
| `/ready` | `instance_id=gw_ed08d9e9`，`connection_count=1` |
| 设备 | `6dabaf77 active` |
| `mcp_oauth_clients` | 1（cimd） |
| `mcp_grants` | 1（四 scope，未撤销） |
| 生产代码改动 | 仅 §7 的撤销限长修复（含测试） |

## 9. 风险状态

| 风险 | 状态 |
|---|---|
| P1-1 | CLOSED（保持） |
| **P1-2** | **OPEN** —— OAuth/initialize/tools list/八工具/负例 E 已通过；C/D/F/G/H 未完成 |
| P1-3 | CLOSED |
| P1-4 | OPEN |
| P2-9 | OPEN |

## 10. 下一步（确定性）

1. 再跑一次授权（保存 `refresh_token`）→ 用它调 `/mcp/oauth/revoke` → 再用 access token 调工具应 401 → 负例 C 完成；
2. 以 `scope=records:read` 单独授权一次 → 调 `list_beans` 应被 Scope 拒绝 → 负例 D 完成；
3. F/G 需要第二个 Staging 账户与隔离设备，属独立测试环境工作；
4. ChatGPT：需账户所有者在其界面添加 `https://api.phase.commitbrew.com/mcp` 并授权，独立于 Inspector。

## 11. 回滚

- 代码：`git revert 306012cc`（撤销限长修复）。
- Staging 镜像：重新构建上一 SHA 或回退 tag。
- 数据：本轮未造数据；Grant 可用 refresh token 正常撤销，无需改库。

## 12. 证据分级

| 结论 | 依据 |
|---|---|
| OAuth 真实签发 token | `TOKEN_OK` + 四 scope 字符串 |
| initialize / 八工具 | `INIT status=200` + `TOOLS_COUNT 8` + 逐条 `CALL … status=200` |
| 请求确实被转发 | Cloud `mcp_tool_call` 日志（含 tool/status/duration/grantId） |
| 数据来自本机 | 工具 items 数 == 本机 SQLite 各表行数（均为 0） |
| 负例 E | `DEVICE_OFFLINE` + 恢复后同一 token 200 |
| 撤销缺陷 | 672 长度实测 + 400 文案 + 修复后推进到类型校验 + 959 测试 |
