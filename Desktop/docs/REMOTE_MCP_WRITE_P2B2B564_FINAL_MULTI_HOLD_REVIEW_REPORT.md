# P2-B2B-5.6.4-Final — Multi-Hold 独立终审与提交收口

> 结论：**PASS**（1 项 P1 已在提交前修复并补测；2 项 P2 记录不修，见 §8）。
>
> 审查方式：逐调用点反向检索，不以「测试通过」代替所有权检查。

---

## 0. 基线与状态勘误（先纠正一个前提）

任务书写的基线是 `581d81fc`，并描述「当前未提交的 P2-B2B-5.6.4 改动」。开工核对后发现实际状态已推进：

```
$ cd /tmp/bp-multi-hold && git status -sb
## audit/remote-write-ack-outbox-multi-hold...origin/audit/remote-write-ack-outbox-multi-hold
?? cloud/node_modules

$ git log --oneline -3
5de6f4e6 docs(remote-mcp): add 5.6.4 ACK multi-hold report
3261d9cb fix(remote-mcp): keep ACK pauses as a set so one reason cannot erase another
581d81fc docs(remote-mcp): add 5.6.3 ACK pause authority report

$ git ls-remote origin refs/heads/audit/remote-write-ack-outbox-multi-hold
5de6f4e60908439f8c789152027057c9c82ca0c9
```

即：5.6.4 的主体改动（`3261d9cb`）与报告（`5de6f4e6`）**已经提交并推送**，工作区干净（除测试用符号链接）。所以本次终审的**实际起点是 `5de6f4e6`**，不是 `581d81fc`；`git diff` 为空，没有「未提交 diff」可审——审查对象改为该分支上已存在的代码。

这一条必须写在最前面，否则报告会变成「把已推送的代码描述成待提交」或反之。

| 项 | 值 |
|---|---|
| 任务书基线 | `581d81fc` |
| 终审实际起点 | `5de6f4e6`（= `origin/…-multi-hold`） |
| 本轮新增 commit | `8b097adb` |
| 分支 | `audit/remote-write-ack-outbox-multi-hold` |

---

## 1. 逐调用点：reason 的创建者、释放者、类型

`stopAck()` 共 18 个调用点、14 种 reason；`releaseAckHold()` 2 处；`transitionAckHold()` 1 处。

| reason | 类型 | 创建点 | 释放点 | 可释放性 |
|---|---|---|---|---|
| `blocked` | handshake | `enterBlocked()` L1102；`applyGateFailure('blocked')` L1843 | `handleHelloOk()`（清 handshake） | 重新授权/重新配对后握手 |
| `device_revoked` | handshake | close 4003 L1153 | 同上 | 重新配对后握手 |
| `reauth_required` | handshake | close 4010（非本机轮换）L1187 | 同上 | 重新配对后握手 |
| `shutdown` | **explicit** | `applyGateFailure('shutting_down')` L1827；`stop()` L2979 | 无 | 进程退出，语义上不需要 |
| `gate_disabled` | handshake | `applyGateFailure('disabled')` L1835；`disable()` L3177；`reconcile` 判 disabled L3519 | `handleHelloOk()` | `enable()` 后握手 |
| `origin_mismatch` | handshake | `applyGateFailure` L1853 | 同上 | 重新配对后握手 |
| `no_user` | handshake | `applyGateFailure` L1860 | 同上 | 登录后握手 |
| `no_credentials` | handshake | `applyGateFailure` L1865 | 同上 | 重新配对后握手 |
| `contract_revoked` | **explicit** | `revokeWriteContract()` L3057 | `releaseAckHold('contract_revoked')` L3045 | **仅** `acceptWriteContract()` 持久化成功后 |
| `forgotten` | handshake | `forget()` / `unbind()` L3340 | `handleHelloOk()` | 重新配对后握手 |
| `sign_out_pending` | **explicit** | `prepareForSignOut()` 入口 L3391 | `transitionAckHold` → `signed_out` L3435 | 仅本次登出收尾 |
| `signed_out` | **explicit** | `reconcile` 未登录 L3460；`transitionAckHold` 收尾 L3435 | `releaseAckHold('signed_out')` L3488 | **仅** `reconcile` 同账号分支 |
| `reconcile_gate` | handshake | `reconcile` 非 disabled 门禁失败 L3521 | `handleHelloOk()` | 门禁修复后握手 |
| `suspended` | handshake | `suspend()` L3540 | `handleHelloOk()` | 唤醒后握手 |

### 1.1 是否存在「创建后无法释放」的路径

| reason | 判断 |
|---|---|
| 四种 explicit | 都有明确释放点，或按设计不需要（`shutdown`） |
| 十种 handshake | 都由 `handleHelloOk()` 统一释放；但前提是**门禁能修好**。若 `origin_mismatch` 用户永不重新配对，hold 会永久存在——这是**预期**：在一种「身份不可用」的状态下继续发 ACK 才是缺陷 |
| `reconcile_gate` | 只记非 disabled 的门禁码。`no_user`/`no_credentials`/`blocked` 这些条件的修复必然伴随一次成功握手，所以可释放 |

### 1.2 是否存在被误释放的可能

`releaseAckHold()` 用 `Map.delete(reason)`：精确键，无前缀、无包含、无大小写归一。`releaseAckHold('signed_out')` 碰不到 `sign_out_pending`，也碰不到 `contract_revoked`。B/D 用例逐步断言「解一条、留一条」验证了这一点。

---

## 2. 相同 reason 的所有权审查（任务书 §2.1 的核心问题）

问题：`reason` 作 Map key，重复 `stopAck` 会合并为一条。**同一 reason 是否真的代表同一个逻辑暂停条件？** 如果多个独立调用方各自「拥有」一次暂停权，那一次 `delete` 会提前释放全部。

逐个核对多入口的 reason：

| reason | 多入口 | 是否同一逻辑条件 | 判据 |
|---|---|---|---|
| `blocked` | `enterBlocked()`（换账号 / 需重授权）、`applyGateFailure('blocked')`（`canConnect` 返回 blocked） | **是** | 后者的 `blocked` 只由 `needsReauth` 产生，而 `needsReauth` 正是 `enterBlocked()` 设的。两者是同一条件的「设置点」与「观测点」 |
| `gate_disabled` | `disable()`（用户关闭）、`applyGateFailure('disabled')`（门禁判关闭）、`reconcile` 判 disabled | **是** | 三者都是 `accessEnabled() === false` 的不同观测点。用户连点两次「关闭」不是两个独立需求 |
| `shutdown` | `applyGateFailure('shutting_down')`、`stop()` | **是** | 都是 `shuttingDown === true` 的观测点 |
| `signed_out` | `reconcile` 未登录、`prepareForSignOut` 收尾（经 transition） | **是** | 都是「当前没有登录用户」。后者是前者的更早观测点 |

其余 10 种都是单入口或单一条逻辑链。

**结论：不存在多所有者。** 不需要 owner key 或引用计数。

这一结论**不是只靠读代码**：I 用例用行为证明了它——`disable()` → `reconcile`（观测到同一个 disabled）→ `disable()` 三次调用后只有一条 `gate_disabled`，且**一次** `enable()` + 握手就清空。如果这里存在多所有者，一次 enable 会让 hold 仍然非零、ACK 发不出去，测试会失败。

```ts
await service.disable()
await service.reconcile()
await service.disable()
expect(holds()).toEqual(['gate_disabled:handshake'])
// …一次 enable + 握手 → 集合为空、outbox 清空
```

---

## 3. `handleHelloOk()` 的释放规则审查

```ts
if (canConnect().ok) {
  const released = [...ackHolds].filter(([, hold]) => hold.release === 'handshake').map(([reason]) => reason)
  for (const reason of released) ackHolds.delete(reason)
  if (ackRunning()) { resumeAck(); startAckSweep(); void ackOutbox.drainOnce() }
  else log('handshake kept the worker paused; holds=…')
} else {
  log('handshake ignored (gate not satisfied); holds=…')
}
```

五点核对：

| 要求 | 结论 |
|---|---|
| 先确认门禁有效，再清理 | ✅ `canConnect().ok` 是最外层条件，失败时一条都不清 |
| 只清 `release === 'handshake'` | ✅ 逐条按自身策略过滤，不是「有 explicit 就全留」 |
| 不清任何 explicit | ✅ F 用例：真实重连 + 握手后 `sign_out_pending` 原样保留 |
| 只有集合为空且门禁通过才恢复 | ✅ `if (ackRunning())` 包住 `resumeAck` / `startAckSweep` / 首次 drain |
| 门禁失败不得误释放 | ✅ else 分支只记日志 |

**真实重连的抵抗力**：F 用 `dropLiveConnections()` 强制断连，客户端走 `handleClose → scheduleReconnect → connect → hello`。断言顺序是先 `connections > before`（证明握手真的发生），再 `holds` 不变、HTTP 0 次。

---

## 4. 生命周期与状态交接

| 检查项 | 结论 |
|---|---|
| `sign_out_pending → signed_out` 先加后删 | ✅ `transitionAckHold` 内部先 `stopAck(to)` 再 `releaseAckHold(from)`；G 用例断言「加 `signed_out` 的那行日志里 `sign_out_pending` 仍在集合」，即加新时旧的必然还在 |
| `signed_out` 只能同账号重登释放 | ✅ 唯一释放点 L3488，位于 `boundUserId === currentUserId && hasPause('session')` 分支内 |
| `contract_revoked` 只能持久化成功后释放 | ✅ 唯一释放点 L3045 在 `try { writeRemoteState } catch { return }` 之后 |
| `shutdown` 符合进程语义 | ✅ 只在 `stop()` 与 `applyGateFailure('shutting_down')`；无释放点（进程结束） |
| `suspend` / `forget` / `reconcile` / `revokeWriteContract` / `prepareForSignOut` 是否遗漏 | ✅ 五者都有 `stopAck`，位置见 §1 |
| `start()` 是否可能绕过 explicit hold | ⚠️ **原实现有缺口，已修复**（§5） |

### 4.1 `start()` 的缺口（本轮唯一 P1）

原代码：

```ts
const gate = canConnect()
if (!gate.ok) { applyGateFailure(gate.code); return }
resumeAck()                    // ← 没有任何 hold 检查
void ackOutbox.drainOnce()
await connect()
```

「新进程 `ackHolds` 恒为空」这个事实成立，但 `start()` **不是唯一能先跑的东西**：生命周期方法可以经 IPC 在 `start()` 之前被调用。

- `disable()` / `revokeWriteContract()` / `prepareSignOut()` 会改 `canConnect()` → start 走 `applyGateFailure` 后 return，不触发缺口；
- **`suspend()` 是唯一不改 `canConnect()` 的一个** → 如果它在 `start()` 之前被调用，`ackHolds` 非空而门禁通过，启动扫描会把 `suspended` 直接踩掉。

修复：

```ts
if (ackRunning()) {
  resumeAck()
  void ackOutbox.drainOnce()
} else {
  log(`[ack-outbox] start skipped sending; holds=${describeHolds()}`)
}
```

**可测性边界（如实说明）**：修复后能构造的场景只有「explicit hold 已存在且门禁失败」——H 用例就是它，证明 start 不会绕过 `contract_revoked`。而「hold 非空 + 门禁通过」在现有入口下**不可达**（能加 explicit 的都会让门禁失败；`suspended` 又会被随后的合法握手正确清除），所以那道守卫的**必要性**无法用测试证明，只能靠场景枚举论证。代码保留它，成本为零，防的是未来新增一个「不改门禁却能加 hold」的入口。

---

## 5. 诊断快照审查

| 要求 | 结论 |
|---|---|
| 返回新数组 | ✅ `[...ackHolds.values()]` |
| 元素是新对象 | ✅ `.map(h => ({ reason: h.reason, release: h.release }))` |
| 外部改不到内部 | ✅ J 用例：`snapshot.push(...)` + 改 `snapshot[0].reason/release` 之后，`holds()` 仍为原值 |
| 不含凭据 | ✅ 只有 `reason: string` 与 `release: 'handshake' \| 'explicit'`；J 用例断言快照序列化后不匹配 `/token\|secret\|private/i` |
| `contracts/remote.ts` 完整 | ✅ `remoteDiagnosisSchema` 增 `ackHolds: z.array(z.object({reason, release: z.enum([...])}))` |
| registration 白名单完整 | ✅ `remote-registration.test.ts` 的 `allowed` 集合已登记 `ackHolds`；该测试遍历全部诊断键，未登记会直接失败 |
| 是否意外暴露内部状态 | 不会：只暴露暂停原因与释放策略，这两者本来就是「为什么 ACK 不发」的答案，且不含任何请求内容或身份凭据 |

---

## 6. ACK 出站安全

| 检查项 | 证据 |
|---|---|
| hold 存在时不发 ACK | A–J 全部：`drainAckOutbox()` 在集合非空时只记日志并 return |
| 暂停不删 Outbox | 行级快照 `toEqual(before)`（A/B/C/D/F） |
| 解除一条不绕过其他 | B/D 逐步断言完整集合 |
| HTTP 次数、行快照与集合一致 | 每组都同时报三个数：集合、`leaseCompletions.length`、行快照 |
| 不改 Cloud 幂等与超时重试 | `ack-outbox-worker.ts`、`lease-client.ts`、Cloud 全部零改动 |

---

## 7. 测试命令、真实退出码、结果

| # | 检查 | 命令 | 退出码 | 结果 |
|---|---|---|---|---|
| 1 | `git diff --check` | `git diff --check` | **0** | 无空白错误（工作区当时为空 diff） |
| 2 | 5.6.4 全部（A–J） | `vitest run tests/integration/remote-service.test.ts -t "5.6.4"` | **0** | **10 passed** |
| 3 | `remote-service.test.ts` 全文件 | `vitest run <file>` | **0** | **93 passed**（前序 90，+3） |
| 4 | 定向 7 文件 | `vitest run <7 files>` | **0** | **153 passed** |
| 5 | Desktop 全量 | `vitest run` | **0** | **2690 passed / 6 skipped**，155 files + 1 skipped（前序 2687，+3） |
| 6 | Cloud 全量 | `vitest run` | **0** | **1881 passed**，97 files |
| 7 | Desktop Node TS | `tsc --noEmit -p tsconfig.node.json` | **0** | — |
| 8 | Desktop Web TS | `tsc --noEmit -p tsconfig.web.json` | **0** | — |
| 9 | Cloud TS | `tsc --noEmit` | **0** | — |
| 10 | Cloud Build | `tsc -p tsconfig.build.json` | **0** | `dist/index.js` |
| 11 | Electron Build | `electron-vite build` | **0** | `out/main` / `out/preload` / `out/renderer` |
| 12 | 正式产物屏障符号 | `grep -rl <sym> out/` | — | 三项均 **0 命中** |
| 13 | 5.5A 契约文案 | `vitest run tests/unit/remote-write-contract-copy.test.ts` | **0** | 9 passed |

以上全部是**本地**执行结果，不是 CI 结果（本仓库的这些检查没有接 CI）。

### 7.1 每组场景的三项说明（任务书 §三 要求）

| 组 | 集合如何变化 | 谁释放哪条 | HTTP | Outbox |
|---|---|---|---|---|
| A | `[contract_revoked]` → 加 `gate_disabled` → 减 `contract_revoked` → 握手清空 | `acceptWriteContract` 解 explicit；握手解 handshake | 0→0→0→2 | 2→2→2→0 |
| B | 4 步，每步只减一条 | 先 reconcile 解 `signed_out`，再 accept 解 `contract_revoked`，最后握手 | 0→0→0→0→1 | 1→0 |
| C | `[sign_out_pending]` → `[gate_disabled, sign_out_pending]` → `[gate_disabled, signed_out]` → `[gate_disabled]` → `[]` | transition 换手；reconcile 解 `signed_out`；握手解 `gate_disabled` | 0→…→1 | 1→0 |
| D | 两个 explicit 依次减，残留即禁止 | 同 B | 0→0→0→1 | 1→0 |
| E | 同 reason 三次 stop 仍一条 | 一次 accept | 0→1 | 1→0 |
| F | `[sign_out_pending]` 握手后不变 | 无（explicit 不受握手影响） | **0** | 1→1 |
| G | `[sign_out_pending]` → `[signed_out]` | transition | 0 | 0 |
| H | `[contract_revoked]` → start 后 `[contract_revoked, gate_disabled]` | 无（启动门禁失败） | **0** | 1→1 |
| I | 三个入口 → 一条 `gate_disabled` | 一次 enable + 握手 | 0→1 | 1→0 |
| J | `[contract_revoked]` 不变（快照被篡改） | 无 | 0 | — |

---

## 8. 修改文件清单与未解决问题

### 8.1 本轮（终审）修改

| 文件 | 变更 |
|---|---|
| `Desktop/src/main/remote/remote-service.ts` | +10 / −5：`start()` 增加 `ackRunning()` 守卫与跳过日志 |
| `Desktop/tests/integration/remote-service.test.ts` | +67：H / I / J 三条审查用例 |

提交 `8b097adb`。

### 8.2 未解决问题

| 级别 | 问题 | 处置 |
|---|---|---|
| P2 | `sign_out_pending` 在 `await rotation.promise` 期间崩溃会丢失该暂停（`session` 尚未落盘） | 记录不修。理由见 5.6.4 报告 §9.1：修复方向（把 `session` 提前落盘）会在轮换失败时留下「已登出」的错误状态，两个方向都有代价；且该窗口内的 ACK 仍带当时有效的 token，不是「已登出却用旧凭据」 |
| P2 | 「hold 非空 + 门禁通过」在现有入口下不可达，`start()` 守卫的必要性无法用测试证明 | 记录。代码保留，防未来新增入口；H 覆盖了可达的另一半 |
| P3 | `ackHolds` 是进程内状态，崩溃后无法从磁盘知道「当时被谁暂停」 | 记录。避免把运行态写进 `state.json` 造成重启后无法解释的暂停；诊断依赖日志 |

---

## 9. 提交与远程状态

```
$ git log --oneline -3
8b097adb fix(remote): guard the startup scan against pre-existing ACK holds
5de6f4e6 docs(remote-mcp): add 5.6.4 ACK multi-hold report
3261d9cb fix(remote-mcp): keep ACK pauses as a set so one reason cannot erase another
```

推送后的双端核对（§11 记录实际输出）。`cloud/node_modules` 是指向既有安装的符号链接，未纳入任何一次提交；`git status --porcelain` 中它是唯一的未跟踪项，属预期。

---

## 10. 提交条件逐条核对

| 条件 | 结论 |
|---|---|
| 多 hold 所有权审查通过 | ✅ §2，I 用例行为验证 |
| 所有 reason 创建与释放路径有明确对应 | ✅ §1 |
| 握手不能释放 explicit hold | ✅ §3，F 用例 |
| 相同 reason 合并不产生提前释放 | ✅ §2，I 用例 |
| A–G 测试通过 | ✅ 10 passed（A–J） |
| TypeScript 与构建通过 | ✅ 五项退出码 0 |
| `git diff --check` 通过 | ✅ 退出码 0 |
| 不含 node_modules 或无关文件 | ✅ 三次提交的文件列表已核对 |

---

## 11. 最终状态

| 项 | 值 |
|---|---|
| 分支 | `audit/remote-write-ack-outbox-multi-hold` |
| 终审起点 | `5de6f4e6` |
| 终审提交 | `8b097adb` |
| 远程 | 推送后与本地 HEAD 一致（`git status -sb` 无 ahead/behind） |
| 结论 | **PASS** |
