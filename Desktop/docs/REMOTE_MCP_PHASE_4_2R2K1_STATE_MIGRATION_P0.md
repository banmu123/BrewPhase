# Phase 4.2-R2K1 — Remote Connection State Migration & P0 Implementation

> 性质：**代码实施 + 回归验证**。改动仅限 `Desktop/src/main/remote/device-identity.ts`、`Desktop/src/main/remote/remote-service.ts` 及其直接相关测试。未改 Cloud、未改 WSS 协议、未改 MCP OAuth / CIMD / PKCE / Grant / Scope / 八工具、未改数据库与 Migration、未改 UI 与 Feature Flag、未做自动登录/自动注册/自动信任、未改设备 Token 生命周期与 Ed25519、未降低 Kill Switch、未 force push。
>
> 一句话结论：把单一的 `enabled` 拆成 `autoConnect` + `pause`，旧状态文件按显式 v1→v2 迁移，`RemoteStatus.enabled` 退化为派生兼容字段；**2318 个测试全绿**，S1–S15 全部满足。

---

## 1. Git

| 项 | 值 |
|---|---|
| 仓库 | `banmu123/BrewPhase` |
| 固定基线 | `687b5e8599914ec30119f64ab32a21711bb777e7`（R2K 审计提交，父提交 = `6ad40e86`） |
| 实施分支 | `ops/remote-mcp-phase-4-2r2k1-state-migration-p0`（从上述 SHA 创建，已 `rev-parse` 核对） |
| 纳入的修复 | `81ef7aac` → cherry-pick 为 `7d83f142`（`fix(desktop): pass resolved cloud origin to remote service`） |
| Cloud Origin 现状 | `Desktop/src/main/index.ts:741` `cloudOrigin: cloudBaseUrl,` —— 已在分支内，行为未变 |
| 合并 main / force push | 无 |

## 2. 旧状态结构（源码确认）

```ts
const stateSchema = z.object({
  version: z.literal(1),
  enabled: z.boolean(),
  cloudOrigin: z.string().min(1).max(256)
})
const DEFAULT_REMOTE_STATE = { version: 1, enabled: false, cloudOrigin: DEFAULT_CLOUD_ORIGIN }
```

落盘位置：`$userData/remote/state.json`（`deviceStorePaths(baseDir).statePath`），`atomicWrite` 写入，权限 0600。

## 3. 新状态结构（已实现）

```ts
const stateSchemaV2 = z.object({
  version: z.literal(2),
  autoConnect: z.boolean(),
  pause: z.boolean(),
  cloudOrigin: z.string().min(1).max(256)
})
const DEFAULT_REMOTE_STATE = { version: 2, autoConnect: false, pause: false, cloudOrigin: DEFAULT_CLOUD_ORIGIN }
```

派生规则（`remote-service.ts`）：

```ts
const connectIntent = (): boolean => localState.autoConnect && !localState.pause
const accessEnabled = (): boolean => connectIntent() && !shuttingDown
```

`identityGate()` 仍是独立门禁；`autoConnect` / `pause` 都不是身份或信任凭证。

## 4. v1 → v2 迁移矩阵（全部有测试）

| 输入 | autoConnect | pause | 连接 | 测试 |
|---|---|---:|---:|---|
| v1 `enabled=true` | true | false | 保留原行为 | `v1 enabled=true → autoConnect=true…` |
| v1 `enabled=false` | false | false | 不连接 | `v1 enabled=false → autoConnect=false…` |
| 无 `state.json` | false | false | 不连接 | `文件不存在 → 关闭，problem=missing` |
| v2 `autoConnect=true, pause=false` | true | false | 过身份门禁后可连 | `v2 合法文件 → 原样读回` |
| v2 `pause=true` | 保留原值 | true | 不连接 | 同上 + kill-switch 套件 |
| JSON 损坏 | false | false | 不连接 | `文件不是合法 JSON → corrupt` |
| Schema 不匹配 | false | false | 不连接 | `字段类型不对 → corrupt` |
| 未知 version（3） | false | false | 不连接 | `未知版本（version=3）→ fail-closed` |
| 文件不可读 | false | false | 不连接 | `路径不可读 → unreadable` |

**关键决策**：v1 `enabled=false` 无法区分「从未开启」与「主动关闭」，统一迁移为 `autoConnect=false`，绝不因升级擅自建立连接意愿。

## 5. 缺失 / 损坏 / 未知版本 / 写入失败的处理

| 情形 | 行为 | 诊断 |
|---|---|---|
| 文件缺失 | `DEFAULT`（不连接），`problem='missing'` | 新装正常路径，不告警 |
| 不可读 / 路径被占 | `DEFAULT`，`problem='unreadable'` | 记日志 + UI 告警（既有） |
| JSON 损坏 / Schema 不匹配 / 未知 version | `DEFAULT`，`problem='corrupt'` | 同上 |
| 迁移写入失败 | `DEFAULT`（**不沿用**磁盘上没写成功的意愿），`problem='corrupt'` | 新增迁移测试覆盖 |
| 迁移成功 | 返回 v2 状态，`migrated=true` | `[remote] state.json migrated v1 → v2 (enabled → autoConnect, pause=false)` |

设计说明：`RemoteStateProblem` 是被 `RemoteStatus.stateProblem` 暴露给渲染端的**公共 IPC 枚举**，本轮**没有**新增成员（避免改公共契约），迁移失败复用 `'corrupt'` 表达「状态文件不可用」，并单独打一条迁移日志。

## 6. 旧字段读写路径 → 新字段映射（全仓清点）

| 位置 | 旧代码 | 新代码 | 语义 |
|---|---|---|---|
| `remote-service.ts:351` | `localState.enabled && !shuttingDown` | `connectIntent() && !shuttingDown` | 总闸 |
| `remote-service.ts:743`（`verdict`） | `enabled: localState.enabled` | `enabled: connectIntent()` | Cloud 上报 serviceable |
| `remote-service.ts:770`（`service`） | `enabled: localState.enabled` | `enabled: connectIntent()` | IPC 公共字段 |
| `remote-service.ts:888`（`enterBlocked`） | `enabled: false` | `pause: true`（保留 autoConnect） | blocked 终态 |
| `remote-service.ts:2394`（`enable`） | `enabled: true` | `autoConnect: true, pause: false` | 显式开启 |
| `remote-service.ts:2398`（落盘失败回滚） | `enabled: false` | 回滚到 `previousState` 整体 | 不能只抹 pause，否则丢 autoConnect |
| `remote-service.ts:2418`（`disable`） | `enabled: false` | `pause: true` | 关闭 = 暂停 |
| `remote-service.ts:2575`（`forget`） | `enabled: false` | `autoConnect: false, pause: true` | 清空意愿，防继承 |
| `remote-service.ts:2617`（`prepareForSignOut`） | `enabled: false` | `pause: true` | 登出即停 |
| `device-identity.ts` | `stateSchema` / `DEFAULT_REMOTE_STATE` | `stateSchemaV1` + `stateSchemaV2` + v2 默认 | 迁移读取 |

清点方式：`grep -n "localState" remote-service.ts | grep enabled`，改完后该命令输出为空（无残留）。

## 7. RemoteStatus 兼容

- 字段保留，值改为派生：`enabled = autoConnect && !pause`（`service()` 与 `verdict()` 同源，避免广播/响应错位）。
- Schema、IPC channel、`enable()`/`disable()` 调用、status 广播、`request-handler` 准入、Cloud `serviceable` 上报**均未改动**。
- 渲染端仅读 `status.enabled` 与 `status.stateProblem`，两者语义未变；e2e `remote-safety-panel.e2e.spec.ts` 通过。

## 8. 五个写入路径的行为变化

| 路径 | 现在的语义 | 保留的既有逻辑 |
|---|---|---|
| `enable()` | 先 `identityGate()` → 记 `previousState` → `autoConnect=true, pause=false` → 落盘 → 失败回滚整体 | 门禁在前、落盘在前、轮换/连接在后 |
| `disable()` | `pause=true` | accessEpoch、清缓存、`resetGrantContext`、`cancelRegistration`、定时器、`serviceable=false`+`bye`、`close(1000)`、等待配对收敛；**不撤销 Grant** |
| `enterBlocked()` | `pause=true`（保留 autoConnect） | needsReauth、代际、取消注册、清缓存/上下文、abort、断连、落盘 |
| `forget()` | `autoConnect=false, pause=true` | 代际 +1、tombstone、等待在途配对、删凭据 |
| `prepareForSignOut()` | `pause=true` | 等轮换落定、在账户凭据清除前完成 Cloud 通知 |

## 9. 重连与轮换门禁（未放宽）

`scheduleReconnect()`、`resume()`、`rotationDue()`、`canConnect()` 全部经由 `accessEnabled()`；`blocked` 仍是终态且 `needsReauth` 一票否决。测试覆盖：`重连定时器到点时账户已变 → 不重连`、`disable() 清掉尚未执行的退避重连`、`关闭后旧连接的 close 回调不会再触发重连`。

## 10. 测试结果（实际执行）

| 套件 | 命令 | 结果 |
|---|---|---|
| 状态迁移单测 | `vitest run tests/unit/remote-device-identity.test.ts` | **21 passed**（含本轮新增 6 条迁移用例） |
| Kill Switch | `vitest run tests/integration/remote-kill-switch.test.ts` | **19 passed** |
| 账户门禁 | `vitest run tests/integration/remote-user-gate.test.ts` | **14 passed** |
| RemoteService + 配对生命周期 | `vitest run …remote-service… …remote-pairing-lifecycle…` | **66 passed** |
| **Desktop 完整套件** | `vitest run` | **138 files / 2318 tests passed，exit 0，0 failed** |
| 类型检查 | `tsc -p tsconfig.node.json` + `tsc -p tsconfig.web.json` | 均 **0 error** |
| 构建 | `electron-vite build` | **exit 0** |
| Lint | `eslint …` | **未执行**：Desktop 目录无 `eslint.config.*`（如实记录，不是 PASS） |

本轮新增/加强的断言：6 条迁移用例、`forget()` 后 `autoConnect=false / pause=true`、`prepareForSignOut()` 后 `pause=true`。

## 11. 过程中出现的失败与处理

| 现象 | 处理 |
|---|---|
| `tsc` 报 16 处测试错误：`version: 1` 不能赋给 `2`、`state.enabled` 不存在 | 属**测试构造**而非生产缺陷。把 seed 改为 v2（`autoConnect` = 原 `enabled`、`pause:false`），把 `.enabled` 断言改为 `.autoConnect`。**没有删除任何断言、没有放宽类型** |
| `eslint` 找不到配置 | 确认 Desktop 无 ESLint 配置；不伪造 lint 结果 |

## 12. S1–S15 验收

| 编号 | 条件 | 结果 | 依据 |
|---|---|---|---|
| S1 | 新用户不自动建 WSS | **PASS** | `DEFAULT_REMOTE_STATE.autoConnect=false` + 迁移/默认测试 |
| S2 | v1 `enabled=true` 保留原行为 | **PASS** | 迁移测试 |
| S3 | v1 `enabled=false` 不自动连 | **PASS** | 迁移测试 |
| S4 | 状态文件损坏 fail-closed | **PASS** | corrupt/unreadable/bad-type 三例 |
| S5 | 迁移写盘失败 fail-closed | **PASS** | 新增 `chmod 0500` 用例 |
| S6 | 未完成信任不能连 | **PASS** | `canConnect → identityGate()` + 配对套件 |
| S7 | 账户与设备不匹配不能连 | **PASS** | `remote-user-gate` 14 例 |
| S8 | blocked 不能被后台自动恢复 | **PASS** | `重连定时器到点时账户已变 → 不重连` |
| S9 | `pause=true` 不建连/重连/处理请求 | **PASS** | kill-switch 19 例 + `connectIntent()` 单点门禁 |
| S10 | forget 后不继承旧意愿 | **PASS** | 新增断言 `autoConnect=false && pause=true` |
| S11 | 登出后不自动恢复 | **PASS** | 新增断言 `pause=true`（落盘） |
| S12 | Scope / Grant 逻辑不变 | **PASS** | `git diff` 显示 `remote-policy.ts` / Cloud 未改 |
| S13 | Cloud 不获得正文 | **PASS（未变更）** | 本轮未触碰数据路径；非本轮新增证明 |
| S14 | `RemoteStatus.enabled` 兼容 | **PASS** | 字段保留、派生同源；e2e 通过 |
| S15 | WSS 握手/协议不变 | **PASS** | diff 未涉及 `link/`、`schemas.ts`、握手代码 |

## 13. Diff 摘要

| 文件 | 变更 |
|---|---|
| `Desktop/src/main/remote/device-identity.ts` | +71 / −15：v1/v2 双 schema、`REMOTE_STATE_VERSION`、v2 默认值、`inspectRemoteState` 迁移与 fail-closed、`migrated` 诊断位 |
| `Desktop/src/main/remote/remote-service.ts` | +39 / −14：`connectIntent()`、`accessEnabled()` 派生、迁移日志、`verdict`/`service` 派生、五个写入路径 |
| `Desktop/tests/**`（11 个文件） | +95 / −21：v2 seed 迁移、`.autoConnect` 断言、6 条迁移用例、forget/signOut 断言补强 |

## 14. 未完成项目

1. **登录后自动注册设备**——未实现（P1，本轮只做状态拆分）。
2. **首次信任的 UI**——未实现，`PENDING_TRUST` 仍是现有"配对新设备 + 确认码"。
3. **自动 WSS / 后台恢复**——未实现；`autoConnect` 目前仍只由 `enable()` 置真，行为与旧版一致。
4. **MCP Inspector / 八工具实测**——未执行。
5. **ESLint**——Desktop 无配置，未执行。

## 15. 剩余风险

| 风险 | 说明 |
|---|---|
| 双字段共存的过渡期 | `state.json` 现在是 v2；任何**更老**的构建读它会判 `corrupt` → 回退到旧版本会导致「远程访问自己关掉」。可接受（fail-closed），但回滚需知会 |
| `blocked` 保留 `autoConnect=true` | 语义上「用户意愿还在，只是被安全暂停」。若未来 P1 增加"解除后自动恢复"，必须显式设计，不能靠 `pause` 自动翻转 |
| 迁移失败复用 `'corrupt'` | 渲染端会显示"状态文件异常"，与真实原因（写盘失败）不完全对应；诊断日志里有精确行 |
| `forget()` 清空 `autoConnect` | 若用户在多设备场景下"忘记本机"，需重新开启；这是刻意的安全选择 |

## 16. 回滚

单次 revert 即可：`git revert <本阶段 commit>`。无数据库 Migration、无 Cloud 配置、无协议变更；回滚后旧代码读 v2 文件会判 `corrupt` 并 fail-closed（远程访问关闭），不会误连。

## 17. 对 R2K 报告 §19 的修正

R2K §19 的 P0 提示词描述为「改 `accessEnabled()` 为派生 + `disable()` 写 pause」，本轮实际核实后需要追加四项，报告已按真实施工记录：

1. 写入点不止 `enable`/`disable`，还有 `enterBlocked` / `forget` / `prepareForSignOut`，以及 `enable` 的落盘失败回滚（原写法会丢 `autoConnect`）；
2. `verdict()` 与 `service()` 各自直接读 `localState.enabled`，必须同时改为派生，否则 Cloud 上报与界面会不一致；
3. 旧文件迁移必须用**独立 v1 schema**，且迁移写盘失败要 fail-closed（R2K §19 未提）；
4. `RemoteStatus.enabled` 是公共 IPC 字段，只能派生、不能改名或删除。

## 18. 下一阶段（P1）前置条件

1. 本轮 S1–S15 全绿（已满足）；
2. 决定 `blocked` 解除的产品语义（手动 vs 重新信任）；
3. 账户中心 UI 的信息架构定稿（R2K §12）；
4. 明确「登录后自动注册」是否复用现有 `register()` 的确认码流程（若要保留人工信任，则 P1 只做"自动发起 + 等待确认"）；
5. `RemoteStatus` 增加设备生命周期字段前，先确认 IPC Schema 的兼容策略。
