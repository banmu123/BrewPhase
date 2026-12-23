# BrewPhase 全画布升级 — Phase 2–5 开发前最终技术审查（Final Gate Review）

> 审查日期：2026-12-23 · 审查对象：`feat/unified-infinite-canvas` @ `d3c478b5`
> 审查性质：**只读技术审查，不是开发任务**。所有结论基于仓库真实代码、迁移、测试与只读检查（`pnpm typecheck` 通过）；本轮未修改业务代码、未修改 Schema、未执行 Migration、未运行会写本地状态的测试、未提交或推送。
>
> **历史状态说明（2026-12-23 后续更新）**：本报告是基于旧基线 `d3c478b5` 的历史审查记录；文中 **CONDITIONAL PASS** 是当时结论，不代表当前状态。其 C1/C2 前置条件已在 `PHASE_2_C1_C2_ARCHITECTURE_CLOSURE.md` 关闭并判定 PASS，Phase 2 已完成实现与验收（见 `PHASE_2_IMPLEMENTATION_CLOSEOUT.md`）；C3/C4 仍为 Phase 3 前置条件。以下历史原文保持不变。

---

## 1. Executive Summary

**Gate Decision：CONDITIONAL PASS（满足 4 项前置条件后可进入 Phase 2；其中 2 项必须在 Phase 2 开发前解决，2 项必须在 Phase 3 开发前解决）。**

整体架构方向成立：BrewPhase 的画布能力集中在 Desktop 的单 Konva Stage（`CanvasPage.tsx` 3811 行 + `JourneyGroupShape.tsx` 1259 行），世界坐标、视口换算、主题令牌、实时拖拽外部 store、SQLite 事务与 MCP 权限/幂等/审计体系已具备扎实底座；「一个共享几何内核 + 独立业务渲染入口 + 独立布局策略」的分层与 Local-first 原则一致，不破坏 Records、Knowledge Network 与 MCP 现有能力。

但原 Phase 2–5 实施计划存在 **4 项经真实代码验证的技术缺口**，不允许带病开工：

| 前置条件 | 对应真实代码证据 | 必须解决时机 |
|---|---|---|
| **C1：Phase 2 几何内核替换必须保留兼容适配层，并把「边层订阅模型」一并定案** | `CanvasPage.tsx:3468,3476` 当前 `CanvasEdgesLayer` 每帧对所有 `nodes` 建 Map、对所有 `edges` 全量生成 JSX；`canvas-edge-geometry.ts` 是被 4 个单测 + 2 个 E2E 共用的唯一公式来源 | Phase 2 开发前 |
| **C2：「拖拽只重算受影响边」不能只靠几何缓存，必须升级为分层订阅 + 单边 memo + 视口裁剪** | `canvas-live-drag.ts:76-83` 全局快照通知会让 `CanvasEdgesLayer` 每帧重渲染全部 1300 条边的 React/Konva 节点 | Phase 2 开发前 |
| **C3：Migration 21 的 `is_position_manual` 与同步 `applyUpsert` 未打通** | `snapshot-importer.ts:484-545` 远端位置更新只写 payload 列；`localFingerprint('canvasNode')`（:211-217）不含该列；iOS 同步来的手动拖拽不会被标记为 manual | Phase 3 开发前 |
| **C4：必须确定 MCP `arrange_canvas_nodes` 与 pinned 的关系** | `tool-schemas.ts:350-370`、`canvas-service.ts:348-403` 的 MCP 分组重排直接调用 `moveNodes`，若不加区分会覆盖用户手动位置 | Phase 3 开发前 |

**未实测声明**：性能规模评估（50/100、200/500、500/1500、1000/3000）均为**理论评估**，仓库中不存在 150 节点 / 1300 连线或更大规模的压测夹具与实测报告；不将设计目标表述为已达标结果。

---

## 2. Current Architecture Assessment

### 2.1 Git 与审查基线

| 项 | 事实 |
|---|---|
| 当前分支 | `feat/unified-infinite-canvas` |
| HEAD | `d3c478b50092247166411dda499d80a03b710297`（`merge: 合并 P6 Canvas 证据整合到 main (#1)`） |
| 与 `origin/main` 差异 | 本地 `origin/main` 同为 `d3c478b5`，0/0；本轮 `git fetch --no-tags origin main` 遇到网络 `Empty reply from server`，故远程差异以已缓存引用为准，未确认远端是否有新提交 |
| 工作区 | 3 个未跟踪文件：`BrewPhase_TEST_INTEGRATION_REPORT_20261218.md`（用户原有）、`Desktop/docs/UNIFIED_INFINITE_CANVAS_PHASE0_1.md`、`Desktop/docs/UNIFIED_INFINITE_CANVAS_IMPLEMENTATION_PLAN.md`；无已跟踪文件修改 |
| 只读验证 | `pnpm typecheck`（`tsc --noEmit` × 2）通过，退出码 0；执行后工作区状态未变 |
| Phase 1 交付 | 两份方案文档已落盘，无代码改动，符合「第一轮只做 Phase 0/1」约束 |

### 2.2 真实画布与渲染架构

- **唯一节点+连线交互画布**：Desktop `CanvasPage.tsx`（3811 行），`react-konva` 10.9 / `konva` 10.9，单 `<Stage>` 多 `<Layer>`（:1237-1663）；Layer 顺序为 `DotGrid`（`listening={false}`）→ 笔迹 → `CanvasEdgesLayer` → Record 节点 / 便签 / `JourneyGroupShape` → `CanvasLinkLayer`。
- **坐标系统**：`contracts/entities/canvas.ts:4-5,124-161` 定义世界坐标与 `worldToScreen / screenToWorld / zoomAt / CANVAS_LIMITS = { minScale: 0.2, maxScale: 3, defaultNodeWidth: 240, defaultNodeHeight: 180 }`；缩放只作用于 Stage 变换层，几何函数输入均为世界坐标，与缩放无关。
- **交互事件**：Stage 使用 `onWheel / onMouseDown / onMouseMove / onMouseUp / onMouseLeave`（:1244-1339）；Konva 节点使用 `onClick / onTap / onDblClick / onDblTap / onDragStart / onDragMove / onDragEnd`。**无 Pointer Events 统一处理、无触控手势专门处理、无框选、无多选、无 Undo/Redo 历史栈**（Grep 核验为空）。
- **实时交互状态**：`canvas-live-drag.ts` 的 `LiveDragStore` 用 rAF 合并高频拖拽写入，`useSyncExternalStore` 提供全局快照与按节点订阅；`CanvasEdgesLayer` 订阅全局快照，`CanvasNodeShape` 按节点订阅（供 `nodes_arranged` 过渡）；`canvas-edge-pulse.ts` 使用页面级/帧级双通道；卸载时 `liveDrag.clearAll()`、`edgePulses.clearAll()`、取消 `arrangeTween` rAF（:340-348），无 store 泄漏。
- **iOS / Android**：`CanvasWorkspaceView.swift` 与 `CanvasScreens.kt` 为节点-only 自由画布（点阵、拖拽、缩放/适配），消费 `canvas_nodes` / `canvas_notes` 同步数据，不消费 `canvas_edges`；`BrewPhase/RAG/Linking/EntityGraph.swift` 的知识图谱来自 `knowledge/*.json` 静态知识库，与 Canvas 边是两套独立体系。

### 2.3 现有测试基线（只读统计）

| 类型 | 数量 | 画布相关代表 |
|---|---:|---|
| Unit | 97 | `canvas-edge-geometry.test.ts`、`canvas-edge-pulse.test.ts`、`canvas-edges.test.ts`、`canvas-activity.test.ts`、`journey-layout.test.ts`、`sync.test.ts`、`sync-wipe.test.ts` |
| Integration | 39 | `canvas-sync-isolation.test.ts`、`canvas-service-activity.test.ts`、`agent-journey-fusion.test.ts`、`journey-workspace-evidence.test.ts`、`mcp-tool-executor.test.ts`、`sync-special.test.ts` |
| E2E | 48 | `canvas-edge-drag.e2e.spec.ts`（含 IPC 计数与截图）、`canvas-visual.e2e.spec.ts`、`canvas-activity.e2e.spec.ts`、`journey-visual.e2e.spec.ts`、`sync-unpair-wipe.e2e.spec.ts`、`mcp.e2e.spec.ts` |

### 2.4 Phase 1 基线缺陷分级（不得为适应新方案而推翻 Phase 1）

| 分类 | 问题 | 证据 |
|---|---|---|
| **必须在 Phase 2 开发前修复** | 计划中 Phase 2 重写 `canvas-edge-geometry.ts` 却未定义兼容边界，会造成 `CanvasEdgesLayer` 与 6 个测试文件同时断裂；且边层全量订阅模型未改，无法满足「只重算受影响边」 | `canvas-edge-geometry.ts:1-83`、`CanvasPage.tsx:3468,3476` |
| **可在后续阶段解决** | ① `main` 上 `JourneyGroupShape.tsx:523` 事件拖拽局部坐标直接传绝对坐标接口（promo 分支已有 `eventLocalToCanvasAbsolute` 修复）；② Journey 事件/分组拖拽无 `onDragMove`；③ `window.open` 缺 `noopener,noreferrer` | `JourneyGroupShape.tsx:464,523,806`、`CanvasPage.tsx:2116,2282,2303,2815` |
| **暂时不影响实施** | 无多选/框选、无全局 Undo/Redo、无触控手势、滚轮缩放固定因子 0.94/1.06（未做 delta 归一化） | `CanvasPage.tsx:1244-1260`、Grep 核验 |

---

## 3. Phase 2–5 Architecture Review

### Gate 1：整体架构

**成立的部分**：纯函数几何与布局放在 `Desktop/src/shared/domain/`，渲染在 `renderer/src/features/canvas/`，持久化与事务在 `main/database/repositories/`，MCP 权限与审计在 `main/mcp-bridge/`；职责边界清晰，符合 Local-first（本地 SQLite 为权威、同步为增量复制）。

**当前架构问题**：
1. `CanvasPage.tsx` 3811 行承担视图、交互、状态、IPC、弹层、工具栏，Phase 3–4 继续堆叠 HUD 确认弹层与自动布局入口会进一步膨胀（P2，建议拆出 `CanvasHud.tsx` / `CanvasLayoutDialog.tsx`，但非 Phase 2 阻塞）。
2. `CanvasEdgesLayer` 与 `CanvasLinkLayer` 与 `JourneyGroupShape` 三层绘制入口共用几何内核但各自维护命中/标签逻辑，重复建设风险在于「标签宽度估算」已有两份：`CanvasPage.tsx:3499` 的 `label.length * 9 + 16` 与 `JourneyGroupShape.tsx:285` 的 `estimateWidth`；Phase 2 应统一为后者（P2）。
3. `canvas-arrange.ts`（MCP 分组重排）与新 `canvas-graph-layout.ts`（关系图布局）并存，若两者都写 `canvas_nodes.position_x/y` 且都发 `nodes_arranged`，可能产生两套布局策略互相覆盖（P1，见 C4）。

**潜在架构问题**：AI Agent 操作当前只支持「语义分组重排」，新增 pinned 后若不定义 MCP 与 HUD 的权限边界，会出现「AI 整理覆盖用户固定位置」的产品语义冲突（Gate 5）。

**必须提前确定的技术决策**：C1（兼容适配层）、C2（边层订阅模型）、C3（同步 manual 标记）、C4（MCP 与 pinned 关系），见 §10。

### Gate 2：数据模型与数据库（详见 §4）

按 12 项逐一核验：节点与 Record 关联正确（`canvas_nodes.record_id → records.id`）；一个 Record 可被多个 Canvas 引用（`uniqueIndex('nodes_canvas_record_idx')` 限定同画布同记录唯一）；删除 Record 级联删除 `canvas_nodes`，再级联删除 `canvas_edges`；`foreign_keys = ON`（`client.ts:29`）；`canvas_edges` 无向且由 `canonicalPair` + 唯一索引兜底；无孤儿边；事务由 better-sqlite3 `db.transaction` 保障；Migration 21 可行但需打通同步写入。

### Gate 3：无限画布与渲染引擎

- **坐标与缩放**：`worldToScreen / screenToWorld / zoomAt` 单一来源；`zoomAt` 以指针为不动点，缩放中心不跳动；Stage 平移 offset 无上界，支持无限平移；缩放钳在 0.2–3。
- **精度**：世界坐标为 float（`real`），几何计算为 JS double；Konva 在 Stage 变换层缩放，命中测试由 Konva 自动换算，无累积误差；拖拽 `onDragEnd` 直接取 Konva 世界坐标。
- **编辑能力缺口**：无框选、多选、对齐线、全局 Undo/Redo；吸附仅在计划中（Phase 3），现有代码无对齐/吸附实现。
- **事件监听器**：已核查 `keydown/keyup`、`ResizeObserver`、store 订阅与 rAF 均有清理，无泄漏证据。
- **规模瓶颈（核心）**：现有 `CanvasEdgesLayer`（`CanvasPage.tsx:3468-3621`）每帧对全部边生成 `<Group>` + `<Line>` + `<Rect>` + `<Text>`（每段 3–4 个 Konva 节点），并对全部节点建 Map；`CanvasPage.tsx:1383-1471` 同样对全部 `nodes` 生成 `CanvasNodeShape`。**仅替换贝塞尔公式无法支撑 500 节点 / 1500 连线，更无法支撑 1000 节点 / 3000 连线**。具体优化路径见 §5。
- **触控**：Desktop 端仅绑定 `onMouseMove`，Pinch/Touch Pan 未实现；移动端画布为独立 SwiftUI/Compose 实现，不受本次改动影响。

### Gate 4：状态管理与数据一致性

| 状态类别 | 载体 | 一致性机制 |
|---|---|---|
| 临时交互状态 | `liveDrag` / `edgePulses` / `panRef` / `linkDrag` / `draft` | rAF 合并、不落库；卸载清理；`dragSeq` + `activeDrags` 守卫迟到失败回滚（`CanvasPage.tsx:1425-1451`） |
| 持久化状态 | SQLite：`canvas_nodes`、`canvas_edges`、`canvas_notes`、`canvas_strokes`、`canvas_journey_placements` | 拖拽结束立即单次 IPC 写入，非 debounce；`withSave` 展示状态；MCP/同步写入后 `api.app.onChanged('canvas')` 触发 silent 重取（:632-639） |
| 派生计算状态 | `DotGrid`、曲线几何、标签位置、缩略图、同步基线/冲突表 | 由世界坐标与真实数据计算，无第二份权威 |
| AI 操作状态 | `CanvasActivityHub` 内存 50 条 / 5 分钟 + `mcpOperationLog` 审计表 | `runArrangeTransition` 期间跳过用户正在拖拽的节点（:379） |

**缺口**：① 自动整理批量写入需要单事务 + 幂等键，原计划未明确；② 会话内一步撤销只有内存快照，异常退出后不可撤销（已在计划弹层声明，可接受）；③ `is_position_manual` 与同步 `applyUpsert` 未打通（C3）。

### 阶段依赖与核心模块依赖图

```mermaid
flowchart TD
  subgraph Pre["开发前前置条件（Final Gate）"]
    C1["C1 几何内核兼容层 + 边层订阅模型定案"]
    C2["C2 单边 memo + 视口裁剪 + 邻接索引"]
    C3["C3 applyUpsert 同步 manual 标记"]
    C4["C4 MCP arrange 与 pinned 语义决策"]
  end
  P2["Phase 2 共享几何内核 + 主题令牌"]
  P3["Phase 3 Migration 21 + 拖拽 + 布局 + HUD"]
  P4["Phase 4 三层业务渲染接入 + 视觉统一"]
  P5["Phase 5 16 项矩阵 + 性能压测 + 视觉验收"]

  C1 --> P2
  C2 --> P2
  P2 --> P3
  C3 --> P3
  C4 --> P3
  P3 --> P4
  P4 --> P5
```

```mermaid
flowchart LR
  subgraph Domain["shared/domain（纯函数）"]
    GEO["canvas-edge-geometry.ts<br/>唯一几何内核"]
    LAY["canvas-graph-layout.ts<br/>关系图布局"]
    JLY["journey-layout.ts<br/>时间主序+真实边"]
    SNAP["canvas-snap.ts<br/>软吸附"]
    PL["placement.ts<br/>fitViewport / nextNodeOrigin"]
  end
  subgraph Render["renderer/features/canvas"]
    LIVE["canvas-live-drag.ts<br/>rAF 临时坐标"]
    EDGES["CanvasEdgesLayer<br/>无向无箭头"]
    LINK["CanvasLinkLayer<br/>预览"]
    JG["JourneyGroupShape<br/>三类有向连接"]
    HUD["CanvasHud<br/>整理/恢复/适配"]
  end
  subgraph Main["main（权威持久化）"]
    DB[("SQLite<br/>canvas_nodes / edges<br/>placements")]
    SYNC["snapshot-importer<br/>applyUpsert"]
    MCP["mcp-bridge<br/>scope + 幂等 + 审计"]
  end

  GEO --> EDGES & LINK & JG
  LIVE --> EDGES & JG
  LAY --> HUD
  JLY --> JG
  SNAP --> LIVE
  PL --> HUD
  HUD --> DB
  LIVE --> DB
  SYNC --> DB
  MCP --> DB
  DB --> SYNC
```

```mermaid
flowchart LR
  U["用户拖拽 / HUD 操作"] -->|"rAF 临时坐标"| LIVE["liveDrag"]
  LIVE -->|"每帧只通知受影响边"| LAYER["CanvasEdgesLayer"]
  U -->|"dragend / 确认后单事务"| REPO["Repositories"]
  REPO --> DB[("SQLite")]
  DB -->|"change_log + sync_meta"| SYNC["SyncService"]
  SYNC -->|"applyUpsert 写 manual 标记"| DB
  AI["MCP Client"] -->|"token + scope + Zod"| ROUTER["request-router"]
  ROUTER --> EXEC["tool-executor"] --> SERVICE["CanvasService"] --> REPO
  SERVICE -->|"canvas:activity（内存）"| HUB["CanvasActivityHub"] --> UI["CanvasPage 过渡/面板"]
```

---

## 4. Data Model & Migration Review

### 4.1 权威数据源 vs 派生数据

| 类别 | 表 / 结构 | 说明 |
|---|---|---|
| **权威** | `records`、`record_metadata`、`canvases`、`canvas_nodes`、`canvas_edges`、`canvas_notes`、`canvas_strokes`、`canvas_journey_placements`、`agent_journeys/events/edges`、`journey_record_links`、`agent_journey_notes` | 用户与 AI 的真实数据，SQLite 单库为唯一真相 |
| **派生 / 可重建** | `sync_meta`（同步基线）、`sync_conflicts`、`sync_rejected`、`change_log`（同步日志）、`CanvasActivityHub`（内存 50 条/5 分钟）、`liveDrag`、`edgePulses`、`CanvasThumbnail` | 由权威数据或交互产生；不承载业务真相 |
| **本地配置** | `local_state`、`devices`、`mcp_clients`、`mcp_operation_log`、`mcp_idempotency` | 设备/权限/审计配置，不参与画布布局 |

无「多个模块分别维护同一份权威数据」的情况；`record_metadata` 明确标注为 Desktop 本地派生且**不进同步指纹**（`schema.ts:186-193`）。

### 4.2 约束、关联与删除语义

| 检查项 | 事实与证据 |
|---|---|
| 主键策略 | 全部 UUID 文本主键（`text().primaryKey()`），由 `crypto.randomUUID()` 生成，无自增依赖 |
| 外键与级联 | `foreign_keys = ON`（`client.ts:29`）；`canvas_edges.from_node_id / to_node_id → canvas_nodes.id ON DELETE CASCADE`；`canvas_nodes.record_id → records.id ON DELETE CASCADE`；`deleteRecord`（`repositories/records.ts:299-306`）单事务删除并写 `change_log` |
| 唯一索引 | `canvas_nodes`: `(canvas_id, record_id)`；`canvas_edges`: `(canvas_id, from_node_id, to_node_id)`；`canvas_journey_placements`: 分组与事件两个局部唯一索引 |
| Record 多画布引用 | 允许（唯一键含 `canvas_id`）；节点只存引用，不复制记录内容 |
| 删除 Node 后关系 | `canvas_edges` 由外键级联删除；`removeNode` 无悬空边 |
| 循环引用 | `canvas_edges` 无向且禁止自环（`linkNodes` 校验 `fromNodeId === toNodeId`）；布局算法须容忍有向 Journey 回边与知识网环，不做拓扑排序假设 |
| 事务 | `moveNode` / `moveNodes` / `linkNodes` / `unlinkNodes` / `deleteRecord` / `wipeSyncedData` 均显式事务；`wipeSyncedData` 按依赖顺序显式删除，不依赖 pragma |
| JSON 字段 | `canvas_strokes.points` 存 `[x0,y0,...]` 文本；`record_metadata` 存派生元数据；`canvasNode.annotation` 为纯文本（≤2000） |
| 软删除 | 无业务表软删除；仅 `sync_meta.deleted_at` 与 `sync_conflicts` 记录删除操作 |
| 同步 wipe 边界 | `wipe.ts:30-90` 显式删除 `canvas_edges / canvas_nodes / canvas_notes / canvas_strokes / canvases` 及相关流水，**不删除** `canvas_journey_placements` 与 Journey 表；Phase 2–5 不得改变该边界 |

### 4.3 Migration 历史与 Migration 21 审查

- 现有 20 版（`migrations.ts:906-925`），采用手写 SQL 数组 + `user_version`，每版单事务、失败不吞异常；**全部历史 DDL 只追加，无 `DROP COLUMN` / `DROP TABLE`**（已核验 `ALTER TABLE ... ADD COLUMN` 先例见 `migrations.ts:221-227,770,853`）。
- Migration 21 两条 `ALTER TABLE ... ADD COLUMN is_position_manual INTEGER NOT NULL DEFAULT 0` 符合既有模式，旧数据默认 0、无需回填。
- **同步兼容性正面事实**：`localFingerprint('canvasNode')`（`snapshot-importer.ts:211-217`）字段清单固定为 `canvas_id, record_id, position_x/y, width/height, z_index, annotation`，**不包含新列**，故 Migration 21 不改变同步指纹；`insertRow` 按 `pragma table_info` 仅填 payload 列，新列由默认值补齐。
- **同步一致性缺陷（C3，P1）**：`applyUpsert`（`snapshot-importer.ts:484-545`）对远端 `canvasNode` 位置更新只执行 `updateRow(sqlite, table, id, toColumns(payload))`，不会写 `is_position_manual=1`。iOS 端 `CanvasWorkspaceView.swift:226` 支持手动拖拽并同步 `position_x/y`，因此**用户在 iOS 手动摆放的节点在 Desktop 加载后仍为 manual=0，会被 HUD 自动整理/恢复自动布局覆盖**。修复：在 `applyUpsert` 中，当 `entityType === 'canvasNode'` 且远端 payload 的 `positionX/positionY` 与 `existing` 不同时，将 `is_position_manual` 置 1（同步写入与基线推进同事务）；并补集成测试。
- **回滚**：代码回滚到 `d3c478b5` 后旧代码忽略新增列；不自动执行删列 DDL，需补一条「Migration 21 后旧代码读写」兼容测试。

---

## 5. Infinite Canvas Performance Review

> **以下全部为理论评估，非实测结果。** 仓库无 150/1300 或更大规模压测夹具；本项目 E2E 依赖 Electron GUI 与截图，本轮只读审查未运行会修改本地状态的测试。

### 5.1 四场景理论评估

| 场景 | 节点 | 边 | 初次加载（理论） | 缩放/平移 | 拖拽（理论瓶颈） | 自动保存 | 内存（理论） |
|---|---:|---:|---|---|---|---|---|
| 小型 | 50 | 100 | 约 200–300 个 Konva 图形 + 50 次图片解析，流畅 | 点阵 18–40px 钳制，流畅 | 每帧遍历 50 节点 + 100 边可接受 | 单次 IPC | 低 |
| 中型 | 200 | 500 | 约 1000–2000 图形；图片加载成为主要耗时 | 流畅 | **全量边层重渲染开始显著**：500 边 × 3–4 图形 ≈ 2000 Konva 节点每帧 reconcile | 单次 IPC | 中 |
| 大型 | 500 | 1500 | 约 4000–6000 图形，首屏需裁剪与分帧解码 | 若无视口裁剪会掉帧 | **现有架构不可达 55 FPS**：全量 Map + 全部边 JSX + 全部节点 JSX 每帧重建 | 单次 IPC，批量布局需单事务 | 高 |
| 超大型 | 1000 | 3000 | 约 10000+ 图形 + 1000 图片解码 | 必须虚拟化 | **必须改为命令式边层或虚拟化**，否则 React reconcile 与 Konva hit-test 双双超限 | 批量事务 + 幂等 | 很高 |

### 5.2 具体优化路径（不是泛泛建议）

1. **Phase 2 定案边层订阅模型（C2）**：建立 `edgeIndex: Map<nodeId, Set<edgeId>>` 与 `CanvasEdgeItem = React.memo(...)`；`liveDrag` 提供 `subscribeEdges(edgeIds, listener)` 或按帧返回 `changedNodeIds`，`CanvasEdgesLayer` 仅对受影响边更新几何缓存并渲染；其余边复用上一次 JSX 引用（memo 命中）。
2. **视口裁剪**：依据 `viewport` 计算扩展视口（外扩 200px），对边按两端盒与贝塞尔控制点包围盒、对节点按 AABB 做裁剪；`DotGrid` 保持屏幕点距钳制但合并 `beginPath`。
3. **命令式升级门槛**：若 Phase 5 实测 500/1500 未达 55 FPS，把 `CanvasEdgesLayer` 改为单个 Konva `Shape` + `sceneFunc` 批量绘制曲线与箭头（用路径缓存按视口绘制），把 1500 个 React/Konva 边节点降为 1 个绘制节点；1000/3000 规模再叠加节点层虚拟化。该升级作为 Phase 5 不达标时的回流路径，不在 Phase 2 提前实现。
4. **Konva 绘制参数**：装饰元素 `listening={false}`、`perfectDrawEnabled={false}`、`hitStrokeWidth` 仅放在可交互边与选中节点；拖拽期间 `batchDraw()` 合并。
5. **布局计算**：均匀网格 + 边桶 + 单迭代交叉测试上限 8000 + 24 次迭代 + 30ms 预算（见实施计划 §三），复杂度随 E 线性增长，且在用户显式点击时运行，不占拖拽帧。
6. **测量方式**：固定种子夹具；`requestAnimationFrame` 逐帧 delta（p50/p95/p99/min FPS）、几何内核调用计数、Konva Layer `draw/batchDraw` 计数、`PerformanceObserver` longtask、IPC 计数、60 次 wheel 事件帧时间。目标 ≥55 FPS（p95 ≤18.2ms），**实测前不宣称达标**。

---

## 6. AI & Agent Extensibility Review

### 6.1 现有能力（真实代码）

| 能力 | 现状 | 证据 |
|---|---|---|
| 读取画布结构 | `get_canvas` 返回画布、节点、便签、笔迹、**edges** | `canvas-service.ts:126-129` |
| 创建节点 / 关联 | `add_record_to_canvas`、`link_canvas_nodes`、`unlink_canvas_nodes`、`create_canvas_note`、`annotate_canvas_node` | `src/mcp/tools/canvas.ts:16-69` |
| 移动节点 | 仅 `arrange_canvas_nodes`（AI 给语义分组，坐标由 BrewPhase 计算，不开放任意坐标） | `tool-schemas.ts:350-370`、`canvas-arrange.ts` |
| 修改节点内容 | 仅 `annotation`（节点备注）；记录正文通过 Records 工具 | `tool-schemas.ts` |
| 权限控制 | token 认证 → 工具白名单 → `scopes.includes(definition.scope)`（`canvas:write`）→ Zod 参数解析 | `request-router.ts:45-120`、`tool-executor.ts:97-155` |
| 幂等与审计 | `mcp_idempotency` 重放 + `mcp_operation_log` 写操作记账；身份仅来自认证客户端，禁止从参数伪造 | `request-router.ts:70-120`、`audit-log.ts` |
| 撤销 | 无 AI 操作撤销工具；`CanvasActivityHub` 仅内存 50 条/5 分钟，含 `nodes_arranged` before/after 坐标 | `canvas-activity-hub.ts` |

### 6.2 风险与架构建议

- **C4（P1）**：`arrange_canvas_nodes` 目前调用 `moveNodes` 批量移动分组内全部节点。若 Phase 3 引入 pinned 而不定义边界，AI 整理会覆盖用户手动固定位置。推荐决策：**保持 MCP `arrange_canvas_nodes` 作为用户显式授权的语义重排，覆盖 pinned 并写 `is_position_manual=0`；HUD「自动整理」尊重 pinned**，两者在 UI 与工具描述中明确区分。若产品要求 MCP 也尊重 pinned，则必须同步修改 `canvas-arrange.ts` 与现有 MCP 测试基线。
- **Operation API 边界**：新增 `layoutCanvasGraph` 应作为纯函数接收 `pinnedNodeIds`，由 service 层统一写库并发布 `nodes_arranged` 活动事件，避免 AI/HUD/自动布局各自直连仓库写坐标。
- **未来 Agent 扩展**：共享几何内核与 `CanvasService` 的显式写接口可自然承载未来的 `set_node_position`、`create_edge` 等工具；`canvas_edges` 无向与 `agent_journey_edges` 有向的语义隔离保持不变，禁止 Agent 通过布局工具伪造关系边。
- **审计保留**：Migration 21 不改变 `mcp_operation_log` 与 `mcp_idempotency` 结构，AI 扩展不受阻。

---

## 7. Security Review

本地单人应用，无跨用户服务端权限模型；威胁面集中在 MCP 客户端、同步输入、外部 URL 与渲染注入。

| 风险等级 | 项 | 事实与证据 | 建议 |
|---|---|---|---|
| **低（现状良好）** | MCP 越权 | token 认证、scope 校验、白名单、Zod 校验、身份不取自参数、幂等与审计齐全（`request-router.ts`、`tool-executor.ts`） | 新增 HUD 布局操作不绕过该链路 |
| **低（现状良好）** | SVG / HTML 注入 | 画布完全由 Konva 2D Context 绘制，无 SVG 字符串渲染；`dangerouslySetInnerHTML` 仅出现在 `ai-workspace/markdown.tsx` 注释中声明禁用；`relationshipType` 经 Konva `Text` 渲染 | 保持不使用 `innerHTML` / 动态 SVG path 拼接 |
| **低（现状良好）** | 非法节点引用 / 孤儿 | `foreign_keys = ON` + `canonicalPair` + 同画布校验（`repositories/canvas-edge.ts:47-78`） | 几何内核对缺失端点返回 null 不画线 |
| **低（现状良好）** | 同步传输 | 局域网 TLS 设备身份 + 配对 + 指纹基线冲突裁决（`sync/tls-identity.ts`、`snapshot-importer.ts`） | Migration 21 不进同步指纹，保持协议不变 |
| **中（P2，既有）** | 外部 URL 打开 | `CanvasPage.tsx:2116,2282,2303,2815` 直接 `window.open(node.recordURLString, '_blank')`，未传 `noopener,noreferrer`，也未以 `parseLink().valid`（`link-parser.ts:163-185` 仅允许 http/https）把关 | Phase 4 统一封装 `openSafeExternalUrl()`：校验 http/https + `noopener,noreferrer` |
| **中（P2，既有）** | 单节点/便签/边删除无二次确认 | `removeNodeById`（:854）、`removeNote`（:837）、`removeEdgeById`（:544）即时执行；仅画布删除有 `ConfirmDialog`（:2349） | 不扩大删除入口；MCP 已不开放删除工具；恢复自动布局的确认需按决策 3 明确影响范围 |
| **低（P2）** | AI 覆盖用户手动布局 | 见 C4 | 明确 MCP 与 HUD pinned 语义 |
| **低（P3）** | 本地数据库文件访问 | Local-first 设计下磁盘文件即用户数据，无额外加密边界（与产品理念一致） | 不在本阶段引入加密 |

---

## 8. Testing Strategy

### 8.1 现有覆盖与缺口

现有 97 Unit / 39 Integration / 48 E2E 已覆盖迁移升级（`agent-journey-fusion.test.ts`、`journey-workspace-evidence.test.ts`）、同步冲突与 wipe（`sync*.test.ts`）、MCP 权限与幂等（`mcp-tool-executor.test.ts`）、画布几何与拖拽 IPC（`canvas-edge-geometry.test.ts`、`canvas-edge-drag.e2e.spec.ts`）。**缺口**：无 150/1300 压测夹具、无异常退出恢复测试、无数据损坏测试、无快速连续拖拽/多设备同步 manual 标记测试、无自动整理与恢复布局的视觉回归。

### 8.2 每阶段测试通过标准

| 阶段 | 必测类型与范围 | 通过标准 |
|---|---|---|
| **Phase 2** | Unit：四方向锚点、同侧槽位、动态三次 Bezier、有向切线箭头、无向零箭头、端点重合、确定性、缩放无关；回归：`canvas-edge-geometry/pulse/activity` 单测 + `canvas-edge-drag/canvas-activity` E2E；静态：Grep 无双份贝塞尔公式 | 全绿；`pnpm typecheck` 通过；兼容层保证 `CanvasEdgesLayer` 与测试在 Phase 2 中间态仍可编译运行 |
| **Phase 3** | Migration 20→21 幂等、旧库升级、21→旧代码兼容；Integration：`moveNode/moveNodes` manual 标记、**`applyUpsert` 远端位置标 manual**、MCP `arrange_canvas_nodes` 语义、单事务批量；Unit：布局确定性/预算/软吸附/局部避让；E2E：拖拽后重启恢复 pinned、二次确认弹层内容、撤销、便签/笔迹/边不变、`eventLocalToCanvasAbsolute` | 全绿；Migration 失败不吞异常；跨设备 manual 标记有集成测试证据 |
| **Phase 4** | Unit/Integration：邻接索引与缓存命中、视口裁剪、无向无箭头、Journey 三类方向逐条断言；E2E：`canvas-edge-drag`（IPC 0/1）、`canvas-visual`、`journey-visual`、浅/深主题截图 | 16 项矩阵中 Phase 4 对应项全通过；截图人工/视觉对比无遮挡与反箭头 |
| **Phase 5** | 固定种子 150/1300 压测；异常退出（拖拽中杀进程后重开）、数据损坏（畸形坐标/缺失端点/重复边）、重复操作（重复拖拽/重复整理/重复同步）、快速连续拖拽、删除与恢复、历史数据兼容；四场景理论边界验证（50/100、200/500、500/1500、1000/3000） | 输出含真实测量值的 `perf-report.json`；55 FPS 为目标，**未达标记为未通过并回流优化**；异常/损坏用例不崩溃、不产生孤儿边 |

---

## 9. Risk Register

| ID | 风险 | 严重程度 | 发生概率 | 影响范围 | 修复建议 | 阻塞阶段 |
|---|---|---|---|---|---|---|
| R-01 | Phase 2 重写几何内核删除旧导出，导致 `CanvasEdgesLayer` 与 6 个测试同时断裂，且产生无兼容层的中间态 | P1 | 高 | 编译失败、回归中断 | Phase 2 保留 `getCanvasEdgeGeometry`/`pointOnQuadratic` 适配层或同步切换 `CanvasEdgesLayer`，Phase 4 完成清理 | Phase 2 |
| R-02 | 只做几何缓存而未改边层订阅，1300 边每帧仍全量 React/Konva reconcile，无法满足 55 FPS | P1 | 高 | 大画布拖拽性能 | 邻接索引 + `React.memo` 单边组件 + 视口裁剪 + 受影响边订阅；必要时改命令式边层 | Phase 2（设计）/ Phase 4（实现） |
| R-03 | Migration 21 加列后，同步 `applyUpsert` 未给 iOS 手动拖拽标 manual，Desktop 自动布局覆盖用户位置 | P1 | 高 | 跨设备数据一致性、用户信任 | 在 `snapshot-importer.ts applyUpsert` 对 `canvasNode` 位置变更显式置 `is_position_manual=1`，补集成测试 | Phase 3 |
| R-04 | MCP `arrange_canvas_nodes` 与 HUD「自动整理」对 pinned 的语义冲突 | P1 | 中 | AI 协作、手动布局保护 | 明确 MCP 显式覆盖（manual=0）、HUD 尊重 pinned；写入工具描述与确认文案 | Phase 3 |
| R-05 | `CanvasPage.tsx` 3811 行继续膨胀，HUD 弹层与布局逻辑混杂 | P2 | 中 | 长期可维护性 | 拆出 `CanvasHud.tsx` / `CanvasLayoutDialog.tsx`，不阻断 Phase 2 | Phase 3–4 |
| R-06 | `window.open` 未校验协议且缺 `noopener,noreferrer` | P2 | 低 | 外部链接安全 | 统一 `openSafeExternalUrl()`，用 `parseLink` 校验 http/https | Phase 4 |
| R-07 | 500/1500 与 1000/3000 规模实测不达标 | P2 | 中 | 大规模画布可用性 | 按 §5.2 分层优化；不达标标记未通过并回流，不宣称达标 | Phase 5 |
| R-08 | `main` 上 Journey 事件拖拽局部→绝对坐标缺陷未移植 | P2 | 高（触发即现） | Journey 事件拖拽跳位 | 独立移植 `eventLocalToCanvasAbsolute` 并补单测 | Phase 3 |
| R-09 | 无全局 Undo/Redo、无多选/框选、无触控手势 | P3 | 确定存在 | 产品能力边界 | 明确为非本轮范围；恢复自动布局仅提供会话内一步撤销并在弹层说明 | 不阻塞 |
| R-10 | 本轮 `git fetch origin main` 网络失败，远程差异以缓存引用为准 | P3 | 低 | 基线确认 | 开工前重跑 `git fetch` 确认 `origin/main` 未前进 | Phase 2 开工前 |
| R-11 | 滚轮缩放使用固定因子 0.94/1.06，未按 delta 归一化 | P3 | 中 | 触控板缩放手感 | 后续单独优化，不纳入本轮 | 不阻塞 |

---

## 10. Architecture Decisions

进入 Phase 2 前必须确定以下决策（推荐值已给出，作为开发输入）：

| ID | 决策 | 推荐结论 | 理由 |
|---|---|---|---|
| AD-1 | Phase 2 几何内核与旧 API 的边界 | 新增 `getConnectionGeometry` 与 `pointOnCubic`，保留 `getCanvasEdgeGeometry`/`pointOnQuadratic` 兼容适配层；Phase 4 切换 `CanvasEdgesLayer` 后移除 | 避免中间态编译断裂与测试同时重写，保证每阶段独立可验收（解决 R-01） |
| AD-2 | 边层性能订阅模型 | 邻接索引 + 单边 `React.memo` + 按 `changedNodeIds` 的受影响边订阅 + 视口裁剪；500/1500 不达标时升级命令式边层 | 单纯几何缓存无法解决 React 与 Konva 节点数量问题（解决 R-02） |
| AD-3 | `is_position_manual` 的权威与同步写入 | Migration 21 两表加列；`applyUpsert` 远端位置变更置 1；指纹不含该列；回滚保留列 | 唯一可跨会话恢复 pinned 的机制，且不改同步协议（解决 R-03） |
| AD-4 | MCP 与 HUD 的 pinned 语义 | MCP `arrange_canvas_nodes` 保持显式覆盖（manual=0）；HUD「自动整理」尊重 pinned；「恢复自动布局」需二次确认并清空 manual | 不破坏既有 MCP 契约与测试，同时保护用户手动组织（解决 R-04） |
| AD-5 | `canvas_edges` 方向 | 无向、无箭头，沿用 `canonicalPair` 唯一索引 | 已确认产品决策，不改数据结构 |
| AD-6 | 撤销范围 | 仅恢复自动布局提供会话内一步撤销；不引入全局 Undo/Redo | 与现有架构匹配，避免扩大范围 |

---

## 11. Revised Implementation Plan

相对原计划的**关键调整**：Phase 2 增加兼容适配层与边层订阅模型定案；Phase 3 增加 `applyUpsert` 同步 manual 标记与 MCP pinned 语义落地；Phase 4 明确命令式边层回流门槛；每阶段增加独立回滚验证。

```mermaid
flowchart TD
  Gate["Final Gate：CONDITIONAL PASS<br/>C1/C2/C3/C4"] --> P2

  subgraph P2["Phase 2 — 共享几何内核（不改数据库）"]
    P2a["getConnectionGeometry + pointOnCubic<br/>动态三阶 Bezier / 锚点槽位 / 有向切线箭头"]
    P2b["保留旧 API 适配层 + 主题令牌"]
    P2c["邻接索引 + 单边 memo + 视口裁剪接口定案"]
    P2a --> P2b --> P2c
  end

  subgraph P3["Phase 3 — 持久化与布局（Migration 21）"]
    P3a["Migration 21 + 仓储 manual 标记"]
    P3b["applyUpsert 远端 manual 标记 + MCP pinned 语义"]
    P3c["liveDrag 覆盖 Journey + eventLocalToCanvasAbsolute"]
    P3d["canvas-graph-layout + HUD 折叠菜单 + 二次确认"]
    P3a --> P3b --> P3c --> P3d
  end

  subgraph P4["Phase 4 — 三层业务接入"]
    P4a["CanvasEdgesLayer 无向无箭头 + 缓存/裁剪"]
    P4b["CanvasLinkLayer 同内核预览"]
    P4c["JourneyGroupShape 三类有向连接 + 视觉统一"]
    P4a --> P4b --> P4c
  end

  subgraph P5["Phase 5 — 验收"]
    P5a["16 项矩阵 + 截图对比"]
    P5b["150/1300 压测 + 异常/损坏/重复用例"]
    P5a --> P5b
  end

  P2 --> P3 --> P4 --> P5
  P5b -. "未达 55 FPS 回流" .-> P4a
```

**阶段顺序理由**：Phase 2 纯几何与渲染基础，不触碰数据库与同步，风险最低，可在 C1/C2 满足后独立启动；Phase 3 触及 Schema 与同步，必须在 C3/C4 明确后启动；Phase 4 依赖 Phase 2 内核与 Phase 3 的 `liveDrag`/pinned/HUD；Phase 5 依赖全部实现。无循环依赖；唯一回流边是 Phase 5 性能不达标时回到 Phase 4 升级边层绘制方式。

---

## 12. Acceptance Criteria

| 阶段 | 可量化验收标准 |
|---|---|
| **Phase 2** | ① `pnpm typecheck` 通过；② 几何单测覆盖 4 方向 + 同侧 2–8 连接槽位 + 动态把手 + 切线箭头 + 无向零箭头 + 端点重合 + 确定性，通过率 100%；③ 既有 4 个单测文件与 2 个 E2E 文件回归通过；④ Grep 核验渲染层与测试无第二份贝塞尔公式；⑤ C1/C2 架构决策文档化 |
| **Phase 3** | ① Migration 20→21 幂等且 `user_version=21`，旧数据 `is_position_manual=0`；② 21→旧代码启动读写测试通过；③ `applyUpsert` 远端位置变更标 manual 集成测试通过；④ 手动拖拽重启后 pinned 恢复率 100%；⑤ 恢复自动布局二次确认弹层包含「受影响节点数 / 保持原位内容 / 会话内撤销」三项断言；⑥ 便签、笔迹、边、备注、事件原始数据零变更；⑦ 150 节点/1300 连线布局计算预算单测通过并记录实测耗时；⑧ `eventLocalToCanvasAbsolute` 回归通过 |
| **Phase 4** | ① `canvas_edges` 箭头数量断言为 0；② Journey 三类线方向逐条与 `sequence` / `agent_journey_edges` / `journey_record_links` 一致；③ 拖拽中几何重算次数 ≤ 受影响节点度数之和，IPC 调用 0 次，`dragend` 恰好 1 次；④ 浅/深主题截图无遮挡与反箭头；⑤ `canvas-visual` / `journey-visual` / `canvas-edge-drag` E2E 全绿 |
| **Phase 5** | ① 16 项矩阵逐项有截图/断言证据；② 150/1300 性能报告含实测 FPS p50/p95/p99、帧时间、重算次数、Layer 重绘、longtask、IPC、缩放平移数据；③ 55 FPS 目标判定基于实测，未达标记为未通过；④ 异常退出、数据损坏、重复操作、快速连续拖拽、删除恢复、历史数据兼容 6 类异常用例全部通过且不产生孤儿边 |

---

## 13. Final Gate Decision

**结论：CONDITIONAL PASS。**

**依据**：真实代码显示 BrewPhase 已具备成熟的 Local-first 数据底座（外键级联、事务、手写迁移、同步指纹与冲突裁决）、清晰的坐标与视口契约、可用的 MCP 权限/幂等/审计体系，以及 97/39/48 的测试基线；Phase 2–5 的「共享几何内核 + 独立业务渲染 + 独立布局」方向不破坏 Records、Knowledge Network、MCP 与同步能力，不存在必须立即阻断的 P0 数据安全缺陷。

**但存在 4 项 P1 前置条件，未解决前不得进入对应阶段开发**：

1. **C1（Phase 2 前）**：确定几何内核兼容适配层与旧 API 清理边界，避免中间态编译断裂和 6 个测试文件同时失效；
2. **C2（Phase 2 前）**：把「只重算受影响边」落实为邻接索引 + 单边 memo + 视口裁剪 + 受影响边订阅的架构设计，而非仅几何缓存；
3. **C3（Phase 3 前）**：在 `snapshot-importer.ts applyUpsert` 打通远端 `canvasNode` 位置变更的 `is_position_manual=1` 标记，补集成测试；
4. **C4（Phase 3 前）**：确定 MCP `arrange_canvas_nodes` 与 pinned 的语义边界（推荐 MCP 显式覆盖、HUD 尊重 pinned）。

**执行约束确认**：本轮仅输出审查报告，未修改业务代码、数据库 Schema、用户数据或迁移，未执行 Migration、未提交或推送、未创建 Release；未经人工确认，不启动 Phase 2–5 开发。
