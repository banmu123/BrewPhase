# BrewPhase Roundtable — 提交可靠性修复与验收审计（第三轮）

- 仓库：`banmu123/BrewPhase`
- 分支：`feat/roundtable-cross-model-relay`（继续在功能分支工作）
- 本轮基线：`8e40da7c0e7e657e2e6ac752e22cfca73348661f`（基于远程 `7f64d0ce` 的第二轮 P0 修复提交；工作区开始时干净，与 origin 一致）
- 日期：2026-12-22
- 范围：仅修复代码审查发现的 5 个提交可靠性问题（问题1–5）；未加新功能、未做无关重构、未推送、未合并 main。
- 提交：本轮修复为本地提交（SHA 见分支 HEAD），未推送远程。

> 审计沿革：第一轮（基线 `5bb3ac4`）MVP 稳定性加固 → 第二轮（基线 `7f64d0ce`，提交 `8e40da7c`）P0-1/P0-2/P0-3/P1 修复 → 本轮（基线 `8e40da7c`）修复第二轮遗留的 5 个问题。

---

## 一、更正上一轮（第二轮）审计中不属实的结论

1. **「typecheck 0 error」不属实**。第二轮在加入 `vm.Script` 语法用例（`tests/unit/ai-adapters.test.ts` 160–162 行）之后没有再运行 typecheck 就提交了：该用例访问了 `PlatformAdapter` 上不存在的 `adapter.id`，在 `8e40da7c` 上实际 `pnpm typecheck` 报 **3 个 TS2339 错误**。本轮已修复（改用循环里的 `name` 作为文件名），typecheck 重新 0 error。
2. **「换行可正常输入」不属实**。第二轮的键盘兜底把 `\n` 当普通字符发送 `keyDown/char/keyUp '\n'`——Electron 实测 `char '\n'` 不产生任何输入，**全部换行丢失**（用户实测 233 字符发出 217 个、少 16 个换行；本轮 DOM 实测 6/6 个换行全丢），而写入校验用去空白归一化，把换行丢失掩盖成「校验通过」。本轮已改 Shift+Enter 方案并在 Electron 实测确认，校验改为逐行比较可发现换行丢失。
3. 第二轮「P0-3 提交确认按『用户消息节点数增长 + 全部节点文本匹配』判定」的描述随之过时：节点数在虚拟列表下不增长会误报失败、文本匹配检查全部节点会把历史同文本节点当本轮证据。本轮改为统一的用户消息追踪（见问题2）。
4. 第二轮「macOS 全选使用 `selectAllModifiersFor`（Meta/Command+A）」在真实 Electron 中**不生效**：本轮实测 `sendInputEvent` 注入的 Cmd+A 不会触发 macOS 菜单快捷键（`role: 'selectAll'` 的 key equivalent），全选没有发生、旧文本残留叠加。本轮保留平台组合键并追加 `webContents.selectAll()` 兜底（实测有效）。
5. 第二轮新增的 `adapter-real-dom` 类「真实网页」结论一律不存在：第二轮所有自动化结论均为 Fixture / 模拟页面；**真实 ChatGPT / Claude 网页本轮仍未实测（NOT VERIFIED）**。

---

## 二、本轮 5 个问题的修复

### 问题1（严重）：键盘兜底不会执行

**根因**：页面 `submitScript` 在按钮不可用时派发合成 Enter（`KeyboardEvent`，isTrusted=false）并无条件 `sent = true`，随后确认失败返回 `submit_outcome_unknown`（phase confirm）→ 主进程 `classifySubmitFailure` 判 terminal → 兜底永远走不到；`send_button_not_found / send_button_not_ready` 分支实际不可达。

**修复**：`chatgpt.ts`、`claude.ts`、`adapters/types.ts`
- 删除两个平台脚本里的合成 Enter；按钮不可用直接返回 `send_button_not_found`（GPT）/ `send_button_not_ready`（Claude）且 `phase: 'send'`（发送动作从未发生）。
- `createScriptAdapter` 新增 `prepareSendScript` / `confirmSubmitScript` 钩子与可信 Enter 路径：兜底写入并校验通过 → 第二次提交脚本返回 `phase 'send'`（按钮仍不可用）→ 再查取消 → 执行基线脚本（回答基线 + 用户消息追踪基线，与 submitScript 同一套规则）→ 再查取消 → `sendInputEvent` 发**一次**可信 Enter（keyDown + keyUp）→ 只执行确认脚本（节点身份 + 文本归属，5s 宽限）→ 确认不了返回 `submit_outcome_unknown`，绝不再次发送。
- 实测：`keyDown Enter` 单独不会向 contenteditable 插入换行（只触发页面 Enter 发送处理器）。

### 问题2（严重）：虚拟列表下发送成功却报失败

**根因**：提交确认要求用户消息节点数增加；虚拟列表卸载旧节点时数量不变 → 确认失败报 unknown。poll 的手动插话检测同样依赖数量 → 虚拟列表下会漏检。文本匹配检查全部节点 → 历史同文本节点会被当成本轮证据。

**修复**：`adapters/types.ts`（PAGE_HELPERS）、`chatgpt.ts`、`claude.ts`
- 新增 `__bpUserTrackBegin` / `__bpUserTrackScan`（提交确认与 poll **共用同一套识别规则**）：
  - 节点身份优先：稳定属性 key（ChatGPT 候选 `data-message-id` / `data-turn-key` / `data-chatgpt-selection-message-id`；Claude 候选 `data-message-id` / `data-turn-key`），key 不在基线集合即新节点；
  - 无稳定属性：`Begin` 发送前给现有节点打 `data-bp-user-seen="old"` 标记，`Scan` 发现不具备 "old" 标记的新节点后改写为 `"new"` 并只计一次 seq（第四轮进一步改为每次扫描重新读取新节点当前文本，见第八节）；
  - `seq` 单调递增（已识别节点不再重复计数），不依赖当前 DOM 节点数量——虚拟列表卸载旧节点不影响识别与 seq。
- 提交确认：只对 `scan.fresh`（本轮新识别节点）做归一化文本归属匹配（`indexOf(expected)`），历史旧节点不参与；`userMessageSeq = scan.seq`。
- poll：`userMessageSeq: scan.seq`、`lastUserText: scan.lastText`；poll-engine 的手动插话判定（`isOwnSubmittedMessage`）保持不变。
- **限制如实声明**：真实 ChatGPT / Claude 用户消息节点是否带上述稳定属性**本轮未在真实网页验证（NOT VERIFIED）**；无稳定属性时退回「发送前打标记」，若页面重挂载无属性旧节点会丢失标记（可能重新计入新节点，但文本归属不匹配本轮 prompt 不会误判为本轮消息；若它成为最新节点会使 poll 判为疑似手动插话而安全停止）。有稳定属性时无此问题。

### 问题3（中）：键盘兜底丢失所有换行

**根因**：`for (const ch of prompt) sendInputEvent({ type: 'char', keyCode: ch })` 对 `\n` 无效（实测不产生输入）；校验用 `__bpNormalize` 去全部空白，掩盖了换行丢失；校验脚本读 `document.querySelector('[contenteditable="true"]')`（页面第一个 contenteditable），不是被聚焦输入的那个；此外第二次 submit 的唤醒重写（execCommand delete+insertText）会覆盖可信键盘写入的精确多行文本（实测导致连续空行多出 1 个）。

**修复**：`adapters/types.ts`、`chatgpt.ts`、`claude.ts`
- 新增纯函数 `buildKeyboardInputEvents(prompt)`：换行 → `keyDown Enter(shift) → char '\r'(shift) → keyUp Enter(shift)`；**Electron 实测**该序列触发 `beforeinput:insertLineBreak`，6/6 换行原样保留、含连续空行与代码块围栏，且不触发 Enter 发送处理器；`char '\n'`、裸 Enter 均不再发送。
- 新增 `textMatchesForWrite`（主进程）与 `__bpWriteMatches`（页面）：逐行归一化（去行首尾空白、合并连续空行、去首尾空行）后比较——**换行丢失必败**；单行文本保持原空白容错。`submitScript` 写入校验、`__bpTypeInto` 三条写入路径、兜底校验统一使用它。
- `focusScript` 给目标编辑器打 `data-bp-focus-target="1"` 标记；`VERIFY_EDITOR_SCRIPT` 只读该标记元素（与聚焦、输入同一元素）；提交结束清理标记。
- `submitScript(prompt, { trustedTyped })`：可信键盘兜底后的第二次提交传入 `trustedTyped: true`，等待按钮期间不再执行 execCommand 唤醒重写，保留逐行精确内容。
- 实测（本轮）：`webContents.selectAll()` 后 Backspace 能清空目标编辑器；macOS 上 `sendInputEvent` 的 Cmd+A 不会触发菜单快捷键，因此保留平台组合键后再调 `page.selectAll()` 作为确定性全选。

### 问题4（中）：类型检查失败

`tests/unit/ai-adapters.test.ts` 的 `vm.Script` 语法用例使用 `adapter.id`（`PlatformAdapter` 无此字段）→ 改为使用循环里的 `name`；`tests/integration/support/adapter-harness.ts` 的环境变量对象类型改为 `Record<string, string>`。`pnpm typecheck` 0 error。

### 问题5（低）：已取消的信号仍会发送

**根因**：`submit()` 开头 `abortRequested = signal.isCancelled()` 先 `pushAbort()` 把 `window.__bpSubmitAbort` 置 true，随后又 `await executeJavaScript('window.__bpSubmitAbort = false; true')` 把它重置为 false，提交脚本照常执行。

**修复**：`adapters/types.ts`
- `submit()` 最开头 `if (signal?.isCancelled()) return { ok: false, reason: 'cancelled_before_submit', phase: 'cancelled' }`——**不执行任何页面脚本**（单测断言 `executeJavaScript` 零调用、零输入事件）。
- 初始化顺序改为：先 `init false` → 再注册 `onCancel` 监听 → 注册后补查 `signal.isCancelled()`（覆盖 init await 期间发生的取消：补写 abort 标记并立即返回 cancelled_before_submit）。
- 兜底写入前、第二次提交前、记录基线后按 Enter 前均有取消检查（新增单测覆盖「记录基线后、Enter 前取消 → 不按 Enter」）。

---

## 三、测试与构建结果（实际命令与实际输出）

### 本轮执行命令

| 命令 | 结果 |
|---|---|
| `pnpm -C Desktop typecheck` | **0 error**（TS2339 三处已消除） |
| `pnpm -C Desktop test`（= `mcp:build && vitest run`） | **139 文件 passed / 1 skipped，2324 passed / 6 skipped / 0 failed**（用时 246.7s；含新增真实 DOM 集成 7 例） |
| `pnpm -C Desktop build` | 成功（`✓ built in 155ms`，postbuild 扩展产物就绪） |
| `pnpm -C Desktop exec playwright test tests/e2e/roundtable-relay.e2e.spec.ts` | **7 passed（1.0m）**：完整三轮 / 节点结构变化 / 停止后续传递 / P0-1 结果未知 / P0-2 等待期停止 / P0-3 延迟节点 / P0-3 手动插话 |
| lint | 项目无 lint 脚本（`scripts.lint` 不存在），如实记录 |

### 修复前失败证据（先写测试，再改代码）

- 单测（修复前）：`adapter-submit-reliability.test.ts` 新增/更新的 6 例全部失败（预取消仍执行脚本、换行丢失校验通过、无 Shift+Enter 序列、可信 Enter 编排缺失等）；`ai-adapters.test.ts` 新增的 8 例结构性断言失败（合成 Enter 仍在、无 `__bpUserTrackScan`、无 `__bpWriteMatches` 等）。
- 真实 DOM 集成（修复前）：`tests/integration/adapter-real-dom.test.ts` **7/7 失败**（Duration 64.72s）：
  - 无按钮 submitScript 返回 `submit_outcome_unknown`（合成 Enter）13.3s；
  - 完整 submit 无可信 Enter、发送 0 次但误报 unknown 13.2s；
  - 虚拟列表确认失败 5.2s；虚拟列表手动插话 poll 未发现 5.2s；
  - 同文本旧节点误确认成功 0.18s；
  - 多行+诱饵输入框兜底失败 13.3s；Claude 无按钮返回 unknown 13.3s。

### 新增/修改的测试

| 文件 | 本轮变化 |
|---|---|
| `tests/integration/adapter-real-dom.test.ts`（新，7 例） | **真实 adapter 脚本 + 真实主进程编排 + 真实 Chromium 页面（Electron harness）+ 真实 sendInputEvent**：① 真实 submitScript 无按钮 → phase send、页面零 Enter；② 完整 submit 无按钮无处理器 → 单次可信 Enter、实际发送 0 次、unknown；③ 虚拟列表卸载+追加（数量不变）→ 确认成功、poll 回答/用户消息正确；④ 虚拟列表手动插话（数量不变）→ seq 增长、lastUserText 为手动文本、poll-engine 判手动中止；⑤ 同文本旧节点 + 新节点非本轮 → 不确认成功；⑥ 隐藏诱饵输入框 + 多行 prompt（5 换行含空行/代码块）→ 换行原样保留（sends[0] === prompt）、Shift+Enter 5 次、可信 Enter 恰 1 次、确认成功；⑦ Claude 无按钮 → `send_button_not_ready` phase send、零 Enter |
| `tests/integration/support/adapter-harness.ts`、`support/adapter-harness/main.cjs`（新） | Electron 测试底座：真实窗口 + 与生产一致的编辑菜单（selectAll role）+ WebContents 桥接（executeJavaScript / sendInputEvent / selectAll / focus 串行队列） |
| `tests/unit/adapter-submit-reliability.test.ts`（+6 例，更新 1 例） | 问题5 预取消零脚本；问题3 换行丢失校验失败且不二提、Shift+Enter 6 事件全 shift 且无裸 Enter/char `\n`；问题1 可信 Enter 顺序（submit→focus→verify→submit→prepare→enter→confirm）、确认失败只 unknown 且 Enter 恰一次、基线后取消不按 Enter。原「进入 submit 前已取消」例从断言执行过 1 次 submit 改为断言零脚本（强化） |
| `tests/unit/ai-adapters.test.ts`（+8 例结构断言，更新 2 例） | 问题1 无合成 Enter / phase send；问题2 track 统一规则（`__bpUserTrackBegin`/`__bpUserTrackScan`/`scan.fresh`/`indexOf(expected)`、无 `nodes.length > userBefore`）；poll 同规则；问题3 `__bpWriteMatches`；修复 `adapter.id` 类型错误（问题4）。旧「`key: 'Enter'`」合成 Enter 断言按新机制改为不含 `KeyboardEvent` |
| `tests/integration/relay-discussion.test.ts`、`tests/e2e/roundtable-relay.e2e.spec.ts`、`tests/e2e/web-fixture.ts` | 未改动（既有断言原样保留并通过） |

### 旧测试保留情况

未删除任何既有测试；更新的是随修复机制变化的断言（合成 Enter 不再存在、确认机制从计数改为 track、预取消从「仍执行 1 次脚本」强化为「零脚本」），均未削弱原断言目标。

---

## 四、P1～P6 与三条不可破坏规则（自动化层状态）

| 项 | 状态 | 证据 |
|---|---|---|
| 规则1：发送动作发生后绝不自动重发 | `PASS`（自动化） | 问题1 可信 Enter 只发一次（单测顺序断言 + 真实 DOM 发送 0/1 次断言）；E2E「结果未知只发送一次」PASS |
| 规则2：停止后未提交消息不得再提交 | `PASS`（自动化） | 等待期取消页面侧退出（E2E 零记录）；基线后 Enter 前取消（单测零 Enter）；问题5 预取消零脚本（单测） |
| 规则3：绝不覆盖/删除用户手动消息 | `PASS`（自动化） | 手动插话只停止中继，不触碰用户节点（集成 + 真实 DOM 虚拟列表 + E2E）；归属未知安全失败 |
| P1 连续多轮 | `PARTIAL` | 10 轮集成 PASS、E2E 三轮 PASS；真实网页 NOT VERIFIED |
| P2 长回答完整性 | `PARTIAL` | 长度上限/转发一致性 PASS；真实网页长回答 NOT VERIFIED |
| P3 页面刷新/导航 | `PASS`（自动化） | 既有 pageToken/会话地址用例 PASS；真实网页刷新 NOT VERIFIED |
| P4 手动插话 | `PASS`（自动化） | 虚拟列表数量不变仍检出（真实 DOM）；延迟节点不误判；连续两条不漏；真实网页 NOT VERIFIED |
| P5 停止中继 | `PASS`（自动化） | 取消信号贯穿等待循环/确认循环；`cancelled_before_submit` 与 `cancelled_after_submit` 区分保留；真实网页 NOT VERIFIED |
| P6 重复点击开始 | `PASS` | 既有 session 互斥用例保留 PASS；本轮未触碰 |
| Q1 键盘兜底执行（问题1） | `PASS`（真实 DOM 模拟页面） | 无按钮 → phase send → 兜底 → 单次可信 Enter → 确认/unknown 路径全部验证；真实 ChatGPT/Claude 网页 NOT VERIFIED |
| Q2 虚拟列表消息归属（问题2） | `PASS`（真实 DOM 模拟页面） | 数量不变确认/插话检出；稳定属性存在性真实网页 NOT VERIFIED（候选属性 + 无属性标记兜底） |
| Q3 换行与校验元素（问题3） | `PASS`（真实 Electron 实测） | Shift+Enter 6/6 换行保留；逐行校验发现换行丢失；诱饵输入框下读同一元素；真实 ChatGPT/Claude 网页 NOT VERIFIED |

---

## 五、真实网页验收（NOT VERIFIED）

本轮未执行真实 ChatGPT / Claude 网页验收（网络与登录条件同前轮；且不把模拟页面 / Fixture 结果冒充真实网页结论）：
- 真实网页复验前置与步骤同第二轮：代理可达 → 最新构建桌面端 → 已登录两张卡加入圆桌 → 完整三轮 / 第二场无残留 / 长回答转发 / 等待期停止 / 重复消息 / 手动插话 / Command+A 兜底输入。
- 需特别复验：真实用户消息节点是否存在 `data-message-id` / `data-turn-key`（决定 key 模式还是标记模式）；真实页面 Shift+Enter 是否与模拟页面一致；真实 ChatGPT composer 仍不响应程序化输入时（上轮平台侧限制）按 FAIL 记录。

---

## 六、已知风险与未解决项

1. 真实网页全链路 **NOT VERIFIED**（见第五节）；真实页面用户消息节点稳定属性是否存在未验证。
2. 无稳定属性时退回「发送前打标记」：页面重挂载无属性旧节点会丢标记（旧节点可能被重新计入新节点；文本归属不会把它当本轮消息，但可能触发疑似插话的安全停止）。
3. Electron 程序化 `sendInputEvent` 无法触发 macOS 菜单快捷键（Cmd+A）：已用 `webContents.selectAll()` 兜底；Windows/Linux 的 Ctrl+A 路径未在本机实测。
4. ChatGPT composer 平台侧限制（上轮真实网页确立）本轮未改变。
5. 真实网页确认宽限 5s、等待按钮 8s 均为经验值，真实网络慢页面下的表现未验证。
6. `roundtable-workspace`「拆出与归位」用例的既有负载敏感 flaky 未处理（与本轮无关）。

---

## 七、Git 与交付

- 分支：`feat/roundtable-cross-model-relay`；基线 `8e40da7c`；本轮为本地提交（SHA 见分支 HEAD），**未推送**、未创建 PR、未合并 main。
- 本轮修改文件：
  - 生产：`Desktop/src/main/ai-chat/adapters/types.ts`、`adapters/platforms/chatgpt.ts`、`adapters/platforms/claude.ts`
  - 测试：`tests/integration/adapter-real-dom.test.ts`（新）、`tests/integration/support/adapter-harness.ts`（新）、`tests/integration/support/adapter-harness/main.cjs`（新）、`tests/unit/adapter-submit-reliability.test.ts`、`tests/unit/ai-adapters.test.ts`
  - 文档：`docs/audits/roundtable-mvp-stability-audit.md`（本文）
- lint 脚本不存在，如实记录。

---

## 八、第四轮（2026-12-22 下午，基线 `67a73824`）

基线 `67a73824`（= 第三轮提交；工作区开始时干净，与 origin 一致）。本轮只做三项收敛修复，不合并 main。

### 8.1 修复内容

1. **确认窗口内用户节点先出现、400ms 后填字（chatgpt.ts / claude.ts 的 submitScript 与 confirmSubmitScript）**
   - 根因：`__bpUserTrackScan` 只在首次识别到新节点时把当时文本放进 `fresh`，并把该节点记为已识别；节点先以空文本挂载、稍后填字时，后续扫描不会再读取它的文字 → 确认窗口超时误报 `submit_outcome_unknown`。
   - 修复：`__bpUserTrackScan` 维持「新节点身份」（key 不在 baseKeys / 无属性节点标记非 "old"），但**每次扫描都把本轮所有新节点的当前文本重新读入 `fresh`**；seq 仍按首次识别计一次（不重复计数）。`__bpUserTrackBegin` 把发送前已有节点标记为 "old"；无有效基线时把当前全部节点视为基线（不产生 fresh、不推进 seq，避免无基线凭空认领）。
   - submitScript 与 confirmSubmitScript 确认循环本来就每 100ms 扫一次 `scan.fresh` 并做 `indexOf(expected)`，因此共享修复同时覆盖两条路径。

2. **可信 Enter 发送前预检（adapters/types.ts）**
   - 新增 `TRUSTED_ENTER_PRECHECK_SCRIPT`：返回 `{ focused, text }`（焦点是否仍在 `[data-bp-focus-target="1"]` 目标编辑器或其内部、目标编辑器当前文本）。
   - `submit()` 在 prepareSendScript 之后、按下可信 Enter 之前执行预检：焦点不在目标输入框 → 返回 `trusted_enter_precheck_failed (focus …)`；文本经 `textMatchesForWrite` 比较不再等于 prompt → 返回 `trusted_enter_precheck_failed (editor content …)`；均 `phase: 'send'`（发送动作从未发生）且不按 Enter、不做确认。预检之后、Enter 之前再查一次取消。

3. **adapter-real-dom 拆为独立脚本**
   - 目录迁移：`tests/integration/adapter-real-dom.test.ts` + `tests/integration/support/adapter-harness*` → `tests/real-dom/adapter-real-dom.test.ts` + `tests/real-dom/support/adapter-harness*`（git mv）。
   - 新增 `vitest.real-dom.config.ts` 与 `package.json` 脚本 `test:real-dom`；默认 `vitest.config.ts` 不再包含它 → `pnpm test` 不再启动 Electron。
   - 图形环境守卫：Linux 无 `DISPLAY`/`WAYLAND_DISPLAY` 时 `beforeAll` 打印原因并 skip；Electron 底座启动失败也 `ctx.skip(reason)` 说明原因，而非报环境错误。
   - `tsconfig.node.json` include 增加 `tests/real-dom/**/*.ts` 与 `vitest.real-dom.config.ts`。

### 8.2 先失败后通过（本轮证据）

- 修复前：单测 `adapter-submit-reliability.test.ts` 3 失败（顺序含 precheck、2 条预检失败用例）；真实 DOM 套件 5 失败 / 7 通过（GPT submitScript 空节点延迟填字 5224ms、Claude 同 5223ms、可信 Enter 路径空节点延迟填字 22527ms、焦点移走仍发送、文本被改仍发送；Duration 132.04s）。
- 修复后：单测 63/63（含新增 2 条 precheck 单测与 1 条更新后的顺序断言）；真实 DOM 套件 **12/12 通过**（117.79s）。

### 8.3 本轮实际命令输出

| 命令 | 结果 |
|---|---|
| `pnpm -C Desktop typecheck` | **0 error** |
| `pnpm -C Desktop test` | **138 文件 passed / 1 skipped，2319 passed / 6 skipped / 0 failed**（185.73s；已不含 Electron real-dom） |
| `pnpm -C Desktop test:real-dom` | **12 passed**（117.79s；真实 Electron 页面 + 真实 adapter 脚本 + 真实 sendInputEvent） |
| `pnpm -C Desktop build` | 成功（`✓ built in 160ms`） |
| `playwright test tests/e2e/roundtable-relay.e2e.spec.ts` | **7 passed（1.0m）** |
| lint | 无 lint 脚本，如实记录 |

### 8.4 新增测试（本轮）

- 真实 DOM（`tests/real-dom/adapter-real-dom.test.ts` +5）：GPT / Claude submitScript 空节点先出现、400ms 后填字 → 确认成功且只发送一次；GPT confirmSubmitScript（可信 Enter 路径）同场景；焦点被移走 → 不发送可信 Enter（实际发送 0、trusted Enter 0）；内容被改为不等于 prompt → 不发送可信 Enter（实际发送 0、trusted Enter 0）。预检测试的改焦点/改文本定时器只在看到可信键盘事件（keydown）后才上发，避免撞上首轮 execCommand 写入阶段。
- 单测（`adapter-submit-reliability.test.ts` +2 并更新顺序断言）：焦点预检失败 → phase send、无 Enter、不确认；内容预检失败 → phase send、无 Enter、不确认；顺序断言加入 precheck（submit→focus→verify→submit→prepare→precheck→enter→confirm）。

### 8.5 仍未验证（NOT VERIFIED）

真实 ChatGPT / Claude 网页全链路仍未实测：真实页面用户消息节点「先挂载后填字」的时序、稳定属性存在性、真实页面 Shift+Enter 与焦点预检表现均为 NOT VERIFIED；模拟页面 / 真实 DOM 通过不等于真实网页通过。
