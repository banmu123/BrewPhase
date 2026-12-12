# BrewPhase Remote MCP — P2-A Desktop 写入闭环验收报告

- 日期：2026-12-09（GMT+8）
- 工作区：`/tmp/bp-audit`（独立 worktree）
- 分支：`audit/remote-mcp-write-idempotency`
- 基线 HEAD：`396a8817`（= `origin/test`，`0 / 0`）
- 结论：**`P2-A DESKTOP WRITE FLOW IMPLEMENTED`**
- 权限：**`REMOTE WRITE PERMISSION: CLOSED`**

---

## 1. 范围与结论

本阶段只做 Desktop 内的写入闭环：提案生命周期、用户确认界面、三个 Records/Tags
写工具经 P1 runner 执行、内部测试与文档。

**没有**开放 Cloud `allowed_tools`、**没有**改 `REMOTE_TOOLS` / `REMOTE_SCOPES`、
**没有**改 OAuth consent 文案、**没有**自动批准、**没有**动 Local 17 个写工具的
执行行为。

| 项 | 状态 |
|---|---|
| Migration 21（P1 遗留，本轮沿用） | PASS |
| 提案生命周期（8 态） | PASS |
| 用户确认 / 拒绝 / 超时 | PASS |
| `create_record` | PASS |
| `update_record`（含 already_applied 四态） | PASS |
| `create_tag` | PASS |
| 与 P1 runner 集成（同事务、条件抢占） | PASS |
| Desktop 确认 UI | PASS（类型检查 + 逻辑；**未做真机点击验收**） |
| Remote 写权限 | **CLOSED** |
| Cloud 侧改动 | 无 |

---

## 2. 实际文件改动

### 新增

| 文件 | 作用 |
|---|---|
| `Desktop/src/shared/contracts/remote-write.ts` | 提案视图、决策联合类型、推送通道名、写工具白名单（3 个） |
| `Desktop/src/main/application/remote-write/remote-write-service.ts` | 提案生命周期 + 确认/拒绝 + 执行（复用 `TOOL_HANDLERS`） |
| `Desktop/src/renderer/src/features/remote-write/RemoteWriteApproval.tsx` | 确认卡 |
| `Desktop/src/renderer/src/i18n/messages/{zh-CN,en-US}/remote-write.ts` | 文案（两种语言） |
| `Desktop/tests/integration/remote-write-service.test.ts` | 35 项测试 |

### 修改

| 文件 | 改动 |
|---|---|
| `Desktop/src/main/database/repositories/mcp-write-operations.ts` | 新增 `failProposal`（approved/executing → failed）、`listPendingProposals` |
| `Desktop/src/main/ipc/register.ts` | 3 个 IPC handler（list / confirm / reject） |
| `Desktop/src/main/index.ts` | 装配 `RemoteWriteService`、推送新提案、启动扫描 |
| `Desktop/src/preload/index.ts` | 暴露 `remoteWrite`（无 propose） |
| `Desktop/src/shared/contracts/index.ts` | `RendererApi.remoteWrite` |
| `Desktop/src/shared/contracts/validation/ipc.ts` | 3 个通道 + zod（confirm/reject 只收 proposalId） |
| `Desktop/src/renderer/src/app/App.tsx` | 挂载确认卡（仅主窗口） |
| `Desktop/src/renderer/src/i18n/messages/{zh-CN,en-US}/index.ts` | 注册消息组 |

`Desktop/src/shared/contracts/remote.ts`、`cloud/` 全部**零改动**。

---

## 3. 状态机

```
（远程请求）
   │ propose()  参数过 Zod → 记摘要 → 落库
   ▼
pending_approval ──reject()──► rejected      （终态，不写业务数据）
   │                     └──► expired        （TTL 到期 / Grant 撤销 / 进程重启）
   │ confirm()
   ▼
approved ──claimForExecution() 条件更新──► executing
   │  （条件不满足则重读状态，不执行）        │
   │                                          ├─ 业务成功 → succeeded（终态，可回放）
   │                                          └─ 业务异常 → failed（终态，不自动重试）
   └── 异常回滚后仍是 approved（可重新确认）

executing 若在崩溃后仍留在库里 → outcome_unknown（告警，不自动重试）
```

**只有 `changes === 1` 的那次抢占能执行**；`pending → approved`、`approved →
executing`、`executing → succeeded/failed` 全部是条件 UPDATE。

---

## 4. UI 确认链路

```
Cloud 转发（P2-B 接）
  → RemoteWriteService.propose()
      · Zod 校验参数（唯一一次）
      · 落 pending_approval（正文只在内存）
      · 渲染摘要（标题/链接/标签名/正文预览/字段变更）
      · 推送 REMOTE_WRITE_PROPOSAL_CHANNEL
  → 渲染层 RemoteWriteApproval（Modal）
      · 展示 clientLabel / grantLabel / 字段 / 有效期 / 警告
      · 「允许写入」→ IPC remote-write:confirm { proposalId }
      · 「拒绝」   → IPC remote-write:reject  { proposalId }
      · 「稍后处理」→ 只收起卡片，**不改数据库状态**
  → 主进程 confirm() → approve → runner → 执行
```

不可绕过的四点：

1. **没有 propose 通道**：渲染层造不出提案（与 `remote` 段没有 `call` 同一原则）。
2. **confirm 只传 proposalId**：内容在主进程内存，界面改不了。
3. **请求体里的 `confirm` / `approved` / `auto_approve` 一律被 Zod 丢弃**（测试 8）。
4. **状态只由数据库条件更新推进**：界面把卡片移掉不等于 rejected。

---

## 5. 三个工具的执行路径

三个工具都走同一条：`RemoteWriteService.confirm → runClaimedWriteOperation →
TOOL_HANDLERS[tool](services, params, context)`。

| 工具 | 复用的业务入口 | 保留的既有规则 |
|---|---|---|
| `create_record` | `RecordService.createForMcp` | URL 解析/规范化、carrier 规则、标签归属、元数据补全入队 |
| `update_record` | `RecordService.updateForMcp` | `expected_updated_at` 乐观锁、`STALE_RECORD`、URL 变更后元数据失效 |
| `create_tag` | `RecordService.createTagForMcp` | 同名返回既有标签、1–40 字符 |

`ToolServices` 只替换 `records` 为**绑定事务连接**的实例，其余服务原样传入——
不复制任何业务规则。

### `update_record` 四态

| 态 | 判定依据 | 是否执行写入 |
|---|---|---|
| `succeeded` | 本次事务提交 | 是 |
| `replayed` | 库里已有该 proposal 的 `succeeded` | 否（读回结果） |
| `already_applied` | `updated_at` 不匹配，但**全部** patch 字段已等于目标 | 否（不改数据） |
| `stale` | 目标未全部满足 | 否（`STALE_RECORD`） |

`already_applied` **不报成 `replayed`**：前者只能证明「现在是这样」，不能证明
「是这次请求写的」。标签集合按 `去重 + 排序` 集合比较，不看数组顺序。

---

## 6. 数据库事务边界

```text
BEGIN IMMEDIATE                    （db.transaction(..., { behavior:'immediate' }))
  getProposal → 校验 grant/client/tool/params_digest
  UPDATE status='executing' WHERE id=? AND status='approved'   → changes 必须 = 1
  TOOL_HANDLERS[tool](...)          （Application Service，同一连接）
  UPDATE status='succeeded', entity_type/entity_id/result_digest WHERE status='executing'
COMMIT                              （任何异常 → 整体 ROLLBACK，提案退回 approved）
```

- 业务写入与 operation 状态**同事务**：提交前注入异常 → 业务表 0 行（测试 15）。
- 事件广播在**提交之后**才发出（`RecordingEvents` 缓冲），回滚不会触发刷新。
- 业务校验失败是**终态**：`failProposal` 置 `failed`，避免用户反复点、反复失败。

---

## 7. 测试

```bash
cd /tmp/bp-audit/Desktop
npx pnpm mcp:build          # 协议面测试依赖构建产物
npx tsc --noEmit -p tsconfig.node.json
npx tsc --noEmit -p tsconfig.web.json
npx vitest run
```

| 命令 | 结果 |
|---|---|
| `tsc`（node） | exit 0 |
| `tsc`（web） | exit 0 |
| `pnpm mcp:build` | exit 0 |
| `vitest run` | **139 文件通过 / 1 跳过；2389 passed / 6 skipped / 0 failed** |
| 新增 `remote-write-service.test.ts` | **35 / 35 通过** |
| P1 `mcp-write-operations.test.ts` | 23 / 23 通过（回归） |

### 覆盖对照（任务书 33 项）

| # | 场景 | 用例 | 结果 |
|---|---|---|---|
| 1 | 创建 proposal | 1 | PASS |
| 2 | 重复创建同 proposal | 2、2b | PASS |
| 3 | 用户确认 | 3 | PASS |
| 4 | 用户拒绝 | 4 | PASS |
| 5 | TTL 过期 | 5 | PASS |
| 6 | 重复点击确认 | 6 | PASS |
| 7 | Grant 撤销后确认 | 7 | PASS |
| 8 | 不可信 confirm 参数 | 8 | PASS |
| 9 | 重启后 pending 恢复 | 9 | PASS（→ expired，不执行） |
| 10 | create_record 正常 | 10 | PASS |
| 11 | 同 proposal 重放 | 11 | PASS |
| 12 | 不同 proposal 同 URL | 12 | PASS（仅提示，允许两条） |
| 13 | 无效 URL | 13 | PASS（确认时拒绝，零写入） |
| 14 | 非法 tag 归属 | 14 | PASS（提案带警告，确认时拒绝） |
| 15 | 业务写入异常回滚 | 15 | PASS |
| 16 | update_record 正常 | 16 | PASS |
| 17 | 同 proposal 重放 | 17 | PASS |
| 18 | 乐观锁冲突 | 18 | PASS |
| 19 | already_applied | 19 | PASS |
| 20 | 多字段部分匹配 | 20 | PASS |
| 21 | null / 空字符串语义 | 21 | PASS |
| 22 | tag 集合规范化 | 22 | PASS |
| 23 | 他人并发修改 | 23 | PASS |
| 24 | create_tag 正常 | 24 | PASS |
| 25 | 同 proposal 重放 | 25 | PASS |
| 26 | 已存在同名标签 | 26 | PASS |
| 27 | 不同 proposal 同名 | 27 | PASS |
| 28 | Grant 撤销后禁止执行 | 28 | PASS（确认后才撤销，执行前二次校验） |
| 29 | 不匹配 grant_id | 29 | PASS（runner 层） |
| 30 | 不匹配 client_id | 30 | PASS（同 id 换客户端 → `PROPOSAL_CONFLICT`） |
| 31 | tool_name 不一致 | 31 | PASS（runner 层） |
| 32 | params_digest 不匹配 | 32 | PASS（runner 层） |
| 33 | outcome_unknown 不自动执行 | 33 | PASS |

**测试替身**：`ToolServices` 中只有 `records` 是真实实例，其余五项填 `null`——
三个 Handler 不碰它们；`grantGuard` 由测试注入（生产接线在 P2-B）。SQLite 全部
为真实临时库。

---

## 8. 与冻结设计的偏离

| # | 偏离 | 原因 | 影响 |
|---|---|---|---|
| 1 | **`expires_at` 语义扩用**：Grant 撤销 / 进程重启也走 `expired`，而不是新增状态 | 表状态枚举已冻结（CHECK 8 态），无 `reason` 列 | 用户拒绝仍是 `rejected`，两类「不可执行」不再混淆；但「为什么过期」只体现在返回码与日志里。若需要区分，后续加 `reason` 列（新 migration） |
| 2 | **业务校验失败置 `failed`**（而非停在 `approved`） | 停在 approved 会让用户反复确认反复失败 | 终态不可重试；重试需客户端发起新提案（proposalId 不同） |
| 3 | **`update_record` 存在性在 propose 阶段前置检查** | 确认卡需要展示「改哪条、原来是什么」 | 记录不存在时不产生提案（返回 `NOT_FOUND`），与执行期 `NOT_FOUND` 语义一致 |
| 4 | **确认卡允许「稍后处理」** | 120s TTL 内用户可能不想立刻决定 | 只影响显示，不改数据库状态；到期自然 `expired` |
| 5 | **Local `recordIdempotency` 仍未移入事务** | 沿用 P1 的判断：那是 17 个写工具的行为变更 | 与本轮无关，仍在 P1.1 待办 |

---

## 9. 未执行 / 未验证

| 项 | 状态 | 说明 |
|---|---|---|
| 真机点击确认卡 | **NOT RUN** | 需要运行中的 Electron 窗口与真实的远程写入请求（P2-B 才通） |
| 端到端 remote → confirm | **BLOCKED** | `REMOTE_TOOLS` 未含写工具，远程链路调不到 |
| Cloud 侧授权文案 / 新 scope | **BLOCKED（按范围禁止）** | P2-B |
| 真实客户端（Claude/Grok/ChatGPT）重试行为 | **NOT RUN** | 无抓包 |
| 进程 kill 级崩溃注入 | **NOT RUN** | 只有事务内注入（P1 已说明） |
| 视觉验收（深/浅色、窄窗） | **NOT RUN** | 组件只用既有 `.field` / `.button` / `dialog` 类 |

---

## 10. Git

| 项 | 值 |
|---|---|
| 分支 | `audit/remote-mcp-write-idempotency` |
| HEAD | `396a8817`（未变；本轮无 commit） |
| 与 `origin/test` | `0 / 0` |
| 主工作区 | `promo/mcp-directory-submission` @ `5a53721b`，未触碰 |
| 提交 / 推送 | **无** |

`REMOTE WRITE PERMISSION: CLOSED` —— 三个写工具目前只能被主进程内部（含测试）
调用；远程链路、Cloud `allowed_tools`、OAuth scope 全部保持只读。
