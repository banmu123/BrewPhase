# P2-B2B-5.5A — Remote Write Revocation Contract & User Disclosure 报告

> 阶段目标：把「远程写入撤销」的产品承诺降到与真实能力一致。
> 本轮**只改语义、文案、披露与兼容性元数据**；不改 Lease 执行逻辑、不改
> SQLite 事务、不改 Kill Switch 的时间判定。
>
> 权威定义：`Desktop/docs/REMOTE_MCP_WRITE_REVOCATION_CONTRACT.md`（与本报告同时新增）。

---

## 0. 基线与工作区保护

| 项 | 值 |
|---|---|
| 工作区 | `/tmp/bp-audit`（monorepo：`cloud/` + `Desktop/`） |
| 分支 | `audit/remote-mcp-write-idempotency` |
| HEAD | `396a8817`（与任务书一致，**零 commit / 零 push**） |
| 起始变更数 | 128（46 M + 82 ??） |
| 结束变更数 | 139（新增 11 项：契约文档 + 本报告 + 2 个测试文件 + 其余为本轮改动计入已有条目） |
| 历史报告 | 13 份（5.1 → 5.4）全部存在 |
| Migration | `0007_execution_lease.sql`、`0008_remote_write_control.sql` 存在 |

未触碰主工作区 `promo/mcp-directory-submission`；未 reset / clean / stash；
未读取或写入任何 Production Secret；未删除历史容器。

---

## 1. 旧语义与 5.4 的反例

### 1.1 改动前的对外说法（错误）

- UI DISABLED：「远程写入已完全停止：没有在途操作，也不会再签发新授权。」
  （en：`Remote write is fully stopped: nothing is in flight and no new lease will be issued.`）
- 隐含推论：DISABLED 之后不会有任何写入落库。

### 1.2 5.4 的反例（真实 SIGSTOP，非 mock）

```
beforeCommit 通过 → SIGSTOP → Lease 过期 → Cloud DISABLED → SIGCONT → 旧事务 COMMIT
COMMIT 发生在 DISABLED 之后 663ms；records 1→2；无需新 Lease / 新授权
```

结论：DISABLED 只能证明 **Cloud 侧租约账已排空**，不能证明**所有设备上的
本地事务都已终止**。旧文案是一句错的事实陈述，必须改。

---

## 2. 冻结后的状态机定义

| 状态 | 允许签发新 Lease | 已有 Lease 可执行 | 旧事务可能迟到提交 | 可宣称「写入已停」 |
|---|---|---|---|---|
| ENABLED | ✅ | ✅ | ✅（本来就可能） | ❌ |
| DRAINING | ❌ | ✅（在线且授权上下文有效时） | ✅ | ❌ |
| DISABLED | ❌ | 不新增，但**已通过检查的可能继续** | ✅ | ❌ |
| UNKNOWN | 未知 | 未知 | 未知 | ❌ |

三个核心区分（写进契约文档 §2）：

- **Cloud Lease Accounting Drained**：`outstanding=0` + `drained_at_ms` 落库 —— 已实现、可查。
- **All Desktop Transactions Terminated**：无任何组件持有此信息 —— **不可证明**。
- 因此 `DISABLED` 只等于前者。

本轮未改动任何时间判定与执行路径，只把上述区分写进契约、UI、Tool description 与 API。

---

## 3. UI 文案（四态）

`Desktop/src/renderer/src/i18n/messages/{zh-CN,en-US}/settings.ts`：

| 状态 | 主文案（zh） | 附注 |
|---|---|---|
| ENABLED | 远程写入已启用：系统可以签发新的写入授权。 | — |
| DRAINING | 正在停止新的写入授权：已停止签发，此前已取得授权的操作仍可能完成。 | 设备离线或进程暂停时，操作结果可能延迟确认。 |
| DISABLED | 已停止签发新的写入授权。 | 服务端租约窗口已结束，但此前已通过本地授权检查的操作，仍可能在设备恢复后完成提交。 |
| UNKNOWN | 当前无法确认远程写入状态（未连接或查询失败）。这不代表远程写入已关闭。 | 原因行 + 最近同步时间 |

`RemoteAccessPanel.tsx` 增加 `data-testid="remote-write-control-note"`：DRAINING /
DISABLED 必须渲染附注（短文案不足以说明「旧事务仍可能提交」）。

**未新增 Kill Switch 按钮，未重构页面。**

---

## 4. 版本化用户知情确认

### 4.1 机制

| 项 | 实现 |
|---|---|
| 版本常量 | `REMOTE_WRITE_CONTRACT_VERSION = 1`（`shared/contracts/remote-write.ts`） |
| 存储 | `remote/state.json` 新增可选字段 `writeContract = { version, acceptedAtMs, userId }` |
| 判据 | `remoteWriteContractSatisfied(state, userId)`（纯函数，fail-closed） |
| 强制点 | `RemoteService.enable()`（主进程，落盘之前） |
| IPC | `remote-write:contract`（读）、`remote-write:accept-contract`（确认）、`remote-write:revoke-contract`（撤回） |
| UI | 未确认 → 面板顶部常驻提示 + 开关点击转「阅读并确认」弹窗（6 条 + 未默认勾选的复选框 + 确认按钮） |
| 撤回 | 已确认 → 显示「撤回确认并暂停远程访问」；撤回会清记录 **并** `addPause('user')` |

为什么**不**升 `state.version` 到 4：v3 三个字段语义没变，新增字段可缺省；
`z.object` 对未知键是剥离而非报错，两个方向都兼容，升版本反而多一条可能失败的迁移写盘。

### 4.2 六条披露（与契约 §5.4 一一对应）

1. 使用有时限的执行租约，每次写入要本机确认；
2. Kill Switch 只阻止**新的**租约，不撤回已签发租约；
3. 设备可能在授权检查后被暂停（休眠/卡顿/进程挂起）；
4. 恢复后旧事务可能继续提交——即使 Cloud 显示 DISABLED；
5. 因此 DISABLED 不提供「立即、绝对」撤销保证；
6. 写入超时不要直接重做，先 `get_write_status`。

### 4.3 覆盖的场景

| 场景 | 处理 | 状态 |
|---|---|---|
| 新用户 | 无记录 → 未确认 → `enable()` 拒绝 | ✅ VERIFIED（集成测试） |
| 旧用户升级（v1/v2/v3 迁移） | 迁移显式写 `writeContract: null`，不替用户补签 | ✅ VERIFIED（单测） |
| **已启用远程写入的老用户** | **不强制断连**：设置页常驻提示，下一次显式 `enable()` 强制补签 | ⚠️ PARTIAL（见 §9.2） |
| 多设备账户 | 确认记录在每台设备的 userData 内，互不影响 | ✅ VERIFIED（单测：两目录隔离） |
| 版本升级后重新确认 | 版本号精确相等才算 | ✅ VERIFIED（单测 + 集成） |
| 用户撤回同意 | 清记录 + 暂停 + `enable()` 再次被拒 | ✅ VERIFIED（集成测试） |

关于「撤回」曾经的设计缺口：初版只有确认、没有撤回，本轮补上了 IPC + UI + 测试，
因此这一条从 PARTIAL 升为 VERIFIED。

---

## 5. MCP Tool descriptions

两侧（`cloud/src/mcp-http/tools.ts` 与 `Desktop/src/shared/mcp/tool-schemas.ts`）
逐字符一致，由 `cloud/tests/mcp-http/schema.test.ts` 钉死；本轮新增 4 条语义断言。

| 工具 | 新增内容 |
|---|---|
| `create_record` | two-step approval + execution lease；过期/超时/ACK 丢失 **≠** 失败；不要重建同一条记录，先查 status |
| `update_record` | 同上（并保留 STALE_RECORD 说明） |
| `create_tag` | 同上（并保留 `created` / `existing_reused`） |
| `get_write_status` | 明确是 **proposal state, not the lease state**；Lease expired ≠ 失败；`outcome_unknown` 四字段；不得因租约过期重发 |

`OUTCOME_UNKNOWN` 的 `ok:true / may_have_committed:true / retryable:false /
next_action:'verify_business_state'` **未改动**（由现有代码与测试保证）。

描述长度：create_record 569、update_record 548、create_tag 472、get_write_status 899 字符。
parity 实测：三对描述 `MATCH`（见 §8.3）。

---

## 6. API 兼容性

`GET /device/remote-write/status` 既有字段**语义不变**，新增三个纯增量字段：

```jsonc
"revocation_semantics": "lease_accounting_only",
"lease_accounting_drained": true,                    // = status === 'disabled'
"previously_authorized_commit_may_complete": true    // 恒定能力边界
```

兼容性论证（不是假设）：

- Desktop 的解析器 `control-client.ts` 逐字段读取、**忽略未知键**，且缺字段时按
  `malformed` → UNKNOWN（fail-safe），不默认强保证；
- 旧客户端只读原有 6 个键 → 不受影响；
- 新客户端缺字段时：`revocation_semantics` 缺失或未知值 → 按「无强保证」处理；
  `previously_authorized_commit_may_complete` 缺失 → 按 `true` 处理。

测试：`cloud/tests/mcp-leases/kill-switch.test.ts` 新增用例，断言 enabled 与
disabled 两态下三个字段的取值，并断言 `outstanding=0` 与「旧事务可能提交」并存。

---

## 7. 全仓库语义一致性检查

搜索词（中英各 8 条）：`已完全停止 / 立即撤销 / 即时撤销 / 此后绝不写入 /
在途操作全部结束 / all writes stopped / no further commits / instant revocation /
immediately disabled / all outstanding transactions completed / exactly-once /
disabled means no further writes / fully stopped`。

排除：`node_modules`、`dist`、`out`、历史审计报告（5.1–5.4 是**证据记录**，
改写会篡改事实；本轮不碰），以及本轮的契约文档与契约测试（它们**引用**禁用词
是为了定义禁令）。

结果分类：

| 命中类型 | 处置 |
|---|---|
| `settings.ts` 的 DISABLED 文案（zh/en） | **已改**（唯一的真实违规） |
| 历史报告里「不承诺 exactly-once」 | 保留（是否定句，语义正确） |
| 契约文档 / 契约测试的禁用词清单 | 保留（定义禁令） |
| 代码注释「把失败映射成 disabled 会谎报已完全停止」 | 保留（解释为何禁止） |
| README「撤销」（Local MCP 客户端撤销，与 Kill Switch 无关） | 不适用，不改 |
| 产品网站 / Directory listing | 仓库内无 Kill Switch 描述，无需改；对外材料需在发布前另行核对（见 §9.4） |

**未发现任何其他强语义承诺。**

---

## 8. 测试与真实退出码

### 8.1 全量

| 命令 | 结果 | 退出码 |
|---|---|---|
| Desktop `npx vitest run`（首跑） | 152 passed / **1 failed**（`remote-kill-switch.test.ts`，14 例） | **1** |
| Desktop `npx vitest run`（重跑 2） | 153 files / 2607 passed | 0 |
| Desktop `npx vitest run`（最终，含撤回用例） | 153 files / **2609 passed**, 6 skipped | **0** |
| Cloud `npx vitest run` | 97 files / **1881 passed** | **0** |
| Desktop `tsc -p tsconfig.node.json` | 无错误 | 0 |
| Desktop `tsc -p tsconfig.web.json` | 无错误 | 0 |
| Cloud `tsc --noEmit` | 无错误 | 0 |
| Cloud `npm run build` | 成功 | 0 |
| Desktop `electron-vite build` | 成功 | 0 |
| 正式产物屏障符号 | `BREWPHASE_CRASH_POINT` / `STOP_POINT` / `TEST_BARRIER` = **0** | — |

### 8.2 首跑失败与定位（保留）

首跑唯一失败是 `tests/integration/remote-kill-switch.test.ts`（14 例）：
夹具直接写 `state.json`，没有确认记录 → 新的 `enable()` 门禁拒绝 → “no socket
has been created”。**这是本轮设计变更的正常暴露，不是测试抖动。**

处置：给该文件的 `writeEnabledState()` 补确认记录，并加 `enableWithAck()` 统一
13 处调用点；其中「enable 落盘失败」用例改为**先在可写状态确认、再破坏目录**，
保留原本要测的 `enable_failed` 语义（若反过来，会先撞确认门禁，测不到落盘失败）。

另外 3 个文件（remote-service / remote-user-gate / remote-confirm）在开发过程中
同样因夹具缺确认而失败，均已按「补确认，不改断言」处理。空结果是 **0 次**。

### 8.3 新增测试清单

| 文件 | 内容 | 数量 |
|---|---|---|
| `tests/unit/remote-write-contract-copy.test.ts`（新） | 四态文案禁令、DISABLED 附注、UNKNOWN 语义、六条披露、勾选项存在 | 9 |
| `tests/unit/remote-device-identity.test.ts`（+） | 确认判据 7 例 + 多设备隔离 1 例 | 8 |
| `tests/integration/remote-service.test.ts`（+） | 未确认拒绝 / 确认后可启用 / 跨账户不继承 / 版本不匹配 / 未登录 / 撤回 | 6 |
| `cloud/tests/mcp-leases/kill-switch.test.ts`（+） | `/device/remote-write/status` 三个语义字段（两态） | 1 |
| `cloud/tests/mcp-http/schema.test.ts`（+） | 三写工具的 Lease/两步确认/不自动重建；status 区分 Proposal 与 Lease | 4 |
| parity 直测（tsx，非测试框架） | 三对描述逐字符 `MATCH` | 3/3 |

### 8.4 状态判定

| 项 | 状态 | 依据 |
|---|---|---|
| 四态语义与文案 | **VERIFIED** | 文案契约测试 + 真实 i18n 值 + 产物核验（旧文案 0 处 / 新文案 1 处） |
| 未确认不能启用 | **VERIFIED** | 真实 `RemoteService` + 真实 mock gateway：`enable()` 返回 enabled=false、零 socket、state.json 未改 |
| 确认后可启用 | **VERIFIED** | 同链路，确认后 `enable()` 成功 |
| 版本升级需重新确认 | **VERIFIED** | 纯函数 + 集成（v99 记录 → accepted=false） |
| 换账户不继承 | **VERIFIED** | 纯函数 + 集成（ack.userId 不匹配） |
| 多设备独立 | **VERIFIED** | 两个 userData 目录隔离 |
| 撤回确认 | **VERIFIED** | 撤回后 accepted=false、pauseReasons 含 user、enable 再拒 |
| MCP descriptions | **VERIFIED** | 两侧逐字符一致（parity 实测 3/3 MATCH）+ 语义断言 |
| API 语义字段 | **VERIFIED** | Cloud 路由测试两态断言 + 旧解析器容错（代码事实 + 现有解析测试） |
| **确认弹窗的真实渲染** | **PASS** | 只有 TS/构建/契约测试；**未在真实 Electron 窗口里点击过**（无本轮 Playwright 运行） |
| 老用户强制补签 | **PARTIAL** | 未强制断连，只在下一次 enable 时强制（§9.2） |

---

## 9. 发布门禁

### 9.1 可以考虑的形态：Preview / Beta（"Lease-based best-effort remote write revocation"）

前提是以下五条同时成立——本轮已全部落地：

1. **Kill Switch 会停止新授权**（UI/MCP 均如此描述）；
2. **Cloud 按 Lease TTL + 宽限窗口排空租约账**（DISABLED 的定义）；
3. **旧事务可能迟到提交**（DISABLED 附注 + 契约 + 确认弹窗第 4 条）；
4. **不是绝对即时撤销**（第 5 条，且明确禁止「完全停止」等表述）；
5. **ACK 丢失可能造成业务与 Lease 状态短暂不一致** → 由 `get_write_status` 与
   `outcome_unknown` 语义承接（Tool description 已写明）。

### 9.2 不允许的形态（本轮已从文案层清除）

- 宣称强一致即时撤销 → 全文无此表述；
- 宣称 DISABLED 后不存在任何提交 → 已显式否认；
- exactly-once → 未引入，且测试禁止出现；
- 把在途 Lease 过期当成所有本地事务终止 → 契约 §2 明确区分。

**放行判断**：页面与 MCP descriptions **现在能**可靠传达上述限制（文案契约测试 +
描述 parity 保证它们不会在后续改动中被悄悄改回去）。

### 9.3 结论

**具备 Preview/Beta 发布条件**（按 §9.1 口径）。
**不具备**「强撤销保证」口径的发布条件，且本轮**不**试图让它具备。

### 9.4 发布前仍需人确认的非代码项

- 产品网站 / MCP Directory listing 的对外描述（仓库内不存在，需在提交前人工核对）；
- 商店截图与 onboarding 文案（不在仓库）。

---

## 10. 未解决的 P1（不在本阶段）

| # | 问题 | 影响 | 建议 |
|---|---|---|---|
| P1-1 | **ACK outbox 缺失** | 业务已 COMMIT 但 ACK 丢失时，Cloud 的 Lease 会物化为 `expired`，与业务终态短暂不一致 | Desktop 在同一个 SQLite 事务里写 ACK outbox；启动/后台重试；Cloud 已幂等，无需改 |
| P1-2 | COMMIT 最大耗时不可证 | 5.4 已实测可跨 DISABLED | 需要架构级方案（在线提交授权 / 设备确认型撤销），不是文案能解决的 |
| P1-3 | 老用户未被强制断连 | 升级后仍在线，只是面板常驻提示 | 若要收紧：在 `connectIntent()` 加确认门禁，代价是所有建连路径 + 只读可用性（本轮评估后**刻意未做**） |
| P1-4 | #9 仍「有条件成立」 | 1s 预算 / 2s 偏差 / fsync / 进程暂停均无硬约束 | 与 5.4 结论一致，本阶段不解 |

### 关于 P1-3 的取舍（为什么标 PARTIAL）

把确认门禁放进 `connectIntent()` 会同时切断**只读**远程访问，并让 62 个既有测试
（连接状态机、账户门禁、快速开关）全部需要改夹具。而这段文本约束的是**写入**，
不是读取。因此本轮选择：

- 门禁放在**唯一显式的「启用远程写入」动作**上（任务书的原话）；
- 老用户不被断连，但面板持续显示确认提示，下一次 enable 强制补签；
- 该场景在矩阵里标 **PARTIAL**，不冒充 VERIFIED。

若产品要求「未确认即不得在线」，改动点已定位（`connectIntent()` 一行 + 夹具），
可在后续阶段单独做，并需接受只读可用性代价。

---

## 11. 收尾

| 项 | 值 |
|---|---|
| HEAD | `396a8817`（未变） |
| 分支 | `audit/remote-mcp-write-idempotency`（未变） |
| 变更数 | 139（本轮 +11） |
| commit / push | 0 / 0 |
| Production | 未部署、未写入；`/health` 只读 GET **200** |
| 本轮资源 | Postgres 容器 `brewphase-audit-55a-pg` 已删除；无遗留进程 |
| 历史容器 | 未删除 |
| 主工作区 | 未触碰 |

新增交付物：

1. `Desktop/docs/REMOTE_MCP_WRITE_REVOCATION_CONTRACT.md`（权威契约）
2. `Desktop/docs/REMOTE_MCP_WRITE_P2B2B55A_REVOCATION_CONTRACT_REPORT.md`（本报告）
3. `Desktop/tests/unit/remote-write-contract-copy.test.ts`（文案契约测试）

---

## 12. 五个必答

1. **当前产品对 DISABLED 的准确承诺**：已停止签发新的写入授权；服务端租约账已排空
   （`outstanding=0`）；**不**承诺所有设备上的本地事务已终止，也**不**承诺此后再无提交。
2. **用户能否在启用前理解限制**：能。未确认时无法启用，弹窗逐条列出 6 项限制，
   必须主动勾选才能确认；版本升级需重新确认。
3. **UI 与 MCP descriptions 是否一致**：一致，且由测试双端钉死（文案契约测试 +
   parity 逐字符比较）；两者都源自同一份契约文档。
4. **是否具备 Preview/Beta 发布条件**：具备（`Lease-based best-effort revocation`
   口径）。不具备强撤销口径。
5. **ACK Outbox 下一阶段应如何实施**：在业务 COMMIT 的同一个 SQLite 事务里写入
   `ack_outbox(lease_id, proposal_id, result, created_at)`；提交后由后台任务与启动
   恢复扫描重试 `POST /device/leases/:id/complete`（Cloud 已幂等）；成功即删除该行，
   持续失败保留可恢复状态并在 `get_write_status` 里体现「租约未确认」。
