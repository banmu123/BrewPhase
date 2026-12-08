# Phase 4.2-R2K-UX — Account-first 账户驱动连接架构与 MCP Inspector 集成审计

> 性质：**只读审计 + 架构设计**。未修改产品源码、未改 Cloud 配置、未做 Migration、未改 Provider Secret、未动 OAuth 回调、未改 Feature Flag、未改 Caddy、未改设备 Token 生命周期、未关 TLS、未删 Kill Switch、未放宽 Scope、未向数据库插入设备、未伪造 Session。
>
> 一句话结论：**「开启远程访问」不是一个体验问题，而是一个把「账户身份」「设备信任」「运行时开关」三种状态压在一个布尔值上的结构问题**。目标形态（登录 → 信任设备 → 授权 AI → 自动连接）在现有代码上可行，但必须先把 `enabled` 从「用户手动总闸」降级为「系统维护的连接意愿 + 显式暂停」，否则自动化会撞上现在的语义。

---

## 1. Git

| 项 | 值 |
|---|---|
| 仓库 | `banmu123/BrewPhase` |
| 固定基线 | `6ad40e86a870113e8e10a896d419d0b399b40f94`（已核对存在，且 = R2J 远程 HEAD） |
| 本阶段分支 | `ops/remote-mcp-phase-4-2r2k-account-first-ux-audit`（`git switch -C … 6ad40e86` 创建并核对） |
| 工作区 | 干净；仅 `Desktop/docs/` 新增本报告 |
| 其他 worktree | 已清理构建用临时 worktree（`~/r2k-build-wt`），当前仅主工作树 |
| 合并 main / force push | 无 |

过程记录：第一次 `git switch 6ad40e86` 因目标是裸 SHA 而失败，随后 `git switch -c` 把分支建在了 `81ef7aac`（修复分支 HEAD）上；已用 `git switch -C … 6ad40e86` 重置并二次核对，当前 HEAD 与基线一致。

## 2. 当前实际架构（源码确认）

| 层 | 组件 | 职责 |
|---|---|---|
| 身份 | `account/`（`credentials.json` + safeStorage） | 用户是谁；产出 **user access token** |
| 设备 | `remote/device.json` + `remote/state.json` | 这台机器是谁；产出 **device token**（`bp_dev_…`）与 Ed25519 私钥 |
| 传输 | `/device-link`（WSS，Desktop **出站**） | Cloud 反向路由到本机的唯一通道 |
| 授权 | Cloud `mcp_grants` + `mcp_refresh_tokens` | 哪个 AI 客户端能读什么 scope |
| 执行 | Desktop `remote-policy.ts` + `request-handler.ts` | 每次工具调用前按 grant 再校验 |

关键事实：**用户 token 与 device token 是两个凭据域**，Cloud 侧「注册/领取」用 user token，「连接/轮换」用 device token（`registration.ts:19` 注释明确要求）。

## 3. 当前用户流程（真实顺序 + 卡点）

| # | 用户动作 | 系统内部发生什么 | 实测卡点 |
|---|---|---|---|
| 1 | 设置 → 云账户 → 登录 | OAuth（PKCE + loopback 回调），落 `credentials.json` | 正常 |
| 2 | 进入 AI 连接 → 远程访问 | 面板读 `remote/state.json` | 正常 |
| 3 | 点「开启…」 | `enable()`：`enabled=true` 落盘 → `connect()` | **若未配对，直接失败**：`device is not paired`（本轮实测） |
| 4 | 点「配对新设备」 | `register()` → Cloud 建 `pending` → 显示确认码 → `claim()` 轮询 → Cloud 置 `active` | 需人工点确认；本轮过期一次 |
| 5 | 回 MCP 客户端配置 | Cloud `/mcp` + MCP OAuth | 未执行 |
| 6 | 使用工具 | Cloud 查连接注册表 → WSS → Desktop | 无设备在线时 `DEVICE_OFFLINE` |

**顺序矛盾**：UI 把「开启」放在「配对」之前，但后端要求先有设备身份才能连。用户照界面顺序点，必然先吃一次错误——这是纯体验缺陷，也是本轮审计最有价值的发现之一。

## 4. 「开启远程访问」到底改变了什么（12 问逐条）

| # | 问题 | 答案（源码确认） |
|---|---|---|
| 1 | 改变哪些状态 | 只改一个布尔：`localState.enabled`（`remote-service.ts:2394`）；随后推进 `accessEpoch` 让在途 disable 作废，再 `rotateCredentials()/connect()`。**不**改设备身份、**不**改 Grant |
| 2 | 存在哪里 | `$userData/remote/state.json`（`device-identity.ts:390` `DeviceStorePaths`），字段 `version/enabled/cloudOrigin`，带 schema 校验；读失败/损坏一律按 `enabled=false` 处理（fail-closed） |
| 3 | 是否 `accessEnabled()` 唯一条件 | **不是**。`accessEnabled() = localState.enabled && !shuttingDown`（:351）只是第一道；`canConnect()` 依次查 `shuttingDown → accessEnabled → identityGate()`（:821-825）。identityGate 校验设备凭据与当前用户是否匹配 |
| 4 | 登录后为什么不能自动连 | 两个原因叠加：`DEFAULT_REMOTE_STATE.enabled = false`（:619），且唯一置真路径是 `enable()`（IPC 触发）。**登录成功不改 state.json**，所以重启后仍是关的 |
| 5 | 开启是否同时负责注册/身份/连接 | **否**。注册与身份在「配对新设备」（`runRegister`/`claim`）里完成；开启只负责「允许出站 + 发起连接」。但 `enable()` 会先过 `identityGate()`，所以它**隐含依赖**配对已完成 |
| 6 | 配对与开关是否职责重复 | **单向上重复**：配对产出身份，开关消费身份；但 UI 把两者并列成两个平级按钮，且顺序约束没有表达出来。目标形态应合并为「信任一次」，之后不再出现开关 |
| 7 | 关闭是否撤销 Grant | **不会**。`disable()` 只做：落盘 false → 清缓存 → `resetGrantContext` → `cancelRegistration` → 发 `status{serviceable:false}` + `bye` → `close(1000)`（:2425-2460），全程不碰 Cloud `mcp_grants`。`feature-visibility.ts:10` 的注释也是这个结论 |
| 8 | 关闭是否断连 | **是**，且是「礼貌断开」：先告诉 Cloud 原因再 close，避免 Cloud 按临时故障保留派发状态 |
| 9 | 重启是否恢复 | `enabled` 持久化，重启后按磁盘值恢复；若落盘失败则内存回滚为关（不留「界面关、主进程开」的分裂） |
| 10 | 断网恢复是否自动重连 | 是：`scheduleReconnect()` 在 `accessEnabled()` 且非 `needsReauth` 时按 `backoffDelayMs()` 退避（:915 起），`powerMonitor` 的 suspend/resume 另有分支 |
| 11 | Feature Flag 影响什么 | **只影响界面入口可见性**（`feature-visibility.ts` 头注释）：隐藏不等于断开；已开启的用户仍能看到安全面板与关闭入口 |
| 12 | Kill Switch 是否真拦截 | **是**。`accessEnabled()` 同时守 `canConnect`/`scheduleReconnect`/`rotationDue`，手动调用路径返回 `{ok:false, code:'disabled'}`（:823）。`remote-service.ts:100-104` 明确写着「没有第二条通往 socket 的路」 |

### 4.1 权威状态机（现状）

```
idle ──enable()──▶ connecting ──101+hello──▶ connected
  ▲                    │                        │
  │                    ├─ backoff ◀─────────────┘ (断线/心跳超时)
  │                    │     │
  │                    │     └──(accessEnabled=false)──▶ idle
  └──disable()─────────┘
blocked ◀── enterBlocked(reason)：账号不匹配 / suspended / revoked / needsReauth
```

`blocked` 是**终态**：它同时把 `enabled` 置 false 并落盘（:888），必须重新授权才能继续——这是防止「设备被撤销后自动重连绕过」的关键。

## 5. 三种目标架构比较

| 维度 | A 登录即自动建档 | B 首次 AI 授权驱动 | C 账户中心统一初始化 |
|---|---|---|---|
| 用户操作次数 | 2（登录 + 信任设备） | 3（登录 → 配客户端 → 被引导信任设备） | **1 次登录 + 1 次信任，集中在同一页** |
| 安全边界 | 好（信任显式） | 好但易混淆（授权与信任两条边界同时出现） | 好（三个动作同页，但仍是三次独立确认） |
| 首次体验 | 好 | 差（先撞 DEVICE_OFFLINE 才被引导） | **最好（一次看到全貌）** |
| 多设备 | 自然（每台各自信任） | 尚可 | 好（设备列表天然存在） |
| 自动重连 | 依赖 enabled 语义改造 | 同 A | 同 A |
| 账户退出 | 需定义（断连 + 保留设备） | 同 A | 同 A，且在账户区可见 |
| 设备撤销 | 需设备列表 | 同 A | 好（列表里直接撤销） |
| 云端依赖 | 高（登录即连） | 中（可延后连接） | 高 |
| 实现复杂度 | 中 | 高（要处理「授权先于信任」的乱序） | **中高（聚合页 + 状态机改造）** |
| 维护成本 | 低 | 高 | 中 |

**推荐：方案 C**，理由不是"体验最好"，而是**它能把现在被压扁的三种状态重新分开**：

- 账户态（是否登录）→ 决定能否注册设备；
- 设备态（是否被信任）→ 决定能否建立 WSS；
- 授权态（Grant/Scope）→ 决定 AI 能读什么。

A 的隐患是把「登录」等同于「愿意出站」，B 的隐患是让 AI 授权去驱动设备信任（权限边界串味）。C 把三者放在同一屏但保持三条独立确认，正好对上现有代码的三道闸（`accessEnabled` / `identityGate` / `grant.scopes ∩ 本地允许集`）。

## 6. 新的账户与设备状态机

### 6.1 账户

```
SIGNED_OUT ──login──▶ SIGNED_IN ──logout──▶ SIGNED_OUT
                         │
                         └──(token 失效且刷新失败)──▶ REAUTH_REQUIRED
```

### 6.2 设备（唯一权威）

| 状态 | 含义 | 允许出站 | 由谁推进 |
|---|---|---|---|
| `NOT_ENROLLED` | 无设备凭据 | 否 | 登录后自动触发注册 |
| `PENDING_TRUST` | 已注册，等用户确认 | 否 | 用户在「我的设备」点确认 |
| `ACTIVE` | 已信任，可建连 | 是 | Cloud 置 active + 本地落盘 |
| `CONNECTED` | WSS 已建立（含 `link_established`） | 是 | 握手成功 |
| `DISCONNECTED` | 曾连上，当前断开/重连中 | 是（自动重试） | 网络/Cloud 重启 |
| `SUSPENDED` | 用户或 Cloud 暂停 | 否 | 用户「暂停」/ Cloud 管理 |
| `REVOKED` | 已撤销，终态 | 否 | 用户/Cloud 撤销；重生需重新信任 |

映射到现有实现：`NOT_ENROLLED/PENDING_TRUST` 对应现在的「未配对 + 确认码」；`ACTIVE/CONNECTED` 对应 `device.status=active` 与 link `connected`；`SUSPENDED/REVOKED` 已有 Cloud 状态（`routes.ts:206/236`）；`DISCONNECTED` 对应 `backoff`。

## 7. 自动 WSS 设计（不删除安全控制）

把 `enabled` 拆成两个概念，UI 只暴露后者：

| 概念 | 存储 | 语义 |
|---|---|---|
| `autoConnect`（新） | `state.json` | 默认 `true`；登录且设备 `ACTIVE` 即自动连 |
| `pause`（替代旧开关的"关"） | `state.json` | 显式暂停；`accessEnabled() = autoConnect && !pause && !shuttingDown` |

这样：

- 首次使用仍要「信任设备」（`PENDING_TRUST → ACTIVE`），**自动连接 ≠ 自动信任**；
- 老用户升级后 `pause=false`，行为与"以前手动开过"一致，不会突然断连；
- Kill Switch 语义不变：`accessEnabled()` 仍是唯一总闸，`disable()` 的礼貌断开逻辑原样复用。

## 8. Kill Switch 保留方案

| 层 | 是否保留 | 变化 |
|---|---|---|
| `accessEnabled()` 总闸 | **保留** | 内部改为 `autoConnect && !pause`，对外行为不变 |
| 紧急暂停入口 | **保留且前置** | 从"远程访问页"提到「高级安全」，一键 `pause=true` + 断连 + `bye` |
| 设备级 `suspended/revoked` | 保留 | Cloud 侧已有，Desktop 侧 `enterBlocked()` 已 fail-closed |
| 「设备撤销不能被自动重连绕过」 | 保留 | `blocked` 是终态且落盘 `enabled=false`（:888），自动重连不会越过 |

## 9. 两套 OAuth 的分离

| 项 | A. Cloud 账户登录 | B. MCP Client 授权 |
|---|---|---|
| 目的 | 证明"你是谁" | 证明"哪个 AI 能读什么" |
| 端点 | `/oauth/authorize` → `/oauth/callback/{provider}` → `/oauth/token` | `/mcp/oauth/authorize` → `/mcp/oauth/token` → `/mcp/oauth/revoke` |
| 凭据 | user access/refresh（Desktop 本地，safeStorage） | MCP access/refresh（发给 AI 客户端） |
| 受众 | 本产品 Desktop | `BASE_URL + "/mcp"`（Resource/Audience） |
| 客户端注册 | 固定回调（loopback） | **CIMD**（`client_id` 即元数据文档 URL，无 DCR 端点） |
| PKCE | 有 | 有（S256，`code_challenge_methods_supported=["S256"]`） |
| 撤销 | 登出即失效 | RFC 7009，`revocation_endpoint` 已暴露 |
| 关系 | **互不替代** | 登出不撤销 Grant；关远程访问也不撤销 Grant（已确认） |

**实测 Metadata**（本轮 curl，属"已从 Inspector/HTTP 实测"，非设计）：

- PRM：`resource=https://api.phase.commitbrew.com/mcp`、`authorization_servers=[同域]`、`scopes_supported=[records:read, tags:read, coffee:read, canvas:read]`
- AS：`code` + `refresh_token`、`token_endpoint_auth_methods_supported=["none"]`（公开客户端）、`S256`、`authorization_response_iss_parameter_supported=true`、`revocation_endpoint` 存在、**无 `registration_endpoint`**（故走 CIMD）

可保持现状：PKCE、scope 集合、刷新轮换、撤销。需要调整：把「按客户端逐 grant 计算 scope」在 UI 上显式化（现在只有接口，没有交互）。

## 10. MCP Inspector 实测结果

| 检查 | 结果 |
|---|---|
| `http://127.0.0.1:6274/` 是否运行 | **未运行**（`curl` 连接被拒） |
| 是否已安装 | 未全局安装，npx 缓存中未找到 |
| 版本 | **无证据**（未安装即无版本） |
| 服务端 Metadata | 已实测（见 §9）：PRM 200、AS 200 |
| 协议版本兼容性 | **未验证**（需要 initialize） |

| Level | 内容 | 状态 |
|---|---|---|
| L1 Cloud OAuth | PRM/AS/注册/PKCE/授权码/换 token | **部分**：PRM、AS、CIMD 机制已由源码+HTTP 确认；**授权码与换 token 未执行**（需浏览器内用户同意） |
| L2 MCP 协议 | initialize / ping / notifications / tools/list | **未执行**（无 token；`/mcp` 无 token 返回 401 是既定行为） |
| L3 八个工具 | search/get/tags/beans/brews/tastings/canvases/get_canvas | **未执行** |
| L4 端到端 | Inspector → Cloud → Grant → WSS → SQLite | **未执行**：本轮无 `active` 设备、`connection_count=0` |

明确边界（按任务书要求）：`DEVICE_OFFLINE` **不是** OAuth 错误；`tools/list` 成功也**不等于**八个工具执行成功。本轮这两条都没有被触发，因为连 L2 都还没进。

启动命令（下一步由谁执行都可复现）：

```bash
npx -y @modelcontextprotocol/inspector
# 打开 http://127.0.0.1:6274/ ，Transport = Streamable HTTP
# Server URL = https://api.phase.commitbrew.com/mcp
```

## 11. 八个工具的验证状态

| 工具 | Scope | 状态 |
|---|---|---|
| `search_records` | records:read | 未执行 |
| `get_record` | records:read | 未执行 |
| `list_record_tags` | tags:read | 未执行 |
| `list_beans` | coffee:read | 未执行 |
| `list_brews` | coffee:read | 未执行 |
| `list_tastings` | coffee:read | 未执行 |
| `list_canvases` | canvas:read | 未执行 |
| `get_canvas` | canvas:read | 未执行 |

依据仅限：`remote-policy.ts:39` 的 `scopeForTool()` 与 `REMOTE_SCOPES` 常量（源码确认工具→scope 映射存在），**不代表工具可执行**。

## 12. UI/UX 重设计（只出方案，不改代码）

四个一级分区，替代现在的「云账户 / AI 连接 → 远程访问」两处来回跳：

| 分区 | 内容 | 关键文案（不用工程术语） |
|---|---|---|
| 账户 | 头像、登录方式、Cloud 状态、退出 | 「已登录 · GitHub」 |
| 我的设备 | 本机名、在线/离线、最近连接、首次信任、撤销 | 「这台 Mac · 已连接」「上次连接 2 分钟前」 |
| AI 连接 | MCP 地址、已授权客户端、每个客户端的 scope、撤销、添加指引 | 「允许 ChatGPT 读取：记录、标签、咖啡、画布」 |
| 高级安全 | 暂停全部连接、设备信任管理、安全事件、会话 | 「暂停后所有 AI 都无法读取这台 Mac」 |

三条交互规则：

1. **首次进入只有一条主动线**：登录 → 「信任这台 Mac」；信任完成后设备自动连接，页面变成「已连接」。
2. **故障要说人话**：把 `DEVICE_OFFLINE` 显示成「这台 Mac 当前离线，AI 暂时读不到数据」，而不是连接失败。
3. **撤销两层**：客户端级（撤销某个 AI）+ 设备级（撤销这台 Mac），后者的文案必须写明「需要重新信任才能恢复」。

## 13. Free / Pro 权益架构（仅设计）

| 模块 | 职责 | 不得承担 |
|---|---|---|
| User Account | 用户身份 | 不承载订阅状态 |
| Device Identity | 设备身份 | 不随订阅失效而删除 |
| MCP Grant | AI 客户端授权 | 不等于付费凭证 |
| Scope | 能读哪些数据 | **不等于**订阅等级 |
| Subscription | 计费状态 | 不作为权限判据 |
| Entitlement | 产品权益（由订阅推导） | 不直接改 scope |
| Usage Records | 计量 | 不参与授权决策 |

原则落地：订阅到期 → 只关掉 `entitlement.pro` 的**增量能力**（如更高调用额度、多设备），本地数据、既有 Grant、设备身份全部保留；Billing 故障不得导致 401/403。

成本关系（定性）：单次工具调用的边际成本 ≈ LLM token（客户端侧，不落在 BrewPhase）+ Cloud 的鉴权/路由/DB 读写（可忽略量级）。因此额度控制应放在 **Entitlement + Usage Records 的软限流**，而不是靠切断 WSS 或删 Grant。

## 14. 数据库结构建议（不创建 Migration）

```text
billing_customers(id, user_id→users.id, provider, external_id, created_at)
plans(code, name, price_cents, interval, features jsonb)
subscriptions(id, customer_id→billing_customers.id, plan_code→plans.code,
              status, current_period_end, cancel_at)
entitlements(id, user_id→users.id, key, value jsonb, source, expires_at)
usage_records(id, user_id→users.id, device_id→mcp_devices.id, client_id→mcp_oauth_clients.id,
              metric, quantity, occurred_at)
```

关系：`users 1—1 billing_customers 1—N subscriptions N—1 plans`；`users 1—N entitlements`；`usage_records` 同时外键到设备与客户端，便于按 AI 客户端计费。与既有表的关系：`entitlements` **只读** `mcp_grants`，不反向写入；`usage_records` 不参与授权判定。

## 15. 安全与迁移风险

| 风险 | 说明 | 缓解 |
|---|---|---|
| 把"自动连接"误做成"自动信任" | 一旦如此，任何拿到 user token 的进程都能静默建链 | 保留 `PENDING_TRUST` 人工确认；`enterBlocked` 终态不可自动越过 |
| `pause` 与 `enabled` 双写不一致 | 老字段残留会造成"界面开、实际关" | 迁移时统一写 `pause`，读时 `enabled` 仅作兼容映射 |
| Grant 与设备撤销脱钩 | 撤销设备后 Grant 仍在，表现为"授权了但读不到" | 保留现有 `DEVICE_OFFLINE` 语义；UI 明确区分"离线"与"未授权" |
| CIMD 抓取失败 | 客户端元数据拉不到会 `invalid_client` | 已有 singleflight + 缓存（`cimd-registry.ts`），补可观测指标 |
| 订阅层侵入授权 | 用 subscription 直接判 scope | 强制经由 `entitlements` |

## 16. P0 / P1 / P2 / P3 影响

| 级别 | 影响项 |
|---|---|
| P0 | 无新增 P0；但「开关语义改造」若做错会引入新的越权路径，必须视为 P0 级变更 |
| P1-1 WSS | 本阶段不改变连接协议，仅改变"谁触发连接"；验收标准不变 |
| P1-2 MCP OAuth | 不变；Inspector 验收仍是它的关闭前提 |
| P1-4 Feature UI | 本阶段的设计正是 P1-4 的输入 |
| P2-9 备份 | 新增表（未来）需纳入备份范围，本轮不动 |

## 17. 实施路线（P0–P5）

| 阶段 | 模块 / 文件 | 依赖 | 测试范围 | 验收 | 回滚 | 迁移风险 |
|---|---|---|---|---|---|---|
| **P0** 统一状态机 | `remote-service.ts`、`device-identity.ts`、`feature-visibility.ts` | 无 | 现有 74 个 remote 单测 + 新增状态机表驱动测试 | 状态迁移矩阵全覆盖，`blocked` 仍为终态 | 纯内部重构，回退 commit | 无 DB |
| **P1** 登录后设备初始化与信任 | `account-service.ts`（登录成功事件）、`remote-service.ts`、账户中心 UI | P0 | 登录→NOT_ENROLLED→PENDING_TRUST 流程测试 | 首次登录能看到"信任这台 Mac"，确认后 ACTIVE | 关掉入口开关即可 | 无 |
| **P2** 自动连接/后台恢复 | `remote-service.ts`（autoConnect/pause）、`powerMonitor` | P1 | 断网/重启/唤醒/Cloud 重启四类重连 | 无需人工操作自动回到 CONNECTED | `pause=true` 可即时止血 | 旧 `enabled` 字段兼容读 |
| **P3** MCP Inspector 全量验收 | Cloud `mcp-oauth`、`mcp-http`（只读验证） | P2 | L1–L4 四层 | 八个工具真实返回数据 | 不涉及代码 | 无 |
| **P4** UI 账户中心 | 设置页四个分区、设备列表、客户端授权列表 | P1–P3 | 交互走查 + 可访问性 | 普通用户无需理解"远程访问开关" | 保留旧页面开关 | 无 |
| **P5** 订阅预留 | 新增 5 张表 + `entitlements` 判定层 | P4 | 权益判定单测 | 订阅到期不锁本地数据、不删 Grant | 表可空跑 | 纯新增表 |

## 18. 第一阶段（P0）代码实施范围

只做一件事：**把三种状态从 `enabled` 里拆出来，且不改任何对外行为**。

- 改：`RemoteLocalState` 增加 `autoConnect`/`pause`，保留 `enabled` 作兼容读；
- 改：`accessEnabled()` 改为派生（`autoConnect && !pause`），`disable()` 语义映射为 `pause=true`；
- 不改：WSS 协议、握手、Grant、Cloud 任何代码、UI 任何文案；
- 测试：现有 remote 单测全绿 + 新增"旧 state.json 升级后行为不变"用例。

## 19. P0 的 Codex 实施提示词

```text
目标：在不改变任何对外行为的前提下，把 Desktop 的远程访问开关从单一布尔
`enabled` 拆成 `autoConnect` + `pause` 两个字段，为后续"登录后自动连接"铺路。

仓库：banmu123/BrewPhase，基线 6ad40e86a870113e8e10a896d419d0b399b40f94。
禁止：改 Cloud、改 WSS 协议、改 UI 文案、改 feature-visibility 常量、合并 main。

改动文件（仅两个）：
1. Desktop/src/main/remote/device-identity.ts
   - RemoteLocalState 增加 autoConnect: boolean（默认 true）、pause: boolean（默认 false）
   - schema 增加两字段，且允许旧文件只有 enabled
   - 读盘时做映射：存在 enabled 且无 pause 时，pause = !enabled
2. Desktop/src/main/remote/remote-service.ts
   - accessEnabled() 改为：localState.autoConnect && !localState.pause && !shuttingDown
   - disable() 写 pause=true；enable() 写 pause=false 且 autoConnect=true
   - 其余分支（canConnect/scheduleReconnect/rotationDue/enterBlocked）保持调用 accessEnabled()

验收标准：
- 旧 state.json（只有 enabled:true）加载后 accessEnabled() 仍为 true；
- 旧 state.json（enabled:false）加载后 accessEnabled() 为 false；
- disable() 后重启仍是关闭；
- enterBlocked 仍把开关置为关闭且落盘；
- 现有 remote 相关单测全部通过（当前基线 74 个）；
- 新增至少 4 条迁移用例（有/无 pause、有/无 enabled、损坏文件 fail-closed）。

回滚：单次 revert 即可，无 DB 迁移、无配置变更。
```

## 20. 结论

- 用户现在必须点「开启远程访问」，根因是 `enabled` 同时承担了「用户意愿」「连接许可」「紧急止血」三种语义（§4）。
- 目标流程可行：`accessEnabled()` 已经是唯一总闸，把它改成派生值即可让"登录 + 信任"自动驱动连接，且不新增任何越权路径。
- 但**自动连接 ≠ 自动信任**：`PENDING_TRUST` 的人工确认必须保留，`blocked` 必须保持终态。
- 本轮未完成 Inspector 实测（未安装/未运行），因此 L1–L4 中 L2–L4 **没有证据**；`DEVICE_OFFLINE` 与 `tools/list` 两条边界都没有被触发，也不能被当成通过。

**证据分级汇总**

| 结论 | 依据 |
|---|---|
| 开关只改一个布尔、Grant 不受影响 | **源码确认**（`remote-service.ts`、`feature-visibility.ts`） |
| 开启依赖已配对 | **本轮实测**（UI 返回 `device is not paired`） |
| PRM / AS Metadata / CIMD / PKCE / 撤销端点 | **HTTP 实测** |
| 八个工具可执行 | **无证据** |
| Inspector L2–L4 | **无证据**（未安装） |
| 状态机拆分方案 | **建议设计** |
| 订阅表结构 | **建议设计** |
