# Agent Journey P6：Canvas Journey Inspector 证据整合报告

> 阶段：P6 —— 在 Canvas 的 Journey Inspector 中增加 Workspace Evidence 区域，
> 复用 R6-P5.1（证据时间线）与 P5.2（按需 Diff Viewer）的全部已有能力。
> **不合并 test 分支、不改 Cloud / Remote MCP / Migration、不重复实现既有功能。**
> 本阶段完成开发、验收与提交前复核；提交与推送状态见 §10。

## 1. 实际 main 基线 SHA

| 项 | 值 |
|---|---|
| 仓库 | `/Users/banmu/Brew/BrewPhase`（原工作区 checkout 在 `promo/mcp-directory-submission`，工作区干净，未改动） |
| `git fetch origin` 后 `origin/main` | `3cfc6432c15032a768e5fe11818ce165ff57c007` |
| 基线提交 | `3cfc6432 merge: 合并 test 到 main（品饮记录 / 记录预览 / 注释清理 / 记录卡布局修复）` |
| 基线核对 | 4 个基础文件全部存在：`workspace-evidence-service.ts`(1005 行)、`JourneyDetail.tsx`(1052 行)、`DiffViewer.tsx`(149 行)、`JourneyInspectorBody.tsx`(502 行) |
| 未提交修改 | 无（目标分支与 worktree 创建前均不存在，无覆盖风险） |

## 2. 新分支和 Worktree

| 项 | 值 |
|---|---|
| 分支 | `feature/canvas-journey-evidence-inspector`（从 `origin/main` 创建） |
| Worktree | `/tmp/BrewPhase-canvas-journey-evidence-inspector` |
| Worktree HEAD | 开发期为 `3cfc6432`（= 基线）；提交后见 §10 |
| 环境说明 | 提交前复核已在本 worktree 完成**独立安装**：`pnpm install --frozen-lockfile` → 退出码 0，`pnpm-lock.yaml` SHA256 安装前后逐字相同（`f38d0cf2…c2`，无漂移），`node_modules` 356M 为真实安装而非符号链接。早期借用原仓库 `node_modules` 的做法已不再需要。 |

## 3. 现有功能复用清单

**审计结论：底层证据能力（P5.1/P5.2）完整存在，Canvas 缺的只是渲染接线。**

| 能力 | 位置（main 已存在） | P6 用法 |
|---|---|---|
| 证据读取状态机（loading/loaded/failed + 序号守卫） | `records/journey-evidence-view.ts` `createJourneyEvidenceLoader` | Canvas Inspector 直接复用（`journey.id` 变化即重建 + dispose，切换竞态由既有序号守卫保证） |
| 事件级证据视图（分类/归因/置信度/空态） | 同上 `journeyEvidenceViews` + `@shared/agent-journey/evidence-comparison` | 复用，不写第二套文件匹配算法 |
| 按需 Diff 状态机（点开才取、归属校验、防重复、切换作废） | `records/journey-artifact-view.ts` `createArtifactController` / `artifactFetchTarget` | 复用；`reported_only` / `absent` / 缺快照不提供读取入口的规则原样继承 |
| Diff 渲染（纯文本节点、unified diff 分行、7 类 Artifact 说明） | `records/DiffViewer.tsx` | 直接复用同一组件 |
| 证据时间线渲染（摘要/文件行/无法判定行） | `records/JourneyDetail.tsx` **内联私有组件** | **抽出**为 `records/JourneyEvidenceRows.tsx`，Records 与 Canvas 共用（消除两份实现漂移） |
| 三元归属校验（journey→snapshot→file，跨 Journey/Snapshot 一律 NOT_FOUND） | `main/application/agent-journey/workspace-evidence-service.ts` `readArtifact` | 主进程未改；Canvas 只经 IPC `evidenceArtifact(journeyId, snapshotId, fileId)` 读取 |
| 文案 | `i18n/messages/{zh-CN,en-US}/records.ts` `journey.evidence.*` | 全部复用；Canvas 仅新增 3 个区域级键 |
| 样式 | `styles/app.css` 的 `journey-evidence-*` / `journey-diff-*` | 全部复用（38 个规则块、**0 处硬编码颜色**，全部走 design token → 深浅色自动跟随） |

**未复用/未采用**：`readArtifact` 的 IPC 参数校验、`evidence` 快照服务、Diff 正文生成 —— 均为主进程既有实现，P6 未改一行。

## 4. 实际改动文件

| 文件 | 类型 | 说明 |
|---|---|---|
| `Desktop/src/renderer/src/features/records/JourneyEvidenceRows.tsx` | **新增** | 共享证据渲染组件：`JourneyEvidenceSummary` / `EvidenceFileRow` / `EvidenceUndeterminedRow`（从 JourneyDetail 原样搬移，注释与语义保留） |
| `Desktop/src/renderer/src/features/canvas/journey-evidence-section.ts` | **新增** | 纯函数：`canvasEvidenceSectionView(state, detail, eventId)` → 七态判别联合（loading / failed / no-selection / evidence / no-evidence / event-not-captured / no-detail） |
| `Desktop/src/renderer/src/features/canvas/JourneyInspectorBody.tsx` | 修改 | 新增「工作区证据」section：evidence loader + artifact controller + 共享渲染 + DiffViewer 弹层（+142 行） |
| `Desktop/src/renderer/src/features/records/JourneyDetail.tsx` | 修改 | 删除三个内联证据组件（-232 行）、改为从共享文件导入 `JourneyEvidenceSummary`；**数据接线与渲染行为零变化** |
| `Desktop/src/renderer/src/i18n/messages/zh-CN/canvas.ts` | 修改 | +3 键：`evidenceSection` / `evidenceNone` / `evidenceEventNone` |
| `Desktop/src/renderer/src/i18n/messages/en-US/canvas.ts` | 修改 | 同上英文 |
| `Desktop/tests/unit/journey-evidence-section.test.ts` | **新增** | 14 个用例（纯函数 + 源码级一致性断言） |
| `Desktop/tests/e2e/journey-canvas-evidence.e2e.spec.ts` | **新增** | 1 个真实 Electron E2E（4 步断言） |

`git status --short`：4 modified + 4 untracked；`git diff --check` 干净。**未提交**。

## 5. 新增和修改的测试

### 5.1 纯函数单测（`tests/unit/journey-evidence-section.test.ts`，14 用例）

矩阵（→ 任务第六节场景）：

| 场景 | 断言 |
|---|---|
| ① 有 Workspace Evidence 的 Journey | `evidence` 态；2 行 observed_only；计数 observed=2/reported=0；**start+end 双快照才 confirmed**；emptyKind=none |
| ① 报告与观察命中同一文件 | `reported_and_observed` 1 行（匹配而非重复两行） |
| ① 窗口完整但零变化 | `emptyKind=complete`（才允许说「未发现净变化」） |
| ② 没有 Evidence 的旧 Journey（零快照） | `no-evidence`（明确「未采集」，不冒充「无详情」） |
| ② 有快照但本事件无报告无窗口 | `event-not-captured`（分类纯函数按设计跳过这类事件） |
| ③ 捕获失败 | `capture_status=failed` → 不给 complete 结论 |
| ③ Artifact 被省略（over_budget） | 仍算已确认观察，`artifactStatus=omitted` + 省略原因（正文不可用 ≠ 没有变化） |
| ③ 读取失败 | `failed` 态，可重试；**不与「没有证据」混同** |
| ④ Diff 读取 | 由既有 `journey-artifact-view.test.ts`(14) + E2E 覆盖（未重复） |
| ⑤ 越权三元组 | 主进程 `journey-artifact-persistence.test.ts:350` 已断言跨 Journey snapshotId → NOT_FOUND；本模块断言「选中事件不属于本 Journey → no-detail，不给数据」 |
| ⑥ 快速切换竞态 | 视图函数只吃已收敛状态；竞态由 P5.1 loader 序号守卫承担（既有 21 用例） |
| ⑦ Canvas/Records 一致性 | 源码断言：两处都导入共享 `JourneyEvidenceSummary`、JourneyDetail 不再有内联定义；两处都走 `evidence(`/`evidenceArtifact(` IPC，Inspector 无 `node:fs`/`child_process`/`execSync` |
| ⑧ 深浅色 | 静态断言：证据样式 38 个规则块 0 处硬编码颜色（全部 design token） |
| ⑨ 中英文 | 断言 zh-CN 与 en-US 均含 `evidenceSection`（键集合对齐由 i18n 目录类型约束 + 既有 i18n E2E 覆盖） |

### 5.2 E2E（`tests/e2e/journey-canvas-evidence.e2e.spec.ts`，1 通过 / 39s）

真实 Electron + Konva 画布 + 真实 SQLite fixture：
1. 点画布上的执行事件卡 → Inspector 打开，出现「工作区证据」；
2. 计数行含「工作区观察」，文件行 3 行（viewer/big 观察 + reported.ts 仅报告）；**Diff 正文点击前不在 DOM**；
3. 点「查看证据」→ 弹层出现，含 `+const answer = 42` / `-const old = 1`；关闭后离开 DOM；
4. 零证据 Journey → 「没有采集工作区证据」，且**不出现**「工作区证据查询失败」。

> 过程记录：首轮 E2E 失败两次，均为 **seed 缺陷**（事件卡必须有独立 `canvas_journey_placements` 行才渲染）与**测试操作顺序**（不透明 Inspector 遮住画布右侧，需先关闭面板再点目标分组），非产品缺陷；修正测试后通过。Konva 标题条的像素坐标对布局敏感，故「未选中事件」态不做 E2E 断言（纯函数单测已覆盖 no-selection）。

### 5.3 测试执行结果（全部在本 worktree 实跑）

| 检查 | 命令 | 结果 |
|---|---|---|
| 类型检查（web） | `tsc --noEmit -p tsconfig.web.json` | ✅ 0 error |
| 类型检查（node） | `tsc --noEmit -p tsconfig.node.json` | ✅ 0 error |
| 单元 + 集成 | `vitest run`（135 文件） | ✅ **2233 passed / 6 skipped / 0 failed**（基线 2212 passed；+21 = P6 新增 14 + MCP 构建后修复的 7） |
| 构建 | `npm run build`（electron-vite） | ✅ |
| E2E 新增 | `journey-canvas-evidence.e2e.spec.ts` | ✅ 1 passed (39.0s) |
| E2E 回归 | `canvas-add`(3) / `journey-artifact`(1) / `journey-workspace`(1) | ✅ 5 passed (37.4s) |
| E2E 视觉/主题 | `journey-visual`(1) / `theme`(2) | ✅ 3 passed |
| E2E i18n | `i18n.e2e.spec.ts` | ✅ **2 passed**（提交前复核）。首轮曾 1 passed / 1 failed：失败发生在 `electron.launch` 阶段，原因是该用例**故意用默认 userData（真实用户库）**，而一个 `electron-vite dev` 实例正占用同一目录触发单实例锁（源码注释明写「先停 dev 实例再跑，不是产品 bug」）。停掉该实例后重跑两条全通过，未改任何断言 |

> 说明：首次全量 vitest 的 1 个失败是 `mcp-protocol.integration.test.ts` 缺 `out/mcp/stdio.mjs`（测试注释明写前置 `pnpm mcp:build`）；构建后 7/7 通过，已计入上表。

## 6. 安全边界核验

| 边界 | 核验方式 | 结论 |
|---|---|---|
| Renderer 不直接读文件 / 不调 git | 源码断言 `journey-evidence-section` 与 Inspector 无 `node:fs` / `child_process` / `execSync`；读取只经 `api.agentJourneys.evidence(` 与 `evidenceArtifact(` | ✅ |
| 三元归属校验 | 主进程 `readArtifact` 未改（journey→snapshot→file 逐层 `selectOwned*`，跨归属一律 NOT_FOUND）；既有集成测试 `journey-artifact-persistence.test.ts` 覆盖跨 Journey snapshotId | ✅ |
| 不重复实现 | 未新增文件匹配算法、Diff 解析器、Diff 渲染器；全部 import 既有模块 | ✅ |
| Controller 语义（Agent 自述 vs 实际观察） | 复用 `buildEvidenceComparison` 的三类归因 + 独立 `undetermined` 集合；Agent Reported 与 Workspace Observed 分块带来源标签（共享组件原样搬移） | ✅ |
| 不采集隐藏 Chain-of-Thought | 未新增任何采集/上报；只读既有快照元数据与用户点开的 Artifact | ✅ |
| Cloud / Remote MCP / Migration | 未改任何主进程文件、未改 migration、未动 MCP 工具与 Scope | ✅ |
| 既有安全断言 | 未修改任何既有测试；`journey-detail-quality`(64) / `journey-evidence-view`(21) / `journey-artifact-view`(14) 全绿 | ✅ |
| 数据格式 | 未改 DB 结构、未改 `~/.brewphase` 布局 | ✅ |

## 7. 已知问题和未完成项

1. ~~E2E i18n 第二用例失败~~ → **已闭合**：失败原因确认为 dev 实例占用默认 userData 触发单实例锁；停掉该实例后 `i18n.e2e.spec.ts` 两条全通过（2 passed）。未修改测试、未清理真实用户数据库。
2. **E2E 未覆盖「未选中事件」态**（Konva 标题条坐标脆弱）；该态由纯函数单测 `no-selection` 断言覆盖。
3. **快速连续切换 Journey 的 Canvas E2E** 未单独构造（P5.1 loader 的序号守卫已有 21 个单测；Canvas 侧沿用同一 loader 实例语义），属"未在 E2E 复现"而非"未实现"。
4. ~~依赖安装方式待复核~~ → **已闭合**：`pnpm install --frozen-lockfile` 在本 worktree 独立完成（退出码 0），lockfile SHA256 未变，关键包（vite / vitest / electron / better-sqlite3 / react / typescript）均已就位。
5. 深色主题仅为**静态证据**（0 硬编码颜色 + 复用既有 token 样式）+ `theme.e2e.spec.ts` 全局通过；未对 Inspector 证据区做单独的深色截图基线。

## 8. 提交前复核（P6.1）

在独立安装依赖后重跑，全部为本 worktree 的真实退出码：

| 检查 | 命令 | 退出码 | 结果 |
|---|---|---|---|
| 冻结依赖安装 | `pnpm install --frozen-lockfile` | 0 | lockfile SHA256 未变（`f38d0cf2…c2`）；关键包齐全 |
| Web 类型检查 | `tsc --noEmit -p tsconfig.web.json` | 0 | 0 error |
| Node 类型检查 | `tsc --noEmit -p tsconfig.node.json` | 0 | 0 error |
| 全量单元 + 集成 | `vite build --config vite.mcp.config.ts` + `vitest run`（136 文件） | 0 | **2233 passed / 6 skipped** |
| 证据链定向 | `vitest run`（6 文件） | 0 | **153 passed** |
| P6 新增 E2E | `journey-canvas-evidence.e2e.spec.ts` | 0 | **1 passed** |
| E2E 回归 | `journey-artifact` + `journey-workspace` | 0 | **2 passed** |
| E2E 主题 | `theme.e2e.spec.ts` | 0 | **2 passed** |
| E2E 视觉 | `canvas-visual` + `journey-visual`（`VISUAL_CHECK=1`） | 0 | **2 passed** |
| E2E i18n | `i18n.e2e.spec.ts`（停掉占用默认 userData 的 dev 实例后） | 0 | **2 passed** |

> 全部为**本地执行**，不是 CI 结果。i18n 的首轮失败（1 passed / 1 failed）是环境冲突，已在 §5.3 与 §7 记录其阶段与根因，未计入通过。

## 9. 结论：**PASS**

- 任务要求的四项核心行为全部通过**真实界面 E2E** 验证：证据区渲染、Agent 报告与工作区观察分块、按需 Diff、零证据明确表达。
- 九类场景中 8 类有直接断言（单测或 E2E）；第 ⑥ 类（快速切换）由既有 loader 的 21 个单测覆盖、未在 E2E 复现（见 §7 第 3 条）。
- 全量回归 2233 passed / 0 failed，类型检查双配置 0 error，冻结安装无漂移，产品主进程零改动，未改任何既有测试断言。
- 提交范围为 P6 的 4 个修改文件 + 4 个新增文件 + 本报告，不含其他分支提交。

## 10. 提交状态

| 项 | 值 |
|---|---|
| 分支 | `feature/canvas-journey-evidence-inspector` |
| 基线 | `3cfc6432`（= `origin/main`） |
| 本地 HEAD | 见提交后的 `git log` |
| 推送 | 见 `git status -sb` |

未修改 `main`，未触碰原始 checkout，未包含 Cloud / Migration / Remote MCP 变更。
