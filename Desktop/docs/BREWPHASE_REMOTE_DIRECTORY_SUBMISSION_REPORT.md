# BrewPhase Remote — MCP 目录收录报告

> 结论：**Official MCP Registry = PASS**（已发布，`status=active`，API 可检索）。**Glama = SUBMITTED（待审核，未确认）**：账号登录后通过 `Add Server → Hosted endpoint` 表单提交，表单关闭且无报错，但目录中尚不可见、无提交 ID 可读，认领邮件发往账号邮箱。
>
> 零费用：全程未购买 Boost / Sponsored / 任何付费项。

---

## 1. Official MCP Registry

| 项 | 值 |
|---|---|
| Registry 名称 | `io.github.banmu123/brewphase-remote` |
| Title | `BrewPhase Remote` |
| Version | `0.2.5`（取自 `Desktop/package.json`，非编造） |
| Namespace | `io.github.banmu123`（GitHub 设备码认证验证通过） |
| Remote URL | `https://api.phase.commitbrew.com/mcp` |
| Transport | `streamable-http` |
| 状态 | **active**，`publishedAt: 2026-12-09T11:27:32Z` |
| 发布者身份 | GitHub `banmu123`（`mcp-publisher login github` 设备码授权） |
| 检索验证 | `curl "https://registry.modelcontextprotocol.io/v0/servers?search=brewphase"` → 1 条，`isLatest: true` |

### 发布用的 `server.json`

```json
{
  "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  "name": "io.github.banmu123/brewphase-remote",
  "title": "BrewPhase Remote",
  "description": "Connect your personal workspace to AI: read records, coffee logs, and knowledge canvases via MCP.",
  "version": "0.2.5",
  "websiteUrl": "https://commitbrew.com",
  "repository": { "url": "https://github.com/banmu123/BrewPhase", "source": "github" },
  "remotes": [{ "type": "streamable-http", "url": "https://api.phase.commitbrew.com/mcp" }]
}
```

`description` 97 字符（官方上限 100）；`mcp-publisher validate` 通过后才发布。

### 真实验证记录

```
Publishing io.github.banmu123/brewphase-remote@0.2.5 ...
✓ Successfully published
✓ Server io.github.banmu123/brewphase-remote version 0.2.5
```

Registry 的 Web UI 没有稳定的单条永久链接（`/servers/<name>` 返回 404），公开可访问的入口是搜索页 `https://registry.modelcontextprotocol.io/?q=brewphase` 与上述 API。报告中不虚构"永久页"。

## 2. Glama MCP Connectors

| 项 | 结果 |
|---|---|
| 目录检索（提交前/后） | `?query=brewphase` 仍为 0 条（审核通过前不公开） |
| 账号 | 由账户所有者登录（邮箱账号）；我未代建 |
| 提交方式 | 目录页 `Add Server` → **Hosted endpoint** 标签 |
| 提交内容 | Name `BrewPhase Remote`；Description 为统一英文短描述；URL `https://api.phase.commitbrew.com/mcp` |
| 提交结果 | 表单已提交并关闭，无错误提示；**未获得提交 ID**，也无页面可查投稿状态 |
| 审核状态 | 未知（等待平台邮件） |
| `auth:` 徽章 | 需认领后在 Test Profile 选择；当前未配置 |
| Claim | 需等审核通过后的邮件认领链接 |

### 一个必须提前说明的限制

BrewPhase Remote 对匿名 `initialize` 返回 **401 + `WWW-Authenticate`**（这是正确的安全行为）。Glama 的健康检查以**无凭证**方式执行 `initialize` / `tools/list`，因此：

- 未经 Test Profile 配置的条目会被标记 **unhealthy**（排名靠后）；
- 配置 Test Profile 需要一次 OAuth 登录，而任务明确禁止用你的个人 26 条真实数据做平台测试；
- 结论：**要让它显示 healthy，需要一个专用 Demo 账户 + 只读数据**，这是 Glama 侧的独立前置条件。

## 3. 对外描述（已使用）

短描述（入驻 Registry 用，97 字符）：

> Connect your personal workspace to AI: read records, coffee logs, and knowledge canvases via MCP.

长描述（留给 Glama / 官网，未发布）：

> BrewPhase Remote connects your personal BrewPhase Desktop workspace with AI assistants through MCP. Instead of repeatedly exporting and uploading files, users can authorize compatible AI clients to retrieve the latest available records when needed.
>
> Features: read personal records and tags; explore coffee beans, brews and tasting notes; access knowledge canvases; connect multiple MCP clients; OAuth-based authorization; read-only scoped permissions; local-first storage.
>
> Architecture: Desktop stores business data locally; Cloud manages identity, authorization and request forwarding; AI clients receive only what authorized tool calls return.

**刻意未使用**的表述：end-to-end encrypted、Cloud never accesses data、data never leaves your computer、zero transmission、all eight tools passed real-client tests。

## 4. 能力声明与证据边界

| 声明 | 依据 |
|---|---|
| Streamable HTTP Remote MCP | 已发布 `remotes.type=streamable-http`，端点实测可用 |
| Google / GitHub OAuth + PKCE S256 + CIMD | R2K8–R2K12 报告与代码 |
| 四只读 Scope | `records:read` / `tags:read` / `coffee:read` / `canvas:read` |
| Cloud→Desktop WSS 转发 | R2K12/R2K13 Cloud 日志 `mcp_tool_call` |
| 8 个只读工具 | `tools/list` 实测 8 个 |
| 真实客户端读取 | Grok 读取主档案 26 条（R2K13） |
| **7/8 工具真机调用** | `get_record` 在 R2K13 未被触发，**未宣称 8/8** |

Registry 条目未包含任何"认证方式/工具数量"字段（当前 Schema 不提供这些键），因此这些能力只写在本报告与官网文案中，没有塞进 `server.json` 造成字段非法。

## 5. 费用

| 项 | 金额 |
|---|---|
| Official MCP Registry | **0**（免费） |
| mcp-publisher CLI | **0**（开源二进制） |
| Glama 基础收录 | **0**（Boost $49/月、Sponsored $200/月 均未购买） |

## 6. 阻塞项

| 项 | 需要的条件 |
|---|---|
| Glama 审核结果 | 等待平台邮件（无法从页面读取） |
| Glama Claim | 同上 + 之后用 GitHub 身份或域名 TXT 验证 |
| Glama healthy 状态 | 专用 Demo 账户（只读、非个人数据）配置 Test Profile |
| 长期可发现性 | Registry 已 active，Glama 会在其同步周期内导入 |

## 7. Git

| 项 | 值 |
|---|---|
| 分支 | `promo/mcp-directory-submission` |
| 新增 | `Desktop/docs/registry/server.json`（发布用元数据，无凭据） |
| 生产代码 | 未改 |
| 未提交 | 登录令牌（`mcp-publisher` 存于用户目录，未入仓库） |

## 8. 后续建议

1. 留意 Glama 发往账号邮箱的认领邮件；收到后认领（`io.github.banmu123` 命名空间可用 GitHub claim）；
2. 准备 Demo 账户与 2–3 条演示数据，配 Test Profile，让健康检查转绿；
3. 官网 `commitbrew.com` 增加 `/mcp` 介绍页与一键添加说明，承接 Registry 流量；
4. 观察 Glama 一周内的自动导入结果，若未导入再走表单。

## 9. 状态判定

| 平台 | 状态 |
|---|---|
| Official MCP Registry | **PASS**（active，可检索） |
| Glama | **SUBMITTED**（已提交，待审核；未确认、未公开） |
