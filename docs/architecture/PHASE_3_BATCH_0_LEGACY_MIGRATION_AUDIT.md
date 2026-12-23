# Phase 3 Batch 0 — 历史迁移事务兼容性审计（Legacy Migration Transaction Compatibility Audit）

> 日期：2026-12-23 · 分支：`feat/unified-infinite-canvas` · HEAD：`88e0534eee74cbbf0e0c84d3007bf33cd3aa77a4`
> 审查对象：`migration-guard.ts` 的 `BEGIN IMMEDIATE + SAVEPOINT` 单外层事务模型是否兼容 `migrations.ts` 的 Migration 1–26 全部 SQL。
> 结论：**全部兼容，未修改生产代码；仅新增回归测试**。未提交、未推送、未进入 Batch 1。



---

## 1. Migration 1–26 逐条兼容性检查结果

检查方式：完整读取 `Desktop/src/main/database/migrations.ts` 的 26 个 SQL 常量（L14–L1090），并用脚本把每段 SQL 按分号拆成语句、按首关键字分类（注释已剔除），再按 SQLite 事务语义人工核对。

|  # | name                                | 语句类型（首关键字）                           | 事务内兼容 | 说明                                                                                                                                                                     |
| -: | ----------------------------------- | ------------------------------------ | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|  1 | `init`                              | `create` × N                         | 是     | 建核心表/索引；含 `AUTOINCREMENT`（`sqlite_sequence`）、FK `REFERENCES`；DDL 可回滚，无状态副作用                                                                                            |
|  2 | `sync-align-ios`                    | `alter`×7 + `create`×2               | 是     | `ADD COLUMN ... NOT NULL DEFAULT`（常量默认值）与建表/索引；SQLite 支持事务内 ADD COLUMN                                                                                                 |
|  3 | `conflict-delete-operation`         | `alter` + `create index`             | 是     | 加列（常量默认 `'upsert'`）+ 普通索引                                                                                                                                              |
|  4 | `rejected-remote-fingerprints`      | `create table`                       | 是     | 纯建表                                                                                                                                                                    |
|  5 | `resolver-metadata-separation`      | `create table` + `create index`      | 是     | 纯建表/索引（FK → `records`）                                                                                                                                                 |
|  6 | `canvas-notes`                      | `create table` + `create index`      | 是     | 纯建表/索引                                                                                                                                                                 |
|  7 | `mcp-access`                        | `create table`×3 + `create index` ×3 | 是     | 纯建表/索引                                                                                                                                                                 |
|  8 | `work-contexts`                     | `create table`×2 + `create index`×3  | 是     | 纯建表/索引（GROUP UNIQUE）                                                                                                                                                   |
|  9 | `personal-direction`                | `create table`×3 + `create index`×4  | 是     | 纯建表/索引（FK 指向 8 的表）                                                                                                                                                     |
| 10 | `ai-conversations`                  | `create table`×2 + `create index`×2  | 是     | 无 `IF NOT EXISTS`，与旧行为一致（表已存在时本来就会失败）                                                                                                                                  |
| 11 | `roundtable-panels`                 | `create table`                       | 是     | 联合主键，无额外语义                                                                                                                                                             |
| 12 | `local-workspaces`                  | `create table`×2 + `create index`×2  | 是     | 含 `CREATE UNIQUE INDEX`                                                                                                                                                |
| 13 | `reply-intelligence`                | `create table`×3 + `create index`×3  | 是     | 纯建表/索引（自引用外键链均指向已建表）                                                                                                                                                   |
| 14 | `agent-journeys`                    | `create table`×4 + `index`×N         | 是     | 纯建表/索引，含自引用 FK（`parent_event_id`）与 `ON DELETE CASCADE/SET NULL`                                                                                                        |
| 15 | `canvas-journey-fusion`             | `create table`×3 + 索引                | 是     | 含**部分唯一索引**（`WHERE event_id IS NULL / NOT NULL`）；SQLite 支持事务内创建                                                                                                        |
| 16 | `journey-workspace-binding`         | `alter` + `create index`             | 是     | `ALTER TABLE agent_journeys ADD COLUMN workspace_id TEXT REFERENCES local_workspaces(id) ON DELETE SET NULL`：`foreign_keys=ON` 时要求该列默认值为 NULL（此处正是 NULL），合法；已有行得到 NULL |
| 17 | `journey-workspace-evidence`        | `create table`×2 + 索引                | 是     | 纯建表/索引（含 FK 与 UNIQUE）                                                                                                                                                  |
| 18 | `journey-file-observation`          | `alter`                              | 是     | 加可空列（无默认值 → 历史行 NULL）                                                                                                                                                  |
| 19 | `canvas-edges`                      | `create table` + 索引                  | 是     | 纯建表/唯一索引                                                                                                                                                               |
| 20 | `coffee-logs`                       | `create table` + 索引                  | 是     | 纯建表/索引                                                                                                                                                                 |
| 21 | `mcp-write-operations`              | `create table` + 索引×2                | 是     | 含 CHECK 约束；纯 DDL                                                                                                                                                       |
| 22 | `mcp-write-operations-error-code`   | `alter`                              | 是     | 加列 + CHECK（`is null or in (...)`，历史行 NULL 通过）                                                                                                                          |
| 23 | `mcp-write-operations-invalidation` | `alter`                              | 是     | 同上                                                                                                                                                                     |
| 24 | `mcp-write-operations-result-kind`  | `alter`                              | 是     | 同上                                                                                                                                                                     |
| 25 | `mcp-ack-outbox`                    | `create table` + 唯一索引 + 普通索引         | 是     | 含 CHECK 约束；纯 DDL                                                                                                                                                       |
| 26 | `record-relations`                  | `create table` + 索引×4                | 是     | 含 CHECK、唯一索引、2 个 `ON DELETE CASCADE` 外键；纯 DDL                                                                                                                          |

**语句分类统计**：全部 26 个迁移仅包含 `create table / create [unique] index / alter table add column`；**无任何 `insert / update / delete / replace` 数据迁移，也无 `drop / rename / trigger / view`**。

---

## 2. 不兼容 SQL 与风险说明

**未发现任何不兼容 SQL。** 逐项核对清单：

| 检查项                                                               | 结果 | 证据                                                                                                                                           |
| ----------------------------------------------------------------- | -- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 含 `BEGIN` / `COMMIT` / `ROLLBACK`                                 | 否  | 全文件仅 `migrate()` 函数体（L1158–1167）有事务控制；26 个 SQL 常量中没有                                                                                         |
| 含 `VACUUM`                                                        | 否  | 语法扫描与全文检索均无                                                                                                                                  |
| 含事务内无效/特殊的 `PRAGMA`                                               | 否  | SQL 常量中无任何 `PRAGMA`；`journal_mode=WAL`、`foreign_keys=ON` 等由 `openDatabase()` 在事务**之前**设置，不依赖事务内切换                                            |
| 需在事务外执行的 SQLite 操作（`ATTACH/DETACH/ANALYZE/REINDEX/VACUUM INTO` 等） | 否  | 无                                                                                                                                            |
| 依赖独立提交或独立事务才能正确执行                                                 | 否  | 无数据 DML；所有 DDL（含 `ALTER TABLE ADD COLUMN`、`CREATE UNIQUE INDEX`、部分索引、自引用外键、CHECK）在 SQLite 中均支持事务内执行与回滚；`SAVEPOINT`/`RELEASE` 与 DDL 语义兼容（已实测） |
| `SAVEPOINT` 嵌套冲突                                                  | 否  | SQL 常量中不存在 `SAVEPOINT`/`RELEASE`；守卫使用 `migration_<version>` 命名且每版本独立释放，不与业务语句冲突                                                              |
| 迁移失败后无法完整回滚的操作                                                    | 否  | 全部为普通表/索引/列的创建与追加；无 `PRAGMA` 切换、无外部文件/扩展写入；SQLite DDL 事务性回滚覆盖 1–26                                                                           |
| 外层事务中改变后续迁移行为的状态设置                                                | 否  | 无 `PRAGMA foreign_keys`/`legacy_alter_table`/`recursive_triggers` 等连接级状态设置；无临时表/触发器；`user_version` 由守卫每版本设置，事务内可见（已实测）                       |

**按 SQLite 语义额外核对的两处边界**：

1. **Migration 16**：`foreign_keys=ON` 时 `ALTER TABLE ... ADD COLUMN ... REFERENCES ...` 要求新列默认值为 NULL——该迁移未写 DEFAULT（即 NULL），合法；在 `openDatabase` 真实路径（`PRAGMA foreign_keys=ON`）且 `agent_journeys` 已有历史行时升级成功（见 §3 测试 6）。
2. **Migration 22–24**：`ADD COLUMN ... CHECK(...)` 的 CHECK 对已有行为 `col is null or col in (...)`，历史行 NULL 全部通过；在 v21 已有 `mcp_write_operations` 行时升级成功（见 §3 测试 7）。
3. **Migration 1 的 `AUTOINCREMENT`**（`change_log.seq`）会创建内部表 `sqlite_sequence`，同样受事务回滚覆盖；测试中 v0 破坏性升级回滚后库回到空库（`tableNames(sqlite) === []`）。

> 结论：Migration 1–26 在 `BEGIN IMMEDIATE` 单外层事务 + 每版本 `SAVEPOINT` 模型下全部安全可执行；新事务机制无需改动。

---

## 3. 各升级路径测试结果

测试文件：`Desktop/tests/integration/migration-guard.test.ts`（本轮新增两个 `describe`，共 **15** 个用例；该文件 30 → **45** 项全绿）。

### 3.1 正向升级路径

| 路径             | 起点状态                           | 期望                                                      | 实际结果 |
| -------------- | ------------------------------ | ------------------------------------------------------- | ---- |
| **v0 fresh**   | 空文件（`probe.isFresh=true`，无备份）  | `appliedVersions=1..26`、`toVersion=26`、无 `.bak`         | PASS |
| **v1 → v26**   | `init` 已应用 + `local_state` 标记行 | 应用 `2..26`、数据保留                                         | PASS |
| **v10 → v26**  | 1–10 已应用 + 标记行                 | 应用 `11..26`、数据保留                                        | PASS |
| **v19 → v26**  | 1–19 已应用 + 标记行                 | 应用 `20..26`、数据保留                                        | PASS |
| **v20 → v26**  | 1–20 已应用 + 标记行                 | 应用 `21..26`、数据保留                                        | PASS |
| **v25 → v26**  | 1–25 已应用 + 标记行                 | 应用 `26`、数据保留                                            | PASS |
| **v26 → 当前最新** | 1–26 已应用 + 标记行                 | `appliedVersions=[]`、`backup=null`、不新建备份、库文件 SHA-256 不变 | PASS |

每条路径同时断言：`user_version === 26`、`verifyPostMigrationSchema(sqlite, 26)` 不抛错、`PRAGMA integrity_check === 'ok'`、`PRAGMA foreign_key_check` 返回空数组、升级后 `probeMigrationState().kind === 'C2'`、`mcp_write_operations` / `record_relations` 存在、`local_state` 中的标记数据保留。

### 3.2 失败回滚与重试路径

对 **v0、v1、v10、v19、v20、v25** 六条路径：将注册表改为连续 1–26 但把第 26 条替换为必然失败的 SQL（`alter table no_such_table add column x text;`），调用 `runGuardedMigrations`：

- 抛错匹配 `migration 26 (broken-26) failed`；
- **整批回滚**：`user_version` 回到起点（0/1/10/19/20/25）；`record_relations` 不存在；v0 回到空库（`tableNames === []`、`probe.isFresh === true`）；v1–v25 下 `mcp_write_operations` 是否存在与起点一致（v20 为 false、v25 为 true），且起点写入的 `local_state` 标记行仍在、`integrity_check=ok`；
- 随后用正常注册表重新调用 `runGuardedMigrations`：应用 `start+1..26`，`user_version=26`、`verifyPostMigrationSchema` 通过、`integrity_check=ok`、`foreign_key_check=[]`、探测为 C2。

### 3.3 `foreign_keys=ON` 且已有历史数据的真实 `openDatabase` 路径

| 测试                                    | 场景                                                                                             | 结果                                                                                      |
| ------------------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| v15 已有 `agent_journeys` 行 → v26       | `openDatabase(file)`（设置 `foreign_keys=ON`、WAL、备份）执行 Migration 16 的 `ADD COLUMN ... REFERENCES` | PASS：`foreign_keys=1`、升级到 26、历史行保留且 `workspace_id=null`、完整性/外键检查通过                      |
| v21 已有 `mcp_write_operations` 行 → v26 | `openDatabase(file)` 执行 Migration 22–24 的 `ADD COLUMN ... CHECK`                               | PASS：升级到 26、历史行保留且 `last_error_code/invalidation_reason/result_kind` 均为 null、完整性/外键检查通过 |

---

## 4. 数据库完整性与外键检查结果

所有正向路径、失败回滚后重试路径、`openDatabase` 外键路径均执行：

- `PRAGMA integrity_check` → 全部 `ok`
- `PRAGMA foreign_key_check` → 全部为空（无违规）
- `verifyPostMigrationSchema(sqlite, 26)` → 全部通过；最终探测全部为 `C2`（无缺失/超前标记）

未发现任何路径出现「版本已到 26 但结构缺失」或外键/完整性异常。

---

## 5. 必要修改及新增测试

### 生产代码修改

**无。** 本轮未修改 `migration-guard.ts`、`migrations.ts` 或其他任何生产代码；单外层事务 + SAVEPOINT 机制保持不变（上一轮最终并发审计的 `BEGIN IMMEDIATE`、锁内复核、`applyPendingMigrationsInLock` 均未动）。

### 新增回归测试（`Desktop/tests/integration/migration-guard.test.ts`，30 → 45，+15）

1. `历史升级路径（单外层事务 + SAVEPOINT 兼容性）`（13 项）：
   - v0 fresh → v26（含无备份、完整性/外键/验证/探测）；
   - `it.each` v1 / v10 / v19 / v20 / v25 → v26（应用版本列表、数据保留、完整性/外键/验证/C2）；
   - v26 → 最新（不重复执行、不新建备份、库文件哈希不变）；
   - `it.each` v0 / v1 / v10 / v19 / v20 / v25 中途失败整批回滚 + 重试成功。
2. `foreign_keys=ON 下的历史迁移语义（openDatabase 真实路径）`（2 项）：
   - v15 已有 Journey 行 → v26（Migration 16 ADD COLUMN REFERENCES）；
   - v21 已有 `mcp_write_operations` 行 → v26（Migration 22–24 ADD COLUMN CHECK）。

### 执行结果

| 命令                                                                        | 退出码 | 结果                                              |
| ------------------------------------------------------------------------- | --- | ----------------------------------------------- |
| `cd Desktop && pnpm typecheck`                                            | 0   | PASS                                            |
| `cd Desktop && pnpm vitest run tests/integration/migration-guard.test.ts` | 0   | **45 passed**                                   |
| `cd Desktop && pnpm test`                                                 | 0   | **145 files / 2380 tests PASS**（上一轮 2365 → +15） |
| `cd Desktop && pnpm build`                                                | 0   | PASS                                            |
| Cloud 测试                                                                  | —   | 未涉及、未改动；本机仍无测试 PostgreSQL，保持 NOT RUN            |

---

## 6. 最终 Gate

| 项目                 | 判定       |
| ------------------ | -------- |
| **历史迁移事务兼容性 Gate** | **PASS** |

**依据**：Migration 1–26 全部为 `create table / create index / alter table add column` 纯 DDL，无 BEGIN/COMMIT/ROLLBACK、VACUUM、PRAGMA、DROP/RENAME/TRIGGER/VIEW 与数据 DML；无独立提交依赖、无 SAVEPOINT 名冲突、无事务内不可回滚操作、无改变后续迁移行为的连接级状态设置；`foreign_keys=ON` 下的 `ADD COLUMN ... REFERENCES`（Migration 16）与 `ADD COLUMN ... CHECK`（Migration 22–24）经真实 `openDatabase` 路径验证通过；v0/v1/v10/v19/v20/v25/v26 全部升级路径与 6 条失败整批回滚/重试路径实测通过，`integrity_check=ok`、`foreign_key_check=[]`、`verifyPostMigrationSchema` 通过。未发现不兼容项，因此不修改生产代码。

停止点：兼容性审计完成，未提交、未推送、未创建 Migration 27、未进入 Batch 1。
