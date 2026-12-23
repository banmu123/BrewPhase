# Phase 3 Batch 0 — 迁移并发边界最终审计（Final Concurrency Audit）

> 日期：2026-12-23 · 分支：`feat/unified-infinite-canvas` · HEAD：`88e0534eee74cbbf0e0c84d3007bf33cd3aa77a4`
> 性质：针对 Migration Guard 并发写入边界（A–F 窗口）的最终代码级审计；**未提交、未推送、未进入 Batch 1**。
> 说明：上一份 `PHASE_3_BATCH_0_MIGRATION_SAFETY_CLOSEOUT.md` 中 `data_version` 的定位是「备份窗口内的并发提交检测」而非互斥锁。本审计确认原实现存在 D→E 无锁窗口，已做最小修复并复验。

---

## 1. 基线

| 项 | 值 |
|---|---|
| 分支 / HEAD | `feat/unified-infinite-canvas` @ `88e0534e`（未 commit） |
| 工作区 | Batch 0 未提交改动原样保留（含用户原有未跟踪文件），无 reset/clean/stash |
| 本轮修改 | `Desktop/src/main/database/migration-guard.ts`、`Desktop/tests/integration/migration-guard.test.ts`、本报告；未改 `client.ts`、`migrations.ts`、Schema、Migration 27、其他业务代码 |

---

## 2. 实际调用链

```
Electron 主进程模块顶层（index.ts）
  ├─ L206  const gotLock = app.requestSingleInstanceLock()      ← 同步、先于 app ready
  ├─ L207  if (!gotLock) app.quit()
  └─ L209  else app.whenReady().then(bootstrap)

bootstrap()（async，但 openDatabase 之前无 await）
  ├─ L231  db = openDatabase(join(initialDataLocation.dataDir, 'brewphase.db'))   ← 全仓唯一调用点
  └─ 之后才构造各 Service（sync / MCP / remote / records …），全部复用同一个 db 连接

openDatabase(file)（client.ts:57，同步函数）
  ├─ L58   probeExistingFileReadonly(file)   // 只读连接探测；C3/C4 在打开可写连接前抛 MigrationStateError
  ├─ L59   new Database(file)                // 可写连接；设置 WAL / foreign_keys / busy_timeout=5000 …
  ├─ L67   runGuardedMigrations(sqlite, { dbFile: file, expectedProbe })   // 同步、无 await
  └─ 成功后才 drizzle(...) + deviceId 初始化
```

`runGuardedMigrations()`（`migration-guard.ts:679`，全同步）新增后的顺序：

1. `probeMigrationState(sqlite, list)`（只读 SELECT/PRAGMA）；C3/C4 抛 `MigrationStateError`（零 DDL）；与只读探测结果 `expectedProbe` 比较 `userVersion / schemaFingerprint / kind`（`database identity changed before migration`）。
2. `L702 const dataVersionBefore = readDataVersion(sqlite)`（`PRAGMA data_version` 基线）。
3. 非 fresh 且有 `dbFile` 时：`backupBeforeMigration`（`VACUUM INTO ?` → `verifyBackupFile` 只读校验 → `.meta.json` → 保留 2 份）→ `afterBackup = probeMigrationState` 身份复核 → `readDataVersion !== dataVersionBefore` 则抛 `database was modified by another connection during backup`。
4. **`L748 sqlite.exec('BEGIN IMMEDIATE')`**：取得 SQLite 写锁。
5. 锁内复核（`L750-759`）：`lockedProbe = probeMigrationState` 与 `probe` 比对身份，且 `readDataVersion(sqlite) !== dataVersionBefore` → 抛 `database was modified by another connection before migration started`，ROLLBACK、零 DDL。
6. `applyPendingMigrationsInLock(sqlite, pending)`（`L654-677`）：逐版本 `SAVEPOINT migration_<v>` → `exec(migration.sql)` → `PRAGMA user_version = v` → `RELEASE`；单版本失败 `ROLLBACK TO` + 抛出。
7. `verifyPostMigrationSchema(sqlite, maxVersion)`（仍在同一事务内）→ `L766 COMMIT`；任一步失败 `ROLLBACK` 整批。
8. `COMMIT` 后 `probeMigrationState` 生成 `postProbe` 返回。

`migrations.ts` 的 `migrate(sqlite, list)` 保持原实现（逐版本独立事务），仅用于独立调用/旧测试；守卫路径不再调用它。

---

## 3. A–F 六阶段时间线（修复后）

| 阶段 | 执行代码 | 执行方式 | 是否同步 | 其他进程可否提交写入 | 实际保护 / 结论 |
|---|---|---|---|---|---|
| **A 备份前检查** | `probeExistingFileReadonly` + `new Database` + `probeMigrationState` + `expectedProbe` 比对 + `dataVersionBefore` 读取（`client.ts:58-67`、`migration-guard.ts:679-702`） | 只读探测连接（用后即关）→ 可写连接 SELECT/PRAGMA | 是 | **可以**（此时无持有锁） | 只读探测与可写探测之间若被改写由 `expectedProbe` 身份比对拒绝；`dataVersionBefore` 作为后续检测基线 |
| **B 备份快照** | `VACUUM INTO ?`（`backupBeforeMigration`） | 单条同步 SQL，SQLite 读快照 | 是 | **可以**（WAL 快照不阻塞写者） | 快照由 SQLite 保证一致（含未 checkpoint 的 WAL 已提交帧，不含未提交行）；并发写入不破坏快照 |
| **C 备份校验** | `verifyBackupFile` 只读打开备份，校验 `integrity_check`/`user_version`/Schema 指纹；写 meta；保留 2 份 | 同步 | 是 | **可以**（源库未被锁） | 校验对象是已固定的备份文件；源库若有并发提交由下一阶段识别 |
| **D 复核** | `afterBackup = probeMigrationState` 身份比对；`readDataVersion !== dataVersionBefore` 中止（`L726-739`） | 同步 | 是 | **可以**（无锁） | 检出 A→D 之间的任何其他连接提交（数据或 Schema）；一旦发现即中止、零 DDL |
| **D′ 取写锁 + 锁内复核（本轮新增）** | `BEGIN IMMEDIATE`（`L748`）→ `lockedProbe` 身份比对 + `readDataVersion` 比对（`L750-759`） | 同步；`BEGIN IMMEDIATE` 立即申请 SQLite 写锁（冲突时按 `busy_timeout` 等待后失败） | 是 | **不可以**（写锁持有中；其他 SQLite 写者的提交被阻塞/超时失败） | 封住 D→E 窗口：D 之后到取锁前若有其他连接提交，`data_version` 相对 A 基线已变化 → 锁内拒绝并 ROLLBACK（零 DDL）；若一直无提交，取锁后直到 COMMIT 无写者可提交 |
| **E 第一条 Migration SQL** | `applyPendingMigrationsInLock` 首个 `SAVEPOINT migration_21` + `exec(migration.sql)`（`L654-677`，经 `L761` 调用） | 同步，位于已持写锁的事务内 | 是 | **不可以**（同一写事务持续持锁） | 与 D′ 同一事务、无事件循环让出；其他 SQLite 写者无法在 D′→E 之间提交 |
| **F Migration 完成** | 依次 SAVEPOINT 21→26（各设 `user_version`）→ `verifyPostMigrationSchema`（事务内）→ `COMMIT`（`L761-766`）；随后 `postProbe` | 同步 | 是 | **不可以**（直到 COMMIT）；COMMIT 后恢复可写 | 整批待迁移版本原子生效；任一步失败 `ROLLBACK` 到迁移前状态（不再保留部分版本） |

**代码事实**：`openDatabase` → `runGuardedMigrations` → `applyPendingMigrationsInLock` 全链路没有 `await`、回调、`setImmediate` 或 `Promise` 让出；better-sqlite3 为同步驱动。因此在**同一进程内** A–F 是同一段同步 JS 执行，不存在交错。跨进程交错由表中列出的锁与检测机制负责。

---

## 4. 单实例锁实际保护范围

| 检查项 | 代码证据与结论 |
|---|---|
| 生效时机 | `index.ts:206` 在模块顶层调用 `app.requestSingleInstanceLock()`；`bootstrap`（含 `openDatabase`）在 `app.whenReady().then(bootstrap)` 之后，锁先于数据库打开 |
| 锁对象 | Electron 单实例锁的作用域是 `userData` 目录（锁文件位于其中），不是数据库文件本身 |
| userData 解析 | `paths.ts` `resolveUserDataDir`：`BREWPHASE_USER_DATA_DIR` 覆盖 > 打包版 `~/Library/Application Support/BrewPhase` > 开发态默认 `brewphase-desktop`（打包/开发默认隔离，互不共用库） |
| 数据目录可否在 userData 之外 | 可以。`resolveDataLocation(userData)` 读取 `data-location.json`，允许把 `brewphase.db` 指向任意目录 → **该路径不受 userData 单实例锁覆盖** |
| 第二个实例行为 | 拿不到锁 → `app.quit()`，不进入 `bootstrap`，不打开数据库；`second-instance` 事件（`index.ts:864`）只负责恢复/重建窗口，不打开数据库 |
| 是否还有其他 DB 打开入口 | `src/main` 中 `new Database(` 仅 3 处：`client.ts:36`（只读探测）、`client.ts:59`（可写主连接）、`migration-guard.ts:477`（只读校验备份文件）；`openDatabase` 全仓仅 `index.ts:231` 一处调用。子进程仅 `git` / Chrome 安装器（不碰库）；MCP / 同步 / Remote 服务都在主进程复用同一 `db.sqlite` |
| 其他版本/工具 | 外部 `sqlite3` CLI、脚本、手动指向同一 `brewphase.db` 的其他安装/用户配置可以打开同一文件；不同 userData 的两个配置若指向同一自定义数据目录也不会被单实例锁互斥 |

**结论**：单实例锁覆盖「同一 userData 的 Electron 启动入口」，**不覆盖自定义数据目录路径上的数据库文件**，不能证明没有外部写者。迁移安全因此不能只依赖它——本轮修复改为在迁移窗口直接持有 SQLite 写锁（`BEGIN IMMEDIATE`），对外部 SQLite 写者同样生效。

---

## 5. 重点问题结论：第二次 `data_version` 检查之后到第一条 Migration SQL 之前，其他进程是否仍可提交写入？

- **修复前：能。** 原代码在 `readDataVersion` 复核（原 D）之后直接 `migrate(sqlite, list)`，而 `migrate()` 首条是 `BEGIN`（DEFERRED，不取得写锁），直到第一条 DDL 才申请写锁；这期间没有任何 SQLite 锁或应用层锁。同进程因同步执行无法交错，但**其他进程**（外部工具、指向同一文件的其他迁移者）可以在该窗口提交；每条 Migration 提交后到下一版本 `BEGIN` 之间也没有锁。实测（临时探针，用后删除）：① 外部进程持续写入时守卫迁移在备份 `data_version` 复核处中止（版本仍 20、完整性 ok，fail-closed）；② 两个迁移者交错（B 在 A 迁移前读到 `user_version=20`，A 完成 21–26 后 B 执行 21 的 `IF NOT EXISTS` 并把 `user_version` 写回 21，再执行 22 报 `duplicate column name` 回滚）→ 最终 `user_version=21` 但 Schema 为 26 → 探测为 **C3**（需要恢复备份/人工处理）。该情形仅在两个迁移者并发时出现，但单实例锁不覆盖自定义数据目录，确属可利用窗口。
- **修复后：不能（对遵守 SQLite 锁模型的写者）。** D′ 的 `BEGIN IMMEDIATE` 在第一条 Migration SQL 之前取得写锁；锁内再次核对 Schema 身份与 `data_version`（相对 A 基线），D→取锁之间的任何提交都会被拒绝（零 DDL），取锁后直到 `COMMIT` 其他写者无法提交。任何 A→D′ 之间的提交都使 `data_version` 偏离基线 → 被 `L750-759` 的复核拒绝；A 之前已提交的内容同时包含在 probe 与备份快照中。因此 A–F 全程不再存在未保护的 SQLite 写窗口。
- **边界**：与所有 SQLite 应用一致，绕过 SQLite API 直接替换/截断数据库文件的同用户操作不在数据库锁模型可防护范围内（属 OS 文件权限模型）；本审计不宣称覆盖此类操作。

---

## 6. 修改内容、影响与测试证据

### 6.1 修改（仅 `Desktop/src/main/database/migration-guard.ts`）

1. `runGuardedMigrations`：
   - 探测/身份比对后读取 `dataVersionBefore`（L702）；原备份后检查保留；
   - 备份与 `data_version` 复核通过后执行 `BEGIN IMMEDIATE`（L748），锁内复核 `lockedProbe` 与 `readDataVersion`（L750-759），不一致抛 `database was modified by another connection before migration started; migration aborted` 并 ROLLBACK；
   - 待迁移版本改由 `applyPendingMigrationsInLock`（L654-677）在同一写事务内以每版本 `SAVEPOINT` 执行；`verifyPostMigrationSchema` 在 `COMMIT` 前（事务内）执行；任一步失败整批 `ROLLBACK`；
   - 移除对 `migrate()` 的调用（`migrations.ts` 的 `migrate` 实现未改）。
2. 新增可选测试钩子 `afterBackupCheck?: () => void`（`L67`，仅测试注入，生产不传）。

### 6.2 影响评估

| 维度 | 影响 |
|---|---|
| 现有同步迁移 API | `openDatabase`、`runGuardedMigrations` 签名与同步性不变；`migrate(sqlite, list)` 未改（仍逐版本事务，旧单测通过）；无新依赖、无新增 await |
| 每条 Migration 的事务边界 | **守卫路径**：由「每版本各自 `BEGIN/COMMIT`」改为「整批同一外层写事务 + 每版本 `SAVEPOINT`」——成功时等价，失败时整批回滚（不再保留早期已提交版本），原子性更强；独立调用 `migrate()` 仍保持原边界 |
| 数据库启动流程 | 仍为同步：只读探测 → 打开 → 探测 → 备份 → 复核 → 取写锁 → 迁移 → 校验；外部写者占锁时 `BEGIN IMMEDIATE` 等待 `busy_timeout`（openDatabase 设为 5000ms）后抛错，`openDatabase` 关闭连接并上抛，应用不启动（fail-closed、零 DDL） |
| 测试与其他 Repository | Repository 均在 `openDatabase` 返回后构造，共用同一连接，不受影响；守卫相关既有测试全部通过；新增 3 项针对性测试 |

### 6.3 新增测试（`tests/integration/migration-guard.test.ts`，27 → 30）

1. `data_version 复核之后、取得迁移写锁之前另一连接提交 → 锁内复核拒绝，零 DDL`（经 `afterBackupCheck` 在 D→D′ 窗口提交；断言错误文案、版本仍 20、21–26 对象均不存在）。
2. `外部连接持有未提交写事务时：迁移在取写锁处失败（fail-closed、零 DDL），释放后可正常升级`（`blocker` 持 `BEGIN IMMEDIATE`，本连接 `busy_timeout=100`；断言 `database is locked`、`inTransaction=false`、版本/对象未变；释放后完整升到 26）。
3. `多个待迁移版本中途失败：整批原子回滚（不留半迁移版本 21），随后可正常升级`（21 成功、22 失败 → `user_version` 仍 20，`mcp_write_operations` 等均不存在；换正常列表后 21–26 全成功）。

### 6.4 执行结果

| 命令 | 退出码 | 结果 |
|---|---|---|
| `cd Desktop && pnpm typecheck` | 0 | PASS |
| `cd Desktop && pnpm vitest run tests/integration/migration-guard.test.ts` | 0 | **30 passed**（2.6s 并发备份用例 + 3 项新增边界用例） |
| `cd Desktop && pnpm test` | 0 | **145 files / 2365 tests PASS**（上一轮 2362 → +3，见下） |
| `cd Desktop && pnpm build` | 0 | PASS |
| `cd Desktop && pnpm e2e tests/e2e/canvas-activity.e2e.spec.ts` | 0 | 1 passed |
| `cd cloud && pnpm test` | — | NOT RUN（本机无测试 PostgreSQL `127.0.0.1:54329`，与本轮无关；未改动 cloud） |

---

## 7. 最终 Gate

| 项目 | 判定 |
|---|---|
| **并发边界最终 Gate** | **PASS** |

**依据**：A–F 全窗口有代码级保护——A→D′ 之间的任何其他连接提交都会被 `data_version` 相对 A 基线的比对或 Schema 身份比对拒绝（零 DDL，已由测试 1 与既有“备份期间提交中止”用例覆盖）；D′→F 由 `BEGIN IMMEDIATE` 持有的 SQLite 写锁互斥（测试 2 证明取锁失败即 fail-closed 零部分迁移），且整批原子提交（测试 3）。同进程无异步让出（`openDatabase`/`runGuardedMigrations`/`applyPendingMigrationsInLock` 全同步）。单实例锁不覆盖自定义数据目录的约束仍然存在，但迁移安全已不再依赖它（外部 SQLite 写者被库级写锁挡住/检测）。唯一不覆盖项是绕过 SQLite 的直接文件替换（OS 级、超出数据库锁模型），不构成 SQLite 写入窗口。

停止点：审计与最小修复完成，未提交、未推送、未进入 Batch 1。
