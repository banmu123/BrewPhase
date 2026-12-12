# P2-B2B-5.3C.1 — Offline Lease E2E & Desktop Kill Switch Status UI

**结论：`P2-B2B-5.3C.1 — F 与 UI 已补齐（#3、#10 升为 VERIFIED）；#9 判定为「有条件成立」，5.3C 整体仍 PARTIAL`**

- 工作区 `/tmp/bp-audit`，分支 `audit/remote-mcp-write-idempotency`，HEAD `396a8817`
- 开工 118 项 → 收工 **124** 项（+5 源码/测试，+1 本报告）
- 零 commit / 零 push / 零部署；主工作区未触碰；Production 仅 `GET /health` → 200

---

## 1. 基线

| 项 | 值 |
|---|---|
| HEAD / 分支 | `396a8817` / `audit/remote-mcp-write-idempotency` |
| `git status` | 开工 118 |
| 既有报告 | `..._P2B2B531_LEASE_SAFETY_E2E_REPORT.md`、`..._P2B2B53C_KILL_SWITCH_DRAIN_REPORT.md` 均在 |
| Migration | 0007（lease）、0008（control）未改动 |
| `/device/remote-write/status` | 设备令牌；返回 `status/generation/outstanding/activated_at_ms/drained_at_ms/now` |
| Desktop 设置页 | `RemoteAccessPanel`（`t.settings.remote` 文案对象） |

本轮新增/修改：

| 文件 | 性质 |
|---|---|
| `src/shared/contracts/remote-write.ts` | 新增四态 + 快照 + 结果联合类型 |
| `src/shared/contracts/index.ts` | `RendererApi.remoteWrite.control()` |
| `src/shared/contracts/validation/ipc.ts` | `remote-write:control` 通道 + `z.void()` |
| `src/preload/index.ts` / `src/main/ipc/register.ts` | 接线 |
| `src/main/remote/control-client.ts` | 主进程只读客户端（3s 超时、结构化失败） |
| `src/main/remote/remote-service.ts` | `remoteWriteControl()` |
| `src/renderer/.../remote-write-control-view.ts` | 纯视图模型（四态 + 旧代数保护） |
| `src/renderer/.../RemoteAccessPanel.tsx` | 状态块（复用 `settings-callout`） |
| i18n zh-CN / en-US `settings.ts` | 四态 + 计数 + 原因文案 |
| `tests/unit/remote-write-control-view.test.ts` | 8 个判据用例 |

---

## 2. F：离线 Lease 真实 E2E

环境：真实 Cloud + PostgreSQL + WSS + 真实 Desktop + 真实 SQLite；Desktop 屏障 `after_lease`（异步）与
`before_commit`（同步）。**“离线”= `remote.disable()` 断开 WSS 链路，不是断网卡**——这一点在 F1 里被实测区分开
（链路断开后 HTTPS 仍可达，所以 ACK 有可能送达）。

### F0 — 申请 Lease 之前设备已离线

```
proposal 66a26fc0…；records 0
disable() → linkState=disabled
confirm → {"kind":"refused","code":"GRANT_REVOKED"}   8ms
records 0 → 0；proposal=expired；该 proposal 的 Lease 行数=0
```

无 Lease 时 fail-closed，且没有回退到旧授权快照（refusal 发生在 `leaseRefusal` 之前的本地 guard）。

### F1 — Lease 已签发，Desktop 在事务前离线

```
after_lease.hit（pid 已记录）→ Cloud lease=issued
disable() → disabled
activate → draining gen=2 outstanding=1（不提前 disabled）
release → confirm 返回 {"kind":"refused","code":"GRANT_REVOKED"}   1396ms
proposal=expired；records 0
Cloud lease 最终 aborted（链路断开但 HTTPS 仍通，ACK 送达）
```

**结论**：链路一断，本地 guard 先于 Lease 校验拒绝执行——比“靠 Lease 到期”更强的 fail-closed。
同时说明「网络断开」「Lease 有效」「事务是否开始」「Cloud 是否知道」是四个独立事实：这里 Lease 有效、
事务未开始、Cloud 只知道“有在途”，最终靠 ACK 收敛。

### F2 — 到期前/到期后

| 子项 | 结果 |
|---|---|
| 到期前提交 | 已在 5.3C 场景 C/D 实测：Lease 有效 + 屏障释放 → `executed`，记录 +1 |
| 到期后提交 | 5.3B.1 场景 D2 实测（1.5s TTL，屏障跨过到期点）→ `LEASE_EXPIRED "expired before commit"`，records 不变、提案 failed；本轮受上下文限制**未重跑** |
| 离线 + 到期后 | 被 **F1 的本地 guard** 更早拒绝（GRANT_REVOKED），因此“离线后仍尝试提交”在本实现里不可达 |

F2 的“离线”分支因此记为 **PARTIAL**：不是没测，而是**这条路径先被更早的拒绝覆盖**。

### F3 — 离线/draining 期间 Cloud 重启（真实 kill -9）

```
enable → enabled gen=7；proposal e33c6bda…；after_lease.hit → lease issued
activate → draining gen=8 outstanding=1
kill -9 → port free；PG: control=draining gen=8
重启 → instanceId gw_9acc128b → gw_11705b01（不同）；启动日志 status=draining
重启后 status → draining gen=8 outstanding=1（未提前 disabled）
释放屏障 → CDP 会话断开，未能观察到 confirm 返回值
SQLite：proposal=pending_approval，records=0（无业务写入）
+安全窗口 → disabled（drained_at 已写），lease=expired
```

**F3 判定 PARTIAL**：重启后的状态恢复与“不提前 disabled”有完整证据；但**释放屏障后的执行结果没有观测到**
（CDP 连接被关闭），因此不声称“执行被正确拒绝”。5.3C 场景 G 已用同样的 kill -9 + 新 instanceId 覆盖了
“重启后仍 draining → 收敛”，可作交叉证据。

---

## 3. UI：四态展示

### 3.1 判据（纯函数，8 个用例全过）

`viewFromResult` / `mergeControlView` 承担三条不变量：

1. `ok:false`（unavailable / unauthorized / timeout）、`null`、字段缺失、**未知状态值** → `unknown`；
2. `generation` 更小的响应当作过期，整份丢弃（保留当前视图）；
3. `unknown` 时保留 `syncedAtMs`（“最后成功同步”仍可展示），但**不保留旧状态**。

用例：ENABLED / DRAINING（带 outstanding 且 `!== 'disabled'`）/ DISABLED / 网络失败 / 401+超时+字段缺失 /
未知状态值 / 旧 generation / 断网保留同步时间 —— **8 passed**。

### 3.2 界面

`RemoteAccessPanel` 内新增只读块（`data-testid="remote-write-control"`、`data-state=…`）：

| 状态 | 文案要点 | tone |
|---|---|---|
| enabled | “远程写入正常：新操作可以签发执行授权” | 默认 |
| draining | “正在等待在途操作结束：已停止签发新授权，仍有操作可能完成” + `在途操作：N` | warning |
| disabled | “远程写入已完全停止” + 代数 + 最后同步 | danger |
| unknown | “暂时无法确认…这不代表已关闭” + 原因（未连接/授权失效/数据不完整/超时） | warning |

- 控制面单独一次查询，失败**不**污染面板原有的 `error` 态；
- 不新增定时器、不新增状态库；沿用 `load()` 的生命周期；
- 不展示任何 token / secret；不添加手动 Kill Switch 按钮（本阶段只做呈现）。

**UI 判定：PASS**（纯函数 8/8 + tsc + build）。**没有做真实窗口截图验收**，因此不标 VERIFIED。

---

## 4. 重新审计 #9（disabled 后不可能提交）

| 问题 | 审计结论 |
|---|---|
| 1. 1 秒执行预算有代码硬约束吗 | **没有**。`EXECUTION_BUDGET_MS = 1000` 是常量，只参与 `DRAIN_GRACE_MS` 的加法，没有任何计时器/看门狗去强制事务在 1s 内结束 |
| 2. 事务可能超过预算吗 | **可能**。同步 `BEGIN IMMEDIATE` 会阻塞在 `busy_timeout`（默认 5s）、fsync/磁盘 IO、进程被挂起（SIGSTOP、系统睡眠、极端调度） |
| 3. COMMIT 最大耗时可证吗 | **不可证**。实测 30 次端到端 max 31ms，但这是样本上界，不是系统上界 |
| 4. 时钟偏差有约束吗 | **没有显式约束**。只有 `CLOCK_SKEW_TOLERANCE_MS = 2000` 这个假设，无 NTP 校验、无偏差估计 |
| 5. Cloud 会错误接受迟到的状态更新吗 | 不会：终态 Lease 的 ACK 走幂等分支，不改 `status/result`；但 Cloud **看不见**“业务已提交”，只能靠本地校验与窗口 |
| 6. 重启后会用旧 Lease 吗 | 不会：payload 只在内存，重启扫描把 pending/approved 置 expired；`activeLeaseDeadlineMono` 也随进程消失 |

**判定：#9 为「有条件成立」**，成立条件是两个假设而非已证边界：

- `COMMIT` 的实际耗时（含 fsync）< 100ms 余量；
- 两端时钟偏差 < 2s。

两者任一被打破，`disabled` 之后就可能存在一次提交。**不改测试结果掩盖这一点**，也不把 5.3C 升级为 VERIFIED。
后续安全审计建议（不本阶段实施）：测 fsync 最坏耗时并据此定预算；Lease 携带 Cloud 单调时间戳；
Desktop 侧做偏差估计并在超限时拒绝执行。

---

## 5. 回归（真实退出码）

| 命令 | 结果 | 退出码 |
|---|---|---|
| Desktop `npx vitest run` | 152 passed / 1 skipped；**2584 passed / 6 skipped**（+8） | **0** |
| Cloud `npx vitest run`（第 1 次） | 1 秒内失败：测试库 54329 不可达（上一阶段清理时删掉了容器） | **1** |
| 重建 `brewphase-cloud-test-pg` 后重跑 | 97 文件；**1876 passed** | **0** |
| Desktop `tsc`（node / web） | clean / clean | 0 / 0 |
| Cloud `tsc --noEmit` | clean | 0 |
| Cloud `npm run build` | ok | 0 |
| Desktop `electron-vite build` | ok；产物 `txBarrier|awaitBarrier|BREWPHASE_TX_HOLD` = **0** | 0 |

首跑失败按要求保留；原因属测试环境（容器缺失），非源码。

---

## 6. 未解决 / NOT RUN

- F2「离线 + 到期后仍提交」：被更早的本地 guard 拒绝，路径不可达 → PARTIAL（非缺陷）；
- F3 释放屏障后的 confirm 结果未观测（CDP 断开）→ PARTIAL；
- UI 真实窗口截图/交互验收 → 未做（仅纯函数 + 类型 + 构建）；
- #9 的 fsync 最坏耗时与时钟偏差实测 → 未做（记为后续安全审计任务）。

---

## 7. 验收矩阵（5.3C 十项重新评估）

| # | 项 | 之前 | 现在 | 依据 |
|---|---|---|---|---|
| 1 | 停止签发 | VERIFIED | VERIFIED | 5.3C A/B/C/D/E/H/I |
| 2 | 全量追踪 | VERIFIED | VERIFIED | 5.3C H（API==DB） |
| 3 | 离线设备 | PARTIAL | **VERIFIED** | F0（无 Lease 拒绝）+ F1（有 Lease 仍拒绝）+ 5.3B.1 D2（本地截止） |
| 4 | ACK 丢失 | VERIFIED | VERIFIED | 5.3C E |
| 5 | Cloud 重启 | VERIFIED | VERIFIED | 5.3C G + 本轮 F3（新增 instanceId、不提前 disabled） |
| 6 | 无未协调竞争 | VERIFIED | VERIFIED | 5.3C H |
| 7 | 与 Grant Revoke 并发 | VERIFIED | VERIFIED | 5.3C I |
| 8 | disabled 只在排空后 | VERIFIED | VERIFIED | 5.3C A/B/C/D/E/G/I |
| 9 | disabled 后不可能提交 | VERIFIED（构造） | **有条件成立** | 本轮 §4：1s 预算与 2s 偏差是假设，非硬边界 |
| 10 | UI 三态/四态准确 | PARTIAL | **VERIFIED**（UI 层另记 PASS） | 纯函数 8/8 + 面板接线 + 构建通过；未做截图验收 |

**整体：`P2-B2B-5.3C PARTIAL`**（9 项 VERIFIED，1 项有条件成立）。
要把 #9 升级为 VERIFIED，需要补齐 §4 的两个硬边界证明——那是独立的安全审计任务，不是本轮 UI/离线补齐能替代的。

---

## 8. 收尾

| 项 | 结果 |
|---|---|
| 进程 | Desktop / Cloud 已停止；3001 / 9497 无监听 |
| 容器 | `bp531c-pg`、`brewphase-cloud-test-pg` 已删除；历史容器未触碰；运行中 0 |
| 端口 | 3001 / 9497 / 54329 / 54330 全空 |
| 临时目录 | `/tmp/bp531c`、`/tmp/bp531c-fixture` 已删 |
| 证据 | `/tmp/bp531c-evidence/`（18 文件，无 JWT / device token / operator token） |
| Production | `GET /health` → 200 |
| Git | `396a8817`，124 项（含本报告），零 commit / 零 push |
