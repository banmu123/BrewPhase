# Phase 4.2-R2K12 — Grok Web 预注册与真实接入

> 结论：**Grok 已真实连接 BrewPhase Staging，并跑完八个只读工具**。预注册消除 CIMD 抓取阻塞；Secret 已在浏览器内完成轮换并写入 Staging；OAuth 走完同意页（仅四个只读 scope）；Grok 侧显示「1 已连接」，对话中调用八个工具全部 `ok`，业务数据（六表 SHA-256）在调用前后完全一致。
>
> 未修改任何生产代码；CIMD 校验未放宽；未扩大 Scope；未跳过用户同意；未在任何输出中暴露凭据。

---

## 1. Git

| 项 | 值 |
|---|---|
| 基线 | `3db52189cf752e5c5b46919533233a0d60c5dcef`（R2K11） |
| 分支 | `ops/remote-mcp-phase-4-2r2k12-grok-staging-preregistration` |
| 生产代码 | **零修改**（仅本报告） |

## 2. Secret 轮换（本轮完成）

| 步骤 | 结果 |
|---|---|
| 平台 | GitHub 网页（账户所有者已登录）→ `Settings → Developer settings → OAuth Apps` |
| 命中 App | `BrewPhase-MCP`（`Ov23lixRA56107zpTmKi`），与 Staging 配置一致 |
| 生成新 secret | 点击 `Generate a new client secret`，页面返回新值 |
| 落地方式 | 只写入本机 `0600` 临时文件，再由 `ssh … python3 -c` 从 stdin 读取写入 `.env.production`；**命令行与日志中无明文** |
| 部署 | `docker compose --env-file .env.production up -d --pull never --force-recreate cloud` → `Up (healthy)`，`instance_id` `gw_2614b481` |
| 真实性验证 | 随后完成**完整授权码交换**（token endpoint 用新 secret 校验通过）——这是新 secret 生效的直接证据，不是"文件改了就算" |
| 临时文件 | 写入后立即删除 |

## 3. Grok 元数据核查

浏览器读取 `https://grok.com/oauth/mcp-client.json`（服务端直连仍为 Cloudflare 403）：

```json
{"client_id":"https://grok.com/oauth/mcp-client.json","client_name":"Grok","client_uri":"https://grok.com",
 "logo_uri":"https://grok.com/icon-512x512.png",
 "redirect_uris":["https://grok.com/connectors-oauth-exchange-code/","https://console.x.ai/connectors-oauth-exchange-code/","http://localhost:8787/callback","http://127.0.0.1:8787/callback"],
 "grant_types":["authorization_code","refresh_token"],"response_types":["code"],"token_endpoint_auth_method":"none"}
```

与实际 authorize 参数一致；**只登记本轮使用的那一条回调**。

## 4. 预注册记录

| 字段 | 值 |
|---|---|
| client_id | `https://grok.com/oauth/mcp-client.json` |
| client_name / uri | `Grok` / `https://grok.com` |
| redirect_uris | `{https://grok.com/connectors-oauth-exchange-code/}` |
| grant_types | `{authorization_code,refresh_token}` |
| token_endpoint_auth_method | `none` |
| registration_source | `pre_registered` |
| metadata_fetched_at / cache_expires_at | `null` / `null` |
| metadata_version | `1` |

写入前 0 行；`on conflict do nothing`；回读逐字段一致。

## 5. 安全边界实测（6/6）

| 场景 | 结果 |
|---|---|
| 正确参数 | **302** → `/mcp/oauth/login` |
| 非法 redirect_uri | **400** `redirect_uri does not match a registered value` |
| 近似 client_id（尾部多一字符） | **400**（走 CIMD 路径，不借用预注册） |
| PKCE=plain | **400** |
| resource 不匹配 | **400** `resource does not match this MCP server` |
| scope 为空 | **400**（列出四个允许 scope） |

## 6. OAuth 真实流程

| 阶段 | 结果 |
|---|---|
| Grok 提交连接器 | 弹出认证窗口 |
| 授权页 | `/mcp/oauth/login`「将 Grok 连接到 BrewPhase」——**不再出现「无法验证该客户端」** |
| 选择登录方式 | 使用 GitHub 继续（账户所有者已登录该浏览器） |
| 同意页 | `/mcp/oauth/consent`，列出 **恰好四个** scope：`records:read`、`tags:read`、`coffee:read`、`canvas:read`，并明确「READ-ONLY ACCESS」 |
| 授权 | 点击「允许访问」→ 弹窗关闭 |
| Grok 侧状态 | Connect Apps 显示 **1 已连接**；对话输入框出现 `BrewPhase Staging` 连接器芯片 |

## 7. 八工具真实调用（Cloud 侧权威日志）

```
search_records 1 | get_record 1 | list_record_tags 1
list_beans 2 | list_brews 2 | list_tastings 2 | list_canvases 2 | get_canvas 2
```

（含重试；全部 `status=ok`，`durationMs` 320–733ms，同一 `grantId` 前缀 `a1d77af5`。）

| 工具 | 是否调用 | 结果 | 证据 |
|---|---|---|---|
| search_records | 是 | ok | Cloud 日志 + Grok 复述 `query="R2K10"` |
| get_record | 是 | ok | 同上，参数名 `record_id` |
| list_record_tags | 是 | ok | 返回 1 条，标签 `R2K10` |
| list_beans | 是 | ok | 2 条 |
| list_brews | 是 | ok | 3 条 |
| list_tastings | 是 | ok | 1 条，`source="brew"`、`day_after_roast=5` |
| list_canvases | 是 | ok | 1 条，`node_count=0`、`note_count=0` |
| get_canvas | 是 | ok | 参数名 `canvas_id`，返回四组空数组 |

Grok 的回答中出现了只有真实返回才可能有的细节：`source: "brew"`、`day_after_roast: 5`、`node_count/note_count = 0`、画布名 `R2K10-ACCOUNT-A-CANVAS`——这些字段不在任何提示词里。

## 8. 三个使用场景

| 场景 | 结果 | 说明 |
|---|---|---|
| A 我的记录 | **PARTIAL** | Grok 读到了 record 与 tag，并追问「`["R2K10"]` 与命名有什么呼应」，未给出结构化摘要 |
| B 我的咖啡 | **PARTIAL** | 正确指出 3 brew / 1 tasting 的关系（brew_id、bean_id、`source=brew`），但表述为反问式 |
| C 我的知识画布 | **PARTIAL** | 正确读出画布名与 `node_count=0`，并解释空结构契约 |

三场景数据全部真实，**表达风格偏苏格拉底式追问**，未按任务要求的"汇总式"输出——记为体验层面的偏差，不是数据问题。

## 9. 只读副作用

| 表 | 行数 | SHA-256（前 16） | 与 R2K11 基线 |
|---|---|---|---|
| records | 1 | `23144d63948d7555` | 一致 |
| record_tags | 1 | `6b5956e50d64c07a` | 一致 |
| beans | 2 | `ea3ea93e7c5c2e08` | 一致 |
| brews | 3 | `71b46fe8e4736f00` | 一致 |
| tastings | 1 | `923ff07564df636c` | 一致 |
| canvases | 1 | `c738463040db1a03` | 一致 |

系统侧：`mcp_grants=2`、`mcp_sessions=5`（1 撤销）、`mcp_oauth_clients` 2 条（cimd + pre_registered）。

## 10. Premium 门控

入口与表单标 `Premium`，账号侧栏仍显示 `Upgrade to Premium`，但本次创建与授权**未被订阅拦截**，连接器可用。

## 11. 状态判定

| 项 | 状态 |
|---|---|
| Grok 预注册 | **PASS** |
| CIMD 安全完整性 | **PASS** |
| Secret 轮换 | **PASS** |
| Grok OAuth | **PASS** |
| Connector 连接 | **PASS** |
| Tools Discovery | **PASS**（八工具均被实际调用成功） |
| 八工具业务读取 | **8/8 PASS** |
| 三场景体验 | **PARTIAL**（数据正确，表达偏追问） |
| 生产代码修改 | **无** |
| 客户端账号权限（Premium） | 未拦截，可用 |

## 12. 回滚

```sql
delete from mcp_oauth_clients
where client_id='https://grok.com/oauth/mcp-client.json' and registration_source='pre_registered';
```

Secret 回滚不可逆（GitHub 只保留最新 secret）；如需更换，重复生成流程。未触碰 `users` / `mcp_devices`。

## 13. 未完成

1. 三场景的"汇总式"体验仍偏追问，需在产品侧调整连接器说明或提示词模板；
2. ChatGPT Connector 独立验收仍未做（不能用 Grok 结果折算）；
3. 负例 F/G 依赖第二账户，仍未做。

## 14. 证据分级

| 结论 | 依据 |
|---|---|
| 新 secret 生效 | token endpoint 授权码交换成功 |
| 预注册生效 | authorize 从 400 变 302 → 登录页 |
| 八工具真实调用 | Cloud `mcp_tool_call` 逐条 ok + Grok 复述独有字段 |
| 只读 | 六表 SHA-256 与基线一致 |
| 场景体验 | Grok 回复原文（含真实字段） |
