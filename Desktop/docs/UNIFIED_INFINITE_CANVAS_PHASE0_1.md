# BrewPhase 全画布无限画布与连线系统升级 — Phase 0 架构审查 + Phase 1 设计方案

> 本轮严格限定在 **Phase 0（架构审查）与 Phase 1（设计方案）**。未修改任何代码、未安装依赖、未改数据库结构、未改原始事件关系、未改 main、未合并、未发布、未提交或推送。

## 0. 本轮 Git 基线与工作区保护

| 项 | 结果 |
|---|---|
| 新分支 | `feat/unified-infinite-canvas`（基于 `main` 创建并检出） |
| 基线 HEAD | `d3c478b5`（`origin/main` 与本地 `main` 一致；`git fetch origin main` 已确认远端最新为 `d3c478b5`） |
| 原分支 | `promo/mcp-directory-submission`（`3b46a16c`，与 `main` 分叉，含 Journey 事件拖拽绝对坐标修复与 P6 证据面板删改，未污染本分支） |
| 未提交修改保护 | 仓库原有唯一未跟踪文件 `BrewPhase_TEST_INTEGRATION_REPORT_20261218.md` 原样保留，未 add / 未提交 / 未删除 |
| 提交与推送 | 无（本轮禁止） |

**基线选择说明**：`main` 是唯一同时包含 P6 Canvas 证据整合与最新产品能力的分支，因此以 `main` 为基线；`promo/mcp-directory-submission` 上的 `eventLocalToCanvasAbsolute` 坐标修复属于本升级 Phase 3 的必要修复项，已在 §0.5 P1-6 单独登记，届时独立移植，而不是把整条 promo 分支的删改带进来。

---

# Phase 0：架构审查

## 0.1 全画布清单

| # | 画布 / 组件 | 位置 | 渲染方式 | 节点 | 连线 | 本次范围 |
|---|---|---|---|---|---|---|
| 1 | **Desktop Canvas Workspace** | `Desktop/src/renderer/src/features/canvas/CanvasPage.tsx`（3811 行） | `react-konva` 10.9 + `konva` 10.9，单个 `<Stage>` 多 `<Layer>` | Record 卡、便签、手绘笔迹、Journey 分组 | **两套独立连线系统**：`CanvasEdgesLayer`（`canvas_edges`）+ `JourneyGroupShape` 内三类连接 | 主改造对象 |
| 2 | **Desktop Journey Group** | `Desktop/src/renderer/src/features/canvas/JourneyGroupShape.tsx`（1259 行） | 同 Stage 内的 `<Group>`，含 `Connector` 折线 + 箭头 + 标签 | 事件卡（9 类事件字形、6 种状态） | 时间顺序线、业务关系线、跨记录关系线 | 主改造对象 |
| 3 | **Desktop Canvas Gallery / 缩略图** | `CanvasPage.tsx`（Gallery 视图）、`CanvasThumbnail.tsx`、`canvas-thumbnail-model.ts` | DOM + Konva 缩略图 | 只读投影 | 不渲染连线 | 仅同步视觉语言，非交互画布 |
| 4 | **iOS Canvas Workspace** | `BrewPhase/Features/Canvas/CanvasWorkspaceView.swift`（`CanvasNodeCard.swift`、`CanvasPlacement.swift` 等） | SwiftUI | Record 节点、点阵背景、拖拽/缩放/适配、视口裁剪 | **无连线渲染**，代码中无 `canvasEdge` 消费 | 保持独立；约定统一视觉参数与坐标语义 |
| 5 | **Android Canvas Workspace** | `Android/.../feature/canvas/CanvasScreens.kt` | Jetpack Compose | Record 节点、平移/缩放/适配、拖拽 | **无连线渲染** | 保持独立 |
| 6 | 其他图形绘制 | `FlavorWindowCard.swift`、`BeanStack.swift`、`WebCardShelf.tsx`、`EventGlyph.tsx`、`roundtable-layout-manager.ts`、`browser-layout.ts` | SwiftUI Path / SVG / 窗口布局 | 非节点关系画布（风味雷达、窗口/分栏排版） | 无 | **排除**，不属于节点连线画布 |

**结论**：产品内真正存在「节点 + 连线」的交互画布只有 Desktop 的 Canvas Workspace（Journey 是嵌入同一块画布的分组，不是独立页面）。iOS/Android 为节点-only 自由画布，共享世界坐标与 SQLite 同步，但不消费 `canvas_edges`。因此「统一无限画布」的落地主战场是 Desktop 的 Konva Stage，跨端只统一设计语言与坐标契约，不强行把连线系统移植到移动端。

## 0.2 现有技术架构

### 坐标与视口（唯一来源）
- `Desktop/src/shared/contracts/entities/canvas.ts:4-5, 124-161`：节点只存**世界坐标**与引用；`worldToScreen` / `screenToWorld` / `zoomAt` / `CANVAS_LIMITS = { minScale: 0.2, maxScale: 3, defaultNodeWidth: 240, defaultNodeHeight: 180 }`。
- 缩放只发生在 `<Stage scaleX/scaleY/x/y>`（`CanvasPage.tsx:1237-1243`），世界坐标几何与缩放解耦。
- 滚轮：`ctrlKey` 缩放（`zoomAt`，指针为不动点），否则平移（`CanvasPage.tsx:1244-1260`）；HUD 提供 −/读数/+/适配/100%（`CanvasPage.tsx:1720-1755`）；快捷键 `v/h/p/e/n/0/1/Escape` + Space 临时抓手（`CanvasPage.tsx:761-806`）。

### Layer 叠放顺序（`CanvasPage.tsx:1341-1663`）
1. `DotGrid`（`listening={false}`）：双层点阵，屏幕点距钳在 18–40px，每 5 格一个较淡大点（`CanvasPage.tsx:3401-3444`）。
2. 手绘笔迹与草稿 `Line`。
3. `CanvasEdgesLayer`：`canvas_edges` 关联边，画在节点下方。
4. Record 节点 `CanvasNodeShape` + 便签 `NoteShape` + `JourneyGroupShape`（同一层共存）。
5. `CanvasLinkLayer`（最上层）：悬停/选中节点的四边锚点、拖拽虚线预览、目标高亮框。

### 数据与持久化
| 表 / 契约 | 内容 | 方向性 |
|---|---|---|
| `canvas_nodes`（`schema.ts:250`） | `position_x/y`、`width/height`、`z_index`、`annotation` | 无 |
| `canvas_edges`（`schema.ts:325`，`repositories/canvas-edge.ts`） | `from_node_id`、`to_node_id`、`relationship_type`；`canonicalPair` 字典序规范化，同画布同对节点唯一 | **无向**（`from <= to`），无 direction 列 |
| `canvas_journey_placements`（`schema.ts:1008`） | 分组行（`event_id = null`）与事件行均存**画布绝对坐标** | 无 |
| `agent_journey_edges`（`agent-journey.ts:510`） | `from_event_id`、`to_event_id`、`relationship_type` | **有向**，真实 Agent 执行关系 |
| `journey_record_links`（`agent-journey.ts:532`） | `event_id`、`record_id`、`relationship_type` | **有向**，用户建立 |

### 纯函数与性能基础设施
- `shared/domain/canvas-edge-geometry.ts`：`getCanvasEdgeGeometry` 是**二次贝塞尔中心→中心 + 法线抬升**（`MAX_BOW=48`、`BOW_RATIO=0.18`），输出 `from/to/control/label/length`；`pointOnQuadratic` 供脉冲与 E2E 采样共用。
- `shared/domain/placement.ts`：`nextNodeOrigin`、`intersects`、`contentBounds`、`fitViewport` 唯一来源。
- `shared/domain/canvas-arrange.ts`：MCP `arrange_canvas_nodes` 的分组网格布局（3 列、组间距 96）。
- `shared/domain/journey-layout.ts`：`layoutJourneyEvents` 按 `sequence` 排主序（5 列折行，`JOURNEY_NODE_SIZE=264×160`，`JOURNEY_GAP=76×56`），仅对非相邻 `branch_from / revises / retries` 计算分叉深度。
- `canvas-live-drag.ts`：`LiveDragStore`，rAF 合并高频拖拽写入，`useSyncExternalStore` 订阅；`CanvasEdgesLayer` 订阅全局快照，`CanvasNodeShape` 按节点订阅（供 AI 布局过渡逐帧更新）。
- `canvas-edge-pulse.ts`：`EdgePulseStore`，页面级 `subscribe`（仅开始/结束）与帧级 `subscribeFrame`（仅连线层）双通道；900ms 双向脉冲，支持 `prefers-reduced-motion` 静态降级；无活动脉冲时零 RAF。
- 布局过渡：`CanvasPage.tsx:358-401` `runArrangeTransition`，350–600ms easeInOut，通过 `liveDrag` 逐帧驱动。

## 0.3 两套连线系统逐项对照（核心诊断）

| 维度 | A. `CanvasEdgesLayer`（Records 知识关联） | B. `JourneyGroupShape`（Journey 执行图） |
|---|---|---|
| 来源 | `canvas_edges`（规范化**无向**边） | ① `sequence`（纯展示不入库）② `agent_journey_edges`（有向）③ `journey_record_links`（有向） |
| 曲线 | 二次贝塞尔中心→中心，等值转三次（`CanvasPage.tsx:3501-3504`） | 正交折线（`renderSequenceFlow` 980 / `renderBusinessEdges` 1048 / `renderRecordLinks` 1155） |
| 锚点 | **节点中心**，靠下层遮挡伪装成边缘出线 | 固定右/左/底边中点；跨列走 `JOURNEY_GAP_X/2` 列间隙 + 底部通道 |
| 箭头 | **无** | 3 点实心三角，方向写死（顺序向右、业务边按 from→to、跨记录向右，`arrowHead` 240） |
| 标签 | **每条边都显示**，宽度按 `label.length * 9 + 16` 粗估 | 业务边、跨记录边显示；`estimateWidth` 中日韩全角估算 |
| 多选/高亮 | 点线选中，`selectedEdgeId` 改色加粗，标签旁 ✕ / Delete 删除 | 无独立边选中态 |
| 拖拽跟随 | Record 节点经 `liveDrag` **逐帧跟随** | Group 与 Event 节点**仅 `onDragEnd` 重算**，拖动中连线不跟随 |
| 视觉语义 | 低对比度 `colors.roast` / 选中 `colors.espresso` | 三色三型：`connectorSequence` / `connectorEdge`（含 `dashFor` 线型）/ `connectorRecord` |

### 0.4 连线问题分析（按严重度）

| 级别 | 问题 | 证据 |
|---|---|---|
| **P0-1** | **知识关联边无箭头，且数据本身无方向**：`canonicalPair` 把两端按 UUID 字典序规范化，渲染层又从中心画线，方向完全不可读。 | `repositories/canvas-edge.ts:33-36`、`CanvasPage.tsx:3483-3529` |
| **P0-2** | **中心锚点违反「连线连接节点边缘、不穿过中心」**：靠图层遮挡只能掩盖直线段，无法处理多条边汇聚、重叠节点、锚点分配与箭头落点。 | `canvas-edge-geometry.ts:46-53` |
| **P0-3** | **固定弧度不是动态三阶 Bezier**：`MAX_BOW=48` 封顶，只看中心距离，不考虑起终点相对方向、相邻连接数、节点尺寸；同节点多出边全部挤在同一中心线上。 | `canvas-edge-geometry.ts:33-62` |
| **P0-4** | **Journey 拖拽时连线滞后**：`EventNodeShape` 只有 `onDragEnd`（`JourneyGroupShape.tsx:806`），`JourneyGroupShape` 的 Group 也只有 `onDragEnd`（:464），没有 `onDragMove` / `liveDrag` 通道。 | `JourneyGroupShape.tsx:464, 806` |
| **P1-1** | **Journey 正交折线的固定通道会随边数线性膨胀**：`laneBase + index * 11`、`outsideX + index * 6`，线多时分组盒不断长高、折角生硬；跨记录连线固定指向左侧 `dir: 'right'`，目标在右侧时方向不自然。 | `JourneyGroupShape.tsx:1097, 1197-1208` |
| **P1-2** | **所有知识关联边都显示标签**，节点/边密集时标签互相压盖；`CanvasLinkLayer` 拖拽预览是直线虚线，与正式曲线不一致。 | `CanvasPage.tsx:3497-3563, 3670-3679` |
| **P1-3** | **主分支存在 Journey 事件拖拽坐标缺陷**：`main` 上 `JourneyGroupShape.tsx:523` 直接把 Konva 局部坐标传给 `onEventMoved`，但 `canvas_journey_placements` 存绝对坐标，重渲染时二次减 origin 会跳位；`promo` 分支已用 `eventLocalToCanvasAbsolute` 修复，需独立移植。 | `journey-layout.ts:198-213`（promo）、`JourneyGroupShape.tsx:523`（main） |
| **P2-1** | 连线层每帧重建 `Map` 并全量重算所有边（`CanvasPage.tsx:3468, 3476`），无邻接索引与路径缓存；DotGrid 每帧遍历视口内所有点；无视口裁剪。 | `CanvasPage.tsx:3401-3444, 3468-3621` |

## 0.5 布局问题分析

| 画布 | 现有算法 | 优点 | 不足 |
|---|---|---|---|
| **Journey** | `layoutJourneyEvents`：按 `sequence` 升序 → 5 列折行；仅对非相邻 `branch_from/revises/retries` 加下沉深度；`nextNodeOrigin` 避让放置分组 | 确定性、不虚构因果、不靠空间位置推断关系、重开不跳位 | 不是真正的分层有向图布局；回边/跨列全靠底部通道绕行；事件手工摆放后无「恢复自动布局」入口 |
| **Canvas** | `arrangeGroups`（MCP 语义分组网格）+ `nextNodeOrigin` 逐行避让 | 确定性、分组语义清晰、未入组节点不动 | **完全不读取 `canvas_edges`**，关系网络不参与布局；用户侧无可见「自动整理」按钮，仅 MCP 可触发；无「恢复默认布局」 |

**位置持久化现状**：`canvas_nodes`、`canvas_journey_placements`、`canvas_notes` 均已持久化世界坐标；`CanvasViewport` 明确不落库（契约注释 `canvas.ts:123`）。自动布局目前直接覆盖位置，没有「手动位置优先」的显式机制。

## 0.6 能力划分：共享 vs 必须独立

### 可共享（建议收口到 `Desktop/src/shared/domain/` 纯函数 + `renderer/src/features/canvas/` 公共基础设施）
1. **统一连接几何内核**：节点盒 → 四边锚点分配 → 动态三阶 Bezier 控制点 → 标签点 `B(0.5)` → 箭头切线 `B'(1)` → 曲线采样 `pointOnCubic`（供脉冲与 E2E 共用）。
2. **统一视觉 token 与规范常量**：圆角/描边/阴影/字号/线宽/箭头尺寸/间距，全部通过 `shared/tokens.ts` 映射 CSS 变量，深浅色自动跟随。
3. **统一实时拖拽通道**：扩展 `liveDrag` 以覆盖 Record 节点、Journey 分组、Journey 事件（三类 key 隔离）。
4. **统一空间工具**：`placement.ts` 的 `fitViewport / contentBounds / nextNodeOrigin`、软吸附计算、视口裁剪判定。
5. **统一工具栏/HUD 行为**：缩放、适配、定位选中、自动整理、恢复自动布局的交互契约与快捷键约定。

### 必须保持独立（禁止为抽象而合并）
1. **关系语义与边数据源**：`sequence`（时间引导，不落库） / `agent_journey_edges`（执行因果） / `journey_record_links`（事件→记录） / `canvas_edges`（知识关联）四类永不互转、不凭空补边。
2. **布局策略**：Journey 以真实时间主序 + 真实边分层；Canvas 以真实知识关联 + 用户手动组织为主，绝不时间线化。
3. **持久化路径**：三张表各自独立，本轮不改表结构、不改原始事件关系。
4. **Journey Group 容器几何**：`JOURNEY_GROUP_PADDING`、折叠态、标题条与通道预留，与独立卡片盒不同。
5. **节点卡面渲染**：`MediaCover` / `LinkCardBody` / `TextCardBody` / `EventNodeShape` 各自业务字段与字形，只统一外壳规范。
6. **选中与交互模型**：Record 边可选中删除；Journey 三类线为只读投影，交互入口在 Inspector。

## 0.7 架构适配性结论

**现有架构适合渐进式统一，但不适合一刀切重构成单一画布抽象。** 理由：
- 同一 `<Stage>` 已统一世界坐标、视口变换、主题令牌与实时拖拽基础设施，共享几何内核的落地成本低；
- 但两套连线在**语义、方向性、可交互性、持久化**上根本不同（`canvas_edges` 无向可选中 vs Journey 三类有向只读投影），强行合并成一套「通用 Graph 组件」必然导致语义漂移或伪造关系；
- 因此采用 **「一个纯函数几何内核 + 三层业务渲染入口 + 两套独立布局策略」** 的兼容方案，Phase 2–4 逐层替换绘制，不引入新图形库。

**LibTV 参照事实**（外部公开资料，用于设定目标而非照搬实现）：LibTV 使用 React Flow / xyflow 节点流，节点左右 Handle（左入右出），连线可标「首帧/尾帧」，提供左下角「整理画布」（`Shift+Option+F`），公开只读画布观察到 149 节点 / 1281 连线。这支撑了本方案的「左→右主方向、锚点槽分配、一键整理、千级连线性能目标」。

---

# Phase 1：统一画布设计方案

## 1.1 节点视觉规范

全部色值经 `shared/tokens.ts` 读取 `app.css` 变量，不写死颜色；仅几何与层级常量收口到设计模块。

| 属性 | Record 卡 | Journey 事件卡 | Journey 分组容器 | 备注 |
|---|---|---|---|---|
| 圆角 | `14`（现 `CanvasNodeShape.tsx:2744`） | `11`（现 `EventNodeShape.tsx:817`） | `14`（现托盘圆角） | 保持业务区分，统一「柔和圆角」语言 |
| 边框 | 1px `hairline` / 选中 1.5px `espresso` | 1px `eventBorder` / hover `latte` / 选中 1.5px `espresso` | 1px `hairline` | 选中态唯一用 `espresso`，`sage` 留给业务状态 |
| 阴影 | `shadowOpacity` 0.08 / 选中 0.16 | 同左 | 轻凹陷 | 深浅色共用 `colors.ink` |
| 内边距 | 13px（卡面内排版） | 13px（`pad=13`） | `JOURNEY_GROUP_PADDING = {70,18,18,18}` | 唯一来源，避免装窗切掉标题条 |
| 标题层级 | 标题 2 行 / 摘要 3 行 / 来源 Chip | 序号+类型字形 / 标题 2 行 / 摘要 3 行 / 状态 Chip + 时间 | 标题条 58px + 元信息 | 沿用现有层级，不增密度 |
| 图标尺寸 | 载体字形 16×16 | `glyphSize=22` 框 + 16×16 描边路径 | 分组字形 | Konva 无 DOM 图标，统一描边笔画粗细 |
| 状态标识 | 播放角标 / 备注 | 6 种状态色 Chip | Journey 状态 Chip | 颜色非唯一识别依据 |
| Hover | 四边连线锚点显现 | `latte` 描边 | 标题条微亮 | 统一 150ms 过渡 |

**间距策略**：
- Canvas：节点最小视觉间距 24–32px（现 `GROUP_GAP=16`、`PLACEMENT.gap=16` 偏紧，建议提升到 `24`，`PLACEMENT.step=24` 保持）；组间带间距 96px 保留。
- Journey：保持 `JOURNEY_GAP={x:76,y:56}`——列间隙容纳关系标签与曲线通道，行间隙容纳分叉与底部回环道，不压缩。
- 空间层级：分组托盘 > 主执行路径/主连通分量 > 分支/弱关联，通过间距与线型而非高饱和色表达。

## 1.2 连接线视觉规范

| 属性 | 默认值 | 说明 |
|---|---|---|
| 普通线宽 | `1.6px`（世界坐标） | 落在建议 1.5–2px 区间 |
| 选中线宽 | `2.2px` | 落在 2–2.5px 区间；仅 `canvas_edges` 可选中 |
| 默认颜色 | 新增 `--connector-neutral`（浅色源于 `hairline-strong` 压深一档，深色源于 `hairline-strong` 提亮），低对比度中性色 | 与现有 `roast/espresso` 语义色解耦 |
| Journey 三类色 | 沿用 `--connector-sequence` / `--connector-edge` / `--connector-record` | 三类关系绝不混色 |
| 活跃连接 | 仅 `edge_created / edge_removed` 期间 900ms 脉冲；`--connector-active` 取克制语义强调色 | 空闲零动画，保留 `prefers-reduced-motion` 静态降级 |
| 箭头 | 实心小三角，底边 6.5、翼宽 3.9（世界坐标），距目标边缘留 3px 间隙 | 缩放时屏幕补偿 `clamp(0.85, 1.3, 1/scale)` |
| 过渡 | 选中/高亮 120–150ms 平滑 | 拖拽期禁 CSS 过渡，保证零滞后 |
| 动画 | 仅真实活动脉冲 + 自动布局过渡 tween | 不新增常驻动画 |

**关系标签策略**（全部来自真实 `relationshipType`，不凭空创造）：
- Journey 业务边（`depends_on / branch_from / revises / retries`）与跨记录关系（`references / supports / produces / validates / related_to`）：保留显示，沿用 `dashFor` 线型区分，标签置于 `B(0.5)` 并做轻量碰撞避让。
- Canvas `canvas_edges`（`same-source / references / same-topic / same-project / related` 等）：**默认不全部显示**；仅当选中该边、悬停该边、或边为显式语义类型（`references / supports / produces / validates`）且世界长度 ≥ 140px 时显示；标签宽按 `estimateWidth` 精确估算（中日韩全角 1em），避免 `label.length * 9` 对中文过宽。
- 时间顺序线：不显示标签（语义已在图例说明）。

## 1.3 锚点、方向与动态三阶 Bezier 方案

### 锚点模型
每个节点暴露 4 个侧边中点锚点：`top / right / bottom / left`，法线向外。
1. **主方向判定**：以两端中心差 `(dx, dy)` 与节点尺寸决定主轴；`|dx| ≥ k·|dy|`（建议 `k=1.1`）时右/左，否则下/上。目标在右 → 源 `right`、目标 `left`；在左 → 反向；上方/下方 → `top/bottom`。
2. **同侧槽位分配**：把同一节点同一侧的所有连接按「对端中心沿该侧切线的投影」排序，第 `i` 个槽位沿切线偏移 `(i - (n-1)/2) * SLOT_PITCH`（建议 `SLOT_PITCH=14`），并钳制在 `[16, size-16]` 内，避免挤在同一个点与越出圆角。
3. **回边识别**：若目标位于源后方（如 `branch_from`、`retries` 的非相邻边），锚点改选 `bottom→bottom` 或 `top→top` 并走外侧通道，避免反向短距离回折穿过节点。

### 方向规则（已按产品决策修订）
> **修订（见 `UNIFIED_INFINITE_CANVAS_IMPLEMENTATION_PLAN.md` 第一节）**：以下 UUID 字典序显示方向方案**已被否决、不实施**。

- **`canvas_edges` 无向**：默认绘制**无箭头**平滑曲线；选中、悬停时通过高亮、关系标签和锚点表达交互状态；不改变数据语义和数据库结构。
- **Journey 三类线严格保持真实语义方向**：时间顺序旧→新；业务边 `from_event_id → to_event_id`；跨记录 `event_id → record_id`。不为视觉便利颠倒箭头。

### 动态三阶 Bezier 公式
```
P0 = sourceAnchorPoint,  N0 = sourceSideOutwardNormal
P3 = targetAnchorPoint,  N3 = targetSideOutwardNormal
d  = |P3 - P0|
h0 = clamp(H_MIN, H_MAX, d * ratio0(nodeSize, dx, dy, neighborCount))
h3 = clamp(H_MIN, H_MAX, d * ratio3(nodeSize, dx, dy, neighborCount))
P1 = P0 + N0 * h0
P2 = P3 + N3 * h3
B(t)  = (1-t)^3 P0 + 3(1-t)^2 t P1 + 3(1-t) t^2 P2 + t^3 P3
B'(t) = 3(1-t)^2 (P1-P0) + 6(1-t)t (P2-P1) + 3t^2 (P3-P2)
```
- `H_MIN=24`、`H_MAX=min(220, 0.45*d)`；`ratio` 随水平/垂直距离比、节点短边尺寸、同侧连接数平滑调整（同侧连接多时缩短把手以减少缠绕）。
- 回边采用两段三次曲线（出边通道 → 入边通道），中点作为标签锚点，保证无突然折角且不与主流程混淆。
- 标签点 `B(0.5)`；箭头点 `B(1) - normalize(B'(1)) * 3`，方向与 `B'(1)` 完全一致，垂直指向目标节点边缘，不遮挡节点、不反向。

### 交叉与重叠处理（优先级）
1. 同侧锚点槽分配（解决多出边/多入边堆叠）；
2. 动态把手长度 + 回边外侧通道（解决穿越节点与回流混淆）；
3. 绘制顺序：主流程/短边优先，长回边在后；
4. 交叉惩罚：布局阶段加入「边穿过无关节点盒」与「边交叉数」惩罚项（见 §1.6）；
5. 交叉处不加圆点、不加节点式标记，配合线型/色彩区分，避免误认为连接点。

## 1.4 拖拽交互与局部整理

| 阶段 | 方案 |
|---|---|
| 按下 | 节点进入选中态；`onDragStart` 即写入 `liveDrag`，确保零位移拖拽也对齐真实起点 |
| 移动 | `onDragMove` 写 rAF 合并的临时世界坐标；只重绘受影响节点及关联连线；端点始终贴合边缘；Journey 事件/分组也接入同一通道（补 `onDragMove`） |
| 接近 | 当节点边缘与邻近节点边缘/中心线距离 ≤ 10px 时显示轻量吸附参考线；**不强制网格吸附**，不限制自由摆放 |
| 松开 | 一次性提交 `api.canvas.moveNode` / `moveJourney` / `moveJourneyEvent` 落库；失败回滚；仅在发生实际重叠时做**局部** neighbor 避让（限制最大位移），不触发整画布跳动 |
| 持久化 | 刷新/重进按数据库坐标恢复；自动布局不覆盖手动位置；工具栏提供「自动整理」与「恢复自动布局」显式入口 |
| 修复项 | 移植 `eventLocalToCanvasAbsolute`（`journey-layout.ts`），修正 Group 内事件拖拽局部→绝对坐标换算 |

## 1.5 自动布局与算法评估

| 方案 | 复杂度 | 性能 | 依赖体积 | 规模适应 | 与现有架构兼容 | 结论 |
|---|---|---|---|---|---|---|
| **Dagre** | 中（分层+交叉最小化） | 百节点毫秒级 | 新增依赖 + graphlib 等传递依赖 | 适合 DAG，不适合含环知识网 | 需把 Konva 世界坐标映射到 dagre 图，且需处理手动位置/分组盒 | **不引入** |
| **ELK** | 高（正交/分层/力导向多算法） | 强，但配置复杂 | 大（WASM/JS 包） | 千级节点强 | 完全新布局模型，与确定性纯函数+测试体系冲突 | **不引入** |
| **现有算法** | 低 | 极快、确定性 | 0 | 分组网格/序列折行表现好，但不读关系边 | 已与 DB、MCP、E2E 深度耦合 | **保留并扩展** |
| **自定义轻量布局** | 中 | 可控，可按需分青分量计算 | 0 | 通过分青分量 + 局部松弛适配百～千节点 | 纯函数，直接复用既有坐标/持久化/测试链路 | **采用** |

**Journey 策略（有向事件图）**：
- 主轴仍是 `sequence` 时间顺序（真实执行顺序，不靠空间推断因果），列号与行带规则保持确定性；
- 用真实 `agent_journey_edges` 计算分叉深度与层内次序：`depends_on` 留主干、`branch_from / revises / retries` 下沉分叉，非相邻回边进入外侧通道并计数交叉惩罚；
- 不虚构任何事件连接，时间顺序线仅作展示引导；
- 手工拖动后的事件位置按绝对坐标持久化，只有点击「恢复自动布局」才用 `layoutJourneyEvents` 重算。

**Canvas 策略（知识关系网络）**：
- 新增纯函数 `layoutCanvasGraph(nodes, edges, pinnedNodeIds)`：
  1. 按 `canvas_edges` 求连通分量，分量间用 `nextNodeOrigin` 避让排布；
  2. 分量内按度数/关系类型确定锚点，做轻量分层/辐射初始布局；
  3. 20–40 次迭代的力导向松弛（斥力 + 弹簧 + 碰撞消解 + **边穿越节点盒惩罚** + 交叉惩罚）；
  4. `pinnedNodeIds`（用户手动拖过的节点）作为固定锚点参与，不被无条件移动；
- 与现有 `arrangeGroups` 并存：MCP 语义分组仍走 `canvas-arrange.ts`，用户「自动整理」在两者间按是否存在语义分组选择入口，避免破坏既有 MCP 契约与测试。

## 1.6 位置持久化方案

| 对象 | 存储 | 手写位置保护 | 恢复入口 |
|---|---|---|---|
| Record 节点 | `canvas_nodes.position_x/y` | `dragend` 直接提交；自动整理只移动未固定节点 | 「自动整理布局」/「恢复自动布局」 |
| Journey 分组 | `canvas_journey_placements`（`event_id=null`） | 分组整体拖拽持久化 | 同上 |
| Journey 事件 | `canvas_journey_placements`（`event_id!=null`，绝对坐标） | 事件拖拽持久化；需修正坐标换算 | 「恢复自动布局」重算 `layoutJourneyEvents` |
| 便签 / 笔迹 | `canvas_notes` / `canvas_strokes` | 原位保留，参与避让 | 不参与自动重排 |
| 视口 | 不落库（契约规定） | 用户调整后自动装窗不再覆盖（`fitMeta.userAdjusted`） | HUD「适配」/「100%」 |

> 说明：原方案假定不新增字段，经 A 项核查后**已修订为 Migration 21 最小化加列**（`is_position_manual`），详见 `UNIFIED_INFINITE_CANVAS_IMPLEMENTATION_PLAN.md` 第二节。

## 1.7 性能方案

**现状瓶颈**：`CanvasEdgesLayer` 每帧对所有边全量调用 `getCanvasEdgeGeometry` 并重建 `Map`（`O(E)`），无邻接索引；`DotGrid` 每帧遍历所有可见点；`JourneyGroupShape` 无局部 memo；无视口裁剪。

**Phase 2–4 优化**：
1. **邻接索引**：按 `nodeId -> edgeIds[]` 预建索引，拖拽时用 `liveDrag` 的 `changed` 集合只重算受影响边；其余边复用缓存几何（键 = 两端盒 + 锚点槽位版本号）。
2. **分层订阅最小化**：`liveDrag` 全局快照通知只触发 `CanvasEdgesLayer` + 受影响节点；Journey 事件拖拽同样走该通道，不触发 `CanvasPage` 整页 setState。
3. **视口裁剪**：对超出扩展视口（viewport 外扩 200px）的边与节点跳过绘制；`DotGrid` 保持密度钳制但避免重复 `beginPath`。
4. **Konva 绘制开销**：装饰元素统一 `listening={false}`、`perfectDrawEnabled={false}`；拖拽期间 `batchDraw` 合并；标签宽度预计算并缓存。
5. **性能目标**：参照 LibTV 公开画布规模，以 **150 节点 / 1300 连线** 作为压测基线，拖拽与缩放维持 ≥ 55fps，拖拽中零 IPC（沿用现有 `canvas-edge-drag.e2e.spec.ts` 的 IPC 计数断言）。

## 1.8 分阶段落地与验收映射

| 阶段 | 交付 | 关键文件（预期） |
|---|---|---|
| **Phase 2 基础连接系统** | 统一几何内核、锚点槽分配、动态三次 Bezier、箭头、标签策略与主题 token | `shared/domain/canvas-edge-geometry.ts`（扩展或替换）、`shared/tokens.ts`、`styles/app.css` |
| **Phase 3 拖拽与布局** | `liveDrag` 覆盖 Journey 事件/分组，软吸附与局部避让，`layoutCanvasGraph`，Journey 分层布局增强，自动整理/恢复入口 | `canvas-live-drag.ts`、`JourneyGroupShape.tsx`、`canvas-arrange.ts`、`journey-layout.ts`、`CanvasPage.tsx` |
| **Phase 4 业务接入** | `CanvasEdgesLayer`、`CanvasLinkLayer`、Journey 三类 connector 全部接入统一内核，保留各自语义 | `CanvasPage.tsx`、`JourneyGroupShape.tsx` |
| **Phase 5 验收** | 16 项矩阵回归、真实界面截图对比、压测性能 | `tests/unit/canvas-edge-geometry.test.ts`、`tests/e2e/canvas-edge-drag.e2e.spec.ts`、`canvas-visual.e2e.spec.ts`、`journey-visual.e2e.spec.ts` |

**Phase 5 视觉验收要求**：使用 Playwright 真实 Electron 窗口，对初始加载、少量/大量节点、单节点多出边、多节点汇聚、多分支、重叠、交叉、拖拽、拖动后刷新、缩放、平移、选中高亮、自动整理、恢复布局、原始数据与关系完整性逐项截图对比；不能仅凭单元测试宣称视觉改造成功。

---

## 决策状态（已确认，详见修订计划）

四个决策点已由用户确认，以 `UNIFIED_INFINITE_CANVAS_IMPLEMENTATION_PLAN.md` 为准：
1. `canvas_edges` 无向、不显示箭头；Journey 保留真实有向关系；
2. 自动布局入口放在 Canvas HUD，区分「自动整理」「恢复自动布局」「适配画布」；
3. 恢复自动布局需二次确认，并说明影响范围、保留内容与撤销能力；
4. 基线 `origin/main` `d3c478b5`、分支 `feat/unified-infinite-canvas`，仅在核验后独立移植 `eventLocalToCanvasAbsolute`。
