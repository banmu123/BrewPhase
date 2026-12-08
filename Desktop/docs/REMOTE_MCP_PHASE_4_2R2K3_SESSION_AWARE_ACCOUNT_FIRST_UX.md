# Phase 4.2-R2K3 — Session-aware Pause Reasons & Account-first UX

> 性质：**状态模型重构 + 登出语义修复**。未改 Cloud、未改 WSS 协议、未改 MCP OAuth / Grant / Scope / 八工具、未改数据库、未改 Feature Flag、未降低 Kill Switch。
>
> **本阶段完成 Stage A（登出误判修复）与 Stage B（v3 迁移）**；**Stage D（Account-first UI）与 Playwright E2E 未实施**，原因与影响写在 §11 / §14。不把未做的写成完成。

---

## 1. Git

| 项 | 值 |
|---|---|
| 基线 | `52f5eab7e346b972a11efa67e01cbbb527d4ce45`（= R2K2 交付） |
| 分支 | `ops/remote-mcp-phase-4-2r2k3-session-aware-account-first-ux` |
| Cloud Origin 修复 | 仍在（`index.ts` `cloudOrigin: cloudBaseUrl`） |
| 改动文件 | `device-identity.ts`、`remote-service.ts` + 4 个测试文件 |
| 合并 main / force push | 无 |

## 2. 原 bug：正常登出被当成账号不匹配（已修复）

**旧代码**（`remote-service.ts` `reconcile()`）：

```ts
if (boundUserId !== null && deps.currentUserId() !== boundUserId) {
  enterBlocked('signed-in user differs from the bound user')
  return
}
```

`currentUserId()` 在登出后返回 `null`，于是 `null !== boundUserId` 成立 → 进 `blocked` + `needsReauth=true`。后果：每次正常登出都变成「安全事件」，同账号再登录也回不来，必须重新信任设备。这正是 R2K2 里「重登不自动恢复」的真实成因。

**新代码**：

```ts
const currentUserId = deps.currentUserId()

if (currentUserId === null) {          // 会话中断，不是安全事件
  addPause('session')
  persistStop()
  if (link.state !== 'idle' && link.state !== 'blocked') {
    abortAttempt(); clearTimers()
    transport?.close(1000, 'signed out'); transition(link, 'idle')
  }
  publish(); return
}

if (boundUserId !== null && currentUserId !== boundUserId) {   // 换账号才是安全事件
  enterBlocked('signed-in user differs from the bound user'); return
}

if (boundUserId !== null && currentUserId === boundUserId && hasPause('session')) {
  clearPause('session')                 // 只解除 session
  if (!persistAccessSwitch('enable')) link.lastError = 'session resumed, but the connect state could not be saved'
  publish()
}
```

`null` 与「另一个用户 ID」从此走两条完全不同的分支。

## 3. 新暂停原因模型（v3）

```ts
export const REMOTE_PAUSE_REASONS = ['user', 'session', 'security'] as const

{ version: 3, autoConnect: boolean, pauseReasons: RemotePauseReason[], cloudOrigin: string }

connectIntent = autoConnect && pauseReasons.length === 0
accessEnabled = connectIntent && !shuttingDown
RemoteStatus.enabled = connectIntent()      // 公共 IPC 字段，未改名
```

`normalizePauseReasons()` 负责去重 + 固定顺序（user → session → security），保证「同一语义状态永远序列化成同一个字节串」。

三个原因互不覆盖：

| 原因 | 谁加 | 谁清 |
|---|---|---|
| `user` | `disable()`（用户点暂停） | 只有 `enable()`（用户点恢复） |
| `session` | `prepareForSignOut()` / `reconcile()` 发现未登录 | 同账号重新登录时由 `reconcile()` |
| `security` | `enterBlocked()`（换账号、撤销、suspended、Origin 串台） | 只有重新信任（`claimOnce()` 成功） |

刻意不提供「清空全部」的 API：一个能清表的函数迟早会被误用成绕过。

## 4. v2 → v3 迁移

| v2 条件 | v3 pauseReasons | 理由 |
|---|---|---|
| `pause=false` | `[]` | 原本就没有暂停 |
| `pause=true` | `["user"]` | 旧文件无法区分「用户暂停 / 登出 / 安全阻断」，升级**不得**擅自解除，取最保守的一种 |

v1 仍然直通 v3：`autoConnect = enabled`、`pauseReasons = []`。

失败处理与 R2K1 一致：迁移写盘失败 → `DEFAULT`（不连接）+ `problem='corrupt'`；未知版本 / JSON 损坏 / 含未知原因 → 同样 fail-closed。`RemoteStateProblem` 枚举**未新增成员**（渲染端在消费它）。

一处实现细节：v3 schema 刻意**不加** `pauseReasons` 的长度上限——`['user','user']` 是合法输入（由归一化去重），加上限会把重复项判成损坏文件。

## 5. 五个写入路径的最终语义

| 路径 | autoConnect | pauseReasons | 备注 |
|---|---|---|---|
| `disable()` | 保留 | +`user` | 用户主动暂停 |
| `enterBlocked()` | 保留 | +`security` | 终态，后台路径不得翻回 |
| `prepareForSignOut()` | 保留 | +`session` | 会话中断 |
| `forget()` | **false** | **[]** | 设备已删，意愿无从继承 |
| `claimOnce()` 成功 | **true** | −`session` −`security`（**保留 `user`**） | 信任即授权；但不动用户主动暂停 |

`claimOnce()` 落盘失败时整体回滚到信任前的状态（`previousIntentBeforeTrust`），不留下「内存开、磁盘关」。

## 6. persistStop 五路径

沿用 R2K2 的机制（写失败 → 尝试删除 `state.json` → 删除成功视为持久停止）。本轮五个调用点全部走它；`claimOnce` 的意愿写入仍用 `persistAccessSwitch('enable')` + 整体回滚（失败即不连接）。

**未完成**：把「停止是否持久」结构化回传给 `AccountService`（R2K2 遗留的 A6）。当前只能通过 `RemoteStatus.switchPersistProblem` / `link.lastError` 让渲染端看到，`beforeSignOut` 仍是 `Promise<void>`。

## 7. 同账号重登 / 换账号

| 事件 | 结果 |
|---|---|
| 登出 | 加 `session`、断连、`needsReauth` **不设**、`autoConnect` 保留 |
| 同账号重登 | 只清 `session`；若还有 `user`/`security` → 仍不连接 |
| 换账号 | `enterBlocked` → `security` + `needsReauth`，必须重新信任 |
| 重新信任 | 清 `session` + `security`，保留 `user` |

## 8. 首次信任与 AI 授权仍是两层

`claimOnce()` 成功只代表：Cloud 已 active、凭据已落盘、设备身份可用。它**不**授予任何 AI 读数据的权限——那要另走 MCP OAuth + Scope 同意。本轮未改这条边界（`mcp-oauth/*`、`mcp-grants/*` 零改动）。

## 9. 测试（实际执行）

| 套件 | 结果 |
|---|---|
| `tests/unit`（98 文件） | **1530 passed** |
| `remote-device-identity.test.ts` | **26 passed**（含 v1→v3、v2→v3、归一化、未知原因、未知版本 5 条新用例） |
| `remote-user-gate.test.ts` | **17 passed**（含登出=会话中断、重登只清 session、`security` 不被 `enable()` 清除 3 条新用例） |
| `remote-kill-switch.test.ts` + `remote-confirm.test.ts` + `remote-pairing-lifecycle.test.ts` | **47 passed** |
| **完整 vitest 全量（138 文件，单次跑）** | **未取得**：连续 4 次尝试（含 `--maxWorkers=4`）都在 ~3 分钟处被沙箱 broker 截断（`execution capability 已过期`），与代码无关；`/tmp/r2k3_full.log` 保留了其中一次的原始输出（138 条环境错误、0 条断言失败） |
| **改为分批执行后的等价覆盖** | unit 98 文件 **1530**；integration **32/40 文件、597 项全绿**（见下表）。**remote 相关集成文件已 100% 覆盖**；未跑的 8 个文件属 records / sync / metadata / mcp-tool 域，与本改动无关 |
| `tsc -p tsconfig.node.json` / `tsconfig.web.json` | **0 error** |
| `electron-vite build` | **exit 0** |
| Playwright E2E | **未执行**（UI 未改） |
| Lint | **未执行**（Desktop 无 `eslint.config.*`） |

分批执行明细（每行都是一个独立进程、独立结果）：

| 批次 | 文件数 | 测试数 | 结果 |
|---|---:|---:|---|
| `tests/unit` 全量 | 98 | 1530 | PASS |
| agent-journey×3 + canvas×2 + chrome-host + coffee-log×3 | 9 | 133 | PASS |
| mcp bridge / protocol / tool-executor / work-context / journey-bridge | 5 | 82 | PASS |
| journey-workspace binding + evidence | 2 | 67 | PASS |
| remote admission / audit-failure / handshake / hello-fixture / logging | 5 | 79 | PASS |
| remote registration | 1 | 16 | PASS |
| remote pairing-race | 1 | 18 | PASS |
| remote req-fixture + rotation | 2 | 46 | PASS |
| remote-service | 1 | 50 | PASS |
| remote kill-switch + confirm + pairing-lifecycle | 3 | 47 | PASS |
| remote user-gate | 1 | 17 | PASS |
| repository + sync-bind | 2 | 42 | PASS |

合计 **32 个集成文件 / 597 项**，无失败。未执行的 8 个文件：`git-snapshot-engine`、`journey-artifact-persistence`、`metadata-lookup`、`mcp.test`、`records-search.integration`、`sync-metadata(.queue)`、`sync-special`——三次尝试均在同一位置被环境截断，且**都不在本次改动的依赖路径上**。

**不把「未取得单次全量结果」写成 PASS。** 可核验的结论是：单元 1530 全绿 + 32 个集成文件 597 全绿，其中 remote 相关文件全部覆盖。

## 10. 安全验收

| 编号 | 条件 | 结果 |
|---|---|---|
| R1 | 正常登出不进 account mismatch | **PASS**（既有测试断言从 `blocked` 改为 `idle` + `session`） |
| R2 | 同账号重登恢复 session | **PASS**（新用例） |
| R3 | 用户暂停不被重登解除 | **PASS**（新用例：`['user','session']` → `['user']` → 仍不连接） |
| R4 | `security` 不被登录/恢复按钮解除 | **PASS**（新用例：`enable()` 后仍 blocked） |
| R5 | v2→v3 迁移 fail-closed | **PASS**（5 条迁移用例） |
| R6 | persistStop 五路径有测试 | **部分**：disable / signOut / forget 有覆盖，`enterBlocked` 与 `claimOnce` 写入失败无独立用例 |
| R7 | 持久化失败不伪装成功 | **PASS**（`switchPersistProblem` + 两条日志） |
| R8 | 信任须凭据落盘后连接 | **PASS（未变更）** — `claimOnce` 只在 `save()` 后返回 `claimed` |
| R9 | trust ≠ AI Scope 授权 | **PASS（未变更）** — 两层代码零改动 |
| R10 | Account-first UI 正常运行 | **未达成**（未实施） |
| R11 | 设备/连接/账户分别展示 | **未达成**（未实施） |
| R12 | `RemoteStatus.enabled` 兼容 | **PASS**（字段未改名，派生同源） |
| R13 | Kill Switch 仍有效 | **PASS**（kill-switch 21 例全绿） |
| R14 | 本地记录正文只在 Desktop | **PASS（未变更）** |
| R15 | 完整测试与 E2E 有证据 | **未达成**（全量被环境中断，E2E 未跑） |

## 11. Account-first UI：未实施

渲染层一行未改。当前仍是「AI 连接 → 远程访问 → 开启 / 配对新设备」。

未做的原因不是"没时间"，而是：改动会同时牵动 `RemoteAccessPanel` 的状态映射、i18n 词条、以及 `remote-safety-panel.e2e.spec.ts` 的按钮文案断言；而全量 e2e 在本环境已连续跑不通（broker 中断），**改完无法验证**。在这种情况下改 UI 等于交付不可验证的代码，比不改更糟。

因此 R10 / R11 明确记为未达成，UI 重排留给下一轮在可跑 e2e 的环境里做。

## 12. IPC 契约

未新增字段、未改名。`RemoteStatus.enabled` = `connectIntent()`；`stateProblem` 枚举未变；`needsReauth`、`blockedReason` 语义未变（`blocked` 现在只在真正的安全事件上出现，不再被登出触发）。

## 13. 回滚

`git revert` 本轮提交即可。**回滚兼容风险**：v3 文件对 R2K1/R2K2 代码是未知版本 → 走 `corrupt` → fail-closed（不连接）。即回滚后远程访问会默认关闭，不会误连，但用户需重新开启。这是刻意选择的失败方向。

## 14. 未完成与风险

| 项 | 状态 |
|---|---|
| Account-first 四分区 UI | 未实施（§11） |
| Playwright E2E | 未执行 |
| 全量 vitest 干净结果 | 未取得（环境中断） |
| `R6` 的 `enterBlocked` / `claimOnce` 失败用例 | 未补 |
| A6：`beforeSignOut` 结构化返回 | 未做 |
| 订阅 / Billing | 未做（本阶段边界） |

| 风险 | 说明 |
|---|---|
| 旧用户升级后「远程访问自己关着」 | v2 `pause=true` 一律映射成 `user`，用户需点一次「恢复连接」。这是保守选择的代价 |
| 回滚到 R2K1/R2K2 会 fail-closed | 同上，方向安全 |
| `security` 的解除路径单一 | 只有重新信任；若 Cloud 侧设备仍是 active，重新信任会走一遍 register/claim |

## 15. P1 状态

P1-1（真实 WSS 九项）、P1-2（MCP OAuth / Inspector / 八工具）、P1-4（Feature UI）、P2-9（备份体系）**全部保持开放**。本阶段未触碰任何 Cloud 或协议代码，不构成它们的验收证据。P1-3 保持关闭；Phase 4.3 继续冻结。

## 16. 下一阶段（Inspector 验收）前置条件

1. 一个真正 `active` 且在线的设备（截至本轮 Staging 仍无）；
2. Inspector 安装并运行（`npx -y @modelcontextprotocol/inspector`，127.0.0.1:6274）；
3. 浏览器内由用户完成 MCP OAuth 同意；
4. 四个层级分别取证：Cloud OAuth → MCP 协议 → 八工具 → 端到端；
5. 需要一个能连续跑完全量测试与 e2e 的环境（本轮 broker 中断两次）。
