# Phase 3 Batch 0 实施报告（Migration Baseline + Journey Coordinate + MCP Ownership）

> 日期：2026-12-23 · 分支：`feat/unified-infinite-canvas` · 基线 HEAD：`88e0534eee74cbbf0e0c84d3007bf33cd3aa77a4`
> 依据：`docs/architecture/PHASE_3_C3_C4_FINAL_GATE_REVIEW.md` §16–§23
> 性质：代码已实施并通过测试；**未提交、未推送**，等待人工验收。
>
> **后续修订说明（当前状态以最新报告为准）**：本报告记录 Batch 0 首次实施完成时的状态。
> - §2.4 的备份机制（`wal_checkpoint(TRUNCATE) + copyFileSync`）已被 `PHASE_3_BATCH_0_MIGRATION_SAFETY_CLOSEOUT.md` 替换为 `VACUUM INTO` 一致性快照；
> - 迁移窗口并发保护与事务边界已被 `PHASE_3_BATCH_0_FINAL_CONCURRENCY_AUDIT.md` 升级为 `data_version` 检测 + `BEGIN IMMEDIATE` 写锁 + 锁内复核 + 单外层事务内每版本 SAVEPOINT（整批原子）；
> - 测试数量已由 `PHASE_3_BATCH_0_LEGACY_MIGRATION_AUDIT.md` 更新为 migration-guard 45 项 / 全量 145 files 2380 tests（本报告 §5 的 17 项与 2352 为当时快照）；
> - 最终验收结论见 `PHASE_3_BATCH_0_FINAL_ACCEPTANCE_REPORT.md`。

---

## 1. Git 基线

| 项 | 值 |
|---|---|
| 分支 | `feat/unified-infinite-canvas`（与 `origin/feat/unified-infinite-canvas` 同步，0/0） |
| 开始 HEAD | `88e0534eee74cbbf0e0c84d3007bf33cd3aa77a4` |
| 结束 HEAD | `88e0534eee74cbbf0e0c84d3007bf33cd3aa77a4`（**未 commit**） |
| 合并 | **未合并任何分支**（仅以 patch 方式逐字引入 `origin/test` 的迁移 21–26 增量） |
| 用户原有未跟踪文件 | `BrewPhase_TEST_INTEGRATION_REPORT_20261218.md`、`docs/architecture/PHASE_3_C3_C4_FINAL_GATE_REVIEW.md` 原样保留 |
| 初始工作区 | 无已跟踪文件改动；本轮全部改动见 §6 清单 |

---

## 2. Migration Baseline

### 2.1 迁移冲突清单（真实分支证据）

| 编号 | 当前分支（改前） | `origin/test` | 其他分支 | 最终处理 |
|---:|---|---|---|---|
| 1–18 | 1–18 | 1–18（逐字一致） | 同 | 保留 |
| 19 | `canvas-edges` | `canvas-edges` | 历史提交 `b46e3e15`（coffee-logs）与 `6d4ba5c4`（canvas-edges）曾同占 19 | 保留 main 线既有顺序（19=canvas-edges，20=coffee-logs） |
| 20 | `coffee-logs` | `coffee-logs` | 同上 | 保留 |
| 21 | — | `mcp-write-operations` | `origin/feature/knowledge-network` 把 `record-relations` 放在 21（SQL 与 test 的 26 逐字相同） | 采用 test 线 21 = `mcp-write-operations`；knowedge-network 分叉库由 Guard 判 C3 拒绝 |
| 22 | — | `mcp-write-operations-error-code` | — | 逐字引入 |
| 23 | — | `mcp-write-operations-invalidation` | — | 逐字引入 |
| 24 | — | `mcp-write-operations-result-kind` | — | 逐字引入 |
| 25 | — | `mcp-ack-outbox` | — | 逐字引入 |
| 26 | — | `record-relations` | — | 逐字引入 |

**结论**：迁移 19 历史冲突破了 main 线写法（19=canvas-edges、20=coffee-logs）；真正需要对齐的是 test 线新增的 21–26。当前分支的 1–20 与 `origin/test` 的 1–20 完全一致，`origin/test` 只有 21–26 是迁移增量。

### 2.2 `origin/test` 120 commits 的范围裁定

- `git merge-base HEAD origin/test` 之后共 **120 commits**、356 个文件（roundtable 稳定性、canvas 缩略图、Personal Direction 屏蔽、Remote MCP 文档与 cloud 测试等）。
- 其中大量改动不属于 Batch 0 范围（如 cloud/mcp-oauth、roundtable、docs/remote-mcp 截图等）。
- **不合并整个分支**：仅以 `git diff HEAD origin/test -- Desktop/src/main/database/migrations.ts` 生成 patch 并 `git apply`，把 21–26 的 SQL 常量与注册表条目逐字引入；其余业务改动留待后续集成批次决策。
- 引入后比对：当前 `migrations.ts` 与 `origin/test` 版本的唯一差异是 `LATEST_MIGRATION_VERSION`、`assertValidMigrationRegistry()` 与 `migrate(sqlite, list = migrations)`（均为注册表守卫新增），21–26 的 name/sql 逐字一致。

### 2.3 最终版本号 N

- 最终集成基线：`origin/test` 迁移线 **1–26**（完整连续、唯一）。
- 当前注册表最大版本 = **26**，`migrations.length === 26`。
- **N = 最大版本 + 1 = 27**，留给 Batch 1（`canvas-manual-pins`）。**本批次未创建迁移 27，未写 `is_position_manual`。**

### 2.4 Migration Guard 实现（`Desktop/src/main/database/migration-guard.ts`）

**注册表不变量**（`migrations.ts`）：`assertValidMigrationRegistry()` 要求版本从 1 开始逐个 +1 且唯一；`migrate()` 与 `probeMigrationState()` 均调用。`LATEST_MIGRATION_VERSION` 导出供调用方使用。

**只读探测** `probeMigrationState(sqlite, list?)`：只做 SELECT / PRAGMA（`table_info` / `foreign_key_list` / `sqlite_master`），绝不写入。读取 `user_version` + 核心表 + 18–26 的 Schema 标记：

| 标记（since） | 判定内容 |
|---|---|
| 18 | `journey_snapshot_files.observation_status` 列 |
| 19 | `canvas_edges` 5 关键列 + `edges_canvas_idx` / `edges_pair_idx` |
| 20 | `coffee_logs` 列 + `coffee_logs_tasted_at_idx` |
| 21 | `mcp_write_operations` 12 列 + `mcp_write_ops_window_idx` / `mcp_write_ops_status_idx` |
| 22 / 23 / 24 | `last_error_code` / `invalidation_reason` / `result_kind` 列 |
| 25 | `mcp_ack_outbox` 8 列 + `uq_ack_outbox_lease`（唯一索引）+ `idx_ack_outbox_due` |
| 26 | `record_relations` 8 列 + 3 个普通索引 + `record_relations_pair_type_uidx` + 指向 `records` 的两个外键 |

分类规则：

| 类别 | 条件 | 动作 |
|---|---|---|
| C1 | 空库（fresh）；或 `1 ≤ user_version ≤ 25` 且 `since ≤ user_version` 的标记全部存在、`since > user_version` 的标记全部不存在 | 备份后迁移到 26 |
| C2 | `user_version === 26` 且 18–26 标记齐全、无超前标记 | 仅执行后续迁移 |
| C3 | 标记与 `user_version` 不匹配（缺标记或超前标记） | 抛 `MigrationStateError`，零 DDL 零写入 |
| C4 | `user_version > 26`；`user_version === 0` 但有表；缺核心表；探测抛错 | 抛 `MigrationStateError`，零 DDL 零写入 |

**安全复制表**：`CORE_TABLES`（init 的 15 张核心表）任一缺失即 C4。

**安全备份** `backupBeforeMigration()`：
1. `PRAGMA wal_checkpoint(TRUNCATE)`；`busy !== 0` 或 checkpoint 后 `-wal` 仍非空 → 抛错中止；
2. `copyFileSync` 主 `.db` → `<name>.pre-v<旧版本>-<时间戳>.bak`；
3. 只读重开备份校验 `integrity_check === 'ok'`、`user_version === 旧版本`、Schema 指纹 === 源库指纹；任一不符删除本次备份并抛错；
4. 写 `.meta.json`（format、createdAt、sourceDbPath、sourceVersion、schemaFingerprint、integrity、backupFile）；
5. `pruneBackups(keep = 2)` 仅保留最近 2 份**有效**备份（连同 meta 清理）；清理失败只忽略清理，不否定新备份；
6. 备份失败/被取消 → 抛错，迁移不开始；由 `openDatabase` 统一关闭连接并上抛。

**执行顺序**（`runGuardedMigrations` / `openDatabase`）：
1. `openDatabase` 先以 `readonly: true` 连接探测现有库；C3/C4 在打开可写连接前即抛 `MigrationStateError`（零 DDL 零写入）；
2. 打开可写连接设 pragma（WAL / synchronous / foreign_keys / busy_timeout / temp_store）；
3. 再次 `probeMigrationState` 并与初始只读探测比对 `userVersion / schemaFingerprint / kind`（数据库身份）；
4. C3/C4 抛错；待执行列表为空 → `verifyPostMigrationSchema` 后直接返回（重复启动幂等、不再备份）；
5. 非 fresh 且有 `dbFile` → 备份；备份后再次探测比对身份，变化则中止（不执行任何 DDL）；
6. `migrate(sqlite, list)`（每版一个事务，失败 `ROLLBACK` 并抛出 `migration <v> (<name>) failed`）；
7. `verifyPostMigrationSchema(sqlite, maxVersion)` + `postProbe`；
8. 成功日志：`[migration] upgraded v20 -> v26 (applied 21,22,23,24,25,26) backup=...`。

**恢复说明**：新增 `Desktop/docs/MIGRATION_RECOVERY.md`（备份命名、恢复步骤、C3 分叉库处理、失败状态、只读自检命令）。`MigrationStateError` 文本直接引用该文档。

**未采用**：直接写 Migration 21；跳过 21–26 写 27；合并整个 `origin/test`；自动修复分叉库；journal 表。

---

## 3. Journey Event 坐标修复

**根因**：`JourneyGroupShape.tsx` 中事件 Konva 节点位于 `<Group x={originX} y={originY}>` 内，`EventNodeShape.onMoved(x, y)` 给出的是**组内局部坐标**；原代码直接 `props.onEventMoved(event.id, x, y)` → `CanvasPage` → `moveJourneyEvent`，而 DB 约定事件行是**画布绝对坐标**。结果：拖动事件后 `position_x/y` 被写成局部坐标，事件跳到原点附近。

**修复**：
- 新增 `Desktop/src/shared/domain/journey-placement.ts`：`eventLocalToCanvasAbsolute()` / `eventCanvasToLocal()`，作为唯一换算口径（注释明写 Group 行=内容原点、Event 行=绝对坐标）。
- `JourneyGroupShape.tsx`：
  - `onMoved` 先 `eventLocalToCanvasAbsolute({ originX, originY, localX: x, localY: y })` 再交给 `onEventMoved`；
  - `localOf()` 改用 `eventCanvasToLocal()`（行为等价，统一口径）；
  - `renderRecordLinks()` 的 `targetX/Y` 改用 `eventCanvasToLocal()`。
- 未改 Repository / IPC / Schema / 同步协议；未引入 Group manual 标志（Batch 1 范围）；Group 行与其它事件行不受单事件拖动影响。

**坐标验证**：
- 单测 `tests/unit/journey-placement.test.ts`（3 项）：往返无损（含负局部坐标）、局部+原点=绝对、Group 平移 delta 无累积误差。
- 集成 `tests/integration/journey-event-coordinates.test.ts`（5 项）：放置绝对坐标 = 原点 + 局部；渲染层局部坐标经换算写入绝对；多次拖动不累积偏移；Group 移动时事件绝对坐标随 delta 平移、局部坐标不变；非有限坐标拒绝。
- E2E `tests/e2e/journey-fusion.e2e.spec.ts` 新增用例：真实拖拽事件后 DB 坐标 = 拖前绝对坐标 + 世界位移（并断言不等于「局部坐标当绝对」的错误值），Group 行与其他事件坐标不变。**已实跑通过。**

---

## 4. MCP moveNodes 画布归属校验

**原实现风险**：`moveNodes()` 每行 `UPDATE canvas_nodes SET position_x,position_y WHERE id = ?`，无 `canvas_id` 条件、无存在性/归属预检、无并发 CAS；伪造跨画布 `nodeId` 即可改到其它画布的节点；`touchCanvas(input.canvasId)` 还会误触目标画布活动。

**修复**（`Desktop/src/main/database/repositories/canvas.ts`）：
- `CanvasNodeMove` 新增必填 `expectedPositionX / expectedPositionY`（调用方从 DB 读到的 before 状态）。
- 参数校验：坐标与 expected 均需有限；重复 id 拒绝。
- 事务内：按 id 批量 `SELECT id, canvas_id, position_x, position_y`；每个 id 必须存在且 `canvasId` 匹配，否则抛 `canvas node not found in canvas`；每行当前坐标必须等于 expected，否则抛 `canvas node position changed` → 整事务回滚。
- 条件 UPDATE：`WHERE id = ? AND canvas_id = ? AND position_x = ? AND position_y = ?`；`changes !== 1` 立即抛错回滚；只改 `position_x/position_y/updated_at`；`recordChange` 与 `touchCanvas` 保持原位。
- 调用方 `CanvasService.arrangeNodesForMcp`：用 `listNodes()` 读取的 before 坐标构造 `expectedPositionX/Y` 传入；返回值 `{ moved: results.length, nodes }` **语义不变**（`moved` 仍是计划返回节点数，不是真实位移数）；activity `moves` 仍只含真实位移的节点。
- 未新增 Remote MCP 写工具（仍为 8 个只读工具）；未引入 pinned 字段（Batch 1）；`manual` 保护留待 Batch 1/3。

**测试证据** `tests/integration/canvas-move-nodes.test.ts`（8 项）：正常移动（坐标 + change_log + touchCanvas）；不存在节点拒绝零写入；错误 canvasId 拒绝零写入；跨 canvas 混合批次整批拒绝零写入；并发 before 不匹配整批回滚（所有行与 change_log 还原）；重复 id / 非有限坐标拒绝；`arrangeNodesForMcp` 返回结构兼容（`moved` 语义、nodes 与 DB 一致）；伪造跨画布 recordId 不会移动任何节点。

---

## 5. 测试结果

| 命令 | 退出码 | 结果 |
|---|---|---|
| `cd Desktop && pnpm typecheck` | 0 | PASS |
| `cd cloud && pnpm typecheck` | 0 | PASS |
| `cd Desktop && pnpm test` | 0 | **PASS：145 files / 2352 tests**（基线 141 / 2319 → +4 files / **+33 tests**） |
| `cd Desktop && pnpm build` | 0 | PASS |
| `cd Desktop && pnpm e2e tests/e2e/journey-fusion.e2e.spec.ts` | 0 | **2 passed**（含新增事件拖动绝对坐标用例） |
| `cd Desktop && pnpm e2e canvas-activity/add/edge-drag/playback/visual + mcp` | 0 | **13 passed / 1 skipped**（`canvas-visual` 按 `VISUAL_CHECK` 门槛未跑） |
| `cd Desktop && pnpm e2e journey-artifact / journey-canvas-evidence / journey-workspace` | 0 | **3 passed** |
| `cd cloud && pnpm test` | 1 | **NOT RUN（环境受阻）**：本机无测试 PostgreSQL `127.0.0.1:54329`（`ECONNREFUSED`），与本轮改动无关 |
| Desktop lint | — | NOT RUN（`package.json` 无 lint 脚本/配置） |

**新增测试 33 项**：`migration-guard.test.ts` 17、`canvas-move-nodes.test.ts` 8、`journey-event-coordinates.test.ts` 5、`journey-placement.test.ts` 3；另有 1 个 E2E 用例。

**既有测试调整**：仅 `canvas-service-activity.test.ts` 一处直接调用 `canvasRepo.moveNodes()` 的夹具补上 `expectedPositionX/Y`（签名新增必填 CAS 字段），断言未变；未删除、未跳过、未弱化任何既有断言。

**迁移相关既有断言**：全部 141 个既有测试文件不变且通过；E2E 种子以 `user_version = migrations.length` 建库，现为 26，与注册表一致。

---

## 6. 修改文件清单

**修改（7）**：`Desktop/src/main/database/migrations.ts`、`Desktop/src/main/database/client.ts`、`Desktop/src/main/database/repositories/canvas.ts`、`Desktop/src/main/application/canvas/canvas-service.ts`、`Desktop/src/renderer/src/features/canvas/JourneyGroupShape.tsx`、`Desktop/tests/integration/canvas-service-activity.test.ts`、`Desktop/tests/e2e/journey-fusion.e2e.spec.ts`

**新增（7）**：`Desktop/src/main/database/migration-guard.ts`、`Desktop/src/shared/domain/journey-placement.ts`、`Desktop/docs/MIGRATION_RECOVERY.md`、`Desktop/tests/integration/migration-guard.test.ts`、`Desktop/tests/integration/canvas-move-nodes.test.ts`、`Desktop/tests/integration/journey-event-coordinates.test.ts`、`Desktop/tests/unit/journey-placement.test.ts`

**未修改**：Schema 字段（无 `is_position_manual`）、Migration 27、Repository manual 语义、MCP `arrange_canvas_nodes` 契约、iOS / Android、Cloud 同步、Layout Engine / HUD / Undo / Journey 自动布局。

---

## 7. 风险与遗留项

| 分类 | 项 |
|---|---|
| 本批次已关闭 | 迁移 21–26 基线对齐；注册表连续唯一校验；C1/C2/C3/C4 只读分类；在线备份/完整性/身份复检/保留 2 份/失败中止；`eventLocalToCanvasAbsolute` 修复；`moveNodes` 归属 + CAS + 零写入；`moved` 兼容语义 |
| 后续 Batch 处理 | Batch 1：Migration 27 `canvas-manual-pins`、Repository/IPC manual；Batch 2：iOS/Desktop 同步 importer 规则；Batch 3：MCP `arrange_canvas_nodes` pinned/override/审计；Batch 4：布局/HUD/恢复/撤销；Batch 5：Journey 实时预览与 E2E 收口 |
| 残余风险 | ① 只读探测遇「崩溃后遗留 WAL 且无法只读打开」会按 C4 拒绝（设计上宁拒绝不误写；恢复路径见 `MIGRATION_RECOVERY.md`）；② `origin/test` 其余 120 commits 业务改动尚未并入，后续集成时 `migrations.ts` 只需保持 1–26 已对齐即可；③ Cloud 测试未跑（需本地 PostgreSQL）；④ `moveNodes` 的 pinned 保护尚未存在（待 Batch 1/3 引入 manual 列） |

---

## 8. 最终 Gate

| Gate | 判定 | 依据 |
|---|---|---|
| Migration Baseline Gate | **PASS** | 1–26 连续唯一且与 `origin/test` 逐字一致；N=27 已锁定；未创建新迁移；`assertValidMigrationRegistry` 已接入 `migrate`/probe |
| Migration Guard Gate | **PASS** | 17 项测试覆盖 C1/C2/C3/C4、备份、身份变化中止、失败回滚、幂等、openDatabase 端到端 |
| Journey Coordinate Gate | **PASS** | 3 单测 + 5 集成 + 1 E2E 实跑通过；Group/其他事件不变 |
| MCP Ownership Gate | **PASS** | 8 项集成测试；跨画布/不存在/并发 all-or-nothing 零写入；返回结构兼容 |
| **Batch 0 Overall Gate** | **PASS** | 全部必需项有实际测试证据；未越权进入 Batch 1 |

**停止点**：Batch 0 完成，未进入 Batch 1，未提交、未推送、未执行真实用户库迁移。
