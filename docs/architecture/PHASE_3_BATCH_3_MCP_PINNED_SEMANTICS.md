# Phase 3 Batch 3 — C4 MCP Pinned Semantics

> 本文件记录已实现并验证的能力，不包含未来规划。代码基准：`feat/unified-infinite-canvas`，
> 前置为 P0（Migration 1–26 + Guard）、Batch 1（Migration 27 `is_position_manual`）、
> Batch 2（C3 字段级同步冲突裁决）。

## 1. 原有 MCP Arrange 架构

调用链（责任单层，不做多层重复 pinned 判断）：

```
MCP Tool Schema (Desktop/src/shared/mcp/tool-schemas.ts)
  → executeTool (Desktop/src/main/application/mcp-tools/tool-executor.ts)
  → TOOL_HANDLERS.arrange_canvas_nodes (Desktop/src/main/application/mcp-tools/handlers.ts)
  → CanvasService.arrangeNodesForMcp (Desktop/src/main/application/canvas/canvas-service.ts)
  → arrangeGroupsWithPinned (Desktop/src/shared/domain/canvas-arrange.ts)
  → moveNodes (Desktop/src/main/database/repositories/canvas.ts)
  → SQLite
```

原有行为：`CanvasService` 读取画布内全部节点、便签与 Journey 分组盒矩形，调用纯函数
`arrangeGroups` 计算组内 3 列网格、组间垂直带，并用 `nextNodeOrigin` 整体避让未入组节点与
静态占用；结果以 before 坐标 CAS 落库，返回 `{ moved, nodes }`，并发布 `nodes_arranged` 活动事件。
`moveNodes` 原本单事务写坐标与 `is_position_manual=false`，具备 `canvas_id` 归属校验与坐标 CAS。

## 2. Pinned 的业务语义

`canvas_nodes.is_position_manual = 1` 表示用户手动固定的位置（`canvas:node:move` 写入），
`0` 表示允许自动布局调整的位置。MCP 是用户的 AI 操作入口，不是画布所有者：
**默认不得覆盖用户亲手确定的位置**。

## 3. 默认跳过规则

`arrange_canvas_nodes` 的 `override_pinned` 缺省等价于 `false`：

- `is_position_manual=1` 的节点不作为自动布局移动目标；
- 不修改坐标与 manual 状态（事务 WHERE 中强制 `is_position_manual = false`）；
- 计入 `skipped_pinned`——仅统计本次分组方案实际点名、因固定被跳过的节点数；
- 全为固定节点时返回 `{ moved: 0, nodes: [], skipped_pinned: N, unpinned_node_ids: [] }`，零数据库写入。

## 4. 静态矩形避让算法

`arrangeGroupsWithPinned`（`Desktop/src/shared/domain/canvas-arrange.ts`）在 `overridePinned=false` 时：

1. 从 `nodes` 中排除 `pinnedIds` 得到 `movableNodes`；
2. 把被跳过固定节点的真实矩形 `{ position_x, position_y, width, height }` 合并进 `occupied`；
3. 调用既有 `arrangeGroupsCore`（`nextNodeOrigin`）整体避开所有静态矩形；
4. 以 `intersects` 校验最终每个计划矩形：有限正数尺寸、不与任何静态矩形相交、自动节点互不重叠。
   `layoutError` 非空时服务层抛 `ApplicationError('VALIDATION_ERROR', ...)`，整批拒绝、零写入。

固定节点原本相互重叠时，不修改它们、不自动解除固定，仅将其作为现存占用区域参与避让。
处理顺序由 `listNodes` 的 `(z_index, created_at)` 与分组方案顺序决定，相同输入给出相同坐标。

## 5. `override_pinned` 授权规则

- Zod 输入：`override_pinned: z.boolean().optional()`，非 Boolean 返回 `VALIDATION_ERROR`；
- `true` 时固定节点重新参与布局，由 SQL 在同事务内写 `is_position_manual=0`；
- 返回 `unpinned_node_ids`：仅含本次实际从 `manual=1` 变为 `0` 的目标节点；原本 `manual=0`
  的节点不进入该数组，不返回非本画布 ID；重复调用不会重复报告已解除固定的节点；
- 工具描述明确标注 `true` 是破坏性授权，仅在用户明确同意解除手动固定时使用。

## 6. `skipped_pinned` 返回定义

`skipped_pinned` 是本次 Arrange 请求中因手动固定而未被移动的节点数量，不含未入组的固定节点；
无固定节点或 `override_pinned=true` 时为 `0`。

## 7. `unpinned_node_ids` 审计语义

`unpinned_node_ids` 记录本次被显式解除固定的节点 ID 列表；`override_pinned=false` 时必为空数组。
它与坐标更新、manual 清零在同一事务成功之后才返回；布局失败或 CAS 失败时不会解除固定，也不会返回该列表。

## 8. Canvas 归属校验

`CanvasService` 只从 `listNodes(db, input.canvasId)` 取节点，跨画布 `recordId` 不会进入计划；
`moveNodes` 事务内再逐行校验 `canvas_id = input.canvasId`，混入跨画布 ID 时整批拒绝且零写入。

## 9. CAS 设计

`CanvasNodeMove` 在原有 `expectedPositionX/Y` 之外扩展：

- `expectedIsPositionManual`：默认保护模式必须为 `false`，SQL WHERE 强制匹配；
- `expectedWidth` / `expectedHeight`：布局依赖真实矩形，规划后宽高变化即拒绝；
- `expectedOccupiedFingerprint`：`canvasArrangeOccupiedFingerprint(db, canvasId, movedIds)` 在规划前读取、
  `moveNodes` 写锁内复核，覆盖画布内所有非移动普通节点（坐标、宽高、manual）、便签与 Journey 分组盒。

任何 CAS 或快照复核失败都由 SQLite 整批事务回滚，服务层统一映射为 `ApplicationError('STALE_RECORD', ...)`，
不向 MCP 返回裸 SQL 错误。

## 10. 事务与并发保护

`moveNodes` 在单个 `db.transaction` 内完成：归属预检 → 目标 CAS → 静态障碍指纹复核 → 逐行
UPDATE（含全部 CAS 条件）→ `recordChange` → `touchCanvas`。并发 Arrange、用户拖动、用户固定、
删除节点、障碍物移动或缩放均会使快照/CAS 失效，从而整批拒绝，不留部分坐标或半解除固定状态。

## 11. MCP 输入输出契约

- 输入：保留 `canvas_id`、`groups` 全部必填参数；新增可选 `override_pinned`（默认 `false`）；
  未知参数由 Zod 默认策略忽略，保持向后兼容。
- 输出：保留 `moved`、`nodes`，新增 `skipped_pinned: number` 与 `unpinned_node_ids: string[]`；
  旧 MCP Client 忽略额外 JSON 字段即可继续工作。
- 错误：布局非法 → `VALIDATION_ERROR`；状态过期/并发冲突 → `STALE_RECORD`；画布不存在 → `NOT_FOUND`；
  参数非法 → `VALIDATION_ERROR`。

## 12. 测试矩阵

| 类别 | 覆盖 | 文件 |
|---|---|---|
| 纯函数 | 默认跳过、中心/相邻 pinned 避让、全 pinned、override、skipped 精确统计、确定性 | `tests/unit/canvas-arrange-pinned.test.ts`（5 项） |
| 默认保护与矩形避让 | 无 pinned、单/多 pinned、全 pinned、不同宽高、既有重叠、便签共存、自动节点互不重叠 | `tests/integration/canvas-mcp-pinned.test.ts` |
| Override 与审计 | 缺省/false/true、部分 pinned、重复调用、布局失败不解除固定 | 同上 |
| CAS 与事务 | 坐标/manual/宽高 CAS、静态障碍快照复核、触发器模拟事务中途并发写入、override 失败回滚、跨画布混入、新增/删除静态节点识别 | 同上（共 22 项） |
| MCP 契约 | 非 Boolean、未知参数、不存在 recordId/canvas、无裸 SQL 错误、真实 `routeBridgeRequest` 端到端 | 同上 |

## 13. 已知限制

- `nextNodeOrigin` 在现有网格扫描范围内找不到空位时，会落到全部静态占用矩形下方继续排布；
  因此常规场景下总能得到合法布局，显式 `layoutError` 主要拦截退化几何输入（如零宽高）。
  这与既有添加节点的落位策略一致，不引入新的布局框架。
- 未实现 Batch 4 的 LayoutPlan / HUD / 撤销；`override_pinned` 的审计仅通过
  `unpinned_node_ids` 与 MCP 操作日志体现，尚无 UI 确认弹层。
- 仅覆盖 MCP Arrange 一层；Batch 4 的画布内「自动整理」入口需要复用同一 pinned 语义与 CAS 契约。
