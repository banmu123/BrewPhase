# BrewPhase Remote MCP — 受控写入能力审计

> 结论：**本地 MCP 已具备完整写入能力（34 个工具，其中 17 个 `write: true`），但 Remote 面被三层硬编码常量锁死在 4 个只读 scope / 8 个只读工具**。因此这不是"有没有实现"的问题，而是"要不要放开"的问题。放开写入需要同时改 Cloud、Desktop 共享契约、Desktop 权限策略三处，并补上「稳定幂等键」与「用户确认」两个当前不存在的机制。
>
> 本次为纯审计：未改代码、未改 Schema、未改配置、未提交、未推送。

---

## 1. Git 基线

| 项 | 值 |
|---|---|
| 当前分支 | `promo/mcp-directory-submission` |
| HEAD | `5a53721b`（`docs(promo): submit brewphase remote to glama connectors for review`） |
| 工作区 | 有 **1 个未跟踪文件**：`Desktop/docs/REMOTE_MCP_CLAUDE_CUSTOM_CONNECTOR_ACCEPTANCE_REPORT.md`（上一轮产物，本次未触碰） |
| 远程跟踪 | `origin/promo/mcp-directory-submission`，`0 / 0` |

**基线问题（需你确认）**：本次审计实际落在这条**推广分支**上，而不是 `test`。两者的 MCP 代码相同（`test` 已包含 Remote 实现），但审计报告引用的行号以本分支为准。生产改动前建议切到 `test` 复核一次。

## 2. 当前 Remote MCP 架构（已核实）

```
AI 客户端（Claude / Grok / ChatGPT）
  → Cloud /mcp（OAuth token、scope、grant→user、device 在线）
  → WSS 转发（allowed_tools = 8 个常量）
  → Desktop request-handler（11 步准入链）
  → executeTool（Zod 二次校验 + scope 复检）
  → Application Service（业务规则）
  → Repository（SQLite）
```

### 三层只读闸门（这是"写不进去"的真正原因）

| 层 | 文件:行 | 内容 |
|---|---|---|
| Cloud | `cloud/src/link/schemas.ts:427,889` | `allowed_tools` 写死为 8 个，不接受动态扩张 |
| Desktop 共享契约 | `Desktop/src/shared/contracts/remote.ts:18,32` | `REMOTE_SCOPES` = 4 个只读；`REMOTE_TOOLS` = 8 个只读（**不从 `TOOL_DEFINITIONS` 派生**，注释明确说明防扩张） |
| Desktop 权限策略 | `Desktop/src/main/remote/remote-policy.ts:33,44` | `LOCAL_ALLOWED_REMOTE_SCOPES` = 4 个只读；`effectiveTools = REMOTE_TOOLS ∩ allowed_tools ∩ toolsForScopes(effective)` |

结论：**即使给 Grant 加了 `records:create`，`effectiveScopes()` 也会把它过滤掉**（本地允许集不含写 scope），工具面依旧 8 个。要开写，必须显式改这三处——这正是设计意图。

## 3. 本地 MCP 真实工具清单（从 `tool-schemas.ts` 提取，非猜测）

共 **34** 个，`write: true` 的 **17** 个：

| 工具 | scope | write |
|---|---|---|
| search_records / get_record | records:read | false |
| **create_record** | **records:create** | **true** |
| **update_record** | **records:update** | **true** |
| list_record_tags | tags:read | false |
| **create_tag** | **tags:create** | **true** |
| list_beans / get_bean / list_brews / list_tastings / get_coffee_summary | coffee:read | false |
| list_canvases / get_canvas | canvas:read | false |
| **create_canvas / add_record_to_canvas / create_canvas_note / update_canvas_note / annotate_canvas_node / link_canvas_nodes / unlink_canvas_nodes / arrange_canvas_nodes** | **canvas:write** | **true** |
| list_work_contexts / get_work_context | work_context:read | false |
| **create_work_context / update_work_context / link_work_context_resource** | work_context:create/update/link | **true** |
| get_direction_overview | direction:read | false |
| **propose_current_state / propose_direction / propose_stage_goal** | direction:propose | **true** |
| list_agent_journeys | agent_journey:read | false |
| **start_agent_journey / append_agent_journey_event / update_agent_journey_event / update_agent_journey_status** | agent_journey:write | **true** |

本地 scope 全集见 `Desktop/src/shared/contracts/mcp.ts:13`，**已经包含** `records:create`、`records:update`、`tags:create`、`canvas:write` 等写 scope——即「scope 语义层」早就为写入准备好了，缺的只是 Remote 面的放行。

## 4. 本地写入调用链（以 create_record 为例，已核实）

```
stdio MCP 工具注册（Desktop/src/mcp/tools/records.ts:29）
  → respond(bridge, 'create_record', args)        仅转发，无业务逻辑
  → Main request-router（Desktop/src/main/mcp-bridge/request-router.ts:38）
  → executeTool → handlers.create_record（application/mcp-tools/handlers.ts:76）
  → records.createForMcp（application/records/record-service.ts:291）
       · requireTags() 校验 tag 归属
       · carrier=link 时 parseLink() 校验 http(s)
       · 组装 RecordDraft → Repository 插入
  → 返回 { data, entityType:'record', entityId: record.id }
```

要点：

- **服务层是唯一业务入口**，远程与本地可共享同一 `executeTool` + Application Service；
- `create_record` 返回真实 `record.id`（`McpRecordDto`），不是空壳；
- `update_record` 已带**乐观锁**：参数 `expected_updated_at`（`handlers.ts:91`），可防止覆盖用户刚在 Desktop 改过的内容；
- 长度/类型约束来自 Zod schema（`TOOL_DEFINITIONS[t].input`），服务层再做业务校验（URL 合法性、tag 归属）。

## 5. Remote MCP 请求调用链（已核实）

`request-handler.ts` 的准入链（注释第 10–11 步）：

```
1. 解析 → 2. 设备/链路状态 → 3. grant 查询 → 4. 撤销状态 → 5. 用户绑定
→ 6. scope → 7. 工具白名单 → 8. 参数（Zod）→ 9. 缓存查询（key = grant_ctx + delivery_id）
→ 11. 占位（beginInflight）+ 执行 → 结果缓存/回包
```

几个对写入极其关键的事实：

| 机制 | 现状 | 对写入的影响 |
|---|---|---|
| 去重键 | `grant_ctx + delivery_id` | `delivery_id` 由链路层生成，**不跨客户端重试稳定** |
| 重放缓存 | 命中即回放同一结果（`cached: true`） | 若客户端换一次 delivery_id 重试，**会真的再写一次** |
| 占位 | `beginInflight` 拒绝并发同 delivery_id | 只防"同一投递"，不防"同一业务意图" |
| 超时 | 过 deadline 丢弃结果并 `drop(key)` | 写入可能已提交但结果丢失 → 客户端重试即重复写 |
| 持久幂等 | **Remote 路径显式不使用**（`request-handler.ts:347` 注释） | 本地桥接有，远程没有 |

**这是本次审计最重要的 P0 缺口**：写操作不能只依赖 delivery_id，必须引入客户端提供的稳定 `idempotency_key`，并复用已有的 `mcp_idempotency` 表（`Desktop/src/main/database/repositories/mcp-idempotency.ts`：同 key 同摘要回放、同 key 异摘要 `IDEMPOTENCY_KEY_REUSE`）。

## 6. 可直接复用的 Application Service

| 能力 | 复用方式 | 证据 |
|---|---|---|
| Records 创建/更新 | `records.createForMcp` / `updateForMcp`（已含 URL 校验、tag 归属、乐观锁） | `record-service.ts:291`、`handlers.ts:76,91` |
| Tag 创建 | `records.createTagForMcp` | `handlers.ts:106` |
| Canvas 写入 | `canvas:*` handlers → CanvasService | `handlers.ts` 同文件 |
| 参数校验 | Zod `TOOL_DEFINITIONS[t].input`，Local/Remote 共用 | `tool-schemas.ts` |
| 执行编排 | `executeTool(tool, args, { services, scopes, context })` | `tool-executor.ts` |

结论：**业务规则不需要重写**，Remote 直接走 `executeTool` 就能拿到与本地一致的校验与事务语义。

## 7. 不能直接复用的部分

| 部分 | 原因 | 需要做什么 |
|---|---|---|
| 远程工具面常量 | `REMOTE_TOOLS` / `allowed_tools` 写死 8 个，且注释明确"防扩张" | 新增写工具需同步改 Cloud + Desktop 两处常量，并补一致性测试 |
| 本地 scope 全集 | `MCP_SCOPES` 有 17 个，Remote 只允许 4 个 | 新增 `REMOTE_SCOPES` 子集，保持 `LOCAL_ALLOWED_REMOTE_SCOPES` 为可配置上限 |
| 用户确认 | **Remote 与 Local 都没有** | 全新机制，见 §8 |
| 幂等 | Local 有持久表，Remote 只有 delivery 级缓存 | 把 `idempotency_key` 透传到 `executeTool` 的 replay 钩子 |
| 审计 | 现有 `mcp_tool_call` 只记工具名/状态/耗时 | 写操作需记录 entityType/entityId、确认人、确认时间 |

## 8. Scope 设计

现有：`records:read`、`tags:read`、`coffee:read`、`canvas:read`。

### 三方案比较

| 方案 | 优点 | 缺点 |
|---|---|---|
| A 细粒度（records:create / records:update / tags:create / canvas:write） | 权限最小化；撤销 update 不影响 create | scope 数量膨胀（未来 canvas 还要 create/update 拆分）；用户理解成本高 |
| B 业务域（records:write / tags:write / canvas:write） | 简单、易理解、客户端兼容好 | 一旦授权即可改任意记录，无法"只让 AI 新增但别改我的旧笔记" |
| **C 混合（推荐）** | `records:create` + `records:update` 分开（这两者风险差异最大），其余按域 `tags:write`、`canvas:write` | 需在 consent 页解释清楚 |

### 推荐 Scope 矩阵（第一批）

| Scope | 覆盖工具 | 风险级别 | 默认授予 |
|---|---|---|---|
| `records:create` | create_record | 中（新增脏数据） | 否，需显式勾选 |
| `records:update` | update_record | **高**（覆盖已有内容） | 否 |
| `tags:write` | create_tag | 低 | 否 |
| `canvas:write` | create_canvas、add_record_to_canvas、create_canvas_note、update_canvas_note、annotate_canvas_node | 中 | 否 |

硬性约束（对应任务书要求）：

1. 已有 Grant **不自动扩张**——`effectiveScopes` 取交集，且本地允许集需单独升级；
2. `records:read` 绝不隐含 `records:create`（`scopeForTool` 逐工具映射，已保证）；
3. 撤销写 scope 后，下一次请求在准入链第 6 步即被拒（`SCOPE_DENIED`），不会落到执行层；
4. consent 页需把"读取"与"写入"分区块展示，写权限必须单独勾选（现有 `consent-page.ts` 只有只读文案）。

## 9. 用户确认机制（第一版设计）

目标链路：

```
AI 发起写 → Cloud 校验 scope → WSS 下发 → Desktop 准入链通过
→ 生成「待确认提案」（不落业务表）
→ Desktop 弹确认卡片（记录预览：标题/URL/摘要/备注/标签）
→ 用户点「保存」→ 才调 Application Service → 写 SQLite → 回包
```

设计答案：

| 问题 | 设计 |
|---|---|
| 展示位置 | Desktop 主窗口内的模态确认卡（非系统通知），附带来源客户端名与 scope |
| 系统通知 | 仅当窗口最小化时发一条「有 1 条待确认写入」，点击唤起 |
| 可否关闭确认 | 第一版**不可关闭**；后续版本可按 scope 配置 |
| 低风险自动批准 | 第一版不提供；若提供，仅限 `tags:write` |
| 防误操作 | 确认卡展示 diff（新建 vs 修改），修改类必须显示"将覆盖 N 个字段" |
| 等待期间保持 | 提案带 `expiresAt`（建议 120s），期间 MCP 请求挂起不回包 |
| 用户拒绝 | 返回 `USER_REJECTED`（不可重试），客户端不得自动重试 |
| 长时间不确认 | 到 `expiresAt` 返回 `CONFIRM_TIMEOUT`，提案作废 |
| Desktop 关闭 | 待确认提案随进程销毁；Cloud 侧请求超时 → 客户端收到 `DEVICE_OFFLINE`/`REQUEST_TIMEOUT` |
| 只执行一次 | 提案 ID + 幂等键双保险：确认后执行时写入 `mcp_idempotency`，同键再来直接回放 |

**明确否定**：不能用 `readOnlyHint` / `destructiveHint` 当审批——它们只是给客户端的提示，不是访问控制（任务书这一点判断正确，代码里也没有依赖它们做鉴权）。

## 10. 幂等与并发控制

| 层 | 现状 | 写入所需补充 |
|---|---|---|
| 客户端 | 无 | 工具入参新增 `idempotency_key`（ULID/UUID，重试时必须复用） |
| Cloud | 无（仅转发） | 透传，不生成、不改写 |
| Desktop 准入链 | `delivery_id` 级缓存 | 增加 `idempotency_key` 维度：命中即回放，异摘要报 `IDEMPOTENCY_KEY_REUSE` |
| Desktop 持久层 | `mcp_idempotency` 表已存在 | 写入时在同事务内落一条（复用现有函数） |
| 并发覆盖 | `update_record` 有 `expected_updated_at` | 保持；MCP 侧不提供"强制覆盖"开关 |
| 提案重复 | 无 | 同一 `idempotency_key` 只允许存在一个待确认提案 |

## 11. Remote MCP 新工具规划（第一批 3 个）

| 项 | create_record | update_record | create_tag |
|---|---|---|---|
| Scope | `records:create` | `records:update` | `tags:write` |
| 复用服务 | `records.createForMcp` | `records.updateForMcp` | `records.createTagForMcp` |
| 必填 | `carrier`；`carrier=link` 时 `url` | `record_id`、`expected_updated_at`、`patch` | `name` |
| 可选 | `title`、`note`、`summary`、`tag_ids` | `patch.title/note/url/tag_ids` | — |
| 确认 | **需要** | **需要**（必须显示 diff） | 建议需要（低成本） |
| 幂等 | `idempotency_key` 必填 | 同左 | 同 key 同摘要回放 |
| 错误 | `INVALID_ARGUMENTS` / `USER_REJECTED` / `IDEMPOTENCY_KEY_REUSE` / `SCOPE_DENIED` | 同左 + `CONFLICT`（`expected_updated_at` 不匹配） | `INVALID_ARGUMENTS` |
| 测试 | 创建返回 id、URL 非法被拒、重复 key 回放、缺 scope 拒绝、确认拒绝 | 乐观锁冲突、字段级 diff、只改 patch 字段 | 重名标签行为、名称校验 |

第二批（Canvas 5 个）建议延后：`create_canvas`、`add_record_to_canvas`、`create_canvas_note`、`update_canvas_note`、`annotate_canvas_node`，统一走 `canvas:write`。理由：Canvas 写入的可视化副作用大，且 `add_record_to_canvas` 涉及 Knowledge Network 关系，风险高于 Records。

### 三个真实场景的可行性

- **A 保存网页**：`create_record(carrier=link, url, title, summary, note)` — 服务层已有 `parseLink` 与 URL 规范化，可行；
- **B 保存对话**：`create_record(carrier=text, title, note)` — 正文走 `note`（上限 20,000 字符，见 `recordDraftSchema`），需在工具描述里说明超长会失败；
- **C 整理画布**：必须先 `list_canvases` 查找，禁止默认 `create_canvas`；建议在工具描述里写死"优先复用现有画布"，并在 Desktop 确认卡上显示"将向《X》画布添加 1 个节点"。

## 12. 数据一致性与同步边界

| 写入类型 | 影响范围 | 是否进同步 | 需 Migration |
|---|---|---|---|
| `create_record` / `update_record` | Records 表 + 媒体/元数据（可选） | 是（现有 Desktop↔iOS 同步策略不变） | 否 |
| `create_tag` | record_tags | 是 | 否 |
| `create_canvas` / 节点/便签 | canvases / canvas_nodes / canvas_notes | 画布本身同步；**节点位置等 desktop-only 关系按现有边界** | 否 |
| `add_record_to_canvas` | canvas_nodes + 关系 | 会产生 Knowledge Network 关系 | 否，但需确认关系表语义 |
| 幂等表 | `mcp_idempotency` | 否（本地基础设施） | 已有表 |
| 确认提案 | 建议**内存态**，不落库 | 否 | 否 |

**关键约束**：Remote 入口不得改变同步策略。写操作只调用既有 Application Service，不新增旁路写库路径。

## 13. 安全威胁模型（18 项）

| # | 风险 | 发生条件 | 现有保护 | 缺失 | 建议 |
|---|---|---|---|---|---|
| 1 | Scope 越权 | 客户端直接调未授权工具 | 准入链第 6/7 步双层校验 | — | 保持；补负例测试 |
| 2 | 跨用户写入 | 伪造 user_id | 身份只取自 grant（注释明确不读 `req.arguments`） | — | 保持 |
| 3 | Grant 与设备归属不一致 | 授权账户 ≠ 在线设备账户 | **已实测**：`DEVICE_OFFLINE`（R2K13/Claude 验收） | — | 保持 fail-closed |
| 4 | 重放请求 | 抓包重发 | delivery_id 缓存 | 跨进程/跨重试无效 | 加 `idempotency_key` |
| 5 | WSS 重复投递 | 链路抖动 | `beginInflight` | 仅同 delivery | 同上 |
| 6 | 幂等键碰撞 | 客户端复用 key 传不同参数 | 本地表有 `KEY_REUSE` 判定 | Remote 未接 | 接入现有判定 |
| 7 | 并发覆盖 | 用户同时编辑 | `expected_updated_at` | 新建记录无冲突概念 | 保持乐观锁 |
| 8 | 超长正文 | AI 生成巨量文本 | Zod `max(20000)` | — | 保持；错误信息要可读 |
| 9 | URL 注入/危险链接 | 保存 `javascript:` 等 | `parseLink` 只接受 http(s) | — | 保持 |
| 10 | HTML/Markdown 注入 | 摘要含脚本 | 渲染层转义（未逐行核验，**PARTIAL**） | 需补确认卡的安全渲染测试 | 用纯文本渲染 |
| 11 | 提示词注入诱导保存恶意内容 | 网页内容含指令 | **无** | 工具描述需声明"内容不可信"；确认卡展示原始 URL 与来源 | 产品+文案 |
| 12 | 画布节点爆炸 | AI 批量加节点 | 无单次上限（**PARTIAL**，未核验 arrange 上限） | 需限流（如单次 ≤50） | 加配额 |
| 13 | 重复记录 | AI 反复创建 | 无去重（**已确认**：`createForMcp` 不查重） | 同 URL 去重提示 | 确认卡提示"已存在同 URL 记录" |
| 14 | Cloud 日志泄露数据 | 日志记录参数 | `mcp_tool_call` 只记工具名/状态/耗时/grantId | — | 写操作日志不得记正文 |
| 15 | 待确认过期 | 用户离开 | 无 | 提案 TTL | 120s + 明确错误 |
| 16 | 离线期间请求 | Desktop 休眠 | fail-closed | — | 保持 |
| 17 | Grant 撤销后写入 | 撤销瞬间在途 | 准入链第 4 步查撤销状态 | 在执行前复检一次更稳 | 执行前二次查 |
| 18 | 设备撤销后写入 | 设备被移除 | 链路断开即不可达 | — | 保持 |

## 14. P0–P5 实施计划（摘要，详见实施文件）

| 阶段 | 目标 | 关键改动 |
|---|---|---|
| **P0** | 权限边界与常量放开（不含业务） | `REMOTE_SCOPES`/`REMOTE_TOOLS`/`allowed_tools`/`LOCAL_ALLOWED_REMOTE_SCOPES` 四改一测试 |
| P1 | Records 写入（create/update/tag） | 三个工具 + 确认卡 + `idempotency_key` |
| P2 | 幂等与并发硬化 | 接入 `mcp_idempotency`，超时/重试语义 |
| P3 | Canvas 写入 | 5 个工具 + 画布级限流 |
| P4 | 多客户端兼容 | Claude/Grok/ChatGPT 各跑一遍写流程 |
| P5 | 自动批准 / Work Context / Journey | 需产品决策 |

建议把原计划的 P2 前移：**没有幂等就不该上写**，P1 必须与 P2 同批发布。

## 15. 测试验收矩阵（摘）

| 类别 | 用例 | 期望 |
|---|---|---|
| 契约 | `REMOTE_TOOLS` 与 `allowed_tools` 逐字节一致 | 编译期/测试断言 |
| Scope | 仅 `records:read` 调 `create_record` | `SCOPE_DENIED`，且不落库 |
| 确认 | 用户拒绝 | `USER_REJECTED`，库无新行 |
| 幂等 | 同 key 调两次 | 第二次回放，`records` 行数 +1 |
| 并发 | 同 key 不同参数 | `IDEMPOTENCY_KEY_REUSE` |
| 乐观锁 | 过期 `expected_updated_at` | `CONFLICT` |
| 只读回归 | 原 8 工具 | 全部仍 PASS（R2K13 基线） |

## 16. 未解决问题

1. **基线分支**：审计在 `promo/*` 上进行，需在 `test` 复核；
2. Cloud 侧是否还有第二处 scope 常量未核（**PARTIAL**，只核了 `link/schemas.ts` 与 `consent-page.ts`）；
3. Canvas 写入的 desktop-only 关系边界未逐表核验（**PARTIAL**）；
4. 确认卡与 iOS 同步的交互（Desktop 确认后是否立即触发同步）未验证（**NOT RUN**）；
5. `createForMcp` 无同 URL 去重（**已确认缺失**，是否要加需产品决策）。

## 17. 最终架构建议

1. **不要为写入新开一条链路**。沿用 `executeTool` → Application Service，只在准入链前端加「确认」与「幂等」两个钩子；
2. **Scope 用混合方案**：`records:create` / `records:update` 分开，其余按域；
3. **P1 与 P2 必须同批**：没有稳定幂等的写，比没有写更危险；
4. **确认只做在 Desktop**，Cloud 不参与审批（Cloud 无权代表用户点确认）；
5. **第一批只放 3 个 Records 工具**，Canvas 延后到 P3；
6. **不改同步策略**：所有写入复用现有 Service，让同步层自然接管。

## 18. 任务约束核对

| 约束 | 状态 |
|---|---|
| 未修改源代码 | ✅ |
| 未修改 Schema / Migration / 配置 | ✅ |
| 未提交 / 未推送 / 未建 PR | ✅ |
| 未改生产环境 | ✅ |
| 工作区仅多出本轮两个 md（本文件 + 实施文件） | ✅ |
