# Phase 3 Batch 4 — LayoutPlan / Canvas HUD / Auto Arrange / Undo

> 本文件只记录 `feat/unified-infinite-canvas` 上**已实现并验证**的能力；前置为 P0（Migration 1–26 + Guard）、Batch 1（Migration 27 `is_position_manual`）、Batch 2（C3 字段级同步冲突）、Batch 3（C4 MCP Pinned Semantics）。

## 1. 原有 Canvas 布局体系

- 自动布局仅存在于 MCP：`tool-schemas.ts` → `tool-executor.ts` → `handlers.ts` → `CanvasService.arrangeNodesForMcp` → `arrangeGroupsWithPinned`（`Desktop/src/shared/domain/canvas-arrange.ts`）→ `canvasArrangeOccupiedFingerprint` → `moveNodes`（`Desktop/src/main/database/repositories/canvas.ts`）。
- Desktop Canvas 原有 `.canvas-hud`（`CanvasPage.tsx`）只包含缩小 / 缩放读数 / 放大 / 适配 / 1:1；`runArrangeTransition` 仅消费 MCP `nodes_arranged` activity 播放过渡动画。
- 不存在 Undo 栈、撤销 IPC 或撤销表；`is_position_manual` 是手动固定位置的唯一事实来源（Batch 1）。

## 2. LayoutPlan 定义

`Desktop/src/shared/domain/canvas-layout-plan.ts`：

```ts
export type CanvasLayoutMode = 'tidy' | 'restore'
export type CanvasLayoutPlan = {
  planId: string
  canvasId: string
  mode: CanvasLayoutMode
  overridePinned: boolean
  moves: Array<{
    nodeId: string
    before: { positionX: number; positionY: number; isPositionManual: boolean }
    after: { positionX: number; positionY: number }
    expectedWidth: number
    expectedHeight: number
  }>
  skippedPinned: number
  unpinnedNodeIds: string[]
  unchangedCount: number
  occupiedFingerprint: string
  layoutError: string | null
  digest: string
}
```

- `skippedPinned` 仅统计本次规划点名但因固定被跳过的节点数，不代表整块画布的固定节点总数。
- `digest` 为 FNV-1a 稳定摘要，覆盖 `canvasId / mode / overridePinned / moves / skippedPinned / unpinnedNodeIds / unchangedCount / occupiedFingerprint / layoutError`；不含 `planId` 与时间戳，保证相同输入产生相同摘要。
- `summaryOfCanvasLayoutPlan` 只向 Renderer 暴露计数、planId 与摘要，不暴露完整坐标与 CAS 字段。
- `validateCanvasLayoutPlan` 纯校验：画布归属、重复 id、有限坐标、正数尺寸、pinned 政策、解除固定集合一致性、digest、静态障碍指纹与几何合法性。

## 3. 布局规划与执行分离

```text
Canvas (SQLite 只读快照)
  → readCanvasArrangeSnapshot / buildCanvasLayoutPlan（纯计算，不写库）
  → CanvasLayoutRegistry.savePlan(planId, TTL 120s，单画布单槽)
  → HUD 展示摘要 + 二次确认
  → applyCanvasLayout({ canvasId, planId })（只接受已登记 token，不重算）
  → 复核 digest / Canvas 归属 / pinned 政策 / 静态障碍指纹 / 行级 CAS
  → moveNodes 单事务原子提交
  → 写 Undo 记录 + events.emit('canvas')
  → HUD 局部刷新 + 过渡动画
```

- `mode='tidy'`：按当前视觉阅读顺序（40px 行带 → x → id）紧凑排布未固定节点，保持阅读次序。
- `mode='restore'`：按真实 `canvas_edges` 的 Union-Find 连通分量与度数/BFS 顺序重排默认布局，使相连记录聚簇；默认保留 pinned、不包含 Journey。
- 两者都经 `buildCanvasGraphLayout`（`Desktop/src/shared/domain/canvas-graph-layout.ts`）调用 `arrangeGroupsWithPinned`，输入非法坐标/尺寸在规划前拒绝。

## 4. 固定节点与静态矩形避让

未重新实现 pinned 判断，全部复用 Batch 3：

- `arrangeGroupsWithPinned`：`pinnedIds` 默认不移动，真实矩形并入 `occupied`，由 `nextNodeOrigin` 整体避让；`skippedPinnedIds` 精确统计本次点名被跳过的节点；`validateArrangeLayout` 校验有限正数、计划互不重叠、不侵入静态矩形。
- `occupied` 与 MCP `arrangeNodesForMcp` 同源：画布内便签 + Journey 分组盒（`event_id IS NULL`）。
- `canvasArrangeOccupiedFingerprint` 覆盖所有非计划节点的坐标/宽高/manual，以及便签与 Journey 分组盒；规划前与 `moveNodes` 写锁内复核。
- `overridePinned=true` 时固定节点参与布局并清除 `is_position_manual`，目标坐标与当前相同的固定节点也写入 `manual=0` 以兑现显式解除意图。

## 5. HUD 设计

`Desktop/src/renderer/src/features/canvas/CanvasLayoutHud.tsx` 挂在既有 `.canvas-hud` 内，沿用 `.dialog` / `.button` / CSS Tokens；本组件独立持有计算、确认、撤销与提示状态，不污染 CanvasPage 画布状态，也不重建 Konva Stage。

- 折叠菜单显示「可整理 N 个节点 · 固定跳过 M 个」以及「自动整理」「恢复自动布局」「撤销上次整理」。
- 状态反馈覆盖：正在计算、有可执行计划、无变化、布局失败、计划过期、执行成功、执行失败、撤销成功、撤销失败；所有反馈来自主进程真实返回值。
- 播放中、连线拖拽、备注编辑或保存中禁用入口；缩放、平移、节点拖拽能力不变。

## 6. 自动整理交互流程

1. 点击「自动整理」→ `api.canvas.layoutPreview({ canvasId, mode: 'tidy', overridePinned: false })`，不写库。
2. 弹层展示：准备移动数量、本次跳过固定节点数量、已位于目标位置数量、不擅自解除固定说明、保持原位内容清单、会话内可撤销说明。
3. 用户「确认执行」→ `api.canvas.layoutApply({ canvasId, planId })`；提交中禁用按钮防重复提交；「取消」仅丢弃本地 token，零数据库写入。
4. 成功：按返回 `moves` 播放过渡动画并刷新画布；显示成功提示与「撤销上次整理」。
5. 过期 / 冲突：`STALE_PLAN` / `PLAN_EXPIRED` 整批零写入，提示重新生成预览。

## 7. 二次确认规则

- 默认 `overridePinned = false`；普通自动整理与默认恢复自动布局均不解除固定。
- 只有「恢复自动布局」弹层提供「解除固定并重新布局」复选框（默认不勾选）；勾选后重新调用预览生成新 `planId` 与新计数，明确显示「将解除 N 个节点的手动固定状态」，确认时执行同一新计划。
- 取消或勾选切换均不写库；确认期间节点被拖动或静态障碍变化时，CAS 拒绝旧计划并要求重新预览。

## 8. 恢复自动布局语义

按 `UNIFIED_INFINITE_CANVAS_IMPLEMENTATION_PLAN.md` 与 `PHASE_3_C3_C4_FINAL_GATE_REVIEW.md` §17 的原始定义：

- 恢复自动布局 = 按真实 `canvas_edges` 重算未固定 `canvas_nodes` 的默认布局；默认不包含 pinned、不包含 Journey；**不是**批量解除固定。
- 解除固定是独立、默认关闭的显式授权选项，需额外勾选与二次确认，调用显式 `overridePinned: true`，返回 `unpinned_node_ids` 与实际成功解除固定的行一致。
- Undo 自动整理、恢复自动布局、解除固定三者为独立动作；HUD 的「撤销上次整理」只撤销最近一次成功提交的 Desktop 布局操作。

## 9. Undo 数据结构

主进程 `CanvasLayoutRegistry`（`Desktop/src/main/application/canvas/canvas-layout.ts`）按画布单槽保存最近一次成功的 Desktop 布局：

```ts
type CanvasUndoRecord = {
  undoToken: string
  canvasId: string
  sourcePlanId: string
  occupiedFingerprint: string
  entries: Array<{
    id: string
    before: { positionX: number; positionY: number; isPositionManual: boolean }
    after: { positionX: number; positionY: number; isPositionManual: boolean }
    expectedWidth: number
    expectedHeight: number
  }>
}
```

- 会话内内存态，不持久化、不新增 Migration 28；进程退出自然清空；删除画布时清理对应槽。
- `entries` 覆盖全部计划节点（含坐标未变化的计划项），`occupiedFingerprint` 为提交时快照，保证 Undo 的 CAS 与排除集与已提交操作一致。
- 只恢复本次真正修改过的行；成功 Undo 后清槽，禁止重复点击导致二次反向写入。

## 10. Undo CAS 与事务保护

- 反向 CAS：`WHERE id AND canvas_id AND position_x = after.x AND position_y = after.y AND is_position_manual = after.manual AND width/height`；同时复核 `record.occupiedFingerprint`。
- `moveNodes` 扩展 `options.verifyMoves` 与 `targetIsPositionManual`：所有计划节点都在同一 SQLite 事务内做归属/CAS/指纹校验，仅真正变化的执行 UPDATE；Undo 显式传 `targetIsPositionManual: before.isPositionManual` 恢复 manual。
- 任一冲突或 SQL 失败 → 整事务回滚、清槽、返回 `STALE_UNDO`，不覆盖用户后续操作（含手动拖动与静态障碍变化）。
- Undo 不发布新的 MCP activity；提交后 `events.emit('canvas')` 驱动 Renderer 刷新。
- **Batch 4.1 历史宽高 CAS**：`undoCanvasLayout` 的 `verifyMoves`（覆盖全部计划节点）使用 `entry.expectedWidth` / `entry.expectedHeight` 作为历史快照预期值，不再读取当前行宽高；提交后用户调整宽度、高度、坐标、manual、删除节点或改变静态障碍时，均整批 `STALE_UNDO` 拒绝、零部分写入、零 ChangeLog。

### 10.1 Undo Token 恢复机制（Batch 4.1）

- `CanvasLayoutStatusResult` 扩展为 `{ canUndo: boolean; undoToken: string | null; pendingPlan: boolean }`；仅返回当前 `canvasId` 对应的有效 token，不含坐标/manual 明细，跨画布 token 无法获取。
- `CanvasLayoutHud` 在 `canvasId` 变化（首次打开、Gallery 往返、Canvas A/B 切换、组件重挂载）时通过 `layoutStatus()` 恢复 `canUndo` 与 `undoToken`，以请求序号丢弃迟到响应。
- 无变化布局分支继续返回主进程当前有效 `undoToken`（存在时），不再产生 `canUndo=true` 与 `undoToken=null` 的长期不一致；HUD 在返回状态不一致时回查 `layoutStatus()` 校准。
- Undo 成功或失败后再次查询状态，清除已消费 token；生命周期仍为会话内一步、按画布单槽，不跨应用重启、不支持多步 Undo / Redo。

### 10.2 LayoutPlan 120 秒 TTL 与计划取消（Batch 4.1）

- `CanvasLayoutRegistry` 统一有效期定义：`now - createdAt >= 120_000ms` 即过期（119999ms 有效）；`getPlan()`、`consumePlan()`、`hasPendingPlan()` 使用同一判定，过期计划被清理并返回 null，绝不进入 Repository 写入。
- 主进程支持可注入时钟（`CanvasService` 第 5 个可选参数），TTL 测试无需真实等待 120 秒。
- 新增 `canvasLayoutCancel` IPC / preload / Service / `cancelPlan()`：校验 Canvas 归属与 planId，只删除对应计划，不改数据库、不影响已有 Undo，重复取消幂等；HUD 取消弹窗时立即调用，旧 planId 随即无法提交。
- 解除固定复选框在 `overridePinned=true` 时以 `summary.unpinnedNodeIds.length` 判断可用性，勾选后仍可取消勾选并重新生成 `overridePinned=false` 的新计划；两次切换均零数据库写入，最终只有明确确认执行才改变 manual。

## 11. MCP / UI 一致性

| 维度 | 共用实现 |
|---|---|
| 布局与固定规则 | `arrangeGroupsWithPinned` / `nextNodeOrigin` / `intersects` / `validateArrangeLayout` |
| 静态占用 | 便签 + Journey 分组盒同源构造；`canvasArrangeOccupiedFingerprint` |
| 数据提交 | `moveNodes`（canvas 归属、坐标/manual/宽高 CAS、指纹写锁复核、单事务 `recordChange`/`touchCanvas`） |
| 授权语义 | 默认 `false`，显式 `true` 才解除固定；`unpinned_node_ids` 仅含实际解除固定行 |

UI 与 MCP 入口流程不同（UI 有预览/二次确认/撤销，MCP 直接执行），但共享同一布局与数据提交内核。

## 12. 测试矩阵

| 类别 | 覆盖 | 文件 | 结果 |
|---|---|---|---|
| 纯函数 | 确定性、pinned 跳过与避让、无重叠、非法坐标、过期/跨画布/摘要/政策校验（10 项） | `tests/unit/canvas-layout-plan.test.ts` | PASS |
| 纯函数（4.1） | Registry TTL 边界 119999/120000/120001ms、取消幂等、跨画布隔离（3 项） | 同上（共 13 项） | PASS |
| 集成 | 空画布、全 pinned、部分 pinned、无变化、取消、确认期间拖动、静态障碍变化、重复确认、写入中途失败回滚（9 项） | `tests/integration/canvas-layout-plan.test.ts` | PASS |
| 集成 | Undo 坐标/manual 恢复、override 后撤销、重复点击、目标被后续修改、静态障碍变化、中途失败、撤销后重新整理（7 项） | 同上 | PASS |
| 集成（4.1） | Token 恢复、Canvas A/B 隔离、无变化计划保留 Undo、宽高 CAS、确定性 TTL、主进程取消（7 项） | 同上（共 26 项） | PASS |
| 集成 | MCP/UI 一致性、解除固定跨入口可见、撤销恢复 manual 后 MCP 跳过、重载不丢 manual（3 项） | 同上 | PASS |
| E2E | 真实 Electron HUD 显示、预览/取消、确认与 DB 断言、撤销、解除固定勾选后可取消、缩放不受影响 | `tests/e2e/canvas-layout-hud.e2e.spec.ts`（第 1 项） | PASS |
| E2E（4.1） | Gallery 往返恢复 Undo Token、无变化计划保留撤销、IPC 取消后旧 planId 不可提交 | 同上（共 2 项） | PASS |
| 全量回归 | typecheck / mcp:build / build / vitest 全量、Migration Guard 回归 | — | 见最终报告 |

### 12.1 性能与回归检查（Batch J）

| 检查项 | 结论 | 依据 |
|---|---|---|
| LayoutPlan 是否重复扫描大量节点 | PASS | 预览/确认各读取一次节点、便签、摆位、边；指纹在规划与写锁内各算一次，无布局迭代内全表扫描 |
| 是否每次 React 渲染重算完整布局 | PASS | 布局仅在用户点击 HUD 时由主进程计算，渲染路径零布局计算 |
| 确认弹窗是否导致 Canvas Stage 重建 | PASS | 弹窗与菜单状态隔离在 `CanvasLayoutHud`，Stage props 不变 |
| HUD 状态更新是否触发整画布重渲染 | PASS | 计算/确认/撤销状态均在本组件内；仅在提交成功后由 `onRefresh` 读回数据库 |
| Undo 状态是否大对象重复复制 | PASS | 主进程按画布单槽持 token + 计划行快照；Renderer 仅保存 token |
| memo 与现有状态订阅 | PASS | 复用 `CanvasPage` 既有状态与 `runArrangeTransition`，无新增全局 store |
| 事件监听器泄漏 | PASS | 无新增常驻监听器；画布切换/卸载以请求序号丢弃迟到响应 |
| 平移、缩放、节点拖动是否受影响 | PASS | E2E 验证缩放控件与 HUD 定位，既有 `canvas-edge-drag` 8 项全绿 |

## 13. 已知限制

- `canvas-snap.ts`（拖拽软吸附）与 Batch 5 Journey 实时拖拽不在本批次范围，未实现。
- 恢复自动布局的 `includeJourney` 选项未实现：本批次只处理 `canvas_nodes`，Journey 摆位作为静态占用保持不变。
- 撤销为会话内一步、按画布单槽；不跨重启、不提供多步栈/redo，也不撤销 MCP 发起的布局（MCP 自身无撤销工具）。
- LayoutPlan 有效期严格小于 120000ms，过期、取消或重新预览后需重新生成；多窗口同画布时新预览会使旧 token 失效。撤销仍为会话内一步、按画布单槽，不跨重启、不支持多步 Undo / Redo；不是持久化撤销系统。
- 布局策略为确定性分组网格（tidy 按阅读顺序、restore 按真实边连通分量排序），采用有界 `nextNodeOrigin` 避让；`arrangeGroupsWithPinned` 内部按 `recordId` 线性查找，极小规模桌面画布可控，Phase 5 的 150/1300 节点性能压测不在本批次范围。
- 既有 Phase 1 E2E `tests/e2e/canvas-activity.e2e.spec.ts` 在 Batch 3 基线（`5cb09ac2` 精确快照）即已失败：它先手动拖动第一个节点（写 `manual=1`），随后仍断言 MCP 默认整理返回 3 个节点；Batch 3 的 pinned 默认跳过语义使该断言过期。该用例的更新不属于 Batch 4 范围，已在精确提交快照对照中确认为前置失败。
