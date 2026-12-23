# BrewPhase 全画布升级 — 方案修订与 Phase 2–5 实施计划

> 本文档在 `UNIFIED_INFINITE_CANVAS_PHASE0_1.md` 基础上修订，记录 Phase 2–5 方案与实施计划。
>
> **实施状态（2026-12-23 更新）**：Phase 2 已实施、经最终实现审查修复并提交至 `feat/unified-infinite-canvas`（初始实现 `ab3fd154`，审查修复 `0fc20c2a`）；实现与验收事实见 `docs/architecture/PHASE_2_IMPLEMENTATION_CLOSEOUT.md`。Phase 3–5 尚未实施，C3/C4 仍属 Phase 3 前置。
>
> 原方案基线：`origin/main` `d3c478b5`；分支：`feat/unified-infinite-canvas`；不使用 promo 分支作为基线。（下文写作时仍处方案阶段的历史表述仅作决策背景。）

---

## 一、已确认产品决策（覆盖 Phase 1 对应条目）

| # | 决策 | 对 Phase 1 的修订 |
|---|---|---|
| 1 | **`canvas_edges` 无向，不显示箭头** | 删除 Phase 1「UUID 字典序显示方向」方案；`canvas_edges` 一律绘制无箭头平滑曲线，选中/悬停用高亮、关系标签、锚点表达交互状态；Journey 保持 `agent_journey_edges`（from→to）、`journey_record_links`（event→record）、`sequence`（时间顺序）三个真实方向 |
| 2 | **自动布局入口放 Canvas HUD** | HUD 增加紧凑入口并区分「自动整理」「恢复自动布局」「适配画布」；用单个折叠菜单/胶囊承载，避免常驻按钮膨胀 |
| 3 | **恢复自动布局需二次确认** | 确认弹层必须列出：将重新定位的节点范围/数量、保持原位的用户创作内容（便签、笔迹、边、备注、记录与事件原始数据）、是否可撤销；不能误移非布局对象 |
| 4 | **Git 基线** | `origin/main` `d3c478b5`；`eventLocalToCanvasAbsolute` 修复仅在核验差异与兼容性后独立移植 |

**架构不变**：一个共享几何内核 + 独立业务渲染入口（`CanvasEdgesLayer` / `CanvasLinkLayer` / Journey 三类 connector）+ 独立布局策略（Journey 有向事件图 / Canvas 知识关系网），不合并不同业务关系系统。

---

## 二、实施前技术问题 A：手动位置持久化

### A1. 当前数据库是否存在可可靠识别「手动拖拽状态」的字段？

**结论：不存在。** 逐字段核对结果：

| 表 | 字段 | 能否识别手动 |
|---|---|---|
| `canvas_nodes`（`schema.ts:250-279`） | `id, canvas_id, record_id, position_x/y, width/height, z_index, annotation, created_at, updated_at` | 否。无 `pinned / manual / layout_source / auto_position` 字段 |
| `canvas_journey_placements`（`schema.ts:1008-1039`） | `id, canvas_id, journey_id, event_id, position_x/y, width/height, z_index, collapsed, updated_at` | 否。连 `created_at` 都没有 |
| `sync_meta`（`schema.ts:352-362`） | `revision, origin_device_id, modified_at, operation_id, deleted_at` | 否。`origin_device_id` 记录的是**写入设备**，手动拖拽与自动布局都发生在同一台 Desktop 上，来源相同 |
| `change_log`（`schema.ts:364-379`） | `entity_type, entity_id, operation, revision, payload, device_id, created_at` | 否。所有画布写入调用 `recordChange()` 均**不传 `payload`**，`payload` 恒为 `NULL` |
| `CanvasActivityHub`（`canvas-activity-hub.ts:1-14`） | 内存事件缓存，上限 50 条、TTL 5 分钟 | 否。不落库；且 `CanvasActivityTrigger` 只有 `'mcp'` 来源，手动拖拽根本不进该通道 |

**写入路径证据**：手动 `moveNode`（`repositories/canvas.ts:143-159`）与自动 `moveNodes`（`repositories/canvas.ts:162-187`）都执行 `SET position_x=?, position_y=?, updated_at=Date.now()`，数据库层面**完全同构**；`moveJourneyGroup` / `moveJourneyEvent`（`repositories/canvas-journey.ts:173-255`）同理。

### A2. 自动布局位置与用户手动位置如何区分？

现有数据无法区分。可区分性必须来自**写入时显式标记**，而不是事后推断：
- 用户拖拽结束（`onMoved`）→ 写 `manual = 1`；
- 自动整理 / 恢复自动布局（`moveNodes` / 布局事务）→ 写 `manual = 0`；
- 跨设备同步来的位置变更（iOS / Android 拖拽后同步）→ 由于旧端不携带标记，Desktop 应用远端位置更新时按 `origin_device_id != 本机 deviceId` 判定为 `manual = 1`（保守保护用户编辑）。

### A3. 应用重启后如何恢复 pinned 集合？

从数据库加载画布时把 `is_position_manual = 1` 的 `node_id` 与 `placement_id` 读入 `pinnedNodeIds`（作为布局函数的只读入参），而不是内存 Set 凭空推断。重开、切画布、刷新 Electron 进程后行为一致。

### A4. 两种方案的成本、风险与推荐

| 方案 | 实现 | 成本 | 风险 | 结论 |
|---|---|---|---|---|
| **不改数据库（推断式）** | 每次加载时重算默认布局，把「当前坐标 ≠ 默认坐标」的节点视作 pinned；或把基线坐标存到本地文件 | 低（0 迁移），但每次加载需跑一次完整布局计算 | **不可靠**：① 手动拖到恰好与默认坐标重合的节点会丢失 pinned 状态；② 调整布局参数后默认布局变化，会把大量未手动操作过的节点误判为 pinned；③ 基线文件与数据库可能不同步（同步覆盖、文件丢失、多设备）；④ 无法区分「自动整理后的位置」与「用户手动位置」；⑤ 与需求「不要通过内存 Set 假装跨会话固定」冲突 | **不推荐** |
| **最小化 schema 变更（推荐）** | Migration 21：为 `canvas_nodes` 与 `canvas_journey_placements` 各加一列 `is_position_manual INTEGER NOT NULL DEFAULT 0`（SQLite `ALTER TABLE ADD COLUMN`，只追加） | 低：2 条 `ALTER TABLE`、2 处 schema 定义、4 处仓储写入、2 处契约可选字段；旧数据默认 `0`，无需回填 | 可控：① 新增列对 iOS/Android 为未知列，已有 migration 19 新增 `canvas_edges` 的先例；② 需验证旧版客户端 `SELECT *` 与同步流程忽略该列；③ 旧端拖拽位置同步需按 `origin_device_id` 保守标为 manual | **推荐** |

**推荐结论：采用最小化 schema 变更（Migration 21）。** 这是唯一能在跨会话、跨画布切换、同步覆盖下如实表达「用户手动固定」的机制，且不改变任何关系语义。

**撤销策略**：恢复自动布局前在 Renderer 保存本次被移动节点的 `before/after` 快照，提供**一步撤销**（弹层明示「本次会话内可撤销」）；不新增持久化快照表，避免为撤销引入第二次 schema 变更。

---

## 三、实施前技术问题 B：150 节点 / 1300 连线复杂度评估

**硬约束**：自动布局只在用户显式点击时运行，不在拖拽帧内运行；**禁止每次迭代无条件执行全量边两两比较**（1300 条边两两比较 = 845,700 次/迭代，24 次迭代 = 2000 万次，不可接受）。

### 数据结构（每次布局调用构建一次）

| 结构 | 构建复杂度 | 用途 |
|---|---|---|
| 并查集（Union-Find） | `O((N+E) α(N))` ≈ 1450 次 | 连通分量划分，各分量独立布局与打包 |
| 邻接表 `Map<nodeId, EdgeId[]>` | `O(N+E)` | 弹簧力、局部斥力候选、单节点相关边 |
| 均匀网格空间索引 `Map<cellKey, nodeId[]>` | `O(N)`，格边长 ≈ 280px（节点 240 + 间距 40） | 节点邻近查询、边穿越节点盒检测、边桶 |
| 边桶 `Map<cellKey, EdgeId[]>` | `O(E·C)`，C ≈ 3–6（每条边覆盖格数） | 只比较同桶内的边，避免全量两两比较 |

### 单次迭代预算（N=150, E=1300）

| 计算项 | 方法 | 复杂度 | 估算量级 |
|---|---|---|---|
| 局部斥力 | 每节点只查 3×3 邻格（密度受限，候选 `k ≤ 40`） | `O(N·k)` | ≤ 6,000 |
| 弹簧力 | 只遍历邻接表中的真实边 | `O(E)` | 1,300 |
| 边穿过无关节点盒惩罚 | 每条边沿曲线取 4 个采样点查网格；端点包围盒内无第三方节点则早退 | `O(E·S·m)`，S=4，m 为单格节点数 | ≤ 5,200 格查询 |
| 边交叉惩罚 | 边按覆盖格入桶；仅比较**同桶**边对，单桶对数上限 `p ≤ 32`，每迭代总交叉测试上限 `8,000`，按边 ID 稳定排序保证确定性 | `O(E·C + 8,000)` | ≤ 16,000 |
| 碰撞消解 | 3×3 邻格 AABB 分离 | `O(N·k)` | ≤ 6,000 |

- 迭代次数 `K = 24`，每 4 次迭代检查 `performance.now()`；总时间预算 **30ms**，超时提前收敛（确定性：迭代序号固定，不依赖墙钟决定结果，超时只停止额外迭代）。
- 单迭代约 3.5 万次轻量操作，24 次约 84 万次 → 预期在桌面 CPU 上为数十毫秒量级，**具体数值以 Phase 3 单元测试实测为准，未实测前不宣称达标**。
- 连通分量打包用 `nextNodeOrigin`（`O(N·components)`），便签/笔迹作为静态占用矩形传入，不移动它们。
- 固定节点 `pinned`（`is_position_manual=1`）参与斥力与弹簧计算但**位移为 0**。
- 纯函数、无随机、按 ID 稳定排序：同一输入 → 同一输出，重开画布不跳位。

### Journey 布局复杂度

`layoutJourneyEvents` 保持 `sequence` 主键的确定性分层，仅增加真实 `agent_journey_edges` 的回边分层与交叉惩罚；Journey 事件规模通常远小于 150，沿用单趟扫描 + 分叉深度，复杂度 `O(N_event + E_journey)`，不引入力导向迭代，避免破坏「时间顺序 + 真实业务边」语义。

---

## 四、实施前技术问题 C：性能验收测量方案

**压测基线**：固定种子的 150 节点 / 1300 连线夹具（含单点 20+ 出边、多节点汇聚、多分支、跨分量、回边、初始重叠），作为 E2E 与单元测试共用 fixture。

| 指标 | 采集方式 | 验收口径（目标，须实测） |
|---|---|---|
| FPS 与帧时间分布 | 拖动 3 秒 + 缩放/平移各 3 秒，`requestAnimationFrame` 记录逐帧 `delta`，输出 p50 / p95 / p99 / min FPS 与帧时间直方图 | 目标 ≥ 55 FPS（p95 帧时间 ≤ 18.2ms）；**未实测不宣称达标**，不达标则先优化再复测 |
| 节点拖拽时连线重算次数 | 几何内核暴露调试计数器（挂在容器 `data-geometry-recompute` 或 `window.__bpCanvasPerf`），记录每帧调用次数 | 仅重算与拖拽节点相邻的连线（≤ 该节点度数 × 锚点槽位系数），显著低于全量 1300；禁止全量重算 |
| Konva Layer 重绘情况 | 调试计数包裹 `Layer.draw` / `batchDraw`，记录各层重绘次数 | 拖拽帧仅 `CanvasEdgesLayer` + 受影响节点层重绘；背景点阵层与静止节点层不整层重绘 |
| 主线程耗时 | `PerformanceObserver` 监听 `longtask` + `performance.measure('canvas-drag-frame')` | 无 > 50ms 长任务；帧内计算耗时写入报告 |
| IPC 调用次数 | 沿用 `canvas-edge-drag.e2e.spec.ts` 的 `api.canvas.moveNode` 计数断言 | 拖动中 0 次，`dragend` 恰好 1 次，之后不再追加 |
| 缩放与平移性能 | 60 次连续 wheel 事件，逐帧记录 | 与拖动同口径输出 p50/p95/p99，无可见卡顿 |

**产物**：`Desktop/tests/e2e/results/unified-canvas/perf-report.json` + 关键状态截图（浅/深主题、拖拽中、整理后、恢复后）。任何未达标项如实记录为「未通过」，并列出优化或降级动作。

---

## 五、Phase 2–5 实施计划

### 执行顺序与依赖

```
Phase 2 共享几何内核 + 视觉 token
   ↓ （几何内核、脉冲采样、测试基线更新完成）
Phase 3 持久化标记(Migration 21) + 统一拖拽通道 + 布局算法 + HUD 入口
   ↓ （pinned 持久化与布局输出可用）
Phase 4 三层业务渲染接入 + 视觉统一 + 交互优化
   ↓ （全部渲染路径切换完成）
Phase 5 视觉回归 + 性能压测 + 16 项矩阵验收
```

### Phase 2：基础连接系统

**具体代码改动**
1. 将 `Desktop/src/shared/domain/canvas-edge-geometry.ts` 升级为**唯一共享几何内核**：
   - `getConnectionGeometry(fromBox, toBox, context)`：四边锚点判定、同侧槽位分配、动态三阶 Bezier 控制点、标签点 `B(0.5)`、箭头切线 `B'(1)`、采样函数 `pointOnCubic`；
   - `mode: 'undirected' | 'directed'`：无向模式不产生箭头（供 `canvas_edges`），有向模式按真实 from→to 计算箭头（供 Journey 三类线）；
   - 消除旧的二次贝塞尔中心→中心公式，禁止组件内复制贝塞尔计算。
2. `styles/app.css`：新增 `--connector-neutral`、`--connector-active`（浅/深双主题）；`shared/tokens.ts` 增补键。
3. `canvas-edge-pulse.ts`：`pulseDots` 改用 `pointOnCubic`，保持双向扩散、reduced-motion 静态降级与双通道订阅。

**预计修改文件**
`shared/domain/canvas-edge-geometry.ts`（重写）、`renderer/src/features/canvas/canvas-edge-pulse.ts`、`renderer/src/shared/tokens.ts`、`renderer/src/styles/app.css`、`tests/unit/canvas-edge-geometry.test.ts`、`tests/unit/canvas-edge-pulse.test.ts`、`tests/unit/canvas-activity.test.ts`、`tests/e2e/canvas-activity.e2e.spec.ts`、`tests/e2e/canvas-edge-drag.e2e.spec.ts`（采样点改三次贝塞尔）。

**验收标准**
- 单元测试覆盖：四方向锚点、同侧多连接槽位分配、动态把手随距离/方向/尺寸/邻边数变化、有向箭头沿 `B'(1)` 且留 3px 间隙、无向模式零箭头、端点重合返回 null、确定性、缩放无关；
- 现有 `canvas-edge-geometry / canvas-edge-pulse / canvas-activity` 单测与 `canvas-edge-drag / canvas-activity` E2E 全通过；
- 旧 `getCanvasEdgeGeometry` 与 `pointOnQuadratic` 无残留调用（Grep 核验），保持「唯一公式来源」。

### Phase 3：拖拽、持久化与布局

**具体代码改动**
1. **Migration 21**（`main/database/migrations.ts` 追加，不改已发布版本）：
   ```sql
   ALTER TABLE canvas_nodes ADD COLUMN is_position_manual INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE canvas_journey_placements ADD COLUMN is_position_manual INTEGER NOT NULL DEFAULT 0;
   ```
   `schema.ts` 同步两列；契约 `canvas.ts` / `agent-journey.ts` 增加 `isPositionManual?: boolean`（可选默认 false，兼容旧 IPC 载荷）。
2. **仓储写入语义**：`moveNode` 标 manual=1；新增 `moveNodesWithLayoutSource`（自动写 manual=0）；`moveJourneyGroup` / `moveJourneyEvent` 增 `manual` 参数；`placeJourney` 初始化 0；同步应用远端位置变更时按 `origin_device_id` 保守标 manual=1。
3. **独立移植 `eventLocalToCanvasAbsolute`**（从 promo 分支 cherry-pick 逻辑，核验与 `main` 的 `JourneyGroupShape.tsx:523` 差异并补单测）。
4. **统一实时拖拽**：扩展 `canvas-live-drag.ts` key 空间（`node:<id>` / `journey:<id>` / `journey-event:<id>`）；`JourneyGroupShape` 的 Group 与 `EventNodeShape` 补 `onDragMove`；`CanvasPage` 接入 rAF 临时坐标与 dragend 单次提交，失败回滚。
5. **软吸附与局部避让**：`shared/domain/canvas-snap.ts` 纯函数（边缘/中心线 10px 内提示、不强制网格）；drop 时仅对直接重叠邻居做有界位移。
6. **布局算法**：新增 `shared/domain/canvas-graph-layout.ts`（§三复杂度受控算法 + pinned 锚点 + 便签/笔迹静态占用）；`journey-layout.ts` 增强真实边分层与回边惩罚，保留 `sequence` 主序。
7. **HUD 入口与确认弹层**：`CanvasPage.tsx` 的 `canvas-hud` 增加紧凑折叠菜单（「自动整理」「恢复自动布局」，「适配画布」沿用现有按钮）；`zh-CN/canvas.ts` / `en-US/canvas.ts` 增文案；确认弹层列出将被重定位的节点数、保持原位的内容清单、一步撤销说明；保存 `before/after` 快照实现会话内撤销。

**预计修改文件**
`migrations.ts`、`schema.ts`、`contracts/entities/canvas.ts`、`contracts/entities/agent-journey.ts`、`repositories/canvas.ts`、`repositories/canvas-journey.ts`、`shared/domain/journey-layout.ts`、`shared/domain/canvas-graph-layout.ts`（新增）、`shared/domain/canvas-snap.ts`（新增）、`canvas-live-drag.ts`、`JourneyGroupShape.tsx`、`CanvasPage.tsx`、`i18n/messages/{zh-CN,en-US}/canvas.ts`、`renderer/src/styles/app.css`、对应单元/集成/E2E 测试。

**验收标准**
- Migration 20→21 幂等、重复执行不报错；旧数据默认 `manual=0`；
- 手动拖拽后重启应用，pinned 集合正确恢复；自动整理不移动 pinned 节点；恢复自动布局要求二次确认且只动布局节点，便签/笔迹/边/备注/记录/事件原始数据逐项校验不变；撤销恢复重排前坐标；
- Journey 事件拖拽绝对坐标正确（含 `eventLocalToCanvasAbsolute` 回归）；
- 150 节点 / 1300 连线布局计算预算单测通过（记录实测耗时），确定性输出一致。

### Phase 4：业务接入

**具体代码改动**
1. `CanvasEdgesLayer`：切换共享几何内核；**无向无箭头**；选中/悬停高亮 + 关系标签策略 + 锚点微提示；邻接索引 `Map<nodeId, edgeIds[]>` + 几何缓存 + 视口裁剪，拖拽仅重算受影响边。
2. `CanvasLinkLayer`：拖拽预览改用同一三次贝塞尔内核；目标锚点按接近方向判定，不再固定左侧。
3. `JourneyGroupShape`：三类 connector（`renderSequenceFlow` / `renderBusinessEdges` / `renderRecordLinks`）全部接入共享几何内核，保留真实方向、三色与 `dashFor` 线型、标签语义；回边走外侧通道，移除固定 `index * 11` 的线性膨胀通道。
4. `CanvasNodeShape` / `EventNodeShape`：统一圆角/边框/阴影/内边距/选中与 Hover 规范；接入 `onDragMove`。
5. `runArrangeTransition`：经 `liveDrag` 统一过渡，不引入全页 setState。

**预计修改文件**
`CanvasPage.tsx`、`JourneyGroupShape.tsx`、`renderer/src/styles/app.css`、相关视觉 E2E 与单测。

**验收标准**
- 知识关联边确认**无箭头**；Journey 三类线箭头方向与真实数据逐条一致（sequence 旧→新、业务 from→to、记录 event→record）；
- 拖动节点时连线实时贴合边缘、无断线、无箭头跳动；节点重叠、单点多出边、多节点汇聚视觉可读；
- 浅/深主题截图对比无对比度缺陷。

### Phase 5：验收

**范围**
- 16 项回归矩阵：初次加载、少量/大量节点、单节点多出边、多节点汇聚、多分支、节点重叠、连线交叉、拖动节点、拖动后刷新、放大缩小、画布平移、选中与关系高亮、自动整理、恢复自动布局、原始数据与关系完整性、撤销。
- 真实 Electron 界面截图（浅/深主题 + 关键状态），Journey 与 Canvas 分别验收。
- §四性能压测并输出实测报告（FPS、帧时间、重算次数、Layer 重绘、主线程、IPC、缩放平移）。

**验收标准**
- 16 项矩阵逐项有截图/断言证据；
- 性能报告含真实测量值，55 FPS 为目标；未达标则记为未通过并回流 Phase 4 优化；
- 原始数据与关系完整性与改造前一致（节点、边、事件、sequence、便签、笔迹、备注零丢失）。

---

## 六、数据兼容与回滚策略

| 维度 | 策略 |
|---|---|
| 数据库 | Migration 21 仅追加带默认值的列，不改现有列、不回填、不改 `canvas_edges` / `agent_journey_edges` / `journey_record_links` / `canvas_notes` / `canvas_strokes` |
| 跨端兼容 | iOS / Android 无对应列，按 migration 19 先例忽略未知列；旧端位置同步按 `origin_device_id` 保守标为手动，不覆盖用户编辑 |
| 同步协议 | `change_log` 写入格式不变，不新增 `payload` 语义，不影响 Cloud / 多端同步 |
| 回滚 | 代码回滚到 `d3c478b5` 即恢复旧渲染与布局；Migration 21 新增列对旧代码无害（需写一条「21→旧代码启动 + 读写」兼容测试）；不自动执行删列 DDL |
| 关系语义保护 | 全程禁止新增/删除/改写 `agent_journey_edges`、`journey_record_links`、`sequence` 与 `canvas_edges` 的关系记录；自动布局只修改世界坐标列与 `is_position_manual` |
