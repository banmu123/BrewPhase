# 数据库迁移恢复指南（Migration Guard）

适用范围：Desktop 端 `openDatabase()` → `runGuardedMigrations()`（`Desktop/src/main/database/migration-guard.ts`）。

升级前会做只读 Schema 探测，把现有数据库分为四类：

| 类别 | 含义 | 行为 |
|---|---|---|
| C1 | 未执行冲突迁移（v ≤ 26，或 test 线 21–26 合法前缀且 Schema 标记一致） | 通过只读探测后，备份成功才自动升级 |
| C2 | 正确的 v27 基准 Schema（18–27 表/列/索引/唯一索引/外键标记齐全） | 只执行后续迁移（当前无待执行版本；将来为 v28） |
| C3 | 分叉库（版本号与结构标记不匹配，例如 v21 但含 `record_relations` 且缺 `mcp_write_operations`） | 拒绝启动，零 DDL / 零写入 |
| C4 | 未知 / 降级 / 损坏（版本高于支持上限、核心表缺失、`user_version=0` 但有表、探测失败） | 拒绝启动，零 DDL / 零写入 |

拒绝时应用会停在数据库不可用状态并抛出 `MigrationStateError`，错误文本包含类别、`user_version`、缺失/超前的 Schema 标记。**探测阶段只读，拒绝时不会改库。**

## 1. 备份机制与文件

每次真正升级前（非全新库）自动生成一份**一致性快照**：

- `<dir>/brewphase.db.pre-v<旧版本>-<毫秒时间戳>.bak`
- `<dir>/brewphase.db.pre-v<旧版本>-<毫秒时间戳>.meta.json`（`format`、`method: "vacuum-into"`、`createdAt`、`sourceDbPath`、`sourceVersion`、`schemaFingerprint`、`integrity: "ok"`、`backupFile`）

备份由 SQLite 自身完成：`VACUUM INTO`（一致性读快照，包含尚未 checkpoint 的 WAL 已提交数据），再以只读连接重开校验 `integrity_check`、`user_version` 与 Schema 指纹。它不使用「截断 WAL 后复制主文件」，因此：

- 其他连接持有读事务时不会因 `checkpoint busy` 误阻断升级；
- 备份期间其他进程的写入不会破坏快照一致性（快照是开始读事务那一刻的已提交状态）；
- 若其他连接在备份期间提交过数据（`PRAGMA data_version` 变化），本次升级会**中止**（迁移不执行），下次启动重新探测/备份。

迁移阶段在取得 SQLite 写锁（`BEGIN IMMEDIATE`）后进行，并在锁内再次复核 Schema 与 `data_version`；若外部连接在备份/复核期间提交、或在取锁时等待 `busy_timeout` 超时，本次升级同样中止（零 DDL）。

只保留最近 **2 份有效备份**（较旧的有效备份连同 meta 一起清理）。备份失败（含磁盘满、目标不可写、校验不通过）会直接中止迁移，不执行任何 DDL。

默认数据目录（macOS）：`~/Library/Application Support/brewphase-desktop/`（可用 `BREWPHASE_USER_DATA_DIR` 覆盖；开发/E2E 以实际传入路径为准）。

## 2. 恢复前检查（必须逐项确认）

以下命令可直接复制执行；先设数据目录变量：

```bash
DATA_DIR="$HOME/Library/Application Support/brewphase-desktop"
ls -l "$DATA_DIR"/brewphase.db*
```

1. **应用已完全退出**（不能有进程占用数据库，否则恢复后旧连接仍可能写入或覆盖）：
   ```bash
   pgrep -fl BrewPhase
   ```
   预期：无输出。若有输出，先正常退出应用（Cmd+Q），再确认一次。
2. **确认备份存在且大小合理**（应非空，且与正常库同一量级）：
   ```bash
   ls -l "$DATA_DIR"/brewphase.db.pre-v*.bak
   test -s "$DATA_DIR"/brewphase.db.pre-v20-<时间戳>.bak && echo "backup exists"
   ```
   把 `<时间戳>` 换成上一步实际列出的文件名。
3. **确认备份本身可打开且完整**：
   ```bash
   sqlite3 "$DATA_DIR"/brewphase.db.pre-v20-<时间戳>.bak "PRAGMA integrity_check; PRAGMA user_version;"
   ```
   预期输出两行：`ok` 与备份文件名中的旧版本号（如 `20`）。任何其他输出都停止，不要用这份备份恢复。

## 3. 恢复步骤（不直接覆盖原始数据库）

1. **保留当前库作为证据**（移动而不是删除；连同 WAL/SHM 一起移走，防止旧 WAL 被套到恢复后的库上）：
   ```bash
   STAMP=$(date +%s)
   mkdir -p "$DATA_DIR/recovery-$STAMP"
   mv "$DATA_DIR/brewphase.db" "$DATA_DIR/recovery-$STAMP/brewphase.db.broken"
   [ -f "$DATA_DIR/brewphase.db-wal" ] && mv "$DATA_DIR/brewphase.db-wal" "$DATA_DIR/recovery-$STAMP/"
   [ -f "$DATA_DIR/brewphase.db-shm" ] && mv "$DATA_DIR/brewphase.db-shm" "$DATA_DIR/recovery-$STAMP/"
   ```
2. **从备份恢复为新文件**（二选一，都不会触碰原始库）：
   - 方式一：直接复制备份文件（备份是完整的独立数据库文件）：
     ```bash
     cp "$DATA_DIR"/brewphase.db.pre-v20-<时间戳>.bak "$DATA_DIR/brewphase.db"
     ```
   - 方式二：用 SQLite CLI `.restore`（本机 `sqlite3 3.43.2` 已实测：`sqlite3 <目标库> ".restore '<备份路径>'"` 会用备份内容替换目标库全部内容；路径用单引号包裹）：
     ```bash
     sqlite3 "$DATA_DIR/brewphase.db" ".restore '$DATA_DIR/brewphase.db.pre-v20-<时间戳>.bak'"
     ```
     注意 `.restore` 会**覆盖目标库现有内容**——只能对第 1 步移动后重新创建的目标路径执行，绝不能对未移走的原库执行。
3. **所有者与权限**：恢复出的文件必须与目录同属当前用户（`ls -l` 确认，必要时 `chmod 600`）。

## 4. 恢复后校验（必须全部符合预期）

```bash
sqlite3 "$DATA_DIR/brewphase.db" "PRAGMA integrity_check;"
sqlite3 "$DATA_DIR/brewphase.db" "PRAGMA foreign_key_check;"
sqlite3 "$DATA_DIR/brewphase.db" "PRAGMA user_version;"
```

预期输出：

| 命令 | 预期 |
|---|---|
| `PRAGMA integrity_check;` | 单行 `ok` |
| `PRAGMA foreign_key_check;` | **无任何输出**（空结果表示无外键违规） |
| `PRAGMA user_version;` | 等于备份文件名里的旧版本号（如 `20`） |

任一项不符：不要启动应用，恢复到更早一份备份，或从第 1 步重来。

## 5. 版本兼容与「恢复后首次启动」会做什么

- 恢复的是**旧版本数据库结构**（例如 `pre-v20` → `user_version=20`）。必须用**支持该版本升级路径**的当前 BrewPhase Desktop 启动：新版启动时会自动执行「只读探测 → 备份 → 迁移 → 校验」，把 v20 升到 v27（或仅执行后续缺失迁移）。
- **不要手工改 `user_version` 来跳过迁移**：错误版本号会把库变成 C3（拒绝）或 C4（拒绝）。
- 若恢复出的 `user_version` 高于当前应用支持上限（C4），改用匹配的新版本应用，或改恢复更旧的备份。
- 恢复数据库文件与「重启应用后自动迁移」是两件事：恢复只是把旧状态放回原位；下一次应用启动才会重新探测、自动备份并迁移。
- 第 1 步移走的 `recovery-<时间戳>/` 证据目录确认数据无误后可自行删除。

## 6. C3 分叉库的人工修复（专家路径，默认不要做）

Migration Guard **不会自动修复**分叉库。典型场景：数据库由携带旧 `feature/knowledge-network` 迁移线的构建创建——把 `record_relations` 放在 version 21，与 test 线的 `mcp_write_operations` 同号。

**优先选择**：恢复升级前备份（第 3 节），再用当前版本重新升级。只有在该备份不存在且业务数据必须保留时，才考虑下面的手工修复。

### 6.1 迁移 21–26 实际包含什么（已核对源码与测试）

- 21 `mcp-write-operations`：`create table mcp_write_operations`（12 列 + `status` CHECK）+ 索引 `mcp_write_ops_window_idx`、`mcp_write_ops_status_idx`；
- 22 `mcp-write-operations-error-code`：`alter table ... add column last_error_code`（带 CHECK）；
- 23 `mcp-write-operations-invalidation`：`add column invalidation_reason`（带 CHECK）；
- 24 `mcp-write-operations-result-kind`：`add column result_kind`（带 CHECK）；
- 25 `mcp-ack-outbox`：`create table mcp_ack_outbox`（14 列 + `result` CHECK）+ 唯一索引 `uq_ack_outbox_lease` + 索引 `idx_ack_outbox_due`；
- 26 `record-relations`：`create table record_relations`（13 列 + 6 个 CHECK 约束 + 2 个指向 `records(id)` 的 `ON DELETE CASCADE` 外键）+ 3 个普通索引 + 唯一索引 `record_relations_pair_type_uidx`。
- 27 `canvas-manual-pins`：`alter table canvas_nodes add column is_position_manual integer not null default 0`；`alter table canvas_journey_placements add column is_position_manual integer not null default 0`。

**21–27 全部是纯 DDL（只有 `create`/`alter` 语句），没有 `insert/update/delete` 数据迁移或数据转换。** 这由测试断言保证（`tests/integration/migration-guard.test.ts` → 「迁移 21–26 全部语句均为纯 DDL」循环现覆盖至 27），因此手工修复只需要补齐结构，不需要、也不存在需要核对的既有数据转换效果；但**必须补齐全部结构（表、列、CHECK、普通/唯一索引、外键）**，不能只看「表在不在」。

### 6.2 修复步骤（全部在副本上进行）

1. 退出应用（第 2 节第 1 步）。在副本上操作，原库保持不动：
   ```bash
   DATA_DIR="$HOME/Library/Application Support/brewphase-desktop"
   sqlite3 "$DATA_DIR/brewphase.db" ".backup '$DATA_DIR/repair-copy.db'"
   ```
   （`.backup` 为 SQLite Online Backup API；本机 `sqlite3 3.43.2` 已实测可用。也可用 `VACUUM INTO '$DATA_DIR/repair-copy.db'`。）
2. 确认副本的现状（应显示分叉：`user_version` 21 但 `record_relations` 已存在）：
   ```bash
   sqlite3 "$DATA_DIR/repair-copy.db" "PRAGMA user_version; SELECT name FROM sqlite_master WHERE type='table' AND name IN ('record_relations','mcp_write_operations','mcp_ack_outbox') ORDER BY name;"
   ```
3. 在**副本**上按 21 → 25 的顺序原样执行 DDL（SQL 见 §7 附录，与 `migrations.ts` 逐字一致；`record_relations` 已由分叉库的 v21 以同样的 SQL 建好，不需重建）：
   ```bash
   sqlite3 "$DATA_DIR/repair-copy.db" <<'SQL'
   -- 把 §7 附录中的 21、22、23、24、25 五段 SQL 原样粘贴在这里
   SQL
   ```
4. 只有在 21–25 全部执行成功后才设置基线版本（放在同一批 SQL 末尾即可）：
   ```bash
   sqlite3 "$DATA_DIR/repair-copy.db" "PRAGMA user_version = 26;"
   ```
5. **验证（不能省略）**：
   - 结构核对（以下每条查询都必须符合预期）：
     ```bash
     sqlite3 "$DATA_DIR/repair-copy.db" "PRAGMA integrity_check; PRAGMA foreign_key_check;"
     sqlite3 "$DATA_DIR/repair-copy.db" "
       SELECT group_concat(name, ',') FROM sqlite_master WHERE type='index' AND name IN
         ('mcp_write_ops_window_idx','mcp_write_ops_status_idx','uq_ack_outbox_lease','idx_ack_outbox_due',
          'record_relations_source_idx','record_relations_target_idx','record_relations_status_idx',
          'record_relations_pair_type_uidx');
       SELECT group_concat(name, ',') FROM pragma_table_info('mcp_write_operations')
         WHERE name IN ('last_error_code','invalidation_reason','result_kind');
       SELECT count(*) FROM pragma_foreign_key_list('record_relations') WHERE \"table\"='records';
     "
     ```
     预期：`ok`；外键检查无输出；索引列表含全部 8 个名字；3 个附加列都在；外键指向 `records` 的计数为 `2`。
   - **最终判定以应用自己的只读探测为准**：用当前 BrewPhase Desktop 指向修复后的副本启动（把副本放回数据目录前，先按第 3 节把原库移为证据、并保留 6.2 第 1 步的副本做为再一份证据）。Guard 探测为 **C1**（v26 前缀、后续待执行 27）或补齐 27 后的 **C2** 才会正常启动并执行后续迁移（未补 27 时应用启动会自动加列升到 v27）；若仍为 C3，错误文本会列出缺失/超前的 Schema 标记——**不要强行改版本号绕过**，回到恢复备份或重建。
6. 只有上述验证全部通过，才允许用修复后的副本替换正式库（原库仍保留在 `recovery-*` 证据目录）。

### 6.3 禁止事项

- 不能只确认「几张表/几个索引存在」就设置 `user_version = 26`——`verifyPostMigrationSchema` / `probeMigrationState` 会核对对应版本及以下全部标记（18–27 的列、普通索引、唯一索引、外键数量），任何一项缺失都会判 C3 并拒绝启动；
- 不要在原始库上直接执行修复 SQL；
- 不要为分叉库手工把 `user_version` 改成其它值来「试」；
- 无法证明修复完整（例如不确定该分叉库由哪条迁移线创建、或 `record_relations` 的定义与 §7 不一致）时，恢复备份或重建数据库，不强行修改版本号。

## 7. 附录：迁移 21–25 DDL（与 `Desktop/src/main/database/migrations.ts` 逐字一致）

```sql
-- Migration 21: mcp-write-operations
create table if not exists mcp_write_operations (
  proposal_id text primary key not null,
  grant_id text not null,
  client_id text not null,
  tool_name text not null,
  params_digest text not null,
  status text not null,
  entity_type text,
  entity_id text,
  result_digest text,
  created_at integer not null,
  updated_at integer not null,
  expires_at integer,
  check (status in (
    'pending_approval',
    'approved',
    'executing',
    'succeeded',
    'failed',
    'rejected',
    'expired',
    'outcome_unknown'
  ))
);
create index if not exists mcp_write_ops_window_idx
  on mcp_write_operations (grant_id, tool_name, params_digest, created_at);
create index if not exists mcp_write_ops_status_idx
  on mcp_write_operations (status, updated_at);

-- Migration 22: mcp-write-operations-error-code
alter table mcp_write_operations add column last_error_code text
  check (last_error_code is null or last_error_code in (
    'NOT_FOUND',
    'NOT_PENDING',
    'EXPIRED',
    'REJECTED',
    'GRANT_REVOKED',
    'PAYLOAD_UNAVAILABLE',
    'ALREADY_EXECUTING',
    'OUTCOME_UNKNOWN',
    'PROPOSAL_CONFLICT',
    'VALIDATION_ERROR',
    'STALE_RECORD',
    'MISSING_REFERENCE',
    'EXECUTION_FAILED'
  ));

-- Migration 23: mcp-write-operations-invalidation
alter table mcp_write_operations add column invalidation_reason text
  check (invalidation_reason is null or invalidation_reason in (
    'remote_write_disabled',
    'grant_revoked',
    'device_revoked',
    'account_changed',
    'expired'
  ));

-- Migration 24: mcp-write-operations-result-kind
alter table mcp_write_operations add column result_kind text
  check (result_kind is null or result_kind in (
    'created',
    'existing_reused'
  ));

-- Migration 25: mcp-ack-outbox
create table if not exists mcp_ack_outbox (
  outbox_id text primary key not null,
  lease_id text not null,
  proposal_id text not null,
  result text not null,
  operation_status text not null,
  created_at integer not null,
  attempts integer not null default 0,
  next_attempt_at integer not null,
  last_attempt_at integer,
  last_error text,
  last_http_status integer,
  permanent_error text,
  check (result in ('completed', 'aborted'))
);
create unique index if not exists uq_ack_outbox_lease
  on mcp_ack_outbox (lease_id);
create index if not exists idx_ack_outbox_due
  on mcp_ack_outbox (next_attempt_at);
```

> 迁移 26（`record_relations`）在分叉库中已由 knowledge-network 线以**逐字相同**的 SQL 创建；无需重跑（若缺失，需按 `migrations.ts` 的 `RECORD_RELATIONS_SQL` 原样补齐，否则探测会列为缺失标记）。完整 SQL 以仓库当前 `migrations.ts` 为准。

## 8. 迁移失败后的状态

- 应用启动的升级流程在**单个外层写事务**（`BEGIN IMMEDIATE`）中执行全部待迁移版本，每个版本以独立 `SAVEPOINT` 包裹：任一版本失败即回滚到该保存点并回滚整个外层事务，**整批待迁移版本全部不生效**（`user_version` 与数据保持升级前状态），错误文本为 `migration <version> (<name>) failed: ...`。不会再出现「前几个版本已提交、后面失败」的半迁移状态。
- 提交前会执行 `verifyPostMigrationSchema()`：版本号、核心表、18–27 全部 Schema 标记任一不符都会报错并回滚整批事务，不会把半迁移库当作成功。
- 升级前生成的备份仍保留，可按第 3 节恢复。
- （`migrations.ts` 中独立导出的 `migrate()` 仍为逐版本事务，仅用于旧接口/测试，不用于应用启动路径。）

## 9. 只读自检（不改库）

```bash
sqlite3 -readonly "$HOME/Library/Application Support/brewphase-desktop/brewphase.db" "PRAGMA user_version; SELECT name FROM sqlite_master WHERE type='table' AND name IN ('mcp_write_operations','mcp_ack_outbox','record_relations') ORDER BY name;"
```

预期：当前版本号（27），三张表都存在，且 `canvas_nodes` / `canvas_journey_placements` 均有 `is_position_manual` 列（v27 新增）。缺项说明是分叉/降级库（C3/C4），不要直接启动新版本升级。
