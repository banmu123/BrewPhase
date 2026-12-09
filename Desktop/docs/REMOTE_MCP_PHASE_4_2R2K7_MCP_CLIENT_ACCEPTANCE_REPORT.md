# Phase 4.2-R2K7 — MCP Client Acceptance（OAuth / Inspector / 八工具）

> 结论：**P1-2 保持 OPEN**。OAuth 架构与 Staging 预检全部核实；CIMD 客户端元数据已按协议真实发布并可被公网抓取；两个不需要 Grant 的负例（无 Bearer / 占位 Bearer）实测 401 且零副作用。**Inspector 的交互式 OAuth 在本机工具链下未能完成**（详见 §4），因此 `initialize` / `tools/list` / 八个工具的真实调用全部 **NOT RUN**；ChatGPT 自定义 MCP 连接需要用户在 ChatGPT 界面操作，**BLOCKED**。
>
> 没有注入 Token、没有伪造 Grant、没有改库、没有关闭任何校验。

---

## 1. Git

| 项 | 值 |
|---|---|
| 基线 | `23169f250bddfac5246eeb4592a5a2b4fe840446`（R2K6，P1-1 CLOSED） |
| 分支 | `ops/remote-mcp-phase-4-2r2k7-mcp-client-acceptance` |
| 提交 | ① `test(remote-mcp): add CIMD client metadata for inspector acceptance`（见 `git log`）② 本报告 |
| 标签 | `r2k7-inspector`（指向含 CIMD 文件的提交，供 jsDelivr 以 `application/json` 提供该文档） |
| 说明 | 创建新标签时使用了 `-f`；该标签此前不存在，**没有覆盖任何既有引用**，也没有改写分支历史 |

## 2. OAuth / MCP 架构（源码 + 实测元数据）

| 项 | 事实 |
|---|---|
| MCP 端点 | `https://api.phase.commitbrew.com/mcp`（`POST`，Streamable HTTP；`GET /device-link` 是设备 WSS，二者不同） |
| 保护资源元数据 | `GET /.well-known/oauth-protected-resource` → `resource=https://api.phase.commitbrew.com/mcp`，`authorization_servers=[https://api.phase.commitbrew.com]`，`scopes_supported=[records:read, tags:read, coffee:read, canvas:read]`，`bearer_methods_supported=[header]` |
| AS 元数据 | `GET /.well-known/oauth-authorization-server` → `authorization_endpoint=/mcp/oauth/authorize`、`token_endpoint=/mcp/oauth/token`、`revocation_endpoint=/mcp/oauth/revoke`；`response_types=[code]`；`grant_types=[authorization_code, refresh_token]`；`token_endpoint_auth_methods=[none]`；`code_challenge_methods=[S256]`；`authorization_response_iss_parameter_supported=true` |
| 客户端注册 | **无 DCR**（AS 元数据无 `registration_endpoint`）；使用 **CIMD**（Client ID Metadata Document）：`client_id` 本身是一个 HTTPS URL，Cloud 抓取并在 `cimd.ts:693+` 校验 `client_id` 逐字符相等、`client_name` 非空、`redirect_uris` 1–5 条、`grant_types ⊆ {authorization_code, refresh_token}` |
| 内容类型约束 | CIMD 响应必须是 `application/json` 或 `application/*+json`（`cimd.ts:546-554`） |
| 未授权探测 | `POST /mcp` 无 Bearer → **401**，响应头 `www-authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp"` |
| 设备身份 | Ed25519 + Device Token，独立于 MCP OAuth（R2K6 已验证） |
| 账户身份 | GitHub/Google OAuth，独立于设备信任与 MCP Grant |
| Grant | 由 MCP OAuth 授权码流程创建；`mcp_grants` 与设备 Token 完全分离 |

**结论：GitHub 账户登录 ≠ MCP OAuth 成功；设备 active ≠ 客户端已授权。两者在本报告中分别取证。**

## 3. Staging 预检（PASS）

| 项 | 实测 |
|---|---|
| `/ready` | `{"status":"ready","instance_id":"gw_364b9727","connection_count":1}` |
| 设备 | `6dabaf77…` `active`；Desktop 侧 `linkState=online`、`socketOpen=true` |
| 现有 Grant | `mcp_grants = 0` |
| 现有 OAuth 客户端 | `mcp_oauth_clients = 0` |
| 时间 | Cloud 与 Desktop 时间一致（日志时间戳可比对） |

## 4. Inspector 真实 OAuth（BLOCKED）

### 已完成

- 使用 **MCP Inspector 2.18.0**（`npx @modelcontextprotocol/inspector@latest`）；`--cli --help` 确认支持 `--client-metadata-url`（CIMD）与 `--callback-url`。
- 按 CIMD 要求发布真实客户端文档：`Desktop/docs/remote-mcp/r2k7/inspector-client.json`，内容含 `client_name`、`redirect_uris=["http://127.0.0.1:6276/oauth/callback"]`、`grant_types=["authorization_code","refresh_token"]`、`token_endpoint_auth_method="none"`、四个 scope。
- 通过 jsDelivr 提供该文档：`https://cdn.jsdelivr.net/gh/banmu123/BrewPhase@r2k7-inspector/Desktop/docs/remote-mcp/r2k7/inspector-client.json` → **HTTP 200，`content-type: application/json; charset=utf-8`**（满足 Cloud 的内容类型约束）。

### 未完成（真实错误）

| 尝试 | 结果 |
|---|---|
| `--cli https://…/mcp --method tools/list --client-metadata-url … --callback-url …` | `{"error":{"code":"auth_required","message":"Interactive OAuth requires a TTY on stdin or stderr (or MCP_AUTO_OPEN_ENABLED=true)…"}}`，exit 3 |
| 同上 + `MCP_AUTO_OPEN_ENABLED=true` | `{"error":{"code":"store_unavailable","message":"Could not read OAuth state: … /Users/banmu/.mcp-inspector/storage/oauth.json is locked by another Inspector process…"}}`，exit 1 |
| 清理锁文件 | `rm: ~/.mcp-inspector/storage/oauth.json.lock: Operation not permitted` —— 该 `.lock` 是**目录**，由执行沙箱的 broker 创建，当前会话无权限删除 |
| 改用独立 `HOME=/tmp/r2k7-home` + `MCP_AUTO_OPEN_ENABLED=true` | 进程启动后 **30 秒无任何输出**，`127.0.0.1:6276` 未监听，Cloud 侧无 `mcp_oauth`/`authorize` 请求，`mcp_grants` 仍为 0 → 强制终止 |

**判定：BLOCKED（工具链 / 沙箱约束），不是 Cloud 或协议故障。** 依据：Cloud 的授权端点未被触达（无请求日志），Inspector 在本地就停在 OAuth 状态存储 / TTY 检测阶段。

## 5. `initialize` / `tools/list` / 八个工具

| 项 | 结果 | 说明 |
|---|---|---|
| MCP `initialize` | **NOT RUN** | 无 Inspector 会话；手工 curl 的 401 是**未授权拒绝**，不是 initialize 成功 |
| `tools/list` | **NOT RUN** | 同上 |
| 八个只读工具 | **NOT RUN** | 无 Grant、无会话，逐个调用不具备前提 |

明确不把「401 响应」「元数据 200」「CIMD 200」当成 initialize 或工具调用成功。

## 6. ChatGPT 真实客户端（BLOCKED）

- ChatGPT 的自定义 MCP 连接需要在 ChatGPT 界面里由用户创建（Connector / Developer mode），并完成其自身的 OAuth 同意；本机没有可自动化该流程的官方接口。
- 已把可自动完成的部分做完：真实 MCP 端点、PRM / AS 元数据、CIMD 客户端文档、桌面在线与设备 active。
- 未代替用户登录 ChatGPT、未读取浏览器 Cookie、未伪造 Grant。
- **ChatGPT 结果不影响 Inspector 结论，反之亦然。**

## 7. 安全负例

| 项 | 操作 | 结果 |
|---|---|---|
| A 无 Grant / 无 Bearer | `POST /mcp` `initialize`，无 `Authorization` | **401**，带 `www-authenticate` + `resource_metadata` |
| B 无效 Token | 同上，`Authorization: Bearer placeholder-invalid-token` | **401** |
| C 已 revoked Grant | — | **NOT RUN**（当前无 Grant 可撤销） |
| D Scope 不足 | — | **NOT RUN**（无 Grant 会话） |
| E Desktop 离线 | — | **NOT RUN**（未主动断开正在验收的设备） |
| F 设备 revoked | — | **NOT RUN**（不应为测试牺牲唯一 active 设备） |
| G 用户隔离 | — | **NOT RUN**（只有一个 Staging 账户） |
| H 只读约束 | — | **NOT RUN**（无工具调用） |

**副作用检查**：负例前后 `mcp_grants=0`、`mcp_oauth_clients=0`、`connection_count=1`、`instance_id=gw_364b9727` 未变；设备仍 `active`。

## 8. 测试与检查

| 项 | 结果 |
|---|---|
| Cloud `tsc --noEmit` | **exit 0** |
| Cloud unit / integration / MCP OAuth tests | **NOT RUN**（本轮无源码修改；验收未进入可验证阶段） |
| Desktop 测试 | **NOT RUN**（同上） |
| 生产代码修改 | **无**（仅新增 CIMD 文档与本报告） |

## 9. P1-2 关闭条件核对

| 条件 | 状态 |
|---|---|
| Inspector OAuth 真实成功 | **FAIL/BLOCKED** |
| ChatGPT OAuth 真实成功 | **BLOCKED**（环境不支持自动化） |
| MCP initialize | **NOT RUN** |
| tools/list 八工具准确 | **NOT RUN** |
| 八工具真实调用 | **NOT RUN** |
| 数据来自正确 Desktop | **NOT RUN** |
| Grant/Scope 约束生效 | **PARTIAL**（仅验证未授权 401；Grant 级约束未验） |
| 失效 Token / 撤销 Grant 拒绝 | **PARTIAL**（占位 Token 401；撤销场景未验） |
| Desktop Offline 失败关闭 | **NOT RUN** |
| 用户隔离 | **NOT RUN** |
| 只读无副作用 | **NOT RUN** |

**P1-2 保持 OPEN。**

## 10. 阻断项与下一步

1. **Inspector 交互式 OAuth 需要可用的 TTY 或可写 OAuth 状态目录**。当前 `~/.mcp-inspector/storage/oauth.json.lock` 是沙箱 broker 创建的目录且不可删除。建议在普通终端（非沙箱会话）里执行同一条命令，或在 `MCP_INSPECTOR_HOME` 指向的全新目录下运行。
2. 授权页需要用户本人点「Approve」；本报告不影响该人工闸门。
3. 完成 Inspector 后按顺序补：`initialize` → `tools/list`（核对八个工具）→ 八个 `tools/call` → C/D/E/F/G/H 六个负例。
4. ChatGPT 需要在 ChatGPT 界面添加 `https://api.phase.commitbrew.com/mcp` 并完成 OAuth；由用户完成后再做端到端工具调用。
5. 回滚：本轮只有 CIMD 文档 + 报告 + 一个标签，`git revert` 并删除标签即可；无生产代码、无 Cloud 配置、无数据变更。

## 11. 风险状态

| 风险 | 状态 |
|---|---|
| P1-1 | CLOSED（保持，R2K6 证据） |
| **P1-2** | **OPEN** |
| P1-4 | OPEN |
| P2-9 | OPEN |
| P1-3 | CLOSED |

## 12. 证据分级

| 结论 | 依据 |
|---|---|
| OAuth 元数据 / 端点 | 真实 HTTP 响应 |
| CIMD 客户端文档可被抓取 | jsDelivr 200 + `application/json` |
| 未授权拒绝 | 真实 401 + `www-authenticate` |
| 预检 | `/ready`、`mcp_grants`、设备状态只读查询 |
| Inspector 阻塞 | Inspector 真实报错 JSON（TTY / lock）+ 端口未监听 + Cloud 无请求 |
| initialize / tools / 八工具 | **无证据（NOT RUN）** |
