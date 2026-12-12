# BrewPhase Remote MCP — P2-B1.1 确认安全加固报告

- 日期：2026-12-09 22:15–23:00（GMT+8）
- 工作区：`/tmp/bp-audit`（worktree）
- 分支：`audit/remote-mcp-write-idempotency`，HEAD `396a8817`（= `origin/test`，`0 / 0`）
- 结论：**`P2-B1.1 CONFIRMATION SAFETY HARDENING COMPLETE`**
- 权限：**`REMOTE WRITE PERMISSION: CLOSED`**
- commit / push：**无**

---

## 1. 修改文件及原因

| 文件 | 改动 | 原因 |
|---|---|---|
| `src/main/dev/remote-write-seed.ts` | 四道门 + `evaluateSeedGuard` 纯函数 + `seedRemoteWrite(decision, deps)` | 原来只校验「未打包 + 场景」，没有校验**数据目录是否真的隔离**，理论上可以指向真实用户库造待确认提案 |
| `src/main/index.ts` | 接四道门，传 `tmpdir()` 与 `/tmp` 两个临时根 | 同上；`app.isPackaged` 由主进程持有，环境变量绕不过 |
| `src/renderer/src/features/remote-write/approval-state.ts` | **新增**：两步确认 reducer、倒计时、拒绝码映射、复核摘要 | 防误触判定必须是可穷举验证的纯函数，不能散在组件里 |
| `src/renderer/src/features/remote-write/RemoteWriteApproval.tsx` | 两步确认、焦点落点、倒计时、错误按码本地化、前台回到时对齐时间 | 单次点击、Enter、Esc、关闭都不能写入 |
| `src/renderer/src/i18n/messages/{zh-CN,en-US}/remote-write.ts` | 新增 `review` / `expired` / `errors`（14 个键） | 错误文案不再透传主进程英文 message |
| `tests/unit/remote-write-seed-guard.test.ts` | **新增** 17 项 | Seed 四道门 |
| `tests/unit/remote-write-approval-state.test.ts` | **新增** 22 项 | 两步确认、倒计时、错误映射、字典键一致性 |

**未改动**：`src/shared/contracts/remote.ts`、`cloud/`、OAuth 文案、`LOCAL_ALLOWED_REMOTE_SCOPES`、任何 IPC 契约。

---

## 2. Seed 隔离保护

### 2.1 四道门（顺序即优先级）

| # | 条件 | 不满足时 |
|---|---|---|
| 1 | `!app.isPackaged` | `packaged-build`（环境变量**不能**绕过） |
| 2 | 场景 ∈ `create_record / create_tag / update_record / many / long` | `missing-scenario` / `unknown-scenario` |
| 3 | `BREWPHASE_TEST_ISOLATION=1` 显式声明 | `missing-isolation-flag` |
| 4 | `realpath(userDataDir)` 落在**允许的临时根**之下（`os.tmpdir()` 或 `/private/tmp`），且不等于默认 userData | `outside-temp-root` / `default-user-data-dir` / `unresolvable-user-data-dir` |

第 4 条实现细节：

- 用 `realpathSync.native` 解析，**软链指到 tmp 之外也算失败**；
- 临时根本身不算隔离（必须多一层目录）；
- 目录不存在 / 无法解析 → 直接拒绝，不做猜测。

拒绝时**不创建任何 proposal**，只打印 `[seed] refused reason=…`；成功时打印
`[seed] ENABLED scenario=… dir=… proposals=…`，**不打印正文与参数**。

### 2.2 测试证据

**单元测试（17 项）** 覆盖：打包版、缺场景、非法场景、缺隔离声明、缺目录、相对路径、默认目录、临时根之外、等于临时根、软链逃逸、解析失败、合法通过、白名单与实现不漂移、拒绝路径不触达服务。

**真实 Electron（3 组）**：

| 场景 | 命令关键环境 | 日志 / 结果 |
|---|---|---|
| 合法隔离 | `BREWPHASE_TEST_ISOLATION=1` + `/tmp/r2k17-a` | `[seed] ENABLED scenario=create_record dir=/private/tmp/r2k17-a proposals=d141b1fa…`；库中 1 条 `pending_approval` |
| 临时根之外 | `ISOLATION=1` + `/var/tmp/r2k17-guard` | `[seed] refused reason=outside-temp-root`；该库 `mcp_write_operations` **0 行** |
| 缺隔离声明 | 仅 `/tmp/r2k17-h`，无 `ISOLATION` | `[seed] refused reason=missing-isolation-flag`；库中 **0 行** |

> 说明：默认用户数据目录这一条只做了单元测试（`default-user-data-dir` /
> `outside-temp-root`），**没有**拿真实 `~/Library/Application Support/brewphase-desktop`
> 去跑真机拒绝——那一步失败就会往真实库里插一条提案，风险不对等。
>
> 三个临时数据目录在验收结束后均已不存在（`/tmp/r2k17-a`、`/tmp/r2k17-h`、
> `/var/tmp/r2k17-guard` 当前 `ls` 均为 `No such file or directory`），本轮留存的一手证据
> 是上表的 `[seed]` 日志行（`/tmp/r17_a2.log`、`/tmp/r17_h.log`、`/tmp/r17_g.log`）。
> 需要复跑时得先在 worktree 里独立 `pnpm install`——当前 worktree 无 `node_modules`（见 §12）。

---

## 3. 初始焦点与二阶段确认（真实 Electron）

| 检查 | 结果 |
|---|---|
| 卡片出现后焦点在哪 | **弹窗容器 `DIV`**（`document.activeElement.tagName === 'DIV'`） |
| Tab 顺序 | 容器 → **拒绝** → 允许写入 →（离开弹窗） |
| 挂载后按 Enter | 状态仍 `pending_approval`，业务表 0 行 |
| **第一次**点「允许写入」 | 标题变为「再确认一次」，状态仍 `pending_approval`，0 行 |
| 第二步展示内容 | 「即将写入这台 Mac 的本地数据库：**新建记录 · R2K16 验收记录**」+ 客户端 + 剩余时间 |
| 第二步按钮 | 「返回」/「确认写入」（danger） |
| 第二步焦点 | 「返回」 |
| 点「返回」 | 回到第一步，`pending_approval`，0 行 |
| **第二次**点「确认写入」 | `succeeded`，业务表 1 行，卡片关闭 |
| 纯键盘完成 | 聚焦「允许写入」→ Enter（进第二步）→ Tab（到「确认写入」）→ Enter → `succeeded` / 1 行 |

**为什么焦点从「拒绝」改成容器**：实测发现焦点在「拒绝」时，挂载后按一次 Enter
就会**拒绝**该请求（虽然不写入，但静默丢弃）。改到容器后 Enter 无任何副作用，
Tab 的第一个落点仍是「拒绝」，键盘路径不受影响。

---

## 4. 防误触测试结果

| # | 场景 | 结果 | 证据 |
|---|---|---|---|
| 1 | 打开后不操作 | **PASS** | `pending_approval`，0 行 |
| 2 | 初始焦点安全 | **PASS** | 焦点为容器，非主按钮 |
| 3 | 首次 Enter 不写入 | **PASS** | 状态未变（见 §3 的改动说明） |
| 4 | 单次鼠标点击不能写入 | **PASS** | 进入复核态，`pending_approval` / 0 行 |
| 5 | 第二步明确操作后才执行 | **PASS** | `succeeded` / 1 行 |
| 6 | Escape 不写入 | **PASS** | 卡片关闭，`pending_approval` / 0 行 |
| 7 | 关闭（✕）不写入 | **PASS** | 卡片关闭，`pending_approval` / 0 行；重载后卡片恢复（说明只是 UI 隐藏） |
| 8 | 队列切换不写入 | **PASS** | 3 条待确认：确认第一条后，下一条以**第一步**呈现（标题「远程写入请求」、焦点容器、按钮「拒绝/允许写入」） |
| 9 | 重复确认不重复写入 | **PASS**（P2-B1 已证 + 服务测试 6/11/17/25 回归） | `replayed`，业务行数不变 |
| 10 | 窗口重新显示不自动确认 | **PASS** | `location.reload()` 后卡片重新出现，状态仍 `pending_approval` |
| 11 | 全部检查都看 SQLite 与业务表 | **PASS** | 每步都查 `mcp_write_operations.status` 与 `records/tags` 行数，不只看按钮文案 |

---

## 5. 错误文案本地化

**不再展示 `ApplicationError.message`**：`refusalKey(code)` 把稳定错误码映射成字典键，
未知码统一落到 `unknown`。原始 message 不进入 UI。

| 错误码 | 文案键 | 中文（节选） |
|---|---|---|
| `STALE_RECORD` | `staleRecord` | 这条记录已被修改，请让 AI 重新读取后再试。本次没有覆盖任何内容。 |
| `NOT_FOUND` | `notFound` | 找不到这条请求对应的数据，它可能已被删除。 |
| `EXPIRED` | `expired` | 这条请求已经过期，请让 AI 重新发起。 |
| `GRANT_REVOKED` | `grantRevoked` | 授权已被撤销，本次写入没有执行。 |
| `REJECTED` | `rejected` | 这条请求已被拒绝。 |
| `NOT_PENDING` | `notPending` | 这条请求当前不在待确认状态，无法执行。 |
| `PAYLOAD_UNAVAILABLE` | `payloadUnavailable` | 请求内容已不可用（应用可能重启过），请让 AI 重新发起。 |
| `ALREADY_EXECUTING` | `alreadyExecuting` | 这条请求正在执行中，请稍候。 |
| `OUTCOME_UNKNOWN` | `outcomeUnknown` | 上一次执行结果未知，可能已经写入。请先让 AI 读取确认，再决定是否重试。 |
| `PROPOSAL_CONFLICT` | `proposalConflict` | 这条请求与已有记录冲突，未执行。 |
| `VALIDATION_ERROR` | `validationError` | 参数没有通过校验，本次没有写入。 |
| `MISSING_REFERENCE` | `missingReference` | 引用的记录或标签不存在，本次没有写入。 |
| `EXECUTION_FAILED` | `executionFailed` | 写入失败，本次没有产生修改。 |
| （未知） | `unknown` | 发生了未预期的错误，本次没有写入。 |

**真实 Electron 验证（update_record 乐观锁冲突）**：用应用自身 `records.update`
改标题后，两步确认 → 状态 `failed`、记录标题仍是「别人改的标题」、卡片显示

> 这条记录已被修改，请让 AI 重新读取后再试。本次没有覆盖任何内容。

界面里**不再出现** `record changed since … re-read and retry`。英文文案同键位齐备
（单测断言中英键集一致、均非空）。

---

## 6. TTL 倒计时

- 以 `expiresAt - Date.now()` 计算，`mm:ss`；**不用创建时间估算**；
- 每秒 tick；窗口重新获得焦点 / 页面变为可见时立刻对齐时间；
- 归零：显示「这条请求已过期，不能再执行。」+ **禁用「允许写入」**（「拒绝」仍可用），并
  再拉一次 `list()` 与服务端对齐；
- 点击时**用当前时间重新判一次**（后台窗口定时器会被 Chromium 节流，约每分钟一次），
  已过期就不发 IPC；
- TTL 只由主进程决定，渲染层没有改期通道。

**真实 Electron**：

| 时点 | 观测 |
|---|---|
| 刚出现 | `01:49`（= 109 秒，创建后已过 11 秒） |
| 中途 | `01:47` → `00:33` → `00:33`(节流) → `00:00` |
| 到期后 | `expired=yes`，倒计时 `00:00`，出现「已过期」提示，主按钮 `disabled=true` |
| 到期后点主按钮 | 无任何变化：标题仍「远程写入请求」，`pending_approval`，0 行 |

> 已知行为：窗口在后台时 tick 被节流（Chromium 默认），所以倒计时可能「跳」；
> 到期判定不受影响（点击时重判 + 后端权威校验）。

---

## 7. 构建与测试

```bash
cd /tmp/bp-audit/Desktop
npx tsc --noEmit -p tsconfig.node.json
npx tsc --noEmit -p tsconfig.web.json
npx pnpm mcp:build
npx vitest run tests/unit/remote-write-*.test.ts
npx vitest run
```

| 命令 | 结果 |
|---|---|
| `tsc`（node） | exit 0 |
| `tsc`（web） | exit 0 |
| `pnpm mcp:build` | exit 0 |
| 新增两个单元测试文件 | **39 passed**（17 + 22） |
| `remote-write-service` + `mcp-write-operations` | **58 passed**（回归） |
| 全量 `vitest run` | **141 文件通过 / 1 跳过（共 142）；2428 passed / 6 skipped / 0 failed**（22:28 复跑，Duration 180.53s） |
| `electron-vite build` | exit 0 |

---

## 8. 仍未执行的 Electron 真实验收

| 项 | 状态 | 原因 |
|---|---|---|
| 打包版（`app.isPackaged=true`）下 Seed 拒绝 | **NOT RUN** | 需要一个 `.app` 包；门 1 由单测覆盖，且该分支不依赖打包产物 |
| 真实用户目录的 Seed 拒绝 | **NOT RUN** | 失败会往真实库插提案，风险不对等；用 `/var/tmp` 等价验证「临时根之外」 |
| 多显示器 / Retina 缩放下的焦点与布局 | **NOT RUN** | 只验证逻辑像素 |
| 倒计时长时间（>10 分钟）漂移 | **NOT RUN** | TTL 固定 120 秒 |
| 键盘焦点陷阱（Tab 会离开弹窗） | **NOT RUN（已知缺口）** | `Modal` 没有 focus trap，Tab 可走到页面内容；不影响写入安全，记为 P2-B2 可选改进 |

---

## 9. SIGKILL 进程级测试

**NOT RUN**。本轮只做了「正常退出 / 重启」与「事务内注入异常」，没有对主进程发
`SIGKILL`，也没有在事务提交瞬间断电式中断。该项保留为 P2-B2 验收事项：

1. 提案确认后、事务提交前 `SIGKILL` → 重启后业务表应无该行，提案应为 `approved`；
2. 事务提交后、响应返回前 `SIGKILL` → 重启后应为 `succeeded`，重试应 `replayed`；
3. 持久 `executing` 出现时 → 启动扫描标 `outcome_unknown`，不得自动重试。

---

## 10. 权限边界（Git 证据）

```text
$ git diff --name-only | grep -E "contracts/remote.ts|cloud/"
（无输出）

$ REMOTE_TOOLS  → 8 个只读
  search_records, get_record, list_record_tags, list_beans,
  list_brews, list_tastings, list_canvases, get_canvas
$ REMOTE_SCOPES → 4 个只读
  records:read, tags:read, coffee:read, canvas:read
```

- `LOCAL_ALLOWED_REMOTE_SCOPES`：未改（不在 diff 中）
- Cloud `allowed_tools` / consent 文案 / WSS dispatch 白名单：`cloud/` **零文件变更**
- 自动批准：未接入
- 生产 Remote Write：**CLOSED**

---

## 11. 结论

`P2-B1.1 CONFIRMATION SAFETY HARDENING COMPLETE`

- Seed 从「只校验未打包 + 场景」升级为**四道门**，且真实 Electron 里验证了两种拒绝；
- 确认写入从「一次点击」升级为**两次独立操作**，判定收敛到一个可穷举的纯函数；
- 初始焦点、Enter、Esc、关闭、队列切换、重载都不会写入；
- 错误文案按 code 本地化，STALE 场景中英双语就位，不再泄漏主进程原文；
- TTL 倒计时按真实 `expiresAt` 显示，到期禁用并在点击时重判。

`REMOTE WRITE PERMISSION: CLOSED` —— 三个写工具仍只能被主进程内部调用。

---

## 12. 附：`node_modules` 软链事故复发与处理

本轮为跑测试又在 worktree 里建了目录软链：

```
ln -sfn /Users/banmu/Brew/BrewPhase/Desktop/node_modules /tmp/bp-audit/Desktop/node_modules
```

随后执行 `npx pnpm mcp:build`，pnpm 又一次把**主仓库** `node_modules` 的顶层软链
改写成指向 `/private/tmp/bp-audit/...`（与 P2-B1 那次同一机制）。发现时主仓库
`node_modules/electron-vite` 已指向 `/tmp`。

处理：

| 步骤 | 结果 |
|---|---|
| 删除 worktree 软链 | 断开污染源 |
| `CI=true pnpm install --frozen-lockfile --offline`（主仓库） | `Done in 4.9s`，顶层 21 项 |
| `readlink node_modules/electron-vite` | `.pnpm/electron-vite@…`（**相对路径，已正常**） |
| `require('better-sqlite3')` + 建表 | 通过 |
| `pnpm exec electron-vite --version` | `electron-vite/6.0.0 darwin-arm64` |

**结论：worktree 从此不再软链依赖。** 需要在 worktree 里跑测试时，应在该目录独立
`pnpm install`（或用 `--virtual-store-dir` 隔离），而不是指向主仓库。当前 worktree
没有 `node_modules`，正文里的测试结果是在软链存在期间取得、并已复跑确认的。
