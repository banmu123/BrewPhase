# Phase 3 Batch 0 — 最终集成验收报告（Final Integration Acceptance）

> 日期：2026-12-23 · 分支：`feat/unified-infinite-canvas` · HEAD：`88e0534eee74cbbf0e0c84d3007bf33cd3aa77a4`
> 性质：Batch 0 提交前最终只读验收；**除文档状态对齐外未修改任何代码；未提交、未推送、未进入 Batch 1**。

---

## 1. Git 基线

| 项 | 值 |
|---|---|
| 分支 | `feat/unified-infinite-canvas`（跟踪 `origin/feat/unified-infinite-canvas`，HEAD 与远端一致） |
| HEAD | `88e0534eee74cbbf0e0c84d3007bf33cd3aa77a4`（Phase 2 closeout 提交，未产生新 commit） |
| 已跟踪修改 | 7 个（见 §6） |
| 未跟踪文件 | 13 个 = Batch 0 自有 11 个 + 用户原有 2 个（见 §6/§7）；另本轮新增本验收报告 1 个 |
| 删除文件 | 0 |
| 合并 / reset / clean / stash | 无 |
| 本轮修改 | 仅 3 份文档状态对齐（两份旧报告加“后续修订说明”横幅、`MIGRATION_RECOVERY.md` §1/§8 更新）+ 新增本报告；**零生产代码改动** |

---

## 2. 四份历史报告一致性检查

| 检查维度 | IMPLEMENTATION（首版） | SAFETY CLOSEOUT | CONCURRENCY AUDIT | LEGACY AUDIT | 结论 |
|---|---|---|---|---|---|
| Migration 基线 | 1–26 连续唯一（`origin/test` 对齐），N=27 留给 Batch 1 | 未变更（v26 基准） | 未变更 | 1–26 逐条核对 | **一致** |
| 最终支持版本 | 26 | 26（`BASELINE_SCHEMA_VERSION`） | 26 | 26 | **一致** |
| 备份策略 | 首版 `wal_checkpoint(TRUNCATE)+copyFileSync` | 改为 `VACUUM INTO` 一致性快照 | 沿用 `VACUUM INTO` | 沿用 | 首版为历史状态；已加横幅指向 CLOSEOUT，**当前统一 `VACUUM INTO`** |
| 并发保护 | 未含（当时仅 backup 内检查） | `VACUUM INTO` + `data_version` 备份窗口检测 | 确认 D→E 无锁窗口，新增 `BEGIN IMMEDIATE` + 锁内 Schema/`data_version` 复核 + 整批原子 | 沿用新事务模型 | 已统一为「`data_version` 检测 + `BEGIN IMMEDIATE` + 锁内复核」；CLOSEOUT 已加横幅说明后续增强 |
| C1–C4 定义 | C1 空库或合法前缀；C2 正确 v26；C3 标记不匹配；C4 未知/降级 | 同左 | 同左 | 同左 | **一致**（恢复指南措辞细节不同但语义相同） |
| 历史迁移事务边界 | 当时守卫路径逐版本事务（`migrate` 语义） | 未涉及 | 守卫路径改为单外层事务 + 每版本 SAVEPOINT（整批原子）；`migrate()` 独立 API 未改 | 确认 1–26 全部兼容 | 已统一；IMPLEMENTATION 横幅注明事务边界已升级 |
| 测试数字 | migration-guard 17 / 全量 2352 | 27 / 2362 | 30 / 2365 | 45 / 2380 | 各报告为各自阶段快照；本轮复跑 = **45 / 2380**，与最终代码一致 |

**本轮文档状态对齐（仅文档，不改历史正文）**：
1. `PHASE_3_BATCH_0_IMPLEMENTATION_REPORT.md`：文首加「后续修订说明」横幅（备份机制 → VACUUM INTO、并发/事务边界 → BEGIN IMMEDIATE + SAVEPOINT、测试数 → 45/2380、指向最终验收报告）。
2. `PHASE_3_BATCH_0_MIGRATION_SAFETY_CLOSEOUT.md`：文首加「后续修订说明」横幅（D→E 窗口已由并发审计修复；文中行号/测试数为该阶段快照）。
3. `Desktop/docs/MIGRATION_RECOVERY.md`：§1 补充迁移阶段写锁/锁内复核说明；§8 将过期的「每个迁移各自一个事务」改为「单个外层写事务 + 每版本 SAVEPOINT，失败整批回滚」并注明 `migrate()` 独立接口保持逐版本（不用于启动路径）。

---

## 3. 代码最终审查结果

审查文件：`migration-guard.ts`（783 行）、`client.ts`、`migrations.ts`、`migration-guard.test.ts`（1294 行）、`MIGRATION_RECOVERY.md`。

| # | 检查项 | 结果 | 代码证据 |
|---:|---|---|---|
| 1 | Migration 1–26 连续且唯一 | PASS | `migrations` 数组 version 1..26（`migrations.ts:1091-1131`）；`assertValidMigrationRegistry` 按 `index+1` 校验（`migrations.ts:1140-1150`）；测试断言 `length===26`、`LATEST===26` |
| 2 | `LATEST_MIGRATION_VERSION` 正确 | PASS | `migrations.ts:1132` = 末项 `26`；测试断言 `26` |
| 3 | `assertValidMigrationRegistry()` 执行位置 | PASS | `migrate()`（`migrations.ts:1157`）、`probeMigrationState()`（`migration-guard.ts:334`）、`runGuardedMigrations()`（`migration-guard.ts:684`）入口均调用 |
| 4 | C1–C4 分类与 Schema 标记一致 | PASS | `buildMarkers` 18–26（列/索引/唯一索引/外键计数）+ 15 张核心表；C3 缺索引/缺列/缺外键/分叉库、C4 高版本/缺核心表/v0 有表/损坏库均有测试且零 DDL |
| 5 | `VACUUM INTO` 失败 fail-closed | PASS | `backupBeforeMigration` try/catch 清理目标 `.bak`/meta 后抛 `backup failed`（`migration-guard.ts:559-612`）；调用方未拿到备份即中止，零 DDL；测试覆盖缺目录/注入失败/损坏校验 |
| 6 | `.meta.json` 与备份对应 | PASS | `backupMetaPath` 由 `.bak` 路径派生；仅在校验通过后写入，含 `method:'vacuum-into'`、`sourceDbPath`、`sourceVersion`、`schemaFingerprint`、`backupFile`；prune 同删 meta |
| 7 | 备份保留策略 | PASS | `pruneBackups(dbFile, keep=2)`（`migration-guard.ts:616`）仅统计 `verifyBackupFile` 有效的备份，淘汰最旧有效备份与 meta；测试验证保留最近 2 份 |
| 8 | `data_version` 覆盖备份期间并发提交 | PASS | `dataVersionBefore` 在探测后读取（L702）；备份后 `readDataVersion !== dataVersionBefore` 抛 `database was modified by another connection during backup`（L736-739）；测试含真实子进程写入与 hook 提交 |
| 9 | `BEGIN IMMEDIATE` 在迁移 SQL 之前 | PASS | `migration-guard.ts:748` 取写锁，`750` 锁内探测复核，`761` 才调用迁移执行；测试证明取锁失败（外部持写事务）零 DDL |
| 10 | 锁内 Schema 与 `data_version` 复核 | PASS | L750-759 比对 `lockedProbe` 的 `userVersion/schemaFingerprint/kind` 与 `dataVersionBefore`，不一致抛 `database was modified by another connection before migration started` 并 ROLLBACK；`afterBackupCheck` 测试覆盖该窗口 |
| 11 | SAVEPOINT 正确释放 | PASS | `applyPendingMigrationsInLock`（L654-677）：`SAVEPOINT migration_<v>` → `exec(sql)` → `pragma user_version` → `RELEASE`；失败 `ROLLBACK TO` + `RELEASE` 后抛错 |
| 12 | 迁移失败整批回滚 | PASS | 外层 catch 在 `sqlite.inTransaction` 时 `ROLLBACK`（L768-773）；测试：v20 中 22 失败后 21 不残留；v0/1/10/19/20/25 破坏 26 后全部回退到起点并可重试成功 |
| 13 | `verifyPostMigrationSchema` 在 COMMIT 前执行 | PASS | L762 调用，L763 才 `COMMIT`；失败走 ROLLBACK 分支 |
| 14 | COMMIT 后探测正确 | PASS | L774 `postProbe = probeMigrationState(sqlite, list)` 在提交后执行并随结果返回；全部升级路径断言 `postProbe.kind==='C2'` |
| 15 | v26 数据库幂等启动 | PASS | `pending.length===0` 分支（L705-714）只做 `verifyPostMigrationSchema` 后返回 `appliedVersions:[]`/`backup:null`，不取锁不迁移；测试断言无新备份且库文件 SHA-256 不变 |

**其他 Batch 0 功能未受影响**：
- Journey Event 坐标：`journey-placement.ts`（32 行）+ `JourneyGroupShape.tsx` 3 处换算未被本轮改动；单测 3 / 集成 5 随全量测试通过，`journey-fusion` E2E 2 项（含新增绝对坐标用例）本轮复跑通过。
- MCP `moveNodes`：`repositories/canvas.ts` + `canvas-service.ts` 的归属预检 + CAS 未被改动；`canvas-move-nodes.test.ts` 8 项随全量测试通过。
- 本轮未改 Schema、未建 Migration 27、未写 `is_position_manual`、未改 iOS/Android/Cloud/MCP 工具契约。

---

## 4. Batch 0 所有功能验收状态

| 工作流 | 验收状态 | 依据 |
|---|---|---|
| 迁移基线对齐（1–26、N=27） | **PASS** | `PHASE_3_BATCH_0_IMPLEMENTATION_REPORT.md` |
| Migration Guard（C1–C4 / 备份 / 恢复指南） | **PASS** | `PHASE_3_BATCH_0_MIGRATION_SAFETY_CLOSEOUT.md` + 本轮复验 |
| 迁移并发边界（D→E 修复 + 原子事务） | **PASS** | `PHASE_3_BATCH_0_FINAL_CONCURRENCY_AUDIT.md` + 本轮复验 |
| 历史迁移事务兼容性（1–26） | **PASS** | `PHASE_3_BATCH_0_LEGACY_MIGRATION_AUDIT.md` + 本轮复验 |
| Journey Event 绝对坐标修复 | **PASS** | 3 单测 + 5 集成 + 2 E2E（本轮 `journey-fusion` 2 passed） |
| MCP `moveNodes` 画布归属 + CAS | **PASS** | 8 项集成测试随全量通过 |
| 恢复指南与文档一致性 | **PASS** | `MIGRATION_RECOVERY.md` 本轮 §1/§8 已修正；两份旧报告已加状态横幅 |

---

## 5. 测试执行结果

| # | 命令 | 退出码 | 结果 |
|---:|---|---:|---|
| 1 | `cd Desktop && pnpm typecheck` | 0 | PASS |
| 2 | `cd Desktop && pnpm vitest run tests/integration/migration-guard.test.ts` | 0 | **45 passed**（4.30s） |
| 3 | `cd Desktop && pnpm test` | 0 | **PASS：145 files / 2380 tests**（167.16s） |
| 4 | `cd Desktop && pnpm build` | 0 | PASS |
| 5 | `cd Desktop && pnpm e2e tests/e2e/canvas-activity.e2e.spec.ts` | 0 | 1 passed（10.4s） |
| 6 | `cd Desktop && pnpm e2e tests/e2e/journey-fusion.e2e.spec.ts`（补跑确认坐标修复） | 0 | 2 passed（12.4s） |
| 7 | `cd cloud && pnpm typecheck` | 0 | PASS |
| 8 | `cd cloud && pnpm lint` | 0 | PASS |
| 9 | `cd cloud && pnpm test` | 非 0 | **NOT RUN（环境受阻）**：`cannot reach test PostgreSQL at postgres://…@127.0.0.1:54329/…`（`ECONNREFUSED`），与 Batch 0 改动无关 |
| 10 | Desktop lint | — | NOT RUN（`package.json` 无 lint 脚本/配置） |

**测试基线对比**：Phase 2 closeout 为 141 files / 2319 tests；当前 145 files / 2380 tests → **+4 files / +61 tests**（首版 Batch 0 +33、Safety +10、并发审计 +3、兼容性审计 +15）。历史报告中的 17/27/30/45 均对应各自阶段真实快照。

---

## 6. Git Diff 文件分类

### 6.1 已跟踪修改（7 个）

| 文件 | 归属 |
|---|---|
| `Desktop/src/main/database/migrations.ts` | 迁移 21–26 基线 + 注册表守卫 |
| `Desktop/src/main/database/client.ts` | `openDatabase` 接入 Migration Guard |
| `Desktop/src/renderer/src/features/canvas/JourneyGroupShape.tsx` | Journey Event 绝对坐标修复 |
| `Desktop/src/main/database/repositories/canvas.ts` | `moveNodes` 归属 + CAS |
| `Desktop/src/main/application/canvas/canvas-service.ts` | `arrangeNodesForMcp` 传 before 坐标 |
| `Desktop/tests/integration/canvas-service-activity.test.ts` | `moveNodes` 夹具补 CAS 字段（断言未改） |
| `Desktop/tests/e2e/journey-fusion.e2e.spec.ts` | 新增事件拖动绝对坐标 E2E 用例 |

### 6.2 新增 Batch 0 文件（11 个，另本轮 +1 验收报告）

- 源码（2）：`Desktop/src/main/database/migration-guard.ts`、`Desktop/src/shared/domain/journey-placement.ts`
- 测试（4）：`Desktop/tests/integration/migration-guard.test.ts`、`Desktop/tests/integration/canvas-move-nodes.test.ts`、`Desktop/tests/integration/journey-event-coordinates.test.ts`、`Desktop/tests/unit/journey-placement.test.ts`
- 文档（5 + 本报告）：`Desktop/docs/MIGRATION_RECOVERY.md`、`docs/architecture/PHASE_3_BATCH_0_IMPLEMENTATION_REPORT.md`、`docs/architecture/PHASE_3_BATCH_0_MIGRATION_SAFETY_CLOSEOUT.md`、`docs/architecture/PHASE_3_BATCH_0_FINAL_CONCURRENCY_AUDIT.md`、`docs/architecture/PHASE_3_BATCH_0_LEGACY_MIGRATION_AUDIT.md`、`docs/architecture/PHASE_3_BATCH_0_FINAL_ACCEPTANCE_REPORT.md`

### 6.3 删除文件
无。

### 6.4 提交建议（本轮不执行）
使用精确路径 `git add`（**不要 `git add -A`**），排除下列用户原有文件。

---

## 7. 用户原有文件保护情况

| 文件 | 状态 | 处理 |
|---|---|---|
| `BrewPhase_TEST_INTEGRATION_REPORT_20261218.md` | 原样存在（11,510 bytes，mtime 2026-12-18 22:06），未修改、未删除 | **排除在 Batch 0 提交之外** |
| `docs/architecture/PHASE_3_C3_C4_FINAL_GATE_REVIEW.md` | 原样存在（164,323 bytes，mtime 2026-12-23 13:53，前序审查阶段产物），未修改 | **排除在 Batch 0 提交之外** |

两个文件均仍为未跟踪状态；本轮所有操作（读取、测试、构建）未写入或覆盖它们。

---

## 8. 已知非阻塞风险

1. 单实例锁作用域为 userData，不覆盖自定义数据目录路径；迁移窗口由 `BEGIN IMMEDIATE` 写锁 + 锁内复核保护，外部 SQLite 写者无法插入（绕过 SQLite 直接替换数据库文件属 OS 层，不在数据库锁模型内）。
2. 外部写者持续占用写锁时 `BEGIN IMMEDIATE` 按 `busy_timeout`（5000ms）超时 → 升级中止、应用不启动（设计上的 fail-closed），待写者结束重试。
3. `VACUUM INTO` 需要与库大小相当的临时磁盘空间；磁盘满会备份失败并中止，不污染源库。
4. `migrate()` 独立导出仍为逐版本事务（旧接口/测试用），应用启动路径不经过它。
5. Cloud 测试依赖本地测试 PostgreSQL（`127.0.0.1:54329`），当前未启动 → NOT RUN；Batch 0 未改 cloud，类型检查与 lint 均通过。
6. `canvas-visual` E2E 仍按 `VISUAL_CHECK=1` 门槛未执行（非本批必需项）。
7. `origin/test` 其余 120 commits 业务改动未并入（按 Batch 0 基线与范围决定，迁移线 1–26 已逐字对齐）。
8. 历史报告中的行号/测试数为各自阶段快照；已在 IMPLEMENTATION 与 CLOSEOUT 文首加「后续修订说明」横幅避免误读。
9. `GuardedMigrationOptions.afterBackupCheck` 为可选测试注入钩子（生产不传，默认无行为）。

---

## 9. 最终 Gate

| 项目 | 判定 |
|---|---|
| 四份报告一致性 | PASS |
| 最终代码审查（15 项） | PASS |
| Batch 0 功能验收（迁移基线 / Guard / 并发 / 兼容性 / Journey / MCP） | PASS |
| 测试与构建（Desktop typecheck/test/build/E2E、Cloud typecheck/lint） | PASS（Cloud 单元测试受本地 PostgreSQL 环境限制，如实 NOT RUN） |
| 文件与用户原有文件保护 | PASS |
| **Batch 0 Final Gate** | **PASS** |

**READY_TO_COMMIT = YES**（等待人工确认后按 §6 精确路径提交；本轮未提交、未推送、未进入 Batch 1）。
