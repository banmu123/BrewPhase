# Phase 4.2-R2K12 — Grok Web 预注册与真实接入

> 结论：**预注册方案生效**。写入 `pre_registered` 客户端后，Grok 的 authorize 请求不再报「无法验证该客户端」，直接进入 BrewPhase 登录页（`/mcp/oauth/login`）。**OAuth 未完成、Connector 未连接、八工具未调用**——因为 GitHub Secret 轮换仍未确认，按任务书 §4 停在授权入口。
>
> 未修改任何生产代码；CIMD 校验未被放宽；未扩大 Scope；未跳过用户同意。

---

## 1. Git

| 项 | 值 |
|---|---|
| 基线 | `3db52189cf752e5c5b46919533233a0d60c5dcef`（R2K11） |
| 分支 | `ops/remote-mcp-phase-4-2r2k12-grok-staging-preregistration` |
| 生产代码 | **零修改**（仅本报告） |

## 2. Grok 元数据核查（真实内容，非 403 页面）

Cloudflare 拦截的是**服务端**抓取（Staging 侧 `curl` → 403 `Just a moment...`），但浏览器持有正常会话，读到的真实文档为：

```json
{
  "client_id": "https://grok.com/oauth/mcp-client.json",
  "client_name": "Grok",
  "client_uri": "https://grok.com",
  "logo_uri": "https://grok.com/icon-512x512.png",
  "redirect_uris": [
    "https://grok.com/connectors-oauth-exchange-code/",
    "https://console.x.ai/connectors-oauth-exchange-code/",
    "http://localhost:8787/callback",
    "http://127.0.0.1:8787/callback"
  ],
  "grant_types": ["authorization_code", "refresh_token"],
  "response_types": ["code"],
  "token_endpoint_auth_method": "none"
}
```

与本次实际 authorize 参数比对：

| 字段 | 元数据 | 实际请求 | 一致 |
|---|---|---|---|
| client_id | grok.com/oauth/mcp-client.json | 同 | ✅ |
| redirect_uri | 四条 | `https://grok.com/connectors-oauth-exchange-code/` | ✅（在其列） |
| grant_types | authorization_code, refresh_token | 同 | ✅ |
| token_endpoint_auth_method | none | 公共客户端 | ✅ |
| PKCE | —（文档未声明） | S256 | 一致 |

**未登记其他三条回调**（含 console.x.ai 与两条 localhost），只登记本轮真实使用的那一条。

## 3. 预注册记录（已回读验证）

| 字段 | 值 |
|---|---|
| client_id | `https://grok.com/oauth/mcp-client.json` |
| client_name | `Grok` |
| client_uri | `https://grok.com` |
| logo_uri | `null`（元数据有图标，但为展示用途，按任务书预期留空） |
| redirect_uris | `{https://grok.com/connectors-oauth-exchange-code/}` |
| grant_types | `{authorization_code,refresh_token}` |
| token_endpoint_auth_method | `none` |
| registration_source | `pre_registered` |
| metadata_fetched_at / cache_expires_at | `null` / `null` |
| metadata_version | `1`（默认） |

写入前确认为 0 行；写入使用 `on conflict do nothing`，不覆盖既有记录。回读结果与预期逐字段一致。

## 4. 安全边界实测（6/6）

| # | 场景 | 期望 | 实测 |
|---|---|---|---|
| 1 | 正确参数 | 302 → 登录页 | **302** `/mcp/oauth/login?rid=…` |
| 2 | 非法 redirect_uri | 拒绝 | **400** `redirect_uri does not match a registered value` |
| 3 | 近似 client_id（尾部多一字符） | 不借用 Grok 记录 | **400**（走 CIMD 抓取路径失败） |
| 4 | PKCE method = plain | 拒绝 | **400** |
| 5 | resource 不匹配 | 拒绝 | **400** `resource does not match this MCP server` |
| 6 | scope 为空 | 拒绝 | **400** `scope must be a non-empty subset of: records:read tags:read coffee:read canvas:read` |

**CIMD 未被放宽**：未注册的 URL 客户端仍走抓取路径；预注册只对精确 `client_id` 生效，且不改 Scope、不改 Grant、不跳过同意页。

## 5. Grok 实际接入结果

| 步骤 | 结果 |
|---|---|
| 打开 `grok.com/?_s=connectors` | 成功，已登录（Chen Zhenkang） |
| 搜索 `MCP` → Add a custom connector | 入口存在，标 **Premium** |
| 填 `BrewPhase Staging` + `https://api.phase.commitbrew.com/mcp` | 表单接受 |
| 提交 | 弹出认证窗口 |
| 认证页 | **`/mcp/oauth/login`「将 Grok 连接到 BrewPhase / 登录你的 BrewPhase 账号」** |
| 与上一轮的差异 | 上一轮是「无法验证该客户端（grok.com）」；本轮已进入登录页 |

弹窗目前**停在登录页**（`pathname=/mcp/oauth/login`），未点任何登录按钮。

## 6. Secret 闸门（BLOCKED）

GitHub 控制台 Secret 轮换尚未完成，用户也未确认 Staging 已更新新凭据。因此：

- 未点击「使用 GitHub 继续」/「使用 Google 继续」；
- 未完成任何授权码交换；
- 未使用旧 Secret 换取 token；
- 未用 Google 登录绕过。

## 7. 状态判定

| 项 | 状态 |
|---|---|
| Grok 预注册 | **PASS** |
| CIMD 安全完整性 | **PASS**（6/6 边界实测，未放宽） |
| Secret 轮换 | **BLOCKED** |
| Grok OAuth | **BLOCKED**（停在登录页，未授权） |
| Connector 连接 | **BLOCKED**（未 Connected） |
| Tools Discovery | **NOT RUN** |
| 八个工具调用 | **NOT RUN**（8/8） |
| 三个使用场景（记录/咖啡/画布） | **NOT RUN** |
| 生产代码修改 | **无** |
| Staging 变更 | 仅新增 1 行 `mcp_oauth_clients`（可回滚） |

## 8. Premium 门控

入口与表单均标 `Premium`，当前账号侧栏显示 `Upgrade to Premium`。但本次提交**未被订阅拦住**——已成功发起 authorize。是否能在授权完成后真正启用工具，需 OAuth 完成后才能验证。

## 9. 回滚

```sql
delete from mcp_oauth_clients
where client_id = 'https://grok.com/oauth/mcp-client.json'
  and registration_source = 'pre_registered';
```

未触碰 `users` / `mcp_grants` / `mcp_sessions` / `mcp_devices`；未新增其他客户端。

## 10. 未完成与下一步

1. **Secret Reset**（需账户所有者）：完成后在 Grok 弹窗点 GitHub 登录 → 同意四个只读 scope → 回 Grok 确认 Connected；
2. 随后跑八工具与三个使用场景；
3. 若 Premium 在调用阶段拦截，标记客户端账号权限 BLOCKED，不改 BrewPhase 代码。

## 11. 证据分级

| 结论 | 依据 |
|---|---|
| Grok 元数据真实内容 | 浏览器读取 `grok.com/oauth/mcp-client.json` |
| 预注册生效 | authorize 从 400 变为 302 → 登录页 |
| 安全边界 | 6 条真实 HTTP 响应（400/302 + 错误文案） |
| OAuth/工具/场景 | **无证据（BLOCKED / NOT RUN）** |
