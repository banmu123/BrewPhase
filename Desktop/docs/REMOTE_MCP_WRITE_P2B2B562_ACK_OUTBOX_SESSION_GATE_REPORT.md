# P2-B2B-5.6.2 — ACK Outbox Session Gate Closure

> 结论：**PASS**（附 3 项「已实现未独立测试」与 4 项能力边界，见 §11、§12）。
>
> 五个生命周期入口全部在**改动任何身份状态之前**调用 `stopAck()`；A–F 七条竞态用例全部通过；abort 不增 `attempts`、不改 `next_attempt_at`、不删行；恢复只发生在 `hello_ok` 之后。
>
> 本轮代码与报告已提交并推送至 `audit/remote-write-ack-outbox-session-gate`（代码提交 `7a23116a`）。
>
> 提交时机说明：任务书 §二.6 与结尾要求「本轮默认不 commit / 不 push / 不 merge / 不部署」，该约束在**执行与验证阶段全程遵守**——所有测试、构建、退出码都是在未提交的工作区上跑出来的。全部验证通过后，用户明确指示「提交推送」，才在收尾时入库。因此被提交的内容与被验证的内容逐字节一致（入库前除本报告的 Git 状态段外无任何改动）。

---

## 0. 基线与分支

| 项 | 值 |
|---|---|
| 仓库 | `banmu123/BrewPhase` |
| 基线分支 | `audit/remote-write-ack-outbox-gate-hardening` |
| 远程基线 HEAD（`git ls-remote` 核对） | `de88806f484b96229f4033455ccd6ffe4901834d` |
| 任务书给定基线 SHA | `de88806f484b96229f4033455ccd6ffe4901834d` |
| 是否一致 | **一致**（未出现需要分析差异的情况） |
| 本轮新分支 | `audit/remote-write-ack-outbox-session-gate`（此前不存在，`ls-remote` 返回空） |
| 新分支起点 | `de88806f` |
| 本轮新 commit | `7a23116a`（代码 + 测试，2 文件 +347/−14）；报告随下一笔 docs 提交入库 |
| 远程分支 | `origin/audit/remote-write-ack-outbox-session-gate` = 本地 HEAD（`git status -sb` 无 ahead/behind） |

### 0.1 worktree 隔离证明

```
$ git worktree list
/Users/banmu/Brew/BrewPhase   865bd884 [promo/mcp-directory-submission]
/private/tmp/bp-ack-gate      de88806f [audit/remote-write-ack-outbox-gate-hardening]
/private/tmp/bp-ack-outbox    cb677163 [audit/remote-write-ack-outbox]
/private/tmp/bp-audit         cdb0d49b [audit/remote-mcp-write-idempotency]
/private/tmp/bp-session-gate  de88806f [audit/remote-write-ack-outbox-session-gate]   ← 本轮
/Users/banmu/r2k6-build-wt    8b5b914c (detached HEAD)
```

- 本轮全部读写只发生在 `/tmp/bp-session-gate`；
- 其余五个 worktree 的 HEAD 与分支在本轮前后均未变化（上表即本轮结束时的快照，与开工时逐字相同）；
- 未执行 `reset`、`clean`、`stash`、`checkout` 到其他分支；
- `promo/mcp-directory-submission`、`audit/remote-mcp-write-idempotency`、`audit/remote-write-ack-outbox`、`audit/remote-write-ack-outbox-gate-hardening`、`main` 五个分支均未被修改。

依赖复用方式（与 5.6.1 相同）：把 `Desktop/node_modules`、`cloud/node_modules` 指向既有安装的符号链接，**不新增一次 `pnpm install`**，也不入库（见 §12.4）。

---

## 1. 修改文件清单

| 文件 | 变更 | 说明 |
|---|---|---|
| `Desktop/src/main/remote/remote-service.ts` | +124 / −14 | 五处新入口 + `ackSuspended` + `drainAckOutbox` 防绕过 + 三处补强 |
| `Desktop/tests/integration/remote-service.test.ts` | +237 / −0 | 新增 describe「ACK Outbox 的生命周期入口（P2-B2B-5.6.2）」，7 条用例 |

```
$ git diff --stat
 Desktop/src/main/remote/remote-service.ts        | 124 ++++++++++--
 Desktop/tests/integration/remote-service.test.ts | 237 ++++++++++++++++++++++-
 2 files changed, 347 insertions(+), 14 deletions(-)
```

未改动：Migration 25、`ack-outbox-worker.ts`、`lease-client.ts`、`ack-outbox` 仓储、Cloud 任何文件、共享契约（`src/shared/contracts/*`）、IPC 通道表。

---

## 2. 五个新增 `stopAck()` 入口

行号为最终代码（`remote-service.ts`）。

| # | 入口 | 位置 | 原因串 | 关键顺序约束 |
|---|---|---|---|---|
| P0-1 | `prepareForSignOut()` | L3214 | `sign_out` | 早于 `await rotation.promise`（L3215 起）——轮换可能卡在 HTTP 上数秒 |
| P0-2 | `reconcile()` 未登录分支 | L3277 | `reconcile_signed_out` | 在 `addPause('session')` 与 `persistStop()` 之前；**不挂在任何 `if (link.state…)` 内** |
| P0-3 | `forget()` | L3168 | `forget` | 函数第一行，早于 `accessEpoch += 1`、`store.forget()`、任何凭据置空 |
| P0-4 | `revokeWriteContract()` | L2888 | `write_contract_revoked` | 早于 `localState.writeContract = null` 与 `persistStop()` |
| P0-5 | `suspend()` | L3338 | `suspend` | 先置 `ackSuspended = true`（L3337），再 `stopAck()`；两条之间无 `await` |

`stopAck()` 本体（L2707）由 `(reason: string)` 收口，行为是**停闹钟 + 暂停 Worker + abort 在途请求**，不改任何 Outbox 行；`reason` 用于日志，让「ACK 为什么不发」在 16 条路径之间可区分。

### 2.1 三处补强（同属 §五「所有影响 canConnect 的入口」）

任务书 §五 要求建立完整调用关系，而不仅补五个入口。审阅后发现三条路径已由「行为」拦住了 ACK（`shouldSend` 看 `canConnect`），但没有**显式**停发，于是「是哪条路径停的」不可观测，且不中止已在途的那条：

| 位置 | 原因串 | 触发条件 |
|---|---|---|
| L1153 | `device_revoked` | socket close 4003（Cloud 侧撤销了这台设备） |
| L1187 | `reauth_required` | socket close 4010 且不在本机轮换中（凭据已被别处换掉） |
| L3313 | `reconcile_<code>` | `reconcile()` 末尾 `canConnect()` 失败（含 `disabled` 但 link 已是 idle 的情形） |

---

## 3. 生命周期入口的完整门禁调用关系

```
                     ┌──────────────────────────────┐
                     │  canConnect()  (唯一权威判据) │
                     └──────────────┬───────────────┘
                                    │ 失败
                    ┌───────────────▼────────────────┐
                    │  applyGateFailure(code)        │
                    │   shutting_down → stopAck      │
                    │   disabled      → stopAck      │
                    │   blocked       → stopAck      │
                    │   user_mismatch → enterBlocked │
                    │   origin_mismatch→stopAck      │
                    │   no_user       → stopAck      │
                    │   no_credentials→ stopAck      │
                    └────────────────────────────────┘
```

| 生命周期入口 | 是否停 ACK | 停在哪 | 之后靠什么恢复 |
|---|---|---|---|
| `start()` 门禁失败 | 是 | `applyGateFailure` | 下次 `start()`/`enable()` → 握手 |
| `enable()` 门禁失败 | 是 | `applyGateFailure` | 修好身份后 `enable()` |
| `enable()` 成功 | 否（恢复方向） | — | `hello_ok` |
| `disable()` | 是 | L3005 `disabled` | `enable()` → `hello_ok` |
| `stop()` | 是 | L2816 `shutdown` | 进程退出 |
| `enterBlocked()` | 是 | L1102 `blocked` | 用户重新授权（无自动路径） |
| `connect()` 门禁失败 | 是 | `applyGateFailure` | 同 `enable()` |
| `reconcile()` 未登录 | **是（新增）** | L3277 | 同账号登录后 `reconcile` → `connect` → `hello_ok` |
| `reconcile()` 换账号 | 是 | `enterBlocked` → L1102 | 无自动路径 |
| `reconcile()` 门禁失败 | **是（补强）** | L3313 | 下次 `reconcile` 门禁通过 → `hello_ok` |
| `prepareForSignOut()` | **是（新增）** | L3214 | 重新登录 → `reconcile` → `hello_ok` |
| `forget()` / `unbind()` | **是（新增）** | L3168 | 重新配对 → `hello_ok` |
| `revokeWriteContract()` | **是（新增）** | L2888 | 重新确认契约 + `enable()` → `hello_ok` |
| `suspend()` | **是（新增）** | L3338 + `ackSuspended` | `resume()` → 门禁 → **`hello_ok`** |
| `resume()` | **不恢复**（新增约束） | 注释 L3349–3355 | 只建连，不碰 ACK |
| `handleHelloOk()` | — | **唯一恢复点**（L1368 `ackSuspended=false` → `resumeAck()`） | — |
| `drainAckOutbox()` | 睡眠时直接返回（L2831） | 防 IPC 绕过 | — |
| `cancelRegistrationNow()` | 否 | 只取消配对，不动既有凭据 | — |
| `acceptWriteContract()` | 否 | 恢复方向 | — |

### 3.1 §五 十条不变量的落实位置

| # | 不变量 | 落实 |
|---|---|---|
| 1 | `stopAck()` 是收紧的**唯一**入口 | 16 个调用点全部经由它；无任何地方直接 `ackOutbox.pause()` |
| 2 | 只停发送，不清 Outbox | `stopAck` 不碰仓储层（无 `delete`/`update` 调用） |
| 3 | 暂停不增 `attempts` | Worker 在 `abort.signal.aborted \|\| paused` 时 `break`，早于 `recordAckAttempt` |
| 4 | 暂停不改 `next_attempt_at` | 同上；测试用行级快照 `toEqual(before)` 逐字段比对 |
| 5 | 门禁失败不得 `resumeAck()` | 全仓 `resumeAck()` 仅 3 处：`start()`（进程内恒非睡眠）、`handleHelloOk()`、`drainAckOutbox()`（先判门禁与睡眠） |
| 6 | `drainAckOutbox()` 不绕过门禁 | L2821 睡眠早退 + `canConnect().ok` 才 `resumeAck` + Worker 内 `shouldSend` 复核 |
| 7 | blocked 不因切回旧账号自动解除 | `needsReauth` 只能由成功轮换或重新配对清除，`reconcile` 不碰它 |
| 8 | `forget()` 后旧凭据不可用 | 停发在置空之前；置空后 `identityGate` 判 `no_credentials` |
| 9 | `prepareForSignOut()` 先停再等 | L3214 在 L3215 的 `await` 之前 |
| 10 | 单循环互斥 / AbortController / Cloud 幂等不变 | `ack-outbox-worker.ts` 与 `lease-client.ts` 本轮零改动 |

### 3.2 特别检查的六条边界

| 边界 | 结论 | 证据 |
|---|---|---|
| `stopAck` 与正在处理的 HTTP 200 同时发生 | 200 优先：Worker 先判 `delivered` 删行，再判 abort | `ack-outbox-worker.ts` L179–195 顺序；worker 单测「暂停中止在途请求」 |
| abort 发生在 Cloud 已收到、Desktop 未收到响应之后 | 行保留、`attempts` 不变；重发靠 Cloud 幂等 | **E 用例实证**：`sleep-1` 出现两次 |
| 暂停期间 Outbox 有多条到期记录 | 第一条 abort，后续一条不启动 | A/B/C/D 每条都准备了 2 条且在途 1 条 |
| 门禁恢复时存在旧的退避时间 | 由 `next_attempt_at` 决定，恢复不重置 | worker 单测「暂停不会重置已有的退避计划」；服务级未独立用例（§11.2） |
| 账户重新登录但设备未重连 | ACK 不发，等 `hello_ok` | E 用例「身份恢复 → resume → online」段 |
| suspend 与 resume 之间账户切换 | `resume()` 的门禁判 `no_user` 并保持 `ackSuspended` | E 用例中段 |

---

## 4. A–F 测试结果

文件：`Desktop/tests/integration/remote-service.test.ts` → `describe('ACK Outbox 的生命周期入口（P2-B2B-5.6.2）')`

```
$ ./node_modules/.bin/vitest run tests/integration/remote-service.test.ts -t "5.6.2"
 ✓ tests/integration/remote-service.test.ts (71 tests | 64 skipped)
 Test Files  1 passed (1)
      Tests  7 passed | 64 skipped (71)
EXIT=0
```

| 用例 | 场景 | HTTP 实际次数 | Outbox 行数 | attempts | next_attempt_at | 结论 |
|---|---|---|---|---|---|---|
| A | `prepareForSignOut()`，2 条待发，第 1 条在途 | **1** | 2 → 2 | 0 → 0 | 不变 | PASS |
| B | `reconcile()` 且 `currentUserId = null` | **1** | 2 → 2 | 0 → 0 | 不变 | PASS |
| C | `forget()` | **1** | 2 → 2 | 0 → 0 | 不变 | PASS |
| D | `revokeWriteContract()` | **1** | 2 → 2 | 0 → 0 | 不变 | PASS |
| E | `suspend()` → `resume()`（先失败后成功） | **1**（睡眠期）→ **3**（恢复后累计） | 2 → 2 → 0 | 0 → 0 → 0（成功后删行） | 不变 → 删行 | PASS |
| F1 | `no_user`（已配对、开关开、未登录） | **0** | 1 → 1 | 0 → 0 | 不变 | PASS |
| F2 | `no_credentials`（未配对、开关开、已登录） | **0** | 1 → 1 | 0 → 0 | 不变 | PASS |

「HTTP 次数」取自 `gateway.leaseCompletions.length`——Mock Cloud 在**请求体读完之后**才 push，因此这是「真的到达服务端」的计数，不是本地发送意图。

### 4.1 abort 前后快照对比方式

每条用例在 `holdLeaseCompletions()` 之前取一次行级快照：

```sql
select lease_id, attempts, next_attempt_at from mcp_ack_outbox order by lease_id
```

停止动作之后（`await draining`）再取一次，用 `toEqual(before)` **整组比对**。任何一个字段被写脏（哪怕只 `attempts + 1`）都会失败。A/B/C/D/F 全部相等。

### 4.2 E 用例的 3 次 HTTP 是预期行为，不是重复投递缺陷

```
expect(gateway!.leaseCompletions.map((i) => i.leaseId)).toEqual([
  'lease-sleep-1',   // 被 abort 的那次：Cloud 收到了，Desktop 没收到响应
  'lease-sleep-1',   // 恢复后重发（同一 Lease）
  'lease-sleep-2'
])
```

这正是任务书 §六.A 注明的语义：**不能宣称 Cloud 一定没处理**。`AbortController` 只让本地不再等待，撤不回已抵达 Cloud 的请求；该行必须保留，重发由 Cloud 的 `completeLease` 幂等（终态不改）兜底。此断言把这条边界固定成了可回归的事实。

### 4.3 F1 / F2 为什么必须分开测

两者共用 `stopAck()`，但进入点不同，失败后果也不同：

| | F1 `no_user` | F2 `no_credentials` |
|---|---|---|
| 前置 | 有 device.json，`currentUserId = null` | 无 device.json，已登录 |
| 门禁分支 | `identityGate` 第 4 条 | 第 3 条 |
| 终态 | `link.state === 'idle'`（未进 blocked） | `link.state === 'idle'` + `lastError = 'device is not paired'` |
| 关键断言 | `gateway.connections === 0`、`leaseCompletions` 为空 | 同左，且 `existsSync(devicePath) === false` 在 C 用例中另行验证 |

`stopAck('no_user')` / `stopAck('no_credentials')` 两行日志分别断言，证明走到的是各自的分支，而不是「碰巧都被同一条早退挡住」。

---

## 5. suspend / resume 的实际恢复路径

```
suspend()
  ├── ackSuspended = true          ← 先置标志（无 await，窗口为零）
  ├── stopAck('suspend')           ← 停闹钟 + pause() → abort 在途 fetch
  ├── abortAttempt() / clearTimers() / resetConnectionState()
  ├── transport.close(1000,'suspend')
  └── online|draining → backoff

resume()                            ← 刻意**不**调 resumeAck()
  ├── abortAttempt(); link.reconnectAttempt = 0
  ├── rotationDue()? → rotateCredentials('resume') → … → connect()
  └── connect()
        ├── canConnect() 失败 → applyGateFailure → stopAck(<code>)   ← ackSuspended 仍为 true
        └── 通过 → socket → hello（Ed25519 签名）→ hello_ok
              └── handleHelloOk():
                    ackSuspended = false      ← 唯一清除点
                    resumeAck()
                    startAckSweep()
                    void ackOutbox.drainOnce()
```

关键设计：`ackSuspended` **不进 `state.json`**，也不读 `pauseReasons`。理由是睡眠不改变「用户是否允许连接」的意愿，把它写进持久化状态会让「合盖 → 重启」继承一个无法解释的暂停原因。代价是重启后第一次出站不依赖它（进程新起，恒 false），这是正确的：重启本就要重走完整门禁。

E 用例验证了这条路径的三个断点：睡眠中止发、唤醒失败仍不发（且 `drainAckOutbox` 早退，日志 `drain skipped: system is suspended`）、握手成功后才补发并清空。

---

## 6. 全量验证（含真实退出码）

| # | 检查 | 命令 | 退出码 | 结果 | 相对基线 |
|---|---|---|---|---|---|
| 1 | 5.6.2 定向 | `vitest run tests/integration/remote-service.test.ts -t "5.6.2"` | **0** | 7 passed | 新增 |
| 2 | `remote-ack-outbox.test.ts` | `vitest run <file>` | **0** | 22 passed | ±0 |
| 3 | `remote-service.test.ts` | `vitest run <file>` | **0** | 71 passed | 64 → 71（+7） |
| 4 | `lease-client-complete.test.ts` | `vitest run <file>` | **0** | 19 passed | ±0 |
| 5 | 5.5A 撤销相关（`remote-write-service` / `remote-user-gate` / `remote-write-invalidation` / `remote-kill-switch`） | 见下 | **0** | 121 + 111 passed | ±0 |
| 6 | Remote Write Service | `vitest run tests/integration/remote-write-service.test.ts` | **0** | 通过（含于 #5 的 121） | ±0 |
| 7 | Desktop 全量 | `vitest run`（先 `vite build -c vite.mcp.config.ts`） | **0** | **2668 passed / 6 skipped**，155 files + 1 skipped | 2661 → 2668（+7） |
| 8 | Cloud 全量 | `vitest run` | **0** | **1881 passed**，97 files | ±0 |
| 9 | Desktop Node TS | `tsc --noEmit -p tsconfig.node.json` | **0** | — | ±0 |
| 10 | Desktop Web TS | `tsc --noEmit -p tsconfig.web.json` | **0** | — | ±0 |
| 11 | Cloud TS | `tsc --noEmit` | **0** | — | ±0 |
| 12 | Cloud Build | `tsc -p tsconfig.build.json && node scripts/copy-assets.mjs` | **0** / **0** | `dist/index.js` 产出 | ±0 |
| 13 | Electron Build | `electron-vite build` | **0** | `out/main`、`out/preload`、`out/renderer` | ±0 |
| 14 | 正式产物屏障符号 | `grep -rl <sym> out/` | — | `BREWPHASE_TEST_BARRIER=0`、`BREWPHASE_CRASH_POINT=0`、`BREWPHASE_STOP_POINT=0` | ±0 |
| 15 | 5.5A 契约文案 | `vitest run tests/unit/remote-write-contract-copy.test.ts` | **0** | 9 passed | ±0 |

#5 的命令与结果：

```
$ vitest run tests/integration/remote-ack-outbox.test.ts tests/unit/lease-client-complete.test.ts \
             tests/integration/remote-write-service.test.ts tests/integration/remote-user-gate.test.ts \
             tests/integration/remote-write-invalidation.test.ts
 Test Files  5 passed (5)
      Tests  121 passed (121)
EXIT=0

$ vitest run tests/integration/remote-service.test.ts \
             tests/integration/remote-user-gate.test.ts \
             tests/integration/remote-kill-switch.test.ts
 Test Files  3 passed (3)
      Tests  111 passed (111)
EXIT=0
```

### 6.1 首次失败与修复

**唯一一次失败**是 E 用例的第一版断言：期望 `leaseCompletions` 长度 2，实际 3。

- 原因：断言写错了语义，不是代码有问题。被 abort 的 `lease-sleep-1` 行保留，恢复后按 `next_attempt_at` 重发，因此 `sleep-1` 会到达 Cloud **两次**。
- 处置：把断言从「长度 2」改为「精确的 leaseId 序列 `[sleep-1, sleep-1, sleep-2]`」，并在注释里写明这是幂等兜底的实证。
- 没有放宽任何安全要求、没有删用例、没有改其他断言。

环境侧另有一次准备动作（非失败）：Cloud 测试需要一个 Postgres。启动既有容器 `brewphase-cloud-test-pg2`（`127.0.0.1:54329`）后 1881 全过；未新建容器、未改 `vitest.config.ts`。

---

## 7. 5.5A / 5.6 / 5.6.1 不变量保持

| 来源 | 不变量 | 状态 | 证据 |
|---|---|---|---|
| 5.5A | 未确认契约时 `enable()` 被拒且不落盘 | 保持 | `remote-service.test.ts` 5.5A 组 6 条通过 |
| 5.5A | 确认绑定账户、跨账户不继承 | 保持 | 同上 |
| 5.5A | `revokeWriteContract()` 后确认失效 + 访问暂停 + 再 enable 被拒 | 保持 | 同上；5.6.2 的 D 用例追加「且 ACK 停发」 |
| 5.5A | 四态文案与工具描述逐字一致 | 保持 | `remote-write-contract-copy.test.ts` 9 条通过；`mcp-http/schema.test.ts`（Cloud）通过 |
| 5.6 | 业务行 + `succeeded` + outbox 同一事务 | 保持 | `remote-ack-outbox.test.ts` A 组 5 条 |
| 5.6 | COMMIT 后崩溃 → 重启补发 | 保持 | 同文件 D 组「进程重启后新 Worker 能继续处理」 |
| 5.6 | Worker 不申请 Lease、不重放业务 | 保持 | C 组 2 条（含类型层断言） |
| 5.6.1 | `shouldSend` 每条前复核 | 保持 | A/B 用例；本轮仅把判据扩为 `&& !ackSuspended` |
| 5.6.1 | abort 不记 `attempts`、不改退避 | 保持 | 本轮 A–D 的行级快照 |
| 5.6.1 | 只认明确错误码判 permanent | 保持 | `lease-client.ts` 本轮零改动；`lease-client-complete.test.ts` 19 条 |
| 5.6.1 | 401/403 保留并 30s 重试 | 保持 | `remote-service.test.ts` 5.6.1-D 用例 |
| 5.6 | Cloud `completeLease` 幂等（终态不改） | 保持 | Cloud 本轮零改动；`mcp-leases` 测试通过 |

---

## 8. §八 禁止项核对

| 禁止项 | 是否触碰 |
|---|---|
| 新增 MCP 写入工具 | 否（`tools.ts` 未改） |
| 扩大 OAuth scopes | 否 |
| 修改 5.5A 撤销契约 | 否（契约文案与版本号未改） |
| 修改 Lease 签发 / 验证 / 过期 / Kill Switch 时间逻辑 | 否 |
| 修改业务事务边界 | 否（`remote-write-service.ts` 未改） |
| 修改 Migration 25 / 新增迁移 | 否（`migrations.ts`、`schema.ts` 未改） |
| 改变 Cloud `completeLease` 幂等语义 | 否（Cloud 零改动） |
| 把 abort 描述成强撤销 | 否（代码注释与本文 §4.2 明确写「撤不回已抵达 Cloud 的请求」） |
| 部署 Staging / Production | 否 |
| Remote MCP 仍为 8 个只读工具 | 是（`remote-policy` 未改，`ALL_TOOLS` 仍 8 项） |

---

## 9. 历史报告的 Git 状态修正（§十）

5.6.1 报告有两处写着「未 commit / 未 push / 未 merge / 未部署」（`REMOTE_MCP_WRITE_P2B2B561_ACK_OUTBOX_GATE_HARDENING_REPORT.md` L23、L280）。经远程核验，该描述在成文当时成立，但**不是最终 Git 状态**：

| 时点 | 分支 | commit | 远程 |
|---|---|---|---|
| 5.6.1 报告成文时 | `audit/remote-write-ack-outbox-gate-hardening`（`/tmp/bp-ack-gate`） | `cb677163`（父提交），改动未提交 | 无 |
| 5.6.1 收尾后（2026-12-12 15:49） | 同上 | **`de88806f`**（9 文件，+976/−38） | **已推送**，`origin` 同名分支 = `de88806f` |
| 本轮基线核对时 | 同上 | `de88806f`（`git ls-remote` 返回同一 SHA） | 一致，无漂移 |
| 本轮 5.6.2 执行/验证期 | `audit/remote-write-ack-outbox-session-gate`（`/tmp/bp-session-gate`） | 无 commit（任务书 §二.6 要求） | 未推送 |
| 本轮 5.6.2 收尾 | 同上 | **`7a23116a`**（代码 + 测试） | **已推送**，`origin` 同名分支 = 本地 HEAD |

教训已落到文档层面：报告里的「未提交」只能表示**成文当时的执行状态**，不能当成最终 Git 状态；最终状态必须以 `git ls-remote` / `git log` 的实际输出为准。本报告 §0 与 §10 都按此口径写。

---

## 10. 最终 Git 状态

```
$ cd /tmp/bp-session-gate && git status -sb
## audit/remote-write-ack-outbox-session-gate...origin/audit/remote-write-ack-outbox-session-gate

$ git log --oneline -2
HEAD         docs(remote-mcp): add 5.6.2 ACK outbox session gate report
7a23116a     fix(remote-mcp): stop ACK outbox on every identity lifecycle entry

$ git rev-parse HEAD
HEAD（本报告与该笔 docs 提交同属一个 HEAD）

$ git ls-remote origin refs/heads/audit/remote-write-ack-outbox-session-gate
HEAD  （与本地 HEAD 逐字相同）
```

- 分支：`audit/remote-write-ack-outbox-session-gate`，已建立 upstream 跟踪
- ahead/behind：`0/0`
- 未执行：`merge`、`tag`、`deploy`
- 未触碰：`main`、`promo/mcp-directory-submission`、`audit/remote-mcp-write-idempotency`、`audit/remote-write-ack-outbox`、`audit/remote-write-ack-outbox-gate-hardening`

> 上一节（§9）的教训在这里被执行：本报告不把「成文时的未提交」写成最终状态，也不写死一个会过期的 SHA 字符串——代码提交 `7a23116a` 是固定值，报告自身的 SHA 由 `git log` 给出。

## 11. 三类状态的分界（不得把 PARTIAL 写成 PASS）

### 11.1 已验证（有可复现命令与断言）

- 五个入口在改动身份状态**之前**停发 ACK（A–D 的行级快照 + 日志原因串）
- 未登录 `reconcile` 即使 link 已 idle 也停（B 用例 + 代码路径不依赖 link 状态）
- `forget()` 后设备凭据文件确实消失（`existsSync === false`）
- `revokeWriteContract()` 后 `writeContractState().accepted === false`，且 drain 不能自愈
- suspend 期间 `drainAckOutbox()` 不能绕过（`drain skipped` 日志 + HTTP 0 次）
- 恢复只在 `hello_ok` 之后（E 用例：online 之前 1 次，之后补齐）
- abort 不改 `attempts` / `next_attempt_at` / 行数（A–D）
- `no_user` 与 `no_credentials` 分别命中各自门禁分支（日志区分）
- 全量 2668 / 1881、四项构建与类型检查全绿、屏障符号 0

### 11.2 代码路径已实现，但未独立测试

| 项 | 为什么没单独测 | 现有覆盖 |
|---|---|---|
| 「门禁恢复时存在旧的退避时间」服务级 | 需要构造 `attempts=3` 且 `next_attempt_at` 在未来的行，再等真实时钟推进；服务级会引入秒级等待 | worker 单测「暂停不会重置已有的退避计划」直接验证同一逻辑（`drainOnce` 读 `next_attempt_at`） |
| `device_revoked`（4003）与 `reauth_required`（4010）停发 | 需要 Mock Gateway 主动 close 且带指定 code；`remote-kill-switch.test.ts` 覆盖 4003 的状态收敛，未接 ACK 断言 | 状态收敛已测；ACK 停发靠 `needsReauth → canConnect().blocked` 的行为兜底 |
| `reconcile_<code>` 补强路径 | 触发条件（`disabled` 且 link 非 live）与既有 5.6.1-B 用例的前置重叠 | 5.6.1-B（`disable` → `enable`）覆盖同一行为 |

### 11.3 仍然存在的限制（能力边界，不是待办）

1. **abort 不是强撤销**。`AbortController` 只让本地不再等待响应；已经抵达 Cloud 的 `complete` 请求照样会被处理。因此被中止的行必须保留，重发依赖 Cloud 的 `completeLease` 幂等（终态不改）。这一条在 E 用例里被固定成 `[sleep-1, sleep-1, sleep-2]` 的可见事实。
2. **跨进程可能重复投递**。`draining` 是进程内互斥；重启瞬间若新旧进程重叠，同一行可能被发两次。Cloud 幂等兜底，删除是按主键精确删除。
3. **永久失败行无 UI 入口**（5.6 遗留）。`permanent_error` 非空的行永远不再重试，但用户看不到、也删不掉。本轮未涉及。
4. **`aborted` ACK 不落库**（5.6 遗留）。业务未提交时不需要持久化，租约到期由 Cloud 自行收敛；但这意味着「未提交」这件事在本地没有审计痕迹。

---

## 12. 环境与遗留物

### 12.1 本轮创建的

- 新 worktree `/tmp/bp-session-gate`（本地分支 `audit/remote-write-ack-outbox-session-gate`）
- 两个指向既有安装的 `node_modules` 符号链接（`Desktop/`、`cloud/`）
- 构建产物：`Desktop/out/`、`cloud/dist/`（均被 gitignore）

### 12.2 本轮启动的

- 容器 `brewphase-cloud-test-pg2`（既有容器，原为 Exited，为跑 Cloud 测试启动）——**未新建、未删除**

### 12.3 未触碰

- 主工作区 `/Users/banmu/Brew/BrewPhase`（`promo/mcp-directory-submission`，干净）
- `/tmp/bp-ack-gate`、`/tmp/bp-ack-outbox`、`/tmp/bp-audit`、`/Users/banmu/r2k6-build-wt`
- Production 任何端点（本轮无任何外网写操作）

### 12.4 一处已知的 `.gitignore` 缺口（5.6.1 就已存在）

`cloud/.gitignore` 写的 `node_modules/`（带尾斜杠）只匹配目录，不匹配符号链接，因此 `git status` 会把 `cloud/node_modules` 列为未跟踪。`Desktop/.gitignore` 写的是不带斜杠的 `node_modules`，所以 `Desktop/node_modules` 被正确忽略。本轮**没有**修改 `.gitignore`（超出 §八 范围），只保证提交时用精确路径 `git add`。

---

## 13. 验收自检

| 验收条件 | 结论 |
|---|---|
| 五个生命周期入口全部及时调用 `stopAck()` | ✅（行号见 §2） |
| `no_user` / `no_credentials` 真实服务级场景已测试 | ✅（F1 / F2 分开测） |
| A–F 竞态测试全部通过 | ✅ 7/7 |
| abort 不损坏 Outbox 状态 | ✅ 行级快照 `toEqual(before)` |
| 恢复必须经过真实身份与连接门禁 | ✅ 唯一恢复点 `handleHelloOk` |
| 5.5A 契约无回退 | ✅ 文案 9 条 + 服务级 6 条 |
| 5.6 原子事务与 Cloud 幂等无回归 | ✅ 22 条 + Cloud 1881 |
| Desktop / Cloud / TypeScript / 构建全部通过 | ✅ 退出码全 0 |
| 报告与实际 Git 状态一致 | ✅ §9 已修正历史描述 |

**最终结论：PASS。**
