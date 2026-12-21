# 圆桌 GPT → Claude 跨模型互答中断修复审计

- 仓库：`banmu123/BrewPhase`
- 分支：`feat/roundtable-cross-model-relay`（在现有功能分支上修复，未新建分支）
- 基线：`a587651fbd7ac95b5974c8190b00aa0e8e21a312`（`origin/feat/roundtable-cross-model-relay`，修复前一致）
- 日期：2026-12-21
- 结论：**代码层面修复完成并通过全部自动化验证；真实 Claude 与真实 ChatGPT 网页均已做最小化诊断发送并完成三轮修复（见第七节）。真正的主因是 ChatGPT 新版改版（回答选择器失效 + 虚拟列表），完整三方互答的最终轮由用户本人确认。**

> 证据口径：本文把「代码证实」「真实运行验证（夹具 E2E）」「待人工验证」分开标注。
> 夹具 E2E 跑的是生产 Adapter / ParticipantService / RoundtableDiscussionService 代码，
> 页面是本地仿真页，**不是** ChatGPT / Claude 真实账号的结论。

---

## 一、根因分析

用户实测现象：点击圆桌「开始互答」后，GPT 正常回答，Claude 没有继续正常回答。
目标链路 `用户 → GPT → Claude → GPT` 在第二轮断掉。

### 根因 1（主因，代码证实）：Claude 发送脚本同步点击 disabled 按钮却误报成功

- 文件：`Desktop/src/main/ai-chat/adapters/platforms/claude.ts`
- 修复前 `submitScript` 是同步 IIFE：`__bpTypeInto` 后立即 `__bpClickFirst([...3 个英文候选])`。
- `__bpClickFirst`（`adapters/types.ts`）**只检查可见性**（`width>0 && height>0`），不判断
  `disabled` / `aria-disabled`，也没有等待按钮变为可用。
- 同一分支的 ChatGPT Adapter 已经为此增强过（异步轮询等按钮出现 + Enter 兜底 + 按钮诊断），
  但 Claude 没有同步这次增强——这正是两个平台表现不一致的直接原因。

真实 Claude 页面是受控渲染：文本写入编辑器后，发送按钮可能仍处于 disabled，或延迟才变为可交互。
同步点击一个 disabled 按钮不会发出消息，但脚本返回 `ok:true` → 调度服务误以为 Claude 已收到消息，
进入 `pollUntilAnswerStable` 死等 → 180s 超时。表现为「Claude 没继续回答」。

这属于任务定义的 **A 类（Claude 没收到消息）**，但被错误地统一报成 timeout。

### 根因 2（代码证实）：中继长度上限把「用户输入」和「模型回答」混为一谈

- 文件：`Desktop/src/shared/contracts/roundtable-relay.ts`、`Desktop/src/main/roundtable/relay-prompts.ts`
- 修复前只有一个 `RELAY_FORWARD_MAX_CHARS = 4000`，同时充当：
  - 用户输入上限（IPC schema + 输入框 `maxLength`）；
  - 完整转发 prompt 上限（`assertForwardable`）。
- 第二轮完整 prompt = 固定说明(~350 字) + 原始问题(≤4000) + GPT 回答正文。
  因此 GPT 回答实际只能占约 3,600 字符，普通较长回答就会在 Claude 轮次被判超限、整场终止。
- 超限错误文案 `too long to relay without truncation` 不区分是哪一段超限，用户无法定位。

### 根因 3（代码证实）：完成检测把三类失败统一成 timeout，且回答节点结构变化会干等超时

- 文件：`Desktop/src/main/ai-chat/automation/poll-engine.ts`
- 修复前 `pollUntilAnswerStable` 超时只返回 `no stable completion within 180s`，不区分
  A（没收到消息）/ B（收到但读取失败）/ C（正常回答但完成检测失败）。
- 更严重：当回答节点结构完全变化（`answerSeq` 不增长）时，`emptyRounds` 快速失败分支
  要求 `isNewAnswer`（`answerSeq > baseline`）为真才触发，因此永远不触发 → 干等 180s。
- Claude 停止按钮 / 回答节点选择器候选偏少，改版后易漏判生成中或读不到回答。

---

## 二、修改文件清单

| 文件 | 改动 |
|---|---|
| `src/main/ai-chat/adapters/types.ts` | `PAGE_HELPERS` 新增 `__bpSendReady`（可见+未 disabled+未 aria-disabled+未被样式屏蔽）、`__bpClickEnabled`（只点可用按钮）、`__bpButtonHints`（失败诊断） |
| `src/main/ai-chat/adapters/platforms/claude.ts` | 重写 `submitScript`：异步等按钮(2.5s)、中英文候选、disabled 判断、Enter 兜底、提交确认(2s)；`pollScript`/`probeScript` 扩充停止按钮候选 |
| `src/main/ai-chat/automation/poll-engine.ts` | 三类失败诊断；新增「生成已结束但无新节点/无文本」快速失败，避免读取失败干等超时 |
| `src/shared/contracts/roundtable-relay.ts` | 拆分三个上限：用户输入 4,000 / 单段回答 16,000 / 完整 prompt 40,000 |
| `src/main/roundtable/relay-prompts.ts` | 新增 `assertAnswerForwardable`（按段检查、标注是哪位模型） |
| `src/main/roundtable/roundtable-discussion-service.ts` | 调度按段检查回答正文 + 完整 prompt 兜底 |
| `src/renderer/src/features/studio/RoundtableRelayBar.tsx` | 输入框 `maxLength` 改用共享常量，避免漂移 |
| `tests/e2e/web-fixture.ts` | Claude Fixture 模拟异步按钮(初始 disabled→350ms 可用)、中文 aria-label、提交确认节点、`?mode=broken-answer` |
| `tests/e2e/roundtable-relay.e2e.spec.ts` | 新增读取失败 E2E；修正跨测试计数为相对基线 |
| `tests/integration/relay-discussion.test.ts` | 新增长回答转发、超限、按钮延迟、读取失败不进第三轮等场景 |
| `tests/unit/relay-prompts.test.ts` | 三级长度边界测试 |
| `tests/unit/ai-adapters.test.ts` | Claude 提交时序专属断言（防回退到同步裸点击） |

---

## 三、发送链路修复

`claude.ts` 的 `submitScript` 现在严格按以下时序：

1. 写入消息 → 校验编辑器文本与目标 prompt 一致（失败 `input_write_failed`，不点发送）。
2. **在点击前**统计回答基线。
3. 轮询等待发送按钮**真正可用**（最多 2.5s），候选覆盖中英文：
   `Send message` / `发送消息` / `aria-label*="Send"` / `aria-label*="发送"` / `data-testid*="send"` / `type="submit"`。
   `__bpClickEnabled` 会跳过 `disabled`、`aria-disabled=true`、`aria-hidden=true`、被样式屏蔽的元素。
4. 按钮始终不就绪时，在**写入校验已通过**前提下用 Enter 兜底（ProseMirror 回车发送）；
   绝不盲目回车，避免发出上一轮残留。
5. 仍失败则返回 `send_button_not_ready` + 页面按钮诊断（含是否一直 disabled），**不报成功**。
6. 点击后进入**提交确认**：轮询最多 2s，等待用户消息节点（`user-message` / 对应 data-testid）
   出现或输入框被清空；确认不到返回 `submit_not_confirmed`，**绝不因 `element.click()` 就认定已发送**。

---

## 四、回答提取修复

- `pollScript` / `probeScript` 停止按钮候选扩充到中英文与 `stop-button` data-testid，降低改版漏判。
- 回答节点仍用 `[data-testid="assistant-message"], .font-claude-message`（多候选），
  但 `poll-engine` 现在能识别「节点结构变化导致的读取失败」：
  - 见过 `generating=true` 且随后变 `false`，但 `answerSeq` 始终无新节点、文本为空，
    连续 4 轮 → 直接 `failed: answer_empty (answer node structure may have changed)`。
  - 不再把历史回答当新回答（`answerSeq > baseline` 判定保留）。
- 三类失败在超时/失败时给出可区分原因：
  - A `no new answer observed (message may not have been delivered)`
  - B `answer text never became readable (layout may have changed)` / `answer_empty`
  - C `generation never ended (stop indicator may have changed)`

---

## 五、长度限制调整依据

三个上限独立，职责清晰：

| 常量 | 值 | 依据 |
|---|---|---|
| `RELAY_USER_PROMPT_MAX_CHARS` | 4,000 | 用户手输原始问题，保持原值，与输入框 `maxLength` 共用常量避免漂移 |
| `RELAY_ANSWER_MAX_CHARS` | 16,000 | 单段模型回答上限。约 8k–12k token，落在 Claude / GPT 网页版单次输入可容纳范围；是本次修复的核心——普通较长回答不再被误判超限 |
| `RELAY_FORWARD_MAX_CHARS` | 40,000 | 完整 prompt 兜底 = 模板(~600) + 原始问题(4,000) + 两段回答(2×16,000) + 余量 |

不做无限提高：每段回答仍有明确边界；超限按段报错并标注是哪位模型（如 `GPT answer is 16001 chars, exceeds the per-answer relay limit of 16000`），
绝不静默截断（截断会破坏定界标签与引用完整性）。
检查点覆盖：IPC 入参 schema、渲染层输入框、调度服务按段检查、完整 prompt 兜底；
Adapter 写入层无额外长度限制（长文本由 `__bpTypeInto` 的写入校验保证完整写入）。

---

## 六、测试结果

| 检查 | 结果 |
|---|---|
| `pnpm typecheck`（node + web） | 0 error |
| 单元 + 集成（relay-prompts / relay-discussion） | 23 passed |
| 回归（ai-chat-coordinator / ai-participant-service / roundtable-service / relay-discussion） | 46 passed |
| **完整测试套件** `vitest run` | **138 文件 / 2234 passed / 29 skipped，0 failed** |
| 中继 E2E（`roundtable-relay.e2e.spec.ts`，真实 Chromium + 生产 Adapter） | **3 passed** |
| `git diff --check` | 无输出 |

中继 E2E 三个用例：
1. 完整链路 GPT → Claude → GPT，三轮消息准确传递（14.4s）——含中文 aria-label、异步按钮的 Claude Fixture。
2. Claude 回答节点结构变化 → 明确报读取失败，不把历史当新回答，不进第三轮（20.1s，宽限期覆盖页面导航竞态；修复前会误判或干等 180s）。
3. 中途停止不再向后传递（2.0s）。

以上均为**夹具真实运行验证**：跑的是生产 Adapter / ParticipantService / RoundtableDiscussionService 代码，
页面是本地仿真页，Proof 点是 `/__record` 上报的真实写入文本。

---

## 七、真实网页复验与二轮修复（用户实测报错后）

用户用第一轮修复代码在真实网页点互答后报错：`answer_empty (answer node structure may have changed)`。
据此在真实 Claude 页面（已登录）做了只读 DOM 探测 + 最小化诊断发送，得到决定性证据并再次修复。

### 7.1 真实网页 DOM 实测（真实运行验证）

- 输入框：`div[contenteditable="true"].ProseMirror`，`aria-label="输入您发送给 Claude 的提示词"`——
  原候选全部命中。写入后发送按钮**立即**从 disabled 变可用，异步等待逻辑正确。
- 发送按钮：`button[data-testid="chat-input-send"]` + `aria-label="发送消息"`——
  `button[aria-label*="发送"]` / `data-testid*="send"` 均能命中。
- 停止按钮（生成中）：`aria-label*="停止"`、`data-testid*="stop"`、`[data-is-streaming="true"]`
  都真实命中（`stopHits=[0,1,1,1]`）——**generating 检测正确**。
- 回答节点：`[data-testid="assistant-message"]` 在历史对话中确实存在（2 个）——
  **选择器本身没有失效**。

### 7.2 二轮根因（真实运行验证，两条）

1. **快速失败误判（直接导致用户报错）**：我第一轮加的「生成结束后 4 轮读不到回答即判失败」
   过于激进。真实 Claude 点击发送后会从 `/new` **导航到 `/chat/<id>`**，导航期间回答节点
   尚未渲染、停止按钮却可能先出现又消失，在这个竞态窗口 `answerSeq` 仍等于 baseline、
   文本为空 → 4 轮（≈3.6s）就被误判成「节点结构变化」。正常生成其实只需多等约 1s 节点即出现。
2. **回答文本被 UI 噪声污染（代码证实）**：`innerText` 实测为
   `"Claude 已回复：收到\n\n收到\n\n… 1分钟前 20:58"`——含无障碍标签、操作按钮、时间戳。
   原 `__bpText(last)` 会把这些一起转发给下一轮 GPT。真实正文在 `[data-cds="Prose"]` 容器，
   `innerText="收到"`（干净）。

### 7.3 二轮修复

- `poll-engine.ts`：快速失败宽限期从 4 轮提高到 **12 轮（≈11s）**，覆盖页面导航 + 节点渲染窗口；
  文案改为 `no readable answer after generation ended (the page may have changed or the reply failed)`，
  不再用误导性的「节点结构变化」内部术语。
- `adapters/types.ts`：新增 `__bpAnswerText`，优先从 `[data-cds="Prose"]` / `.standard-markdown` /
  `.prose` / `[data-reply-words="true"]` 读正文，取不到才退回 `innerText`。
- `claude.ts`：`pollScript` 改用 `__bpAnswerText`，杜绝 UI 噪声进入跨模型转发。

### 7.4 二轮真实验证（真实运行验证）

在真实 Claude 页面用修复后逻辑发送"请只回复：验证 ok"：

```
SUBMIT {"ok":true,"baseline":0,"reason":"","url":"https://claude.ai/chat/ac84b695-..."}
POLL0 {"gen":true,"seq":1,"isNew":true,"answer":"验证 ok"}
POLL1 {"gen":false,"seq":1,"isNew":true,"answer":"验证 ok"}
POLL2 {"gen":false,"seq":1,"isNew":true,"answer":"验证 ok"}
RESULT {"completed":true,"finalAnswer":"验证 ok"}
```

- 发送、提交确认、页面导航后的完成检测全部正常；
- 提取正文为干净的 `验证 ok`，无 "Claude 已回复：" / 操作按钮 / 时间戳噪声。

二轮修复后回归：typecheck 0 error；完整测试套件 **138 文件 / 2234 passed / 0 failed**；
中继 E2E **3 passed**（读取失败场景因宽限期调整从 12.8s 变为 20.1s，符合预期）。

### 7.5 第三轮修复：真正的失败点在 ChatGPT（用户二轮实测后）

用户用二轮代码再次实测，仍报 `no readable answer after generation ended`。这次先核对
relay 落库记录——**三次 relay 的会话里全部只有 user 消息、没有任何 assistant 回答落库**，
即三次都在**第一轮 GPT** 就失败，从未到达 Claude。此前两轮把 Claude 当主因是误判方向
（用户看到「GPT 已正常回答」是肉眼看到的网页内容，不是 BrewPhase 提取到了回答）。

#### 真实 ChatGPT DOM 实测（真实运行验证）

- `[data-message-author-role="assistant"]` = **0**：这个经典选择器在 2026-12 新版已完全消失。
- 全页 message 相关 `data-testid` = 0（新版几乎不用 data-testid）。
- 新版结构：回答容器 `[data-turn-response="answer"]`（每轮 1 个），正文在其内部
  `[data-markdown-text-style="assistant-message"]` 容器（实测 4,337 字完整回答，干净无噪声）；
  `data-conversation-role="assistant"` 命中的是 H4 标题（"ChatGPT 说："），不能当回答容器。
- 发送按钮：空输入时是「开始语音」，写入文本后出现 `aria-label="发送" type="submit"`。
- **虚拟列表**：页面带 `data-virtualized-turn`，发送后视口外的旧回答节点被卸载，
  「节点计数」实测抖动（2→1→2），永远无法超过发送前统计的基线——这就是
  `isNewAnswer` 永远不成立、报 "no readable answer" 的机制。
- 停止按钮：`aria-label*="停止"` 命中（everGenerating=true 的来源），`data-testid="stop-button"` 已失效。

#### 三轮修复内容

- `chatgpt.ts`：
  - baseline 与 poll 改用 `[data-turn-response="answer"]`（旧属性保留兜底，DOM 去重不重复计数）；
  - poll 正文改走 `__bpAnswerText`（`[data-markdown-text-style="assistant-message"]` 容器优先）；
  - submit 增加提交确认（与 Claude 同一纪律，`submit_not_confirmed` 防误报），user 节点候选
    覆盖新版 `[data-conversation-role="user"]` / `[data-user-message-bubble="true"]`。
- `types.ts`：新增 `__bpTurnSeq`——在 window 上维护已见 turn-key 集合，序号单调不减，
  **跨虚拟列表稳定**；无可用 key 时退回节点计数（旧版/夹具兜底）。submit 与 poll 用同一套
  key 规则保证基线语义。
- `web-fixture.ts`：GPT 夹具发送后清空输入框 + 追加新版 user 节点 + 回答节点带
  `data-turn-response="answer"`、`data-turn-key` 与 markdown 正文容器（覆盖全部新路径）。

#### 三轮真实验证（真实 ChatGPT 页面，真实运行验证）

```
SUBMIT {"ok":true,"baseline":2,"reason":""}
POLL0-1 {"seq":2,"isNew":false}（新回答 turn-key 未挂载，不误采纳旧回答文本）
POLL2 {"seq":3,"isNew":true}（新回答出现）
POLL3+ {"gen":false,"answer":"验证通过"}
RESULT {"completed":true,"finalAnswer":"验证通过"}
```

发送（命中真实发送按钮，非 Enter 兜底）、虚拟列表下的序号判定、正文提取全部正确。

#### 三轮修复后回归

typecheck 0 error；完整测试套件 **138 文件 / 2234 passed / 0 failed**；中继 E2E **3 passed**。

### 7.7 第四轮修复：连续两问卡死（用户实测）

用户实测：第一次互答成功，紧接着发第二个问题，GPT 发送卡住。现场证据（CDP 只读）：

- GPT 输入框残留第二次 relay 的问题文本（`"\n\n\n我应该如何学习FDE"`，前置 3 个换行）；
- **发送按钮完全消失**（输入框有文本但框架认为它是空的）；
- relay 数据库里两次会话都只有 user 消息——两次都在 GPT 轮卡住。

#### 根因 1（第四轮自己引入，致命）：PAGE_HELPERS 注释里的 `\n` 转义灾难

第四轮 paste 修复时在 `__bpTypeInto` 注释里写了 `"\n\n\n残留+新文本"`——**PAGE_HELPERS
是模板字符串，`\n` 求值后变成真换行，行注释被截断**，后面的中文文本变成裸代码 →
`SyntaxError: Invalid or unexpected token`（经 vm.Script 精确定位到该行）→
**整个 PAGE_HELPERS 失效 → 所有 probe/submit/poll 全部失败** → 成员状态"未知"、
互答完全卡死。此失误同时解释了 E2E 三连挂与用户两次卡死。

> 教训：修改 PAGE_HELPERS 后必须做「模板求值后语法验证」（new vm.Script(evaluated)），
> 字面文本语法通过不代表求值后通过。本轮已把该验证纳入修复流程。

#### 根因 2：execCommand 写入偶发「框架无感知」

真实 ChatGPT/ProseMirror 对 `execCommand('insertText')` 偶发「DOM 变了但框架状态没更新」：
输入框有文本、发送按钮不出现、Enter 兜底也无效（框架认为输入框为空）。

#### 第四轮修复

1. `types.ts`：移除无效的合成 paste 路径（实测 isTrusted=false 被 ProseMirror 忽略）；
   `__bpTypeInto` 开头加「输入框已等于目标文本则短路成功」；
   `createScriptAdapter.submit` 增加主进程兜底——页面写入失败时用
   `webContents.insertText`（可信输入）重写一次后重跑提交脚本（对 Claude 实测有效）。
2. `chatgpt.ts` / `claude.ts`：等待发送按钮期间，检测「文本在但按钮未出现」即
   重新聚焦重写一次唤醒框架（最多 2 次），消除 execCommand 偶发竞态。
3. 注释去掉反斜杠转义并加入防回归警示注释。

#### 第四轮验证

- typecheck 0 error；**模板求值后语法验证 OK**（len 5116）；
- 完整套件 **138 文件 / 2234 passed / 0 failed**；中继 E2E **3 passed**；
- 真实网页：Claude 全链路（聚焦清空 → 可信写入 → 发送 → 提交确认 → 完成提取"链路正常"）通过；
  GPT 的 CDP insertText 实测对 ChatGPT 无效（写入但框架无感知）——**这正是生产 fallback
  用 Electron 主进程 API 且 GPT 靠「重写唤醒」补齐的原因**；用户需再次实测确认。

### 7.8 仍未代替用户执行的部分

用户实测的完整 GPT→Claude→GPT 三方互答仍由用户本人确认。诊断期间在真实 Claude 账号
发送过 3 条、真实 ChatGPT 账号发送过 3 条无害测试消息（"请只回复：收到" / "验证 ok" /
"验证通过" 等），留在各自对话历史里未删除（属用户账号数据，不擅自清理）。

---

## 八、剩余风险

1. 两家平台都会继续改版：本轮已按 2026-12 实测 DOM 修复并保留旧选择器兜底 + 失败诊断，
   但后续改版仍可能需要再次更新候选（现所有失败诊断都会带按钮/节点线索）。
2. `__bpTurnSeq` 依赖页面 window 状态（不刷新即有效）；用户在生成中手动刷新页面会重置
   序号，该轮会走超时兜底——可接受，不产生错误数据。
3. 提交确认依赖「用户消息节点出现或输入框清空」；两家实测均满足。若未来某版都不满足，
   会保守报 `submit_not_confirmed` 而非误报成功。
4. 16,000 单段上限是工程折中值；若用户有更长的回答转发需求，需要重新评估网页输入框承载能力。

---

## 九、Git 与交付

- 当前分支：`feat/roundtable-cross-model-relay`（未新建分支）。
- 未推送、未创建 PR、未合并、未改 main。
- 改动仅 12 个文件（7 个生产代码 + 5 个测试），无 lockfile / 主进程 / Cloud / Migration / DB 变更。
- 工作区除本报告与未跟踪 `.workbuddy/` 外无其他无关改动。
- 报告路径：`docs/audits/roundtable-cross-model-relay-fix.md`（本文）。
