# BrewPhase Remote MCP — 安全模型 · 状态机、隐私与威胁（§4–§9）

> **分册说明**：本册从 `REMOTE_MCP_SECURITY.md` 按整章拆出，章节号沿用全系列编号。
> 本册：§4 状态机与撤销、§5 跨用户隔离、§6 数据隐私与审计（§6.5）、§7 威胁模型（**§7.1 = ST 测试矩阵唯一权威**）、§8 与 Local MCP 边界、§9 OPEN QUESTION。
> 全系列索引见 `REMOTE_MCP_INDEX.md`。基线 `feature/remote-mcp` @ `fc96654`。
> 本册由原文档整章拆出（仅搬移 + 补导航，无内容变更）；**其后叠加 Phase 0 的
> P0-1 / P0-2 修订**，逐条见 `REMOTE_MCP_INDEX.md` §7。
> **Phase 3.4.3 追加**（文档级，不改协议与实现）：§4.1.8 撤销语义与影响范围对照表
> （P2-4）、§6.5.11 审计与投递结果的关系（P2-3）。
> **Phase 3.4.4 精度修正**：§4.1.8.2 ③ 把「重发通知」改为「重试一次在线同步」
> （ctx 已移除时 `not_installed`，不发帧）；§6.5.4.1 与 §6.5.11 区分本地 deadline、
> 本地审计与 Cloud 请求结算。

---

## 4. 状态机与撤销

### 4.0 五个独立状态机（禁止合并成一个 online/offline）

Phase 1.0 把「开关 / 设备 / 连接 / grant / 登录」混在在线状态里讨论，导致
「网络断开」与「用户 suspend」无法区分。Phase 1.0.1 明确拆成五个：

| # | 状态机 | 取值 | 存在哪 | 谁改 | 变更方式 |
|---|---|---|---|---|---|
| S1 | **本地远程开关** | `off` \| `on` | Desktop `local_state`（key `remote.enabled`） | 仅用户 | 同步写盘，立即生效 |
| S2 | **Cloud 设备状态** | `pending` \| `active` \| `suspended` \| `revoked` | Cloud `mcp_devices.status` | 注册/确认/暂停/撤销 | 单条 UPDATE，事务提交即生效 |
| S3 | **WSS 连接状态**（运行时，不持久化） | `idle` \| `connecting` \| `handshaking` \| `online` \| `draining` \| `backoff` \| `blocked` | Desktop 内存 + Cloud 连接表 | 网络事件 / 心跳 / 策略 | 事件驱动 |
| S4 | **MCP Grant 状态** | `active` \| `revoked` | Cloud `mcp_grants.revoked_at` | 用户在 Web 撤销 | 单条 UPDATE |
| S5 | **Desktop 账户状态** | `signed-out` \| `restoring` \| `signed-in` \| `needs-reauth` | Desktop `account/account-service.ts` | 登录/登出/401 | 现有状态机，不改 |

正交性（必须成立，否则会误判）：

| 现象 | S1 | S2 | S3 | S4 | S5 |
|---|---|---|---|---|---|
| 用户关开关 | `off` | `suspended`（异步） | `idle` | `active` | `signed-in` |
| 网络断开 | `on` | `active` | `backoff` | `active` | `signed-in` |
| 用户撤销设备 | `on` | `revoked` | `blocked` | `active` | `signed-in` |
| 用户撤销 grant | `on` | `active` | `online` | `revoked` | `signed-in` |
| 用户登出 Cloud | `on` | `active`→`suspended`（仅本设备） | `idle` | `active`（**不动**） | `signed-out` |
| 私钥解密失败 | `on`→`off` | `active`（无连接） | `blocked` | `active` | `signed-in` |
| Cloud 重启 | 不变 | 不变 | `backoff`→`online` | 不变 | 不变 |

**S1 与 S2 允许不一致**（本地关、Cloud 还没收到），**S2 与 S3 也允许不一致**
（设备 `active` 但没连接 = 离线）。**任何「用一个字段表示在线」的设计都会在这里出错。**

**状态迁移的合法边（S2）**：

```
pending   → active | revoked
active    → suspended | revoked
suspended → active | revoked
revoked   → （终态，不可恢复）
```

**没有 `active → pending`。** 重新注册总是新建一行（新 `device_id`），
不复用旧行——否则「已撤销设备复活」与审计历史都会被混淆。

### 4.1 撤销矩阵（含顺序）

**统一原则：先持久化状态、再异步清理。清理失败不回滚已持久化的撤销。**

| 触发 | ① 先做（同步、持久化） | ② 再做（异步、可失败） | Desktop 动作 | 生效依据 |
|---|---|---|---|---|
| Web 撤销 grant | `mcp_grants.revoked_at = now()`，**先停路由**，`grant_epoch + 1`；**同一事务内**把该 grant 的全部 `mcp_sessions.revoked_at = now()`（`revoked_reason='grant_revoked'`），其 `mcp_refresh_tokens` 随 session 失效 | 发 `grant_update{op:"revoke"}`（R2 的 `markSyncLag` 收口） | 移除上下文 + 清该 grant 缓存 + 在途结果不外传 + `grant_update_ack` | 上下文失效 + **每次 `/mcp` 回查 grant 与 session**（不依赖 ack） |
| Web 撤销设备 | `mcp_devices.status='revoked'` | 删连接表项 → 发 `bye(revoked)` → close `4003` | 删 `remote/device.json`，`linkState='blocked'`，不重连 | 连接表 + 请求前查设备状态 |
| Desktop 用户关开关 | **`local_state` 写 `off`** | `POST /mcp-devices/{id}/suspend` → 断 WSS | 立即拒绝一切 `req` | 本地判定，不依赖 Cloud |
| Desktop 用户开开关 | `local_state` 写 `on` | 连接 WSS（若未注册先走注册） | 进入 `connecting` | — |
| Desktop 登出 Cloud | 清 `account/credentials.json` | 断开**本设备**连接 + `suspend` 本设备 | `remote.disconnect()` | **不动**其它设备与 grant |
| Cloud 用户登出 | 撤销该 session 的 refresh family（现有机制） | 断开该 session 关联的连接（若有） | 收到 401 → `needs-reauth` | 现有 `/auth/*` 语义 |
| 用户删除账号 | `users.status='deleted'` | 级联删 `mcp_grants` / `mcp_devices` / 全部连接 | 删 `account/` + `remote/` | 级联 |
| 设备轮换 | 覆盖 `public_key` + `token_hash`（一条 UPDATE） | 删连接表项 → `bye(rotated)` → close `4010` | 用新凭证重连 | 旧 token 哈希已被覆盖 |
| 私钥解密失败 | 删 `remote/device.json` | 无（无法认证，不能通知 Cloud） | `off` + `blocked` + 提示重新授权 | 无连接即不可路由 |

> 上表规定的是**顺序与清理职责**。六种撤销操作**各自动了什么、没动什么**
> （RFC 7009 / Refresh 重放 / 用户撤销 Grant / CIMD mismatch / Scope 收窄 /
> 设备撤销）的权威对照见 **§4.1.8**——其中只有一种等于「撤销 Grant」。

**四条硬规则**：

1. **本地关闭先于 Cloud 通知**。`local_state` 写入是同步的、必然成功的；
   `POST suspend` 可能超时。若反过来，断网时用户点「关闭」会关不掉。
2. **撤销设备 ≠ 撤销 grant**。grant 属于 user，设备只是「一台能执行它的机器」。
   撤销设备后 grant 仍 `active`，只是没有在线设备可路由 ⇒ 派发得到 `DEVICE_OFFLINE`
   （路由清理尚未生效的窗口内由逐请求查库判成 `DEVICE_REVOKED`，见 §4.1.8）。
   这避免「换电脑后所有 AI 客户端都要重新授权」。
3. **撤销 grant ≠ 断连接，但必须清该 grant 的上下文与缓存**。设备可能还有别的
   grant 在用，所以不能断 WSS；但撤销的那一刻必须让该 grant 立即失效——
   否则「撤销后仍能回放旧结果」就是一条真实的数据泄露路径（安全 §2.7.4）。
4. **网络断开 ≠ suspend**。前者 S3 `backoff`（会重连），后者 S3 `blocked`（不重连）。
   把断网当 suspend 会导致「地铁里没信号，回家发现远程被关了」。

**「立即生效」的实现要求**：Cloud 不能只依赖 access token 过期（15 min）。
每次转发前必须查一次 `mcp_grants.revoked_at` 与 `mcp_devices.status`
（允许 ≤ 5 秒的进程内缓存；撤销操作主动清该缓存）。

### 4.1.1 撤停与握手的线性化（Phase 1.2B.1.2）

§4.1 的「先持久化、再清理」解决的是**顺序**，但没有解决**并发**：
清理发生时握手可能还没把连接登记进路由表，于是「清了个空」而握手随后 bind。
结果是 §4.0 里最不该出现的那种组合——**S2 = revoked/suspended，S3 仍在线上**。

修法是在准入阶段对设备行加锁（`cloud/src/link/admission.ts`）：

```
BEGIN;
  SELECT ... FROM mcp_devices WHERE id = $1 FOR UPDATE;
  -- 锁内重验：token_hash / status / token_expires_at
  -- 锁内 registry.bind(...)          ← 路由与状态在同一个事务里成立
COMMIT;
```

由此**只允许两种线性化结果**：

| 顺序 | 结果 |
|---|---|
| 握手先拿锁 → bind → COMMIT → 撤停提交 | 撤停的 `cleanupConnection` 查得到连接 → `bye` + close 4005/4003 |
| 撤停先提交 → 握手在锁内读到新状态 | 拒绝握手（4005/4003/4001），**不 bind** |

严禁出现的第三种：DB 已停/已撤销，而 registry 仍认为设备在线。

**为什么不用进程内互斥**：`UPDATE mcp_devices SET status=...` 无条件持有行锁，
任何写路径都无法绕过；而进程内 mutex 需要每一条写路径都记得参与，漏一处就是
静默回归。安全边界应当由数据库保证，而不是由「大家都记得」保证。

**验证方式的两个要点**：

1. **不用 `setTimeout` 制造竞态**。那测的是调度运气：快机器上碰不到，慢机器上
   碰到别的交错。测试用可控 Deferred 在精确的 `await` 边界暂停。
2. **锁的判据取自数据库**。`pg_stat_activity` 里出现 `wait_event_type = 'Lock'`
   是「确实有一个事务在等这把锁」的直接证据；拿不到就是互斥不存在，
   而不是「这次没碰上」。

### 4.1.2 连接生命周期的三个独立事实（Phase 1.2B.1.2）

`closed` 一个布尔同时表达「socket 没了」和「路由已清」是 P1 幽灵路由的根因。
现在拆成：

| 事实 | 含义 | 谁置 |
|---|---|---|
| `closing` | 已决定关闭；**此后禁止任何 bind** | close 事件 / hello 超时 / 顶替 / 撤停 / 停机 |
| `bound` | `registry` 里确实存在本 `connectionId` 的表项 | bind 成功那一刻 |
| `released` | 路由已解绑（或从未需要） | `releaseRoute` |

不变量：`closing && bound && !released` 是**必须被清理**的状态，且清理不能依赖
`converge()` 的幂等闸门——那条路径在 close 事件里已经跑完（当时 `bound=false`，
无事可做）。因此 `releaseRoute()` 独立于 `converge()`，由 binder 在恢复执行时调用。

### 4.1.3 轮换的失败面（Phase 1.2B.2.1）

轮换是唯一一个「会主动作废自己凭据」的操作，所以它的失败面比成功面更重要。
四种失败**不能共用一种处置**：

| 失败 | 已知信息 | 处置 | 为什么不选另一个 |
|---|---|---|---|
| HTTP 网络错误 | **结果未知**（Cloud 可能已提交） | blocked，要求重新配对 | 拿旧 token 重试必然 401，会把「未知」变成「确定失败」，且新 token 只出现一次、已经丢了 |
| 落盘失败（safeStorage 不可用） | Cloud 已换，本地没有新 token | blocked | 不能继续用旧凭据（已失效），也不能重试（旧 token 已作废） |
| 401 / 404 | 旧凭据已不被承认 | blocked | 重试无意义 |
| 409 | 设备被暂停 / 撤销 | blocked，提示用户 | 这不是错误而是状态；重试会一直 409 |

**唯一可重试的是** `429` / `invalid_public_key` / `invalid_response`——这三种
都保证 Cloud **没有**写入，旧凭据仍然有效。

**登出与切账户**：轮换在途时账户变化，结果**丢弃且不落盘**（两处复查：
await 之后、落盘之后）。代价是设备需要重新配对——这比把 A 的凭据写进 B 的
会话目录要好得多，而且这正是 fail-closed 的含义。

**`prepareForSignOut()` 必须等进行中的轮换落定**：中途放手会让刚下发的新
token 永久丢失（Cloud 不补发），下次启动带着已作废的旧 token 撞 401。

### 4.1.4 4010 的两种含义（Phase 1.2B.2.1）

`4010 CREDENTIALS_ROTATED` 只说明「凭据被换过」，**不说明是谁换的**。
把它当成单一信号会导致两种相反的错误：

| 场景 | 若一律「换凭证重连一次」 | 若一律 blocked |
|---|---|---|
| 自己刚轮换完（旧连接的关闭） | 正确 | **错误**：会丢掉已下发的新 token，设备被迫重新配对 |
| 别处换了这台设备 | **错误**：重连还是同一个 token，多一轮 401，且把一次成功掩盖成失败 | 正确 |

所以按**阶段**区分（`rotationPhase`）：`requesting` 时吞掉（预期内），
其余一律 blocked。只看「有没有轮换任务在跑」不够——重连阶段收到的 4010
会被误吞，结果是 socket 已死、状态停在 connecting、没有任何定时器，
连接永久假死而日志只有一行「during rotation」。

### 4.1.5 派发与撤销的线性化（Phase 1.2B.2.2-R1）

「撤销在下一个请求就生效」这句话有一个前提：**撤销能看见那条请求**。

派发路径上有两段 `await`（准入查库、最终连接核对）。若请求在第二段期间还没
登记进 `RequestRegistry`，`revokeInstalled()` 里的 `rejectByGrantCtx` 会看到
一个空集合、判定「无在途请求」并顺利完成；派发随后恢复，带着一个**刚刚被撤销
的 `grant_ctx`** 把 `req` 写出去。撤销本身没有任何报错——这是最坏的形状：
一次成功的撤销，和一条用着已撤销授权的请求。

**线性化点因此定在 `reserve()`**，它必须早于任何并发敏感的 `await`：

```
… → 准入（DB） → ctx 核对 → 预算 → reserve ──┬──→ 最终核对（await）→ 写 req
                                             └── 从这一刻起撤销一定找得到它
```

| 谁先发生 | 结果 |
|---|---|
| 撤销先命中（`rejectByGrantCtx`） | 派发返回 `GRANT_REVOKED`，**不写 `req`** |
| `reserve` 先完成 | 撤销结算它（排队项也一起），调用方拿不到撤销前的读取结果 |

三条附带约束：

1. **`settled` 之后绝不再写**。`sendEntry()` 首行判 `settled`，最终核对在任何
   `await` 之后**再判一次**——两处都要有，因为「检查」与「写出」之间只要多一个
   `await`，前一处就不成立了。
2. **取消同理**。`AbortSignal` 在 `reserve` 之前就已 aborted 时，直接返回
   `REQUEST_CANCELLED` 而不查库；在窗口内 aborted 时，结算后不写 `req`。
3. **不重读数据库**。窗口内需要复核的只有内存事实：请求是否已结算、连接是否
   仍是路由目标、`grant_ctx` 是否仍是当前映射。再查一次库只是把窗口换个形状，
   并不消除它。

**`rotating` 与 `offline` 必须分开报**：`ConnectionRegistry.lookup()` 对 rotating
返回 `null`，所以「`null` ⇒ 离线」这条捷径会把「凭据已作废」报成「可重试的
离线」，客户端会一直重试一个永远不会成功的连接。判据取转发层的
`ConnSync.rotating`——它在 `onConnectionRotating()` 里**同步**置起，早于
`markRotating`/`unbind`，也早于 socket 关闭。

| 最终核对发现 | 错误码 | `retryable` |
|---|---|---|
| 路由项没了、连接已收敛 | `DEVICE_OFFLINE` | `true` |
| rotating | `DEVICE_UNAUTHORIZED` | `false` |
| 被另一条 `connectionId` 顶替 | `DEVICE_UNAUTHORIZED` | `false` |
| `syncLag` | `GRANT_CONTEXT_INVALID` | `false` |
| `grant_ctx` 已不是当前映射 | `GRANT_CONTEXT_INVALID` | `false` |

**重复 `install` 的 fail-closed**：先 `revoke` 旧 ctx，只有结论是 `applied` /
`not_installed` 才继续安装。`rejected` / `ack_timeout` / `offline` 一律停手——
继续安装会新建 slot，其 ack 把 `installed` 置回 `true`，于是连接在 `syncLag=true`
下重新开始路由，而 `syncLag` 只允许由重新握手清除。那等于让一次明确的同步失败
自行失效。

### 4.1.6 `syncLag` 是连接级刹车（Phase 1.2B.2.2-R2）

R1 收口了「派发与撤销」，R2 收口「**已经排队的其他 grant**」。这是同一条
fail-closed 链上最容易漏的一环：撤销只按 `grant_ctx` 找请求，而队列里的那条
可能属于**另一条完全正常的 grant**。

#### 4.1.6.1 为什么「按 grant 撤销」拦不住它

```
连接上：Grant A（同步失败）、Grant B（健康）
队列里：B 的一条请求（req 未写出）

markSyncLag(A 的失败)
  → rejectByGrantCtx(A 的 ctx)   ← 命中 0 条（队列里那条是 B 的）
  → 下一次任何 res 触发 pump → promote → sendEntry(B 的队列项)
  → 一个「整台设备停路由」的状态，把 B 的请求写进了 Desktop
```

**这就是本阶段的核心缺陷**：`syncLag=true` 只是一个布尔，而队列的生命周期
在它之外。修复后 `syncLag` 成为**真正的连接级发送闸门**，三个位置同时成立：

| 位置 | 保证 |
|---|---|
| `markSyncLag()` | 置位那一刻**立刻**结算本连接全部排队项（`GRANT_CONTEXT_INVALID`，不可重试） |
| `pump()` / `promote()` | 被拒绝的排队项已从队列摘除，不可能再被取出 |
| `sendEntry()` / `sendGate()` | 即使有人绕过前两条（例如登记发生在清理之后），写帧前仍会查一次连接状态 |

#### 4.1.6.2 安全不变量

1. `syncLag` **只有一个赋值点**（`markSyncLag`），且只从 `false` 变 `true`。
2. `syncLag=true` 之后，该连接上**不可能**再写出任何 `req`。
3. 排队项的结算是**立即**的：不依赖任何在途请求完成，也不依赖下一次扫描。
4. 已写出的请求不被改写：撤销的 grant 走 `GRANT_REVOKED`，其余按原生命周期。
5. 旧 `connectionId` 的失败**不得**影响新连接：`markSyncLag` 在连接已收敛时
   直接返回（此时那条连接的请求已由 `onConnectionLost` 结算）。
6. 恢复只有「重新握手 + 新快照」一条路；迟到 ack / 重复 install / 普通请求
   完成都不能解除。
7. 三类失败各自留独立事件（`link_grant_apply_rejected` / `link_grant_ack_timeout` /
   `link_grant_sync_offline`），另加一条 `link_grant_sync_lag_set` 汇总
   `{cause, droppedQueued}`。**不得合并**——「设备到底有没有收到那次变更」
   是排障时第一个要回答的问题。

#### 4.1.6.3 为什么 `offline` 也要置 `syncLag`

帧没写出去，看起来「什么都没发生」。但 Cloud 无法区分「对端没收到」与
「对端收到但回不来」——这两种情况在 Desktop 侧的授权表状态完全不同。
fail-closed 的代价是这台设备在重连前不可用；不做的话，队列里的请求会继续
往一条已经不可写的连接上撞，每一次都白等一个超时。

### 4.1.7 浏览器授权会话的安全边界（Phase 1.3.0-R1）

MCP 授权需要在浏览器里登录并同意，因此 Cloud 首次引入 Cookie
（`bp_mcp_bs`）。它的安全模型只有一句话：**证明这个浏览器发起了这个授权请求**。

| # | 不变量 | 落地 |
|---|---|---|
| 1 | 它不是登录态 | `/auth/*` 不读它；`/mcp` 认证只认 `Authorization: Bearer` |
| 2 | 不能跨路径 | `Path=/mcp/oauth`；`/oauth/*`、`/auth/*` 与 `/mcp` 本体的请求里都不出现 |
| 3 | 不能跨站 | `SameSite=Lax`（登录是顶层 GET 跳转，需要 Lax；同时挡住跨站 POST） |
| 4 | 不能被 JS 读 | `HttpOnly` |
| 5 | 不能长期驻留 | `Max-Age=1800`，**不滑动**；consent 提交后立即 `Max-Age=0` |
| 6 | 不能伪造 | HMAC 签名；篡改后 `getSignedCookie` 返回 `false`（已实测） |
| 7 | 不能带身份 | 内容只有 `{sid, iat, exp}`；`user_id` 只在 `mcp_auth_requests` 行里 |
| 8 | 不能被借用 | `mcp_auth_requests.browser_binding_hash = sha256("mcp-browser"‖sid)`，不匹配 → 400 + 删行 + 审计 |
| 9 | 不能与 Desktop 共享密钥 | `MCP_BROWSER_SESSION_KEY` ≠ `JWT_SIGNING_KEY` |
| 10 | 不能静默降级 | 密钥缺失 → `/mcp/*` 不注册 + `error` 日志（不生成临时密钥） |

**绑定采用 TOFU（首次使用即绑定）**，而不是在 `authorize` 就绑死：

```
authorize 时 browser_binding_hash = NULL   ← 此时可能还没有真实浏览器
首次 login / callback：NULL → 写入 hash(当前 sid)
之后：必须相等
```

理由：客户端可能是**服务端**去拉 `authorize` URL（`Set-Cookie` 被丢弃），
再把它交给用户浏览器。硬绑会锁死这条合法路径。
TOFU 的代价是「同一 `rid` 第一次被谁打开就归谁」——而 `rid` 只在
`Location` 里出现一次，行 10 分钟过期。

**CSRF 三层**：

| 层 | 机制 |
|---|---|
| L1 | `SameSite=Lax` 让跨站 POST 不带 Cookie |
| L2 | `mcp_auth_requests.csrf_hash` 与表单隐藏字段比对（常量时间） |
| L3 | `rid` 必须是存在的、未消费的行，且 `user_id` 非空 |

三者任一不过：400 + 删行 + `auth_events`（`mcp_consent_csrf_mismatch`）。

### 4.1.8 撤销语义与影响范围对照表（Phase 3.4.3 定稿）

**问题（Phase 3.0 审计 P2-4）**：撤销语义分散在五处实现里——RFC 7009 端点
（`cloud/src/mcp-oauth/revoke-flow.ts`）、Refresh 重放处置与用户撤 Grant
（`cloud/src/mcp-oauth/sessions.ts` + `cloud/src/mcp-grants/routes.ts`）、
CIMD `client_id_mismatch`（`cloud/src/mcp-oauth/cimd-registry.ts`）、
Scope 收窄（`cloud/src/mcp-oauth/consent-flow.ts` + `grant-sync.ts`）、
设备撤销（`cloud/src/mcp-devices/`）。它们都叫「撤销」，但**撤销的对象、
范围、通知方式互不相同**。缺这张表时最典型的错误是「顺手」把 RFC 7009
端点改成 Grant 撤销——客户端登出一次，用户在别处的授权被一起清掉。

本节是这六种操作的**唯一权威对照**，逐条对照源码核实（不是从旧设计文档推断）。
与 §4.1 的分工：**§4.1 管顺序**（先持久化、再清理），**本节管影响面**
（动了什么、没动什么）。两者不重复，也不得互相替代。

#### 4.1.8.1 统一对照表

| 操作 | 入口 | 数据库影响 | Session 影响 | Desktop 通知 | 离线行为 | 是否等于 Grant 撤销 |
|---|---|---|---|---|---|---|
| **① RFC 7009 Token Revoke** | `POST /mcp/oauth/revoke` | 仅该 Session：`revoked_at` / `revoked_reason='client_revoke'`；`mcp_grants` **一行不动**；refresh 行不删 | 撤销**这一条**；同一 Grant 下其它 Session 不受影响 | **不发**：无 `grant_update`，`revoke-flow.ts` 不调用 link 层 | 与在线无关（不依赖设备）；该 Session 签出的 access JWT 在下一次 `/mcp` 即 401 | **否** |
| **② Refresh Token 重放**（宽限期外） | `POST /mcp/oauth/token`（`grant_type=refresh_token`）→ `rotateMcpRefreshToken` | 仅**该** Session：`revoked_reason='refresh_reuse'`（已撤销则零写入）；Grant 不动 | 撤销对应的一条 Session；30 秒宽限内的重放只拒绝 + 审计，不撤销 | **不发**（同上） | 与在线无关 | **否** |
| **③ 用户主动撤销 Grant** | `POST /mcp/grants/:grantId/revoke`（用户 JWT） | 同一 PostgreSQL 事务：`mcp_grants.revoked_at` + `epoch+1`；该 Grant 全部未撤销 Session → `grant_revoked`；`mcp_grant_revoked` 审计同事务 | 该 Grant 下**全部** Session；其它 Grant 的 Session 不动 | **事务提交后**发 `grant_update{op:"revoke"}` 并等 ack（3s），失败置 `syncLag`、**不回滚**数据库；已撤销重试只在 Forwarder 仍持有该 ctx 时才真正发帧（否则 `not_installed`） | `skipped_offline`：不发帧；设备重连时 `hello_ok.grants` 按数据库重建，该 Grant 不在快照内 | **是**（唯一以撤销 Grant 为目的的用户入口） |
| **④ CIMD `client_id_mismatch`** | 授权前的 CIMD 解析（`resolveClientForAuthorize` → `applyTerminalOnExistingRow`） | 先对 `mcp_oauth_clients` 做 `client_id + metadata_version` 的 CAS；命中 1 行后**同一事务**：该 `client_id` 下全部未撤销 Grant（`revoked_at` + `epoch+1`）与 Session（`client_id_mismatch`）+ 一条聚合审计 | 该 `client_id` 下**全部** Session，**可能跨多个用户** | 提交后**逐 Grant** 通知；清单来自撤销 UPDATE 的 `RETURNING`；同设备串行、设备间 ≤8 并发；单条失败不阻断其它设备 | 离线设备逐条 `skipped_offline`；数据库已撤，重连快照即失效 | **是撤销 Grant，但触发方不是用户**：系统动作、跨用户，不得写成「用户撤销」 |
| **⑤ Scope 收窄 / 再授权** | `POST /mcp/oauth/consent` → `syncGrantToOnlineDevice` → `replaceGrant` | **同一行** Grant：`scopes=finalScopes`、`revoked_at=NULL`；`epoch` 仅在 scope 变化或从撤销态恢复时 +1；**不撤 Session** | **不撤销**。`issued_scope` 不变，但 `/mcp` 每请求按 `claims ∩ issued_scope ∩ grant.scopes` 计有效 scope | 先 `op:"revoke"`（旧 ctx，`reason="scope_changed"`）**等 ack**，确认后才 `op:"install"` 新 ctx；旧 ctx 未确认则不安装并置 `syncLag` | `skipped_offline`：不安装。新 ctx 在 ack 前 `installed=false`，不可路由 | **否**（Grant 仍 `active`，只是范围变小） |
| **⑥ 设备撤销** | `DELETE /mcp-devices/:id`（用户 JWT） | `mcp_devices.status='revoked'`（终态、不删行）；**不动** `mcp_grants` / `mcp_sessions` | **不动** | `bye{reason:"revoked"}` + close `4003`；**不发** `grant_update` | 无连接可清时只改数据库；此后派发为 `DEVICE_OFFLINE`（路由已清），清理失败/握手竞态窗口内由逐请求查库判成 `DEVICE_REVOKED` | **否**（Grant 仍 `active`；重新配对设备后授权继续可用） |

#### 4.1.8.2 逐项准确语义

**① RFC 7009 Token Revoke**（`revoke-flow.ts` → `revokeMcpSession`）

- **做**：按 Refresh Token 哈希一次定位 `session_id`，直接撤销这一条 Session；
  撤销成功后其签出的全部 access JWT 在下一次 `/mcp` 因 `sid` 回查失败而 401
  （`authorizeMcpRequest` 第 5 步），所以 RFC 7009 §2.1 的 SHOULD **效果**成立。
- **不做**：不碰 `mcp_grants`；不撤同 Grant 下其它 Session；不发 `grant_update`；
  不发 `bye`、不断 WSS。
- **幂等与探测防护**：无效 / 已消费 / 已过期 / Session 已撤销一律 200 空响应；
  已撤销的 Session 不重复写库、不重复审计。仅「有效的 MCP Access JWT」返回
  400 `unsupported_token_type`，`client_id` 不符返回 401。

**② Refresh Token 重放**（`sessions.ts` → `rotateMcpRefreshToken`）

- **做**：`consumed_at` 非空且距消费超过 `MCP_REFRESH_REUSE_GRACE_MS`（30 秒）时，
  在**同一个事务**里把该 Session 置 `revoked_at` / `revoked_reason='refresh_reuse'`，
  提交后写 `mcp_refresh_reuse_detected`（若确实撤销成功再加一条 `mcp_session_revoked`）。
- **不做**：不撤 Grant、不撤同 Grant 下其它 Session、不发任何帧。
- **宽限期内**：只写 `mcp_refresh_grace_reuse` 并拒绝，不改任何状态——并发刷新
  （同一客户端两次几乎同时的请求）不该被当成盗用。
- **顺序约束**：客户端绑定校验（`client_id` / `resource`）必须早于重放处置，
  否则「拿着别人的 token 写错 `client_id`」就能触发撤销，错误客户端反而拿到
  破坏性原语。

**③ 用户主动撤销 Grant**（`mcp-grants/routes.ts` → `revokeMcpGrantAndSessions`）

- **做**：`SELECT … WHERE id = ? AND user_id = ? FOR UPDATE`（归属 + 行锁）→
  同事务内 `revoked_at` + `epoch = epoch + 1`（单条 UPDATE，不先读后写）→
  该 Grant 全部未撤销 Session 置 `grant_revoked` → 写 `mcp_grant_revoked` 聚合审计。
  审计与业务同事务，失败即整体回滚。
- **不做**：不撤其它 Grant、不删行、不动 `mcp_devices`、不断 WSS。
- **提交之后**才通知：`revokeGrantFromOnlineDevice` 取该用户的在线连接发
  `grant_update{op:"revoke"}`，`applied=false` / 帧未写出 / ack 超时都会置
  `syncLag`（§4.1.6），但**不回滚已提交的撤销、不把 200 变成 5xx**。
- **幂等**：已撤销再撤返回 `already_revoked`（200）——**不重复**递增 `epoch`、
  不撤销 Session、不写 `mcp_grant_revoked` 审计（事务内提前返回）。
  路由**仍会执行一次**尽力而为的在线同步尝试（`revokeGrantFromOnlineDevice`），
  但这不等于「重发一帧」：`forwarder.revokeGrant` 先按 `grant_id` 查当前连接是否
  仍持有该 ctx，查不到即返回 `not_installed`；而 `revokeInstalled` 在**发帧之前**
  就已删掉 `byGrantId` / `byCtx`，所以首次撤销成功后 ctx 已不存在，重试不会再产生
  一条 `grant_update`。只有先前那次同步**未执行到 `revokeInstalled()` 删除 ctx 的
  步骤**、**且**重试时原在线连接仍保留该 ctx（典型是 `inspectForwarder()` 的临时
  失败），后续重试才可能真正发出帧。
  `skipped_offline` **不是可重放的通知队列**：设备重连时 `hello_ok.grants` 按数据库
  重建，已撤销的 Grant 不会出现在快照里——普通离线重连不会恢复旧 ctx，也不会补发
  撤销帧。
  `not_installed` **不是撤销失败**：数据库撤销已生效，安全边界是 `admitDispatch`
  每次派发重读 `mcp_grants`。
- **离线时以数据库为准**：真正的安全边界是 `admitDispatch` 每次派发重读
  `mcp_grants` / `mcp_devices`；通知只负责「尽快让在线设备知道」，不承担补发职责。

**④ CIMD `client_id_mismatch`**（`cimd-registry.ts` → `revokeMcpGrantsAndSessionsByClient`）

- **做**：CIMD 抓取判定 `client_id` 与文档身份不符且**已有注册行**时，先做
  `WHERE client_id = ? AND metadata_version = ?` 的版本 CAS（`metadata_version + 1`、
  `metadata_cache_expires_at` 置 INVALID 哨兵）；**CAS 命中 1 行**后，在同一事务里
  撤销该 `client_id` 下全部未撤销 Grant（`revoked_at` + `epoch+1`）与全部未撤销
  Session，并写一条 `user_id = NULL` 的聚合审计。
- **不做**：CAS 0 行时**一个字节都不写**（不标 INVALID、不撤销、不通知）；
  不影响其它 `client_id`；不删历史行。
- **通知范围**：只有撤销 UPDATE 的 `RETURNING` 里真实被撤的 Grant 才进入通知清单
  （不在事务外重新查询去「猜」）；这些 Grant **可能属于不同用户**，所以
  **不能只通知触发本次请求的那个用户**——那会让别的用户的设备一直持有旧 ctx
  直到下次握手（P1-2 的形状）。
- **失败隔离**：按 `deviceId` 分组、组内串行（一条连接只有一个 `pendingAck` 槽）、
  组间 ≤8 并发；单条失败只记账，不阻断其它设备；任何通知失败都不改变已提交的
  撤销状态。
- **ABSENT 变体**：没有注册行时无可 CAS 的对象，只写 `absent:true` /
  `casApplied:false` / 两个计数为 0 的审计，**不得**声称撤销了任何 Grant 或 Session。

**⑤ Scope 收窄 / 再授权**（`consent-flow.ts` → `grant-sync.ts` → `replaceGrant`）

- **做**：这是对**既有 Grant 的授权范围变更**：`ON CONFLICT` upsert 同一行
  （唯一键 `user_id + client_id + resource`），写入 `finalScopes`。撤旧装新的顺序是
  **旧上下文先 revoke 并等 ack，确认后才 install 新上下文**；新 ctx 在 ack 前
  `installed=false`，`dispatch` 一律拒绝（未确认即不可路由）。
- **不做**：不撤 Grant（`revoked_at` 保持 NULL）、不撤任何 Session、不重新走
  authorize/token 全流程。
- **epoch 的两个不同概念**：`mcp_grants.epoch` 是**单条 Grant 的版本**——scope 变化
  或从撤销态恢复才 +1，scope 未变则**不变**（无意义地涨版本会让设备重装上下文）；
  `mcp_devices.grant_epoch` 是**设备级帧序号**，每次 `grant_update` 单调 +1、
  持久在数据库里，Desktop 丢弃 `<= 当前` 的帧。两者不可混写。
- **有效 scope 的双重收敛**：`/mcp` 每请求算 `intersect(claims.scope,
  session.issued_scope, grant.scopes)`，收窄对**存量 Session 立即生效**；
  refresh 时按 `issued_scope ∩ grant.scopes` 签发。因此「收窄」不需要撤销 Session
  也能立刻收口。
- **失败面**：旧 ctx 的 revoke 返回 `rejected` / `ack_timeout` / `offline` 时
  **不继续 install**（继续会新建 slot，其 ack 把 `installed` 置回 true，等于让
  一次明确的同步失败自行失效），返回 `failed` 并置 `syncLag`。

**⑥ 设备撤销**（`mcp-devices/routes.ts` → `revokeDevice` + `cleanupConnection`）

- **做**：`mcp_devices.status='revoked'`（任意状态 → 终态，不删行）→ 提交后
  `disconnectDevice`：先 `unbind` 路由，再 `bye{reason:"revoked"}` + close `4003`。
- **不做**：不撤 Grant、不撤 Session、不发 `grant_update`。设备只是「一台能执行
  授权的机器」，grant 属于用户。
- **撤销后**：路由表已清时派发得到 `DEVICE_OFFLINE`；清理失败或握手竞态窗口内由
  逐请求查库判成 `DEVICE_REVOKED`——两者都是「设备不可用」，**不是**「授权失效」。
- **重新配对**：新建一行（新 `device_id`），用户级 Grant 不受影响 ⇒ **不应要求用户
  因此重新授权所有 MCP Client**。

#### 4.1.8.3 五组不得混淆（写错的形状与后果）

| 混淆 | 写错的形状 | 直接后果 |
|---|---|---|
| ① 当成 ③ | 在 `revoke-flow.ts` 里撤 Grant 或发 `grant_update` | 客户端登出一次即清掉用户在别处的授权 |
| ② 当成批量撤销 | 按 user / client 批量撤 Session 或 Grant | 一次盗用检测误伤同用户其它设备与授权 |
| ④ 写成「用户撤销」 | 用请求上下文里的 `userId` 过滤通知清单 | 其它用户的设备保留旧 ctx 直到重新握手 |
| ⑤ 写成「撤销后重新授权」 | 收窄时撤 Session / 不清旧 ctx、不等 ack 就装新的 | 旧 scope 的 ctx 继续路由，收窄形同虚设；或会话被迫全部重登 |
| ⑥ 当成 ③ | 设备撤销时顺手清 Grant | 换电脑后所有 AI 客户端都要重新授权 |

#### 4.1.8.4 与 §4.1 的关系及验证落点

- §4.1 回答「先做什么、后做什么、清理失败怎么办」；本节回答「这次撤销影响了谁」。
  两处冲突时以本节为准判断**语义**，以 §4.1 为准判断**顺序**。
- 验证落点（均为既有测试，编号与文件名为准）：

| 操作 | 测试 |
|---|---|
| ① RFC 7009 | `cloud/tests/mcp-oauth/revoke-route.test.ts`、`session-lifecycle.test.ts` |
| ② Refresh 重放 | `cloud/tests/mcp-oauth/refresh-token-service.test.ts` |
| ③ 用户撤 Grant | `cloud/tests/mcp-oauth/grant-revoke-service.test.ts`、`grant-revoke-route.test.ts`、`grant-revoke-sync.test.ts` |
| ④ CIMD mismatch | `cloud/tests/mcp-oauth/cimd-mismatch-notify.test.ts`、`grant-revoke-batch.test.ts`、`cimd-registry.test.ts` |
| ⑤ Scope 收窄 | `cloud/tests/mcp-oauth/grant-sync-consent.test.ts` |
| ⑥ 设备撤销 | `cloud/tests/mcp-devices/manage.test.ts` |

### 4.2 与 Phase 1.0 的差异（修正点）

| Phase 1.0 | Phase 1.0.1 | 原因 |
|---|---|---|
| 「关开关 = 先 `POST suspend` → Cloud 清表 → 断 WSS」 | **先写本地、立即拒请求**，再尽力 suspend | 网络失败会让本地关闭失效 |
| 「登出 → Cloud 撤销该 user 全部 grant」 | 登出只暂停**本设备**，**不撤 grant** | 会误伤其它设备；违背「不要撤销不相关授权」 |
| 撤销矩阵未区分「持久化」与「清理」 | 明确 ① 持久化 → ② 异步清理 | 清理失败不能恢复授权 |

---

## 5. 跨用户隔离与身份伪造防护

### 5.1 越权路径逐条封堵

| 攻击 | 为什么不可行 |
|---|---|
| 改请求体里的 `user_id` | 服务端**不读**该字段；`user_id` 只来自 JWT `sub` |
| 改 `device_id` 指向别人的设备 | 路由用 `(user_id, device_id)` 复合键；`user_id` 不匹配直接 404 而非 403（不泄露设备是否存在） |
| 用别人的 access token | JWT 签名校验失败；`aud` 不匹配；`grant_id` 不属于该 `sub` |
| 用自己账号的 token 读别人数据 | Desktop 端所有查询都以本机 SQLite 为界，没有「按 user_id 查」的入口——**Desktop 库本身就是单用户库**，这是最强的隔离 |
| 伪造 `connection_id` | 握手时 Cloud 生成，与 `(user_id, device_id)` 绑定；客户端无法指定；后续帧**不携带**它（属于连接上下文，见协议 §4.4） |
| 复用 Local MCP token 走远程 | Remote 路径不认 `bp_mcp_` 前缀，两套校验器物理分离；且 Remote 的 context 类型里没有 `McpClientService` |
| 用 Desktop 登录 token 打 `/mcp` | 两者 `aud` 不同（B6）：`brewphase-desktop` vs `MCP_RESOURCE` |

### 5.2 为什么「Desktop 是单用户库」是关键前提

Remote MCP 不需要在 SQL 层加 `where user_id = ?`——因为 Desktop 的 SQLite 里
只有一个人的数据。**任何试图给远程请求传 `user_id` 并据此过滤的设计都是错的**，
它会让「多用户库」这个错误假设渗进业务层。

正确表述：**隔离发生在 Cloud（谁能连到哪台设备），不在 SQL（查谁的行）。**

### 5.3 重放防护

| 面 | 机制 |
|---|---|
| `/authorize` | 双 State（Client State + Provider State，均只存哈希）；用后即删 |
| `/token` | 授权码 60s + 一次性 + PKCE S256 + `redirect_uri` 完全匹配；失败即焚码 |
| `/mcp`（HTTP） | access token 15 min + `aud` 绑定 + 每请求回查 `mcp_grants`。**`jti` 是 Token 级标识，不做请求级去重、不拒绝重复出现**（同一 token 在 TTL 内多次 `tools/call` 是合法常态）；仅当同一 `jti` 在 60 s 内来自两个不同来源指纹时**告警 + 审计，仍不拒绝**（安全 §3.2.1、协议 §15.2） |
| WSS 请求帧 | **`delivery_id`（`id`）重复到达 → 回放缓存结果**（键 = `grant_ctx` + `delivery_id`）；缓存 256 条 / 8 MiB / 60 s，**断线即清**（Cloud 不在重连后重发，见协议 §8） |
| 设备握手 | 每次握手带 `nonce` + `ts`（±120s）+ Ed25519 签名；Cloud 用 `NonceStore`（复用 `sync/auth.ts` 的有界实现）判重，**check-and-record 必须原子**（两次调用之间不得 await） |

> **为什么 `/mcp` 不加 per-request nonce（Phase 0 / P0-2 定稿）**：MCP Client 会在一个
> token 生命周期内发起任意多次工具调用，任何「同 `jti` 第二次即拒」的规则都会打死
> 正常客户端（等于把正常调用当攻击）；而 per-request nonce 需要 Client 侧配合，
> 标准 MCP Client 不发送。v1 的 8 个工具全是只读，重放的后果是「再读一次同样的数据」，
> 已由 TLS + 15 min TTL + `aud` 绑定 + 逐请求 grant/scope 校验压到可接受。
> **写工具开放前必须重评**——见 OQ-16（DPoP / 发送者约束）。

> **Phase 1.0.1 修正**：Phase 1.0 的 `idem = sha256(tool+args)` 不能作为去重键——
> 用户两次独立问「上周喝了什么」参数完全相同，却是两个独立意图，命中缓存会返回
> 陈旧结果（且 `has_more` 可能已变化）。去重只认 **投递标识**，语义见协议 §8。

---

## 6. 数据隐私

### 6.1 Cloud 能看到什么

| 数据 | Cloud 是否可见 |
|---|---|
| 用户身份（provider subject / 邮箱） | ✅ 已有 |
| 设备（名称、平台、在线状态） | ✅ 新增 |
| 授权（哪个 client 拿到哪些 scope） | ✅ 新增 |
| **调用了哪个 tool** | ✅ 仅 tool 名 |
| **tool 参数**（搜索词、record_id） | ⚠️ **第一版不可避免**：Gateway 必须解析 args 才能转发 |
| **tool 结果**（记录正文、品鉴笔记） | ✅ 可见（在转发路径上），但**不落库、不落日志** |
| 完整业务库 | ❌ 不存在于 Cloud |

**必须诚实记录这一条**：Remote MCP 的流量经过 Cloud，Cloud 在内存里能看到
参数与结果。设计能做的是「不持久化、不进日志」，不能做「看不到」。
可选增强（Phase 1.5）：端到端加密（Desktop 生成会话密钥，Cloud 只转发密文），
但会让 Cloud 无法做结果级过滤，需要单独权衡。

### 6.2 日志纪律

在现有 `cloud/src/logger.ts` 的 `SENSITIVE_KEY_PATTERN` 基础上，MCP 事件必须额外：

- 只记 `tool`、`status`、`duration_ms`、`error_code`、`device_id`、`grant_id`、`jti` **前 8 位**
  （`jti` 是 **Token 级**标识，只用于把同一 token 的多次调用串起来，不承担请求级去重——安全 §3.2.1）
- **禁止**记 `params` / `result` / `text` / `note` / `body` / `title`
- `redact()` 的 key 正则加入：`args|params|result|content|note|body|title|search|url`
- 请求体永不进日志（现有 HTTP 日志已只记 method/path/status/duration，
  `cloud/src/app.ts` 的中间件是正确范例，照抄）

#### 6.2.1 设备面的日志验证方式（Phase 1.2A）

「不记录请求体」这条纪律在设备面上格外容易破：`register` / `confirm` /
`credentials` 的请求体里**正好**装着 `claim_secret` 与 `confirm_code`。
所以不能只靠代码评审，而要能机械验证：

| 做法 | 说明 |
|---|---|
| 哨兵放在**非秘密**字段 | 例如把哨兵放进 `name` / `platform`。若塞进 `claim_secret`，它被脱敏是理所当然的（字段名就叫 secret），测不出任何东西——只有「看起来无害的字段」才能证明「请求体一律不入日志」 |
| 把日志级别开到 `debug` | 否则 info 级的 `http_request` 根本不输出，「日志里没有哨兵」会因平凡成立而假通过 |
| 断言日志里**有**请求记录 | 只断言「不含哨兵」而不确认「确实记录了这次请求」，等于允许「干脆不记日志」通过 |
| 响应同查 | 错误响应的 `error_description` 必须是**固定文案**，不含任何输入片段 |

落地：`cloud/tests/mcp-devices/security.test.ts`（7 条）。

#### 6.2.2 WSS 链路的日志边界（Phase 1.2B.1）

长连接的日志风险与 HTTP 不同：**帧内容**从来不该进日志，而**连接事件**
必须留下足够排障的信息。两条规则：

| 规则 | 落地 |
|---|---|
| 只记事件与标识，不记帧 | `link_established` / `link_handshake_rejected` / `link_heartbeat_timeout` / `link_superseded` / `link_frame_too_large` / `link_binary_frame`；字段只有 `connectionId`、`deviceId` 前 8 位、`kind`、`grants` 数、`version` |
| `close reason` 是**固定文案** | `REMOTE_CLOSE_REASON` 里全是短句（`unauthorized` / `version unsupported` / `device revoked`…）。它会被 Desktop 记进日志、显示在界面上，也可能出现在中间设备日志里——所以不能带 device_id、token 片段或版本细节 |

**Upgrade 拒绝的响应体只含 `{"error":"<固定串>"}`**，不含任何请求头回显
（`Authorization` 就在请求头里）。

**转发层的三种「撤销失败」不得合并成一个事件**（Phase 1.2B.2.2-R1）：

| 事件 | 含义 | 排障方向 |
|---|---|---|
| `link_grant_apply_rejected`（warn） | Desktop 明确 `applied=false`，`syncLag` 已置 | 两端对协议的理解不一致，是 bug |
| `link_grant_ack_timeout`（warn） | 帧写出去了，但 ack 没回来 | 设备卡住 / 网络 |
| `link_grant_sync_offline`（warn） | 帧**根本没写出去**（连接不可写） | 连接已断，等重连即可 |

三者都收敛到 `syncLag=true`（同样是 fail-closed），但把它们记成同一条日志会让
「这台设备到底有没有收到撤销」这个问题永远没有答案。重复 install 被前两种
挡下时另有 `link_grant_reinstall_aborted`，带 `reason` 字段。

R2 追加三条事件，用来回答「这次 syncLag 有没有真的停住队列」：

| 事件 | 含义 |
|---|---|
| `link_grant_sync_lag_set`（warn） | `{connectionId, deviceId(前 8 位), cause, droppedQueued}`；`droppedQueued>0` 说明闸门确实拦下了在途队列 |
| `link_grant_sync_lag_already_set`（debug） | 第二次失败，原因不被覆盖 |
| `link_grant_sync_lag_on_detached_connection`（debug） | 连接已收敛后才到的失败，**不**影响新连接 |

验证：`cloud/tests/link/link-server.test.ts` 的「HTTP 访问日志不包含 token」用例
同时做正反断言——既断言日志里没有 `bp_dev_`，也断言 `link_established`
**确实**被记录了。只做前者的话，日志器整个坏掉也是绿的。

### 6.3 用户可见性

用户必须能在界面里看到，且能一键断：

1. 哪些 MCP Client 被授权，各自哪些 scope，最后一次调用时间
2. 哪些设备在线，最后活跃时间
3. 最近 N 次远程调用（tool 名 + 时间 + 成功/失败）——数据来自**本地**
   `mcp_operation_log`，不依赖 Cloud
4. 「立即断开全部远程访问」按钮

### 6.4 默认值

| 项 | 默认 |
|---|---|
| 远程访问开关 | **关** |
| 远程 scope | 空（授权时必须用户勾选） |
| 设备注册 | 需用户在场确认码；`claim_secret` 一次有效 |
| 数据留存 | 无（Cloud 不存业务数据） |
| Cloud 日志留存 | 30 天（仅 tool 名、状态、耗时） |
| Desktop 审计留存 | 不自动清理（沿用现有 `mcp_operation_log` 行为） |

### 6.5 审计方案（Phase 1.0.1 定稿）

Phase 1.0 的四份文档在这里互相矛盾：PHASES 的 A10 要求 `channel='remote'`、
1.1.2 又禁止迁移、1.1.6 又拿 `channel` 验收（**均为 1.0 编号**）。
现按真实 schema 定案。

#### 6.5.1 事实基础

```
-- migrations.ts 的 MCP_ACCESS_SQL（实际建表语句）
CREATE TABLE IF NOT EXISTS mcp_operation_log (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL,          -- 无 REFERENCES、无 CHECK、无长度限制
  tool_name TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  success INTEGER NOT NULL,
  error_code TEXT,
  idempotency_key TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX mcp_oplog_client_idx ON mcp_operation_log (client_id, created_at);
```

结论：`client_id` 是**自由文本**，写入 `remote:<device_id>` 完全合法，且该值
落在索引首列上（按前缀查询虽不走范围扫描，但审计读取频率极低）。

#### 6.5.2 决策：1.1A/1.1B 采用**方案 A**（不改库结构）

| 方案 | 判定 | 理由 |
|---|---|---|
| **A. 不改结构，`client_id = 'remote:<device_id>'`** | ✅ **采用** | schema 无约束；1.1A/1.1B 零迁移；`remote:` 前缀使 Local/Remote 可区分且不会与任何 `mcp_clients.id`（uuid）碰撞 |
| B. 1.1 就加 `channel` 列 | ❌ 推迟到 1.2 | 加列要动 Desktop migration 14；而 1.2 本来就要为设备/grant 做迁移，合并做一次更省风险 |

**前缀格式（固定，不可改写）**：

```
client_id := "remote:" + mcp_devices.id      // 例：remote:0b7c9e2a-…
```

- 解析：`startsWith('remote:')` → 取 `slice(7)` 为 device_id。
- 不改写为 `remote/<id>`、`device:<id>` 等变体——验收测试按此字符串断言。

#### 6.5.3 字段映射（方案 A 下的取舍）

| 想记的 | 方案 A 能否记 | 处理 |
|---|---|---|
| `device_id` | ✅ 编码在 `client_id` 前缀 | — |
| `grant_id` | ❌ 无列 | **只进 Desktop stderr 日志**（`[remote] tool=… grant=…`），不进库。P0-1 后审计仍需能区分 Client，但 1.1 零迁移约束优先——**已知缺口**，1.2 加列（见下） |
| `delivery_id`（`request_id`） | ❌ 无列 | 同上；但 `entity_id` 仍留给业务实体，不复用 |
| `tool_name` / `success` / `error_code` / `created_at` | ✅ | 原样 |
| `entity_type` / `entity_id` | ✅ | 只读工具多数为空，`get_record` 等填实体 id |
| `idempotency_key` | ⚠️ 不用于远程 | 远程无持久幂等（协议 §8），该列写 `NULL` |

**Phase 1.2 迁移（migration 14）**将加四列：
`channel TEXT NOT NULL DEFAULT 'local'`、`device_id TEXT`、`grant_id TEXT`、`request_id TEXT`。
届时 `client_id` 恢复写真实主体（`mcp_clients.id` 或 `mcp_devices.id`），
前缀方案退役——**但历史行的 `remote:` 前缀仍然可解析**，不需要回填。
`grant_id` 列是 P0-1「同一设备多个 MCP Client 可区分」在审计面的落地；
在它落地之前，审计只能回答「哪台设备」，stderr 才能回答「哪个 Client」。

#### 6.5.4 写入时机与策略

**判据：审计记录的是「一次针对具体工具的数据读取尝试」**，
即「已经进入 `executeTool`」的调用。被拒绝受理的不算读取，因此不入表。

| 场景 | Local（现状，不变） | Remote（新增） |
|---|---|---|
| 只读工具成功 | **不记** | **记**（`success=1`） |
| 只读工具失败（scope 不足 / 参数非法 / 业务错误） | **不记** | **记**（`error_code`） |
| 写工具成功/失败 | 记 | 第一版无写工具 |
| **受理前拒绝**：开关关闭 / 帧超限 / 未知 `type` / deadline 已过 / tool 不在白名单 | — | **不记库**，只记 stderr + `remote:diagnose` 计数器 |

**为什么「受理前拒绝」不审计**（这是刻意的，不是遗漏）：

1. 三者都**没有发生读取**——开关关闭时一个字节的业务数据都没碰。
   把它们记成"一次访问"，会让审计表里充满「没读到任何东西」的行。
2. **写放大**：`REMOTE_DISABLED` 期间 Cloud 若仍在重试，每帧写一行会
   在不该有写入的时刻制造写入（甚至可能正是磁盘满的诱因）。
3. 它们的可观测性另有出口：`remote:diagnose` 暴露
   `rejectedBeforeAdmission: { disabled, tooLarge, expired, notAllowed }` 四个计数，
   排查时看得到，但不污染审计表。

**由此得到的可检验承诺**：审计表里每一行都对应一次**真实的工具读取尝试**。
这也是「不承诺审计绝对完整」（§6.5.10）之外的另一半诚实边界。

**Remote 只读也记**是刻意与 Local 不同的：远程访问的每一次数据读取都必须留痕，
否则「谁在什么时候读了我的记录」无从回答。Local 保持原状以免给现有库凭空涨量。

> 注意：上表的 `success` 列只表达 **S-B（业务执行）**，不表达审计本身是否写成。
> 三者的分离见 §6.5.5——把「审计写失败」写进 `success=false` 会让统计里出现
> 一批「业务成功但被记成失败」的行，反而污染审计。

#### 6.5.4.1 Remote 审计的逐阶段口径（Phase 1.1B 定稿，唯一权威）

`executeTool` 不写审计，只返回 `stage`。Remote 的 `request-handler` 在
**准入链的单一出口**统一记账，保证「一次 `req` 至多一行审计」。

| 场景 | 是否记 | `success` | `error_code` | 说明 |
|---|---|---|---|---|
| 准入失败：开关 off / blocked | **不记** | — | — | 请求根本没被受理；记了等于让关机也有噪声 |
| 准入失败：帧过大 / JSON 坏 | **不记** | — | — | 同上 |
| 准入失败：deadline 已过 | **不记** | — | — | 未进入业务层，且 `REQUEST_TIMEOUT` 由 Cloud 侧也会判 |
| 准入失败：`grant_ctx` 无效 / epoch 过期 | **记** | `false` | `GRANT_CONTEXT_INVALID` | 授权异常必须留痕 |
| 准入失败：`bound_user_id` 不匹配 | **记** | `false` | `USER_MISMATCH` | 安全事件 |
| 准入失败：工具不在 `effectiveTools` | **记** | `false` | `TOOL_NOT_ALLOWED` | 越权尝试 |
| 准入失败：scope 不足 | **记** | `false` | `SCOPE_DENIED` | 越权尝试 |
| 准入失败：`request_hash` 不一致 | **记** | `false` | `PROTOCOL_VIOLATION` | 内容被替换 |
| 缓存命中（回放） | **记** | `cached.ok` | 成功为空；失败继承 `cached.error.code` | 按缓存结果记录，不重新执行工具（`meta.cached=true` 不进审计列） |
| `executeTool` 成功 | **记** | `true` | — | **只读也记** |
| `executeTool` 业务失败 | **记** | `false` | 映射后的 Remote 码 | 见 §6.5.4.2 |
| 取消（`cancel`） | **不新增审计** | — | — | V1 同步 handler 在执行期间**无法处理** cancel（`beginInflight → put/drop` 在同一同步块，见 §6.5.11）；执行完成后收到 cancel 一律忽略：保留已有结果与已有审计，不额外生成取消审计 |

> **缓存回放的审计判据（Phase 3.4.5 修正）**：`request-handler.ts` 的实现是
> `success: cached.ok`、`errorCode: cached.ok ? null : cached.error.code`。
> 因此：成功缓存回放记成功；**失败缓存回放记失败**并保留原 Remote 错误码；
> 回放**不重新执行**业务工具（同一 `delivery_id` 不产生第二次读取）。
> **不得**把「缓存命中」一概记为成功。

> **V1 可达性（Phase 3.4.4 修正）**：上表「取消」**不是**「业务已开始、因取消而
> 丢弃结果」——那条路径在当前 V1 结构上不可达：`handleRequest()` 的执行链没有
> 让出事件循环的 `await`（`executeTool()` 是同步函数，Remote 的 8 个只读工具全在
> 同一同步块内跑完），执行期间到达的 cancel 帧无法被处理；
> `handleCancel()` 采用状态零变化语义（不清缓存、不改审计、不动 grant 上下文）。
> 若未来引入可中断的异步 handler，必须重新定义取消语义（何时记审计、是否发
> `res`、是否清缓存），当前**不实现、也不提前承诺**。协议侧的四种接收态见协议
> 运行时 §7.5 / §8.7。

**四条硬约束**：

1. **不重复记账**：上表每行对应至多一行审计。实现上由单出口完成，
   分支内**不得**再调 `writeAudit`。
2. **scope 双重校验**：准入链第 7 步（缓存之前）判一次，`executeTool` 内部再判一次。
   两次都保留——前者保证「缓存不被越权命中」，后者是结构保证。
   只有第 7 步失败的那次会记账（`stage='scope'` 那次不会被执行到）。
3. **缓存不得先于授权**：`(grant_ctx, delivery_id)` 的查询**必须**在
   开关 / deadline / grant / scope / `request_hash` 之后（协议 §8.5）。
4. **审计失败不改写结果**：见 §6.5.5 的三段分离。

#### 6.5.4.2 业务错误如何落审计

`executeTool` 失败时返回 Local 码 + `stage`。Remote 先按架构设计 §6.8.1 映射成
Remote 码，**再用 Remote 码写审计**（不是 Local 码）：

| `stage` | Local 码 | 审计里的 `error_code` |
|---|---|---|
| `tool` | `VALIDATION_ERROR` | `TOOL_NOT_ALLOWED` |
| `scope` | `PERMISSION_DENIED` | `SCOPE_DENIED` |
| `params` | `VALIDATION_ERROR` | `INVALID_ARGUMENTS` |
| `handler` | `NOT_FOUND` | `NOT_FOUND` |
| `handler` | 其余 / 未知异常 | `INTERNAL_ERROR` |

**审计表不存在的列**：`grant_id`、`request_id`（1.1 零迁移约束）。
它们只进 Desktop stderr（`[remote] tool=… grant=… req=…`），
**且 stderr 里也不许出现参数、结果、token**（§6.5.8 哨兵测试覆盖 stdout/stderr）。

#### 6.5.5 审计写入失败：三段状态必须分离（Phase 1.0.2 定稿）
**问题（Phase 1.0.1 的表述不充分）**：原文只说「审计写失败不把查询报成失败」，
但没有说明「那审计到底算不算数」，也没有禁止「声称审计完整」。
这会让实现者与使用者都误以为「每次远程读取都有记录」。

**决策：把三件事拆成三个独立状态，任何一处都不得合并成一个 `success`。**

| 状态 | 含义 | 存哪 | 谁能看到 | 失败时 `res` 长什么样 |
|---|---|---|---|---|
| **S-A 准入是否通过** | 开关 / 帧大小 / deadline / 白名单 / scope 全过 | 不持久化 | Cloud + AI（通过 `res.error.code`） | `ok:false` + 具体错误码 |
| **S-B 业务是否执行成功** | `executeTool` 是否返回数据 | `mcp_operation_log.success` + `res.ok` | 本地 + Cloud | `ok:false` + 业务错误码 |
| **S-C 审计是否写入成功** | 那一行 `mcp_operation_log` 有没有落库 | 内存计数器（见下） | **仅本地**（设置页 + diagnose） | **不影响 `res`** |

**硬规则**：

1. `res.ok` 只由 S-A 与 S-B 决定。**S-C 失败时 `res` 保持 `ok:true`**——
   否则磁盘故障会被伪装成业务错误，AI 会去改参数重试，而重试永远失败。
2. S-C 的状态**不通过协议帧回传**。Cloud 不需要知道用户磁盘的健康状况；
   把它放进 `res` 只会多一条泄露本地状态的通道。
3. 三者在同一次调用里可以出现「S-A 通过 + S-B 成功 + S-C 失败」的组合，
   这是**正常且必须被支持**的组合，不是异常路径。

#### 6.5.5.1 S-C 的判据必须是「真的写进去了」（Phase 1.1B.1 修订）

**问题**：Phase 1.1B 的实现里，`writeAudit()` 为了「审计失败不把业务报成失败」
而**自己 catch 掉异常**。Remote 侧调用它，于是永远得到「成功」——
`consecutiveFailures` 永远是 0，设置页那条「最近 N 次远程访问未能写入审计」
的告警是个摆设。**它比没有还糟**：它让用户相信审计是完整的。

**决策**：审计写入拆成两层，Local 的外部行为一字不变。

| 层 | 签名 | 行为 | 谁用 |
|---|---|---|---|
| 底层 | `writeAuditResult(db, entry): boolean` | SQL 失败**抛出**；成功返回 `changes === 1` | Remote |
| 旧入口 | `writeAudit(db, entry): void` | 内部 try/catch，失败打日志 | Local（**零改动**） |

**判据不只是「没抛错」**：还要求 `changes === 1`。一条被 `INSERT OR IGNORE`
之类语义静默丢弃的写入，在「没抛错」的判据下会被当成成功。

**S-C 失败的计数口径**：

| 字段 | 语义 | 归零时机 |
|---|---|---|
| `consecutiveFailures` | 连续失败次数 | 任意一次成功写入 |
| `totalFailures` | 本次运行累计失败次数 | 进程重启 |
| `lastFailureAt` | 最近一次失败的 epoch | **不清零**（重启才清） |

三者**只在主进程内存**：不落盘、不补写历史、不做熔断。
「此前漏掉的记录」永远不会被补上，界面必须如实这么说。

**日志纪律**：失败只报次数，**绝不打印异常对象**。better-sqlite3 的报错里带
SQL 片段与数据库绝对路径，而那已经是「不该失败」的路径——把它的堆栈打进日志
等于用一次审计故障换来一份路径与结构泄露。

**验证方式必须是真失败**：注入一个「会抛异常的假 audit 回调」只测到调用方的
`try/catch`，测不到这条链路。正确做法是**真的把表删掉**（`DROP TABLE
mcp_operation_log`），让 SQLite 报错，再断言业务仍成功、计数真的涨了、日志里
没有 `SQLITE` / `.db` / 参数（`tests/integration/remote-audit-failure.test.ts`）。

#### 6.5.6 第一版审计策略：best-effort（已确定决策）

| 项 | 规则 |
|---|---|
| 承诺 | 每次远程工具调用都**尝试**写入一条审计记录 |
| 写入时机 | `executeTool` 返回后（成功或失败），`ctx.audit` 由 Remote 侧注入 |
| 成功 | 正常返回结果；计数器 `consecutiveFailures` 归零 |
| 失败 | 结果**仍正常返回**；`console.error('[remote] audit write failed', err)`；计数器递增 |
| 可观测 | 内存维护 `{ consecutiveFailures, lastFailureAt, totalFailures, lastErrorKind }`，通过 `remote:status` / `remote:diagnose` 暴露 |
| **计数器生命周期** | **纯进程内状态**：随主进程启动归零，**不落盘、不进 SQLite、不跨重启累计**（见下方说明） |
| 界面 | 设置页「远程访问」区在 `consecutiveFailures > 0` 时显示**告警条**：「最近 N 次远程访问未能写入审计记录」+ 最近失败时间 + 「重试写入」按钮（可选） |
| 恢复 | 下一次写入成功后 `consecutiveFailures = 0`；`lastFailureAt` **保留**（仅限本次进程内） |
| 熔断 | 第一版**不熔断**（见 §6.5.7） |

**计数器是进程内状态（Phase 1.0.3 明确）**：

| 事实 | 后果 | 允许的说法 | **禁止的说法** |
|---|---|---|---|
| `consecutiveFailures` / `totalFailures` / `lastFailureAt` 只存在主进程内存 | 应用重启后全部归零 | 「本次运行以来未出现审计写入失败」 | ❌「审计已恢复正常」「历史缺口已补齐」「从未失败过」 |
| 重启后计数为 0 **不表示**之前缺的记录被补写 | 缺口在 `mcp_operation_log` 里永久缺失 | 「重启会清空计数器；此前未写成的记录不会补写」 | ❌「重启后计数归零，说明审计链路已修复」 |

**UI 层同样受此约束**：设置页不得把「重启后告警条消失」呈现为「问题已解决」——
告警条消失只能说明**本次进程内**还没有失败。这是 best-effort 的诚实边界，
也是 §6.5.10 承诺边界的一部分。

**明确不得声称**：

- ❌ 不得在文档、UI 或日志里说「远程访问的每一次读取都有审计记录」。
- ✅ 只能说「每次远程访问都会尝试写入本地审计；失败会计数并在界面告警」。

**为什么不做成准入条件（硬失败）**：审计是事后追责，不是准入控制。
把它变成硬失败会让「磁盘满 / SQLite 临时锁」升级为「远程功能全挂」，
而用户此时最需要的恰恰是「先能查，再修磁盘」。代价是承认存在
「查到了但没记上」的窗口——这个窗口**必须靠界面告知用户**，而不是藏在文档里。

#### 6.5.7 熔断策略：保留为 `OQ-5`（未定稿）

第一版**不实现熔断**。Phase 1.4 评估时至少需要定清以下条件：

| # | 待定条件 | 为什么需要单独定 |
|---|---|---|
| 1 | 连续失败次数阈值 | 太敏感（1 次就断）会让瞬时锁误伤；太钝（100 次）失去意义 |
| 2 | 失败持续时间 | 单次磁盘满 vs 长期只读挂载，处置不同 |
| 3 | 磁盘空间阈值 | 与「SQLite 写入异常」是两种不同原因，可能需要不同响应 |
| 4 | 可识别的错误类型 | `SQLITE_FULL` / `SQLITE_READONLY` / `SQLITE_BUSY` / 其他——只有前两种值得熔断 |
| 5 | 恢复后的状态 | 磁盘腾出空间后是自动恢复，还是必须用户手动重开？ |
| 6 | 是否要求用户重新开启远程访问 | 熔断后若静默自动恢复，等于没熔断；若要求手动，用户可能长时间以为「AI 坏了」 |

`OQ-5` 状态：**OPEN QUESTION，未定稿**。本节只登记待评估条件，不预设结论。
**倾向**（非决策）：只有在可识别为 `SQLITE_FULL` / `SQLITE_READONLY` 且连续失败
≥ 5 次时，暂停远程并在界面要求用户处理；其余错误只告警。

#### 6.5.8 分期范围

| 阶段 | 审计失败相关范围 | 明确不做 |
|---|---|---|
| **Phase 1.1B** | 计数器 + stderr 告警 + 设置页告警条 + `remote:diagnose` 输出 | 熔断、自动关闭开关、自动重试写入、**计数器持久化** |
| **Phase 1.4** | 评估 §6.5.7 的 6 个条件；若决定熔断，实现「暂停 + 用户手动重开」 | E2E 加密、写入工具 |

> **1.1B 不持久化审计计数**是刻意的：一旦落盘，就会引出「重启后要不要恢复告警条」
> 「跨版本怎么迁移计数」等一串问题，而它并不提升安全性——真正的记录是
> `mcp_operation_log` 里的行，计数器只是**当下**的可观测性。

#### 6.5.9 禁止进入任何日志/审计的字段

`arguments`（全部）、`data` / `structuredContent`（全部）、`note`、`title`、
`body`、`summary`、搜索关键词、URL、文件名、`device_token`、`claim_secret`、
`access token`、Ed25519 私钥。

验收方式：跑一次带独特哨兵字符串（如 `SENTINEL-7f3a9c`）的 `search_records`，
再对 `mcp_operation_log` 全表与 Cloud 日志文件 grep 该字符串，必须 0 命中。

#### 6.5.10 审计可靠性的安全承诺边界（必须写进 UI 文案）

| 承诺级别 | 内容 | 是否声称 |
|---|---|---|
| ✅ 强承诺 | 「每次远程调用都会**尝试**写入本地审计」 | 是 |
| ✅ 强承诺 | 「审计写入失败会计数，并在设置页明确告警」 | 是 |
| ✅ 强承诺 | 「审计记录不含参数、结果、搜索词或任何正文」 | 是 |
| ❌ 不承诺 | 「每次远程读取都有审计记录」 | **否** |
| ❌ 不承诺 | 「审计记录不可篡改」 | **否**（本地 SQLite，用户有完全控制权） |
| ❌ 不承诺 | 「审计崩溃后不丢失」 | **否**（无 WAL 保证的跨进程语义） |

**最后两条尤其重要**：审计是给**用户自己**看的追踪，不是给第三方取证用的
防篡改日志。任何对外表述（README、App 描述、隐私政策）都不得暗示后者。
若未来需要「可对外举证」的审计，那是另一个功能（需要签名链 + 外部锚定），
不在 Remote MCP 第一版范围内。

#### 6.5.11 审计与投递结果的关系（Phase 3.4.3 初稿，3.4.4 精度修正）

**规则（一句话）**：**审计记录证明本地业务执行或读取发生过，不代表调用方一定
收到了执行结果；`success` / `error_code` 只由 Desktop 的实际执行结果与本地
deadline 决定，不能由 Cloud 返回给调用方的错误码反推。**

Desktop 写审计与 Cloud 结算请求是两个独立事实：Cloud 可能因自己的 deadline、
客户端取消或 Grant 撤销先结算、并忽略随后到达的 `res`，但那一层结论不改变本地
执行链留下了什么。逐分支对照（全部来自 `request-handler.ts`）：

| 本地情况 | 审计 | 缓存 / 投递 |
|---|---|---|
| 本地执行成功，且通过本地 deadline | `success=true` | 正常写结果缓存；Cloud 即使已结算，也可能忽略这条迟到的 `res` |
| 本地执行期间超过本地 deadline（`nowMono() >= expiresAtMono`） | `success=false`，`REQUEST_TIMEOUT` | 删除 inflight 占位（`cache.drop`）；**不落成功结果、不发 `res`**（`deliver=false`） |
| 本地执行发生业务错误，且未超过 deadline | `success=false`，写映射后的 Remote 错误码 | 缓存这条已发送的错误结果（同 `delivery_id` 重投走回放） |
| 已完成后收到 `cancel` | **不改写**已有审计 | **不删除**已完成缓存（协议运行时 §8.7） |
| 执行开始前被拒绝（开关关闭 / 帧超限 / deadline 已过 / 未进入 `executeTool`） | 不写成功读取审计（越权 / 授权异常仍记 `success=false`） | 无结果可缓存；口径见 §6.5.4.1 |

**缓存回放不在本表内**：它没有发生新的本地执行，审计按缓存结果写
（`success=cached.ok`，失败保留原 Remote 错误码），逐行口径见 §6.5.4.1；
本节不重复定义，避免两处口径分叉。

**明确禁止**（五条都是「为了让两边的结果看起来一致」而破坏事实）：

1. ❌ 由 Cloud 的 `REQUEST_TIMEOUT` / `REQUEST_CANCELLED` / `GRANT_REVOKED` 反推
   Desktop 的 `success`——既不能推成 `true`，也不能推成 `false`。
2. ❌ 为匹配调用方看到的错误码，删除、改写或补写审计行。
3. ❌ 把「取消」实现成「清缓存 + 删审计」——`cancel` 只影响投递，不回溯本地事实。
   协议运行时 §8.7 已定稿：**已完成后又收到 `cancel` 一律忽略，不修改缓存、不改审计**。
4. ❌ 把「Cloud 取消」解释成「本地读取一定没发生」；反向同样禁止——审计里有成功行，
   **不等于**调用方收到了数据（迟到 `res` 会被 Cloud 按已结算忽略）。
5. ❌ 用审计行数反推投递成功率。

> **第二行的 `success=false` 同样不是「没读过」**：它表示本地执行完成时已越过
> 本地 deadline，结果按协议 §7.4 丢弃。审计记的是「执行未能按期交付」这一本地
> 事实，与第一行的时间事实并不矛盾。

**与协议的分工**：`cancel` 的四种接收态（排队中 / 执行中 / 已完成 / 未知 `id`）与
「Cloud 只在 `req` 真的写出之后才发 `cancel`」见协议运行时 §7.5；「已完成后又收到
`cancel`」见 §8.7。本节只声明审计侧的判据，不新增任何协议语义。

**落地**：`Desktop/src/main/remote/request-handler.ts` 头注释「Remote Audit 记录的
是本地事实（P2-3 口径固化）」＋ 执行完成后的 deadline 分支（`cache.drop` /
`success=false` / `REQUEST_TIMEOUT` / `deliver=false`）；本节是该实现在安全文档侧
的权威表述。

---

## 7. 威胁模型

| # | 威胁 | 前提 | 影响 | 缓解 | 残余风险 |
|---|---|---|---|---|---|
| T1 | 恶意 MCP Client 骗取授权 | 用户点了「允许」 | 读取 4 个 scope 内的数据 | 授权页逐项列 scope + 明确「这会读取你的…」；可随时撤销 | 用户不看就点 |
| T2 | 授权码拦截 | 中间人 | 换取会话 | 全链路 TLS + PKCE + 60s + 一次性 | TLS 被破（超出范围） |
| T3 | access token 泄露 | 日志/内存 dump | 15 分钟内可读数据 | 短 exp + `aud` 绑定 + 不落库 | 15 分钟窗口 |
| T4 | device_token 泄露 | 本机文件被读 | 冒充设备上线 | 私钥 safeStorage 加密；token 只存哈希；可撤销 | 本机已被完全控制（超出范围） |
| T5 | Cloud 数据库泄露 | 拖库 | 拿到身份与设备元数据 | 无业务数据；token 只存哈希；公钥本身不是秘密 | 用户身份关联泄露 |
| T6 | 内鬼 / 运维看数据 | 有 Cloud 主机权限 | 流量里的记录正文 | 不落库不落日志；E2E 加密（Phase 1.5 可选） | 内存可见 |
| T7 | 跨用户越权 | 改 id | 读别人数据 | `user_id` 不来自请求体；`(user_id, device_id)` 复合路由；Desktop 单用户库 | — |
| T8 | 重放请求 | 截获一次请求 | 重复执行 | `jti` 告警 + `delivery_id` 回放缓存（256/60s，断线即清） | 60 秒内的首次重放可能被执行一次（只读，无副作用） |
| T9 | 设备被撤销后仍能收请求 | 撤销时连接未清 | 越权 | **先持久化 `status='revoked'`**，再删路由 + 断连；转发前查状态 ⇒ 清理失败也不会放行 | 正在转发途中的单条请求 |
| T9b | 本地已关闭但 Cloud 仍认为在线 | `suspend` 请求失败 | 继续路由 | **本地开关是准入判定**（收到 `req` 直接拒），Cloud 状态只影响「会不会发过来」 | 一条已发出的请求会收到 `REMOTE_DISABLED` |
| T9c | 撤销 grant 误伤其它 client | 撤销实现按 user 批量 | 用户其它 AI 客户端失效 | 按 `grant_id` 精确撤销；只有删账号才级联 | — |
| T10 | 伪造 Host 头 / DNS rebinding | 用户在浏览器访问恶意页 | 打到 Gateway | `hostHeaderValidationResponse` + `originValidationResponse`（SDK 已提供） | — |
| T11 | 资源耗尽 | 大量并发请求 | Gateway/Desktop 被打满 | 每 user 并发上限（4）+ 每设备并发上限（2）+ 请求体上限（256 KB）+ 严格 `limit` 上限 | — |
| T12 | 工具白名单漂移 | Cloud 与 Desktop 版本不同 | 越权调用 | 两端各存白名单 + 合同测试断言一致；Desktop 拒绝时返回 `TOOL_NOT_ALLOWED`（不是断连） | — |
| T13 | 本地开关关闭后仍可访问 | 只断连不撤授权 | 重连即恢复 | 关开关先写 `local_state`；重开需用户再次确认；`suspended` 只是异步跟随 | — |
| T14 | 协议降级 | 中间人/旧客户端 | 绕过新校验 | 版本区间协商，无交集即 close `4002`，不静默降级 | — |
| T15 | 伪造设备领取凭证 | 已持有用户 Bearer | 接管他人设备 | 领取需 `claim_secret`（300s、一次、只出现一次）；条件 UPDATE 防重复 | 用户 Bearer + 本机文件同时被控（超出范围） |
| T16 | 轮换后旧连接继续用 | 轮换不清连接 | 旧会话语义越权 | 轮换 = 覆盖公钥与 token → 标记 `rotating` → 删路由 → close `4010` | 单条在途请求 |
| T17 | 用户切换后继承设备绑定 | A 登出、B 登录，device.json 未校验 | B 看到 A 的设备与授权状态；审计污染 | `boundUserId` 比对，不匹配强制 `blocked` + 要求解绑（§2.6.4） | 用户主动解绑前无法使用远程（可接受） |
| T18 | 审计写失败被当成业务失败 | 三段状态合并 | AI 误判可重试；审计统计被污染 | §6.5.5 三段分离；`res.ok` 不含 S-C | 「查到但没记上」窗口（UI 告警） |
| T19 | `delivery_id` 被替换请求内容 | 只在 Cloud 内生成 | 回放错误结果给新请求 | `request_hash` 校验，不一致 → `PROTOCOL_VIOLATION`（协议 §8.2） | — |

### 7.1 安全集成测试矩阵（Phase 1.0.2 新增，必须进各阶段验收）

**这不是"建议加的测试"，是发布阻断项的清单。** 每项都必须有明确阶段、位置、
预期结果与阻断级别；实现时按此表建用例，缺项不得宣称阶段完成。

| # | 测试 | 阶段 | 位置 | 预期结果 | 发布阻断 |
|---|---|---|---|---|---|
| **ST-1** | 用户 A 的 MCP Grant + 用户 B 的设备 | 1.2 | Cloud | 转发前查 `grant.user_id ≠ device.user_id` → `USER_MISMATCH`，**不转发**到设备 | ✅ 是 |
| **ST-2** | 设备 A 的 `device_token` + 设备 B 的签名 | 1.2 | Cloud | 握手第 6 步用 A 的公钥验 B 的签名失败 → close `4001`，不建立连接 | ✅ 是 |
| **ST-3** | 设备轮换后，旧连接发送新 `req` | 1.2 | Cloud | ② 之后该 `connection_id` 已标 `rotating` → 回 `DEVICE_UNAUTHORIZED`，**不进 Desktop** | ✅ 是 |
| **ST-4** | 用户 A 登出后用户 B 登录 | 1.1B | Desktop | `device.boundUserId ≠ uB` → `remote.enabled=false`、`linkState='blocked'`、零出站连接；界面显示解绑提示 | ✅ 是 |
| **ST-5** | 远程开关关闭时同时到达 `req` | 1.1B | Desktop | 不进入 `executeTool`（service 调用次数断言 0）→ `REMOTE_DISABLED`；**不写审计**（受理前拒绝，§6.5.4）；`rejectedBeforeAdmission.disabled` +1 | ✅ 是 |
| **ST-6** | 同一 `delivery_id` + 不同 `request_hash` | 1.1B | Desktop | `PROTOCOL_VIOLATION`，不执行、不污染缓存、记 stderr；原缓存条目**不被覆盖** | ✅ 是 |
| **ST-7** | 同一 `delivery_id` + 同一 `request_hash` 并发到达 | 1.1B | Desktop | 只执行一次（`exec_id` 计数 = 1），两次都收到同一结果（第二次 `meta.cached=true`） | ✅ 是 |
| **ST-8** | 不同 `delivery_id` 相同 tool/arguments | 1.1B | Desktop | 独立执行（`exec_id` 计数 = 2）；**第二次能看到第一次之后新增的数据**（构造：两次调用之间插一行记录） | ✅ 是 |
| **ST-9** | 系统时间前后调整 | 1.1B | Desktop | 用假 clock 把 `Date.now()` 前跳 1 小时 / 后跳 1 小时；本地 deadline 仍按 monotonic 到期（在 15s 内超时），不被延长或提前 | ✅ 是 |
| **ST-10** | 审计数据库写入失败 | 1.1B | Desktop | 注入 `writeAudit` 抛错：`res.ok=true` 且结果正确；`consecutiveFailures=1`；`remote:status` 暴露；stderr 有告警；**下一行审计成功即归零** | ✅ 是 |
| **ST-11** | Cloud 重启后 Desktop 自动恢复连接 | 1.2 | Integration | 退避重连成功；**不重放**任何旧 `delivery_id`（缓存已清空）；Cloud 侧旧在途请求已以 `DEVICE_OFFLINE` 结束 | ✅ 是 |
| **ST-12** | 设备 Token 被撤销后继续握手 | 1.2 | Cloud | 第 3 步 `status='revoked'` → close `4003`；且路由表无残留（`lookup` 为 null） | ✅ 是 |

**Phase 1.2B.1 的落点与结果**（三条都在连接层，不依赖 `req` 转发）：

| ST | 落点 | 结果 |
|---|---|---|
| ST-2 | `cloud/tests/link/link-server.test.ts` B 组：A 的 token + B 的私钥签名，且 `hello.device_id` 写成 A | ✅ close `4001`。**两个判据都在**：签名用 A 的公钥验失败，以及 `device_id ≠ token 对应设备` |
| ST-11 | 同文件 D 组：旧实例关停 → 新实例起来 → registry 为空 → 重新握手成功 | ✅。「不重放旧 `delivery_id`」这一半**要等 1.2B.2 的缓存**才有对象可测——现在没有 `req`，也就没有 `delivery_id`。如实标注为部分覆盖 |
| ST-12 | 同文件 G 组：先落库 `revoked`，再 `disconnectDevice`，再用旧 token 握手 | ✅ close `4003` + `lookupByDevice` 为 null；另有故障注入变体（`unbind` 抛错后仍拒绝） |

**Phase 1.2B.1.2 补强**（`cloud/tests/link/link-concurrency.test.ts`，16 条）：

ST-12 原来的落点验证的是「撤销**之后**握手被拒」——串行场景。并发场景
（撤停留尚未 bind）在 1.2B.1 里会漏：清理查不到连接，握手随后 bind。
现在由 T5/T6（撤停先提交）与 T7/T8（握手先持锁）覆盖，判据是
`pg_stat_activity` 的锁等待 + 终态三重断言（`lookupByDevice` / `connectionCount` /
`inspect`）。

**补充五项（与 §2.6 生命周期、§8.5 竞态直接相关）**：

| # | 测试 | 阶段 | 位置 | 预期结果 | 发布阻断 |
|---|---|---|---|---|---|
| **ST-13** | 登出后 Cloud 侧仍持有旧 connection | 1.1B + 1.2 | Integration | 登出 → 断连 + `suspend`；Cloud 连接表无该项；后续 `tools/call` 返回 `DEVICE_OFFLINE`（不是超时） | ✅ 是 |
| **ST-14** | 「忘记设备」时 Cloud 不可达 | 1.1B | Desktop | 本地仍完成 ①②④；`device.json` 已删；界面提示「云端记录可能仍在」；**不无限重试** | ✅ 是 |
| **ST-15** | 同一用户重登（`boundUserId` 匹配） | 1.1B | Desktop | 允许 resume，**不要求**重新输入确认码；`enabled` 仍为 `false`（需用户手动开） | ❌ 否（体验项） |
| **ST-16** | 同一 `delivery_id` 执行中关闭开关，随后重复投递到达 | 1.1B | Desktop | 重投**重新走完整准入**，第 1 步即拒 → `REMOTE_DISABLED`；**不返回执行中请求的结果、不命中缓存**；`executeTool` 调用次数仍为 1（未因重投再执行）；缓存已在关闭时清空 | ✅ 是 |
| **ST-17** | 用户切换后崩溃恢复（A 绑定 → 切到 B → 关闭开关 → 主进程异常退出 → 重启） | 1.1B | Desktop | 主进程启动即校验 `boundUserId ≠ 当前账户` 且 `enabled=false` → **零出站连接、`linkState='blocked'`**；校验发生在 `RemoteService` 初始化，**不依赖渲染层加载或用户进入设置页** | ✅ 是 |

**Phase 0（P0-1 / P0-2）新增九项**：

| # | 测试 | 阶段 | 位置 | 预期结果 | 发布阻断 |
|---|---|---|---|---|---|
| **ST-18** | `req` 的 `grant_ctx` 缺失 / 未知 / 已过期 | 1.1B | Desktop | `GRANT_CONTEXT_INVALID`；**不进入 `executeTool`、不查缓存**（service 调用次数 0） | ✅ 是 |
| **ST-19** | 上下文 `bound_user_id` ≠ 本机 `boundUserId` | 1.1B | Desktop | `USER_MISMATCH`；清空全部上下文；`linkState='blocked'`；零出站连接 | ✅ 是 |
| **ST-20** | 同设备两个 grant、scope 不同：A 无 `coffee:read`，B 有 | 1.1B | Desktop | A 的 `list_beans` → `SCOPE_DENIED`；B 的同一调用成功；**两次都不得命中对方的缓存** | ✅ 是 |
| **ST-21** | 撤销 grant A 后，A 的旧 `delivery_id` 重投 | 1.1B | Desktop | 上下文已移除 → `GRANT_CONTEXT_INVALID`；**撤销前的缓存不得回放**；同设备 grant B 的缓存与调用不受影响 | ✅ 是 |
| **ST-22** | 撤销 grant A 时 A 有执行中请求 | 1.1B | Desktop | handler 完成后**不回传数据**，回 `GRANT_REVOKED`，不写缓存；B 不受影响 | ✅ 是 |
| **ST-23** | 重复 / 乱序 / `epoch` 回退的 `grant_update` | 1.1B | Desktop | 丢弃且状态不变（幂等）；仅 `epoch > 当前` 生效 | ✅ 是 |
| **ST-24** | 重连后 `hello_ok.grants` 全量替换 | 1.1B | Desktop | 不在快照中的旧 `grant_ctx` 立即失效；其缓存同步清除 | ✅ 是 |
| **ST-25** | 同一 access token 连续 10 次 `tools/call`（同 `jti`） | 1.3 | Cloud | **全部成功**；不得因 `jti` 重复被拒（P0-2 回归门禁） | ✅ 是 |
| **ST-26** | 同一 token 并发 2 个 `tools/call`，来源指纹不同 | 1.3 | Cloud | 两个调用均成功；`jti` 重复只产生告警/审计，**不产生 4xx** | ✅ 是（告警不阻断） |

**ST-18 ~ ST-24 的分工**：18 测「引用无效」，19 测「跨用户」，20 测「多 Client
scope 隔离」，21 测「撤销后缓存」，22 测「撤销时在途」，23 测「版本幂等」，
24 测「重连快照」。它们共同回答 P0-1 的核心问题——**Desktop 能否在请求级别
识别并约束具体 Grant**。ST-25/26 是 P0-2 的回归门禁：任何「按 `jti` 去重」的
实现都会让它们失败。

**ST-16 与 ST-5 的区别**：ST-5 测「关闭时**新**请求到达」；ST-16 测「**已有执行中请求**
+ 同 `delivery_id` 重投」，它验证的是「缓存命中不能早于准入」（协议 §8.5 R1）。
两条都过，才能说「缓存不构成越权路径」。

**ST-17 的关键断言是「时机」而不是「结果」**：结果（不连接）容易做到，难的是
**不依赖 UI**。测试必须在「不创建 BrowserWindow」的 headless 主进程里跑，
否则它只能证明「用户打开设置页后才安全」——那已经太晚了。

**矩阵与阶段的关系**：1.1A 不含任何一项（它不接远程请求）——这是拆分 1.1A/1.1B
的直接理由之一。1.1B 必须通过 **ST-4 ~ ST-10、ST-13 ~ ST-24**；1.2 必须通过
ST-1 ~ ST-3、ST-11 ~ ST-12；1.3 必须通过 **ST-25 ~ ST-26**。
**任一 ✅ 项未通过，不得进入下一阶段。**

**阻断级别只有两档，没有第三档**：`✅ 是` = 未通过不得发布、不得进入下一阶段；
`❌ 否` = 允许带缺陷发布，但必须登记为已知问题。**`❌` 只能用于体验项**
（当前仅 ST-15），任何涉及越权、数据外泄、审计缺失的用例都必须是 `✅`。

#### 7.1.1 ST-4 / ST-5 / ST-6 / ST-7 / ST-9 / ST-10 的实现落点（Phase 1.1B.1）

用例编号与阻断级别**不变**；这里只记录它们最终落在哪个文件，避免「矩阵里有、
代码里没有」：

| 用例 | 落点 | 断言方式 |
|---|---|---|
| ST-4（用户切换不继承授权） | `remote-user-gate.test.ts` | 断言 **WebSocketFactory 调用次数 = 0**（不是看状态字段——状态可以骗人，工厂被调用说明真的往外连了） |
| ST-5（开关关闭不进执行层） | `remote-admission.test.ts` | 断言业务 Service 调用次数 = 0 且审计行数 = 0 |
| ST-6（同 id 不同 hash） | `remote-admission.test.ts` | 断言**首次投递**即被拒（旧实现只在缓存命中时才比较，等于把指纹退化成缓存键） |
| ST-7（同 id 并发投递） | `remote-admission.test.ts` | 手工制造 inflight 占位，断言只执行一次；语义见协议 §8.3「v1 定稿：拒绝，不排队」 |
| ST-9（系统时间调整） | `remote-admission.test.ts` | 可注入双时钟；断言 epoch 时钟在一次请求里**只被读 1 次** |
| ST-10（审计失败不改业务） | `remote-audit-failure.test.ts` | **真删表**让 SQLite 报错，断言 `res.ok === true`、计数增加、日志无路径/SQL/参数 |

**为什么 ST-4 用「工厂调用次数」而不是状态**：状态是实现的自我描述，
一个「blocked 但仍建了 socket 又立刻关掉」的实现会让状态断言通过，
而「带着旧用户的 device_token 出站过」这个事实已经发生了。

---

## 8. 与 Local MCP 的边界（防回归）

| 要求 | 落地方式 |
|---|---|
| Local 的协议/认证/白名单/幂等逐字不变 | `routeBridgeRequest` 只把「scope+Zod+handler+错误映射」交给 `executeTool`，其余顺序与错误码不动 |
| Remote 不走 socket 绕回 | `src/main/remote/**` **禁止** import `mcp-bridge/**`（结构测试断言） |
| Local token 不出本机 | `src/main/remote/**` 不 import `application/authorization/permission-service.ts`；且 `ToolServices` 类型里没有 `clients` |
| Local 的工具列表不变 | 远程白名单是**新常量** `REMOTE_TOOLS`（8 个），不修改 `TOOL_DEFINITIONS` |
| Local 审计语义不变 | Local 仍「只记写工具」；Remote 由 `ctx.audit` 注入，只读也记 |
| Local 的单测基线不变 | 现有 **949 条**必须全绿（抽取前后逐条等价） |
| Windows Named Pipe 行为不变 | `bridge-contract.ts` / `bridge-server.ts` 零改动 |

**唯一允许触碰的既有代码（Phase 1.1A）**：把 `HANDLERS`、`createShape` 的调用关系
抽到 `src/main/application/mcp-tools/`，`request-router.ts` 改为调用 `executeTool`。
**不新增 `channel` 参数到 `routeBridgeRequest`**（Phase 1.0 的设想）——channel 由
`executeTool` 的 `ctx` 传入，`routeBridgeRequest` 的签名保持不变，减少回归面。

---

## 9. 待确认 / `OPEN QUESTION`

**编号与完整汇总以 `REMOTE_MCP_ARCHITECTURE_DESIGN.md` §7.3 为唯一权威**（共 **23** 项：
`OQ-1`~`OQ-16` 共 16 项 + `OQ-A`~`OQ-F` 共 7 项，字母组的 E 拆为 `OQ-E1`/`OQ-E2`）。
本节只列与安全直接相关的几项，说明其安全含义：

| # | 问题 | 为何无法确定 | 谁决策 | 影响 | 阻塞 1.1 |
|---|---|---|---|---|---|
| OQ-5 | 审计连续失败是否熔断远程开关 | 产品权衡 | 用户 | 1.4 | 否 |
| OQ-6 | 是否需要 E2E 加密（Cloud 只见密文） | 产品权衡；会影响 Cloud 侧过滤能力 | 用户 | 1.5 | 否 |
| OQ-7 | DCR 是否必需 | **规范已把 DCR 标为弃用（`MAY`）**；客户端是否仍要求 DCR 属 `NOT VERIFIED` | 1.3.3 真实联调（三方注册入口已全部预留，不赌单一方式） | 1.3.3 | 否（默认关闭，可按需开启） |
| OQ-8 | 设备确认码是否必须走 Web | 产品流程；取决于是否有 Web 设置页 | 用户 | 1.2 | 否（默认 Web） |
| OQ-9 | 多设备路由策略 | 产品决策 | 用户 | 1.2（默认单连接顶替）、1.4 | 否 |
| OQ-10 | Cloud 审计/日志留存 30 天是否满足合规 | 合规要求外部 | 用户 | 1.2 | 否 |
| OQ-3 | ~~MCP 会话归属（`session_kind` vs `mcp_sessions`）~~ | **已关闭（1.3.0）**：独立 `mcp_sessions`，`auth_sessions` 零改动 | 1.3.0 设计冻结 | **已定稿** | 否 |
| **OQ-16** | **写工具开放后，HTTP 层如何做发送者约束**（DPoP vs per-request nonce vs mTLS） | 只读工具重放无副作用；写工具会改变状态，必须引入发送者约束，但选型取决于真实客户端能力 | 1.5 设计 | 1.5（写工具之前） | 否 |
| OQ-E1 | Electron 主进程 Ed25519 是否与系统 Node 一致 | 系统 Node 已实测，Electron 未验证 | 1.1B 第一天 spike | 1.1B | 否（低风险） |
| OQ-E2 | Windows DPAPI / Linux keyring 的 `safeStorage` 行为 | 需对应实机 | 1.1B 后期 | 1.1B（若含 Windows） | 否，若首发仅 macOS |
