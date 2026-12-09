# Phase 4.2-R2K8 — CIMD Discovery 对齐与 MCP Client 验收

> 结论：**P0 已修复并部署到 Staging**（AS 元数据现在如实声明 `client_id_metadata_document_supported: true`，OAuth 全套 958 项测试通过）；**P1–P3 完成**；**P4 Inspector 仍 BLOCKED**（本执行环境没有可用 TTY，pty 方案下回调端口未监听、Cloud 未收到 authorize 请求）；**P5/P6/P7 未执行**。P1-2 保持 OPEN。
>
> 没有注入 Token、没有伪造 Grant、没有改库、没有降低任何校验。

---

## 1. Git

| 项 | 值 |
|---|---|
| 基线 | `0c50d57fd980e3fdd0f947e541ca16388ef62dac`（R2K7） |
| 分支 | `ops/remote-mcp-phase-4-2r2k8-cimd-discovery-alignment` |
| 提交 | `f8cea9c2` fix(mcp-oauth): advertise CIMD support in authorization server metadata |
| 生产代码改动 | `cloud/src/mcp-oauth/discovery.ts`（+21/−5）、`cloud/tests/mcp-oauth/discovery.test.ts`（+11/−3） |

## 2. P0：CIMD 实现与 Discovery 一致性

### 实际调用链（源码核实）

1. `authorize` 路由先取 `client_id`，调用 `resolveClientForAuthorize(clientId, deps)`（`routes/mcp-oauth.ts:414`）。
2. 解析器逻辑（`cimd-registry.ts:468+`）严格按顺序：
   - 长度上限 → 不查库、不联网；
   - **先按原始字符串查库**（命中 pre_registered / dcr 直接用；命中 cimd 走缓存四态）；
   - 未命中才校验 URL 形态（必须 https、无 userinfo）与身份冲突（`clientIdConflictsWithTrusted`）；
   - 最后才 `registerFreshClient()`：抓取文档 → 校验 `client_id` 逐字符相等 / `client_name` / `redirect_uris`(1–5) / `grant_types⊆{authorization_code,refresh_token}` / `token_endpoint_auth_method=none` / 内容类型 `application/json` → 落 `mcp_oauth_clients`（`registration_source='cimd'`）。
3. 失败一律返回 `RegistryFailure`，路由渲染 HTML 错误页（400/429/503），**不创建授权请求** → fail-closed 成立。
4. `authorize` 随后用 `validateAuthorizeParams(...)` 以**已解析客户端的库内记录**校验 `redirect_uri`、`scope`、PKCE 等，再 `createAuthorizeRequest`。
5. 无 Feature Flag 影响该路径；受 MCP OAuth 总开关约束（禁用时 `/mcp` 与 OAuth 路由一起 404），Staging 当前为启用状态（实测元数据与 401 均存在）。

**结论：服务端早已完整实现 CIMD，`discovery.ts` 的「未实现」注释与缺失字段属于**文档/元数据落后于实现**，不是功能性缺口。因此没有走「先补实现」的分支。**

### 修改内容

- 删除过时注释，改为如实说明「已实现 CIMD、不实现 DCR」。
- `AuthorizationServerMetadata` 增加 `client_id_metadata_document_supported: boolean`。
- `buildAuthorizationServerMetadata()` 返回 `true`。
- 测试：原来断言「不声明 CIMD」的用例拆成「声明 CIMD=true」+「仍不声明 introspection/userinfo/jwks/device_authorization」；字段集合从 10 个更新为 11 个。

## 3. P1：CIMD 客户端文档核对（PASS）

| 项 | 实测 |
|---|---|
| 文档 URL | `https://cdn.jsdelivr.net/gh/banmu123/BrewPhase@r2k7-inspector/Desktop/docs/remote-mcp/r2k7/inspector-client.json` |
| HTTP | 200，`content-type: application/json; charset=utf-8` |
| client_id | 与获取 URL 逐字符一致 |
| redirect_uri | `http://127.0.0.1:6276/oauth/callback`（回环，符合 `validateRedirectUri`） |
| grant_types | `authorization_code`、`refresh_token` |
| response_types | `code` |
| token_endpoint_auth_method | `none` |
| scope | 四个，与 `MCP_SCOPES` 一致 |
| 敏感字段 | 无 `client_secret`、无私钥 |

标签 `r2k7-inspector` 未修改。

## 4. P2：Cloud 自动化测试（真实执行）

| 命令 | 结果 |
|---|---|
| `npx tsc --noEmit`（cloud） | **exit 0** |
| `npx vitest run tests/mcp-oauth/discovery.test.ts` | **27 passed** |
| `npx vitest run tests/mcp-oauth` | **40 文件 / 958 passed，exit 0** |

覆盖：CIMD 文档校验、Registry 四态与失败分类、Discovery 元数据、authorize 集成、PKCE S256、无效 client_id、redirect_uri 不匹配、Grant/Scope、以及 DCR 不存在（404）的回归。

测试前置：本地 `brewphase-cloud-test-pg`（postgres:16-alpine，54329）已启动；global-setup 会先跑迁移，连不上库会直接失败——不存在「无库假通过」。

## 5. P3：Staging 部署身份（PASS）

| 项 | 值 |
|---|---|
| 部署前线上镜像 | `brewphase-cloud:latest`，构建于 2026-12-07T04:43Z，对应仓库提交 `1118f05` |
| 部署前 AS 元数据 | 无 `client_id_metadata_document_supported` |
| 部署方式 | 独立克隆 `/opt/r2k8-src`（`f8cea9c`）→ `docker build -t brewphase-cloud:r2k8 .`（exit 0）→ 重新打 `latest` 标签 → `docker compose --env-file .env.production up -d --pull never cloud` |
| 服务器仓库 | `/opt/brewphase-repo` **未改动**（`git checkout` 因本地 `Caddyfile` 修改被拒绝，未强推、未 stash 他人修改） |
| 部署后 | 容器 `Up (healthy)`；`/ready` → `instance_id=gw_e455a7e0`、`connection_count=1` |
| 元数据 | `client_id_metadata_document_supported: true` ✅ |
| PRM / `/mcp` | 仍为 Streamable HTTP；未授权 `POST /mcp` 仍 **401** + `www-authenticate: resource_metadata=…` |
| 设备 | `6dabaf77…` 仍 `active`；Desktop 自动重连，`linkState=online`、心跳恢复（`reconnectAttempt=2→` 心跳继续） |

## 6. P4：Inspector 真实 OAuth（BLOCKED）

| 尝试 | 结果 |
|---|---|
| 固定版本 2.18.0，真实 CLI + CIMD + 回调 | `auth_required`：交互式 OAuth 需要 TTY（exit 3） |
| `MCP_AUTO_OPEN_ENABLED=true` | `store_unavailable`：`~/.mcp-inspector/storage/oauth.json` 被锁（exit 1） |
| 独立 `HOME` | 进程 30s 无输出，6276 未监听，Cloud 无 authorize 请求 |
| `script -q /dev/null` 分配 pty | 仅输出 spinner（`⠙⠹⠸…`）；**6276 仍未监听，Cloud 日志无 `cimd`/`authorize` 请求**，20s 后终止 |

**判定：BLOCKED（执行环境无可用交互式 TTY）。** 关键证据是 Cloud 侧完全没有 authorize 请求——问题在本地 Inspector 启动阶段，不是 Cloud 或 CIMD 实现。

## 7. P5 / P6 / P7

| 项 | 结果 |
|---|---|
| `initialize` | **NOT RUN**（无 OAuth 会话） |
| `tools/list` | **NOT RUN** |
| 八个工具真实调用 | **NOT RUN** |
| 负例 C 撤销 Grant / D Scope 不足 / E Desktop 离线 / F 设备 revoked / G 用户隔离 / H 只读约束 | **NOT RUN**（无 Grant 会话；且不应为测试撤销唯一 active 设备） |
| ChatGPT 客户端 | **BLOCKED**（需账户所有者在 ChatGPT 界面添加 `https://api.phase.commitbrew.com/mcp` 并完成授权） |
| 负例 A/B（无 Bearer / 占位 Token） | **PASS**（R2K7 实测 401，本轮部署后仍未授权则同样 401） |

未把 `tools/list` 之外任何静态检查当作 OAuth 成功。

## 8. 数据库副作用

| 项 | 部署前 | 部署后 |
|---|---|---|
| `mcp_devices` 最新 | `6dabaf77 active` | 同 |
| `mcp_grants` | 0 | 0 |
| `mcp_oauth_clients` | 0 | 0 |
| `connection_count` | 1 | 1（重启后自动恢复） |

本轮未写库、未造数据、未撤销设备。

## 9. 风险状态

| 风险 | 状态 |
|---|---|
| P1-1 | **CLOSED**（保持；部署后设备自动重连再次印证） |
| **P1-2** | **OPEN**（Inspector/ChatGPT OAuth 与八工具未完成；仅完成 CIMD 互操作修复） |
| P1-3 | CLOSED（保持） |
| P1-4 | OPEN |
| P2-9 | OPEN |

## 10. 回滚

- 代码：`git revert f8cea9c2`。
- Staging：重新构建 `1118f05` 或回退到部署前镜像；`docker tag <old> brewphase-cloud:latest` + 同样 compose 命令。注意部署前镜像在被重新打标签后可能只剩 dangling id，需要按需重建。
- 数据：无变更，不需要回滚。

## 11. 未完成与下一步

1. **Inspector**：需在普通 macOS 终端（真实 TTY、可写 `~/.mcp-inspector`）执行 R2K8 任务书 §六 的命令；授权页由账户所有者 Approve。
2. 授权成功后：`mcp_oauth_clients` 应出现 `cdn.jsdelivr.net` 开头的一条 CIMD 记录，`mcp_grants` 出现对应 Grant；随后 `initialize` → `tools/list`（核对八工具）→ 八次 `tools/call`。
3. 负例 C–H 需要专用测试用户与隔离设备，避免牺牲唯一 active 设备。
4. ChatGPT 需账户所有者在其界面添加 connector 并授权；与 Inspector 互不替代。

## 12. 证据分级

| 结论 | 依据 |
|---|---|
| CIMD 已实现且 fail-closed | 源码调用链 + 40 文件 958 项测试 |
| 元数据声明正确 | 单测 + 部署后真实 `/.well-known/oauth-authorization-server` 返回 `true` |
| Staging 已更新 | 镜像构建 exit 0、容器 healthy、`instance_id` 变化、设备自动重连 |
| Inspector 阻塞 | Inspector 本地报错 + 6276 未监听 + Cloud 无 authorize 请求 |
| initialize / 八工具 / C–H | **无证据（NOT RUN）** |
