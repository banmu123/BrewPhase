# P2-B2B-5.6.1 — ACK Outbox Identity Gate & Lifecycle Hardening 报告

> 范围：只修 ACK 交付链的**身份门禁**与**生命周期一致性**。
> 不增加业务写入能力，不改 5.5A 撤销语义，不改 5.6 已验证的 SQLite 事务与
> Lease 执行逻辑。
>
> 唯一权威语义仍是 `Desktop/docs/REMOTE_MCP_WRITE_REVOCATION_CONTRACT.md`（未改动）。

---

## 0. 基线与隔离

| 项 | 值 |
|---|---|
| 基线分支 | `audit/remote-write-ack-outbox`，HEAD `cb677163` |
| 远程 | `origin/audit/remote-write-ack-outbox` = `cb677163`（存在且一致） |
| 基线工作区 | 0 项变更（仅依赖软链） |
| 本阶段分支 | `audit/remote-write-ack-outbox-gate-hardening`（新建） |
| 本阶段 worktree | `/tmp/bp-ack-gate`，HEAD `cb677163` |
| 父提交差异 | `cdb0d49b..cb677163` = 15 文件（10 改 + 5 新增），与 5.6 交付一致 |
| 原工作区 | `/tmp/bp-ack-outbox`、`/tmp/bp-audit`、主工作区全部未触碰 |

未 commit / 未 push / 未 merge / 未部署。

---

## 1. 原本哪些安全门禁没有覆盖 ACK Worker

5.6 的 Worker 只做两件事：`shouldSend` 不存在，`send` 里只检查
「origin 非空 + deviceToken 非空」。于是：

| 门禁 | 5.6 时是否作用于 ACK | 后果 |
|---|---|---|
| `enterBlocked()`（账户不匹配 / 设备被撤销） | ❌ | 阻断后仍在发 ACK，且带的是**旧账户的 deviceToken** |
| `applyGateFailure('disabled')` | ✅（5.6 已停 sweep） | 但只停了定时器，在途那一轮仍会发完 |
| `applyGateFailure('blocked')` | ❌ | WSS 阻断但 ACK 继续 |
| `applyGateFailure('origin_mismatch')` | ❌ | **旧 token 可能发往另一个 origin** |
| `applyGateFailure('no_credentials')` | ❌ | 依赖 deviceToken 为空来兜底，不完整 |
| `applyGateFailure('no_user')` | ❌ | 同上 |
| `disable()` | ✅ 停 sweep | 在途请求不会被中止 |

更根本的问题：**一轮 drain 没有停手点**。批次一旦取到 N 条，就会依次发完，
中途账户被切换也拦不住。

---

## 2. 账户切换时如何保证不继续使用旧 deviceToken

三层，缺一不可：

1. **每一条发送前**（Worker `shouldSend`）调用 `canConnect()`：
   `accessEnabled()`（用户开关）→ `identityGate()`（凭据存在、当前用户 ===
   绑定用户、origin 一致）→ 任一不满足就**停止本轮**，不发请求、不改行。
2. **发送器内部再查一次**（`send` 开头）：`shouldSend` 通过后到这里仍可能被
   并发收紧（上一条的 `await` 期间用户切了账户），所以再查一次；不通过则
   返回 `retry gate_*` 且**不发 HTTP**。
3. **门禁收紧时主动 abort**：`enterBlocked()` → `stopAck()` → `pause()` →
   abort 在途请求；随后 Worker 看到 `signal.aborted`，**不记录 attempts**、
   不删行，直接结束本轮。

`enterBlocked` 还会 `resetGrantContext` / `clearTimers` / `close transport`，
但那些都不管 ACK——所以本阶段显式补了 `stopAck()`。

测试 A 断言：账户切换后 HTTP 调用数恒为 1，Outbox 两行都还在，link 为 `blocked`，
业务表 0 行。

---

## 3. disable / blocked 后如何停止后续请求

统一收敛到一个函数：

```ts
const stopAck = () => { stopAckSweep(); ackOutbox.pause() }
```

调用点（`applyGateFailure` **全部分支** + 生命周期）：

| 触发 | 是否调用 | 备注 |
|---|---|---|
| `shutting_down` | ✅ | 新增（5.6 直接 return） |
| `disabled` | ✅ | 5.6 只停 sweep，现在停 sweep + pause + abort |
| `blocked` | ✅ | 新增 |
| `user_mismatch` | ✅ | 经 `enterBlocked()` |
| `origin_mismatch` | ✅ | 新增：旧 token 绝不发往别的 origin |
| `no_user` | ✅ | 新增 |
| `no_credentials` | ✅ | 新增 |
| `enterBlocked()` | ✅ | 新增（原文只 `clearTimers()`） |
| `disable()` | ✅ | 由「只停闹钟」升级为「停闹钟 + 中止在途」 |
| `stop()` | ✅ | 同上 |

`pause()` 只影响**出站**：不清 Outbox、不重置 `attempts`、不改
`next_attempt_at`。门禁恢复（上线 / 重新开启 / 身份恢复）时 `resumeAck()`
再清暂停标志。

---

## 4. 如何处理中断中的 HTTP ACK

- Worker 每一轮创建一个 `AbortController`，把 `signal` 传进
  `lease-client.completeById`，最终交给 `fetch`。
- `pause()` 调 `abort()`：本地立即停止等待，**请求可能已经到达 Cloud**。
- 因此处理规则是：
  - `delivered`（已拿到 200）→ 正常删行；
  - 被 abort（未拿到结果）→ **不删、不记 attempts、不推进退避**，
    视为「未完成的尝试」而不是「失败」；
  - 剩余未开始的行 → 直接不启动。
- 明确的能力边界：**AbortController 不能撤回已经到达 Cloud 的请求**。
  所以被中止的行必须保留，重发依赖 Cloud `completeLease` 的幂等
  （非 `issued` 终态只推进 drain、不改状态）。测试 B/E 覆盖「Cloud 已收但本地
  中止」的情形，后续重发不产生第二次业务写入。

---

## 5. 中断后如何恢复待办

- 待办永远在 `mcp_ack_outbox` 里，没有「暂停即丢」的路径。
- 恢复触发点：
  1. 进程启动且门禁通过（`start()` → `resumeAck()` → `drainOnce()`）；
  2. WSS 上线（`hello_ok` → `resumeAck()` + `startAckSweep()` + `drainOnce()`）；
  3. 每次确认写入成功后立即一次；
  4. 在线期间 30s 清扫；
  5. `drainAckOutbox()`（显式触发，测试与未来的「立即重试」入口）。
- `attempts` / `next_attempt_at` 在暂停期间保持不变；恢复后按原计划继续。

测试 F 断言：启动时门禁失败（开关关闭）→ 0 次 HTTP、行保留；用户确认并开启
→ 上线后自动投递 1 次并删行。

---

## 6. 重试错误码如何精确分类

`completeById` 现在**只认 Cloud 明确定义的业务码**（以
`cloud/src/mcp-leases/routes.ts` 为准）：

| 响应 | 分类 | 说明 |
|---|---|---|
| `2xx` | delivered | 含重复 ACK 的幂等 200 |
| `401` | retry（30s） | `body.error` 原样记录（通常 `invalid_token`） |
| `403` | retry（30s） | 可能是 write disabled / 授权变更 |
| `404` + `NOT_FOUND` | **permanent** | Lease 不存在或不属于本设备 |
| `404` + `BINDING_MISMATCH` | **permanent** | proposal 绑定不符 |
| `404` + 其他/无 `body.error`（含 HTML 网关页） | retry（**5 分钟**） | 不当成 Lease 不存在；保留可诊断原因 |
| `400` + `invalid_arguments` | **permanent** | 请求体不合法（实现缺陷） |
| `400` + 其他 | retry（**5 分钟**） | 同上，保守处理 |
| `5xx` | retry（指数退避） | 默认 `1s×2^attempts`，上限 60s |
| 超时 / 断网 / 连接拒绝 | retry（指数退避） | 3s 硬超时后返回 `timeout` |

没有任何「4xx 一律当成功」或「4xx 一律 permananet」的捷径。
`permanent_error` 的数据语义未变：保留行、停止重试、仅供诊断，**不代表业务失败**。

测试：`404+NOT_FOUND`、`404+BINDING_MISMATCH`、`404+未知`、`400+invalid_arguments`、
`400+未知`、非 JSON 404、401、403、500、超时、连接拒绝，共 11 条（+ 原有 8 条）。

---

## 7. 3 秒超时是否有真实测试

有。测试用一个**收到请求后永不响应**的真实 HTTP server：

```
✓ 3 秒硬超时是**真实**取消：请求被 abort，返回 timeout 3006ms
```

断言：`outcome = { kind:'retry', reason:'timeout' }`，实测耗时 ≥ 2900ms 且 < 6000ms。
不是「只检查 AbortController 被创建」的伪测试——服务端保持连接打开，只有真实
abort 才能让 `fetch` 结束。

---

## 8. `ws` 和 `wss` 是否分别测试

是，但**分层**：

- `httpOriginOf` 是导出的纯函数，直接断言四种输入：
  `ws://host:port → http://host:port`、`wss://host/ → https://host`、
  `https://host → 不变`、`http://host/ → 去掉尾斜杠`。
- 端到端只用 `ws://`（打到本地 HTTP stub）：M2M 的 `wss://` 需要真 TLS 证书，
  在单测里起 TLS server 得不偿失；协议映射已由纯函数逐项锁死。
- 说明：`wss://` 的**实际握手**未在本阶段做端到端验证（记为 PARTIAL，不影响
  映射正确性——映射是一行字符串替换，且 `https` 路径本身有生产使用）。

---

## 9. 是否保持 5.5A 与 5.6 的既有语义

| 语义 | 状态 | 证据 |
|---|---|---|
| DISABLED = 租约账排空 ≠ 本地事务终止 | 未改 | 契约文档未改；文案测试 9/9 |
| 四态 UI 文案 / UNKNOWN | 未改 | `remote-write-contract-copy` 9 条通过 |
| 用户确认版本 / 账户绑定 / 撤回 | 未改 | `remote-device-identity` 34 条通过 |
| Lease 执行时间判定 / Kill Switch | 未改 | 无 diff |
| SQLite 业务事务边界 / 原子入队 | 未改 | `remote-write-service` 58 条通过 |
| Migration 25 表结构 | 未改（无新迁移） | 迁移测试通过 |
| Cloud `completeLease` 幂等终态 | 未改 | Cloud 全量 1881 通过 |

---

## 10. 改动清单

| 文件 | 类型 | 内容 |
|---|---|---|
| `Desktop/src/main/remote/ack-outbox-worker.ts` | 改 | `pause/resume/isPaused`、`shouldSend`、AbortSignal、`stoppedEarly`、`retryAfterMs`、中止不记 attempts |
| `Desktop/src/main/remote/lease-client.ts` | 改 | 精确 `body.error` 分类、未知 4xx 5 分钟退避、外部 signal、导出 `httpOriginOf` |
| `Desktop/src/main/remote/remote-service.ts` | 改 | `stopAck`/`resumeAck`、`applyGateFailure` 全分支、`enterBlocked`、`disable`/`stop`、`shouldSend`、send 二次门禁、`drainAckOutbox()` |
| `Desktop/tests/helpers/mock-gateway.ts` | 改 | `holdLeaseCompletions` / `releaseLeaseCompletions` |
| `Desktop/tests/integration/remote-ack-outbox.test.ts` | 改 | +4 条 Worker 生命周期 |
| `Desktop/tests/integration/remote-service.test.ts` | 改 | +6 条服务级竞态 A–F |
| `Desktop/tests/unit/lease-client-complete.test.ts` | 改 | +9 条错误分类 / 超时 / 协议映射 |
| `Desktop/docs/REMOTE_MCP_WRITE_P2B2B56_ACK_OUTBOX_REPORT.md` | 改 | 更正 14→15 文件、10+4→10+5、补「最终提交状态」 |

共 **9 文件**（8 改 + 1 新增报告），源码/测试 +695 / −38（不含本报告）。
无新增迁移、无生产配置改动。

---

## 11. 测试与真实退出码

| 命令 | 结果 | 退出码 |
|---|---|---|
| 定向回归（ack-outbox / lease-client / service / write-service / kill-switch / 5.5A ×2） | 7 files / **224 passed** | **0** |
| Desktop `npx vitest run` | 155 files / **2661 passed, 6 skipped** | **0** |
| Cloud `npx vitest run` | 97 files / **1881 passed** | **0** |
| Desktop `tsc` node / web | 无错误 | **0 / 0** |
| Cloud `tsc --noEmit` | 无错误 | **0** |
| Cloud `npm run build` | 成功 | **0** |
| Desktop `electron-vite build` | 成功 | **0** |
| 产物屏障符号 | 0 | — |
| 产物 5.5A 文案 | 存在（`已停止签发新的写入授权`） | — |

用例数变化：Desktop **2642 → 2661（+19）**，与新增测试一致，无删除/跳过：

- `lease-client-complete`：10 → **19**（+9）
- `remote-ack-outbox`：18 → **22**（+4）
- `remote-service`：58 → **64**（+6）

首跑失败：**无**（`npm run mcp:build` 预先执行，避免 5.6 那次「缺 `out/mcp/stdio.mjs`」
的环境性失败重演）。Cloud 首跑即通过（测试库已就绪）。

---

## 12. 未覆盖与剩余风险

| # | 项 | 状态 | 说明 |
|---|---|---|---|
| R1 | `no_credentials` / `no_user` 分支的端到端用例 | PARTIAL | 代码路径与 `blocked` 共用 `stopAck()`；未单独构造「有 autoConnect 但无设备」的用例 |
| R2 | `wss://` 真实握手 | PARTIAL | 纯函数映射已测；真实 TLS 握手未做端到端 |
| R3 | 已到达 Cloud 的请求无法撤回 | 能力边界 | abort 只停本地等待；重发依赖 Cloud 幂等 |
| R4 | 永久失败行无 UI | 已知 | 5.6 报告 R4，未在本阶段处理 |
| R5 | `operation_status` 固定 `executed` | 已知 | 5.6 R1，未改（避免动事务内 decision 语义） |
| R6 | #9 仍「有条件成立」 | 未变 | 本阶段不涉及撤销时间保证 |

---

## 13. 验收清单

- [x] 账户切换后 ACK Worker 停止出站（测试 A：HTTP 恒 1 次）
- [x] origin 不匹配时旧 Token 不会发往错误目标（测试 C：0 次 HTTP、0 连接）
- [x] blocked 状态不再继续后台发送（测试 A/D：reconcile 后 drain 无新请求）
- [x] disable 不再启动新的 ACK 请求（测试 B：HTTP 恒 1 次）
- [x] 当前 drain 能安全停止（`pause()` + AbortSignal，测试 B/E）
- [x] Outbox 行不会因为 stop / abort 被删除（A/B/E：行数与 attempts 不变）
- [x] 门禁恢复后待办可以正常恢复（B/E/F：重新开启后全部清空）
- [x] 只有受支持的明确错误码才进入永久失败分类（§6 表 + 11 条测试）
- [x] 3 秒超时得到真实验证（3006ms）
- [x] ws 和 wss 映射都得到验证（纯函数四项；wss 端到端 PARTIAL）
- [x] 5.5A 和 5.6 的原有测试继续通过（224 定向 + 全量 2661）
- [x] 最终报告与实际 Git 状态一致（§0）

---

## 14. 结论

**P2-B2B-5.6.1 PASS**（含两处如实标注的 PARTIAL：`no_credentials`/`no_user` 的
独立 e2e、`wss://` 真实握手）。

本阶段只修复 ACK 交付的身份门禁与生命周期一致性：不扩大业务写入能力，
不改变撤销保证，也没有借任何改动恢复「DISABLED 之后绝无迟到提交」的说法。

未 commit / 未 push / 未 merge / 未部署；改动只在
`/tmp/bp-ack-gate` 的 `audit/remote-write-ack-outbox-gate-hardening` 分支。
