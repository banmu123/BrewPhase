# BrewPhase Phase 2 前置条件关闭：C1 / C2 架构设计

> 审查日期：2026-12-23 · 分支 `feat/unified-infinite-canvas` @ `d3c478b5`（与本地 `origin/main` 一致）
> 性质：**专项架构设计与关闭审查，不修改业务代码、数据库、Migration 或用户数据；不提交、不推送**。
> 前置文档：`docs/architecture/PHASE_2_5_FINAL_GATE_REVIEW.md` §10（AD-1 / AD-2）。

---

## 1. 当前实现分析

### 1.1 Git 状态（审查前置）

| 项 | 事实 |
|---|---|
| 分支 / HEAD | `feat/unified-infinite-canvas` @ `d3c478b50092247166411dda499d80a03b710297` |
| 工作区 | 4 个未跟踪文件：`BrewPhase_TEST_INTEGRATION_REPORT_20261218.md`（用户原有）、`Desktop/docs/UNIFIED_INFINITE_CANVAS_PHASE0_1.md`、`Desktop/docs/UNIFIED_INFINITE_CANVAS_IMPLEMENTATION_PLAN.md`、`docs/architecture/PHASE_2_5_FINAL_GATE_REVIEW.md`；无已跟踪文件改动 |
| 本轮产出 | 仅新增 `docs/architecture/PHASE_2_C1_C2_ARCHITECTURE_CLOSURE.md` |

### 1.2 C1 相关真实代码清单（全量引用）

| 文件 | 角色 | 关键事实 |
|---|---|---|
| `shared/domain/canvas-edge-geometry.ts` | 唯一几何公式来源 | `CanvasEdgeNodeBox = {positionX, positionY, width, height}`；`getCanvasEdgeGeometry(from, to)` 返回 `{from, to, control, label, length}`，两端为**节点中心**，`MAX_BOW=48`、`BOW_RATIO=0.18`，中心重合返回 `null`；`pointOnQuadratic(start, control, end, t)` 为二次贝塞尔采样 |
| `renderer/src/features/canvas/CanvasPage.tsx:29,3483,3501-3529` | `CanvasEdgesLayer` | 唯一生产调用方；把二次等值转三次：`C1=P0+2/3(C-P0)`、`C2=P2+2/3(C-P2)`，交给 Konva `<Line bezier>`；无箭头；每条边总是渲染标签（宽度 `label.length*9+16`）；`byId` 每次渲染重建 |
| `renderer/src/features/canvas/canvas-edge-pulse.ts:1,223` | 脉冲光点 | `pulseDots` 调用 `pointOnQuadratic(geometry.from, geometry.control, geometry.to, t)`，双向扩散、无方向 |
| `renderer/src/features/canvas/JourneyGroupShape.tsx:240,303,980-1223` | Journey 三类连接 | **不引用** `canvas-edge-geometry.ts`；自建 `arrowHead()` 三点三角 + `Connector` 正交折线 + `pointAlong()` 折线中点标签 + `estimateWidth()` 中日韩全角估算；三类线为 `renderSequenceFlow`(980)、`renderBusinessEdges`(1048)、`renderRecordLinks`(1155) |
| `renderer/src/features/canvas/CanvasPage.tsx:3630-3703` | `CanvasLinkLayer` | 四边中点锚点 + 直线虚线预览（`points=[fromX,fromY,x,y]`），目标高亮框固定 `cornerRadius=17` |
| Unit × 3 | `canvas-edge-geometry.test.ts`、`canvas-edge-pulse.test.ts`、`canvas-activity.test.ts` | 断言中心坐标、`bow=48` 封顶、标签在二次 `t=0.5`、光点落在 `pointOnQuadratic`、端点重合返回 `null`、纯函数确定性 |
| E2E × 2 | `canvas-edge-drag.e2e.spec.ts:204`、`canvas-activity.e2e.spec.ts:196` | `curvePoint()` 用 `getCanvasEdgeGeometry` + `pointOnQuadratic` 采样世界坐标，再换算屏幕坐标点击/验证像素；**必须与渲染层公式同源** |

**C1 核心事实**：旧 API 共 2 个生产调用点 + 5 个测试调用点（3 Unit + 2 E2E），且测试断言的是「二次贝塞尔中心→中心」的具体数值。若 Phase 2 直接删除旧导出，上述 7 处同时失效。

### 1.3 C2 相关真实代码事实

| 模块 | 现状 | 缺口 |
|---|---|---|
| `canvas-live-drag.ts` | `LiveDragStore`：`snapshot`（不可变 Map）+ `pending` + `frame`（单次 rAF）+ `listeners`（全局 Set）+ `nodeListeners`（按 nodeId 的 Set）；`set/clear/clearAll/getSnapshot/subscribe/getNodeSnapshot/subscribeNode` | `CanvasEdgesLayer:3462` 订阅全局 `subscribe`，每帧通知导致整层重渲染；无 `changedNodeIds` 帧快照 |
| `CanvasEdgesLayer`（`CanvasPage.tsx:3452-3624`） | 每次渲染 `new Map(props.nodes)`（:3468），对全部 `props.edges.map`（:3476）生成 `<Group><Line/><Rect/><Text/></Group>` | 无邻接索引、无单边 memo、无视口裁剪、无几何缓存；`edgePulses.subscribeFrame` 挂在整层，脉冲期每帧重渲染全部边 |
| `CanvasPage` 节点删除（:854-870） | `removeNodeById` 只更新 `nodes`，`edges` 依赖 `api.app.onChanged('canvas')` silent 重取 | 存在瞬态：`edges` 仍含已删节点引用，当前靠 `byId.get` 为 null 跳过；索引必须从 `nodes ∩ edges` 派生以杜绝悬空 |
| `placement.ts` | `contentBounds` / `fitViewport` / `intersects` 已有 AABB 工具 | 无曲线包围盒与边裁剪函数 |

---

## 2. C1 解决方案：共享几何内核与旧 API 兼容

### 2.1 新旧 API 输入输出契约

> 本表为第一版历史对照（其中 `context?: ConnectionContext` 为历史签名）；正式契约为 §24.1（`context` 与 `mode` 必填）。

| 维度 | 旧 API（冻结兼容，Phase 2 不改） | 新 API（Phase 2 新增，Phase 4 接管渲染） |
|---|---|---|
| 输入 | `(fromNode: CanvasEdgeNodeBox, toNode: CanvasEdgeNodeBox)` | `(fromNode, toNode, context?: ConnectionContext)` |
| 锚点 | 节点**中心**（隐式、不可控） | 四边边缘锚点（显式 `sourceSide/targetSide` + 同侧槽位） |
| 曲线 | 二次贝塞尔 `from/control/to` | 三次贝塞尔 `P0/C1/C2/P3`，动态把手 |
| 输出 | `{from, to, control, label, length}` | `ConnectionGeometry`（见 §2.2） |
| 方向 | 无向、无箭头 | `mode: 'undirected' \| 'directed'`；无向 `arrow=null`，有向沿 `B'(1)` |
| 退化 | 中心重合返回 `null` | 同侧锚点重合或两端盒非法返回 `null`；不画悬空线 |
| 缩放 | 世界坐标、与缩放无关 | 同左；箭头屏幕补偿只发生在渲染层，不进入纯函数 |

### 2.2 `getConnectionGeometry` 完整接口

> ⚠️ **历史版本（第一版）**：本节代码中的 `slot`、`adjacentCount`、`slotPitch` 与固定 14 间距已被修订。正式接口以 **§24.1–§24.6** 为准；旧 API `getCanvasEdgeGeometry` / `pointOnQuadratic` 的冻结兼容策略（§2.4、§2.6）仍有效。

```ts
export type AnchorSide = 'top' | 'right' | 'bottom' | 'left'
export type ConnectionMode = 'undirected' | 'directed'
export type CanvasEdgePoint = { x: number; y: number }

export type ConnectionContext = {
  /** 无向（canvas_edges）不产生箭头；有向（Journey 三类线）产生切线箭头。 */
  mode: ConnectionMode
  /** 锚点槽位：同一节点同一侧的第 index / count 条连接（0-based）。 */
  slot?: { index: number; count: number }
  /** 同侧连接总数，用于动态缩短把手；缺省 1。 */
  adjacentCount?: number
  /** 回边/外侧通道标记（branch_from / revises / retries 非相邻边）。 */
  backEdge?: boolean
  /** 手动连线预览时强制指定锚点；缺省按相对方向自动判定。 */
  sourceSide?: AnchorSide
  targetSide?: AnchorSide
  /** 同侧槽位间距（世界坐标），缺省 14。 */
  slotPitch?: number
}

export type ConnectionArrow = {
  /** 箭头尖点 = B(1) - normalize(B'(1)) * GAP（GAP 缺省 3px，避免遮挡节点） */
  x: number
  y: number
  /** 弧度，等于 atan2(B'(1).y, B'(1).x)，保证与曲线方向一致 */
  angle: number
  /** 世界坐标基准尺寸 6.5，渲染层按缩放做 clamp(0.85,1.3,1/scale) 补偿 */
  size: number
}

export type ConnectionGeometry = {
  /** P0：源节点边缘锚点 */
  from: CanvasEdgePoint
  /** P3：目标节点边缘锚点 */
  to: CanvasEdgePoint
  sourceSide: AnchorSide
  targetSide: AnchorSide
  /** P1 / P2：三次贝塞尔控制点 */
  c1: CanvasEdgePoint
  c2: CanvasEdgePoint
  /** Konva <Line bezier points={...}> 直接可用 */
  bezierPoints: [number, number, number, number, number, number, number, number]
  /** 标签锚点 = B(0.5) */
  label: CanvasEdgePoint
  /** 曲线保守包围盒（控制点凸包，含箭头与标签安全边距由渲染层另加） */
  bounds: { x: number; y: number; width: number; height: number }
  /** 有向时为切线箭头；无向恒为 null */
  arrow: ConnectionArrow | null
  /** 两端锚点欧氏距离 */
  length: number
}

export function getConnectionGeometry(
  fromNode: CanvasEdgeNodeBox,
  toNode: CanvasEdgeNodeBox,
  context?: ConnectionContext
): ConnectionGeometry | null
```

**锚点判定与对称性**：
- 主轴：`|dx| ≥ 1.1·|dy|` → 右/左，否则下/上；`backEdge=true` 走 `bottom→bottom` 或 `top→top` 外侧通道。
- 同侧槽位：按该节点同侧连接列表的**稳定排序**（对端 `nodeId` 字典序，与 `from/to` 参数顺序无关）分配 `offset = (index - (count-1)/2) * slotPitch`，钳制在 `[16, size-16]` 内。
- **无向对称性硬约束**：`mode:'undirected'` 时，`getConnectionGeometry(a, b, ctx)` 与 `getConnectionGeometry(b, a, ctx)` 必须生成**同一条曲线**（`from/to`、`c1/c2`、`label` 互换，`arrow` 均为 `null`）。因为槽位排序不依赖参数顺序，此约束可满足；Phase 2 单测须显式断言。

### 2.3 `pointOnCubic` 计算契约

```ts
export function pointOnCubic(
  p0: CanvasEdgePoint,
  c1: CanvasEdgePoint,
  c2: CanvasEdgePoint,
  p3: CanvasEdgePoint,
  t: number
): CanvasEdgePoint
export function cubicTangent(
  p0: CanvasEdgePoint, c1: CanvasEdgePoint, c2: CanvasEdgePoint, p3: CanvasEdgePoint, t: number
): CanvasEdgePoint
```

- 公式：`B(t) = (1-t)³P0 + 3(1-t)²t·C1 + 3(1-t)t²·C2 + t³P3`；等价 De Casteljau 实现，两者数值误差 ≤ 1e-9。
- 边界：`pointOnCubic(..., 0) === p0`，`pointOnCubic(..., 1) === p3`；`t` 越界返回 `null` 或在调用方钳制（建议函数内钳制到 `[0,1]` 并在注释写明，脉冲 `pulsePositions` 已保证 `t ∈ [0,1]`）。
- 切线：`B'(t) = 3(1-t)²(C1-P0) + 6(1-t)t(C2-C1) + 3t²(P3-C2)`；`B'(1) = 3(P3-C2)`。
- `getConnectionGeometry(...).label` 必须等于 `pointOnCubic(from, c1, c2, to, 0.5)`（单测断言）。
- `pulseDots` 在 Phase 4 改为接收 `ConnectionGeometry` 并调用 `pointOnCubic(from, c1, c2, to, t)`；与 `CanvasEdgesLayer` 共用同一几何对象，保证光点贴线。

### 2.4 旧 API 兼容适配策略（Phase 2 中间态）

**决策（AD-1）**：`canvas-edge-geometry.ts` 在同一文件内新增「新内核区」+ 保留「旧兼容区」，旧区 `getCanvasEdgeGeometry` 与 `pointOnQuadratic` **逐字冻结不动**，仅加 `@deprecated` JSDoc 指向新 API。

- Phase 2 期间：
  - `CanvasEdgesLayer` 仍调用 `getCanvasEdgeGeometry`；`canvas-edge-pulse.ts` 仍调用 `pointOnQuadratic`；3 个 Unit + 2 个 E2E 全部原样通过；`pnpm typecheck` 通过；零中间态断裂。
  - 新内核 `getConnectionGeometry` / `pointOnCubic` / `cubicTangent` / `cubicBounds` 由 Phase 2 单测独立覆盖，不接入渲染。
  - 文件头注释明确：「新内核是后续唯一公式来源；旧区仅为 Phase 2→4 兼容冻结，禁止新调用」。
- **原子切换组（Phase 4 一次性完成）**：`CanvasEdgesLayer` + `canvas-edge-pulse.ts` + `CanvasLinkLayer` + `JourneyGroupShape` 三类 connector + 3 个 Unit + 2 个 E2E 的采样函数同步切换到新内核，然后删除旧区。
- **不采用「旧 API 内部转调新 API」的适配层**：因为旧测试断言中心坐标、`MAX_BOW=48` 与二次 `t=0.5`，转调新三次边缘锚点公式会改变数值导致 5 个测试全红；保留原实现是最安全、成本最低的兼容策略。

### 2.5 三类连接线方向与箭头语义（以及无向知识边）

| 连接类型 | 数据源 | `mode` | 方向语义 | 锚点与箭头 | 标签 |
|---|---|---|---|---|---|
| 时间顺序线 | `sequence`（纯展示不入库） | `directed` | 旧→新（时间顺序） | 同行右→左；换行走底部绕道后从左侧进入；箭头沿 `B'(1)` | 不显示 |
| 业务关系线 | `agent_journey_edges` | `directed` | `from_event_id → to_event_id` | 相邻右→左/左→右；非相邻 `backEdge=true` 走外侧通道；箭头沿 `B'(1)`，保留 `dashFor` 线型 | 真实 `relationship_type` |
| 跨记录关系线 | `journey_record_links` | `directed` | `event_id → record_id` | 按相对位置选锚点（不再固定右侧），箭头沿 `B'(1)` | 真实 `relationship_type` |
| 知识关联边 | `canvas_edges` | `undirected` | **无方向** | `arrow: null`；禁止 UUID 字典序造方向；选中/悬停以高亮、标签、锚点表达 | 按既定显示策略（选中/悬停/显式语义且长度 ≥140px） |

**禁止项**：不得由空间位置推断 Journey 因果关系；不得为视觉便利颠倒 `from→to`；不得给 `canvas_edges` 加箭头或方向字段；不得凭空创造关系标签。

### 2.6 旧 API 最终移除条件（全部满足才可删）

1. Phase 4 原子切换组全部完成，`Grep -rn "getCanvasEdgeGeometry|pointOnQuadratic" Desktop/src Desktop/tests` 结果为 0；
2. 3 个 Unit + 2 个 E2E 已改为 `pointOnCubic` 采样且全绿（E2E 采样公式与渲染层同源，避免假阳性/假阴性）；
3. `pnpm typecheck`、`pnpm test`、`pnpm e2e` 画布相关用例全部通过；
4. 浅/深主题截图无箭头反向、断线或标签遮挡；
5. Tech Lead 复核签字后，删除旧区并更新 `canvas-edge-geometry.ts` 文件头为「唯一公式来源」。

---

## 3. C2 解决方案：增量订阅、单边 Memo、邻接索引与视口裁剪

### 3.1 邻接索引 `edgeIndex`

```ts
export type EdgeIndex = {
  /** nodeId → 关联 edgeId 集合 */
  byNode: Map<string, Set<string>>
  /** edgeId → 两端 nodeId（O(1) 反查） */
  byEdge: Map<string, { fromNodeId: string; toNodeId: string }>
  /** 仅含两端节点都存在的有效边 */
  validEdgeIds: Set<string>
}
export function buildEdgeIndex(
  edges: readonly CanvasEdge[],
  nodeIds: ReadonlySet<string>
): EdgeIndex
```

**维护机制（推导式，杜绝与数据库不一致）**：
- **初始化**：`CanvasPage` 中 `useMemo(() => buildEdgeIndex(edges, nodeIdSet), [edges, nodeIdSet])`，每次 `edges` 或 `nodes` 引用变化重建一次，复杂度 `O(E)`；不维护可变索引，因此不存在「漏增删」。
- **增删边**：`confirmLinkLabel` / `removeEdgeById` 以不可变方式更新 `edges` state（新数组）→ `useMemo` 自动重建；`linkNodes`/`unlinkNodes` 在数据库事务成功后才推进 state，失败回滚到旧数组 → 索引随之回滚。
- **节点删除**：`removeNodeById` 更新 `nodes` 后 `nodeIdSet` 变化 → `buildEdgeIndex` 过滤掉端点已不存在的边；即使 `edges` state 尚未被 `api.app.onChanged('canvas')` 的 silent 重取刷新（瞬态窗口），索引也**不会包含悬空节点**，从根上修复 §1.3 记录的瞬态缺陷。
- **数据重载**：`loadContent` 的 `loadSeq` 守卫拒绝过期响应；`setEdges` 新引用触发重建；`api.app.onChanged('canvas')` silent 重取同样走新引用。
- **一致性不变量（单测）**：① 对任意 `nodeId, edgeId ∈ byNode.get(nodeId)`，`byEdge.get(edgeId)` 必含 `nodeId`；② `Σ |byNode[*]| === 2 × validEdgeIds.size`；③ `validEdgeIds` 中每条边两端都在 `nodeIds` 中。

### 3.2 LiveDragStore 增量通知

**保留现有全部 API**（`set/clear/clearAll/getSnapshot/subscribe/getNodeSnapshot/subscribeNode`），现有 7 个 `liveDrag` 单测与 `NodePlaySurface` / `CanvasNodeShape` 调用方零改动。

**主通道（推荐，最小改动）：复用 `subscribeNode`**
- 每个 `CanvasEdgeItem` 用 `useSyncExternalStore` 订阅其**两个端点**：
  ```ts
  const fromLive = useSyncExternalStore(
    useCallback((cb) => liveDrag.subscribeNode(edge.fromNodeID, cb), [edge.fromNodeID]),
    useCallback(() => liveDrag.getNodeSnapshot(edge.fromNodeID), [edge.fromNodeID])
  )
  // 同理 toNodeID
  ```
- `CanvasEdgesLayer` **移除** `liveDrag.subscribe` / `getSnapshot` 全局订阅（:3462），只负责按 `validEdgeIds` 渲染 `CanvasEdgeItem` 列表。
- 效果：拖动节点 A 时 rAF flush 只调用 `notifyNode(A)`，只有 A 的关联边订阅者触发回调，其余边零计算、零重渲染。

**辅助通道（显式 `changedNodeIds`，供批协调/命令式边层/性能计数）**：
```ts
export type ChangedNodeIds = ReadonlySet<string>
getChangedSnapshot = (): ChangedNodeIds => this.changedSnapshot  // flush/clear/clearAll 时整体替换，引用稳定
subscribeChanged = (listener: (changed: ChangedNodeIds) => void): (() => void) => ...
```
- **rAF 合并**：沿用现有 `scheduleFlush`（单 `frame` handle）；flush 时 `changed = [...pending.keys()]`，先替换 `snapshot` 与 `changedSnapshot`，再 `notify()`（兼容旧全局订阅）、`notifyChanged(changed)`、`notifyNode(nodeId, position)` 逐节点通知。
- **多节点同时变化**：`runArrangeTransition`（`CanvasPage.tsx:381`）同帧 `set` 多个节点 → `pending` 合并成一次 flush，`changedSnapshot` 含全部变动节点，`subscribeChanged` 每帧恰好 1 次，各 `subscribeNode` 仅通知自己的节点。
- **dragend 清理**：`clear(nodeId)` 删除 `pending`、仅当 `pending.size === 0` 取消 frame、从 `snapshot` 移除、设 `changedSnapshot = new Set([nodeId])`、通知 `subscribeChanged` 与 `notifyNode(nodeId, null)`；`CanvasPage.tsx:1432` 的 `liveDrag.clear` 先于 `setNodes` 执行，最终画面由 React state 提供，无闪回。
- **卸载清理**：`clearAll()` 取消 frame、清空 pending/snapshot、`changedSnapshot = new Set(cleared)`、通知全部；`CanvasPage` 卸载 cleanup（:340-348）已调用；`subscribeNode` / `subscribeChanged` 返回的函数删除 listener 并在 Set 空时删除 key，无泄漏。

### 3.3 单边组件 `CanvasEdgeItem` 与几何缓存

```ts
const CanvasEdgeItem = React.memo(function CanvasEdgeItem(props: {
  edge: CanvasEdge
  from: CanvasNodeWithRecord
  to: CanvasNodeWithRecord
  selected: boolean
  emphasized: boolean
  culled: boolean
  slot: { index: number; count: number }
  backEdge: boolean
}) { /* 内部订阅两端 subscribeNode + edgePulses.subscribeFrame（仅脉冲期） */ }, areEqual)
```

- **稳定 props 比较器 `areEqual`**：只比较 `edge.id / edge.relationshipType`、`from.positionX/Y/width/height`、`to.positionX/Y/width/height`、`selected`、`emphasized`、`culled`、`slot.index/count`、`backEdge`。父级传入的 `from/to` 即使因其他节点变化而换新对象，只要 4 个几何数不变即命中 memo。**实时拖动坐标不作为 props 传入**，由组件内部订阅。
- **独立几何缓存**：模块级 `Map<string, ConnectionGeometry>`；**0.01 精度量化为历史方案（已废弃）**，正式缓存键为 §12.2 / §18.1 / §24.7 定义的 **19 字段完整数值键**（不做量化，仅规范 `-0`）；LRU 上限 4096，超出淘汰最久未用；纯函数保证同键同值。拖动时仅受影响边缓存未命中。
- **脉冲帧订阅下沉**：把 `edgePulses.subscribeFrame` 从整层移到 `CanvasEdgeItem` 内部，脉冲期仅重渲染活动边（当前实现 :3467 在层级订阅，会让全部边每帧重渲染）。
- **`culled=true` 时返回 `null`**，不做几何计算与 Konva 绘制（缓存键命中亦跳过）。

### 3.4 视口裁剪（含三次贝塞尔真实包围盒）

**视口世界矩形**：由 `viewport = {scale, offsetX, offsetY}` 与容器 `size` 计算
```
x0 = -offsetX/scale, y0 = -offsetY/scale
x1 = (size.width - offsetX)/scale, y1 = (size.height - offsetY)/scale
margin = max(200, 80/scale)  // 世界坐标外扩，缩放很小时仍保留约 80px 屏幕余量
viewportRect = [x0-margin, y0-margin, x1+margin, y1+margin]
```
**节点裁剪**：节点 AABB 与 `viewportRect` 相交即渲染；选中节点、拖拽中节点始终渲染（避免拖出视口时选中态丢失）。

**连线裁剪（不得用两端 AABB）**：
1. **保守包围盒（默认）**：利用贝塞尔曲线的凸包性质，`cubicBounds(P0,C1,C2,P3)` 取 4 个控制点坐标的 `min/max`，**保证完全包含曲线**，不会发生可见边被误裁（false negative = 0）。
2. **紧包围盒（可选优化）**：求 `B'(t)=0` 的 x、y 两个二次方程根，取 `t ∈ (0,1)` 的根与 `t=0,1` 一起代入 `B(t)`，得到曲线精确 AABB；与保守盒一并缓存，用于边界判定减少过绘。
3. **安全边距**：固定 `LABEL_PAD=60` 为历史假设（无法覆盖最长 64 字符标签）；正式规则见 §24.10：**Phase 2 不实施新内核曲线视口裁剪**，后续集成阶段基于真实渲染尺寸建立动态扩展边距。
4. **相交判定**：`cubicBounds ⊕ padding` 与 `viewportRect` 相交即视为可见；这是充分条件（AABB 相交可能把弯出视口又弯回的曲线保守保留，属无害过绘），**绝不漏掉可见曲线**。若需进一步精确，可用细分折线段与视口矩形做线段相交（Phase 5 优化项，非 Phase 2 必需）。
5. **缩放与拖动联动**：`viewportRect` 随 `viewport`/`size` 在 `CanvasPage` 层 `useMemo` 重算；节点拖动改变端点坐标时，`CanvasEdgeItem` 内部缓存与新 `cubicBounds` 更新，裁剪状态随每次渲染重判；`DotGrid` 保持屏幕点距钳制，不参与裁剪。

### 3.5 固定种子性能夹具与目标指标（**全部待实测**）

**夹具生成器**：`createCanvasFixture({ nodeCount, edgeCount, seed })`，确定性 PRNG（mulberry32，固定种子 `0x42505250` = "BPRP"），生成真实拓扑：3–6 个连通分量、2–3 个高度数枢纽（单点 20+ 出边）、多节点汇聚、10% 回边、5% 初始重叠；输出可直接注入 `CanvasPage` 的 `nodes/edges` 或 E2E 的种子数据库。

| 场景 | 节点 | 边 | 用途 |
|---|---:|---:|---|
| 小型 | 50 | 100 | 基线回归 |
| 中型 | 200 | 500 | 增量订阅验证 |
| 大型 | 500 | 1500 | 55 FPS 目标主场景 |
| 超大型 | 1000 | 3000 | 容量边界与命令式边层触发判断 |

**采集指标（Phase 5 实测，本轮不填数值）**：FPS p50/p95/p99/min、逐帧时间分布、每帧几何重算次数（期望 ≤ 变动节点度数之和，而非全量 E）、Konva Layer `draw/batchDraw` 重绘次数（期望仅边层 + 拖动节点层）、`PerformanceObserver` longtask 与主线程帧内耗时、IPC 次数（拖动中 0 / dragend 1）、60 次连续 wheel 缩放/平移帧时间、堆内存前后差值。目标 ≥55 FPS（p95 ≤18.2ms）；**未达则记为未通过并回流 Phase 4 升级命令式边层**。报告写入 `Desktop/tests/e2e/results/unified-canvas/perf-report.json`，附浅/深主题截图。

---

## 4. 模块接口定义

```ts
// shared/domain/canvas-edge-geometry.ts（Phase 2 新增区，旧区冻结）
export function getConnectionGeometry(...): ConnectionGeometry | null
export function pointOnCubic(...): CanvasEdgePoint
export function cubicTangent(...): CanvasEdgePoint
export function cubicBounds(...): { x: number; y: number; width: number; height: number }
/** @deprecated Phase 2→4 兼容冻结，Phase 4 原子切换后移除 */
export function getCanvasEdgeGeometry(...): CanvasEdgeGeometry | null
/** @deprecated 同上 */
export function pointOnQuadratic(...): CanvasEdgePoint

// renderer/src/features/canvas/canvas-edge-index.ts（新增）
export function buildEdgeIndex(edges, nodeIds): EdgeIndex
export function affectedEdgeIds(index: EdgeIndex, changedNodeIds: Iterable<string>): Set<string>

// renderer/src/features/canvas/canvas-live-drag.ts（增量扩展）
getChangedSnapshot(): ChangedNodeIds
subscribeChanged(listener: (changed: ChangedNodeIds) => void): () => void
// 其余既有 API 不变

// renderer/src/features/canvas/CanvasEdgesLayer.tsx（Phase 2 可拆出）
export function CanvasEdgesLayer(props: {
  edges: CanvasEdge[]
  nodes: CanvasNodeWithRecord[]
  selectedEdgeId: string | null
  viewportRect: Rect
  onSelect: (edgeId: string | null) => void
  onRemove: (edge: CanvasEdge) => void
})
```

---

## 5. 数据流与事件流

```mermaid
flowchart LR
  subgraph Drag["拖拽帧（rAF 合流）"]
    EV["onDragMove"] --> SET["liveDrag.set(nodeId,x,y)"]
    SET --> FLUSH["rAF flush"]
    FLUSH --> SNAP["替换 snapshot + changedSnapshot"]
    FLUSH --> NODE["notifyNode(nodeId)"]
    FLUSH --> CHG["notifyChanged(changedNodeIds)"]
  end
  NODE -->|"仅两端点订阅者"| ITEM["CanvasEdgeItem"]
  CHG -->|"性能计数 / 批协调"| DEBUG["__bpCanvasPerf"]
  ITEM --> CACHE{"geometryCache 命中?"}
  CACHE -->|"是"| MEMO["复用 ConnectionGeometry"]
  CACHE -->|"否"| KERNEL["getConnectionGeometry"]
  MEMO --> CULL{"cubicBounds ∩ viewportRect?"}
  KERNEL --> CULL
  CULL -->|"可见"| KONVA["Konva Line + Label + Arrow"]
  CULL -->|"不可见"| NULL["return null"]
```

```mermaid
flowchart TD
  E["edges state / nodes state"] --> IDX["useMemo buildEdgeIndex(edges, nodeIds)"]
  IDX --> LAYER["CanvasEdgesLayer"]
  VP["viewport + size"] --> RECT["useMemo viewportRect（含外扩）"]
  RECT --> LAYER
  LAYER -->|"validEdgeIds 稳定列表"| ITEM
  EDGEP["edgePulses.subscribeFrame"] -->|"仅活动边"| ITEM
  DB["SQLite + onChanged('canvas')"] -->|"silent loadContent"| E
```

---

## 6. 生命周期管理

| 对象 | 创建 | 更新 | 销毁 |
|---|---|---|---|
| `edgeIndex` | `useMemo` on `edges, nodeIdSet` | 不可变重建（增删边、删节点、重载） | 组件卸载随 React 释放 |
| `geometryCache` | 首次几何计算 | 缓存未命中写入 + LRU 淘汰 | 页面卸载 `clearGeometryCache()`；切换画布时清空（避免跨画布残留） |
| `liveDrag.subscriptions` | `CanvasEdgeItem` mount 时 `subscribeNode` ×2 | 每帧仅变动节点触发 | unmount 时 `useSyncExternalStore` 退订；`CanvasPage` 卸载调用 `clearAll()` 兜底 |
| `subscribeChanged` | 调试/批协调组件订阅 | 每帧一次 | 退订函数移除 listener |
| `CanvasPage` 既有 cleanup | — | — | `liveDrag.clearAll()`、`edgePulses.clearAll()`、取消 `arrangeTween` rAF（已存在） |
| 旧 API 兼容区 | Phase 2 冻结保留 | 禁止修改 | Phase 4 满足 §2.6 五项条件后删除 |

---

## 7. 性能评估

**理论评估（非实测，历史表述）**：Phase 2 完成后，单节点拖拽的 React 重渲染从「整层 E 个 Group」降为「仅受影响 `deg(node)` 个 `CanvasEdgeItem`」；**Phase 2 不切换新几何内核、不实施新内核曲线视口裁剪**（正式范围见 §24.0 / §24.13），「`O(E)` 降为 `O(deg(node))` 的新内核几何计算与视口裁剪」属后续集成阶段的理论收益。150 节点/1300 连线与四场景的实际 FPS、帧时间、重算次数、Layer 重绘、主线程耗时、IPC 与内存占用必须在 Phase 5 用固定种子夹具实测并写入 `perf-report.json`。

**能力边界（沿用 Final Gate §5）**：200/500 预计可直接满足；500/1500 若实测不达标，触发 Phase 4 回流——将 `CanvasEdgesLayer` 改为单个 Konva `Shape` + `sceneFunc` 命令式批量绘制；1000/3000 再叠加节点层虚拟化。上述均为优化路径，非已验证结论。

---

## 8. 测试策略

| 层 | 新增/保留测试 | 通过标准 |
|---|---|---|
| Unit（几何新内核） | 四方向锚点、槽位分配、动态把手、无向对称性、有向切线箭头与 3px 间隙、`pointOnCubic` 端点/中点/切线、`cubicBounds` 包含曲线采样点、退化返回 null、确定性 | 100% 通过 |
| Unit（旧兼容区） | 现有 `canvas-edge-geometry.test.ts` / `canvas-edge-pulse.test.ts` / `canvas-activity.test.ts` **原样保留** | 不修改断言即全绿 |
| Unit（liveDrag 增量） | 新增 `subscribeChanged` 的 rAF 合并、多节点同帧、clear/clearAll 清理、退订清理；现有 7 个 liveDrag 测试原样保留 | 全绿 |
| Unit（edgeIndex & 缓存 & 裁剪） | 索引不变量 3 项、删节点瞬态过滤、缓存命中/淘汰、保守包围盒包含 20 个随机 t 采样点、视口外边裁剪不漏可见边 | 全绿 |
| E2E（既有） | `canvas-edge-drag.e2e.spec.ts` / `canvas-activity.e2e.spec.ts` Phase 2 **原样保留**（旧 API 未删） | 全绿 |
| E2E（Phase 4 原子切换） | 2 个 E2E 采样函数改 `pointOnCubic`，IPC 0/1 断言，可见边不漏画 | 全绿 |

---

## 9. 风险及回滚方案

| 风险 | 等级 | 缓解 | 回滚 |
|---|---|---|---|
| 旧 API 被误改导致 5 个测试红 | P1 | 旧区冻结 + `@deprecated` 注释 + Phase 2 PR 禁止触碰旧区 | 还原 `canvas-edge-geometry.ts` 单文件 |
| 无向边槽位依赖 `from/to` 顺序破坏对称性 | P1 | 槽位按对端 `nodeId` 稳定排序 + 对称性单测 | 回退槽位策略为单槽位 |
| 边层仍订阅全局 `subscribe` 未移除 | P1 | Phase 2 验收清单强制核验 `CanvasEdgesLayer` 无 `liveDrag.subscribe` | 回退增量订阅，保留旧全局订阅 |
| `removeNodeById` 瞬态悬空边 | P2 | `buildEdgeIndex` 以 `nodes ∩ edges` 派生 | 由既有 `onChanged` silent reload 兜底 |
| 视口裁剪误裁可见曲线 | P1 | 控制点凸包保守盒（必不漏）+ 20 点采样单测 | 临时关闭裁剪开关，回退全量渲染 |
| 几何缓存 LRU 键浮点抖动击穿 | P2 | **完整数值 19 字段键（不做 0.01 量化，量化为历史方案）+ LRU 4096 上限**（§12.2 / §24.7） | 关闭缓存直算 |
| 性能未达 55 FPS | P2 | Phase 5 实测后回流命令式边层 | 保持 Phase 2 前行为（回退到 `d3c478b5` 渲染层） |

代码回滚边界：Phase 2 仅新增纯函数与增量基础设施，不改数据库与 IPC 契约；回滚到 `d3c478b5` 无需迁移或数据修复。

---

## 10. C1 / C2 关闭验收清单

### C1 关闭清单
- [ ] `getConnectionGeometry`、`pointOnCubic`、`cubicTangent`、`cubicBounds` 接口与本文档 §2.2–2.3 一致
- [ ] `getCanvasEdgeGeometry` 与 `pointOnQuadratic` 逐字冻结，仅加 `@deprecated` 注释
- [ ] 无向模式 `arrow === null`，且 `(a,b)` 与 `(b,a)` 曲线对称；三类 Journey 有向线方向语义逐条符合 §2.5
- [ ] Phase 2 中间态：3 个 Unit + 2 个 E2E 不改断言全绿，`pnpm typecheck` 通过
- [ ] §2.6 旧 API 移除条件已写入 Phase 4 验收标准

### C2 关闭清单
- [ ] `buildEdgeIndex(edges, nodeIds)` 推导式维护，3 项不变量有单测
- [ ] `CanvasEdgesLayer` 移除 `liveDrag.subscribe` 全局订阅，改由 `CanvasEdgeItem` 订阅两端 `subscribeNode`
- [ ] `subscribeChanged` / `getChangedSnapshot` 支持多节点 rAF 合并、clear/clearAll 与退订清理，既有 7 个 liveDrag 测试全绿
- [ ] `CanvasEdgeItem` 使用 `React.memo` + 稳定几何比较器 + 独立 LRU 几何缓存 + 脉冲帧订阅下沉
- [ ] 视口裁剪基于三次贝塞尔控制点凸包保守盒 + 标签/箭头边距，单测证明不漏可见边
- [ ] 固定种子 4 场景夹具定义完成，指标口径明确且标注「待实测」

---

## 11. 最终结论

| 前置条件 | 结论 | 依据 |
|---|---|---|
| **C1：共享几何内核与旧 API 兼容策略** | **PASS** | 新旧 API 输入输出契约、对称性与箭头语义完整；旧 API 冻结保留使 2 个生产调用点与 5 个测试调用点在 Phase 2 中间态零改动可编译、可测试；原子切换组与 5 项移除条件明确 |
| **C2：边层增量更新方案** | **PASS** | 推导式邻接索引杜绝与数据库不一致；复用 `subscribeNode` + 新增 `changedNodeIds` 通道实现仅通知关联边；单边 `React.memo` + 几何缓存 + 脉冲帧订阅下沉解决全量重渲染；三次贝塞尔控制点凸包保守盒保证不漏裁可见边；固定种子夹具与指标口径明确且未伪造实测值 |

**两项均为 PASS，架构上建议允许启动 Phase 2**（`getConnectionGeometry` 内核 + 主题令牌 + C2 增量基础设施）。Phase 2 验收必须通过 §10 清单；55 FPS 与四场景规模能力仍以 Phase 5 真实测量为准。本轮未修改业务代码、数据库或用户数据，未提交或推送；未经人工确认，不进入 Phase 2 实现。

> **修订记录**：§1–§11 保留为第一版审查的历史依据。其后 §12–§17 为最终修订审查（C2 Revision 1–4），对 §2.2 `ConnectionContext`、§3.3 缓存键、§3.1/§3.2 生命周期与契约做精确化修订；凡与 §12–§15 冲突处，**以修订章节为准**，§11 的历史结论与证据不删除。

---

## 12. C2 Revision 1：Geometry Cache Correctness

### 12.1 影响 `getConnectionGeometry` 结果的全部输入字段

| 来源 | 字段 | 说明 |
|---|---|---|
| 节点盒 | `fromNode.positionX / positionY / width / height` | 决定源锚点、把手长度、槽位钳制边界 |
| 节点盒 | `toNode.positionX / positionY / width / height` | 决定目标锚点、把手长度、槽位钳制边界 |
| 上下文 | `mode` | `undirected` → `arrow: null`；`directed` → 切线箭头，几何与输出不同 |
| 上下文 | `sourceSide` / `targetSide` | 显式锚点（手动连线预览）或自动推导结果均影响 P0/P3 与法线 |
| 上下文 | `sourceSlot` / `targetSlot`（含 `index`、`count`、`side`） | 决定两端锚点沿切线偏移；详见 §13 |
| 上下文 | `backEdge` | 决定外侧通道与两段曲线策略 |
| 上下文 | `slotPitch` | 决定槽位间距 |
| 上下文 | ~~`adjacentCount`~~ | **删除**：与 `sourceSlot.count` / `targetSlot.count` 语义重复，可能相互矛盾；把手收缩一律由两端各自 `slot.count` 推导 |

**修订**：§2.2 中的 `adjacentCount` 与单一 `slot` 字段由 §13 的 `sourceSlot` / `targetSlot` 取代；缓存键必须覆盖上表除已删除字段外的全部 **19** 个数值/枚举字段（逐项核对见 §18.1）。

### 12.2 缓存 Key 构建（第一版不做坐标量化）

```ts
export function connectionCacheKey(
  fromNode: CanvasEdgeNodeBox,
  toNode: CanvasEdgeNodeBox,
  context: ConnectionContext
): string {
  const n = (v: number): number => (Object.is(v, -0) ? 0 : v) // 仅规范 -0，不量化
  // 内部辅助函数：对非法输入抛出可诊断异常，不负责决定 Canvas 是否崩溃
  const values = [fromNode.positionX, fromNode.positionY, fromNode.width, fromNode.height,
    toNode.positionX, toNode.positionY, toNode.width, toNode.height,
    context.slotPitch ?? 14]
  if (!values.every(Number.isFinite)) throw new Error('non-finite geometry input')
  if (fromNode.width <= 0 || fromNode.height <= 0 || toNode.width <= 0 || toNode.height <= 0 ||
      (context.slotPitch ?? 14) <= 0) throw new Error('invalid geometry input')
  for (const slot of [context.sourceSlot, context.targetSlot]) {
    if (slot && (!Number.isInteger(slot.index) || !Number.isInteger(slot.count) ||
        slot.index < 0 || slot.count <= 0 || slot.index >= slot.count)) {
      throw new Error('invalid slot input')
    }
  }
  return JSON.stringify([
    context.mode,
    context.sourceSide ?? null,
    context.targetSide ?? null,
    context.sourceSlot?.index ?? 0, context.sourceSlot?.count ?? 1, context.sourceSlot?.side ?? null,
    context.targetSlot?.index ?? 0, context.targetSlot?.count ?? 1, context.targetSlot?.side ?? null,
    context.backEdge ? 1 : 0,
    n(context.slotPitch ?? 14),
    n(fromNode.positionX), n(fromNode.positionY), n(fromNode.width), n(fromNode.height),
    n(toNode.positionX), n(toNode.positionY), n(toNode.width), n(toNode.height)
  ])
}
```

- **不做 0.01 量化**：量化会把相距 0.004px 的两帧错误判为同一曲线，导致拖动中连线滞后或锚点跳变；完整 IEEE-754 双精度数值经 `JSON.stringify` 往返无损，键长度约 120 字节，1300 条边仅 ~156KB。
- **非法输入处理契约（内部辅助函数）**：`connectionCacheKey()` 对 `NaN` / `Infinity` / `-Infinity`、非法槽位（`index/count` 非整数、越界或 `count <= 0`）、非法 `slotPitch`（≤ 0 或非有限）、非正数节点宽高抛出明确异常，**仅用于诊断，不负责决定 Canvas 是否崩溃**；公开 API `getConnectionGeometry()` 的捕获与返回 `null` 契约见 §19.5 步骤 0 与 §19.6。

### 12.3 失效、淘汰与跨画布清理

| 机制 | 策略 |
|---|---|
| 显式失效 | **不需要**：`getConnectionGeometry` 为纯函数，同名键结果恒定；节点/边/槽位变化必然产生新键 |
| LRU 淘汰 | `Map` 插入序 + 命中时 `delete` 后重插，容量上限 4096；超出删除最旧条目；`clearGeometryCache()` 供测试与卸载使用 |
| 跨画布清理 | 切换画布（`activeId` 变化）或 `CanvasPage` 卸载时调用 `clearGeometryCache()`；即使不清理也不会读错数据（键含完整坐标），清理仅为释放内存 |
| 主题变化 | 不进入几何键（主题只影响颜色，不影响坐标），无需失效 |
| 边/节点删除 | 对应条目自然不可达，由 LRU 回收；无需按 edgeId 反查清理 |

### 12.4 方案成本比较

| 方案 | 成本 | 收益 | 结论 |
|---|---|---|---|
| **A. 完整数值 `JSON.stringify` 键（推荐）** | 每条边每帧约 1µs，1300 边约 1.3ms；键约 120 字节 | 零量化误差、实现简单、确定性可测 | **Phase 2 采用** |
| B. 结构化数组/Interned Key + TypedArray 池 | 实现与内存管理复杂度显著上升 | 降低短字符串 GC 压力 | 仅当 Phase 5 实测显示 GC 抖动时引入 |

---

## 13. C2 Revision 2：Bidirectional Anchor Slots

### 13.1 修订后的 `ConnectionContext`

```ts
export type AnchorSlot = { index: number; count: number; side: AnchorSide }

export type ConnectionContext = {
  mode: ConnectionMode
  /** 源节点在其 sourceSide 上的槽位；缺省 {index:0,count:1,side:sourceSide ?? 'right'} */
  sourceSlot?: AnchorSlot
  /** 目标节点在其 targetSide 上的槽位；缺省 {index:0,count:1,side:targetSide ?? 'left'} */
  targetSlot?: AnchorSlot
  backEdge?: boolean
  sourceSide?: AnchorSide
  targetSide?: AnchorSide
  slotPitch?: number
}
```

- **删除 `adjacentCount`**（见 §12.1），把手长度收缩只读取 `sourceSlot.count` 与 `targetSlot.count`。
- `side` 字段进入槽位对象，使缓存键与槽位归属自洽；若 `sourceSide` 与 `sourceSlot.side` 同时给出，以前者为渲染锚点并要求与 `sourceSlot.side` 一致（单测断言）。

### 13.2 双端槽位预计算（不依赖调用参数顺序）

```ts
export type SlotMap = ReadonlyMap<string, ReadonlyMap<AnchorSide, ReadonlyMap<string, AnchorSlot>>>
export function buildAnchorSlots(
  edges: readonly CanvasEdge[],
  nodeIds: ReadonlySet<string>,
  edgeIndex: EdgeIndex,
  nodeBoxes: ReadonlyMap<string, CanvasEdgeNodeBox>
): SlotMap
```

构建规则（按 `nodeId → side` 独立分桶）：
1. 对每条有效边，按两端相对位置确定各自锚点侧 `sideA`、`sideB`（与 `from/to` 顺序无关，仅由两个节点盒的相对几何决定）；
2. 把 `edge.id` 分别放入 `nodeA@sideA` 与 `nodeB@sideB` 的列表；
3. 每个 `(nodeId, side)` 桶内按稳定键排序：`counterpart.nodeId` 字典序 → `edge.relationshipType` → `edge.id`；
4. 排序后赋 `index = 0..count-1`，`count = 桶长度`，得到该节点该侧的 `AnchorSlot`。

**四项硬保证**：
- **源/目标独立**：`sourceSlot` 由源节点自身侧的桶决定，`targetSlot` 由目标节点自身侧的桶决定；同一节点左侧 3 条与底部 5 条分别计算 `count=3` 与 `count=5`，互不污染。
- **不重叠**：同侧第 `i` 条的**实际 pitch 由几何内核与分配器共享的 `deriveAnchorPitch()` 推导**（§20.2 / §24.2，方案 A），不是固定 14 也不是 clamp 到同一点；小节点走自适应间距，超出单侧 `maxDistinguishable` 走 §20.3 换侧溢出。
- **无向交换对称**：`getConnectionGeometry(a, b, ctx)` 与 `getConnectionGeometry(b, a, ctx)` 中，a 与 b 各自的槽位都从自己的 `SlotMap[nodeId][side]` 查得，而桶排序只看对端 `nodeId`，**与参数顺序无关**；因此 `(a,b)` 与 `(b,a)` 生成同一条曲线，仅 `from/to` 与 `c1/c2` 角色互换，`arrow` 同为 `null`。
- **稳定性**：`edges` 或 `nodes` 不变时 `SlotMap` 引用不变（见 §14）。

### 13.3 简单方案 vs 复杂方案

| 方案 | 成本 | 风险 | 结论 |
|---|---|---|---|
| **A. Renderer 预计算 `SlotMap`（推荐）** | 每次 `edges/nodes` 变化重建一次 `O(E log E)`；单边几何函数保持纯函数、输入仅 2 节点盒 + context | 需保证 `SlotMap` 与 `EdgeIndex` 同源重建（§14 已约束） | **采用** |
| B. 几何内核接收整张图并在内部算槽位 | 每条边计算都需全图遍历，破坏单边纯函数与几何缓存局部性 | 高复杂度、与 C2 增量目标冲突 | 不采用 |

### 13.4 新增复杂拓扑单元测试（Phase 2 必测）

1. 单节点同侧 8 条出边：8 个锚点坐标两两不同、偏移对称、均在节点边界内；
2. 两节点之间双向关系（Journey 业务边可同对不同 `relationship_type` 多条）：源侧与目标侧槽位独立、不相撞；
3. 10 节点汇聚到 1 个目标：目标侧 10 槽位无重叠、不越过圆角；
4. 同节点不同侧混合（右 3 条 + 底 5 条）：两侧 `count` 分别为 3 与 5，互不污染；
5. 无向边交换 `(a,b)` ↔ `(b,a)` 在多槽位场景下曲线完全一致（采样 20 个 `t` 逐点比对）；
6. `backEdge=true` 叠加多槽位时仍走外侧通道且箭头沿切线；
7. 增删一条边后 `SlotMap` 中相关侧 `count` 与 `index` 正确重排，其余侧不变；
8. 48×48 极小节点多槽位钳制不越界、不产生 NaN。

---

## 14. C2 Revision 3：EdgeIndex Referential Stability

### 14.1 引用稳定的 useMemo 链

```ts
const nodeIdSet = useMemo(() => new Set(nodes.map((n) => n.id)), [nodes])
const edgeIndex = useMemo(() => buildEdgeIndex(edges, nodeIdSet), [edges, nodeIdSet])
const nodeBoxes = useMemo(() => new Map(nodes.map((n) => [n.id, {
  positionX: n.positionX, positionY: n.positionY, width: n.width, height: n.height
}])), [nodes])
const slotMap = useMemo(() => buildAnchorSlots(edges, nodeIdSet, edgeIndex, nodeBoxes),
  [edges, nodeIdSet, edgeIndex, nodeBoxes])
```

`nodeIdSet` 仅依赖 `nodes`：只要 `CanvasPage` 的 `nodes` state 未被替换（例如仅 `selectedEdgeId` 或 `viewport` 变化），其引用即稳定；`edgeIndex` 仅依赖 `edges` 与 `nodeIdSet`，两者都不变时不重建。

### 14.2 五种场景验证

| 场景 | 行为 | 验证方式 |
|---|---|---|
| `nodes` 未变化 | `nodeIdSet` 引用不变；若 `edges` 也未变，`edgeIndex` 与 `slotMap` 均不重建 | 单元测试 `toBe()` 引用相等断言 + 渲染计数 spy |
| `edges` 未变化 | `edgeIndex` 不重建（仅 `nodeIdSet` 变化时按定义重建以过滤悬空边） | 同上 |
| 节点删除 | `nodeIdSet` 更新 → `buildEdgeIndex` 过滤两端不都在 `nodeIdSet` 的边；`slotMap` 同步重排 | 删除单节点 / 删除枢纽节点后 3 项不变量断言 |
| 数据重新加载 | `loadContent` 的 `loadSeq` 拒绝过期响应；`setEdges` 新引用 → 索引与槽位整体重建 | 连续两次 reload / 切画布 E2E |
| 数据库事务失败 | `withSave` 捕获异常并回滚乐观 state（`CanvasPage.tsx:485-496,1442-1451` 既有机制）为旧 `nodes`/`edges` 数组 → 所有 `useMemo` 重建，索引与数据库一致；`api.app.onChanged('canvas')` silent 重取为第二收敛路径 | 注入 `moveNode` / `linkNodes` 失败的集成测试 |

**不变量扩充**：`slotMap` 中每个 `(nodeId, side, edgeId)` 对应的 `edgeId` 必在 `edgeIndex.byNode.get(nodeId)` 中；每个 `(nodeId, side)` 桶内 `index` 为 `0..count-1` 的连续排列且无重复。

---

## 15. C2 Revision 4：LiveDrag Snapshot Contract

### 15.1 已通过代码验证的真实实现

`canvas-live-drag.ts:86-88`：
```ts
getNodeSnapshot = (nodeId: string): LiveDragPosition | null => {
  return this.snapshot.get(nodeId) ?? null
}
```
`snapshot` 仅在三处整体替换：`scheduleFlush` rAF 回调（:108-120）、`clear`（:54-60）、`clearAll`（:64-73）。替换时从旧 `Map` 复制并写入变动节点，因此**未变动节点贡献的 `{x,y}` 对象引用保持不变**。

### 15.2 `useSyncExternalStore` 快照契约

| 契约 | 实现事实 | 对应新单测 |
|---|---|---|
| 无变化时返回稳定快照 | 同一 `nodeId` 在未 flush 期间 `getNodeSnapshot(id)` 返回同一 `{x,y}` 引用；缺席节点恒返回 `null` | `getNodeSnapshot` 引用稳定与 `null` 稳定性 |
| 坐标变化时返回新快照 | flush 时 `next.set(nodeId, {x,y})` 写入新对象，旧引用不再被返回 | `set` 后 flush，断言 `not.toBe` 与坐标值 |
| `clear` 时返回 `null` | `next.delete(nodeId)` 后 `getNodeSnapshot(id) === null`，同时 `notifyNode(id, null)` | 已有 `clear` 测试基础上补 `getNodeSnapshot` 断言 |
| `clearAll` 通知所有已订阅节点 | 遍历 `cleared = [...snapshot.keys()]`，逐节点 `notifyNode(id, null)` | 订阅 3 个节点 → `clearAll()` → 3 个回调各收到一次 `null` |
| 组件卸载后退订生效 | `subscribeNode` 返回函数删除 listener 并清理空 Set；退订后 `set + flush` 不再调用该 listener | 退订后 `expect(listener).not.toHaveBeenCalled()` |

**多节点同帧通知次数**：`pending` 为 `Map<string, LiveDragPosition>`，同帧内对同一节点多次 `set` 只保留最后一次；flush 的 `changed = [...pending.keys()]` 唯一，`notifyNode` 每个变动节点恰好调用 1 次，`subscribeChanged` 每帧恰好 1 次且 `changedSnapshot.size === changed.length`。单测场景：`a` 连续 set 3 次 + `b` set 1 次 → flush 后 `a`、`b` 各通知 1 次，总通知 2 次，`changedSnapshot = {a, b}`。

**边界说明**：`clearAll()` 在 `snapshot.size === 0` 但 `pending.size > 0` 时取消 pending rAF 并清空 pending，不触发通知（没有任何节点曾向订阅者发布过坐标），符合契约；`subscribeChanged` 亦不触发。

### 15.3 订阅生命周期补充约束

- `CanvasEdgeItem` 中传给 `useSyncExternalStore` 的 `subscribeNode` / `getNodeSnapshot` 回调必须用 `useCallback(..., [edge.fromNodeID])` / `[edge.toNodeID]` 稳定引用，避免每次重渲染反复退订/重订；
- `CanvasEdgeItem` 卸载时由 `useSyncExternalStore` 自动退订；`CanvasPage` 卸载 cleanup（:340-348）调用 `liveDrag.clearAll()` 兜底；
- 既有 7 个 `liveDrag` 单测**原样保留**，新增用例追加而非替换。

---

## 16. 补充审查：接口一致性、事实分级与遗漏场景

### 16.1 接口不一致修正清单

| # | 原第一版表述 | 修订 | 原因 |
|---|---|---|---|
| 1 | `ConnectionContext.slot?: {index,count}` | 拆为 `sourceSlot` / `targetSlot`（§13.1） | 双端槽位独立，避免同侧多边重叠与顺序耦合 |
| 2 | `ConnectionContext.adjacentCount?: number` | 删除 | 与 `slot.count` 重复且可能冲突 |
| 3 | `CanvasEdgeItem` props `slot` | 改为 `sourceSlot` / `targetSlot` | 与内核接口一致 |
| 4 | §3.3 缓存键「数值保留 0.01 精度」 | 改为完整数值、仅规范 `-0`（§12.2） | 防止量化导致拖动中线滞后 |
| 5 | §2.2 `bounds` 与 §3.4 裁剪边距 | 明确 `bounds` 仅曲线控制点凸包，标签/箭头边距由渲染层叠加 | 避免两处重复或遗漏边距 |

### 16.2 事实分级（防止把设计或假设写成已验证）

| 类别 | 内容 |
|---|---|
| **已通过代码验证的事实** | 旧 API 2 个生产调用点 + 5 个测试调用点；`getNodeSnapshot` 实现与 rAF 合并；`CanvasEdgesLayer` 全量订阅与全量 Map/JSX；`CanvasPage` 卸载清理与 `dragSeq` 回滚；`pnpm typecheck` 通过；Git 基线 `d3c478b5` |
| **尚待实现的设计** | `getConnectionGeometry` / `pointOnCubic` / `cubicBounds` / `buildEdgeIndex` / `buildAnchorSlots` / `CanvasEdgeItem` / `subscribeChanged` / 视口裁剪与全部新增单测 |
| **必须在 Phase 5 实测的性能假设** | 四场景 FPS、p95 帧时间、每帧几何重算次数、Layer 重绘次数、主线程耗时、IPC 次数、缩放平移性能、55 FPS 达标判定、500/1500 以上是否需命令式边层 |

### 16.3 遗漏测试与异常清理补充

- 非法坐标（`NaN` / `Infinity` / 极端大数）不写缓存、不画线、不崩溃；
- 快速连续拖拽与同节点重复 `set` 的 rAF 合并与通知次数；
- `clearAll()` 在仅存在 `pending`、快照为空时的清理；
- 节点删除与边删除发生在拖拽期间的瞬态一致性；
- `edgePulses.subscribeFrame` 在 `CanvasEdgeItem` 卸载时的退订；
- 切画布 / 卸载时 `clearGeometryCache()` 释放内存；
- 窗口 resize 与视口缩放期间裁剪重算不漏可见边；
- `prefers-reduced-motion` 下 `runArrangeTransition` 直接落位路径不与 `liveDrag` 临时态冲突（既有 `CanvasPage.tsx:360` 已处理）。

---

## 17. Final C1/C2 Gate Decision

| 项 | 结论 | 依据 |
|---|---|---|
| **C1：共享几何内核与旧 API 兼容策略** | **PASS** | §1–§11 历史依据有效；§12–§16 的尺寸/槽位/缓存修订属于 C2 侧精确化，不改变 C1 的「旧 API 逐字冻结 + 原子切换组 + 5 项移除条件」兼容策略 |
| **C2：边层增量更新方案** | **PASS** | Revision 1（完整数值缓存键与失效策略）、Revision 2（双端槽位与无向对称性）、Revision 3（引用稳定与事务回滚一致）、Revision 4（快照契约与通知次数）全部闭合；接口不一致已修正；遗漏测试与异常清理已登记 |
| **Phase 2：READY** | **READY** | C1 与 C2 均 PASS；开发输入为修订后的 `ConnectionContext`（`sourceSlot`/`targetSlot`、无 `adjacentCount`）、`SlotMap`、`EdgeIndex`、`LiveDragStore` 增量契约与 §10 + §12–§16 验收清单 |

**Phase 2 必须落地的修订验收项**：① 缓存键覆盖全部 **19** 个输入字段且不做量化；② 双端槽位 8 项复杂拓扑单测全绿、无向交换对称；③ `nodeIdSet` / `edgeIndex` / `slotMap` 引用稳定与事务回滚一致性测试全绿；④ `getNodeSnapshot` 契约与多节点同帧通知次数测试全绿；⑤ 既有 7 个 liveDrag 单测与 3 个 Unit + 2 个 E2E 旧几何断言原样全绿。

**仍未解决的风险（非 Phase 2 阻塞）**：55 FPS 与四场景规模能力为 Phase 5 实测假设；500/1500 以上是否需命令式边层依实测结果决定；同步 `applyUpsert` manual 标记（C3）与 MCP pinned 语义（C4）为 Phase 3 前置条件，已在 `PHASE_2_5_FINAL_GATE_REVIEW.md` 中登记。

**本轮边界**：仅更新本架构设计文档；未修改业务代码、数据库 Schema、Migration 或用户数据，未提交或推送；未经人工确认，不进入 Phase 2 实现。

> **修订记录（Revision 5–7）**：§18–§21 在 §12–§17 基础上补充三项最终收口；§12.1 与 §17 的字段计数已按 §18 逐项核对统一为 **19 个字段**（原「16 个」为笔误，修正记录见 §18.2）；§13 的无向对称性在 §19 补充「缺省锚点/槽位」、退化检查与空间方向规则；§13.2 的固定 `slotPitch` 与 clamp 组合在 §20 统一为单侧容量上限与溢出换侧算法。

---

## 18. C2 Revision 5：Cache Key Field Count

### 18.1 逐项核对 `connectionCacheKey()` 的实际缓存键

§12.2 的 `JSON.stringify([...])` 逐位计数如下（共 **19 个字段**）：

| # | 字段 | 来源 | 是否参与几何计算 |
|---:|---|---|---|
| 1 | `context.mode` | 上下文 | 是（决定 `arrow` 与输出语义） |
| 2 | `context.sourceSide ?? null` | 上下文 | 是（源锚点法线） |
| 3 | `context.targetSide ?? null` | 上下文 | 是（目标锚点法线） |
| 4 | `context.sourceSlot?.index ?? 0` | 上下文 | 是（源锚点切向偏移） |
| 5 | `context.sourceSlot?.count ?? 1` | 上下文 | 是（源把手长度收缩） |
| 6 | `context.sourceSlot?.side ?? null` | 上下文 | 是（槽位归属侧一致性） |
| 7 | `context.targetSlot?.index ?? 0` | 上下文 | 是（目标锚点切向偏移） |
| 8 | `context.targetSlot?.count ?? 1` | 上下文 | 是（目标把手长度收缩） |
| 9 | `context.targetSlot?.side ?? null` | 上下文 | 是（槽位归属侧一致性） |
| 10 | `context.backEdge ? 1 : 0` | 上下文 | 是（外侧通道 / 两段曲线） |
| 11 | `n(context.slotPitch ?? 14)` | 上下文 | 是（槽位间距） |
| 12 | `n(fromNode.positionX)` | 源节点盒 | 是 |
| 13 | `n(fromNode.positionY)` | 源节点盒 | 是 |
| 14 | `n(fromNode.width)` | 源节点盒 | 是 |
| 15 | `n(fromNode.height)` | 源节点盒 | 是 |
| 16 | `n(toNode.positionX)` | 目标节点盒 | 是 |
| 17 | `n(toNode.positionY)` | 目标节点盒 | 是 |
| 18 | `n(toNode.width)` | 目标节点盒 | 是 |
| 19 | `n(toNode.height)` | 目标节点盒 | 是 |

**分组核对**：8 个节点盒数值 + 11 个上下文字段 = **19**；`adjacentCount` 已在 §12.1 删除，不再有第 20 个影响几何的字段。`CanvasEdgeNodeBox` 的 `id`（§19 引入，仅用于规范化端点顺序，**不参与曲线几何数值计算**）不进入缓存键，但规范化后的顺序会改变 `from/to` 与 `c1/c2` 的返回顺序，因此 §19 规定：对 `undirected` 模式，缓存键中的节点盒与槽位字段必须按**规范化顺序**写入（见 §19.3），保证同一条无向曲线只占一个缓存条目。

### 18.2 字段数量描述统一

- §12.1 表格逐项展开后实际对应 **19 个字段**，其正文中「全部 16 个数值/枚举字段」、§17「全部 16 个输入字段」为计数笔误；统一修订为 **19 个字段**，历史文字保留作为审查记录。
- Phase 2 验收项同步更新为：「缓存键覆盖全部 **19** 个输入字段且不做坐标量化」。
- 完整数值决策不变：不做 0.01 量化，仅规范 `-0`，`NaN`/`Infinity` 抛错且不写缓存；LRU 4096 与跨画布清理策略不变。

### 18.3 简单方案 vs 复杂方案（沿用 §12.4）

键构造仍采用简单的完整数值 `JSON.stringify`（19 字段，约 120–140 字节）；若 Phase 5 实测出现 GC 抖动，再评估结构化数组池，不改变字段覆盖集合。

---

## 19. C2 Revision 6：Undirected Default Symmetry

### 19.1 问题定位

§13 的对称性保证针对「双端槽位由各自 `SlotMap` 查得」的情形；当调用方只传 `{ mode: 'undirected' }`、不传任何 `sourceSide/targetSide/sourceSlot/targetSlot` 时，必须额外规定**端点规范化 + 默认锚点 + 默认槽位交换规则**，否则自动锚点推导可能因 `from/to` 参数顺序不同而翻转法线方向。

### 19.2 规范化端点（无向模式）

```ts
export type CanvasEdgeNodeBox = {
  id?: string            // 新增可选字段（向后兼容，旧测试 4 字段仍通过）
  positionX: number
  positionY: number
  width: number
  height: number
}
```

对 `mode === 'undirected'`：
1. **端点规范化（只用于稳定定序与缓存）**：计算规范化键 `canonicalKey(box) = [box.id ?? '', box.positionX, box.positionY, box.width, box.height]` 的字典序比较；令 `canonical = keyA <= keyB ? [A, B] : [B, A]`，`reversed = (canonical[0] !== fromNode)`；
2. **身份相同的自环**：若 `boxA.id` 与 `boxB.id` 均存在且相等（同一节点自环），返回 `null`；
3. **不同 ID 节点不因身份规范化被判无效**：`canonicalKey` 相等（例如不同 ID 但几何完全重合）**不作为返回 `null` 的依据**，继续进入实际锚点与曲线计算；
4. **所有默认锚点、槽位与曲线计算都在 `canonical` 顺序上完成**；若 `reversed`，输出时把 `from/to`、`sourceSide/targetSide`、`sourceSlot/targetSlot`、`c1/c2`、`bezierPoints` 角色互换回调用方顺序，`label` 与 `bounds` 不变，`arrow` 恒为 `null`；
5. **独立几何有效性检查（见 §19.5）**：在计算完实际锚点与曲线后执行，任何退化均返回 `null` 且**不写入缓存**。

> 生产渲染中 `CanvasEdgeItem` 始终传入 `id: CanvasNode.id`，规范化顺序与节点身份严格绑定；旧单测/E2E 不传 `id` 时按几何元组定序，因端点不同仍稳定。

### 19.3 默认锚点与双端槽位交换规则

**核心原则**：`canonical` 顺序只负责稳定计算与缓存；**实际锚点朝向由节点空间相对位置决定**，不能因为 `canonical[0]` 排序靠前就默认它一定在左侧或上方。

以两端中心差 `dx = canonical[1]中心.x - canonical[0]中心.x`、`dy = canonical[1]中心.y - canonical[0]中心.y` 判定主轴：

| 空间情形 | 判定条件 | 默认锚点（在 `canonical` 顺序上） |
|---|---|---|
| 水平 · `canonical[0]` 实际在左侧 | `|dx| ≥ 1.1·|dy|` 且 `dx > 0` | `canonical[0].right → canonical[1].left` |
| 水平 · `canonical[0]` 实际在右侧 | `|dx| ≥ 1.1·|dy|` 且 `dx < 0` | `canonical[0].left → canonical[1].right` |
| 垂直 · `canonical[0]` 实际在上方 | `|dx| < 1.1·|dy|` 且 `dy > 0` | `canonical[0].bottom → canonical[1].top` |
| 垂直 · `canonical[0]` 实际在下方 | `|dx| < 1.1·|dy|` 且 `dy < 0` | `canonical[0].top → canonical[1].bottom` |
| **中心完全重合（无向模式兜底）** | `dx === 0 && dy === 0` | 确定性默认锚点 `canonical[0].right → canonical[1].left`；该组合在 `canonical` 顺序上计算、输出时按调用方顺序互换，因此 `(A,B)` 与 `(B,A)` 仍满足无向曲线对称性且 `arrow === null`；随后必须执行 §19.5 实际锚点与曲线有效性检查 |

| 情形 | 默认槽位 |
|---|---|
| 缺省 `sourceSlot`/`targetSlot` | 各自缺省 `{index:0, count:1, side: 对应锚点侧}`，`slotPitch = context.slotPitch ?? 14` |
| 多连接场景（显式传入来自 `SlotMap` 的槽位） | 锚点侧由 `SlotMap[nodeId][side]` 决定，与 `from/to` 顺序无关；交换 `(A,B)` ↔ `(B,A)` 时，把 `sourceSlot` 与 `targetSlot` **连同其所属节点一起交换**：新 `sourceSlot = 原 targetSlot`，新 `targetSlot = 原 sourceSlot`，槽位内 `index/count/side` 数值不变 |

**缓存键一致性**：`connectionCacheKey()` 对 `undirected` 模式先按 §19.2 规范化顺序排列节点盒与槽位，再生成 **19 字段**键；因此 `(A,B)` 与 `(B,A)` 命中同一缓存条目。

**「同一条曲线」的精确定义**：`pointOnCubic(A→B, c1, c2, t) === pointOnCubic(B→A, c2', c1', 1-t)`（控制点集合相同、方向相反），`label` 相同、`bounds` 相同、`arrow` 均为 `null`。对称单测按此定义逐点断言，而不是断言两个有序点数组字面相等。

**有向模式豁免**：`mode === 'directed'` 不执行 §19.2 端点规范化，严格保持 `agent_journey_edges` 的 from→to、`journey_record_links` 的 event→record 与 `sequence` 的旧→新方向。

### 19.4 无向对称性测试（四类空间方向）

1. **缺省参数无向对称**：`getConnectionGeometry(A, B, { mode: 'undirected' })` 与 `(B, A)`，20 个 `t` 采样点满足 `B(t) === B'(1-t)`（误差 ≤1e-9），`label`、`bounds` 相等，`arrow === null`；
2. **四种空间方向的参数交换测试**：分别构造 `canonical[0]` 在左 / 右 / 上 / 下的四种布局，断言四种默认锚点组合符合 §19.3 表格，并逐一交换参数验证曲线对称；
3. **ID 排序与空间方向相反的测试**：令 `A.id < B.id` 但 `A` 在 `B` 右侧（及下方），确认锚点按空间相对位置而非 ID 顺序选定，交换参数后曲线一致；
4. **无向边双端槽位交换测试**：在 `SlotMap` 含 5 条同侧连接的拓扑下，交换 `(A,B)` ↔ `(B,A)` 并同步交换 `sourceSlot`/`targetSlot`，逐点比对曲线与锚点坐标一致、无向零箭头、缓存键命中同一条目；
5. **一致性断言**：交换前后 `label`、`bounds`、`arrow === null` 相同，反向采样逐点一致；`directed` 模式不启用端点规范化；
6. **中心完全重合对称性**：不同 ID、中心完全重合（相同尺寸与不同尺寸各一组），默认锚点按 §19.3 兜底 `canonical[0].right → canonical[1].left`，`(A,B)` 与 `(B,A)` 反向采样逐点一致、`arrow === null`，且不因几何重合被判无效（仍执行 §19.5 检查）；
7. **中心重合强制锚点退化**：强制两端使用同一侧同一槽位导致实际锚点重合时返回 `null` 且不写缓存；`directed` 模式在相同输入下仍保留原始 `from → to` 方向，不应用无向规范化。

### 19.5 独立几何有效性检查（退化规则）

**统一错误处理契约**：内部辅助函数 `connectionCacheKey()`（§12.2）对非法输入抛出可诊断异常；公开 API `getConnectionGeometry()` 必须捕获该异常与全部非法输入，**返回 `null`、不写缓存、不将异常传播至 Canvas 渲染层**。非法输入包括：`NaN`、`Infinity`、`-Infinity`、非法槽位 `index/count`、非法 `slotPitch`、非正数节点宽高。

规范化与锚点计算完成后，按以下顺序逐项检查；**任一失败即返回 `null`，且不得写入缓存**：

0. **公开 API 非法输入捕获**：在调用 `connectionCacheKey()` 与几何计算外层用 `try/catch` 包裹，捕获内部诊断异常并返回 `null`（不改缓存）；
1. **实际锚点重合检查**：计算 `P0 = sourceAnchor`、`P3 = targetAnchor`，若 `|P3 - P0| < EPS`（`EPS = 1e-6`）→ 返回 `null`；
2. **数值有效性检查**：`P0/C1/C2/P3/label/bounds/arrow` 全部关键字段必须为有限数，出现 `NaN` / `Infinity` / `-Infinity` → 返回 `null`；
3. **最终曲线退化检查**：~~`length === 0`~~（**历史方案，已废弃**；正式字段为 `chordLength`，端点弦长为零不自动等同曲线退化）；正式规则见 §24.7 两阶段有效性检查：四点全同或 `t = 0.25 / 0.5 / 0.75` 三点重合（误差 ≤ `EPS`）→ 返回 `null`；
4. **缓存写入门槛**：仅以上全部通过后，才以 19 字段键写入缓存；非法输入与退化输出一律不写缓存。

**四类 Degeneracy 场景判定**：

| 场景 | 判定依据 | 结果 |
|---|---|---|
| 不同 ID、**几何完全重合（含中心重合）** | `canonicalKey` 不判无效；无向模式按 §19.3 兜底 `canonical[0].right → canonical[1].left` 得实际锚点，再执行步骤 1–3 | 锚点不重合且曲线非退化则正常产出、交换对称；若显式锚点/槽位导致锚点重合则返回 `null` |
| 不同 ID、**几何部分重叠** | 锚点与曲线非退化即正常产出；不因重叠本身判无效 | 正常产出曲线（重叠交叉交由 Phase 5 布局惩罚处理） |
| **相同中心点、不同宽高** | 由两端实际锚点是否重合与曲线是否退化决定 | 锚点不重合则正常产出；重合则 `null` |
| 同一 ID 自环 / 非法输入 / 锚点重合 / 零长度曲线 | 见 §19.5 步骤 0–3 | `null`，不写缓存，异常不传播 |

### 19.6 退化与非法输入测试

1. 不同 ID、几何完全重合：缺省锚点非重合时产出曲线、交换对称；强制同侧同槽位导致锚点重合时返回 `null` 且不写缓存；
2. 不同 ID、几何部分重叠：正常产出曲线，不误判为无效；
3. 相同中心点、不同宽高：分别验证锚点重合与不重合两种入参；
4. 正常不同 ID 节点的无向参数交换对称性（含 §19.4 四类方向）不被身份规范化破坏；
5. **公开 API 非法输入**：`NaN` / `Infinity` / `-Infinity` / 非法槽位 `index/count` / 非法 `slotPitch` / 非正数节点宽高均返回 `null`、不抛异常，且缓存条目数不变（通过 `getCacheSizeForTest()` 断言）；
6. **内部 cache key 异常行为**：`connectionCacheKey()` 对同类非法输入抛出明确异常（`non-finite geometry input` / `invalid geometry input` / `invalid slot input`），保留可诊断性；
7. **渲染层不崩溃**：把非法节点盒注入 `CanvasEdgeItem` 渲染路径，断言公开 API 返回 `null` 且组件不抛错、其余边正常绘制；
8. **中心重合退化补充**：不同 ID、中心完全重合、相同/不同尺寸下 `(A,B)` 与 `(B,A)` 对称；强制锚点重合返回 `null`；`directed` 保留原始 `from → to`；
9. 退化输出（锚点重合 / 零长度 / 非有限字段）均返回 `null` 且不写缓存。

---

## 20. C2 Revision 7：High-density Anchor Slots

### 20.1 固定间距策略（正常密度）

常量：`PAD = 16`（锚点距节点边角最小内缩，与既有 clamp `[16, size-16]` 一致）、`NOMINAL_PITCH = 14`、`MIN_PITCH = 4`（世界坐标下 1.6–2.2px 线宽 + 约 1.8px 呼吸位的最小可分辨间距）。

对边长 `L` 的一侧，可用跨度 `usable = L - 2 * PAD`：
- 若 `count <= 1`：锚点居中，`pitch = 0`；
- 若 `count > 1` 且 `(count - 1) * NOMINAL_PITCH <= usable`：采用**固定间距 14**，居中排布，坐标 `PAD + usable/2 + (i - (count-1)/2) * 14`。

### 20.2 单侧间距策略（统一算法，§20.3 方案 B）

对边长 `L` 的一侧，`usable = L - 2 * PAD`，**单侧最大视觉可分辨槽位数** `maxDistinguishable = usable <= 0 ? 0 : floor(usable / MIN_PITCH) + 1`。

设该侧实际分配槽位数 `k`（**必有 `k ≤ maxDistinguishable`**）：
- `k <= 1`：锚点居中，`pitch = 0`；
- `k > 1` 且 `(k - 1) * NOMINAL_PITCH <= usable`：固定间距 `pitch = NOMINAL_PITCH = 14`，居中排布；
- `k > 1` 且 `(k - 1) * NOMINAL_PITCH > usable`：自适应间距 `pitch = usable / (k - 1)`，因为 `k ≤ floor(usable / 4) + 1`，必有 `pitch >= MIN_PITCH = 4`；锚点 `PAD + i * pitch`（`i = 0..k-1`）。

**单侧永不压缩到 `MIN_PITCH` 以下**；超出 `maxDistinguishable` 的连接按 §20.3 换侧溢出，而不是继续缩小同侧间距。

### 20.3 单侧容量、溢出与饱和边界（最终算法）

**`maxDistinguishable` 是单个节点单侧的最大视觉可分辨槽位数，不是整个节点的总容量。** 整节点理论总容量为四侧 `maxDistinguishable` 之和。

| 节点边长 | 单侧 `usable` | 单侧 `maxDistinguishable`（pitch ≥ 4） | 整节点四侧合计 |
|---|---:|---:|---:|
| 48 × 48 | 16 | **5** | 20 |
| 240 × 180（水平边） | 208 | **53** | 53 + 53 + 38 + 38 = 182 |
| 240 × 180（垂直边） | 148 | **38** | 同上 |
| ≤ 32 × ≤ 32 | ≤ 0 | **0** | 0（该节点不分配锚点，相关边返回 `null`） |

**`buildAnchorSlots` 最终分配流程（§20.3 方案 B）**：
1. 按 §13.2 稳定排序（`counterpart.nodeId → relationshipType → edge.id`）得到待分配连接序列；
2. 第一轮：为每个侧面分配不超过该侧 `maxDistinguishable` 的槽位，已分配槽位间距 ≥ `MIN_PITCH`；
3. 第二轮：超出部分按固定侧序 `right → bottom → left → top` 尝试分配到其他仍有容量的侧面，仍按同一稳定键排序，更新 `AnchorSlot.side`；
4. 第三轮：四侧全部饱和后，剩余连接**不分配锚点**，`getConnectionGeometry` 返回 `null` 不绘制，渲染层记录 `data-overflow-edges` 计数；
5. **硬约束**：禁止任何 clamp 导致不同连接落在相同锚点；禁止任何锚点越出 `[PAD, L - PAD]`；已分配的单侧槽位间距必须 ≥ `MIN_PITCH`。

**能力边界（不宣称无限制保证）**：单侧超过 `maxDistinguishable` 时不再压缩间距，而是换侧或溢出跳过；当 `scale < 0.5` 时 4px 世界间距在屏幕上 < 2px，仍可能出现低缩放视觉合并，属显示分辨率边界而非几何退化，Phase 5 可用 LOD（低缩放仅绘制选中/高亮边）缓解。

### 20.4 方案成本比较

| 方案 | 成本 | 结论 |
|---|---|---|
| A. 固定 pitch + 边界 clamp（第一版） | 最低，但高密度下多个索引被 clamp 到同一坐标，违反不重叠约束 | **否决** |
| B. 单侧容量上限 + 自适应间距（≥ `MIN_PITCH`）+ 溢出换侧 + 饱和跳过（本节） | 中等：`buildAnchorSlots` 纯函数约 40 行分配逻辑，复杂度 `O(E log E)` | **Phase 2 采用** |
| C. 完整边捆绑 / 正交通道路由 | 高，需引入路由求解器 | Phase 5 若实测不足再评估 |

### 20.5 高密度槽位测试（与 §20.3 算法一致）

**48×48 精确公式核对**（`usable = 16`、`PAD = 16`、`NOMINAL_PITCH = 14`、`MIN_PITCH = 4`、`maxDistinguishable = floor(16/4)+1 = 5`）：

| 同侧连接数 | 实际间距 | 分配结果 |
|---:|---:|---|
| 1 | 0 | 居中（`16 + 16/2 = 24`） |
| 2 | 14 | 固定间距（`(2-1)*14 = 14 ≤ 16`），锚点 17、31 |
| 3 | 8 | 自适应（`(3-1)*14 = 28 > 16`，`16/(3-1) = 8`），锚点 16、24、32 |
| 4 | 5.33 | 自适应（`16/(4-1) ≈ 5.33`），锚点 16、21.33、26.67、32 |
| 5 | 4 | 自适应（`16/(5-1) = 4`，达到单侧上限） |
| 6 | 原侧最多 5 条 | 第 6 条按 `right → bottom → left → top` 溢出换侧 |
| 8 | 原侧最多 5 条 | 其余 3 条溢出换侧 |

| # | 场景 | 正确预期 |
|---:|---|---|
| 1 | **48×48 / 1、2、3、4、5 条同侧连接** | 按上表逐项断言间距 `0 / 14 / 8 / 5.33 / 4`，全部锚点落在 `[16,32]`、两两不同、无溢出、间距 ≥ `MIN_PITCH=4` |
| 2 | **48×48 / 6 条同侧连接** | 原侧最多 5 条且 `pitch = 4`；第 6 条按 `right → bottom → left → top` 溢出到有容量的下一侧；所有已分配锚点不重合、不越界、稳定排序可复现 |
| 3 | **48×48 / 8 条同侧连接** | 原侧最多 5 条、`pitch ≥ 4`；其余 3 条按稳定排序溢出到其他侧；**不要求 8 条全在同侧，也不允许 `16/7 ≈ 2.286px` 间距**；断言锚点不重合、不越界、溢出计数 = 3 |
| 4 | **48×48 / 20 条连接** | 四侧合计容量 20，全部可分配且每侧 ≤ 5、`pitch ≥ 4`；第 21 条起四侧饱和返回 `null` 不绘制、无重合、无越界、overflow 计数准确 |
| 5 | **240×180 / 水平与垂直边分别验证** | 水平侧 `maxDistinguishable=53`、垂直侧 `38`；8 条同侧均用固定 `pitch=14`，坐标对称且在边界内；54 条同侧触发换侧溢出 |
| 6 | **32×32 退化节点** | 四侧 `usable=0`、`maxDistinguishable=0`，不分配锚点，相关边返回 `null`、无 NaN、不崩溃 |
| 7 | **换侧后不同侧独立性与低缩放记录** | 验证 `right` 与 `bottom` 各自 `count`/`index` 连续且独立；记录 `scale < 0.5` 时 4px 世界间距视觉合并属已知显示边界，不判定为几何失败 |

---

## 21. Final Gate Confirmation

| 项 | 结论 | 依据 |
|---|---|---|
| **C1：共享几何内核与旧 API 兼容策略** | **PASS** | §1–§11 历史依据有效；§18–§20 未改变旧 API 逐字冻结、原子切换组与 5 项移除条件 |
| **C2：边层增量更新方案** | **PASS** | Revision 1–4（§12–§16）+ Revision 5（19 字段缓存键一致性）、Revision 6（无向缺省参数与多连接交换对称）、Revision 7（高密度自适应间距、能力边界与溢出处理）全部闭合 |
| **Phase 2：READY** | **READY** | C1 与 C2 均 PASS；开发输入为 §10 + §12–§20 全部契约、不变量与测试清单 |

**三类状态明确区分**：

| 分类 | 内容 |
|---|---|
| **设计已明确** | 19 字段完整数值缓存键；`sourceSlot`/`targetSlot` 双端槽位与 `SlotMap`；无向规范化端点与缺省对称；正常密度固定间距、高密度自适应间距、溢出换侧与饱和能力边界；`EdgeIndex`/`SlotMap` 引用稳定链；`liveDrag` 快照契约与增量通知；控制点凸包保守视口裁剪；固定种子四场景夹具与指标口径 |
| **代码尚未实现** | `getConnectionGeometry` / `pointOnCubic` / `cubicTangent` / `cubicBounds` / `connectionCacheKey` / `buildEdgeIndex` / `buildAnchorSlots` / `CanvasEdgeItem` / `subscribeChanged` / 视口裁剪 / 全部新增单测与 E2E 切换；旧 API 仍为当前生产实现 |
| **性能尚待 Phase 5 实测** | 50/100、200/500、500/1500、1000/3000 四场景 FPS、p95 帧时间、每帧几何重算次数、Layer 重绘次数、主线程耗时、IPC 次数、缩放平移性能；55 FPS 目标与 500/1500 以上是否需命令式边层均需实测判定 |

**Phase 2 开发前必须落地的修订验收项**：① 缓存键覆盖全部 **19** 个字段且不做坐标量化；② 无向缺省参数、四类空间方向、中心完全重合兜底、ID 排序与空间方向相反、双端槽位交换的对称性测试通过；③ 无向退化检查（不同 ID 几何重合 / 中心重合 / 部分重叠 / 同中心不同尺寸 / 锚点重合 / 零长度）通过且退化输出不写缓存；④ 非法输入契约统一：内部 `connectionCacheKey()` 抛可诊断异常，公开 `getConnectionGeometry()` 捕获并返回 `null`、不写缓存、不传播异常至 Canvas（含 `NaN`/`Infinity`/`-Infinity`/非法槽位/非法 `slotPitch`/非正数宽高）；⑤ 高密度槽位按 §20.3 方案 B 实现，48×48 的 1/2/3/4/5/6/8/20 条精确间距（`0/14/8/5.33/4` + 溢出）、240×180 水平与垂直、32×32 退化场景全部无重合、无越界、单侧间距 ≥ `MIN_PITCH=4`、溢出计数明确；⑥ §10 与 §12–§16 全部既有验收项通过；⑦ 既有 7 个 liveDrag 单测与 3 个 Unit + 2 个 E2E 旧几何断言原样全绿。

**未解决风险（非 Phase 2 阻塞）**：低缩放与超高密度下锚点视觉合并属已记录的能力边界；55 FPS 与四场景规模能力为 Phase 5 实测假设；C3（`applyUpsert` 同步 manual 标记）与 C4（MCP pinned 语义）为 Phase 3 前置条件。

**本轮边界**：仅追加本架构设计文档内容；未修改业务代码、数据库、Migration 或用户数据，未提交或推送；未经人工确认，不进入 Phase 2 实现。

---

## 22. Final Consistency Check（设计一致性核查）

> 本节为**文档设计一致性核查**，不代表任何新增设计已通过代码测试；Phase 2 代码尚未实现，性能仍待 Phase 5 实测。

| # | 核查项 | 结果 | 依据 / 修正位置 |
|---:|---|---|---|
| 1 | §12–§21 是否还有相互矛盾的定义 | **一致** | 已改写 §19.2（不再以 `canonicalKey` 相等判无效）、§19.3（锚点按空间相对位置而非 canonical 顺序）、§20.2–§20.5（统一为单侧 `maxDistinguishable` + 溢出换侧，删除 `16/7≈2.286px` 与「超过上限后仍缩小同侧间距」的矛盾描述）；§18 计数笔误统一说明保留 |
| 2 | `ConnectionContext` 是否始终使用 `sourceSlot` / `targetSlot` | **一致** | §12.1 / §13.1 / §14 / §19.3 / §21 均为 `sourceSlot` / `targetSlot`，`adjacentCount` 已删除，无旧 `slot` 残留定义 |
| 3 | 缓存键是否始终使用 19 个字段 | **一致** | §12.2 逐位 19 项、§18.1 逐项核对表 19 项、§19.3 / §21 均为 19 字段；`id` 仅用于规范化定序，不进入键 |
| 4 | 无向边是否始终保持 `arrow: null` | **一致** | §2.5 / §13.2 / §19.2 / §19.3 / §19.4 / §21 一致；有向模式豁免规范化并保持真实 from→to |
| 5 | 高密度槽位分配与测试是否使用同一算法 | **一致** | §20.1–§20.3 定义方案 B，§20.5 精确表给出 48×48 的 `0/14/8/5.33/4` 间距及 6/8/20 条溢出预期，全部按单侧 `maxDistinguishable`、`pitch ≥ 4`、溢出换侧与饱和跳过编写 |
| 6 | `maxDistinguishable` 是否始终指单侧容量 | **一致** | §20.2 / §20.3 / §20.5 / §21 均明确为「单个节点单侧最大视觉可分辨槽位数」，并给出整节点四侧合计 |
| 7 | 所有退化几何与非法输入是否都不会写入缓存、且错误处理契约统一 | **一致** | §12.2 内部 `connectionCacheKey()` 抛可诊断异常；§19.5 步骤 0–4 公开 `getConnectionGeometry()` 捕获并返回 `null`、不写缓存、不传播异常；§19.6 测试 5–9 与 §21 验收项 ④ 覆盖 |
| 8 | C1 / C2 的 PASS 判定是否有明确验收依据 | **一致** | §21 列出 C1 PASS（§1–§11 历史依据 + §18–§23 未变更兼容策略）、C2 PASS（Revision 1–10 全部闭合）与 Phase 2 七项落地验收项 |
| 9 | Phase 2 READY 是否与新增测试条件一致 | **一致** | §21 验收项已同步纳入 §19.4 四类方向 + 中心重合对称、§19.6 退化与非法输入、§20.5 48×48 精确间距表与高密度场景；代码尚未实现，READY 指设计基线就绪 |

**最终结论维持**：**C1 PASS / C2 PASS / Phase 2 READY**；设计已明确、代码尚未实现、性能尚待 Phase 5 实测。未经人工确认，不进入 Phase 2 实现。

---

## 23. Revision 8–10：Phase 2 Final Gate 定点修订记录

> 本轮为定点设计修订，已同步改写 §12.2、§19.3–§19.6、§20.5、§21、§22 中的冲突表述，并保留本记录作为修订依据。**未新增任何代码测试，所有新增测试预期均属设计规格。**

### 23.1 Revision 8：高密度槽位测试预期对齐（§20.1–§20.5、§22）
- 修复 §20.5 原第 1 项「4 条同侧连接」同时写「固定 `pitch=14`」与「自适应 `16/3`」的自相矛盾；新增 48×48 精确公式表（`1→0`、`2→14 固定`、`3→8`、`4→5.33`、`5→4`、`6→原侧 5 条 + 溢出 1`、`8→原侧 5 条 + 溢出 3`），并校验 `(2-1)*14=14 ≤ usable=16` 故 2 条为固定间距，3/4/5 条为自适应且 ≥ `MIN_PITCH=4`。
- §20.1–§20.3 算法与 §20.5 测试预期、§22 核查项 5 完全一致；§20.3 溢出算法未改动。

### 23.2 Revision 9：中心完全重合默认锚点（§19.2–§19.6、§21、§22）
- §19.3 四象限表新增兜底行：`dx === 0 && dy === 0`（无向模式）采用 `canonical[0].right → canonical[1].left`，在 canonical 顺序上计算、输出按调用方顺序互换，保证 `(A,B)` 与 `(B,A)` 对称且 `arrow === null`。
- 不同 ID、几何完全重合的节点不因几何重合被判无效；仍执行 §19.5 实际锚点与曲线有效性检查，锚点重合或曲线退化则返回 `null` 且不写缓存。
- §19.4 新增测试 6–7（中心重合相同/不同尺寸、参数交换、强制锚点退化、directed 保留 from→to）；§21 验收项 ② 同步纳入。

### 23.3 Revision 10：非法输入处理契约统一（§12.2、§19.5、§19.6、§21、§22）
- **内部辅助函数 `connectionCacheKey()`**：对 `NaN` / `Infinity` / `-Infinity`、非法槽位 `index/count`、非法 `slotPitch`、非正数节点宽高抛出明确异常（`non-finite geometry input` / `invalid geometry input` / `invalid slot input`），仅用于诊断，不负责决定 Canvas 是否崩溃。
- **公开 API `getConnectionGeometry()`**：捕获上述异常与全部非法输入，返回 `null`、不写缓存、不将异常传播至 Canvas 渲染层。
- §19.6 新增测试 5–9（公开 API 返回 `null` 且缓存条目数不变、内部 cache key 保留可诊断异常、渲染层不崩溃、中心重合退化、退化输出不写缓存）；§21 验收项 ④ 与 §22 核查项 7 同步。

### 23.4 全篇一致性核查（§12–§22）
| 核查范围 | 结果 | 关键证据 |
|---|---|---|
| §12–§22 缓存字段与错误处理 | 一致 | 19 字段（§12.2 / §18.1 / §19.3 / §21）；内部抛异常 vs 公开捕获返回 `null`（§12.2 / §19.5 步骤 0 / §19.6 / §21） |
| §19 无向规范化、默认锚点、参数交换、退化检查 | 一致 | §19.2 规范化、§19.3 四象限 + 中心重合兜底、§19.4 七项对称测试、§19.5 步骤 0–3、§19.6 九项测试 |
| §20 容量计算、间距公式、测试预期 | 一致 | §20.1–§20.3 方案 B 与 §20.5 精确表逐项吻合，无低于 4px 同侧间距、无 clamp 重合 |
| §21 Phase 2 验收条件 | 一致 | 七项验收项覆盖 19 字段、无向对称与中心重合、非法输入契约、高密度精确间距、既有基线 |
| §22 最终一致性核查 | 一致 | 9 项核查已更新并全部标记一致 |

### 23.5 Final Gate Confirmation
**C1：PASS / C2：PASS / Phase 2：READY**。三项问题全部关闭、测试预期与算法一致、公开 API 错误处理契约明确；设计已明确，代码尚未实现，性能尚待 Phase 5 实测。未经人工确认，不进入 Phase 2 实现。

---

## 24. Phase 2 最终接口闭环（Codex Implementation Contract）

> **正式规则索引**：§1–§23 保留为审查历史记录。凡 §1–§23 与本节冲突，**一律以 §24 为准**。本节是可直接交给 Codex 实施 Phase 2 的唯一正式契约；代码尚未实现，性能仍待 Phase 5 实测。

### 24.0 阶段边界与能力表（P0-1 统一）

**Phase 2 采用方案 A：新几何内核与旧渲染调用方分离。** Phase 2 实现新三次贝塞尔内核与独立单测，**不切换现有 Canvas 绘制调用方**；现有绘制继续使用旧二次贝塞尔 API（`getCanvasEdgeGeometry` / `pointOnQuadratic`），保证既有功能与 5 个测试基线零变化。

| 能力 | Phase 2 | 后续集成阶段 |
|---|---|---|
| 新三次贝塞尔几何内核 | 实现 | 复用 |
| 新内核单元测试 | 实现 | 回归 |
| 旧 API 兼容 | 逐字冻结保留 | 过渡，切换后移除 |
| 现有渲染几何切换 | **不切换**（仍用旧二次贝塞尔） | 原子切换 |
| 新内核曲线视口裁剪 | **不提前接入** | 切换后实施并实测 |
| 不改变绘制语义的 memo 优化 | 可以（仅按旧几何 props 隔离） | 继续优化 |
| `EdgeIndex` / `LiveDragStore` 增量基础设施 | 实现（不依赖新内核绘制） | 复用 |
| Journey `backEdge` 正式集成 | **不实施** | 后续有向连接集成阶段 |

**硬约束**：不得让旧二次贝塞尔绘制使用新三次贝塞尔包围盒进行裁剪；`CanvasEdgeItem` 的 Phase 2 memo 改造只优化 React 重渲染边界，不改变现有绘制公式、标签宽度或 hit-test；新内核与新裁剪必须在原子切换完成后一起生效。

### 24.1 正式 API 清单与类型定义（P0-2 / P1-2 / P1-3 / P1-5）

```ts
// ===== shared/domain/canvas-edge-geometry.ts（Phase 2 新增正式区；旧区冻结）=====
export type AnchorSide = 'top' | 'right' | 'bottom' | 'left'
export type ConnectionMode = 'undirected' | 'directed'
export type CanvasEdgePoint = { x: number; y: number }

export type CanvasEdgeNodeBox = {
  id?: string                 // 独立 API 可选；正式渲染必须提供（§24.8）
  positionX: number
  positionY: number
  width: number
  height: number
}

/** 单侧槽位；不含 pitch（方案 A，pitch 由 deriveAnchorPitch 推导，见 §24.2） */
export type AnchorSlot = { index: number; count: number; side: AnchorSide }

/** 独立 API / 单测 / 手动连线预览上下文；context 与 mode 必填（P1-3） */
export type ConnectionContext = {
  mode: ConnectionMode
  sourceSlot?: AnchorSlot     // 缺省仅代表「单槽默认」，不代表正式渲染的未分配
  targetSlot?: AnchorSlot
  sourceSide?: AnchorSide     // 显式优先；与 slot.side 冲突视为非法输入（§24.9）
  targetSide?: AnchorSide
  /** 后续 Journey 有向集成阶段保留字段；Phase 2 CanvasEdge 恒不传（§24.3 / §24.4） */
  backEdge?: boolean
  /** 仅独立 API 受控测试/预览可传；合法范围见 §24.9；正式渲染禁用 */
  slotPitchOverride?: number
}

/** 正式 CanvasEdge 渲染上下文（类型级强制已分配槽位、节点身份、无 Journey 状态） */
export type FormalConnectionContext = {
  mode: 'undirected'
  sourceSlot: AnchorSlot
  targetSlot: AnchorSlot
  sourceSide?: AnchorSide
  targetSide?: AnchorSide
  backEdge?: never
  slotPitchOverride?: never
}
export type FormalNodeBox = CanvasEdgeNodeBox & { id: string }

export type ConnectionArrow = { x: number; y: number; angle: number; size: number }
export type ConnectionGeometry = {
  from: CanvasEdgePoint
  to: CanvasEdgePoint
  sourceSide: AnchorSide
  targetSide: AnchorSide
  c1: CanvasEdgePoint
  c2: CanvasEdgePoint
  bezierPoints: [number, number, number, number, number, number, number, number]
  label: CanvasEdgePoint
  bounds: { x: number; y: number; width: number; height: number }
  arrow: ConnectionArrow | null
  /** 两端锚点欧氏弦长（非弧长；Phase 2 不计算弧长） */
  chordLength: number
}

export const ANCHOR_LAYOUT = {
  PAD: 16, NOMINAL_PITCH: 14, MIN_PITCH: 4, EPS: 1e-6,
  ARROW_GAP: 3, ARROW_SIZE: 6.5
} as const

/** 共享的单侧 pitch 推导（方案 A 唯一来源，分配器与内核共用） */
export function deriveAnchorPitch(sideLength: number, count: number): number | null
/** context 必填、mode 必填；不接受隐式默认 mode（P1-3） */
export function getConnectionGeometry(
  fromNode: CanvasEdgeNodeBox, toNode: CanvasEdgeNodeBox, context: ConnectionContext
): ConnectionGeometry | null
export function pointOnCubic(
  p0: CanvasEdgePoint, c1: CanvasEdgePoint, c2: CanvasEdgePoint, p3: CanvasEdgePoint, t: number
): CanvasEdgePoint
export function cubicTangent(
  p0: CanvasEdgePoint, c1: CanvasEdgePoint, c2: CanvasEdgePoint, p3: CanvasEdgePoint, t: number
): CanvasEdgePoint
export function cubicBounds(
  p0: CanvasEdgePoint, c1: CanvasEdgePoint, c2: CanvasEdgePoint, p3: CanvasEdgePoint
): { x: number; y: number; width: number; height: number }
export function connectionCacheKey(
  fromNode: CanvasEdgeNodeBox, toNode: CanvasEdgeNodeBox, context: ConnectionContext
): string

// ===== renderer/src/features/canvas/canvas-edge-index.ts（Phase 2 仅 CanvasEdge）=====
export type EdgeIndex = {
  byNode: Map<string, Set<string>>
  byEdge: Map<string, { fromNodeId: string; toNodeId: string }>
  validEdgeIds: Set<string>
}
/** Phase 2 仅统计 CanvasEdge 槽位饱和；backEdgeNoCorridor 属后续阶段 */
export type EdgeOverflowInfo = { total: number; byReason: { sideSaturated: number } }
export function buildEdgeIndex(edges: readonly CanvasEdge[], nodeIds: ReadonlySet<string>): EdgeIndex
export function affectedEdgeIds(index: EdgeIndex, changedNodeIds: Iterable<string>): Set<string>

// ===== renderer/src/features/canvas/canvas-anchor-slots.ts（仅 CanvasEdge，无 backEdgeOf）=====
export type SlotMap = ReadonlyMap<string, ReadonlyMap<AnchorSide, ReadonlyMap<string, AnchorSlot>>>
export function buildAnchorSlots(
  edges: readonly CanvasEdge[],
  edgeIndex: EdgeIndex,
  nodeBoxes: ReadonlyMap<string, FormalNodeBox>
): { slotMap: SlotMap; overflow: EdgeOverflowInfo }

// ===== renderer/src/features/canvas/canvas-live-drag.ts（既有 API 不变 + 增量扩展）=====
export type LiveDragPosition = { x: number; y: number }
export type ChangedNodeIds = ReadonlySet<string>
getChangedSnapshot(): ChangedNodeIds
subscribeChanged(listener: (changed: ChangedNodeIds) => void): () => void

/** @deprecated Phase 2 现有渲染继续使用；后续原子切换阶段移除 */
export function getCanvasEdgeGeometry(...): CanvasEdgeGeometry | null
/** @deprecated 同上 */
export function pointOnQuadratic(...): CanvasEdgePoint
```

### 24.2 方案 A：pitch 由共享 `deriveAnchorPitch()` 推导（不经 `AnchorSlot` 传递）

**选定方案 A**：`AnchorSlot` 仅含 `{index, count, side}`；分配器与几何内核共用 `deriveAnchorPitch()`，杜绝「分配器用自适应 pitch、内核仍固定 14」的数据通路断裂。

```ts
export function deriveAnchorPitch(sideLength: number, count: number): number | null {
  const usable = sideLength - 2 * ANCHOR_LAYOUT.PAD
  if (usable <= 0) return null
  const maxDistinguishable = Math.floor(usable / ANCHOR_LAYOUT.MIN_PITCH) + 1
  if (count <= 0 || count > maxDistinguishable) return null
  if (count <= 1) return 0
  if ((count - 1) * ANCHOR_LAYOUT.NOMINAL_PITCH <= usable) return ANCHOR_LAYOUT.NOMINAL_PITCH
  return usable / (count - 1)   // 必 >= MIN_PITCH=4
}
```

- **source / target 各自独立推导**：`sourceSideLength = sourceSide ∈ {left,right} ? fromNode.height : fromNode.width`；`targetSideLength = targetSide ∈ {left,right} ? toNode.height : toNode.width`；两端分别调用 `deriveAnchorPitch`，任一端返回 `null` → 公开 API 返回 `null`。
- **锚点坐标**：`offset = (index - (count - 1) / 2) * pitch`，沿该侧切线方向，落在 `[PAD, sideLength - PAD]` 且间距 ≥ `MIN_PITCH`。
- **48×48 验证**（`usable=16`、`maxDistinguishable=5`）：`1→0（居中 24）`、`2→14（固定，17/31）`、`3→8`、`4→5.33`、`5→4`、`6/8→原侧最多 5 条 + 溢出换侧`，与 §20.5 完全一致。
- **缓存键不变**：仍为 19 字段（§24.9）；推导 pitch 完全由已入键的 `node.width/height` 与 `sourceSlot.count/targetSlot.count` 决定；第 11 字段为合法范围受限的 `slotPitchOverride ?? null`（§24.9，正式渲染恒 `null`）。

### 24.3 P0-2 闭环：CanvasEdge 数据模型边界与「缺省槽位 vs 未分配槽位」

**Phase 2 槽位分配器只处理 `CanvasEdge`（无向知识关联边）**：
- `buildAnchorSlots(edges: readonly CanvasEdge[], edgeIndex: EdgeIndex, nodeBoxes: ReadonlyMap<string, FormalNodeBox>)` 不再接收 `backEdgeOf`；`SlotMap` 以 `CanvasEdge.id` 为键；`EdgeIndex` 仅索引 `canvas_edges` 与 `canvas_nodes`；`EdgeOverflowInfo.byReason` 仅含 `sideSaturated`。
- 禁止把 Journey `agent_journey_edges` / `journey_record_links` / `sequence` 状态注入 CanvasEdge 槽位分配器；不引入通用 `ConnectionCandidate` 抽象。Journey 有向连接与 backEdge 属后续集成阶段（§24.4）。

| 场景 | 调用层 | 处理 |
|---|---|---|
| 1. 独立调用几何 API，未提供 slot | 单测 / 手动预览 | 允许缺省，单槽默认 `{index:0,count:1,side}`；pitch 为 0（居中） |
| 2. 正式渲染，SlotMap 已分配两端 | `CanvasEdgeItem`（后续集成阶段） | 传入 `FormalConnectionContext` + `FormalNodeBox`，正常绘制 |
| 3. 正式渲染，SlotMap 无该边记录 | `CanvasEdgesLayer` | **不绘制**，计入 `overflow.byReason.sideSaturated`，**禁止隐式转默认槽位** |
| 4. 仅一端分配成功 | `CanvasEdgesLayer` | **不绘制**，计入 `overflow.total` |
| 5. 两端均未分配 | `CanvasEdgesLayer` | **不绘制**，计入 `overflow` |
| 6. 节点四侧全部饱和 | `buildAnchorSlots` | 不分配槽位；同场景 3–5 |

**类型级保证**：`CanvasEdgeItem` 的 `slots: { source: AnchorSlot; target: AnchorSlot } | null` 为 `null` 时直接跳过；`FormalConnectionContext` 要求 `sourceSlot`/`targetSlot` 必填、`mode:'undirected'`、`backEdge?: never`、`slotPitchOverride?: never`，编译期阻止漏传槽位或混入 Journey 状态。

### 24.4 后续 Journey backEdge 外侧通道设计契约（非 Phase 2 实现任务）

> 本节是**后续有向连接集成阶段**的设计契约，不属于 Phase 2 CanvasEdge 实现范围；Phase 2 `buildAnchorSlots` 不处理任何 backEdge。

1. **同向外侧通道约束**：一条回边两端**必须采用相同的外侧方向**（`bottom → bottom` 或 `top → top`）。**禁止** `bottom` 与 `top` 混用——当前无法为两端不同外侧方向给出可验证的几何定义，故直接禁止；不允许 source/target 独立换到不同外侧方向。
2. **回退顺序**：默认 `bottom → bottom`；若任一端 `bottom` 容量不足，整体回退尝试 `top → top`；仍不足则**不分配槽位**，计入 `overflow.byReason.backEdgeNoCorridor` 并跳过绘制，**绝不降级为普通连接或被普通换侧静默覆盖**。
3. **通道几何定义**：外侧通道 `laneY = max(maxBottomA, maxBottomB) + CORRIDOR_GAP`（bottom 情形）或 `min(minTopA, minTopB) - CORRIDOR_GAP`（top 情形）；两端控制点 `P1/P2` 落在通道上，使整段曲线位于两节点盒外侧，不穿过节点；集成测试用 20 点采样验证无穿盒。
4. **优先级**：后续分配器先为回边保留同向通道槽位，普通连接仅使用剩余容量；普通连接换侧仍按 `right → bottom → left → top`。
5. **语义隔离**：`canvas_edges`（无向）不共享 backEdge 语义；`agent_journey_edges` 的 `branch_from / revises / retries` 非相邻边才可能标记回边，且保持真实 `from → to`。

### 24.5 P0-4 闭环：LiveDrag 实时坐标到几何输入的完整数据流

**实时坐标类型**：`getNodeSnapshot(nodeId): LiveDragPosition | null`，其中 `LiveDragPosition = { x: number; y: number }`（世界坐标，与 `canvas_nodes.position_x/y` 同坐标系）。

1. 用户拖动节点 → `onDragMove` 调用 `liveDrag.set(nodeId, e.target.x(), e.target.y())`，写入 `pending`，rAF 合并为每帧一次 `snapshot` 替换。
2. flush 调用 `notifyNode(nodeId)`，仅该节点的订阅者被通知；`CanvasEdgesLayer` 无全局 `liveDrag.subscribe`。
3. 相邻 `CanvasEdgeItem` 收到通知后读取**两端**的最新实时快照：`liveDrag.getNodeSnapshot(edge.fromNodeID)` 与 `liveDrag.getNodeSnapshot(edge.toNodeID)`。
4. **实时坐标覆盖正式 nodes state**：`LiveDragPosition` 优先于 React `nodes` 中该节点的 `positionX/Y`；仅覆盖被拖动节点，其余端点用正式 state。
5. 将覆盖后的节点盒传入几何计算；**仅受影响边重新计算**，其余边 memo/缓存命中。
6. 拖动期间 `sourceSide / targetSide / sourceSlot / targetSlot` **保持不变**（不逐帧重分配锚点）；锚点重分配只在 `edges` 或 `nodes` 集合/尺寸变化（含 dragend 提交）时随 `slotMap` 重建发生。
7. `dragend`：`CanvasPage.tsx:1432` 先 `liveDrag.clear(nodeId)`（取消 pending rAF、删除临时坐标、通知 `null`），再 `setNodes` 提交最终坐标；两者在同一事件处理中完成，渲染读取到的最终值等于正式 state，**无闪跳**。
8. 缓存感知：覆盖后的 `fromNode.positionX/Y` 与 `toNode.positionX/Y` 直接进入 19 字段缓存键，实时位置变化自然产生新键，仅受影响边缓存未命中。

**伪代码（按实际数据结构书写）**：

```ts
// CanvasEdgeItem 内部（subscribeNode 触发后）
const fromLive = liveDrag.getNodeSnapshot(edge.fromNodeID)
const toLive = liveDrag.getNodeSnapshot(edge.toNodeID)

const fromBox: CanvasEdgeNodeBox = {
  ...fromNode,
  id: fromNode.id,
  positionX: fromLive?.x ?? fromNode.positionX,
  positionY: fromLive?.y ?? fromNode.positionY
}
const toBox: CanvasEdgeNodeBox = {
  ...toNode,
  id: toNode.id,
  positionX: toLive?.x ?? toNode.positionX,
  positionY: toLive?.y ?? toNode.positionY
}

// Phase 2：现有渲染路径继续使用旧二次贝塞尔 API（P0-1，绘制语义不变）
const legacyGeometry = getCanvasEdgeGeometry(fromBox, toBox)

// 后续集成阶段（原子切换后）才使用新内核：
// const geometry = getConnectionGeometry(fromBox, toBox, formalContext)
```

### 24.6 P1-1 闭环：无向边缓存命中后的方向恢复

**缓存内部只保存规范化方向的 `ConnectionGeometry`**：`canonical = keyA <= keyB ? [A,B] : [B,A]`；输入 `(A,B)` 与 `(B,A)` 共享同一缓存条目。

- 每次调用（**无论缓存命中或未命中**）先计算 `reversed`，再对规范化结果执行同一条恢复路径 `restoreDirection(canonicalGeometry, reversed)`，**返回全新对象，绝不修改缓存中的原始对象**。
- `reversed === true` 时互换具有方向语义的字段：`from ↔ to`、`sourceSide ↔ targetSide`、`sourceSlot ↔ targetSlot`、`c1 ↔ c2`、`bezierPoints` 按 `[P3,C2,C1,P0]` 重排（曲线点集相同、方向相反）。
- 无方向语义字段保持不变：`bounds`、`label`、`arrow`（无向恒 `null`）。
- **测试契约**：连续调用 `(A,B)`（未命中）与 `(B,A)`（命中）后，断言 `getCacheSizeForTest() === 1`、缓存原对象未被修改、两次返回均满足 `B(t) === B'(1-t)`（20 点采样）、`label`/`bounds` 相等、`arrow === null`。

### 24.7 数值契约：采样、切线、弦长与退化

| 函数 / 字段 | 正式契约 |
|---|---|
| `pointOnCubic(p0,c1,c2,p3,t)` | `t` 为有限数时自动 clamp 到 `[0,1]`；**始终返回 `CanvasEdgePoint`**（不返回 `null`）；`t` 非有限或控制点非有限抛 `Error('non-finite cubic input')`（内部可诊断异常，公开调用方先校验或捕获） |
| `cubicTangent(p0,c1,c2,p3,t)` | 同样 clamp `t`；返回切向量 `B'(t)`；当 `|B'(t)| < EPS` 或输入非有限时返回 `{x:0,y:0}`，**绝不产生 NaN** |
| 箭头角度 | `getConnectionGeometry` 在 `mode==='directed'` 时要求 `|B'(1)| >= EPS`，否则视为退化返回 `null`；正常时 `angle = atan2(B'(1).y, B'(1).x)`，箭头尖点 = `B(1) - normalize(B'(1))*3` |
| `chordLength` | P0 与 P3 的欧氏距离（**弦长，不是弧长**）；Phase 2 不引入弧长计算 |
| 连接有效性检查 | ① 两端实际锚点重合（`|P3-P0| < EPS`）→ `null`（连接无效，不等同于曲线退化）；② 关键字段非有限 → `null`；③ **曲线几何退化**：`P0/C1/C2/P3` 四点两两距离均 `< EPS`，或 `t=0.25/0.5/0.75` 三点重合（误差 ≤ `EPS`）→ `null` |
| 短曲线 | `chordLength` 很小但控制点非全同、采样点不重合 → **正常绘制**；不得仅因 `chordLength === 0` 判无效（锚点重合已由 ① 单独拦截） |

### 24.8 无 ID 节点无向规范化边界

- **正式渲染强制 ID**：`FormalNodeBox.id: string`（`CanvasNode.id`），`canonicalKey` 由身份唯一确定。
- **独立 API / 旧测试兼容**：`id` 可选，按 `[id ?? '', positionX, positionY, width, height]` 定序；两端几何不同则交换对称可证明。
- **明确拒绝不可证明输入**：两端均无 `id` 且几何元组完全相同时**返回 `null`**（不承诺交换对称）。
- **不同 ID 几何完全重合**：`canonicalKey` 因 ID 可分，按 §19.3 兜底 `canonical[0].right → canonical[1].left`，仍执行 §24.7 有效性检查；不因几何重合判无效。

### 24.9 缓存契约（19 字段完整数值 + 生效 side 优先级 + `slotPitchOverride` 合法范围）

- **side 优先级**：`effectiveSourceSide = sourceSide ?? sourceSlot?.side ?? derivedSourceSide`（target 同理）；`sourceSide` 与 `sourceSlot.side` 冲突 → 非法输入，公开 API 返回 `null`、不写缓存。缓存键 #2/#3 写入**最终生效 side**，#6/#9 写入 `slot.side`。
- **19 字段正式清单**：1 `mode`、2 `effectiveSourceSide`、3 `effectiveTargetSide`、4 `sourceSlot.index`、5 `sourceSlot.count`、6 `sourceSlot.side`、7 `targetSlot.index`、8 `targetSlot.count`、9 `targetSlot.side`、10 `backEdge`（Phase 2 CanvasEdge 恒 `0`）、11 `slotPitchOverride ?? null`、12–15 `fromNode` 四数值、16–19 `toNode` 四数值。无向模式按规范化顺序写入节点盒与槽位。
- **P1-2 `slotPitchOverride` 合法范围**：① 必须为有限数值（`NaN` / `Infinity` / `-Infinity` 拒绝）；② `count > 1` 时必须满足 `MIN_PITCH(4) <= override <= usable / (count - 1)`，不得越界或重叠；③ **不绕过** `deriveAnchorPitch()` 的 `maxDistinguishable` 容量检查；④ `count <= 1` 时仅允许省略；⑤ **不进入正式 CanvasEdge 渲染**（`FormalConnectionContext.slotPitchOverride?: never`），仅用于独立 API 受控测试或特殊预览；⑥ 非法值 → 公开 API 返回 `null`、不写缓存。
- **精度与失效**：完整 IEEE-754 数值、仅规范 `-0`、不做 0.01 量化；纯函数无需显式失效，LRU 4096，切画布/卸载 `clearGeometryCache()`。
- **错误处理**：`connectionCacheKey()` 抛可诊断异常（`non-finite geometry input` / `invalid geometry input` / `invalid slot input` / `invalid side conflict`）；公开 `getConnectionGeometry()` 捕获并返回 `null`、不写缓存、不向 Canvas 传播。

### 24.10 视口裁剪阶段边界与后续尺寸依据（P1-4）

- **Phase 2 不实施新内核曲线视口裁剪**（P0-1）；不把任何未经验证的标签宽度估算值作为 Phase 2 性能验收条件。
- **后续集成阶段的标签边距依据**：标签内容取自真实 `edge.relationshipType`（CanvasEdgesLayer 与 `estimateWidth` 同源，Journey 三类线各自独立标签规则需分别处理）；字体 `-apple-system, 'PingFang SC', 'Segoe UI', sans-serif`（`KONVA_FONT`）、字号 `9.5`、常规字重；中日韩全角按 1em、半角按 0.56em（`JourneyGroupShape.tsx:285` 的 `estimateWidth`）仅作保守估算，**集成阶段必须用 Konva `Text.getTextWidth()` 真实测量值校验并取更大者**。
- 曲线包围盒仍取 `cubicBounds` 控制点凸包；箭头、脉冲光点、选中删除控件均纳入保守扩展边距；**标记为「待集成阶段用真实渲染尺寸验证」，当前不声称已证明安全**，且必须保证 false negative = 0。

### 24.11 实施者 15 问速查索引

| # | 问题 | 依据 |
|---:|---|---|
| 1 | 正式 API 有哪些 | §24.1 |
| 2 | 各 API 输入输出类型 | §24.1 |
| 3 | 哪些参数可省略 | §24.1 / §24.3（`context.mode` 必填；独立 API 可省 slot；正式渲染不可） |
| 4 | 哪些输入必须拒绝 | §24.7 / §24.8 / §24.9 |
| 5 | slot 在何阶段分配 | §24.3（`buildAnchorSlots`，仅 CanvasEdge） |
| 6 | pitch 在何阶段计算 | §24.2（`deriveAnchorPitch`，内核按两端各自计算） |
| 7 | overflow 如何传递 | §24.3（`EdgeOverflowInfo.byReason.sideSaturated` → `data-overflow-edges`） |
| 8 | edgeIndex 如何构建 | §24.5 / §3.1 / §14 |
| 9 | 节点移动如何找受影响边 | §24.5（`edgeIndex.byNode` + `affectedEdgeIds`） |
| 10 | 几何缓存命中与失效 | §24.6 / §24.9 / §12.3 |
| 11 | 节点订阅如何通知 | §24.5 / §15（`subscribeNode` + `subscribeChanged`） |
| 12 | 多节点同帧如何合并 | §15.2 / §24.5（rAF + `pending` Map 去重） |
| 13 | 如何避免整层 React 重渲染 | §24.0 / §24.5（Phase 2 不改绘制语义的 `React.memo` + 移除全局订阅） |
| 14 | 如何安全视口裁剪 | §24.10（**Phase 2 不实施**，后续基于真实渲染尺寸验证） |
| 15 | 如何验证无向交换对称 | §24.6 / §19.4 / §24.8（20 点 `B(t)===B'(1-t)`、`label`/`bounds` 相等、`arrow===null`、缓存反向恢复） |

### 24.12 测试契约总表（与 Phase 2 范围一致）

| 类别 | 必测项与预期 |
|---|---|
| 几何算法 | 普通三次贝塞尔、四方向锚点、显式 side 与冲突拒绝、必填 `mode`、独立 API 缺省 slot、48×48 高密度 pitch `0/14/8/5.33/4`、换侧溢出、无向端点交换对称、非有限输入、锚点重合/曲线退化、正常短曲线 |
| 缓存与反向恢复 | 相同输入命中、节点位置/尺寸变化失效、slot 变化失效、`slotPitchOverride` 合法与非法范围、side 变化失效、LRU 淘汰、跨画布清理、非法输入与退化输出不写缓存、**`(A,B)` 未命中 + `(B,A)` 命中后方向恢复一致且缓存原对象不变** |
| 槽位与 overflow | `buildAnchorSlots` 仅接收 CanvasEdge、SlotMap 以 `CanvasEdge.id` 为键、正式渲染缺一端/缺两端槽位不绘制、四侧饱和计 `sideSaturated`、48×48 8 条与 20 条、32×32 退化、无 ID 几何重合返回 `null` |
| LiveDrag 数据流 | `getNodeSnapshot` 返回 `LiveDragPosition \| null`、实时坐标覆盖正式 state、仅受影响边重算、`dragend` 先 `clear` 后 `setNodes` 无闪跳、拖动期间 side/slot 固定、`clearAll` 后订阅者收到 `null` |
| 增量更新 | 单节点移动只影响相邻边、非相邻边不重算、多节点同帧通知合并、无订阅者释放资源、节点删除后索引清理、既有 7 个 liveDrag 单测原样全绿 |
| 旧 API 兼容 | 3 个 Unit + 2 个 E2E 旧几何断言原样全绿（Phase 2 旧渲染调用方与公式不变） |
| **延期测试（不在 Phase 2）** | Journey backEdge 外侧通道与容量回退测试、新内核曲线视口裁剪基于真实 `Text.getTextWidth()` 的安全边界测试、Phase 5 四场景 FPS 压测 |

### 24.13 全篇一致性清单与 Phase 2 实施范围

| 历史/冲突条款 | 处置 |
|---|---|
| §2.4 / §3 / §19 / §24.8 旧渲染与新内核边界 | 统一为 §24.0 阶段能力表：Phase 2 不切换绘制、不接入新裁剪 |
| §2.2 第一版 `ConnectionContext`（`slot` / `adjacentCount` / 固定 14 / clamp） | 历史版本，正式以 §24.1–§24.2 为准 |
| §3.3、§9「0.01 量化」 | 历史方案（废弃），正式为完整数值 19 字段键（§24.9） |
| §3.4 `LABEL_PAD=60`、§24.10 估算值 | 历史假设，Phase 2 不实施裁剪；后续基于真实渲染尺寸验证 |
| §13.2 固定 `slotPitch` clamp | 指向共享 `deriveAnchorPitch()`（§24.2） |
| §19.5 `length === 0` 退化判断 | **历史方案（已废弃）**；正式为 `chordLength` + 两阶段有效性检查（§24.7） |
| §24.1 旧 `backEdgeOf` / `context?` | 已删除 `backEdgeOf`；`context` 与 `mode` 必填（§24.1 / §24.3） |
| §2.4 / §2.6 旧 API 冻结与移除条件 | 继续有效，原子切换留到后续集成阶段 |

**Phase 2 正式实施范围**：
- **Phase 2.1 新几何内核**：三次贝塞尔几何 API（`getConnectionGeometry` / `pointOnCubic` / `cubicTangent` / `cubicBounds` / `deriveAnchorPitch`）、锚点与槽位计算、高密度槽位分配、无向边规范化与反向恢复、19 字段几何缓存、非法输入与退化处理、独立单元测试。
- **Phase 2.2 增量基础设施**：`EdgeIndex`、`LiveDragStore` 订阅优化（`subscribeChanged`）、节点级通知、多节点批量通知、单边更新所需基础设施、资源释放与索引清理；`CanvasEdgeItem` 仅做不改变旧绘制语义的 memo 隔离。
- **Phase 2.3 回归与准入验收**：单元/边界/缓存/订阅测试、旧 API 兼容测试、性能测量基础设施（不宣称 55 FPS 达标）。

**明确延期（不得混入 Phase 2）**：新几何内核替换现有绘制调用方、新内核曲线正式接入视口裁剪、Journey `backEdge` 正式集成、Migration 21 手动布局同步修复（C3）、MCP `arrange_canvas_nodes` pinned 语义修改（C4）、Phase 3 及以后功能。

### 24.14 Final Gate 重新判定

| 项 | 结论 | 依据 |
|---|---|---|
| **C1** | **PASS** | §2.4 / §2.6 旧 API 逐字冻结与 5 项移除条件未变；§24.0 明确 Phase 2 不切换渲染；§24.1 明确正式 API 与 `@deprecated` 旧 API 边界 |
| **C2** | **PASS** | 四项 P0（§24.0 / §24.3 / §24.4 / §24.5）与六项 P1（§24.6 / §24.9 / §24.1 / §24.10 / §24.3 / §24.13）全部闭环；缓存（§24.6 / §24.9）、数据流（§24.5）、EdgeIndex 与订阅（§24.5 / §15）、测试契约（§24.12）与范围边界（§24.13）完整 |
| **Phase 2 Design Ready** | **YES** | 四项 P0 与六项 P1 全部闭环，正式 API 无相互矛盾定义，缓存命中与未命中语义一致，LiveDrag 实时位置数据流完整，Phase 2 与后续集成阶段边界清晰；**仅表示设计可进入代码实现，不代表代码已实现，更不代表 55 FPS 已达成** |

本轮仅修订本架构文档，未修改业务代码、测试代码、数据库、Migration 或用户数据，未提交或推送；未经人工确认，不进入 Phase 2 代码实现。

> **后续实施状态（2026-12-23 更新）**：上述 C1/C2 PASS 与 Phase 2 Design Ready=YES 是**设计准入判定**；Phase 2 代码实现、审查问题修复与验收结果见 `docs/architecture/PHASE_2_IMPLEMENTATION_CLOSEOUT.md`（初始实现提交 `ab3fd154`，审查修复提交 `0fc20c2a`）。实现期验收对「完全重叠节点」的最终结论按 P1-3 穿盒检查收紧为返回 `null`（优先于 §19.3/§24.6 中中心重合兜底产出曲线的描述）；本文件历史设计原文保持不变。
