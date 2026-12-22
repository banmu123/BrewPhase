# BrewPhase Roundtable — MVP 稳定性加固与验收审计

- 仓库：`banmu123/BrewPhase`
- 分支：`feat/roundtable-cross-model-relay`（继续在功能分支工作，未新建分支）
- 审查基线：`5bb3ac427038dfb6d00f7e1973d4755877c779cd`（工作区开始时 HEAD，与 origin 一致 0/0）
- 日期：2026-12-21
- 范围：仅圆桌跨模型互答链路的稳定性加固；未加第三模型、未扩展产品交互、未重构无关模块。

---

## 一、阶段 A：代码审查结论

### 1.1 状态机与任务生命周期（现状）

```
RelaySnapshot.status: idle → running → completed | failed | cancelled
RelayTurnState:      checking → sending → generating → completed | failed
调度:  start() → describeParticipants 校验（登录/平台/适配） → session 创建
       → 串行轮次（默认 3: GPT→Claude→GPT） → 每轮 buildPrompt → 长度检查
       → ParticipantService.executeTurn（probe→submit→poll） → persistAnswer
       → 任一轮失败即 break；session 在 finally 释放。
取消:  cancel() 翻转 session.cancelled → 当前轮 control.isCancelled 驱动
       poll 退出 → 循环检查 session.cancelled break → finally 释放。
互斥:  starting 同步占位（describeParticipants await 窗口）+ isBusy。
```

### 1.2 审查发现的缺口（修复前）

| 编号 | 缺口 | 风险 |
|---|---|---|
| G1 | cancel 后 `isBusy` 立即放行，旧任务闭包的实例级 `cancelled/control` 会被新任务 `start` 重置——旧任务与新任务状态互相污染 | P6 |
| G2 | cancel 后旧任务 `emit()` 会广播旧快照，覆盖新任务状态 | P6 |
| G3 | 仅域名级导航检测（ownsURL）——同域内切到另一个会话（GPT `/c/<id>`→`/c/<id2>`）不触发失败，转发消息可能发进错误会话、回答可能误读 | P3 |
| G4 | 无页面刷新检测——reload 丢失 `window` 状态，ChatGPT turn-key 序号重置，历史回答可能被当成新回答 | P3 |
| G5 | 无用户手动插话检测——自动交流期间用户手动发消息会上下文错乱 | P4 |
| G6 | 提交确认用「用户消息节点存在性」检查——历史对话里恒有 user 节点 → **确认恒通过**，消息没发出去也报成功（真实网页实测证实） | P5/P1 |
| G7 | 固定 3 轮——无法执行 10 轮连续性自动化验证 | P1 |
| G8 | execCommand 写入对 ProseMirror 偶发/持续「DOM 变了但框架无感知」（输入框有文本、发送按钮不出现），无有效兜底 | P1/P3 |

### 1.3 修复清单（阶段 B）

| 文件 | 修复 |
|---|---|
| `roundtable-discussion-service.ts` | **session 模型重写**：每场任务独立 `{taskId, cancelled, snapshot, control}`——G1/G2 根治；`totalTurns` 参数化（默认 3，产品交互不变）；上下文泛化为 `lastGptAnswer/lastClaudeAnswer` 支持任意轮数交替；`buildSpecs` 循环生成轮次 |
| `poll-engine.ts` | `PollHooks` 新增 `submittedURL / submittedPageToken / expectedUserMessageSeq`；轮询每轮检查——G3（会话切换，origin+pathname 对比容忍 hash/query）、G4（token 丢失=刷新）、G5（用户消息数超出基线=手动插话）三项均**立即中止本轮**，绝不盲目重发 |
| `adapters/types.ts` | `AISubmitResult/AIPollResult` 扩展三个字段；`createScriptAdapter.poll` **完整透传**（旧实现只挑 3 个字段——曾导致新检查永远误判页面刷新，已在修复过程中发现并纠正）；`createScriptAdapter.submit` 增加三级写入兜底（execCommand 失败 → 可信鼠标点击同步 PM selection → Ctrl+A/Backspace 清空 → 逐字符可信键盘注入）；`focusScript` 接口（返回输入框中心坐标供可信点击） |
| `chatgpt.ts / claude.ts` | 提交确认改**计数对比**（userNow > userBefore）——G6 根治；发送等待窗口 2.5s→8s（SPA 水合）；重写唤醒 2→5 次；pollScript 返回 `userMessageSeq/pageToken`；submitScript 返回 `userMessageSeq/submittedUrl/pageToken` |
| `participant-service.ts` | performTurn 把 submit 的会话地址/标记/插话基线传入 poll hooks |
| `RoundtableRelayBar.tsx` | 进度文案用 `snapshot.totalTurns`（默认 3，UI 显示不变） |
| `contracts/roundtable-relay.ts` | `RelayTurnRecord.index` 放宽为 number；`RelaySnapshot` 增加 `totalTurns` |

### 1.4 探索后放弃的方案（附实测证据）

- 合成 `ClipboardEvent('paste')`：isTrusted=false，ProseMirror 忽略——无效，已移除。
- `webContents.insertText`：对 ChatGPT 新版 composer「写入 DOM 但框架无感知」（实测输入框有文本、按钮恒为"开始语音"）；对 Claude 有效。
- `webContents.paste()`（真实剪贴板粘贴）：实测内容未进入输入框。
- 最终采用：**可信鼠标点击同步 PM selection → Ctrl+A → Backspace → 逐字符 sendInputEvent type:'char'**（写入了完整文本且未被 PM 回滚——selection 同步是关键突破），但 **ChatGPT 新版 composer 的发送按钮联动仍不响应程序化输入**（详见第四节）。

---

## 二、六项验收结果

| 项 | 状态 | 证据 |
|---|---|---|
| **P1 连续多轮** | `PARTIAL` | 自动化：**10 轮交替模拟 PASS**（真实 ParticipantService+DiscussionService+SQLite，断言每轮恰好发送一次、平台交替、转发内容指向最新回答，集成测试 22 用例全过）。真实网页：**NOT VERIFIED**——产品 MVP 固定 3 轮交互，且真实 GPT 轮卡在 composer 框架感知限制（见 P6 后说明），未完成一次完整真实三轮，故 5 轮真实连续测试未执行 |
| **P2 长回答完整性** | `PASS` | 三段上限（输入 4,000/单段 16,000/完整 40,000）；超限明确失败标注是哪位模型（集成测试断言）；6,000 字完整转发一致（集成测试）；Markdown/代码块/特殊字符/多段换行长回答转发内容一致（新增集成测试）。字符数 vs 字节数：所有上限以 JS 字符串 length（UTF-16 码元）计，与写入路径一致，无混淆。真实网页长回答端到端 NOT VERIFIED（同 P1 阻塞） |
| **P3 页面刷新与导航** | `PARTIAL` | 自动化：pageToken 变化 → 本轮失效不误读历史回答（集成测试 PASS）；域名级导航、tab 关闭、页面销毁处理已有（原有+回归 PASS）。真实网页刷新/导航：**NOT VERIFIED**（被 P1 阻塞）。「不确定是否成功提交时绝不盲目重发」由 submit_not_confirmed 诚实失败保证 ✓ |
| **P4 用户手动插话** | `PARTIAL` | 自动化：生成期间用户消息数超基线 → 立即中止、不再转发（集成测试 PASS，note=`user sent a manual message...`）。技术限制如实声明：无法从第三方网页 DOM 区分「用户手动消息」与「relay 自动消息的历史节点」，采用**计数基线**方案（提交后记录预期值，超出即中止）——这是安全策略而非精确归属判定；若用户在**同一轮两次轮询之间**手动发送且页面未及时渲染，存在漏检窗口 |
| **P5 停止中继** | `PASS`（自动化） | cancel 幂等（重复调用无副作用，测试 PASS）；生成轮取消后不再转发（PASS）；「停止中再开始」明确拒绝且互不干扰、旧任务退出后新任务全新 taskId（PASS）；取消驱动 poll 退出、无遗留 timer（poll 用 sleep 循环，cancel 即退出）。真实网页：**NOT VERIFIED**（未进入生成阶段） |
| **P6 重复点击开始** | `PASS` | 自动化：并发 5 次开始只启动一场（PASS）；「停止中再开始」拒绝（PASS）；停止后重新开始新 taskId 隔离（PASS）。**真实网页 PASS**：重复点击触发 IPC 拒绝 `another roundtable discussion is running`，未产生并发任务（CDP 实测） |

---

## 三、自动化测试结果（阶段 C，实际命令与结果）

| 命令 | 结果 |
|---|---|
| `pnpm -C Desktop typecheck` | 0 error（修复过程中曾暴露 1 处测试类型错误，已修） |
| `pnpm -C Desktop build` | 成功 |
| **PAGE_HELPERS 模板求值后语法验证**（`new vm.Script(evaluated)`） | OK（本轮已将其纳入固定流程——上轮事故教训） |
| `pnpm -C Desktop exec vitest run`（完整套件） | **138 文件 / 2242 passed / 29 skipped / 0 failed**（含 8 个新增稳定性用例） |
| `pnpm -C Desktop exec playwright test tests/e2e/roundtable-relay.e2e.spec.ts` | **3 passed**（完整链路/读取失败/停止，38s） |
| lint | 项目无 lint 脚本（`scripts.lint` 不存在），如实记录 |

---

## 四、真实网页验收（阶段 D，CDP 实测）

前置：真实 ChatGPT 与 Claude 卡片均已登录并加入圆桌（member-state `ready`，CDP 拖拽实测）。

| 项 | 结果 |
|---|---|
| GPT→Claude→GPT 完整链路 | **FAIL** — GPT 轮 180s 超时，诊断 `no new answer observed`；现场证据：输入框残留完整问题文本、发送按钮恒为「开始语音」 |
| 重复点击开始 | **PASS** — 第二次点击触发 IPC 拒绝，未并发 |
| 停止中继 | **NOT VERIFIED** — 未进入生成阶段（被 GPT 轮阻塞）；两次 relay 均在 submit 阶段诚实失败 |
| 页面刷新 | **NOT VERIFIED**（同上阻塞） |
| 用户手动插话 | **NOT VERIFIED**（同上阻塞） |
| 连续 5 轮 | **NOT VERIFIED**（产品固定 3 轮 + GPT 轮阻塞） |

### GPT composer 关键限制（本轮实测确立，代码证实+真实运行验证）

ChatGPT 新版 composer（ProseMirror）的**发送按钮状态联动**对 WebContentsView 的程序化输入不响应：

| 写入方式 | DOM 写入 | 按钮联动 |
|---|---|---|
| `execCommand('insertText')` | ✅ | ❌（历史上有一次间歇成功，不可依赖） |
| 合成 paste 事件 | ❌（isTrusted=false 被忽略） | ❌ |
| `webContents.insertText` | ✅ | ❌ |
| `webContents.paste()` | ❌ | ❌ |
| **可信鼠标点击同步 selection + Ctrl+A/Backspace + 逐字符 sendInputEvent type:'char'（完整 keyDown→char→keyUp）** | ✅（**未被 PM 回滚**，本轮突破） | ❌（仍不联动） |

结论：文本能可靠进入输入框，但**发送按钮的出现由 ChatGPT 侧状态机控制，程序化输入不触发**。用户**手动打字**有效。这不是 BrewPhase 可单方面修复的问题。

**对用户透明的缓解建议**（不擅自扩大产品范围，供决策）：
1. 保持当前实现——间歇性成功路径仍在（用户 21:24 前曾成功过一轮）；
2. 若要 MVP 稳定可用，需要产品级半自动方案（如：转发内容进剪贴板 + 提示用户 Ctrl+V 发送）或接受「Claude 轮自动、GPT 轮手动确认」的混合模式——**均属产品决策，本轮未实施**。

---

## 五、已知问题与未验证项

1. **GPT composer 框架感知限制**（上述）——P1/P3/P4/P5 的真实网页项被阻塞。
2. 手动插话计数基线存在理论漏检窗口（同一轮两次轮询间发送且未渲染）。
3. 16,000 单段上限是工程折中；GPT/Claude 网页输入框的真实承载上限未实测（长回答真实端到端未跑通）。
4. `webContents.insertText` 对 Claude 有效、对 ChatGPT 无效——两平台差异保留在 fallback 链中。

---

## 六、Git 与交付

- 分支：`feat/roundtable-cross-model-relay`；HEAD 仍为基线 `5bb3ac4` + 本次改动（**未提交**，等待审查）。
- `git diff --check`：无输出；改动 9 文件（7 生产 + 2 测试），610+/199-。
- 未推送、未创建 PR、未合并、未打 tag（按任务要求）。
- 报告：`docs/audits/roundtable-mvp-stability-audit.md`（本文）。
- 桌面端当前以后台任务运行加固后代码（CDP 9222）。

---

## 七、是否建议进入 MVP 发布 / 合并 main

**不建议立即合并 main**。剩余阻塞项：

1. **GPT 轮真实网页发送**：composer 按钮联动限制未解（FAIL）——需要产品决策（半自动模式 / 接受间歇性 / 换写入通道）。
2. **P1/P3/P4/P5 的真实网页验收**：被上一项阻塞，全部 NOT VERIFIED。

可先行合并的部分：P6 互斥、P5 取消语义、P2 长度与一致性、P3/P4 的自动化检测逻辑均有完整自动化证据且无回归——若团队决定「真实网页互答」不作为 MVP 阻塞项，可以 CONDITIONAL 合并；若要求真实链路可用，则保持阻塞。
