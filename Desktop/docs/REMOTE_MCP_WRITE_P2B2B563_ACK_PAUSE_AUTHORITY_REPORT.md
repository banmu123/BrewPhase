# P2-B2B-5.6.3 — ACK Pause Authority Closure

> 结论：**PASS**（附 3 项「已实现未独立测试」与 3 项能力边界，见 §11、§12）。
>
> 核心变更：把「是否允许 ACK 出站」从 Worker 内部的 `paused` 布尔提升为**有原因、有释放策略的授权状态**（`ackHold`）。`drainAckOutbox()` 从此没有任何恢复权限；`resumeAck()` 只剩两个调用点，且各有前置条件。
>
> 本轮代码与报告已提交并推送至 `audit/remote-write-ack-outbox-pause-authority`（代码提交 `bbe6c331`）。
> 提交时机：任务书 §二.6 与结尾要求「默认不 commit / 不 push」「等待独立审核」，该约束在**执行与验证阶段全程遵守**——所有测试、构建、退出码都是在未提交的工作区上跑出来的。验证全部通过后，用户明确指示提交推送，才在收尾时入库；因此被提交的内容与被验证的内容逐字节一致（入库前仅有本报告的 Git 状态段被改写）。

---

## 0. 基线与分支

| 项 | 值 |
|---|---|
| 仓库 | `banmu123/BrewPhase` |
| 基线分支 | `audit/remote-write-ack-outbox-session-gate` |
| 任务书给定 HEAD | `57d12ad6e1f34e164385a1430e1e311f45f63ef4` |
| 核对结果 | **一致** |
| 新分支 | `audit/remote-write-ack-outbox-pause-authority`（此前不存在） |
| 新分支起点 | `57d12ad6` |
| 本轮新 commit | `bbe6c331`（代码 + 测试，3 文件 +601/−65）；报告随下一笔 docs 提交入库 |
| 远程分支 | `origin/audit/remote-write-ack-outbox-pause-authority` = 本地 HEAD |

### 0.1 远程核对的实际情况（如实记录）

开工时 `git ls-remote origin audit/remote-write-ack-outbox-session-gate` 连续三次失败：

```
fatal: unable to access 'https://github.com/banmu123/BrewPhase.git/': CONNECT tunnel failed, response 502
```

改用本地跟踪引用核对，结果为 `57d12ad6e1f34e164385a1430e1e311f45f63ef4`，与任务书一致：

```
$ git rev-parse refs/remotes/origin/audit/remote-write-ack-outbox-session-gate
57d12ad6e1f34e164385a1430e1e311f45f63ef4
$ git rev-parse audit/remote-write-ack-outbox-session-gate
57d12ad6e1f34e164385a1430e1e311f45f63ef4
```

该跟踪引用是 5.6.2 推送时由同一条 `ls-remote` 写入的（当时已核对过同一 SHA），此后本地无任何写操作。**这不是「远程 HEAD 当场核对通过」**，而是「上一次已知一致 + 本地引用未被改动」。若需当场复核，需在网络代理恢复后重跑 §0 的第一条命令。

### 0.2 worktree 隔离证据

```
$ git worktree list
/Users/banmu/Brew/BrewPhase      865bd884 [promo/mcp-directory-submission]
/private/tmp/bp-ack-gate         de88806f [audit/remote-write-ack-outbox-gate-hardening]
/private/tmp/bp-ack-outbox       cb677163 [audit/remote-write-ack-outbox]
/private/tmp/bp-audit            cdb0d49b [audit/remote-mcp-write-idempotency]
/private/tmp/bp-pause-authority  57d12ad6 [audit/remote-write-ack-outbox-pause-authority]  ← 本轮
/private/tmp/bp-session-gate     57d12ad6 [audit/remote-write-ack-outbox-session-gate]
/Users/banmu/r2k6-build-wt       8b5b914c (detached HEAD)
```

本轮全部读写只发生在 `/tmp/bp-pause-authority`；其余六个 worktree 的 HEAD 与分支在本轮前后逐字未变。未执行 `reset` / `clean` / `stash` / 切换分支。

---

## 1. 修改文件清单

| 文件 | 变更 | 说明 |
|---|---|---|
| `Desktop/src/main/remote/remote-service.ts` | +163 / −65 | 授权状态机、`stopAck` / `releaseAckHold` / `resumeAck` / `drainAckOutbox` / `handleHelloOk` 重写、`prepareForSignOut` 两段式 |
| `Desktop/tests/helpers/mock-gateway.ts` | +46 / −0 | `holdRotations()` / `releaseRotations()` / `dropLiveConnections()` |
| `Desktop/tests/integration/remote-service.test.ts` | +392 / −0 | 新增 describe「ACK 暂停权限（P2-B2B-5.6.3）」12 条用例；`makeService` 支持注入真实 registrar；`seedDevice` 支持 `tokenExpiresAt` |

```
$ git diff --stat
 Desktop/src/main/remote/remote-service.ts        | 228 +++++++++----
 Desktop/tests/helpers/mock-gateway.ts            |  46 +++
 Desktop/tests/integration/remote-service.test.ts | 392 ++++++++++++++++++++++-
 3 files changed, 601 insertions(+), 65 deletions(-)
```

未改动：Migration 25、`ack-outbox-worker.ts`、`lease-client.ts`、`ack-outbox` 仓储、Cloud 任何文件、shared 契约、IPC 通道表、8 个只读工具定义。

---

## 2. ACK 暂停状态机

### 2.1 状态

```ts
type AckHold = {
  reason: string                          // 谁停的（14 种，见 §3）
  release: 'handshake' | 'explicit'       // 谁能解除
}
let ackHold: AckHold | null = null        // null = 允许出站
```

`ackHold` 是**进程内**状态：不进 `state.json`，新进程恒为 `null`。这是刻意的——睡眠、登出、撤回确认都不该跨进程继承（§P0-4 的边界）。

### 2.2 转移

```
                 stopAck(reason)
   [running] ────────────────────► [held:reason]
       ▲                                  │
       │                                  │ releaseAckHold(reason)  ← 仅当 reason 精确匹配
       │                                  │   （只清 hold，不恢复执行）
       │                                  ▼
       │                            [released]
       │                                  │
       └──────────────────────────────────┘
                handleHelloOk() 且 canConnect().ok
                且 release === 'handshake'
```

三道闸，缺一不可：

| 闸 | 位置 | 作用 |
|---|---|---|
| 1. `ackHold` | `ackRunning()`（L2677） | 生命周期是否授权出站 |
| 2. `canConnect()` | `shouldSend: () => ackRunning() && canConnect().ok`（L2696） | 身份 / 开关 / origin 是否允许连接 |
| 3. Worker 的 `paused` | `ackOutbox.pause()` / `resume()` | 是否真的发请求 |

`releaseAckHold` 只动第 1 道；`resumeAck` 只动第 3 道。**任何单独的 IPC 都只能碰到第 3 道**，而第 3 道单独为真也发不出请求——因为 `shouldSend` 还要过第 1、2 道。

### 2.3 释放策略表

| reason | release | 为什么 |
|---|---|---|
| `sign_out_pending` | **explicit** | 登出还没收敛，期间的任何握手都属于即将被拆掉的那一代 |
| `signed_out` | **explicit** | 用户已不在登录态，握手成功不代表愿意让 ACK 出站 |
| `contract_revoked` | **explicit** | 撤回的是写入同意，连接正常 ≠ 同意恢复 |
| `shutdown` | **explicit** | 进程退出中 |
| `suspended` | handshake | 睡眠的唯一恢复方式就是重新握手 |
| `gate_disabled` | handshake | 用户重新 enable 后必然要握手 |
| `no_user` | handshake | 登录后 connect → hello_ok；`canConnect()` 会先拦住未登录态 |
| `no_credentials` | handshake | 重新配对后才可能握手成功 |
| `blocked` | handshake | 同上，`needsReauth` 会让 `canConnect()` 失败 |
| `origin_mismatch` | handshake | 旧凭据无法与正确 origin 握手，能握上就说明已重新配对 |
| `device_revoked` | handshake | 同上 |
| `reauth_required` | handshake | 同上 |
| `reconcile_gate` | handshake | 门禁恢复后握手即恢复 |

判据不是「严重程度」，而是**握手成功能否证明该恢复**。对 `handshake` 那一组，`canConnect()` 本身就把它们写在门禁里——它们存在时握手根本不会成功，所以等价于「先修好门禁，再连上」，是自洽而非放水。

### 2.4 release 只升不降

```ts
const release = ackHold?.release === 'explicit' ? 'explicit' : next
```

反例说明必要性：`prepareForSignOut()` 登记 `sign_out_pending`（explicit），若登出期间 `reconcile()` 恰好发现 `currentUserId === null` 并登记 `signed_out`（也是 explicit），没问题；但如果它登记的是 `no_user`（handshake），一次覆盖就会把「登出进行中」**降级**成「握手即可解除」，于是轮换自己那次重连的 `hello_ok` 就能把暂停打开。所以已经 explicit 的暂停，后续任何原因都不能把它变成 handshake；反向（handshake → explicit）允许，那是收紧。

---

## 3. `stopAck()` 调用点与原因（18 处调用 / 14 种原因）

| # | 位置 | reason | release | 触发条件 |
|---|---|---|---|---|
| 1 | L1102 | `blocked` | handshake | `enterBlocked()`（换账号 / 需重新授权） |
| 2 | L1153 | `device_revoked` | handshake | socket close 4003 |
| 3 | L1187 | `reauth_required` | handshake | socket close 4010 且不在本机轮换中 |
| 4 | L1813 | `shutdown` | **explicit** | 门禁 `shutting_down` |
| 5 | L1821 | `gate_disabled` | handshake | 门禁 `disabled` |
| 6 | L1829 | `blocked` | handshake | 门禁 `blocked` |
| 7 | L1839 | `origin_mismatch` | handshake | 门禁 origin 不符 |
| 8 | L1846 | `no_user` | handshake | 门禁未登录 |
| 9 | L1851 | `no_credentials` | handshake | 门禁无凭据 |
| 10 | L2913 | `shutdown` | **explicit** | `stop()` 进程退出 |
| 11 | L2991 | `contract_revoked` | **explicit** | `revokeWriteContract()` |
| 12 | L3108 | `gate_disabled` | handshake | `disable()` 用户关闭 |
| 13 | L3271 | `forgotten` | handshake | `forget()` / `unbind()` |
| 14 | L3322 | `sign_out_pending` | **explicit** | `prepareForSignOut()` **入口**（早于 `await rotation.promise`） |
| 15 | L3366 | `signed_out` | **explicit** | `prepareForSignOut()` **收尾**（登出收敛） |
| 16 | L3391 | `signed_out` | **explicit** | `reconcile()` 未登录分支 |
| 17 | L3435 | `reconcile_gate` | handshake | `reconcile()` 末尾 `canConnect()` 失败 |
| 18 | L3458 | `suspended` | handshake | `suspend()` |

> 共 18 个调用点、14 种不同原因：`blocked` 与 `shutdown` 各有两处调用点，`signed_out` 有两处（登出收尾 + 未登录 `reconcile`）。

**同一条路径不会因为「drain 被调用」而变成另一条原因**——`stopAck` 只在生命周期事件里被调用，`drainAckOutbox` 不调用它（§5）。

---

## 4. `resumeAck()` 的调用权限表

全仓只剩 **2 个**调用点（5.6.2 是 3 个，`drainAckOutbox` 已被移除）：

| 调用点 | 何时 | 前置条件 | 权限来源 |
|---|---|---|---|
| `start()`（L2886） | 新进程启动 | `ackHold` 恒为 `null`（进程内状态不继承）；且启动门禁已通过 | 进程生命周期 |
| `handleHelloOk()`（L1373 区块） | 连接握手成功 | ① `canConnect().ok`；② `ackHold === null` 或 `ackHold.release === 'handshake'` | 连接生命周期 |

**不在表内的任何地方都无权调用**，包括：

- `drainAckOutbox()` — 已无 `resumeAck()`，只 `ackOutbox.drainOnce()`
- `enable()` / `disable()` / `resume()` / `reconcile()` — 都不直接恢复，只通过 `connect() → hello_ok` 间接走表内第二行
- `releaseAckHold()` — 故意**不**调用 `resumeAck()`（授权与执行分离）

### 4.1 `handleHelloOk` 的拒绝路径

```ts
if (canConnect().ok && (ackHold === null || ackHold.release === 'handshake')) {
  ackHold = null
  resumeAck(); startAckSweep(); void ackOutbox.drainOnce()
} else {
  log(`[ack-outbox] handshake did not resume sending (${why})`)
}
```

不满足时的日志是**排障入口**：连接明明成功、ACK 却不发，必须能一眼看出被哪条 hold 拦住。B 用例正是断言这一行。

---

## 5. `drainAckOutbox()` 的安全行为

```ts
async drainAckOutbox() {
  if (!ackRunning()) {
    log(`[ack-outbox] drain skipped: held by ${ackHold!.reason}`)
    return
  }
  await ackOutbox.drainOnce()
}
```

| 行为 | 5.6.2 | 5.6.3 |
|---|---|---|
| 暂停中调用 | 若 `canConnect().ok` 则 `resumeAck()` 后发送 | **直接返回**，一行不发 |
| 恢复权限 | 有（通过 `resumeAck`） | **无** |
| 改动 `ackHold` | — | 不写 |
| 改动 Outbox 行 | 不写 | 不写 |
| 门禁失败时 | 不发（靠 `shouldSend`） | 不发（靠 `ackRunning`，更早一层） |

---

## 6. `prepareForSignOut` / Rotation 竞态时序

```
用户点登出
   │
   ├─ prepareForSignOut() 同步执行：
   │    stopAck('sign_out_pending')      ← ackHold = {reason:'sign_out_pending', release:'explicit'}
   │    ackOutbox.pause()                ← 在途 fetch 被 abort
   │    stopAckSweep()                   ← 30s 闹钟清掉
   │
   ├─ await rotation.promise   ◄──── 若轮换正卡在 POST /rotate 上，这里可以挂数秒
   │      │
   │      │  窗口期内的任意 drainAckOutbox()
   │      │      → ackRunning() === false → 直接 return，0 次 HTTP
   │      │  窗口期内轮换完成并 connect() → hello_ok
   │      │      → release === 'explicit' → 拒绝恢复，日志记录
   │      ▼
   ├─ accessEpoch += 1；addPause('session')；persistStop()
   ├─ abortAttempt()；cancelRegistration('sign out')
   ├─ await drainPairingFlights()
   ├─ transport.send(bye)；transport.close()
   ├─ cache.clear()；resetGrants()；invalidateAll('account_changed')
   └─ stopAck('signed_out')             ← 过渡态收敛为终态
```

四个状态被明确区分：

| 状态 | 表示 | 谁能清 |
|---|---|---|
| 登出尚未完成 | `sign_out_pending`（explicit） | 只有本次 `prepareForSignOut` 收尾 |
| 用户已经登出 | `signed_out`（explicit） | 只有 `reconcile()` 的「同账号回来」 |
| 同账号重新登录 | `reconcile()` → `clearPause('session')` + `releaseAckHold('signed_out')` | — |
| 设备重新握手成功 | `handleHelloOk()` → `ackHold = null` + `resumeAck()` | — |

**轮换的凭据安全没有被破坏**：`stopAck` 只动 ACK 的发送循环，不碰 `rotation`、不碰 `store.save`、不碰一次性 token 的落盘顺序。A/B 用例里轮换在登出进行中完成了落盘与重连，`[remote] device credentials rotated` 正常打出。

---

## 7. A–E 测试结果

```
$ ./node_modules/.bin/vitest run tests/integration/remote-service.test.ts -t "5.6.3"
 ✓ ACK 暂停权限（P2-B2B-5.6.3） (12)
 Test Files  1 passed (1)
      Tests  12 passed | 71 skipped (83)
EXIT=0
```

| 用例 | 场景 | HTTP 实际次数 | Outbox 行 | attempts | next_attempt_at |
|---|---|---|---|---|---|
| A | `prepareForSignOut` 期间（rotation 挂着）连续 drain 3 次 | **1**（在途那条，无新增） | 2 → 2 | 0 → 0 | 不变 |
| B | session transition 期间真实重连 + `hello_ok` | **1** | 2 → 2 | 0 → 0 | 不变 |
| C-1 | `disabled` 后 drain ×3 | **0** | 1 → 1 | 0 | 不变 |
| C-2 | `blocked`（换账号）后 drain ×3 | **0** | 1 → 1 | 0 | 不变 |
| C-3 | `no_user`（未登录启动）后 drain ×3 | **0** | 1 → 1 | 0 | 不变 |
| C-4 | `no_credentials`（未配对）后 drain ×3 | **0** | 1 → 1 | 0 | 不变 |
| C-5 | origin 不符后 drain ×3 | **0** | 1 → 1 | 0 | 不变 |
| C-6 | `suspend()` 后 drain ×3 | **0** | 1 → 1 | 0 | 不变 |
| C-7 | `prepareForSignOut` 完成后 drain ×3 | **0** | 1 → 1 | 0 | 不变 |
| C-8 | `revokeWriteContract()` 后 drain ×3 | **0** | 1 → 1 | 0 | 不变 |
| D | 登出 → 同账号登录 → 重新启用 → 握手 | **2**（恢复后两条发完） | 2 → 0 | — | 删行 |
| E | 睡眂中退出 → 新进程启动 | **1**（新进程补发） | 1 → 0 | — | 删行 |

### 7.1 A 用例怎么保证「窗口是真的」

不是靠同步 Mock 假装竞态，而是：

1. `seedDevice({ tokenExpiresAt: Date.now() - 1 })` → 凭据已过期，`rotationDue()` 为真；
2. `gateway.holdRotations()` → 真实 `/rotate` 请求抵达 Mock 后**扣留响应**（请求已记账，`rotations.length === 1`）；
3. 注入真实 `createHttpDeviceRegistrar` 指向 Mock → `performRotation()` 停在 `await registrar.rotate(...)`；
4. 因此 `prepareForSignOut()` 的 `await rotation.promise` 是**真的挂住**，而不是「已经跑完只是我没等」。

测试里有 `await waitFor(() => gateway!.rotations.length === 1, …)` 作为窗口已打开的硬证据。

### 7.2 B 用例的 `hello_ok` 怎么来的

`prepareForSignOut` 卡在 `await rotation.promise` 时，`addPause('session')` 尚未执行，`canConnect()` 仍为真。此时 `gateway.dropLiveConnections()` 强制断开（异常关闭，非 4010），客户端走：

```
handleClose → scheduleReconnect → 退避定时器 → connect() → 新 socket → hello（Ed25519 签名）→ hello_ok
```

这条 `hello_ok` 是**有效的、真实的**握手，发生在 session transition 尚未完成时。断言证明它没有解除暂停：

```ts
expect(lines.some((l) => l.includes('handshake did not resume sending (held by sign_out_pending)'))).toBe(true)
expect(gateway.leaseCompletions).toHaveLength(1)   // 握手成功，但 0 新增出站
```

`gateway.connections > connectionsBefore` 先证明重连真的发生了——否则「没发」可能只是因为「没连」。

### 7.3 C 组的断言口径

每条都同时断言四件事，只断言「没发送」不够（那分不清「被授权层拦住」和「碰巧网络失败」）：

1. `gateway.leaseCompletions` 长度 = 0（3 次 drain 之后）
2. 行级快照 `toEqual(before)`（`lease_id` / `attempts` / `next_attempt_at` 三个字段整组比对）
3. 日志含 `drain skipped: held by <reason>`（证明是授权层拦的）
4. 需要时再断言最终状态（如 C-2 的 `linkState === 'blocked'`）

### 7.4 首次失败记录

| # | 现象 | 判定 | 处置 |
|---|---|---|---|
| 1 | 7 条 5.6.2 用例因日志格式变化失败 | 断言过时，不是缺陷 | 断言改为新格式 `stopped (<reason>, release=<policy>)`，**更严格**（多了 release 校验），未放宽 |
| 2 | 5.6.2-E 的 `drain skipped: held by suspended` 未命中 | 真实行为变化：`resume()` 里 `no_user` 覆盖了 `suspended` | 先用 `stopAck` 的「release 只升不降」修好降级风险；再把 E 用例的 drain 检查前移到 suspend 之后、resume 之前，两个原因各自断言 |
| 3 | 5.6.3-A 断言 `handshake did not resume sending` 未命中 | 该窗口里轮换完成后的 `connect()` 因会话已收敛而没有产生 `hello_ok` | A 只保留「drain 不能恢复」的断言；`hello_ok` 的验证拆到 B，用强制断连制造真实重连 |
| 4 | B 首版无法制造 `hello_ok` | Mock 无断连能力 | 新增 `dropLiveConnections()`（冻结 socket 集合 + `destroy()`），走真实 `handleClose → reconnect` 路径 |
| 5 | C-5 命中原因是 `blocked` 而非 `origin_mismatch` | 真实代码路径：`start()` 先判 blocked（needsReauth），`connect()` 的 origin 分支走不到 | 断言改为「识别出 origin 不符」+「held by blocked」，并在 §11.2 标注该分支未独立覆盖 |

全部 5 次都没有通过删除用例、放宽安全要求或修改业务断言来「通过」。

---

## 8. 新旧恢复流程对比

| 环节 | 5.6.2 | 5.6.3 |
|---|---|---|
| 停发信号 | Worker `paused` 布尔 + `ackSuspended`（只管睡眠） | `ackHold = { reason, release }`，16 种原因 |
| 谁能停 | `stopAck(reason)` | 同（原因集合从自由字符串收敛为可枚举 + 策略） |
| 谁能恢复 | `start()` / `handleHelloOk()` / **`drainAckOutbox()`** | `start()` / `handleHelloOk()`（后者带双前置） |
| drain 的语义 | 「必要时先恢复再发」 | 「驱动已获准运行的 Worker」 |
| 睡眠 | `ackSuspended` + 早退 | `suspended` 这个 reason，与其他原因同构 |
| 登出窗口 | 已停，但可被 drain 打开 | 不可能打开（explicit） |
| 恢复精度 | 只有「睡眠 vs 其他」两档 | 每个原因各自决定，且 explicit 不可降级 |
| 可诊断性 | 日志有无原因 | 日志含 reason + release；拒绝握手时另有一行 |

---

## 9. 全量验证（真实退出码）

| # | 检查 | 命令 | 退出码 | 结果 | 相对基线 |
|---|---|---|---|---|---|
| 1 | 5.6.3 定向 | `vitest run tests/integration/remote-service.test.ts -t "5.6.3"` | **0** | 12 passed | 新增 |
| 2 | `remote-service.test.ts` 全文件 | `vitest run <file>` | **0** | **83 passed** | 71 → 83（+12） |
| 3 | `remote-ack-outbox.test.ts` | 同组 | **0** | 22 passed | ±0 |
| 4 | `lease-client-complete.test.ts` | 同组 | **0** | 19 passed | ±0 |
| 5 | 5.5A 撤销相关 | 5 文件同跑 | **0** | 通过（含于 #6 的 144） | ±0 |
| 6 | 定向六文件合计 | `vitest run <6 files>` | **0** | **144 passed** | ±0 |
| 7 | Desktop 全量 | `vite build -c vite.mcp.config.ts` + `vitest run` | **0** / **0** | **2680 passed / 6 skipped**，155 files + 1 skipped | 2668 → 2680（+12） |
| 8 | Cloud 全量 | `vitest run` | **0** | **1881 passed**，97 files | ±0 |
| 9 | Desktop Node TS | `tsc --noEmit -p tsconfig.node.json` | **0** | — | ±0 |
| 10 | Desktop Web TS | `tsc --noEmit -p tsconfig.web.json` | **0** | — | ±0 |
| 11 | Cloud TS | `tsc --noEmit` | **0** | — | ±0 |
| 12 | Electron Build | `electron-vite build` | **0** | `out/main` / `out/preload` / `out/renderer` | ±0 |
| 13 | Cloud Build | `tsc -p tsconfig.build.json` + `copy-assets.mjs` | **0** / **0** | `dist/index.js` 产出 | ±0 |
| 14 | 正式产物屏障符号 | `grep -rl <sym> out/` | — | `BREWPHASE_TEST_BARRIER=0`、`BREWPHASE_CRASH_POINT=0`、`BREWPHASE_STOP_POINT=0` | ±0 |
| 15 | 5.5A 契约文案 | `vitest run tests/unit/remote-write-contract-copy.test.ts` | **0** | 9 passed | ±0 |

Cloud 测试使用既有容器 `brewphase-cloud-test-pg2`（`127.0.0.1:54329`），未新建、未删除。

---

## 10. Outbox 不变量保持

| 条件 | 预期 | 状态 | 证据 |
|---|---|---|---|
| 收到 Cloud 2xx | 删除对应行 | 保持 | A–E 中 D/E 的 `countOutbox() === 0` |
| 本地 abort | 保留行 | 保持 | A/B 的行数 2 → 2 |
| abort 不增 `attempts` | — | 保持 | 行级快照 `toEqual(before)` |
| abort 不改 `next_attempt_at` | — | 保持 | 同上 |
| 未启动的请求不产生 HTTP | — | 保持 | A 的 1 次、C 的 0 次 |
| 普通网络错误按既有退避 | — | 保持 | `remote-ack-outbox.test.ts` B 组 |
| 401/403 按认证退避 | — | 保持 | 5.6.1-D 用例 |
| permanent 保留并写 `permanent_error` | — | 保持 | `remote-ack-outbox.test.ts` B 组 |
| 已到达 Cloud 但响应丢失 | 保留、靠幂等重试 | 保持 | 5.6.2-E 的 `[sleep-1, sleep-1, sleep-2]` |
| lifecycle pause 不可无授权恢复 | — | **本阶段新增** | A/B/C 三组 |

未采用任何「清空 Outbox / 改 attempts / 改退避」来让测试通过的做法。

---

## 11. 三类状态的分界

### 11.1 已验证（有命令与断言）

- `drainAckOutbox()` 在 8 种暂停下都 0 次 HTTP、0 行变化、日志记录原因
- `prepareForSignOut` 的 `await rotation.promise` 窗口存在（`/rotate` 被真实扣留），期间 3 次 drain 全被拦
- session transition 期间的真实 `hello_ok` 被拒绝（`handshake did not resume sending`）
- release 只升不降（`no_user` 覆盖 `suspended` 时 release 仍为 handshake；explicit 不被降级）
- 正常恢复可行（D：登出 → 登录 → 握手 → 2 条发完）
- 新进程不继承旧暂停（E：`suspended` → 重启 → 补发 1 条）
- Outbox 三个字段在任何暂停下都不变

### 11.2 已实现但未独立测试

| 项 | 为什么 | 现有覆盖 |
|---|---|---|
| `origin_mismatch` 这个 reason 本身 | `start()` 先把它判成 `blocked`（`needsReauth`），`connect()` 的 origin 分支走不到；C-5 实测的是 `blocked` + origin 识别日志 | C-5 断言「识别出 origin 不符」+「held by blocked」；`applyGateFailure('origin_mismatch')` 的代码路径在 `connect()` 内，需构造「运行中 origin 被改」才能触发 |
| `forgotten` 的 drain 拦截 | `forget()` 会清 deviceId → 下一次 `canConnect()` 必为 `no_credentials`，与 C-4 重合；5.6.2-C 已覆盖 forget 后的停发 | 5.6.2-C（`stopped (forgotten, release=handshake)` + 之后 drain 不发） |
| `shutdown` 的 drain 拦截 | 进程退出后没有对象可调 drain | 语义上不可达 |

### 11.3 仍然存在的限制

1. **abort 不是强撤销**。`AbortController` 只让本地不再等待响应；已抵达 Cloud 的 `complete` 会被正常处理。被中止的行必须保留，重发依赖 Cloud 的 `completeLease` 幂等（终态不改）。5.6.2-E 把这条固定成 `[sleep-1, sleep-1, sleep-2]` 的可见事实。
2. **跨进程可能重复投递**。`draining` 是进程内互斥；重启瞬间新旧进程重叠时同一行可能发两次，靠 Cloud 幂等兜底，删除按主键精确。
3. **暂停状态不可跨进程证明**。`ackHold` 是进程内状态，进程崩溃后无法从磁盘恢复「当时被谁暂停」——只能靠日志。这是刻意的（避免把运行态写进 `state.json` 造成重启后无法解释的暂停）。
4. 5.6 遗留：永久失败行无 UI 入口、`aborted` ACK 不落库。

---

## 12. 能力边界与禁止项核对

| 禁止项 | 是否触碰 |
|---|---|
| 增加 MCP 写入工具 | 否 |
| 扩大 OAuth scopes | 否 |
| 修改 5.5A 撤销契约 | 否（文案 9 条通过） |
| 修改 Lease 签发 / 过期逻辑 | 否 |
| 修改 Kill Switch 时间判定 | 否 |
| 修改业务 SQL / 事务边界 | 否 |
| 修改 Migration 25 / 新增迁移 | 否 |
| 修改 Cloud API | 否（Cloud 零改动，1881 通过） |
| 修改 8 个只读工具定义 | 否 |
| 部署 Staging / Production | 否 |

---

## 13. 最终 Git 状态

```
$ cd /tmp/bp-pause-authority && git status -sb
## audit/remote-write-ack-outbox-pause-authority...origin/audit/remote-write-ack-outbox-pause-authority

$ git log --oneline -2
HEAD         docs(remote-mcp): add 5.6.3 ACK pause authority report
bbe6c331     fix(remote-mcp): make ACK pause a lifecycle authority, not a drain side effect

$ git rev-parse HEAD
HEAD（本报告与该笔 docs 提交同属一个 HEAD）
```

- 分支：`audit/remote-write-ack-outbox-pause-authority`，已建立 upstream 跟踪
- ahead/behind：`0/0`
- 提交内容与被验证内容一致：`bbe6c331` 只含 `remote-service.ts` / `mock-gateway.ts` / `remote-service.test.ts` 三个文件，验证跑完后未再改代码
- 未执行：`merge`、`tag`、`deploy`
- 未触碰：`main`、`promo/mcp-directory-submission`、`audit/remote-mcp-write-idempotency`、`audit/remote-write-ack-outbox`、`audit/remote-write-ack-outbox-gate-hardening`、`audit/remote-write-ack-outbox-session-gate`

## 14. 验收自检

| 完成标准 | 结论 |
|---|---|
| `prepareForSignOut` 的 await 窗口无法被 drain 绕过 | ✅ A：3 次 drain，0 新 HTTP |
| Rotation 期间 `hello_ok` 不会解除 session transition 暂停 | ✅ B：真实重连握手，`handshake did not resume sending` |
| 所有手动 drain 都无法自行恢复生命周期暂停 | ✅ C-1…C-8 |
| 正常重新登录与正常握手可以恢复 ACK | ✅ D：2 条发完 |
| 新进程启动行为没有回归 | ✅ E：不继承旧暂停，补发 1 条 |
| Outbox 数据不变量全部保持 | ✅ 行级快照 |
| A–E 测试全部通过 | ✅ 12/12 |
| 全量测试、类型检查、构建通过 | ✅ 退出码全 0 |
| 报告与实际 Git 状态一致 | ✅ §13（已提交并推送，双端 SHA 见 §0 与 §13） |

**最终结论：PASS。**

（§11.2 三项是「已实现未独立测试」，已在报告内单独列出，未计入 PASS 的证明；§11.3 四项是能力边界，已写明。）
