# BrewPhase 最新分支审查与整合进入 test — 执行报告

执行日期：2026-12-18
角色：高级工程师 / 代码审查负责人 / Git 集成负责人
约束：只进入 test；不修改 main；不发布正式版本；不创建 Release Tag；不 force push；不覆盖用户未提交内容。

---

## 1. 原始分支审计

执行前重新 `git status`（干净）、`git branch -a`、`git fetch origin --prune`、`git log --graph --all -100`。

**整合前 test 基线 SHA：`53bdc68c30f2a531ff62f73bb9a871b79bc4a31d`**（origin/test HEAD）

当前工作区在 `promo/mcp-directory-submission`（3b46a16c），工作区干净；整合全部在独立 worktree 完成，未触碰该工作区。

| 分支 | 整合前独有 / 落后 test | 独有提交数 | 处理 |
|---|---|---:|---|
| promo/mcp-directory-submission | 4 / 21 | 4 | **第一批已整合** |
| feature/knowledge-network | 3 / 87 | 3 | **第二批已整合**（2 个业务提交 + 1 个 UI 提交跳过） |
| feature/remote-mcp | 5 / 158 | 5 | 审查后不整合（详见 §5） |
| fix/desktop-remote-cloud-origin | 1 / 48 | 1 | 已在 test，不重复合并 |
| feat/brew-guide | 3 / 642 | 3 | 本轮不进入 test，输出保留建议 |

其他远端分支（audit/ops/feature 等）本轮只检查远端变化，未发现需要进入 test 的新增独有提交；按任务要求未重复合并。

---

## 2. 已整合内容

### 2.1 第一批：Promo（PR #2，merge commit `c2ba9999`）

集成分支：`integration/test-promo-20261218`，独立 worktree `/private/tmp/bp-integration-promo`，基于 test 53bdc68c。4 个提交 cherry-pick 全部无冲突。

| 提交 | 内容 |
|---|---|
| `adb86221` | fix(canvas): Journey 事件卡片拖动坐标修复 — `eventLocalToCanvasAbsolute()` + 单测 |
| `309c3760` | docs: 海外推广资产（报告 / 英文素材 / 跟踪表 / 真实 Logo+截图） |
| `46a3661c` | docs: iOS App Store 2.0 产品信息更正（README 中英 / PROJECT_STATUS） |
| `5c6664b1` | docs: Product Hunt 排期状态 |
| `7a9b5e30` | test(canvas): 新增事件拖动真实 Electron E2E（回归验证） |

**Canvas Journey 坐标修复**：`EventNodeShape` 嵌在 JourneyGroup 的 `<Group x={originX}>` 内，`onDragEnd` 的 `e.target.x()` 是相对分组的局部坐标，旧实现直接落库到绝对坐标字段，重渲染 `localOf()` 再减一次 origin → 卡片跳到分组外。修复为落库前用 `eventLocalToCanvasAbsolute`（localOf 的逆运算）加回原点。普通节点（直接挂 Layer）与 Group 拖动（根 Group 坐标为绝对）不受影响。

**README 2.0 核实**：以 App Store 公开商品页为权威来源（2026-12-18 核实），当前为 **Version 2.0 / 2026-11-17 发布**，Coffee + Records + Canvas 三空间已上架；Desktop 正式 Release 为 desktop-v0.2.5；MCP 为桌面端可选本地能力；Remote MCP / OAuth 未作为正式对外能力；Windows 包未签名、macOS arm64 已签名公证。README 中英与 PROJECT_STATUS 据此更正，非整份覆盖。

**推广素材**：16 个文件（含真实 Logo 1、Desktop 截图 4、iPhone 截图 3），图片路径均为仓库内相对路径、文件完整；外部链接（GitHub / App Store / 官网 / DevHunt / PH）已核对。Product Hunt 状态为 **Scheduled（2026-12-22 12:01am PT）**，报告明确区分 Scheduled / Submitted / Blocked，未提前标记为 Published。

### 2.2 第二批：Knowledge Network（PR #3，merge commit `32f8b311`）

集成分支：`integration/test-knowledge-network-20261218`，独立 worktree `/private/tmp/bp-integration-knowledge`，基于第一批合并后的 test c2ba9999。

| 提交 | 内容 |
|---|---|
| `938a2314` | feat(relations): 全局 Record 关系表与仓储（P0） |
| `78783c22` | feat(relations): Relation Service 与审核状态机（P1） |
| `b44becc1` | test(knowledge): v25→v26 迁移测试 + 既有测试版本断言动态化 |

**保留的业务设计**：6 种关系类型（references / supports / produces / validates / contradicts / related_to）、3 种状态（proposed / confirmed / rejected）、禁止自关联、两端 Record 必须存在、对称关系字典序规范化、幂等防重、默认 proposed、Agent 不得伪造 User 身份、状态机流转、FK 级联删除、不写 change_log/sync_meta（不进 iOS/Cloud 同步）、不破坏 Canvas/Journey 关系。可信身份令牌、仓储校验、事务保护、集成测试均保留，未放宽任何安全检查或类型约束。

**跳过的提交**：`ab7e5379`（UI 修复：记录卡标题两行 + 注释清理）cherry-pick 后为空提交——其改动已在 test 中，按"避免重复 cherry-pick"原则 skip。

**整合到 test 的文件（10 个）**：
- `Desktop/src/main/application/record-relations/record-relation-service.ts`（新增）
- `Desktop/src/main/database/repositories/record-relations.ts`（新增）
- `Desktop/src/main/database/migrations.ts`（迁移 26）
- `Desktop/src/main/database/schema.ts`（增量整合，未用旧分支整份覆盖）
- `Desktop/src/shared/contracts/entities/record-relation.ts`（新增）
- `Desktop/src/shared/contracts/index.ts`、`contracts/mcp.ts`（增量）
- `Desktop/src/shared/domain/record-relation.ts`（新增）
- `Desktop/tests/integration/record-relations.test.ts`、`record-relation-service.test.ts`

---

## 3. 数据库迁移

| 项 | 值 |
|---|---|
| 整合前 test 最大迁移版本 | **25**（mcp-ack-outbox） |
| 原 feature/knowledge-network 版本 | 21（record-relations，与 test 的 21 mcp-write-operations 冲突） |
| 整合后版本 | **26 = record-relations** |
| 保留 1–25 顺序 | 是，未改任何已发布迁移内容、未改编号、未重置 user_version |
| 旧库路径 | 全新 0→26；v20→26；v25→26 全部真实 SQLite 测试通过 |

**迁移测试证据**（`record-relations.test.ts`，36/36 通过）：
- MIG-01 v20→最新：user_version 到 26，record_relations 表建成
- MIG-02~05 升级后旧 Records / Canvas / Canvas Edges / Journey 数据不丢
- MIG-06 约束：禁止自关联、非法关系类型、重复关系、对称规范化
- MIG-07 幂等：重复 migrate 版本连续不重复
- **MIG-08（新增）v25→26**：起点断言 v25 有 mcp 表、无 record_relations，升级到 26
- **MIG-09（新增）v25→26 后 Remote Write 数据不丢**：mcp_write_operations 提案的 status / result_kind / params_digest 完整保留

**既有测试版本断言适配**：mcp-write-operations / remote-ack-outbox / remote-write-migration22-recovery 三个文件里把"最新迁移版本"硬编码的 25 改为动态读取 `migrations.at(-1).version`（未删除任何测试）。61/61 通过。

---

## 4. 测试报告

所有结果来自真实执行（仓库 scripts：`pnpm typecheck` / `pnpm test`（= mcp:build + vitest run）/ `pnpm build` / `npx playwright test`）。

| Test | Result | Details |
|---|---|---|
| Desktop Typecheck | PASS | 两批均通过（tsconfig.node + tsconfig.web） |
| Desktop Unit Tests | PASS | 第一批 2713 passed / 7 skipped；第二批 2794 passed / 7 skipped（161 文件，159 passed / 2 skipped/基线） |
| Journey Layout 单测 | PASS | 22/22（含 4 个坐标转换测试） |
| Integration Tests | PASS | Knowledge 79/79（record-relations 36 + service 45）；Remote Write 三文件 61/61 |
| Migration Tests | PASS | 全新 / v20→26 / v25→26 / Remote Write 保真 / 幂等，全部真实 SQLite |
| Canvas E2E | PASS | canvas-edge-drag 7/7（两批均通过） |
| Journey E2E | PASS（部分基线既有失败） | journey-event-drag 1/1（新增，修复前失败/修复后通过）；journey-workspace 1/1；journey-fusion / journey-visual 在**纯 test 基线 53bdc68c 上同样失败**（"添加一条记录"按钮超时 / skip），与本整合无关 |
| Knowledge Network E2E | N/A | 仓库无 dedicated knowledge E2E；已由真实 SQLite 集成测试覆盖 |
| Build | PASS | electron-vite build 通过（两批） |
| iOS Regression | PASS（无改动） | 两批改动 0 文件涉及 BrewPhase/、Android/ |
| Cloud Regression | PASS（无改动） | 两批改动 0 文件涉及 cloud/；且明确不写 sync_meta/change_log |

说明：MCP 协议集成测试需先 `pnpm mcp:build` 生成 `out/mcp/stdio.mjs`（仓库测试前置条件），直接 `npx vitest run` 会误报 Connection closed，按真实 `pnpm test` 脚本执行即通过。

---

## 5. GitHub PR

| PR | 地址 | Source → Target | 状态 | Merge Commit |
|---|---|---|---|---|
| #2 | https://github.com/banmu123/BrewPhase/pull/2 | integration/test-promo-20261218 → test | **Merged** | `c2ba99992930505672e0bd7c217edef5009f3db2` |
| #3 | https://github.com/banmu123/BrewPhase/pull/3 | integration/test-knowledge-network-20261218 → test | **Merged** | `32f8b311d52b66173c8538b36908fddcb95fbcb2` |

两个 PR 均通过 API 正常 Merge（非 squash、非 force）；合并前确认 mergeable=true、base=test、head 未在测试后变化；test 无分支保护、仓库无 PR 必需 CI workflow（仅 Cloud CI 与 Desktop Release，后者为 tag 触发），check-runs 为 0，无未解决 review 讨论。

---

## 6. 最终 test 状态

- **整合前 test SHA**：`53bdc68c30f2a531ff62f73bb9a871b79bc4a31d`
- **整合后 test SHA**：`32f8b311d52b66173c8538b36908fddcb95fbcb2`
- **新增提交（8 个）**：adb86221 / 309c3760 / 46a3661c / 5c6664b1 / 7a9b5e30 / 938a2314 / 78783c22 / b44becc1（另有 2 个 merge commit）
- **新增功能**：Journey 事件拖动坐标修复 + 回归 E2E；iOS 2.0 产品文档更正；海外推广素材；全局 Record 知识关系（表/仓储/Service/状态机）；Migration 26 + 升级测试
- **测试结果**：见 §4，全部通过（基线既有失败单独标注）
- **已知问题**：journey-fusion / journey-visual E2E 在整合前的 test 基线即失败/跳过，属既有问题，本轮未改动相关逻辑
- **尚未整合的分支**：
  - `feature/remote-mcp`：5 个独有提交中，版本单一来源修复已在 test（test 的 version.ts 注释更完整）；其余 4 个为 E2E 稳定性调整（等待拖动稳定、16-scope 默认值、visibility flag 门控、roundtable rects 报告），非本任务功能范围，保留供后续单独移植
  - `feat/brew-guide`：落后 652 提交，纯 iOS 冲煮引导功能（23 文件 / ~2725 行：DrinkCatalog / BrewStepBuilder / BrewGuideView / FlavorLibrary 等 + 双语本地化 + 497 行测试）。本轮不进入 test；建议后续从最新 main/test 重开分支单独移植，先做冲突评估与 Xcode 构建验证
  - `fix/desktop-remote-cloud-origin`：已在 test（index.ts 第 856 行 `cloudOrigin: cloudBaseUrl`），不重复合并

---

## 7. 完成标准核对

- [x] Promo 相关代码整合完成
- [x] Canvas Journey 坐标修复通过（单测 + 真实 E2E，修复前失败/修复后通过）
- [x] README 版本信息更新准确（App Store 公开页核实 2.0）
- [x] 海外推广素材完整（16 文件，图片真实、路径有效）
- [x] Knowledge Network 业务代码整合完成
- [x] Migration 版本冲突解决（21→26，保留 1–25）
- [x] 旧数据库升级测试通过（v20 / v25 / 全新）
- [x] 全量 Desktop 回归通过（2794 tests）
- [x] 两个 PR 均以 test 为目标并已合并
- [x] 远端 test 已确认包含两批改动（32f8b311）
- [x] 最终报告已生成

**未合并 main、未发布正式版本、未创建 Release Tag、未 force push、未删除任何远端分支。**
