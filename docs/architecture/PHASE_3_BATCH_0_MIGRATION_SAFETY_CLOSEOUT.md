# Phase 3 Batch 0 — Migration Guard 安全收口报告

> 日期：2026-12-23 · 分支：`feat/unified-infinite-canvas` · HEAD：`88e0534eee74cbbf0e0c84d3007bf33cd3aa77a4`
> 性质：Batch 0 的 Migration Guard 专项安全核验与必要修复；**未提交、未推送、未进入 Batch 1**。
>
> **后续修订说明**：本报告记录 Safety Closeout 阶段的状态（`VACUUM INTO` 快照 + `data_version` 备份窗口检测）。其后的 `PHASE_3_BATCH_0_FINAL_CONCURRENCY_AUDIT.md` 已确认并修复「第二次 `data_version` 复核 → 第一条 Migration」的无锁窗口：增加 `BEGIN IMMEDIATE` 写锁、锁内 Schema/`data_version` 复核与单外层事务内每版本 SAVEPOINT（整批原子）。本报告中的行号（如 L519/L647）与测试数（27 项 / 2362）为该阶段快照；当前最终状态见 `PHASE_3_BATCH_0_FINAL_ACCEPTANCE_REPORT.md`。

---

## 1. Git 基线和工作区保护

| 项 | 值 |
|---|---|
| 分支 | `feat/unified-infinite-canvas`（与远程同步 0/0） |
| HEAD | `88e0534e`（未 commit，未切换分支） |
| 开始时工作区 | Batch 0 未提交改动（7 个已跟踪修改 + 9 个未跟踪文件，含用户原有 `BrewPhase_TEST_INTEGRATION_REPORT_20261218.md` 与 `PHASE_3_C3_C4_FINAL_GATE_REVIEW.md`） |
| 本轮修改 | 仅 `migration-guard.ts`、`migration-guard.test.ts`、`MIGRATION_RECOVERY.md` + 本报告；**未改 `client.ts`**（无需改动）、未改其他业务文件 |
| 未执行 | 无 reset/clean/stash、无合并、无生产/用户数据库操作、无 Migration 27、无 `is_position_manual`；用户原有未跟踪文件原样保留 |

---

## 2. 备份并发安全：原实现的真实缺陷（代码分析）

原 `backupBeforeMigration()`（Batch 0 首版）：`PRAGMA wal_checkpoint(TRUNCATE)` → 检查 `busy`/`-wal` 大小 → `copyFileSync(db, backup)` → 只读校验 `integrity_check`/`user_version`/Schema 指纹。

逐一回答 3.1：

| 问题 | 事实结论 |
|---|---|
| checkpoint 成功后其他连接是否还能写入？ | **能**。`TRUNCATE` 只是把当前 WAL 合并回主库并截断，不阻止之后的写；WAL 模式下其他连接（含其他进程）随后提交仍写入新的 `-wal` |
| 复制主 `.db` 时会不会产生新的 WAL 写入？ | **会**。窗口期内的任何提交只落在 `-wal`，`copyFileSync` 只复制主文件，必然漏掉这些已提交行（数据丢失，`user_version`/Schema 指纹校验查不出来） |
| 主库内容与 WAL 状态是否可能不一致？ | **可能**。更严重：另一个连接的自动 checkpoint 可以在 `copyFileSync` 进行时改写主库页面 → 备份可能是撕裂的（好情况被完整性检查抓到，坏情况通过完整性与指纹校验但已不是一致快照） |
| 复制过程中是否有事务提交？ | **可能**（其他连接/进程），无法由本连接的 checkpoint 返回值排除 |
| 当前连接是否唯一连接？ | **不能假设**。单实例锁不能约束测试、旧版本实例、外部工具或第二连接 |
| Electron 主进程其他 Repository 能否同时写？ | 启动路径中 `openDatabase()` 时服务尚未创建；Node 主线程同步执行意味着**同进程** JS 不会在同步备份中插入写入。但旧设计仍对跨进程写者不安全，而且这一“单线程假设”不是可证明的安全边界 |

结论：旧备份只保证「截断那一刻」的完整，无法保证复制时的一致；校验项（版本/Schema 指纹）只覆盖结构不覆盖数据，**漏掉并发提交是静默的**。此外 `checkpoint(TRUNCATE)` 在存在读事务时返回 `busy: 1`，会把合法升级误判为备份失败（可用性问题，已由新方案顺带消除）。

---

## 3. 最终选择的备份方案及理由

**选择：SQLite 原生一致性快照 `VACUUM INTO ?`（单条同步 SQL），配合只读校验与 `PRAGMA data_version` 并发提交检测。**

已实测验证的事实（better-sqlite3 13.0.3 捆绑的 SQLite）：

| 验证点 | 结果 |
|---|---|
| 目标库由另一连接写入但未 checkpoint（数据只在 `-wal`） | `VACUUM INTO` 快照**包含**该已提交行；主文件字节里不含该字符串（旧 copy 会漏） |
| 保留 `user_version` | 保留（20 → 备份 20） |
| 保留 `sqlite_master` 文本（Schema 指纹） | 与源库逐字一致，`schemaFingerprint` 相等 |
| 其他连接持读事务（`wal_checkpoint(TRUNCATE)` 返回 `busy: 1`） | 快照备份**成功**；旧 checkpoint 会被误阻断 |
| 其他连接持未提交写事务（`BEGIN IMMEDIATE`） | 快照只含已提交状态，不含未提交行 |
| 其他进程在备份窗口持续 `insert` 提交 | 8 次快照全部 `integrity_check=ok`、版本/指纹正确（真实子进程测试） |
| `PRAGMA data_version` | 其他连接提交时变化；本连接自身写入不变 —— 用于检测备份期间并发提交 |
| 目标文件已存在 | `VACUUM INTO` 报错（`output file already exists`）；实现先选不存在的文件名 |

**方案取舍**：

- **方案 A（SQLite Backup API）**：`better-sqlite3@13.0.3` 确实提供 `db.backup(dest, { progress })`（`sqlite3_backup_init/step`），但它是 **Promise + `setImmediate` 分片**的异步接口（`lib/methods/backup.js`）。`openDatabase()`、`runGuardedMigrations()` 及大量调用方/测试都是同步 API，改成 async 会波及全仓（远超 Batch 0 授权范围）；且分片让出事件循环后还需额外阻止同连接写入。**不采用**。
- **方案 B（写入隔离 + checkpoint + copy）**：JS 层「写屏障」拦不住其他进程；若用 SQLite 写锁隔离，又要在持锁状态下截断 WAL/复制文件（checkpoint 在事务内不可用、有读者时 TRUNCATE 失败），脆弱且复杂。**不采用**。
- **选定方案（SQLite 一致性快照 `VACUUM INTO`）**：由 SQLite 自身建立读快照并写出独立一致库，天然包含 WAL 已提交帧、不阻塞/不被普通写入阻塞、不存在 checkpoint→copy 的 TOCTOU；同步单语句契合现有同步启动路径。它不叫 `sqlite3_backup_*`，但同样提供「某一时刻的一致性快照」语义并可直接用只读连接做完整校验。

**失败策略（全部 fail-closed，任一失败都不执行迁移）**：

1. `VACUUM INTO` 抛错（磁盘满、目录不可写、其他连接长时间持锁超过 `busy_timeout` 等）→ 清理目标文件 → 抛 `backup failed: ...` → 迁移不开始。
2. 备份文件 `integrity_check` 失败、`user_version` 不符、Schema 指纹不符 → 删除本次 `.bak`（含 meta 若已写）→ 抛 `backup verification failed: <reason>` → 迁移不开始。
3. 备份后复检：`user_version`/Schema 指纹/分类变化 → `database identity changed during backup` 中止；`PRAGMA data_version` 变化（其他连接提交过数据）→ `database was modified by another connection during backup` 中止。两者均为**零 DDL**。
4. `createBackup` 返回空 → `migration aborted: backup was not created`。
5. 不忽略任何错误继续升级；应用层 `openDatabase()` 捕获后关闭连接并上抛 `MigrationStateError`/Error，应用停在数据库不可用状态。

**写入隔离机制**：不引入任何持久/内存「写入屏障」。同进程同线程同步执行天然无并发；跨进程写者由快照语义保证备份一致性，并由 `data_version` 检测「备份期间已有提交」后拒绝本次升级（宁可拒绝，不在不确定状态下继续）。异常路径不持有事务或锁：测试验证真实备份失败后 `sqlite.inTransaction === false`，另一连接与本连接都立即写入成功，随后正常升级。

**代码位置**（`Desktop/src/main/database/migration-guard.ts`）：
- `verifyBackupFile(filePath, expected?)`（L471）：只读校验完整性/版本/指纹，返回 `reason`
- `readDataVersion(sqlite)`（L519）：`PRAGMA data_version`
- `backupBeforeMigration()`（L540，快照在 L560）：`VACUUM INTO ?` → 校验 → `.meta.json`（`method: "vacuum-into"`）→ 保留最近 2 份
- `runGuardedMigrations()`（L647）：备份前记录 `data_version`，备份后复核 Schema/分类与 `data_version`（L701 起）

---

## 4. C3 人工修复流程验证

**迁移 21–26 实际内容（逐条核对 `migrations.ts`）**：

| 版本 | 内容 | 数据迁移？ |
|---:|---|---|
| 21 | `create table mcp_write_operations`（12 列 + `status` CHECK）+ 2 个索引 | 否（纯 DDL） |
| 22 | `alter table ... add column last_error_code text CHECK(...)` | 否 |
| 23 | `add column invalidation_reason text CHECK(...)` | 否 |
| 24 | `add column result_kind text CHECK(...)` | 否 |
| 25 | `create table mcp_ack_outbox`（14 列 + CHECK）+ `uq_ack_outbox_lease` 唯一索引 + `idx_ack_outbox_due` | 否 |
| 26 | `create table record_relations`（13 列 + 6 CHECK + 2 个 `ON DELETE CASCADE` 外键到 `records`）+ 3 索引 + `record_relations_pair_type_uidx` 唯一索引 | 否 |

- 测试断言：21–26 的每条语句均以 `create`/`alter` 开头，**不存在 `insert/update/delete` 数据迁移**（`迁移 21–26 全部语句均为纯 DDL`）。因此手工修复无「数据转换效果」需要核对，但**必须补齐全部结构**（表、列、CHECK、普通/唯一索引、外键），不能只看几张表存在。
- `verifyPostMigrationSchema()` / `probeMigrationState()` 的验证范围：`user_version`、15 张核心表、18–26 共 9 组 Schema 标记（列名集合、索引名含唯一索引检测、`record_relations` 指向 `records` 的外键数量 ≥ 2）；任一缺失/超前即 C3/C4 拒绝。
- 恢复指南已改为要求：全部操作在**副本**上（`.backup` 或 `VACUUM INTO` 生成副本）；按 21→25 顺序原样执行附录 SQL（与源码常量规范化空白后逐字比对通过、在空库可执行）；结构核对查询（8 个索引名、3 个附加列、外键计数 = 2）；**最终以应用自身只读探测为 C2 为准**，未通过不得替换；无法证明时恢复备份/重建；明确禁止「只凭几张表/索引就把 `user_version=26`」和「在原始库上修复」。
- 测试「分叉库在副本补齐 21–25 DDL 后经探测为 C2 且只执行下一迁移」实跑通过，证明该人工流程可闭环；「缺关键索引/缺列」「`record_relations` 缺外键」均被判定 C3 且零 DDL。
- 未新增任何自动修复逻辑。

---

## 5. 恢复指南修订内容（`Desktop/docs/MIGRATION_RECOVERY.md`）

1. 备份机制改写：`VACUUM INTO` 快照、`.meta.json` 含 `method`、保留 2 份、并发提交会中止下次升级的说明。
2. 恢复前检查：`pgrep -fl BrewPhase` 确认应用完全退出（预期无输出）；备份文件存在且非空；备份自身 `integrity_check`+`user_version` 预检及预期输出。
3. 恢复步骤：先 `mv` 当前 `.db`/`-wal`/`-shm` 到 `recovery-<时间戳>/` 作为证据（不删除、不覆盖原库）；再 `cp` 或 `.restore` 恢复为新文件；`.restore` 语法已在本机 `sqlite3 3.43.2` 实测（`.restore ?DB? FILE`，路径单引号包裹，会替换目标库全部内容——仅可用于已移走原库后的新目标，已实测还原后原表消失、`user_version` 保留）；权限确认。
4. 恢复后校验：`PRAGMA integrity_check`（预期 `ok`）、`PRAGMA foreign_key_check`（预期无输出）、`PRAGMA user_version`（预期等于备份文件名版本），任一不符即停。
5. 版本兼容说明：恢复后首次启动由当前版本自动「探测→备份→迁移」；不得手工改 `user_version`；区分恢复文件与重启自动迁移。
6. 删除旧的「人工补齐 21–25 DDL 并置 26」一句话让位给 §6 完整流程 + §7 附录 SQL；新增 `禁止事项`。

---

## 6. 测试与执行结果

**新增/调整测试（`tests/integration/migration-guard.test.ts`，17 → 27 项，+10）**：

| 类别 | 用例 |
|---|---|
| 备份安全 | WAL 未 checkpoint 数据进入快照（且主文件不含该数据）；读者持事务时旧 checkpoint `busy=1` 但快照成功；未提交写事务不进入快照；**真实子进程并发写入** 8 次快照全部完整；另一连接提交 → `data_version` 变化中止且零 DDL；真实备份失败后无残留事务/锁、双连接可写、随后正常升级；`verifyBackupFile` 正常/版本不符/指纹不符/损坏文件 |
| C3 恢复 | 21–26 纯 DDL 断言；v26 缺关键索引与缺关键列 → C3 零 DDL（`openDatabase` 文件哈希不变）；`record_relations` 缺外键 → C3；分叉库副本按 21–25 修复 → C2 → 仅执行下一迁移 |

说明：旧的「checkpoint + copy」单测被替换为同等覆盖面且更强的快照测试（它断言的机制已被证明不安全）；其余 16 项既有测试原样保留并通过。并发测试边界：同进程同步 API 无法交错写入，故「备份期间并发写」用独立 Node 子进程（`spawn` + `better-sqlite3`）真实写入 2.5 秒并在其 `WROTE n` 断言 `n > 0`；`data_version` 中止用确定性 hook 触发另一连接提交（不依赖时序）。

| 命令 | 退出码 | 结果 |
|---|---|---|
| `cd Desktop && pnpm typecheck` | 0 | PASS |
| `cd cloud && pnpm typecheck` | 0 | PASS |
| `cd Desktop && pnpm vitest run tests/integration/migration-guard.test.ts` | 0 | **27 passed**（含 2.6s 真实并发子进程用例） |
| `cd Desktop && pnpm test` | 0 | **145 files / 2362 tests PASS**（上轮 2352 → +10） |
| `cd Desktop && pnpm build` | 0 | PASS |
| `cd Desktop && pnpm e2e tests/e2e/canvas-activity.e2e.spec.ts` | 0 | 1 passed（应用启动 + 数据库打开正常） |
| `cd cloud && pnpm test` | 1 | **NOT RUN**：本机无测试 PostgreSQL `127.0.0.1:54329`（ECONNREFUSED），与本轮无关 |

额外 CLI 验证：本机 `sqlite3 3.43.2` 的 `.restore`、`.backup`、`VACUUM INTO '...'` 均实测可用；文档附录 SQL 从源码常量规范化比对 5/5 `MATCH` 并在空库执行通过。

---

## 7. 修改文件清单

- `Desktop/src/main/database/migration-guard.ts`：备份改为 `VACUUM INTO` 快照；新增 `verifyBackupFile`、`readDataVersion`；`runGuardedMigrations` 增加并发提交检测
- `Desktop/tests/integration/migration-guard.test.ts`：17 → 27 项
- `Desktop/docs/MIGRATION_RECOVERY.md`：全面修订（备份机制、恢复流程与预期输出、C3 完整流程、附录 SQL）
- `docs/architecture/PHASE_3_BATCH_0_MIGRATION_SAFETY_CLOSEOUT.md`：本报告

未修改 `client.ts`、其他业务代码、Schema、Migration、MCP、iOS/Android、Cloud。

---

## 8. 剩余风险

1. `VACUUM INTO` 需要与数据库大小相当的临时磁盘空间；磁盘满会备份失败并中止迁移（fail-closed，不会污染源库）。
2. 外部进程若在备份与迁移之间持续写入：`data_version` 检测会中止本次升级（应用无法启动），需待另一写者结束后重试；这是有意的保守行为。
3. 备份期间其他连接长时间持有独占写锁：`VACUUM INTO` 会在 `busy_timeout`（5s）后失败并中止升级。
4. 手工修复 C3 仍属专家路径：文档已给出完整 DDL 与验证命令，但用户执行错误（例如漏段 SQL）会被 Guard 判 C3 拒绝（不会误升级），最坏回到恢复备份。
5. Cloud 测试仍因环境缺 PostgreSQL 未执行（与 Batch 0 无关）。
6. 30ms / 55 FPS 等性能目标仍属后续阶段，未在本轮验证。

---

## 9. 最终 Gate

| 项目 | 判定 | 依据 |
|---|---|---|
| SQLite Backup Safety | **PASS** | `VACUUM INTO` 快照 + 只读完整性/版本/指纹校验 + 失败清理/中止；单测含 WAL 内容、损坏/不匹配校验 |
| WAL Concurrency Safety | **PASS** | 读者持事务成功、未提交写者快照隔离、真实子进程并发写 8 次全绿、`data_version` 并发提交中止零 DDL、失败后无残留锁 |
| C3 Recovery Safety | **PASS** | 21–26 纯 DDL 已证；缺索引/列/外键均判 C3 零 DDL；副本修复→C2→仅下一迁移闭环测试；指南禁止只凭部分对象设版本 |
| Recovery Documentation | **PASS** | 恢复前检查/证据保留/双恢复方式（`.restore` 已实测）/三项校验与预期输出/版本兼容/与自动迁移的区分 |
| **Batch 0 Safety Overall** | **PASS** | 上述四项均有实现与实测证据；未越权进入 Batch 1 |

停止点：Batch 0 安全收口完成，未提交、未推送、未进入 Batch 1。
