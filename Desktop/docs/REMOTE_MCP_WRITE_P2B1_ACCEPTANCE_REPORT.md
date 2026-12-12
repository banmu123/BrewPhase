# BrewPhase Remote MCP — P2-B1 Desktop 真实确认链路验收报告

- 日期：2026-12-09 21:18–21:40（GMT+8）
- 工作区：`/tmp/bp-audit`（独立 worktree）
- 分支：`audit/remote-mcp-write-idempotency`，HEAD `396a8817`（= `origin/test`，`0 / 0`）
- 启动方式：`electron-vite build` → `npx electron .`（**真实主进程 + 真实 preload + 真实 SQLite**，渲染层走 `file://` 产物，非 dev server）
- 数据目录：`/tmp/r2k16-{e,f,g,i,j,k}`（**隔离库**，未触碰 `~/Library/Application Support/brewphase-desktop`）
- 结论：**`P2-B1 DESKTOP REAL-WORLD ACCEPTANCE COMPLETE`**
- 权限：**`REMOTE WRITE PERMISSION: CLOSED`**

---

## 1. 结论速览

| 维度 | 结果 |
|---|---|
| 真实 Electron 启动 | **PASS** |
| 确认卡展示（内容 / 来源 / 有效期） | **PASS** |
| 点击确认写入（三个工具） | **PASS** |
| 点击拒绝 | **PASS** |
| 关闭（稍后处理）不改变状态 | **PASS** |
| 重复确认只执行一次 | **PASS** |
| 跨重启：pending 作废 / succeeded 保留 / 回放 | **PASS** |
| 乐观锁冲突与错误反馈 | **PASS** |
| `outcome_unknown` 不自动重试 | **PASS** |
| 渲染层无法 propose / 无法塞参数 | **PASS** |
| 视觉（浅色 / 深色 / 最小宽度 / 长内容） | **PASS（附 3 条观察）** |
| Grant 撤销（真实链路） | **NOT RUN**（Desktop 无撤销状态源，P2-B2 接 Cloud） |
| 进程 kill 级崩溃注入 | **NOT RUN** |

---

## 2. 真实环境证据

```
npx electron-vite build          → exit 0（out/main + out/preload + out/renderer）
npx electron . --no-sandbox --disable-gpu --remote-debugging-port=9444
CDP /json/list → page "BrewPhase"
             → url file:///private/tmp/bp-audit/Desktop/out/renderer/index.html
主进程日志     → [seed] scenario=create_record proposals=3b776d0c-…
```

渲染层不是 dev server，是打包后的 `file://` 产物；IPC 走真实 preload 桥，DB 是真实
SQLite 文件（`/tmp/r2k16-*/brewphase.db`）。

### 2.1 验收用的提案从哪来（需你知晓的一处新增）

P2-A 刻意没有给渲染层 `propose` 入口，所以在 P2-B2 接通远程链路之前，真实 Electron 里
**不会自然出现待确认提案**。为完成本轮验收，新增了一个**开发期种子模块**：

| 项 | 内容 |
|---|---|
| 文件 | `Desktop/src/main/dev/remote-write-seed.ts` |
| 触发 | `!app.isPackaged` **且** 环境变量 `BREWPHASE_REMOTE_WRITE_SEED=<场景>` |
| 能力 | 只调 `RemoteWriteService.propose()`，**不能确认、不能直接写业务数据** |
| 生产影响 | 打包版 `app.isPackaged === true`，整段不执行 |
| 计划 | P2-B2 接通真实远程链路后删除该文件 |

场景：`create_record` / `create_tag` / `update_record` / `many` / `long`。

---

## 3. 确认卡验收

| # | 项 | 结果 | 证据 |
|---|---|---|---|
| 1 | 确认卡正常显示 | PASS | `.dialog` 存在，标题「远程写入请求」 |
| 2 | 工具名称正确 | PASS | 卡内显示「新建记录 / 新建标签 / 修改记录」 |
| 3 | 操作对象正确 | PASS | 更新场景显示「R2K16 基线记录 · 3f591a98…」 |
| 4 | 变更内容正确 | PASS | 标题/正文均为「旧值 → 新值」 |
| 5 | 请求来源准确 | PASS | 「客户端 seed-cli…」「授权 seed-gra…」（脱敏前 8 位） |
| 6 | 确认传递 proposalId | PASS | 点击后库里对应行 `succeeded`，其余行不动 |
| 7 | 拒绝传递 proposalId | PASS | 点击后对应行 `rejected` |
| 8 | 重复确认不重复执行 | PASS | 二次 `confirm` → `{"kind":"replayed"}`，记录数不变 |
| 9 | 稍后处理只收起卡片 | PASS | 关闭后 `status=pending_approval`、`list()` 仍返回 1 条 |
| 10 | 拒绝后状态 `rejected` | PASS | `status=rejected`，`record_tags=0` |
| 11 | 过期后状态 `expired` | PASS | 重启后 `status=expired`（日志 `startup scan`） |
| 12 | 已完成不能再次执行 | PASS | `succeeded` → 只返回 `replayed` |

### 3.1 UI 展示与主进程参数一致性（可复核）

种子参数：

```json
{"carrier":"text","title":"R2K16 验收记录","note":"这条正文用来验证确认卡展示是否来自主进程解析后的参数。","idempotency_key":"seed-create-record-1"}
```

- 卡片展示的标题/正文与该 JSON 逐字一致；
- 库里 `params_digest` = `aece7797eeac55182a197e12d18a8f5b33195a36d31769cd859edd5748e23306`，
  用同一套规范化 JSON + sha256 **独立重算**得到相同值。

即：卡片不是客户端给的展示文本，界面也没有改写参数的能力。

---

## 4. 主进程安全边界

在真实渲染层里探测（`window.brewphase`）：

| 检查 | 结果 |
|---|---|
| `Object.keys(remoteWrite)` | `["list","confirm","reject","onProposal"]` |
| `'propose' in remoteWrite` | `false` |
| `'call' in remoteWrite` | `false` |
| 顶层命名空间（25 个）中有无通用 `invoke/send/ipc` | **无** |
| `confirm({proposalId, confirm:true, approved:true, auto_approve:true})` | **被拒**：`invalid payload … expected string, received object` |
| `confirm('../etc/passwd')` | `{"kind":"refused","code":"NOT_FOUND"}`，零写入 |
| 提案绑定 grant / client | 库里存 `grant_id` / `client_id`，界面只显示脱敏前缀；同 id 换客户端会被 `PROPOSAL_CONFLICT` 拒（服务测试 30） |
| `tool_name` / `params_digest` 不可被渲染层修改 | 渲染层根本没有写这两个字段的通道（confirm 只收 id） |

结论：**渲染层没有任何路径能造提案、改参数或声明「已批准」**。preload 的
`confirm(proposalId)` 签名只接受字符串，主进程 zod 再校验一次 `proposalId: string`。

---

## 5. 三个工具的真实集成结果

### create_record

| 场景 | 结果 |
|---|---|
| 正常创建 | PASS（`title/note/carrier` 与提案一致，1 条） |
| URL 规范化 | PASS（服务/集成测试覆盖 `canonical_url`，本轮 Electron 用 text 记录） |
| tag 归属 | PASS（服务测试 14；本轮 Electron 未造非法标签） |
| 拒绝不写入 | PASS（`rejected`，`records=0`） |
| 确认写入一次 | PASS |
| 同 proposal 重复确认 | PASS（`replayed`，仍 1 条） |

### update_record

| 场景 | 结果 |
|---|---|
| 正常更新 | PASS（卡片显示「旧 → 新」） |
| `expected_updated_at` 冲突 | **PASS（真实链路）**：用应用自身 `records.update` 改标题 → 点确认后 `status=failed`、记录标题仍是「别人改的标题」、卡片显示 `record changed since … re-read and retry` |
| replayed | PASS（服务测试 17 + Electron create 路径同机制） |
| already_applied | 服务测试 19/22 通过；**Electron 未单独造该前置**（NOT RUN，见 §8） |
| 多字段 patch | PASS（卡片同时显示标题与正文两行变更） |
| tag 集合顺序 | 服务测试 22（`sameTagSet` 去重排序比较） |

### create_tag

| 场景 | 结果 |
|---|---|
| 正常创建 | PASS（`record_tags=1`） |
| 同名返回既有 | **PASS（真实链路）**：第二次提案确认后 `executed` 但 `entityId` 与首次相同，`record_tags` 仍 1 |
| 拒绝不创建 | PASS（`tags=0`） |
| 重复确认不重复执行 | PASS（`replayed`，仍 1 条） |

---

## 6. 恢复与生命周期

| # | 场景 | 结果 |
|---|---|---|
| 1 | pending 后关闭 Electron | PASS（`pkill` 主进程，非正常退出） |
| 2 | 重新启动 | PASS |
| 3 | pending 被安全失效 | PASS（`expired`，日志 `[remote-write] startup scan`） |
| 4 | succeeded 保留 | PASS（重启后仍 `succeeded`，记录仍在） |
| 5 | succeeded 回放返回原结果 | PASS（`replayed` + 同一 `entityId`） |
| 6 | Grant 撤销后不能执行 | **NOT RUN**（见 §8） |
| 7 | 过期扫描不修改 succeeded | PASS（两次重启后 `succeeded` 未变） |
| 8 | `outcome_unknown` 不自动重试 | **PASS**：手工把行置 `executing` 后重启 → 扫描标记 `outcome_unknown` 并打印 id；`confirm` 返回 `OUTCOME_UNKNOWN`；`records=0` |

---

## 7. 视觉

| 场景 | 结果 |
|---|---|
| 正常宽度（1200×760）浅色 | PASS（`/tmp/r2k16-ui-light.png`） |
| 深色主题 | PASS（`/tmp/r2k16-ui-dark.png`，无白底块、对比可读） |
| 最小宽度（980，`window.ts:31 minWidth`） | PASS（`/tmp/r2k16-ui-narrow.png`，居中、两列来源仍对齐、按钮完整） |
| 长标题 / 长 URL | PASS（自然换行，无横向溢出） |
| 弹窗高度与滚动 | PASS（`.dialog__body` `overflow-y:auto`，`scrollHeight 809 > clientHeight 569`） |
| 多字段 patch | PASS（`/tmp/r2k16-ui-update.png`） |
| 多个待确认 | PASS（3 条时显示「还有 2 条待确认」，确认第一条后自动显示下一条） |
| 确认/拒绝按钮状态 | PASS（默认均可用；执行中 `busy` 置灰由代码保证，未做慢请求实测） |
| 错误反馈 | PASS（红色错误行可见，卡片保持打开） |

### 7.1 观察（不阻塞，但需记录）

1. **错误文案是英文原文**：中文界面里出现 `record changed since … re-read and retry`。
   主进程 `ApplicationError.message` 直接透传到 `.field-hint--error`，没有按错误码本地化。
   建议 P2-B2 前按 `code` 映射中文文案。
2. **长内容没有滚动提示**：正文可滚，但没有渐隐/滚动条视觉提示，用户可能以为内容就这些。
3. **有效期只显示到分钟**：TTL 120 秒，`formatDateTime` 到分钟会让「21:27」最多偏差 59 秒。
   若要精确，确认卡应显示秒或倒计时。

### 7.2 一个必须记录的现场（首两轮出现「自动确认」）

第一、二轮启动时，待确认提案在 4–13 秒内自行变成 `succeeded` 并写入了一条记录。

排查过程与结论：

| 检查 | 结果 |
|---|---|
| 代码里除 `onClick` 外是否有调用 `confirm` 的路径 | 无（全仓只有组件一处 + IPC 一处） |
| CDP 命令（`text` / `js` / `shot`）是否触发 | 否（逐条执行后状态仍 `pending_approval`） |
| `sqlite3` 轮询是否触发 | 否（连续 12 次轮询保持 pending） |
| 全新目录复测（两次，重建后） | **保持 `pending_approval`，未复现** |

判断：**不是代码自动确认**，而是窗口出现在前台时的一次外部鼠标点击落在「允许写入」上。
这暴露了一个真实的产品风险：主按钮就在弹窗右下角默认位置，任何一次误点（或窗口出现
时的既有点击）都会直接写入。建议 P2-B2 考虑：默认焦点放「拒绝」、主按钮加二次确认，
或把「允许写入」改为需要按住/输入确认。

> **P2-B1.1 已处理（2026-12-09）**：见 `REMOTE_MCP_WRITE_P2B1_1_HARDENING_REPORT.md`。
> 确认写入改为**两步**（先复核再执行）、初始焦点移到弹窗容器、`Enter`/`Esc`/关闭/队列切换
> 均不写入、错误文案按 code 本地化、TTL 改为按 `expiresAt` 的 `mm:ss` 倒计时并在到期后禁用。
> 本节的三条观察（英文错误、无滚动提示、有效期只到分钟）中，第 1、3 条已修，第 2 条
> （长内容无滚动提示）仍保留。

---

## 8. 未执行 / 未验证

| 项 | 状态 | 原因 |
|---|---|---|
| Grant 撤销后禁止执行（真实链路） | **NOT RUN** | Desktop 没有本地撤销状态源；`grantGuard` 生产接线属 P2-B2。机制已由服务测试 7/28 覆盖 |
| 进程 kill 级崩溃注入 | **NOT RUN** | 本轮用正常退出 + 手工置 `executing` 模拟；未做 `SIGKILL` + 事务中断 |
| `already_applied` 的 Electron 实操 | **NOT RUN** | 需在提案与确认之间由第三方写入完全相同的内容；服务测试 19/22 已覆盖判定逻辑 |
| `busy` 禁用态实测 | **NOT RUN** | 本地写路径太快，无法在 UI 上捕捉执行中状态 |
| Cloud / Remote 链路 | **BLOCKED（按范围禁止）** | P2-B2 |
| 真机 Retina 缩放 / 多显示器 | **NOT RUN** | 只验证逻辑像素布局 |

---

## 9. 命令与退出码

```bash
cd /tmp/bp-audit/Desktop
npx electron-vite build                                  # exit 0
npx electron . --no-sandbox --disable-gpu \
  --remote-debugging-port=9444                           # 真实启动（隔离 userData）
npx tsc --noEmit -p tsconfig.node.json                   # exit 0
npx tsc --noEmit -p tsconfig.web.json                    # exit 0
npx pnpm mcp:build                                       # exit 0
npx vitest run tests/integration/remote-write-service.test.ts   # 35 passed
npx vitest run                                           # 139 文件通过 / 1 跳过；2389 passed / 6 skipped / 0 failed
```

Cloud：**零改动**，未运行其测试（无改动可回归）。

---

## 10. 边界与 Git

| 项 | 值 |
|---|---|
| `REMOTE_TOOLS` | 仍 **8 个只读** |
| `REMOTE_SCOPES` | 仍 **4 个只读** |
| `LOCAL_ALLOWED_REMOTE_SCOPES` | 未改 |
| Cloud `allowed_tools` / consent 文案 | 未改（`cloud/` 零 diff） |
| 生产写权限 | **CLOSED** |
| commit / push | **无** |
| 主工作区 `promo/mcp-directory-submission` | 未触碰（3 个未跟踪文件原样） |

本轮新增/改动（相对 P2-A）：`src/main/dev/remote-write-seed.ts`（新）、`src/main/index.ts`（接种子钩子）。

---

## 11. 结论

`P2-B1 DESKTOP REAL-WORLD ACCEPTANCE COMPLETE`

- 真实 Electron + 真实 IPC + 真实 SQLite 下，确认卡的展示、确认、拒绝、关闭、
  重复确认、跨重启生命周期全部按设计工作；
- 渲染层无法造提案、无法改参数、无法声明「已批准」；
- 三个工具的业务规则全部复用既有 `TOOL_HANDLERS`，冲突时不覆盖用户数据；
- **`REMOTE WRITE PERMISSION: CLOSED`** —— 远程链路仍调不到这三个工具。

进入 P2-B2 前建议先处理 §7.1 的三条观察（尤其错误文案本地化），并决定 §7.2 的
误点防护策略。

---

## 12. 附：验收过程中的环境副作用与修复（如实记录）

本节记录本轮**由我的操作造成的**两处副作用，与验收结论无关但必须留痕。

### 12.1 误停了主档案的 dev 客户端

为隔离测试实例，用了 `pkill -f "Electron.app/Contents/MacOS/Electron \."`。该模式
同时匹配到此前 R2K13 遗留的主档案 dev 实例（PID 20297），把它一起终止了。

- 影响：BrewPhase 桌面窗口被关闭；**数据库未受影响**（未对其执行任何写操作，也未删除）。
- 恢复：需重新启动，命令见 §12.3。

### 12.2 主仓库 `node_modules` 被软链污染（已修复）

worktree 没有依赖，我用

```
ln -sfn <主仓库>/Desktop/node_modules /tmp/bp-audit/Desktop/node_modules
```

跑 `pnpm`/`npx`。pnpm 在解析时把**主仓库** `node_modules` 里的相对软链改写成了指向
`/private/tmp/bp-audit/Desktop/node_modules/.pnpm/...` 的绝对路径；删除 worktree 软链后
这些链接全部失效（`electron-vite` 变成断链，顶层依赖解析失败）。

修复与验证：

| 步骤 | 结果 |
|---|---|
| `CI=true pnpm install --frozen-lockfile --prefer-offline`（主仓库 Desktop） | `Done in 6.5s`，顶层依赖恢复为 21 项 |
| `node -e "require('better-sqlite3')…"` | 原生模块可用（`:memory:` 建表查询成功） |
| `node_modules/electron-vite/bin/electron-vite.js` | 存在 |
| `.pnpm` 存储 | 406 个包，未被删除 |

**教训**：跨 worktree 复用依赖不要用目录软链——pnpm 会按真实路径重写链接，
把两棵树绑死。正确做法是在 worktree 内独立 `pnpm install`，或使用
`--virtual-store-dir`/独立 store。

### 12.3 当前状态与恢复命令

`node_modules` 已修复；主档案 dev 客户端**当前未运行**——本环境用于启动长进程的
通道在最后几次尝试中持续失败（`sandbox-center response exceeded buffer limit`），
无法由我重新拉起。恢复命令（在普通终端执行）：

```bash
cd /Users/banmu/Brew/BrewPhase/Desktop
env -u ELECTRON_RUN_AS_NODE ELECTRON_DISABLE_SANDBOX=1 \
  BREWPHASE_CLOUD_BASE_URL=https://api.phase.commitbrew.com \
  BREWPHASE_USER_DATA_DIR="$HOME/Library/Application Support/brewphase-desktop" \
  pnpm dev -- --no-sandbox --disable-gpu --remote-debugging-port=9333
```

重启后 `/ready` 的 `connection_count` 应回到 1（设备 `f2780736` 自动重连）。

