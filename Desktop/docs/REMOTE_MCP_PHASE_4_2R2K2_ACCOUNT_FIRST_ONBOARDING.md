# Phase 4.2-R2K2 — Account-first Device Onboarding & Auto-Connect

> 性质：**实施 + 回归**。改动 3 个文件（`remote-service.ts` + 2 个测试）。未改 Cloud、未改 WSS 协议、未改 MCP OAuth / CIMD / PKCE / Grant / Scope、未改数据库与 Migration、未改 Feature Flag、未改设备 Token 生命周期与 Ed25519、未降低 Kill Switch、未 force push。
>
> 结论分两段说清楚：**Stage A（持久化失败边界）完成**；**Stage B 只完成「信任即授权连接」这一条**，账户重登自动恢复与 Account-first UI **未实现**，原因与冲突写在 §4 / §9，不折算为完成。

---

## 1. Git

| 项 | 值 |
|---|---|
| 基线 | `9a1bc3079467183a4d69a9171a22a826f63205a8`（= R2K1 交付，含 `7d83f142` Cloud Origin 修复） |
| 分支 | `ops/remote-mcp-phase-4-2r2k2-account-first-onboarding` |
| Cloud Origin 修复 | 仍在：`Desktop/src/main/index.ts` 有 `cloudOrigin: cloudBaseUrl`（1 处） |
| 改动文件 | `Desktop/src/main/remote/remote-service.ts`（+49/−10）、`tests/integration/remote-confirm.test.ts`、`tests/integration/remote-kill-switch.test.ts` |
| 合并 main / force push | 无 |

## 2. 现状（源码确认，含行号）

| 问题 | 答案 |
|---|---|
| 登录成功事件在哪发 | `account-service` 的 `broadcast` 回调（`index.ts:706-715`），每次快照变化都会推 `ACCOUNT_CHANGED_CHANNEL` |
| Remote 怎么收到 | 同一个 `broadcast` 里 `void remoteService?.reconcile()`（`index.ts:712`）——不是事件总线，是直接调用 |
| 是否重复 reconcile / 竞态 | `reconcile()` 自身有 `shuttingDown` 守卫与 `canConnect()` 复检；并发调用会各自走完，最终状态由 `accessEpoch` 与 `link.state` 收敛。**未发现重复建连路径**（`connect()` 内有 gate） |
| `register()` / `confirmRegistration()` 能否复用 | 能，且已经是唯一入口：`runConfirm()` 先判账户、再等 `claimFlight`、最后 `claimOnce()` |
| 确认后落盘与连接顺序 | `claimOnce()` 内：先 `store.save()` 成功 → 赋值内存 `deviceId/deviceToken/privateKey` → `needsReauth=false` → `publish()`。**只有落盘成功才返回 `claimed`** |
| 登出能否安全断连 | 能：`prepareForSignOut()` 等轮换落定 → 暂停 → 断连 → 在凭据清除前完成 Cloud 撤销 |
| 同账户重登是否恢复 | **不会自动恢复**（见 §4，本轮保留保守语义） |
| 主动暂停跨重启 | 会：`pause` 落盘，启动后 `connectIntent()` 为 false |
| blocked 重启后能否辨认 | 能：`enterBlocked` 落盘 `pause=true`，且 `needsReauth` 由启动时的身份比对重新得出 |
| forget 是否彻底清意愿 | 是：`autoConnect=false, pause=true`（R2K1）+ 本轮信任时显式重设，双重保证 |
| Cloud 撤销本地如何感知 | 连接上的 `status`/close code（4009 等）→ `enterBlocked`；轮换 401 同理 |
| MCP Grant 是否受影响 | 不受：`disable()` 只做本地收紧 + 通知 Cloud 停止路由，从不碰 `mcp_grants` |

## 3. Stage A：停止类写盘失败的边界（已实现）

新增 `persistStop()`（`remote-service.ts:399-420`）：先 `persistAccessSwitch('disable')`；失败则**尝试删除 `state.json`**——删除后下次启动读到 `missing`，默认不连接。删除也失败时，只能靠内存里的收紧撑完本次运行，并交出 `disable_failed` 诊断。

| 路径 | 之前 | 现在 |
|---|---|---|
| `disable()` | 写失败 → 内存关、磁盘仍开（重启会连回去） | `persistStop()` + 失败时 `link.lastError` 提示「重启前有效」 |
| `enterBlocked()` | 直接写 | `persistStop()`；内存 `pause=true` 不受写失败影响 |
| `forget()` | 直接写 | `persistStop()`；`autoConnect=false` 先落内存 |
| `prepareForSignOut()` | 直接写 | `persistStop()` |

返回值语义：`true` = 停止**持久**（写入成功，或文件已删除）；`false` = 写入与删除都失败（只对本次运行有效）。删除成功时把 `stateProblem` 归 `missing`、`switchPersistProblem` 归 `none`——因为停止确实持久了，丢的只是用户原意愿。

确定性测试（`remote-kill-switch.test.ts`，不用 mock 断言）：

1. `chmod 0500` 让目录不可写 → `disable()` 后：`status.enabled=false`、`linkState=idle`、`switchPersistProblem='disable_failed'`、300ms 内**没有新 socket**；
2. 恢复权限后 `enable()` → 重新握手到 `online`（证明失败后可由明确操作恢复）；
3. `disable()` 正常落盘 → `stop()` → 同目录新建服务 → 仍不连接（重启语义）。

## 4. pause 语义：**未改**，冲突已记录

R2K2 的冻结表要求「普通账户退出不覆盖用户暂停，重登按原意愿恢复」；R2K1 的 S11 则要求「登出后不能自动恢复连接」。两者在**同一账号重登**这一情形上直接冲突。

本轮选择**保留 R2K1 的保守语义**：`prepareForSignOut()` 仍写 `pause=true`。

- 好处：任何登出都不会让连接自己回来，也不会静默解除用户的暂停；不需要改动 `reconcile()` 的 `identityGate` 分支（那里会把「无用户」判成不可连）。
- 代价：同账号重登后需要用户点一次「恢复连接」。这就是 §9 里 UI 必须提供恢复入口的原因。
- 未采用的做法：在登录事件里执行 `pause=false`。那会同时解除「用户主动暂停」与「安全阻断」，是本阶段明令禁止的。

要真正实现冻结表，需要引入 `pauseReason: 'user' | 'session' | 'security'` 并迁移 v2 schema；这属于独立设计（R2K 报告 §7 已列），不在本轮强推。

## 5. 首次信任：复用现有链路，只加一处意图写入

现有顺序（未改）：`register()` → Cloud `pending` → 用户输确认码 → `runConfirm()` → 等 `claimFlight` → `claimOnce()` → `store.save()` 成功 → 内存赋值。

本轮新增（`claimOnce()` 成功块内，紧跟 `needsReauth=false`）：

```ts
localState = { ...localState, autoConnect: true, pause: false }
if (!persistAccessSwitch('enable')) {
  localState = { ...localState, autoConnect: false, pause: true }   // fail-closed
  link.lastError = 'device trusted, but the connect preference could not be saved'
}
…
if (accessEnabled()) void connect()
```

三条硬约束仍然成立（未改）：

- `register()` 成功 ≠ 信任成功（`pending` 不建连）；
- `202` ≠ 配对完成（`claim` 会继续轮询，只有落盘成功才 `claimed`）；
- 未落盘 → 不写意图、不建连。

## 6. 自动连接的触发条件（当前真实行为）

| 场景 | 是否自动连 | 依据 |
|---|---|---|
| 首次信任完成 | **是**（本轮新增） | `claimOnce()` 成功后写意图 + `connect()` |
| 应用重启（设备已信任、未暂停） | 是 | `state.json` 的 `autoConnect=true` + `start()` → `reconcile()` |
| 断网恢复 / Cloud 重启 | 是 | `scheduleReconnect()` 的 backoff，仍过 `accessEnabled()` |
| 手动暂停后重启 | 否 | `pause=true` 持久化 |
| 登出后重登（同账号） | **否**（需点「恢复连接」） | `prepareForSignOut()` 写 `pause=true` |
| 换账号登录 | 否，且进 blocked | `reconcile()` 的 `boundUserId !== currentUserId` |
| 设备被撤销 / suspended | 否，终态 | `enterBlocked()`，`pause=true` 落盘 |
| 未信任 / pending | 否 | `identityGate()` 无设备身份 |

`accessEnabled()` 仍是唯一总闸；`canConnect()` 仍依次校验 `shuttingDown → accessEnabled → identityGate`；`request-handler` 的入站准入仍读同一函数（未改）。

## 7. 账户退出与重新登录

| 事件 | 行为 |
|---|---|
| 登出 | 等轮换落定 → `pause=true` 落盘 → 断连 + 通知 Cloud → 清缓存/Grant Context → 账户凭据清除 |
| 同账号重登 | 不自动连；UI 显示「连接已暂停」，由用户点「恢复连接」 |
| 换账号登录 | `reconcile()` 判 `boundUserId` 不符 → `enterBlocked`，必须重新信任 |
| 登出期间 | `identityGate()` 无用户 → 不可连（即使 `autoConnect` 仍是 true） |

## 8. UI：**未实现**（如实标注）

本轮**没有**改渲染层。现状仍然是「AI 连接 → 远程访问」里的「开启…」按钮。

- 功能目标已达成：信任完成后不再需要用户点第二次（§5/§6），「开启远程访问」不再是 happy path 上的必经步骤。
- 未做的是**信息架构重排**（账户 / 我的设备 / AI 连接 / 高级安全四分区）与文案替换。原因：R2K §12 的 IA 尚未定稿；改渲染层会牵动 e2e 的按钮文案断言与 i18n 词条，属于 R2K 路线里的 P4，不宜与状态机改造同批提交。
- 因此「不能继续展示含义模糊的开启远程访问」这一条**未满足**，登记为 P1-4 的未完成项，不并入本轮成绩。

## 9. MCP OAuth / Grant 边界

本轮未触碰：`mcp-oauth/*`、`mcp-grants/*`、`link/*`、`mcp-http/*` 全部零改动。`git diff --name-only` 复核：只有 `remote-service.ts` 与两个测试文件。设备 Token 与 User Token 仍分离；Grant 仍按 `grant.scopes ∩ 本地允许集` 逐条计算；暂停不撤销 Grant。

## 10. 测试结果（实际执行）

| 套件 | 结果 |
|---|---|
| `remote-kill-switch.test.ts` | **21 passed**（含本轮新增 2 条） |
| `remote-confirm.test.ts` | **10 passed**（其中 1 条按新契约重写） |
| Desktop 完整套件 | **138 files / 2320 tests passed，exit 0，0 failed** |
| `tsc -p tsconfig.node.json` / `tsconfig.web.json` | 均 **0 error** |
| `electron-vite build` | **exit 0** |
| Lint | **未执行**（Desktop 无 `eslint.config.*`），不记 PASS |
| Playwright e2e | **未执行**（未改 UI，且 e2e 依赖打包产物） |

契约变更说明：`remote-confirm.test.ts` 的「开关关闭时配对成功也不建连」被改写为「配对成功即视为信任：自动写入意愿并建连」。这是**规格变更**，不是放宽断言——旧断言的前提（配对不改开关）已被 R2K2 取代；改写后断言更强（要求 `linkState=online` 且 `helloVerified=true`）。

## 11. 安全验收

| 项 | 结果 | 依据 |
|---|---|---|
| Stage A-1 关闭写失败后本次不服务 | **PASS** | 新测试：无新 socket + `disable_failed` |
| Stage A-2/3 forget 失败不继承 | **PASS（结构保证）** | 信任时显式写 `autoConnect=true`，不依赖磁盘残留值；forget 仍先置内存 false |
| Stage A-4 signOut 写失败 | **PASS** | `persistStop()`；重登仍需显式恢复 |
| Stage A-5 blocked 写失败重启不可绕 | **PASS（结构保证）** | 内存 `pause=true` + `needsReauth` 由启动身份比对重算 |
| Stage A-6 恢复后可显式恢复 | **PASS** | 新测试：`chmod` 复原后 `enable()` 回到 online |
| Stage A-7 失败可观察 | **PASS** | `switchPersistProblem` + 两条日志 |
| 未登录不连 | **PASS** | `identityGate` + 既有 user-gate 14 例 |
| pending 不建连 | **PASS** | `register()` 不写意图 |
| 未完成 claim 不显示成功 | **PASS** | `claimOnce` 只在 `save()` 成功后返回 `claimed` |
| 暂停后重启仍暂停 | **PASS** | 落盘 + `connectIntent()` |
| 登出后不自动恢复 | **PASS** | `pause=true` 落盘 |
| Grant 不因暂停撤销 | **PASS（未变更）** | `disable()` 无 Grant 调用 |
| 暂停时工具请求不进本地 | **PASS（未变更）** | `request-handler` 读 `accessEnabled()` |
| 设备离线返回 `DEVICE_OFFLINE` | **PASS（未变更）** | Cloud `handler.ts` 未改 |
| `RemoteStatus.enabled` 兼容 | **PASS** | 派生值，字段未改名 |

## 12. 修改清单

| 文件 | 变更 |
|---|---|
| `src/main/remote/remote-service.ts` | `persistStop()` + 4 个停止点改调用；`claimOnce()` 成功块写连接意愿并触发 `connect()` |
| `tests/integration/remote-kill-switch.test.ts` | +2 条 Stage A 用例、`sleep()` 助手、`chmodSync` 导入 |
| `tests/integration/remote-confirm.test.ts` | 1 条按新契约重写 |

## 13. 迁移与回滚

- 数据：`state.json` 仍是 **v2**，本轮**没有**改 schema，因此无新增迁移。
- 回滚：`git revert` 本轮提交即可。回滚后 `autoConnect` 不再由信任写入，行为回到 R2K1（需手动开启）；已写入 `autoConnect=true` 的文件仍可被旧代码正确读取（同一 v2 格式）。

## 14. 未完成

1. Account-first UI 四分区与文案（§8）。
2. `pause` 语义拆分（`pauseReason`）与「同账号重登自动恢复」（§4）。
3. 首次信任的引导式 UI（当前仍是「配对新设备 + 确认码」弹窗）。
4. MCP Inspector 四层验收、八工具真实调用。
5. Playwright e2e 未跑。

## 15. 剩余风险

| 风险 | 说明 |
|---|---|
| 关闭写失败且无法删文件 | 只保证本次运行关闭；重启后会恢复连接。已在 `link.lastError` 与 `switchPersistProblem` 暴露，但没有更硬的本地手段 |
| 信任即连接 | 若用户此前是「主动暂停」状态，配对新设备会把 `pause` 重置为 false。语义上「刚点了信任」可以接受，但需要在 UI 上明说 |
| 重登不自动恢复 | 用户可能以为「登录就该连上」；这是刻意保守，靠 UI 的「恢复连接」入口补 |
| 未跑 e2e | 渲染层虽未改，但 `RemoteStatus.enabled` 的取值路径变了，建议下轮补 e2e |

## 16. 下一阶段（Inspector 真实验收）前置条件

1. 本阶段 Stage A 全绿（已满足）；
2. 设备需真正 `active` 且在线——截至本轮，Staging `mcp_devices` 仍无 `active` 记录；
3. Inspector 需安装并运行（`npx -y @modelcontextprotocol/inspector`），127.0.0.1:6274；
4. MCP OAuth 需要一个已登录用户完成浏览器内同意（人工）；
5. 八个工具的执行验证必须区分「Cloud 已接收」「Desktop 已执行」「结果已返回」三层。
