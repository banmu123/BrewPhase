# BrewPhase Remote MCP — Claude 自定义连接器端到端验收报告

> 结论：**PARTIAL PASS**。Claude 侧 CIMD 发现、OAuth 授权、Grant 创建、八个只读工具真实调用、真实数据读取、只读无副作用——全部有证据。扣分项：`Commitbrew MCP` 这个显示名由域名推导而来（应为 BrewPhase MCP），以及首次授权错选了 GitHub 账户导致一次 `DEVICE_OFFLINE`（已通过重新授权修正）。
>
> 未修改任何生产配置；未改代码；未提交 Git；未触碰业务数据。

---

## A. 基本信息

| 项 | 值 |
|---|---|
| 测试日期 / 时区 | 2026-12-09 20:02–21:25（GMT+8） |
| Claude 账户 | `Chenzk`，**Free** 计划 |
| Connector 名称 | **Commitbrew MCP**（自定义连接器 · api.phase.commitbrew.com） |
| MCP Endpoint | `https://api.phase.commitbrew.com/mcp` |
| 测试设备 | macOS，Desktop 以 `pnpm dev`（test 源码）+ 主档案 `brewphase-desktop` 运行，设备 `f2780736` |
| 测试用户（脱敏） | Google `b86cd8c1…`（与 Desktop 登录一致） |
| 分支 / HEAD | `test` / `396a8817`（本轮未产生提交） |

## B. OAuth 结果

| 环节 | 结果 | 证据 |
|---|---|---|
| Client Metadata 获取 | **PASS** | Cloud 侧 `mcp_oauth_clients` 新增 `https://claude.ai/oauth/mcp-oauth-client-metadata`，`client_name=Claude`，`registration_source=**cimd**` |
| 客户端发现方式 | **PASS（CIMD）** | Claude 页面显式显示「OAuth 客户端：Claude 的 OAuth 客户端（CIMD）」，未走 DCR |
| Authorization Code | **PASS** | authorize 302 → `/mcp/oauth/login`（316ms），完成后回调 |
| PKCE S256 | **NOT VERIFIED** | 服务端强制 S256（R2K8 起），但本轮无法从 Claude 侧读取实际 `code_challenge_method` 报文 |
| Redirect URI | **PASS（间接）** | 回调成功建立连接；无 `redirect_uri` 错误 |
| Google 登录 | **PASS** | 第二次授权选择 Google，新 Grant 归属 `b86cd8c1…` |
| Grant 创建 | **PASS** | `580b4c3f`（Google），此前 `95c323a7`（GitHub，错选） |
| Scope | **PASS** | `records:read tags:read coffee:read canvas:read`（四条，无多余） |
| Claude 返回状态 | **PASS** | 连接器显示「已连接」 |

### 一次真实的失败与修正

首次授权实际走了 **GitHub**（用户 `93dcf13b`），而在线设备属 Google `b86cd8c1`，于是：

```
search_records → status=error, durationMs=1, errorCode=DEVICE_OFFLINE
Claude 回答：「DEVICE_OFFLINE：没有设备连接到该账户（93dcf13b）…不会编造这些内容」
```

断开重连并明确选择 Google 后，新 Grant `580b4c3f` 生效。**这条失败本身就是 fail-closed 的真实证据**：请求没有转发到任何设备，也没有跨账户泄漏数据。

## C. 工具测试矩阵

| 工具 | 是否真实调用 | 是否成功 | 数据来源 | 证据 |
|---|---|---|---|---|
| `search_records` | 是 | 是 | 主档案 26 条 | 返回「总共 26 条」，前三条 `google/agents-cli`、`google/adk-python`、`NiftyTreeStudios/Bean-Juice` |
| `get_record` | 是 | 是 | 同一记录 | 返回 GitHub 链接、Python、Apache-2.0、`repository_stars=6468` |
| `list_record_tags` | 是 | 是 | 真实标签 | 6 个：人生 / 到访 / 开发 / 文章 / 视频 / 随记 |
| `list_beans` | 是 | 是 | 真实豆单 | 7 包，active 6、finished 1（Rwanda Nyungwe） |
| `list_brews` | 是 | 是 | 真实冲煮 | 5 条：V60 ×4（Ethiopia Guji）、意式浓缩 ×1（Brazil Cerrado） |
| `list_tastings` | 是 | 是 | 真实品鉴 | 6 条：brew 来源 5、manual 1 |
| `list_canvases` | 是 | 是 | 真实画布 | 2 个，节点数 3 / 4 |
| `get_canvas` | 是 | 是 | 画布详情 | 「我想建立怎样的生活？」3 节点 0 笔记 0 连线，含记录「周一的店」 |

Cloud 侧统计（近 20 分钟，`grantId` 前缀）：`search_records 3`（含 2 次失败重试）、其余 7 个各 1 次；错误仅 `DEVICE_OFFLINE` ×2（均在错选 GitHub 的那一次连接下）。

### 一个被我自己推翻的怀疑

Claude 报 `stars 6468`，而本机 `records.repository_stars` 列是 **6380**。我怀疑模型编造，于是用同一份库直接调 MCP `search_records` 验证：工具 payload 的 `metadata.repository_stars` 就是 **6468**。即：顶层列是旧值，`metadata` JSON 是新值，**Claude 报的是工具真实返回**。

## D. 安全验证

| 项 | 结果 |
|---|---|
| Scope 检查 | Grant 仅四条只读 scope，无额外权限 |
| Grant 用户归属 | `580b4c3f` → `b86cd8c1…`，与设备属主一致 |
| 设备状态 | `f2780736` online，`connection_count=1` |
| 只读业务数据 | 六表 SHA-256 前后完全一致 |
| 数据库前后差异 | `diff` 为空（见下表） |
| Desktop 离线行为 | **PASS**（观测到 `DEVICE_OFFLINE`，未转发） |
| 错误日志 | 仅 2 条 `DEVICE_OFFLINE`，无其他异常 |
| 是否发现安全问题 | 未发现；但暴露一个命名问题（见 E） |

### 六表前后哈希

| 表 | 行数 | 测试前 | 测试后 | 结果 |
|---|---:|---|---|---|
| records | 26 | `c5fbe6c23a989abc` | `c5fbe6c23a989abc` | 一致 |
| record_tags | 6 | `c2a37ce143703533` | `c2a37ce143703533` | 一致 |
| beans | 7 | `360d34d33803b4c9` | `360d34d33803b4c9` | 一致 |
| brews | 5 | `3a2246663dbdf467` | `3a2246663dbdf467` | 一致 |
| tastings | 6 | `dc67d1864250eb7f` | `dc67d1864250eb7f` | 一致 |
| canvases | 2 | `2b09b3753882058d` | `2b09b3753882058d` | 一致 |

## E. 已知问题：连接器显示名

Claude 把连接器命名为 **`Commitbrew MCP`**，来自域名 `api.phase.commitbrew.com` 的推导。

- 我们的 `/.well-known/oauth-protected-resource` 只返回 `resource` / `authorization_servers` / `scopes_supported` / `bearer_methods_supported`，**没有 `resource_name` 之类的展示名**；
- Claude 侧无重命名入口（菜单只有「刷新工具列表 / 断开连接 / 移除」）；
- 修正需在受保护资源元数据里补展示名字段——属生产配置变更，本轮**未执行**。

不影响功能，但会影响品牌识别（用户看到的是 commitbrew，不是 BrewPhase）。

## F. 证据

- Claude 连接器页：`https://claude.ai/plugins/id/plugin_01Euw1i1KFwB6paD962UZtXL`（概览显示「已连接」，8 个只读工具）；
- OAuth 登录页与同意页：仅四个只读 scope；
- 工具调用：对话内可见 `Search records`、`Get record` 等执行卡片与结果；
- Cloud 日志：`mcp_tool_call` 逐条（工具名 / status / durationMs / grantId / errorCode）；
- 数据库：前后哈希表（见 D）。

未保存任何 Token / Cookie / Code / Secret 截图或文本。

## G. 最终结论

| 判定项 | 结果 |
|---|---|
| Claude 识别并添加 MCP | **PASS** |
| CIMD 发现与验证 | **PASS**（`claude.ai/oauth/mcp-oauth-client-metadata`） |
| OAuth + 授权 | **PASS**（第二次，Google 账户） |
| Grant 创建与归属 | **PASS** |
| Desktop 在线与转发 | **PASS** |
| 八工具真实调用 | **8/8 PASS** |
| 真实数据读取 | **PASS**（26 条，字段逐项对得上） |
| Scope 限制 | **PASS（未做负例）** |
| 只读无副作用 | **PASS**（六表哈希一致） |
| Connector 命名 | **FAIL**（显示 Commitbrew MCP） |

**整体：PARTIAL PASS。**

## H. 未执行 / 缺口

| 项 | 状态 | 原因 |
|---|---|---|
| Scope 不足负例 | **NOT RUN** | 无低权限测试账户；不得为测试改生产 Grant |
| PKCE 报文核验 | **NOT VERIFIED** | 无法从客户端侧读 `code_challenge_method` |
| Desktop 断开后重连 | **NOT RUN** | 需主动停应用，任务要求先征得同意 |
| 重复 Grant 检查 | **PARTIAL** | 已知存在两条 Grant（GitHub 一条失效、Google 一条在用），未清理 |

## I. 下一阶段建议

1. **修显示名**：在 protected-resource 元数据中补可读名称（或产品名映射），Claude 与其它客户端才能显示 BrewPhase 而不是 commitbrew；
2. 正式申请 Claude Connectors Directory 前，还缺：命名修正、Scope 负例证据、PKCE 报文证据；
3. 旧 Grant `95c323a7`（GitHub）建议由用户在设置里清理，避免以后误连；
4. 可考虑把「工具批准」默认设为只读自动允许，改善首次使用体验（需产品决策，不属本轮）。
