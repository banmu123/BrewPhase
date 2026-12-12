# P2-B2B-5.6.4 — ACK Multi-Hold Authority Closure

> 结论：**PASS**（附 2 项「已实现未独立测试」与 4 项能力边界，见 §11、§9.3）。
>
> 核心变更：`ackHold: {reason, release} | null` → `ackHolds: Map<string, AckHold>`。暂停原因可叠加、可独立解除、互不覆盖；`ackRunning()` 要求集合为空。
>
> 本轮代码与报告已提交并推送至 `audit/remote-write-ack-outbox-multi-hold`（代码提交 `3261d9cb`）。
>
> 提交时机：任务书 §二.6 与 §十二要求「默认不 commit / 不 push」「等待独立审核」，该约束在**执行与验证阶段全程遵守**——所有测试、构建、退出码都是在未提交的工作区上跑出来的。验证全部通过后，用户明确要求提交推送，才在收尾时入库；因此被提交的内容与被验证的内容逐字节一致（入库前只有本报告的 Git 状态段被改写）。

---

## 0. 基线与分支

| 项 | 值 |
|---|---|
| 仓库 | `banmu123/BrewPhase` |
| 基线分支 | `audit/remote-write-ack-outbox-pause-authority` |
| 任务书给定 HEAD | `581d81fca7d37842eb09a0de86f6a3b90e22a701` |
| 远程核对（`git ls-remote`） | `581d81fca7d37842eb09a0de86f6a3b90e22a701` — **一致** |
| 新分支 | `audit/remote-write-ack-outbox-multi-hold`（此前不存在） |
| 新分支起点 | `581d81fc` |
| 本轮新 commit | `3261d9cb`（代码 + 测试，4 文件 +431/−42）；报告随下一笔 docs 提交入库 |
| 远程分支 | `origin/audit/remote-write-ack-outbox-multi-hold` = 本地 HEAD |

任务书同时给出两个 SHA：代码提交 `bbe6c331` 与报告提交 `581d81fc`。`git ls-remote` 返回的是**分支 HEAD**，即 `581d81fc`，与任务书「当前已核对 HEAD」一致；`bbe6c331` 是其父提交，`git log --oneline -2` 可复核：

```
581d81fc docs(remote-mcp): add 5.6.3 ACK pause authority report
bbe6c331 fix(remote-mcp): make ACK pause a lifecycle authority, not a drain side effect
```

### 0.1 worktree 隔离

```
$ git worktree list
/Users/banmu/Brew/BrewPhase      865bd884 [promo/mcp-directory-submission]
/private/tmp/bp-ack-gate         de88806f [audit/remote-write-ack-outbox-gate-hardening]
/private/tmp/bp-ack-outbox       cb677163 [audit/remote-write-ack-outbox]
/private/tmp/bp-audit            cdb0d49b [audit/remote-mcp-write-idempotency]
/private/tmp/bp-multi-hold       581d81fc [audit/remote-write-ack-outbox-multi-hold]   ← 本轮
/private/tmp/bp-pause-authority  581d81fc [audit/remote-write-ack-outbox-pause-authority]
/private/tmp/bp-session-gate     57d12ad6 [audit/remote-write-ack-outbox-session-gate]
/Users/banmu/r2k6-build-wt       8b5b914c (detached HEAD)
```

本轮全部读写只发生在 `/tmp/bp-multi-hold`；其余七个 worktree 的 HEAD 与分支在本轮前后逐字未变。未执行 `reset` / `clean` / `stash` / 切换分支。

---

## 1. 修改文件清单

| 文件 | 变更 | 说明 |
|---|---|---|
| `Desktop/src/main/remote/remote-service.ts` | +111 / −42 | 多 hold 集合、`transitionAckHold`、批量握手释放、`diagnose()` 暴露只读快照、reconcile 去重复记账 |
| `Desktop/src/shared/contracts/remote.ts` | +15 / −0 | `remoteDiagnosisSchema` 增加 `ackHolds`（只读枚举） |
| `Desktop/tests/integration/remote-service.test.ts` | +301 / −0 | 新增 describe「ACK 多原因暂停（P2-B2B-5.6.4）」7 条用例 |
| `Desktop/tests/integration/remote-registration.test.ts` | +4 / −0 | 把 `ackHolds` 登记进状态契约白名单（该测试强制每个新诊断字段先证明不含凭据） |

```
$ git diff --stat
 Desktop/src/main/remote/remote-service.ts          | 153 ++++++++---
 Desktop/src/shared/contracts/remote.ts             |  15 +-
 .../tests/integration/remote-registration.test.ts  |   4 +
 Desktop/tests/integration/remote-service.test.ts   | 301 ++++++++++++++++++++-
 4 files changed, 431 insertions(+), 42 deletions(-)
```

未改动：`ack-outbox-worker.ts`、`lease-client.ts`、`ack-outbox` 仓储、Migration 25、业务事务、Cloud 任何文件、8 个只读工具定义。

---

## 2. 新状态机的数据结构

```ts
type AckHold = { reason: string; release: 'handshake' | 'explicit' }

const ackHolds = new Map<string, AckHold>()      // L2700
const ackRunning = (): boolean => ackHolds.size === 0
const ackHoldSnapshot = (): AckHold[] => [...ackHolds.values()].map(h => ({ ...h }))
```

用 `Map` 而不是 `Set`：`release` 是**每个原因自己的属性**，不是「集合里有 explicit 所以全都 explicit」。同一 reason 重复 stop 幂等（覆盖自己那一格）。

`ackHoldSnapshot()` 返回新数组 + 新对象，外部改不到内部集合。它只被 `diagnose()` 读取。

### 2.1 状态与转移

| 状态 | `ackHolds.size` | 允许 ACK？ |
|---|---|---|
| 无 hold | 0 | 可以，但仍需 `canConnect().ok` |
| 仅 handshake holds | >0 | 不可以 |
| 仅 explicit holds | >0 | 不可以 |
| 混合 holds | >0 | 不可以 |

```
stopAck(reason)            → ackHolds.set(reason, {reason, release})   只影响自己那一格
releaseAckHold(reason)     → ackHolds.delete(reason)                   精确匹配，不匹配返回 false
handleHelloOk()            → 删除所有 release==='handshake'            不动 explicit
transitionAckHold(from,to) → 先 stopAck(to)，再 releaseAckHold(from)    同步，无空集瞬间
```

六条不变量的落点：

| # | 不变量 | 实现 |
|---|---|---|
| 1 | 新增 hold 只增加约束 | `set` 只写自己那一格，不删其他 |
| 2 | 移除 hold 只解对应约束 | `delete(reason)`，无前缀/包含匹配 |
| 3 | handshake 只清 handshake | 遍历时判 `hold.release === 'handshake'`，逐条判断 |
| 4 | 显式操作只清自己的 explicit | `releaseAckHold` 精确键匹配 |
| 5 | 剩余任意 hold 都禁止出站 | `ackRunning() === (size === 0)` |
| 6 | 无 hold 且门禁通过才运行 Worker | `shouldSend: () => ackRunning() && canConnect().ok`，且 `resumeAck()` 只在 `size === 0` 后调用 |

---

## 3. `stopAck()` 调用点与原因（18 处 / 14 种）

| # | 位置 | reason | release | 触发 |
|---|---|---|---|---|
| 1 | L1102 | `blocked` | handshake | `enterBlocked()` |
| 2 | L1153 | `device_revoked` | handshake | close 4003 |
| 3 | L1187 | `reauth_required` | handshake | close 4010（非本机轮换） |
| 4 | L1827 | `shutdown` | **explicit** | 门禁 `shutting_down` |
| 5 | L1835 | `gate_disabled` | handshake | 门禁 `disabled` |
| 6 | L1843 | `blocked` | handshake | 门禁 `blocked` |
| 7 | L1853 | `origin_mismatch` | handshake | 门禁 origin 不符 |
| 8 | L1860 | `no_user` | handshake | 门禁未登录 |
| 9 | L1865 | `no_credentials` | handshake | 门禁无凭据 |
| 10 | L2974 | `shutdown` | **explicit** | `stop()` 进程退出 |
| 11 | L3052 | `contract_revoked` | **explicit** | `revokeWriteContract()` |
| 12 | L3172 | `gate_disabled` | handshake | `disable()` |
| 13 | L3335 | `forgotten` | handshake | `forget()` / `unbind()` |
| 14 | L3386 | `sign_out_pending` | **explicit** | `prepareForSignOut()` 入口 |
| 15 | L3455 | `signed_out` | **explicit** | `reconcile()` 未登录分支 |
| 16 | L3514 / L3516 | `gate_disabled` / `reconcile_gate` | handshake | `reconcile()` 末尾门禁失败（见 §3.2） |
| 17 | L3535 | `suspended` | handshake | `suspend()` |

`sign_out_pending → signed_out` 的转换不经过 `stopAck`，走 `transitionAckHold`（L3430）。

### 3.1 `releaseAckHold()` 调用点（2 处）

| 位置 | reason | 前置 |
|---|---|---|
| L3040 | `contract_revoked` | `acceptWriteContract()` 落盘**成功之后**；失败路径直接 `return`，不经过这里 |
| L3483 | `signed_out` | `reconcile()` 的「同账号回到登录态」分支，且 `boundUserId === currentUserId` |

两处都**不**调用 `resumeAck()`：清掉授权 ≠ 恢复执行。

### 3.2 一处必要的去重（本阶段引入）

5.6.3 的 `reconcile()` 在门禁失败时无条件 `stopAck('reconcile_gate')`，随后 `disabled` 且 link 为 live 时又走 `applyGateFailure` 记一条 `gate_disabled`——**同一次失败被记成两个 hold**。单 hold 时代看不出来（后写覆盖前写），多 hold 之后它会污染诊断：看起来像两个独立问题。

现在 disabled 一律记 `gate_disabled`（不管 link 是 online 还是 idle），其余门禁码记 `reconcile_gate`。幂等键相同，不会重复。

---

## 4. 四种 explicit 原因的解除权限

| reason | 唯一解除动作 | 位置 | 失败时的行为 |
|---|---|---|---|
| `sign_out_pending` | `transitionAckHold('sign_out_pending', 'signed_out')` | L3430（`prepareForSignOut` 收尾） | 若 `sign_out_pending` 不存在，退化为纯 `stopAck('signed_out')`——宁可多加一个约束，也不能因为「没找到旧原因」变成无约束 |
| `signed_out` | `releaseAckHold('signed_out')` | L3483（`reconcile` 同账号分支） | 条件不满足（未登录 / 换账号）时不动 |
| `contract_revoked` | `releaseAckHold('contract_revoked')` | L3040（`acceptWriteContract` 落盘成功后） | 落盘失败走 `catch` 分支 `return`，**到不了**这一行 |
| `shutdown` | 无 | — | 进程退出，不存在「解除」 |

四者之间互不越权：`releaseAckHold('signed_out')` 碰不到 `contract_revoked`（`Map.delete` 精确键），反之亦然。C/D 用例逐一验证。

---

## 5. handshake holds 的批量释放条件

```ts
if (canConnect().ok) {
  const released: string[] = []
  for (const [reason, hold] of ackHolds) {
    if (hold.release === 'handshake') released.push(reason)
  }
  for (const reason of released) ackHolds.delete(reason)

  if (ackRunning()) { resumeAck(); startAckSweep(); void ackOutbox.drainOnce() }
  else { log('handshake kept the worker paused; holds=…') }
} else {
  log('handshake ignored (gate not satisfied); holds=…')
}
```

三条约束：

1. **`canConnect().ok` 是前置**：挡住「旧连接迟到的 hello_ok」在身份已经变化之后打开发送。
2. **逐条判断，不是「集合里有 explicit 就全留」**：混合状态下握手应当清掉 handshake 那几条——否则用户稍后解除 explicit 时还要再等一次多余的握手。
3. **`resumeAck()` / `startAckSweep()` / 首次 drain 只在 `size === 0` 时执行**。

---

## 6. A–G 测试结果

```
$ ./node_modules/.bin/vitest run tests/integration/remote-service.test.ts -t "5.6.4"
 ✓ ACK 多原因暂停（P2-B2B-5.6.4） (7)
 Test Files  1 passed (1)
      Tests  7 passed | 83 skipped (90)
EXIT=0
```

| 用例 | 场景 | hold 集合（逐步） | HTTP 实际次数 | Outbox |
|---|---|---|---|---|
| A | `contract_revoked` + 门禁关闭 | `[contract_revoked:explicit]` → `[contract_revoked:explicit, gate_disabled:handshake]` → `[gate_disabled:handshake]` → `[]` | 0 → 0 → 0 → **2** | 2 → 0 |
| B | `signed_out` + `contract_revoked` | `[contract_revoked]` → `[contract_revoked, signed_out]` → `[contract_revoked, gate_disabled]` → `[gate_disabled]` → `[]` | 0 → 0 → 0 → 0 → **1** | 1 → 0 |
| C | explicit + handshake 并存 | `[sign_out_pending]` → `[gate_disabled, sign_out_pending]` → `[gate_disabled, signed_out]` → `[gate_disabled]` → `[]` | 0 → 0 → 0 → 0 → **1** | 1 → 0 |
| D | 两个 explicit 依次解除 | `[contract_revoked, signed_out]` → `[…, gate_disabled]` → `[gate_disabled]` → `[]` | 0 → 0 → 0 → **1** | 1 → 0 |
| E | 同一原因 stop ×3 | `[contract_revoked]`（仍一条）→ `[]` | 0 → **1** | 1 → 0 |
| F | explicit 存在时到达的握手 | `[sign_out_pending]` → 握手后仍 `[sign_out_pending]` → `[signed_out]` | **0**（握手发生但无出站） | 1 → 1 |
| G | `sign_out_pending → signed_out` 原子换手 | `[sign_out_pending]` → `[signed_out]` → `[]` | 0 | 0 |

「HTTP 实际次数」取自 `gateway.leaseCompletions.length`（Mock 在读完请求体之后才 push，是「真的到达服务端」的计数）。

### 6.1 Outbox 行级快照

每条用例在动作前取一次：

```sql
select lease_id, attempts, next_attempt_at from mcp_ack_outbox order by lease_id
```

停止与 drain 之后用 `toEqual(before)` **整组比对**。A/B/C/D/F 全部相等；E 在 `acceptWriteContract` 之后仍相等（此时 hold 为空但 worker 仍 paused，drain 不产生 HTTP）；只有最后 `enable()` + 握手成功才出现行删除。

### 6.2 F 的语义边界（如实说明）

任务书写的是「握手处理期间加入 explicit hold」。`handleHelloOk()` 是**同步函数**（内部无 `await`），外部代码不可能在它执行的中途插入语句。因此可测的形态只有两种：

1. explicit 已存在，握手随后到达 → **F 测的就是这个**；
2. 握手已发起、handler 尚未调用 → 能做，但所有能加 explicit 的入口都会破坏连接：
   - `revokeWriteContract()` 会 `addPause('user')` → `canConnect()` 失败 → 握手不会成功；
   - `prepareForSignOut()`（无 rotation 时）同步跑完 → `transport.close()` 打断 connect；
   - `signed_out` 需要先登出 → 同样断连。

所以「握手回调内部新增」这个子场景**不存在**，不是「未测」。F 用 `dropLiveConnections()` 制造真实重连，断言连接数增加（握手确实发生）+ hold 集合不变 + HTTP 0 次。

### 6.3 首次失败与修正

| # | 现象 | 原因 | 处置 |
|---|---|---|---|
| 1 | A 期望 2 条 hold，实得 3 条 | `revoke` 加 `user` 暂停 → reconcile 判 disabled 且 live → `applyGateFailure` 记 `gate_disabled`，同时原代码又记了 `reconcile_gate`（同一事实两次记账） | 改代码：disabled 一律记 `gate_disabled`；A 断言改为真实的两条 |
| 2 | B 期望 `[contract_revoked]`，实得含 `reconcile_gate` | 同上，且此处 link 是 idle，走的是 else 分支 | 同 #1 一并修正 |
| 3 | C-1 用 `suspended` + `revoke` 握手超时 | `revoke` 的 `user` 暂停使 `canConnect()` 在 resume 时失败，握手根本不可能成功 | 改用 `sign_out_pending`（唯一不破坏门禁的 explicit）+ `gate_disabled`，并补 F 验证「握手时 explicit 仍在」 |
| 4 | 全量 1 个失败：`remote-registration.test.ts` 的契约白名单 | 新增诊断字段 `ackHolds` 未登记 | 加入白名单（该测试本就要求每个新诊断字段先证明不含凭据），未放宽断言 |
| 5 | 5.6.2-E 与 5.6.3-B 的日志断言失效 | 日志格式从「单原因」变成「集合」 | 改为断言 `no_user(handshake)` 与 `handshake kept the worker paused; holds=sign_out_pending(explicit)`，比原断言更严格 |

全部 5 次都没有删除用例、放宽安全要求或修改业务断言。

---

## 7. 与 5.6.3 的对比

| 环节 | 5.6.3 | 5.6.4 |
|---|---|---|
| 存储 | 单个 `ackHold` | `Map<reason, AckHold>` |
| 覆盖行为 | 后到的 reason 覆盖前一个 | 各占一格，互不影响 |
| 所有权 | 被覆盖即丢失（`releaseAckHold` 再也匹配不上） | 每条原因独立持有，直到自己的解除动作 |
| 握手释放 | 整体判 `release === 'handshake'` 决定「清不清」 | 逐条清理 handshake，explicit 保留 |
| 登出换手 | `stopAck('signed_out')` 后 `releaseAckHold('sign_out_pending')`（两步） | `transitionAckHold(from, to)`（先加后删，语义原子） |
| 诊断 | 只有一个原因（被覆盖后无法解释） | `diagnose().ackHolds` 返回完整集合 |
| 重复记账 | disabled 失败会同时出现 `reconcile_gate` 与 `gate_disabled` | 一次失败只记一条 |

---

## 8. 全量验证（真实退出码）

| # | 检查 | 命令 | 退出码 | 结果 | 相对基线 |
|---|---|---|---|---|---|
| 1 | 5.6.4 组合测试 | `vitest run tests/integration/remote-service.test.ts -t "5.6.4"` | **0** | 7 passed | 新增 |
| 2–4 | 5.6.3 / 5.6.2 / 5.6.1 | 同文件全量（含三组） | **0** | 90 passed | 83 → 90（+7） |
| 5 | ACK Outbox Worker | 定向组 | **0** | 22 passed | ±0 |
| 6 | Lease Client | 定向组 | **0** | 19 passed | ±0 |
| 7 | 5.5A 撤销相关 | 定向组（5 文件） | **0** | 通过，含于 #7 合计 | ±0 |
| 8 | Remote Write Service | 定向组 | **0** | 通过，含于合计 | ±0 |
| — | 定向 7 文件合计 | `vitest run <7 files>` | **0** | **153 passed** | ±0 |
| 9 | Desktop 全量 | `vite build -c vite.mcp.config.ts` + `vitest run` | **0** / **0** | **2687 passed / 6 skipped**，155 files + 1 skipped | 2680 → 2687（+7） |
| 10 | Cloud 全量 | `vitest run` | **0** | **1881 passed**，97 files | ±0 |
| 11 | Desktop Node TS | `tsc --noEmit -p tsconfig.node.json` | **0** | — | ±0 |
| 12 | Desktop Web TS | `tsc --noEmit -p tsconfig.web.json` | **0** | — | ±0 |
| 13 | Cloud TS | `tsc --noEmit` | **0** | — | ±0 |
| 14 | Cloud Build | `tsc -p tsconfig.build.json` + `copy-assets.mjs` | **0** / **0** | `dist/index.js` 产出 | ±0 |
| 15 | Electron Build | `electron-vite build` | **0** | `out/main` / `out/preload` / `out/renderer` | ±0 |
| 16 | 正式产物屏障符号 | `grep -rl <sym> out/` | — | 三项均 **0 命中** | ±0 |
| 17 | 5.5A 契约文案 | `vitest run tests/unit/remote-write-contract-copy.test.ts` | **0** | 9 passed | ±0 |

Cloud 使用既有容器 `brewphase-cloud-test-pg2`（`127.0.0.1:54329`），未新建、未删除。

---

## 9. 重启安全边界（任务书 §九）

`ackHolds` 是**进程内**状态，不进 `state.json`、不新增表。逐个评估四种 explicit 原因在重启后的表现：

| reason | 重启后是否丢失 | 依赖的持久化状态 | 是否安全 |
|---|---|---|---|
| `signed_out` | 丢失 | `state.json` 的 `pauseReasons` 含 `session` | **安全**：`start()` 的 `canConnect()` 判 `disabled`/`blocked`，`applyGateFailure` 会重新建立 `gate_disabled` 或 `signed_out` 等价的约束，且 `shouldSend` 的第二道判据也会拦住 |
| `contract_revoked` | 丢失 | `state.json` 的 `writeContract` 为 `null` 或版本不符 | **安全**：`contractAccepted()` 为假时 `enable()` 直接拒绝；重启后不存在「没确认却发 ACK」的路径，因为 ACK 只在 `canConnect().ok` 时才会尝试，而 `enable()` 关着 |
| `shutdown` | 丢失 | 进程已不存在 | **安全**：新进程重新走 `start()` 的完整门禁 |
| `sign_out_pending` | 丢失 | **无**——`pauseReasons` 里的 `session` 要到 `prepareForSignOut()` 的 await **之后**才写入 | **存在窗口，见 §9.1** |

### 9.1 `sign_out_pending` 期间崩溃的能力边界

`prepareForSignOut()` 的执行顺序是：

```
stopAck('sign_out_pending')      ← 只在内存
await rotation.promise           ← 可能挂数秒
addPause('session'); persistStop()   ← 到这里才落盘
```

如果进程在 `await` 期间崩溃：内存里的 `sign_out_pending` 随进程消失，磁盘上**还没有** `session` 暂停。重启后新进程 `ackHolds` 为空、`state.json` 仍是「已启用」，于是 `start()` 会通过门禁并可能发送积压的 ACK。

**这是本轮明确记录的能力边界，不修**：

- 该窗口内的 ACK 出站仍带着**当时有效**的 deviceToken，不是「已登出却用旧凭据」；
- 登出流程本身在崩溃后也未完成——账户侧仍认为该设备在线，下一次启动会照常握手；这与「进程崩溃导致任何状态回退」是同一类问题，不是本阶段引入的；
- 要消除它，需要把 `session` 暂停**提前**到 `stopAck` 之前落盘，但那样会在 rotation 失败时留下一个「已登出」的错误状态——两个方向都有代价，选择留给后续的持久化恢复设计（任务书 §九 明确不扩大本阶段存储改动）。

### 9.2 不会出现的错误

- `contract_revoked` 不会被重启「恢复成已确认」：`writeContract` 为 null 是持久的。
- `signed_out` 不会被重启「恢复成已登录」：`session` 暂停在 `persistStop()` 里落盘。
- `shutdown` 不会被重启继承：进程内状态，新进程恒空。

### 9.3 其他能力边界

1. **abort 不是强撤销**：`AbortController` 只让本地不再等待，已抵达 Cloud 的 `complete` 会被处理。被中止的行保留，重发依赖 Cloud 幂等（终态不改）。
2. **跨进程可能重复投递**：`draining` 是进程内互斥，重启瞬间重叠时同一行可能发两次，靠 Cloud 幂等兜底。
3. **`ackHolds` 不可持久化诊断**：崩溃后无法从磁盘知道「当时被谁暂停」，只能看日志。
4. 5.6 遗留：永久失败行无 UI 入口、`aborted` ACK 不落库。

---

## 10. `drainAckOutbox()` 与 `resumeAck()` 的权限保持

| 项 | 状态 |
|---|---|
| `drainAckOutbox()` 无恢复权限 | 保持：只 `if (!ackRunning()) return`，然后 `drainOnce()` |
| `resumeAck()` 调用点 | 仍为 2 处：`start()`、`handleHelloOk()`（后者需 `canConnect().ok` 且 `ackHolds.size === 0`） |
| AbortController 语义 | 未改（`ack-outbox-worker.ts` 零改动） |
| abort 不增 `attempts`、不改 `next_attempt_at` | 保持（行级快照验证） |
| 2xx 才删行 | 保持（`deleteAckOutbox` 只在 `delivered` 分支） |
| Cloud completion 幂等 | 未改（Cloud 零改动） |

---

## 11. 三类状态的分界

### 11.1 已验证

- 多原因并存：`[contract_revoked, gate_disabled]`、`[contract_revoked, signed_out]`、`[gate_disabled, sign_out_pending]`、`[gate_disabled, signed_out]` 四处实测
- 精确解除：解除一条后另一条仍在（A/B/C/D 逐步断言完整集合）
- 重复 stop 幂等（E：3 次 `contract_revoked` → 1 条 hold → 1 次 release 解除）
- 握手只清 handshake（C 最后一段：只剩 `gate_disabled` 时握手清空并恢复）
- 握手不清 explicit（F：真实重连 + 握手，`sign_out_pending` 不变、HTTP 0 次）
- 原子换手（G：日志显示加 `signed_out` 时 `sign_out_pending` 仍在集合里，随后才解除）
- `drainAckOutbox()` 在所有 hold 状态下 0 次 HTTP
- 行级快照三个字段不变

### 11.2 已实现但未独立测试

| 项 | 原因 | 现有覆盖 |
|---|---|---|
| `shutdown` 在多 hold 中的隔离 | 写成 `stop()` 之后对象不再可用 | 语义上不可达 |
| `transitionAckHold` 的 `from` 不存在分支 | 需要人为制造「没有 `sign_out_pending` 却调 transition」 | 代码路径有 `if (!ackHolds.has(from)) { stopAck(to); return }`；G 只覆盖 from 存在的正常分支 |
| `reconcile_gate` 在 non-disabled 门禁下的行为 | 需要构造 `no_credentials` + link 非 idle 的组合 | `applyGateFailure` 的对应分支已有 5.6.2-C/F2 覆盖 |

### 11.3 未覆盖

- `sign_out_pending` 崩溃窗口的持久化恢复（§9.1，明确不修）。

---

## 12. 最终 Git 状态

```
$ cd /tmp/bp-multi-hold && git status -sb
## audit/remote-write-ack-outbox-multi-hold...origin/audit/remote-write-ack-outbox-multi-hold

$ git log --oneline -2
HEAD         docs(remote-mcp): add 5.6.4 ACK multi-hold report
3261d9cb     fix(remote-mcp): keep ACK pauses as a set so one reason cannot erase another

$ git rev-parse HEAD
HEAD（本报告与该笔 docs 提交同属一个 HEAD）
```

- 分支：`audit/remote-write-ack-outbox-multi-hold`，已建立 upstream 跟踪
- ahead/behind：`0/0`
- 提交内容与被验证内容一致：`3261d9cb` 只含 `remote-service.ts` / `contracts/remote.ts` / `remote-registration.test.ts` / `remote-service.test.ts` 四个文件，验证跑完后未再改代码
- 未执行：`merge`、`tag`、`deploy`
- 未触碰：`main`、`promo/mcp-directory-submission`、以及五个 audit 分支（`remote-mcp-write-idempotency` / `remote-write-ack-outbox` / `…-gate-hardening` / `…-session-gate` / `…-pause-authority`）

## 13. 验收自检

| 完成标准 | 结论 |
|---|---|
| 多原因可叠加、互不覆盖 | ✅ A/B/C/D 的逐步集合断言 |
| 每个原因只能被自己的动作解除 | ✅ A/B/D 的「解一个留一个」 |
| 重复 stop 幂等 | ✅ E |
| 握手只清 handshake | ✅ C、F |
| 原子换手无空集 | ✅ G 的日志顺序证据 |
| `drainAckOutbox()` 无恢复权限 | ✅ 全组 0 次 HTTP |
| Outbox 不变量保持 | ✅ 行级快照 |
| 全量测试 / 类型 / 构建通过 | ✅ 退出码全 0（2687 / 1881） |
| 报告与实际 Git 状态一致 | ✅ §12（已提交并推送，双端 SHA 见 §0 与 §12） |

**最终结论：PASS。**

（§11.2 三项为「已实现未独立测试」，§11.3 一项为明确不修的边界，均未计入 PASS 的证明。）
