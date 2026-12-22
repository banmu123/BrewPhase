# BrewPhase Roundtable — P0 可靠性修复与验收审计（第二轮）

- 仓库：`banmu123/BrewPhase`
- 分支：`feat/roundtable-cross-model-relay`（继续在功能分支工作）
- 远程基线：`7f64d0ce5006ed4b074c65e18c97fa778d328de9`（工作区开始时 HEAD，与 origin 一致 0/0；该分支已推送远程，MVP 稳定性加固等 5 个提交已在远程）
- 日期：2026-12-22
- 范围：仅修复代码审查发现的三个 P0 风险 + macOS 键盘兼容性；未加第三模型、未改交互模式、未合并 main、未推送。

> 上一轮审计（基线 `5bb3ac4`）中「HEAD 未提交、分支未推送」的描述已过时：稳定性加固提交（`1e10e0ff` / `42c2984f` / `5bb3ac42` / `7f64d0ce`）已完成并推送远程。本轮在其上继续。

---

## 一、本轮修复内容

### P0-1 提交状态机：结果未知绝不自动重发

**文件**：`adapters/types.ts`、`chatgpt.ts`、`claude.ts`

- `AISubmitResult` 新增 `phase: 'write' | 'send' | 'confirm' | 'cancelled'`，与失败原因共同构成提交状态机：
  - `input_write_failed`（write）→ 内容未写入，允许安全输入兜底；
  - `send_button_not_found / send_button_not_ready`（send）→ 发送动作从未发生，允许在安全条件下兜底重试一次；
  - `submit_outcome_unknown`（confirm）→ 已点击发送但无法确认网页是否接收，**terminal，绝不重发**；
  - `cancelled_before_submit / cancelled_after_submit`（cancelled）→ 用户停止，绝不重发。
- `classifySubmitFailure()`（导出纯函数）：只有 `input_write_failed` 与 `send_button_not_*` 两类允许自动兜底；其余一律 terminal。
- `submitOutcomeUnknown()`：发送动作发生后的一切异常路径（executeJavaScript 抛错、页面销毁、确认超时）统一产出结果未知，绝不默认「没发出去」。
- **提交确认不再把「输入框被清空」当成功**（旧逻辑 `cleared || userNow > userBefore` 已移除）：清空可能只是页面先清框、后异步渲染节点。
- 兜底链路新增**写入验证**：可信键盘输入后校验编辑器持有完整目标文本，不完整则明确失败返回，绝不带着上一轮残留内容进入第二次提交。
- 一轮提交最多一次自动兜底；第二次仍失败（无论分类）原样返回。

### P0-2 发送阶段停止竞态：取消信号贯穿 adapter

**文件**：`participant-service.ts`（`TurnControl` / `TurnCancelSource` / `SubmissionSignal`）、`adapters/types.ts`、`roundtable-discussion-service.ts`

- `TurnControl` 新增可选 `onCancel(listener)`；`TurnCancelSource` 是取消事件的唯一来源（`cancel()` 幂等、只触发一次监听、订阅时已取消立即通知）。
- `AIPlatformAdapter.submit(context, prompt, signal?)` 接收 `SubmissionSignal`；`createScriptAdapter.submit` 在提交前把 `window.__bpSubmitAbort` 标记初始化进**本轮对应的 WebContents**，取消监听触发时写入 `true`。
- 页面脚本（ChatGPT / Claude 同一纪律）在**发送等待循环每轮、Enter 兜底前、确认循环每轮**轮询该标记：
  - 点击发送前取消 → `cancelled_before_submit`，消息绝不提交；
  - 点击发送后取消 → `cancelled_after_submit`（消息可能已提交、无法撤回，如实注明），后续轮绝不发送。
- 提交结束后 `finally` 注销监听并删除页面标记（不留监听器、不留残留状态）。
- 并行问答与 relay 两条路径都走带 `onCancel` 的 control（`run.cancelSource.control()` / relay session 的 `TurnCancelSource`）；每场/每 run 独立实例，旧任务的监听器随 signal 清理，不污染新任务。
- 明确限制：已提交给模型网页的消息无法撤回——`cancelled_after_submit` 只保证停止后续自动中继。

### P0-3 消息归属：系统消息不误判为用户插话

**文件**：`chatgpt.ts`、`claude.ts`、`poll-engine.ts`、`participant-service.ts`

- **基线时机收紧**：用户消息节点数（`userBefore`）与回答基线都在点击发送**之前**统计（旧实现 `userBefore` 在点击之后）。
- **提交确认按节点身份判定**：出现新的用户消息节点，且其归一化文本包含本轮提交的 prompt（`__bpNormalize` + `indexOf`），宽限窗口 5s（覆盖页面异步渲染）。数量增长 + 文本归属两条同时成立才算本轮消息已进入对话。
- **poll 端归属判定**：`pollScript` 新增 `lastUserText`（最新用户消息可见文本）；`poll-engine` 的手动插话检测由「计数超预期即插话」升级为 `isOwnSubmittedMessage(submittedPrompt, lastUserText)`：
  - 最新文本包含本轮 prompt → 系统自己的消息（延迟渲染/重挂载），继续；
  - 文本不属于本轮 prompt → 真正的手动插话，立即中止、不覆盖不删除；
  - 读不到文本 → 归属未知 → 安全失败（按疑似插话处理）。
- `submittedPrompt` 由 `performTurn` 传入 poll hooks（本轮提交的原始 prompt）。
- **如实声明的技术限制**：ChatGPT / Claude 网页未提供跨轮稳定的消息 ID 供第三方读取，归属判定基于「文本归一化匹配」而非节点身份 ID；极端情况下（系统消息节点被页面改写文本、或用户手动发送了与本轮 prompt 完全相同的内容）可能误判——此时采取安全失败策略（停止中继），绝不覆盖或删除用户消息。连续两条手动消息依赖计数增量，不漏检。

### P1 macOS 键盘兼容性

**文件**：`adapters/types.ts`

- `selectAllModifiersFor(platform)`（导出纯函数）：darwin → `['meta']`（Command+A），win32/linux → `['control']`（Ctrl+A）；全选步骤按平台选择修饰键。
- 保留可信鼠标点击输入框（同步 ProseMirror selection）→ 平台全选 → Backspace 清空 → 逐字符可信键盘输入的完整链路；清空后与写入后均有验证（见 P0-1）。
- 中文/英文/换行/Markdown/代码块/特殊符号/Emoji 走 `JSON.stringify` 注入 + 可信键盘事件；长文本不再使用逐字符输入作为唯一方案（仅在 execCommand 写入校验失败时才触发兜底链路），避免主进程阻塞。

---

## 二、测试与构建结果（实际命令与结果）

### 本地执行的测试（非 Fixture、非真实网页）

| 命令 | 结果 |
|---|---|
| `pnpm -C Desktop typecheck` | 0 error |
| `pnpm -C Desktop build` | 成功（E2E 前重建 out/） |
| `pnpm -C Desktop exec vitest run`（完整套件） | **138 文件 passed / 1 skipped，2305 passed / 6 skipped / 0 failed** |
| `node:vm` 脚本语法验证（`tests/unit/ai-adapters.test.ts`，已固化为固定流程用例） | chatgpt/claude 的 probe/submit/poll 求值后语法全部 OK（含危险文本注入用例） |
| `pnpm -C Desktop exec playwright test tests/e2e/roundtable-relay.e2e.spec.ts` | **7 passed**（3 个既有用例保留原断言 + 4 个新 P0 用例） |
| `pnpm -C Desktop exec playwright test tests/e2e/roundtable-workspace.e2e.spec.ts` | 最终 **4 passed**（首轮出现 1 次 flaky，见下方专项判定） |
| lint | 项目无 lint 脚本（`scripts.lint` 不存在），如实记录，未伪造通过结果 |

### 新增测试清单

| 层级 | 文件 | 用例 |
|---|---|---|
| 单测（新文件） | `tests/unit/adapter-submit-reliability.test.ts`（24 例） | `classifySubmitFailure` 纯函数全覆盖；`selectAllModifiersFor` darwin/win32/linux；`normalizeForMatch`；`isOwnSubmittedMessage`（含安全失败路径）；mock WebContents 驱动 `createScriptAdapter.submit`：写入失败→兜底+校验+二次提交成功、兜底后校验不完整→不二次提交、结果未知→零兜底零重发、cancelled_before_submit→原样返回、send_button_not_found→兜底一次、二次仍失败→不第三次、executeJavaScript 异常→unknown、兜底中途取消→abort 标记真实写入页面、提交前已取消→零输入事件、取消标记 init/abort/cleanup 生命周期、提交后注销监听 |
| 单测（扩展） | `tests/unit/ai-adapters.test.ts`（+6 例，原 5 例保留） | 用户消息基线先于发送（chatgpt/claude）；P0-1 状态机 token（无 `cleared ||`、无 `submit_not_confirmed`）；P0-2 取消标记 ≥3 个检查点；P0-3 确认按「新节点+文本归属」；poll 返回 lastUserText；`vm.Script` 语法固定流程 |
| 集成（扩展） | `tests/integration/relay-discussion.test.ts`（+6 例，原 16 例保留） | P0-1 结果未知→失败且只提交一次；P0-2 等待期停止→cancelled_before_submit、零提交、之后可重新开始；P0-2 停止与提交竞态→cancelled_after_submit、不再中继；P0-3 系统消息延迟出现→三轮完整；P0-3 手动插话（文本不匹配）→中止；P0-3 连续两条手动消息→不漏检 |
| E2E（新用例） | `tests/e2e/roundtable-relay.e2e.spec.ts`（+4） | P0-1 提交结果未知（fixture `submit-unknown`）：只发送一次、整场失败；P0-2 等待发送按钮期间停止（`slow-send-button`）：页面侧取消、夹具零记录；P0-3 系统消息延迟出现（`late-user-node`）：不误判插话、三轮完整；P0-3 手动插话（`manual-interject`）：中止且不进第三轮 |
| E2E 夹具（扩展） | `tests/e2e/web-fixture.ts` | GPT 夹具页参数化 4 种模式：`submit-unknown`（send 已点击、清框、节点永不出现）、`late-user-node`（先清框、900ms 后节点出现）、`manual-interject`（生成期间插入陌生文本 user 节点）、`slow-send-button`（按钮 4s 后出现）；既有默认页与 Claude 页行为不变 |

旧用例全部保留、断言未削弱（relay E2E 3 个旧用例原样通过；集成/单测原有断言全部保留，仅「submit_not_confirmed → submit_outcome_unknown」的 token 断言按新状态机同步更新）。

### roundtable-workspace E2E flaky 专项判定

首轮全套件中出现 1 次失败（`拆出与归位`：`leftAfterDock` 期望 40 实际 326）。处置与证据：

1. 单独重跑该用例：通过；完整文件重跑：再次失败 → 不能当偶发放过；
2. 建立干净基线 worktree（`7f64d0ce`，无本轮改动）独立构建后运行同一文件：4/4 通过；
3. 失败率对照：本分支单独用例连续 3 次通过、完整文件随后 2 次 4/4 通过；基线完整文件 2 次 4/4 通过；
4. 结论：失败发生在「紧随完整构建/大套件后立即运行」的高负载时点，命中该用例注释自证的防抖落库竞态区（400ms 防抖在慢环境不可靠，此前已修过一次）；与本轮 P0 改动（adapter/poll-engine/participant/discussion 主进程逻辑）无模块交集。**判定为既有环境敏感 flaky，非本轮回归**；未修改该用例。

---

## 三、P1～P6 状态更新（在上一轮基础上）

| 项 | 状态 | 本轮证据 |
|---|---|---|
| P1 连续多轮 | `PARTIAL` | 自动化：10 轮交替集成测试仍 PASS（未削弱）；E2E 完整三轮 PASS。真实网页连续多轮：NOT VERIFIED（同下） |
| P2 长回答完整性 | `PARTIAL` | 长度上限与转发一致性集成测试 PASS；新增「兜底后校验不完整绝不二次提交」单测。真实网页长回答端到端：NOT VERIFIED（不把 Fixture PASS 冒充真实网页 PASS） |
| P3 页面刷新/导航 | `PASS`（自动化） | pageToken/会话地址检测集成测试 PASS；新增「executeJavaScript 异常 → submit_outcome_unknown」与「提交前已取消」单测。真实网页刷新：NOT VERIFIED |
| P4 用户手动插话 | `PASS`（自动化） | 旧「计数即插话」误判风险已修：系统消息延迟出现（计数超预期但归属本轮）→ 不误判（集成 + E2E 双层 PASS）；真正插话（文本不匹配）→ 中止（集成 + E2E PASS）；连续两条 → 不漏检（集成 PASS）；归属未知 → 安全失败（单测 PASS）。技术限制如实声明（见 P0-3） |
| P5 停止中继 | `PASS`（自动化） | cancel 幂等、停止中拒绝开始等既有用例保留 PASS；新增：等待发送按钮期间停止 → 页面侧取消、零提交（集成 + E2E PASS）；停止与提交竞态 → cancelled_after_submit 与 before 明确区分（集成 PASS）。真实网页停止：NOT VERIFIED |
| P6 重复点击开始 | `PASS` | session 互斥、starting 闸门既有用例保留 PASS；本轮改动未触碰该机制 |

### 完成标准三条自评（缺一不可）

1. **提交状态未知时绝不自动重发**：✅ 状态机 + terminal 分类 + 零兜底单测 + E2E「只发送一次」断言。
2. **用户停止后，尚未提交的自动消息不再提交**：✅ 取消信号贯穿页面等待循环（E2E 夹具零记录断言）；已提交部分如实标注 `cancelled_after_submit`（无法撤回的限制已声明）。
3. **系统自己的消息不会被误判为用户手动插话**：✅ 节点身份 + 文本归属判定（集成 + E2E 双层 PASS）；归属未知走安全失败。

---

## 四、真实网页验收（本阶段状态）

**全部 NOT VERIFIED**——需要真实登录态与可用网络，本阶段未执行，不使用 Fixture 结果冒充。前置条件与步骤（供下一次执行）：

1. 确认代理客户端对 `chatgpt.com` / `claude.ai` 的路由可用（上轮实测经 `127.0.0.1:7897` 访问 chatgpt.com TLS 握手失败）；
2. 在最新构建的桌面端中放入已登录的 ChatGPT 与 Claude 卡片并加入圆桌（member-state `ready`）；
3. 依次执行：完整三轮 → 连续第二场（检查输入框无残留）→ GPT 长回答转发 → 等待发送期间点停止 → 重复消息检查 → 手动插话检查 → macOS（Command+A）兜底输入验证；
4. 结果如实标注 PASS / FAIL / NOT VERIFIED；ChatGPT composer 若仍不响应程序化输入（上轮确立的平台侧限制），如实记录，不用 Fixture 成功掩盖。

---

## 五、已知风险与未解决项

1. **ChatGPT composer 框架感知限制（平台侧，未解决）**：发送按钮联动对 WebContentsView 程序化输入不响应（上轮真实网页确立）。本轮的取消/状态机修复不改变该限制；间歇成功路径仍保留。
2. **消息归属基于文本归一化匹配**（无稳定第三方消息 ID）：系统消息被页面改写文本、或用户手动发送与本轮 prompt 完全相同内容时可能误判——安全失败（停止中继），不会错发或覆盖。
3. **`cancelled_after_submit` 无法撤回已提交消息**：停止的保证范围是「后续自动中继不再发送」。
4. **roundtable-workspace「拆出与归位」用例存在负载敏感 flaky**（防抖落库竞态，既有问题，本轮未修）。
5. 真实网页验收整体 NOT VERIFIED（见第四节）。

---

## 六、Git 与交付

- 分支：`feat/roundtable-cross-model-relay`；本轮修复为**本地提交**（提交 SHA 见分支 HEAD），**未推送**、未创建 PR、未合并 main、未打 tag（按任务要求等待审查）。
- 基线核对（执行前）：`git status` 干净；HEAD = origin HEAD = `7f64d0ce`，ahead/behind 0/0；远程经 GitHub API 复核无新提交。
- 修复涉及文件（14 个）：
  - 生产代码：`Desktop/src/main/ai-chat/adapters/types.ts`、`adapters/platforms/chatgpt.ts`、`adapters/platforms/claude.ts`、`automation/types.ts`、`automation/poll-engine.ts`、`ai-chat/participant-service.ts`、`roundtable/roundtable-discussion-service.ts`
  - 测试：`tests/unit/adapter-submit-reliability.test.ts`（新）、`tests/unit/ai-adapters.test.ts`、`tests/integration/relay-discussion.test.ts`、`tests/e2e/roundtable-relay.e2e.spec.ts`、`tests/e2e/web-fixture.ts`
  - 文档：`docs/audits/roundtable-mvp-stability-audit.md`（本文）

## 七、是否建议进入下一阶段

**建议进入下一阶段（真实网页复验）**，但真实网页验收在完成前保持阻塞项地位：

- 自动化层三个 P0 修复均有单测/集成/E2E 三层证据且无回归（0 failed）；
- 完成标准三条在自动化层全部成立；
- 剩余不确定性集中在：真实网页下的取消时序表现、文本归属在真实 DOM 的匹配率、ChatGPT composer 平台限制是否仍阻塞发送——这些只能通过第四节的步骤实测，不宜用自动化结论替代。
