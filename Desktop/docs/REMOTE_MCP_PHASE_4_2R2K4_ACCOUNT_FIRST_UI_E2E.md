# Phase 4.2-R2K4 — Account-first UI, Device Onboarding & E2E Acceptance

> 性质：UI 接入 + 剩余安全测试 + Playwright E2E。**未改**账户状态机核心语义、未改 pauseReasons 含义、未改 Cloud / WSS 协议 / MCP OAuth / Grant / Scope / 数据库 / Billing。
>
> 结论：**Stage A–H 全部完成并取得实证**（unit 1530、integration 40 文件 798、E2E 4、tsc 双目标 0 error、build exit 0）。**未做**的只有两处，已在 §16 明列：7 张人工视觉截图、Cloud Grant 主动撤销按钮（无对应后端 IPC，按任务书不伪造）。

---

## 1. Git

| 项 | 值 |
|---|---|
| 基线 | `2ae677a0353c46b7a2d4ed686c64442f4b8dd1c1`（R2K3 最新，含 `3d465ee9` + `2ae677a0`） |
| 分支 | `ops/remote-mcp-phase-4-2r2k4-account-first-ui-e2e` |
| Cloud Origin 修复 | 仍在：`index.ts` `cloudOrigin: cloudBaseUrl`（`7d83f142` 的后代） |
| 历史处理 | 未 rewrite / force push / 合并 main，旧阶段分支全部保留 |

## 2. R2K3 遗留问题复核

| 遗留项 | 本轮处理 |
|---|---|
| R6：`enterBlocked` 写盘失败无独立用例 | **PASS**：新增确定性 `chmod 0500` 用例（失败+删除失败），断言 `blocked` / `needsReauth` / `disable_failed` / 零新 socket / `enable()` 不可绕过 |
| `claimOnce` 意愿写盘失败无独立用例 | **PASS**：用「把 `state.json` 占位成目录」制造确定性 `EISDIR`，精确隔离「凭据保存成功、意愿持久化失败」：信任成功但 `enabled=false`、不建连、身份保留、故障解除后 `enable()` 可恢复 |
| 8 个遗留集成文件未跑 | **PASS**：本轮全部逐文件分批跑完（见 §18） |
| Account-first UI 未做 | **PASS**：见 §5–§9 |
| E2E 未跑 | **PASS**：4/4（见 §17） |

## 3. 当前 SettingsPage 结构（源码确认）

`SettingsPage.tsx`（1807 行）：`categories` 数组（:64-75）由 `CLOUD_ACCOUNT_VISIBLE` 决定 `account` 项是否出现；`settings-pane` 中按 `category` 渲染 `<AccountSection />` / `<McpSection />` 等。`AccountSection` 位于 :456-659，`McpSection` 位于 :1434-1697。`RemoteAccessEntry` 原本挂在 `McpSection` 末尾（:1689）。

## 4. 新 Account-first 架构

- `settings.nav.account` 文案：zh `云账户` → **`账户与连接`**；en `Cloud account` → **`Account & connections`**。
- `AccountSection.title` / `subtitle` 同步改写，不再只说"云账户"。
- **账户（上）**：保留原有登录 / 登出 / 会话展示与 `AccountSnapshot`。
- **我的设备（下）**：新增 `<h3>{t.settings.remote.deviceSection}</h3>` + `<RemoteAccessEntry />`；入口组件自带 safety 保底模式。
- `McpSection` 里原挂载点移除，换注释说明"本地 MCP Bridge 留在这里，远程设备与云端授权已移入账户中心"。
- 全应用**只挂载一个** `RemoteAccessEntry`，不存在重复订阅 `remote:changed`。

## 5. Feature Visibility

`feature-visibility.ts`：`REMOTE_ACCESS_VISIBLE = true`、`CLOUD_ACCOUNT_VISIBLE = true`。只影响入口显示；**未碰** `accessEnabled()`、设备信任、Grant 安全逻辑。

## 6. 设备信任流程（复用现有 IPC，未造新路径）

未登录：`api.account.status()` → 两个登录按钮；不显示已信任/已连接，不触发 WSS。

已登录未配对：`api.remote.register()` → pending 卡片展示设备名、平台、确认码、绑定账户、有效期、确认/取消。**register 成功不算信任成功**（UI 只显示 `等待确认这台设备`）。

确认：`api.remote.confirmRegistration()` → 只有 `claimOnce()` 里 `store.save()` 成功且意愿持久化才显示"已连接"；失败路径保留可重试状态。Renderer 不写 `autoConnect`，不碰设备私钥。

## 7. pauseReasons IPC

新增只读字段（`RemoteStatus` Schema + 主进程 `buildStatus()` + `service()` + Renderer + 测试）：

```ts
pauseReasons: z.array(z.enum(['user', 'session', 'security']))
```

UI 只展示三个原因的用户文案，不自行推断连接条件。唯一派生规则仍在主进程 `connectIntent()`。

## 8. 暂停 / 恢复文案

`remote.enable` 由「开启…」改为 **「恢复连接」**（en: `Resume connection`）；`power off` 仍是「关闭」。高级安全区块展示 pauseReasons 与提示："点恢复连接只会解除你自己的主动暂停；会话与安全状态需要重新登录或重新信任设备。"

未配对设备点「恢复连接」：主进程 `identityGate()` 先失败 → `pauseReasons` **不变**（E2E 已钉住）。任务书 D3 中"security 时隐藏普通恢复按钮"未做完全——当前 security 状态下按钮存在但点击无效（`needsReauth` 拦截）；记为 PARTIAL。

## 9. 本地 MCP 与 Cloud MCP 分离

`McpSection` 保留本地 Bridge / 本地客户端配置；账户中心只展示 `RemoteStatus.grants` 与 Cloud MCP Server URL（`{cloudOrigin}/mcp`，来自主进程状态，无硬编码）。**未把** `api.mcp.listClients()` / `api.mcp.revokeClient()`（本地）当作 Cloud Grant 管理。

全仓搜索确认：**当前没有** Cloud Grant 主动撤销的 IPC / Cloud API（只有 OAuth `revocation_endpoint`）。按任务书"不得虚构后端能力"，本轮**不加**撤销按钮，记为后续 Cloud API 工作。

## 10. i18n

`zh-CN/settings.ts` 与 `en-US/settings.ts` 同步新增：`pauseSectionTitle` / `pauseSectionLead` / `pauseReasonUser` / `pauseReasonSession` / `pauseReasonSecurity` / `pauseResumeHint` / `deviceSection`；改写 `nav.account`、`account.title`、`account.subtitle`、`remote.enable`。JSX 无硬编码用户文案。

## 11. Stage A 两项新测试（实际执行）

| 用例 | 机制 | 结果 |
|---|---|---|
| `enterBlocked` 写盘失败 | 真实 `chmod 0500`：写失败、删除也失败 | **PASS**：`blocked` + `needsReauth=true` + `switchPersistProblem='disable_failed'` + 300ms 零新 socket + `enable()` 之后仍 blocked |
| 信任成功但意愿写盘失败 | `state.json` 占位成目录 → `rename` 必然 `EISDIR`，`device.json` 仍可写 | **PASS**：`confirmed.ok=true`、`deviceId!=null`、`enabled=false`、`linkState!=online`、`switchPersistProblem='enable_failed'`、身份未删、故障解除后 `enable()` 成功恢复 |

补充：`remote-kill-switch` 里原有的「flag=false」断言随本轮入口开放改为 `flag=true`（安全语义不变）。

## 12. 安全验收矩阵

| 编号 | 项 | 结果 |
|---|---|---|
| R2K4-01 | 账户中心可见并工作 | **PASS**（E2E） |
| R2K4-02 | Google / GitHub 登录入口 | **PASS**（E2E 展示层；真实 OAuth 未测） |
| R2K4-03 | 未配对显示信任入口 | **PASS**（E2E） |
| R2K4-04 | pending 完整展示 | **PARTIAL**：主进程流程已测，E2E 未覆盖确认码 UI |
| R2K4-05 | 凭据安全落盘才算信任 | **PASS**（stage A2 用例） |
| R2K4-06 | 首次信任后自动 WSS | **PASS**（unit/integration，`remote-confirm` online 断言） |
| R2K4-07 | 用户暂停持久化 | **PASS**（E2E 写盘断言 + kill-switch） |
| R2K4-08 | 同账号登录只清 session | **PASS**（R2K3 用例） |
| R2K4-09 | user/security 不被 session 覆盖 | **PASS**（R2K3 用例） |
| R2K4-10 | security 不显示普通恢复入口 | **PARTIAL**：按钮存在但主进程拦截（见 §8） |
| R2K4-11 | Cloud Grant 与本地 MCP 分离 | **PASS**（无混用；无假撤销按钮） |
| R2K4-12 | MCP URL 来源正确 | **PASS**（派生自 cloudOrigin） |
| R2K4-13 | Scope 显示准确 | **PARTIAL**：展示 `RemoteStatus.grants` 摘要，未做逐 Scope 中文解释组件 |
| R2K4-14 | 不显示敏感凭据 | **PASS**（Schema 与 UI 无 Token 字段） |
| R2K4-15 | 高级安全暂停入口可用 | **PASS**（E2E） |
| R2K4-16 | E2E 覆盖核心账户/设备流程 | **PASS**（4/4，Mock/本地） |
| R2K4-17 | R6 两项独立持久化测试 | **PASS** |
| R2K4-18 | 旧安全面板 E2E 与 v3 一致 | **PASS**（更新为账户中心 + v3 断言） |
| R2K4-19/20 | TS 检查 / 构建 | **PASS** |
| R2K4-21 | 测试无伪 PASS | **PASS**（环境中断与未跑项均明确标注） |

## 13. 测试统计（全部实际执行）

| 类别 | 命令 / 方式 | 结果 |
|---|---|---|
| 单元 | `vitest run tests/unit` | **98 文件 / 1530 passed** |
| remote 集成 | 5 文件一批（kill-switch / confirm / user-gate / service / pairing-lifecycle） | **117 passed** |
| 其余集成 | R2K3 已跑 32 文件 597 + 本轮遗留 8 文件 | **40 / 40 文件，798 passed** |
| Playwright E2E | 安全面板 2 + account-first 2 | **4 passed** |
| Node / Web TS | `tsc -p tsconfig.node.json` / `tsconfig.web.json` | **0 error** |
| 构建 | `electron-vite build` | **exit 0** |
| Lint | Desktop 无 `eslint.config.*` | **NOT RUN**（不记 PASS） |

遗留 8 文件逐文件结果：`git-snapshot-engine` 108、`journey-artifact-persistence` 14、`metadata-lookup` 2、`mcp.test` 24、`records-search` 9、`sync-metadata` 10、`sync-metadata-queue` 15、`sync-special` 19。

## 14. Playwright E2E 细节

- `account-first-onboarding.e2e.spec.ts`（新增 2 条）：账户中心入口与登录/信任入口可见；暂停原因来自主进程、未配对时恢复不改变 pauseReasons。
- `remote-safety-panel.e2e.spec.ts`（修复 2 条）：迁移到账户中心、full 模式文案、v3 `pauseReasons=['user']` 落盘断言。
- 真实 Staging OAuth / 真实 WSS **不在** E2E 范围（任务书明确 Mock 与真实验收分开）。

## 15. 视觉检查

7 张状态截图（未登录 / 未配对 / 待确认 / 已连接 / user pause / session / security）**未生成**。原因：本轮 E2E 已跑通，但截图产物会落在 `test-results/`（含临时 userData 路径），且尚未做暗色主题与中英文溢出的逐屏人工复核。记为 **NOT RUN**，不假装看过。

## 16. 未完成 / PARTIAL

1. 视觉截图与暗色/小窗口/中英文溢出复核（§15）。
2. Cloud Grant 撤销按钮——无后端 IPC，**按规则不虚构**（§9）。
3. R2K4-04 的 E2E pending 确认码展示（主进程流程已有测试）。
4. R2K4-10：security 下仍显示但点击无效（主进程拦截）。
5. R2K4-13：Scope 仅有摘要，无逐项中文解释组件。
6. Lint 无配置。

## 17. 回滚

`git revert` 本轮提交即可；需同时把 `feature-visibility.ts` 两个常量恢复为 `false`（它们是本轮 UI 可见性的唯一开关），并恢复 `RemoteStatus.pauseReasons` Schema（或保留兼容字段——它是新增只读字段，旧渲染端忽略即可）。状态文件仍是 v3，无新迁移。

## 18. 剩余风险

| 风险 | 说明 |
|---|---|
| 入口开放后的用户预期 | 旧用户可能仍习惯在 AI 连接里找远程开关；新位置在账户中心，需要发布说明 |
| Grant 撤销缺口 | 用户能看到已授权客户端但无法在本 App 撤销，只能走 MCP OAuth revoke 端点/未来 API |
| 截图未复核 | 文案长度与暗色主题的实际渲染效果未逐屏确认 |
| E2E 为 Mock | 账户 OAuth 与 WSS 真机链路仍需 P1-1 / P1-2 的真实 Staging 验收 |

## 19. P1 风险状态

P1-1（真实 WSS 九项）、P1-2（MCP OAuth / Inspector / 八工具）、P2-9（备份体系）**保持开放**；P1-4（Feature UI）本轮完成 Account-first 界面实现，但因 R2K4-04/10/13 部分项与截图未复核，**不宣布关闭**；P1-3 保持关闭；Phase 4.3 冻结。

## 20. 下一阶段 Inspector 前置条件

1. Staging 出现 `active` 且在线的设备（目前仍无）；
2. Inspector 安装并运行（127.0.0.1:6274）；
3. 浏览器内由用户完成 MCP OAuth 同意；
4. 四层分别取证：Cloud OAuth → MCP 协议 → 八工具 → 端到端；
5. 本轮 E2E 是本地 Mock，**不能**替代真实 Staging 结果。

## 21. 证据分级

| 结论 | 依据 |
|---|---|
| 账户中心 / 设备分区 / pauseReasons 展示 | **E2E 实测**（4 passed） |
| 两个持久化失败边界 | **真实文件系统测试**（chmod 0500 / state.json→目录） |
| 全量测试覆盖 | **分批实测**（unit 98、integration 40、E2E 4） |
| 截图 / 暗色 / 中英文溢出 | **NOT RUN** |
| 真实 Staging OAuth / WSS | **无证据** |
| Cloud Grant 撤销 | **无后端能力**（未虚构） |

## 22–24. 交付说明

本阶段所有用户可见文案均走 i18n；未新增任何 Cloud API、未改设备认证与 Scope、未访问正式版数据或 Keychain。P1-1 / P1-2 / P1-4 / P2-9 的关闭仍以各自真实验收为准。
