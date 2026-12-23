# BrewPhase 全画布升级 — Phase 2 实现审查修复与最终验收盘点（Implementation Closeout）

> 日期：2026-12-23 · 分支：`feat/unified-infinite-canvas`
> 审查基线：`ab3fd1544d7d0db252b631a408add6e0e2b2f923`
> 本轮修复提交：`0fc20c2a6cc2a3bcd7a86566bc16ac05fa8b1ef0`
> 性质：对已提交 Phase 2 实现做最终代码审查、定点修复与完整测试验收；不进入 Phase 3，不改 Schema / Migration / Repository / MCP / Journey / iOS / Android。

---

## 1. 执行基线与工作区保护

| 项 | 事实 |
|---|---|
| 分支 | `feat/unified-infinite-canvas` |
| 开始 HEAD | `ab3fd1544d7d0db252b631a408add6e0e2b2f923` |
| 远程分支 | `origin/feat/unified-infinite-canvas` 存在且 SHA 与本地一致（`ab3fd154`） |
| 工作区 | 仅原有未跟踪文件 `BrewPhase_TEST_INTEGRATION_REPORT_20261218.md`（会话开始前已存在，原样保留，未纳入提交） |
| 本轮修复提交 | `0fc20c2a6cc2a3bcd7a86566bc16ac05fa8b1ef0`（9 文件：5 源码 + 4 测试） |
| 禁止范围 | 未修改 Schema / Migration / Repository / MCP / Journey backEdge / C3 / C4 / iOS / Android / CanvasPage |

本轮未重写 `CanvasPage.tsx`：P1-1 通过 `CanvasEdgeItem` 改用边级订阅即完成隔离，无需改动页面。

---

## 2. 本轮修改文件清单

源码（允许范围 5 个）：
- `Desktop/src/shared/domain/canvas-edge-geometry.ts`
- `Desktop/src/renderer/src/features/canvas/canvas-edge-item.tsx`
- `Desktop/src/renderer/src/features/canvas/canvas-edge-pulse.ts`
- `Desktop/src/renderer/src/features/canvas/canvas-live-drag.ts`
- `Desktop/src/renderer/src/features/canvas/canvas-anchor-slots.ts`

测试（4 个，其中 1 个新增）：
- `Desktop/tests/unit/canvas-connection-geometry.test.ts`
- `Desktop/tests/unit/canvas-anchor-slots.test.ts`
- `Desktop/tests/unit/canvas-live-drag-changed.test.ts`
- `Desktop/tests/unit/canvas-edge-pulse-edge.test.ts`（新增）

文档（本提交）：
- `docs/architecture/PHASE_2_IMPLEMENTATION_CLOSEOUT.md`（本文件，新增）
- 三份历史文档顶部/尾部增加状态说明（不改写历史审查正文，见 §7）

---

## 3. P1 / P2 逐项修复

### P1-1 EdgePulse 全局帧通知 → 边级帧订阅

- `EdgePulseStore` 新增边级通道：`subscribeEdgeFrame(edgeId, listener)`、`getEdgeFrameSnapshot(edgeId)`、内部 `edgeFrameVersions: Map<edgeId, number>`、`edgeFrameListeners: Map<edgeId, Set<Listener>>`，以及测试观测 `getEdgeFrameSubscriberCountForTest(edgeId)`。
- 通知语义：
  - `start(edgeId)`：只通知该 edge 一次（状态变化；运动脉冲同时充当首帧），页面级 `subscribe` 仍只在开始/结束通知；
  - `tick`：到期边各一次性清理通知（`get` 已为 `null`）；仍在运动的边（`span > 0`）各推进一帧；`reduced-motion`（`span === 0`）期间不产生逐帧通知；
  - `clearAll`：对全部被清除脉冲的边各发一次清理通知并取消 RAF；
  - 退订时删除空 Set / Map 项，无遗留订阅；无脉冲时 ticker 停止。
- `CanvasEdgeItem` 从全局 `edgePulses.subscribeFrame` 改为 `subscribeEdgeFrame(edge.id)` / `getEdgeFrameSnapshot(edge.id)`；其他边脉冲与空闲期均不触发本组件重渲染。
- 保留全局 `subscribeFrame` / `getFrameSnapshot` 兼容通道及页面级 `getSnapshot`，旧 10 个 pulse 单测原样通过。
- 新增 `canvas-edge-pulse-edge.test.ts` 7 项测试：100 边单脉冲隔离、100 边 3 脉冲隔离、到期清理、reduced-motion 无运动帧、clearAll、退订清理、空闲 RAF 停止。

### P1-2 几何缓存返回值浅拷贝 → 深拷贝

- 新增 `clonePoint` 与 `cloneGeometry`：独立复制 `from`、`to`、`c1`、`c2`、`label`、`bounds`、`arrow`（存在时）、`bezierPoints` 数组；不使用 JSON 序列化技巧。
- `restoreDirection` 始终先深拷贝再交换方向字段（`from ↔ to`、`c1 ↔ c2`、`sourceSide ↔ targetSide`、`bezierPoints` 按 `[from,c1,c2,to]` 重建），未命中首次计算、正向命中、反向命中全部返回独立对象。
- 缓存内部仅保存 canonical（无向）/ caller（有向）几何；对外返回永远是克隆，调用方修改不会污染缓存。
- 新增 2 项测试：无向首次 + 正向命中 + 反向命中后修改 `from/to/c1/c2/label/bounds/bezierPoints` 均不影响后续结果；directed 的 `arrow` 与嵌套对象同样隔离。

### P1-3 完全重叠节点穿盒连线

- `buildGeometry` 在曲线构造完成后增加连接路径有效性检查：
  - `curveEntersBoxInterior` 对 source 与 target 两个节点盒分别判断；
  - 以控制点凸包包围盒做快速排除（正常外凸曲线零采样开销）；
  - 包围盒与盒内部相交时按 32 段三次贝塞尔采样 + 开区间线段裁剪（`BOX_INTERIOR_EPS = 1e-6`），只判定**严格内部**，边界接触与贴边走线不算穿盒；检测“端点离开后重新进入内部”；
  - 任一节点盒被穿过 → 抛错 → 公开 API 返回 `null` 且不写缓存。
- 不修改节点位置、不引入全画布空间索引、不改变节点坐标；无向交换对称通过同一 canonical 曲线保证。
- 新增 6 项测试：完全相同位置与尺寸（双向）、水平/垂直部分重叠、紧邻不重叠、正常水平/垂直/斜向、显式 `top→top`、有效路径反向 20 点采样对称。
- **测试预期调整（仅针对上一轮新写的 Phase 2 单测，不涉及旧 API 测试）**：
  - 完全重叠（不同 ID）由「center fallback 产出」改为断言 `null`（穿盒）；
  - `显式 side 覆盖推导` 夹具由 `bottom→top` 改为 `top→top`：原夹具曲线经核对确实穿过 source 盒内部，按 P1-3 必须拒绝；
  - `正常短曲线` 夹具由重叠盒 `box(20,0)` 改为紧邻不重叠 `box(56,0)`（间隙 8px），仍验证短曲线正常绘制。
- 未删除任何既有旧功能测试，未弱化旧断言。

### P2-1 AnchorSlot 分配器输入校验

- 几何内核导出 `deriveAnchorSlotCapacity(sideLength)` 作为单侧容量唯一来源，`deriveAnchorPitch` 与 `buildAnchorSlots` 共用；非有限边长返回 0。
- `canvas-anchor-slots.ts` 新增 `isValidFormalNodeBox(mapKey, box)`：要求 `id` 非空、Map key 与 `box.id` 一致、`positionX/positionY` 有限、`width/height` 有限且 > 0。
- 任一端口节点盒非法 / 缺失：该边不进入任何 bucket（不分配槽位），随后计入 `overflow.byReason.sideSaturated`；不会产生 NaN 槽位、不会被当作无限容量。
- 新增 12 项测试：NaN / +Infinity / -Infinity 坐标、width/height 为 0 或负或 NaN、空 id、Map key 不一致、目标端非法、正常 48×48 与 240×180 分配。

### P2-2 LiveDrag 相同坐标去重

- `set(nodeId, x, y)`：与 pending 或已发布快照坐标完全相同时直接返回，不写入、不调度 RAF、不通知。
- flush 时跳过「最终坐标等于已发布快照」的节点（例如拖动后回到原位），若无实际变化则完全跳过通知；多节点同帧、连续不同坐标保留最后值、`clear` 清理 pending、`clearAll` 通知逻辑保持。
- 新增 5 项测试：与已发布坐标相同、与 pending 坐标相同、移动后回到原位、多坐标最后值 + 多节点合并、clear 清理 pending；既有 7 个 liveDrag 的 changed 单测 + 旧 7 个 liveDrag 单测全部通过。

### P2-3 directed 模式缓存边界

- 对照架构文档 §12.3 / §24.9：缓存契约以 19 字段键（含 `mode`）与 LRU 4096 描述，`connectionCacheKey` 已支持 directed，文档未将 directed 缓存延期；因此按契约实现，而非留空。§24.6 的端点规范化仅针对 undirected，directed 保持真实 `from → to`。
- `getConnectionGeometry` directed 分支现在：解析槽位 → 生成 19 字段键 → LRU 命中返回深拷贝 → 未命中构建带箭头几何 → 写缓存（容量满淘汰最旧）→ 返回深拷贝；与 undirected 共用一个 LRU Map，但键首位 `mode` 隔离。
- 新增 2 项测试：同输入命中、from/to 位置变化失效、slot 变化失效、mode 隔离、方向与箭头角度保持；4,100 条 directed 几何插入后缓存 ≤ 4096。
- 未改变 Journey 业务语义（本阶段仍仅 CanvasEdge 正式渲染，Journey 接入属后续阶段）。

---

## 4. 旧 API 与生产渲染边界复核

- `getCanvasEdgeGeometry`、`pointOnQuadratic` 实现与签名未变（仅既有 `@deprecated` 注释），旧几何单测 11 项、旧 E2E 断言全部通过。
- `CanvasEdgeItem` 仍使用旧二次贝塞尔绘制；生产绘制未切到 cubic。
- `canvas-edge-pulse.ts` 的 `pulseDots` 仍使用旧 `pointOnQuadratic`；边级订阅不改变曲线公式。
- 未引入新内核 viewport clipping；未改标签宽度策略、节点视觉、选中/删除/播放/Activity 功能。

---

## 5. 实际验证命令与结果

| 命令 | 退出码 | 结果 |
|---|---|---|
| `cd Desktop && pnpm typecheck` | 0 | PASS（node + web 两个 tsconfig） |
| `cd cloud && pnpm typecheck` | 0 | PASS |
| `cd Desktop && pnpm test`（`mcp:build && vitest run`） | 0 | **PASS：141 个测试文件 / 2319 个测试**（162s） |
| `cd Desktop && pnpm build` | 0 | PASS（main/preload/renderer 产物构建成功） |
| `cd Desktop && pnpm e2e tests/e2e/canvas-activity.e2e.spec.ts tests/e2e/canvas-add.e2e.spec.ts tests/e2e/canvas-edge-drag.e2e.spec.ts tests/e2e/canvas-playback.e2e.spec.ts tests/e2e/canvas-visual.e2e.spec.ts` | 0 | **12 passed / 1 skipped（1.2m）**；跳过项为 `canvas-visual`，规格要求 `VISUAL_CHECK=1` 才执行 |
| `cd cloud && pnpm lint` | 0 | PASS（未修改 cloud，按项目配置执行） |
| Desktop lint | — | **NOT RUN**：Desktop 无 lint 脚本与 ESLint 配置 |
| 性能压测（55 FPS） | — | **NOT RUN**：属 Phase 5，不宣称达标 |

定向画布测试（包含在全量中，最终均通过）：几何 38、槽位 19、liveDrag changed 12、pulse-edge 7、旧 pulse 10、旧几何 11、activity 16、edge-index 4，合计 117 项。

测试数量变化：修复前基线 2284 → 本轮 2319，净增 **35** 项（geometry +11、anchor-slots +12、live-drag +5、pulse-edge +7）；未删除测试。

迭代过程透明记录：`canvas-connection-geometry.test.ts` 的 directed 深拷贝测试首轮断言 `bounds.height > 0` 失败（水平直线族包围盒高度合法为 0），修正为保存原始高度后比对，随后 38 项全绿；全量测试 2319 项最终全绿。

---

## 6. 最终 Gate

| 项目 | 判定 | 依据 |
|---|---|---|
| 旧 API 兼容 | **PASS** | 旧函数实现未改；旧几何单测 11 项、旧 liveDrag 7 项、E2E 12 项通过 |
| 三次贝塞尔内核 | **PASS** | 38 项几何单测（含穿盒、深拷贝、directed 缓存、LRU） |
| 锚点与槽位分配 | **PASS** | 19 项槽位单测；`deriveAnchorSlotCapacity` 单一来源；非法盒拒绝 |
| 无向交换对称 | **PASS** | 无向对称与反向恢复测试、20 点采样 ≤1e-9 |
| 缓存与深拷贝 | **PASS** | 19 字段键、LRU 4096（无向 + 有向）、深拷贝隔离测试 |
| EdgeIndex | **PASS** | 4 项索引单测；本轮未改但全量回归通过 |
| LiveDrag | **PASS** | 12 项 changed 单测 + 旧 7 项；去重与 flush 跳过生效 |
| 单边脉冲更新 | **PASS** | 边级订阅 7 项测试 + 旧 pulse 10 项；空闲 RAF 停止 |
| 旧测试回归 | **PASS** | 全量 141 文件 / 2319 测试 + Canvas E2E 12 passed |
| 新增测试 | **PASS** | +35 项，全部通过 |
| 类型检查 | **PASS** | Desktop typecheck exit 0；Cloud typecheck exit 0 |
| 构建 | **PASS** | Desktop `pnpm build` exit 0 |
| **Phase 2 Overall** | **PASS** | 以上必需项全部真实通过 |

---

## 7. 文档状态处理

| 文档 | 处理 |
|---|---|
| `Desktop/docs/UNIFIED_INFINITE_CANVAS_IMPLEMENTATION_PLAN.md` | 顶部新增实施状态说明：Phase 2 已实施、修复并提交（`ab3fd154` / `0fc20c2a`），Phase 3–5 未开始；原方案基线表述标为历史背景 |
| `docs/architecture/PHASE_2_5_FINAL_GATE_REVIEW.md` | 顶部新增「历史状态说明」：本报告基于旧基线 `d3c478b5`，其 CONDITIONAL PASS 是当时结论；C1/C2 已关闭 PASS，Phase 2 已实现验收；C3/C4 仍为 Phase 3 前置。历史正文未改写 |
| `docs/architecture/PHASE_2_C1_C2_ARCHITECTURE_CLOSURE.md` | 末尾新增后续实施状态说明：C1/C2 PASS 与 Design Ready=YES 属设计准入；Phase 2 实现与验收见本关闭文档；完全重叠节点按 P1-3 收紧为 `null` 的说明；历史设计条文未改写 |
| `docs/architecture/PHASE_2_IMPLEMENTATION_CLOSEOUT.md` | 新增本文件，记录真实实现、修复、测试与 Gate |

### 四类状态区分

| 维度 | 状态 | 证据 |
|---|---|---|
| 设计准入通过 | **通过** | C1 PASS、C2 PASS、Phase 2 Design Ready YES（`PHASE_2_C1_C2_ARCHITECTURE_CLOSURE.md` §24.14） |
| 代码实现通过 | **通过** | 初始实现 `ab3fd154` + 审查修复 `0fc20c2a` |
| 测试实际通过 | **通过** | Desktop 全量 141 文件 / 2319 测试；Cloud typecheck；Desktop build；Canvas E2E 12 passed / 1 skipped；Cloud lint |
| 性能实测通过 | **未进行（NOT RUN）** | 55 FPS 与四场景规模能力属 Phase 5，待真实压测；本阶段不宣称达标 |

---

## 8. 剩余未解决问题与延期项

1. **性能未实测**：55 FPS、p95 帧时间、几何重算次数、Layer 重绘、主线程与 IPC 指标留待 Phase 5 固定种子夹具实测；本阶段未新建性能测量基础设施。
2. **按范围延期的功能**：新几何内核替换生产绘制调用方、新内核视口裁剪、Journey `backEdge` 正式集成、C3（Migration 21 手动布局与同步语义）、C4（MCP `arrange_canvas_nodes` pinned 语义）、Phase 3–5 功能。
3. **`canvas-visual` E2E skipped**：原规格需 `VISUAL_CHECK=1`，本次未执行；其余 12 条 Canvas E2E 已通过。
4. **Desktop lint 缺失**：Desktop 未配置 lint 脚本/配置文件，标注 NOT RUN；Cloud lint 已通过。
5. **实现期语义收紧记录**：完全重叠（不同 ID）节点由 §19.3/§24.6 设计原文的中心重合兜底改为返回 `null`（P1-3 穿盒规则优先）；已在两处架构文档状态说明与本报告中标注，历史设计正文未改写。
6. **穿盒检测精度边界**：当前采用 32 段折线 + 1e-6 内部容差，仅检查连接两端节点盒，不做全画布空间索引或第三方节点避让；符合本阶段范围。
