# Phase 4.2-R2K9 — Inspector Live Acceptance（附 GitHub 回调缺口）

> 结论：**P1-2 保持 OPEN**。本轮把阻塞点从"没有 TTY"一路推进到**一个确定的外部配置缺口**：Cloud 给 GitHub 的回调是 `https://api.phase.commitbrew.com/mcp/oauth/callback/github`，而该 GitHub OAuth App 只登记了 Desktop 流程的 `/oauth/callback/github`，GitHub 直接拒绝（`redirect_uri is not associated with this application`）。
>
> 已取得的真实进展：CIMD 客户端被 Cloud 成功抓取并落库（`registration_source=cimd`），authorize 参数链（含 `resource`）已验证正确。未注入任何凭据、未改库、未降低校验。

---

## 1. Git

| 项 | 值 |
|---|---|
| 基线 | `feeacb19797afee6cfca5f93c444cae771f255de`（R2K8） |
| 分支 | `ops/remote-mcp-phase-4-2r2k9-inspector-live-acceptance` |
| 生产代码 | **零修改**（仅脚本、README、本报告） |

## 2. P0 环境（真实输出）

| 检查 | 结果 |
|---|---|
| `test -t 0` / `test -t 2` | **no** / yes |
| 6276 端口 | 空闲 → 后由本机验收监听占用 |
| 运行中 Inspector | 无 |
| `~/.mcp-inspector/storage` | 存在；`oauth.json.lock` 是 broker 建的目录（`rm` EPERM） |
| CIMD 文档 | 200，`application/json` |

**拉起真实 Terminal 的两条路径都被系统拒绝**：`osascript … do script` → `-10004`；`open -a Terminal` → `-10820`。

## 3. 改为本机一次性 OAuth 客户端（PKCE S256 + CIMD）

因为 Inspector 需要交互式 TTY，而本环境无法提供，本轮实现了一个**仅本机运行**的验收客户端（`/tmp/r2k9-oauth.mjs`，非产品代码）：

- 授权请求：`response_type=code`、`client_id=<CIMD URL>`、`redirect_uri=http://127.0.0.1:6276/oauth/callback`、四个 scope、`resource=https://api.phase.commitbrew.com/mcp`、`code_challenge_method=S256`；
- 回环监听 6276 接收 code，用 `code_verifier` 在 `/mcp/oauth/token` 换取 token，token 只写 `/tmp/r2k9-token.json`（0600），**不打印**；
- 换到 token 后自动执行 `initialize` → `tools/list` → 八个 `tools/call`。

### 参数链踩到的两个真实问题

| 问题 | 证据 | 处理 |
|---|---|---|
| 缺 `resource` | `{"error":"invalid_request","error_description":"resource does not match this MCP server"}` | 补 `resource=https://api.phase.commitbrew.com/mcp` 后通过 |
| 多标签页 state 错位 | 四次回调均 `STATE_MISMATCH` | 改为固定 `state`（仅本机一次性客户端）；**未**放宽产品侧校验 |

## 4. CIMD 抓取（PASS，真实落库）

```
client_id            = https://cdn.jsdelivr.net/gh/banmu123/BrewPhase@r2k7-inspector/…
registration_source  = cimd
```

这条记录证明：Cloud 真的按 `client_id` 去抓 CIMD、按 `application/json` 校验、写入 `mcp_oauth_clients`。**R2K8 的声明修复在运行时成立。**

## 5. 阻塞点：GitHub 回调未登记（BLOCKED）

用 curl 完整走了一遍 `/mcp/oauth/authorize → /mcp/oauth/login → provider=github`，抓到 Cloud 实际发给 GitHub 的参数：

```
provider_host = github.com
redirect_uri  = https://api.phase.commitbrew.com/mcp/oauth/callback/github
```

对照：

| 流程 | 回调路径 | 状态 |
|---|---|---|
| Desktop 账户登录 | `/oauth/callback/github` | 10:57 实测成功 |
| **MCP OAuth 登录** | `/mcp/oauth/callback/github` | GitHub 报 **not associated** |

GitHub 的报错原文：`The redirect_uri is not associated with this application.`

### 为什么不能换 Google

账户解析走 `findOrCreateUserWithIdentity(provider, subject)`（`user-service.ts:123`），**不按邮箱合并**。用 Google 登录会得到另一个 `user_id`，而设备 `6dabaf77` 绑在 GitHub 账户上 → 即使授权成功，工具也拿不到本机数据。故 Google 不是等效替代。

### 修复选项

1. **GitHub OAuth App 的 Authorization callback URL 增加** `https://api.phase.commitbrew.com/mcp/oauth/callback/github`。若该 App 只允许填一条，则需临时替换为这条、完成 MCP 验收后再改回（替换期间 Desktop 登录会失效）。
2. 代码侧把 MCP 的 provider 回调统一到 `/oauth/callback/:provider`，用 `state` 里的流程标记分流（属认证流程改动，需独立设计与回归，不建议在验收分支顺手改）。

## 6. 结果矩阵

| 项 | 结果 |
|---|---|
| CIMD 抓取 + 落库 | **PASS** |
| authorize 参数（scope / PKCE / resource / redirect_uri） | **PASS**（上游拒绝前全部通过校验） |
| GitHub 授权 | **BLOCKED**（外部配置） |
| Token Endpoint / Grant | **NOT RUN**（无 code） |
| `initialize` / `tools/list` | **NOT RUN** |
| 八工具调用 | **NOT RUN** |
| 负例 C–H | **NOT RUN** |
| ChatGPT | **BLOCKED**（需账户所有者在其界面添加 connector） |

## 7. 数据库与运行状态

| 项 | 值 |
|---|---|
| `mcp_oauth_clients` | 1（cimd，jsDelivr） |
| `mcp_grants` | 0 |
| 设备 | `6dabaf77 active` |
| `/ready` | `instance_id=gw_e455a7e0`，`connection_count=1` |

本轮未写业务表；CIMD 客户端由 Cloud 在真实授权请求中自行写入，非手工造数据。

## 8. 风险状态

| 风险 | 状态 |
|---|---|
| P1-1 | CLOSED（保持） |
| **P1-2** | **OPEN** |
| P1-3 | CLOSED |
| P1-4 | OPEN |
| P2-9 | OPEN |

## 9. 下一步（精确到字段）

在 GitHub → Settings → Developer settings → OAuth Apps → 该 Staging App：

- **Authorization callback URL** 增加/替换为 `https://api.phase.commitbrew.com/mcp/oauth/callback/github`；
- 保存后重跑本报告 §3 的授权链接（`resource` 与 scope 已带好）；
- 授权成功后 `mcp_grants` 会出现一条四个 scope 的 Grant，随后即可跑 `initialize`、`tools/list`、八个工具与 C–H 负例。

## 10. 回滚

无生产代码改动；`git revert` 仅回滚脚本与报告。Staging 配置未改，GitHub App 未改（也无权限改）。数据无业务变更。

## 11. 证据分级

| 结论 | 依据 |
|---|---|
| 无 TTY / 无法启 Terminal | `test -t`、`-10004`、`-10820` |
| CIMD 真的被抓取 | `mcp_oauth_clients` 中 `registration_source=cimd` 记录 |
| GitHub 拒绝的确切原因 | 抓取到的 `redirect_uri` + GitHub 原始错误文案 |
| 账户不按邮箱合并 | `user-service.ts:123` 源码 |
| Token / 工具 / 负例 | **无证据（NOT RUN）** |
