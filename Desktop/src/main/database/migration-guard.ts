import { createHash } from 'node:crypto'
import { existsSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import { assertValidMigrationRegistry, migrations, type Migration } from './migrations'

type SqliteDatabase = Database.Database

/**
 * 迁移安全守卫（Phase 3 Batch 0）。
 *
 * `user_version` 只是单个标量，无法证明数据库真实结构：远端历史里出现过
 * 同号不同义的迁移（19：coffee-logs vs canvas-edges；21：record-relations
 * vs mcp-write-operations）。因此升级前必须做只读 Schema 探测，把数据库分为：
 *
 * - C1：未执行冲突迁移，或历史合法前缀（≤ baseline-1）—— 备份后允许升级；
 * - C2：正确的当前基准 Schema（v27）—— 允许执行下一条迁移；
 * - C3：分叉数据库（版本号与结构标记不匹配，例如 v21 有 record_relations
 *   却缺 mcp_write_operations）—— 拒绝自动迁移，零 DDL 零写入；
 * - C4：未知/降级/损坏（版本高于支持上限、核心表缺失、探测失败）—— 拒绝。
 */
export type MigrationDatabaseClass = 'C1' | 'C2' | 'C3' | 'C4'

/** 当前基线 Schema 版本（Migration 27 加两列 is_position_manual）。 */
export const BASELINE_SCHEMA_VERSION = 27

export type MigrationProbe = {
  kind: MigrationDatabaseClass
  userVersion: number
  maxSupportedVersion: number
  isFresh: boolean
  pendingVersions: number[]
  schemaFingerprint: string
  reason: string
  missingCoreTables: string[]
  missingMarkers: string[]
  aheadMarkers: string[]
}

export type BackupRecord = {
  filePath: string
  metaPath: string
  createdAt: number
  sourceVersion: number
  schemaFingerprint: string
  integrity: 'ok'
}

export type GuardedMigrationResult = {
  fromVersion: number
  toVersion: number
  appliedVersions: number[]
  backup: BackupRecord | null
  probe: MigrationProbe
  postProbe: MigrationProbe
}

export type GuardedMigrationOptions = {
  dbFile?: string
  migrations?: readonly Migration[]
  expectedProbe?: MigrationProbe
  createBackup?: (
    sqlite: SqliteDatabase,
    input: { dbFile: string; probe: MigrationProbe }
  ) => BackupRecord | null
  now?: () => number
  /** 仅测试注入：备份与 data_version 复核通过后、获取迁移写锁之前调用。 */
  afterBackupCheck?: () => void
}

export class MigrationStateError extends Error {
  readonly probe: MigrationProbe

  constructor(probe: MigrationProbe) {
    super(formatProbeError(probe))
    this.name = 'MigrationStateError'
    this.probe = probe
  }
}

function formatProbeError(probe: MigrationProbe): string {
  const details: string[] = []
  if (probe.missingCoreTables.length > 0) {
    details.push(`missing core tables: ${probe.missingCoreTables.join(', ')}`)
  }
  if (probe.missingMarkers.length > 0) {
    details.push(`missing schema markers: ${probe.missingMarkers.join(', ')}`)
  }
  if (probe.aheadMarkers.length > 0) {
    details.push(`objects ahead of user_version: ${probe.aheadMarkers.join(', ')}`)
  }
  const detailText = details.length > 0 ? `; ${details.join('; ')}` : ''
  const upgradeHint =
    probe.kind === 'C4' && probe.userVersion > probe.maxSupportedVersion
      ? ' 数据库由较新版本的 BrewPhase 升级，当前版本过旧，不能安全打开该数据目录。' +
        '请升级 BrewPhase，或使用独立数据库副本进行旧版本兼容性测试。'
      : ' 请使用与当前数据库版本匹配的 BrewPhase 打开，或从最新 pre-v*.bak 备份恢复' +
        '（见 Desktop/docs/MIGRATION_RECOVERY.md）。'
  return (
    `database migration refused (${probe.kind}) at user_version=${probe.userVersion} ` +
    `(supported max ${probe.maxSupportedVersion}): ${probe.reason}${detailText}. ` +
    'No schema or data was changed.' + upgradeHint
  )
}

/** 核心表集合：来自 Migration 1（init），任何 v≥1 的真实 BrewPhase 库都必须存在。 */
const CORE_TABLES = [
  'beans',
  'brews',
  'tastings',
  'phase_rules',
  'phase_reminders',
  'records',
  'record_tags',
  'record_tag_links',
  'canvases',
  'canvas_nodes',
  'canvas_strokes',
  'sync_meta',
  'change_log',
  'devices',
  'local_state'
] as const

function tableNames(sqlite: SqliteDatabase): Set<string> {
  const rows = sqlite
    .prepare(
      "select name from sqlite_master where type = 'table' and name not like 'sqlite_%'"
    )
    .all() as Array<{ name: string }>
  return new Set(rows.map((row) => row.name))
}

function indexNames(sqlite: SqliteDatabase): Set<string> {
  const rows = sqlite
    .prepare(
      "select name from sqlite_master where type = 'index' and name not like 'sqlite_%'"
    )
    .all() as Array<{ name: string }>
  return new Set(rows.map((row) => row.name))
}

function indexSql(sqlite: SqliteDatabase, name: string): string {
  const row = sqlite
    .prepare("select sql from sqlite_master where type = 'index' and name = ?")
    .get(name) as { sql: string | null } | undefined
  return row?.sql ?? ''
}

function tableColumns(sqlite: SqliteDatabase, table: string): Set<string> {
  const rows = sqlite.pragma(`table_info(${table})`) as Array<{ name: string }>
  return new Set(rows.map((row) => row.name))
}

function foreignKeyTargets(sqlite: SqliteDatabase, table: string): string[] {
  const rows = sqlite.pragma(`foreign_key_list(${table})`) as Array<{ table: string }>
  return rows.map((row) => row.table)
}

/** 对 sqlite_master 的稳定摘要：只覆盖 Schema，不包含任何行数据。 */
export function schemaFingerprint(sqlite: SqliteDatabase): string {
  const rows = sqlite
    .prepare(
      "select type, name, tbl_name, sql from sqlite_master " +
        "where name not like 'sqlite_%' order by type, name"
    )
    .all()
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex')
}

type SchemaMarker = {
  id: string
  since: number
  isPresent: () => boolean
}

function buildMarkers(sqlite: SqliteDatabase): SchemaMarker[] {
  const tables = tableNames(sqlite)
  const indexes = indexNames(sqlite)
  const columnsCache = new Map<string, Set<string>>()
  const columns = (table: string): Set<string> => {
    let cached = columnsCache.get(table)
    if (!cached) {
      cached = tableColumns(sqlite, table)
      columnsCache.set(table, cached)
    }
    return cached
  }
  const hasTable = (table: string) => tables.has(table)
  const hasColumns = (table: string, expected: readonly string[]) => {
    if (!hasTable(table)) return false
    const cols = columns(table)
    return expected.every((column) => cols.has(column))
  }
  const hasIndexes = (expected: readonly string[]) => expected.every((name) => indexes.has(name))
  const hasUniqueIndex = (name: string) =>
    indexes.has(name) && /unique/i.test(indexSql(sqlite, name))

  return [
    {
      id: 'journey-file-observation.observation_status (18)',
      since: 18,
      isPresent: () => hasColumns('journey_snapshot_files', ['observation_status'])
    },
    {
      id: 'canvas_edges table/indexes (19)',
      since: 19,
      isPresent: () =>
        hasColumns('canvas_edges', [
          'id',
          'canvas_id',
          'from_node_id',
          'to_node_id',
          'relationship_type'
        ]) && hasIndexes(['edges_canvas_idx', 'edges_pair_idx'])
    },
    {
      id: 'coffee_logs table/index (20)',
      since: 20,
      isPresent: () =>
        hasColumns('coffee_logs', ['id', 'name', 'drink_type', 'tasted_at']) &&
        hasIndexes(['coffee_logs_tasted_at_idx'])
    },
    {
      id: 'mcp_write_operations table/indexes (21)',
      since: 21,
      isPresent: () =>
        hasColumns('mcp_write_operations', [
          'proposal_id',
          'grant_id',
          'client_id',
          'tool_name',
          'params_digest',
          'status',
          'entity_type',
          'entity_id',
          'result_digest',
          'created_at',
          'updated_at',
          'expires_at'
        ]) && hasIndexes(['mcp_write_ops_window_idx', 'mcp_write_ops_status_idx'])
    },
    {
      id: 'mcp_write_operations.last_error_code (22)',
      since: 22,
      isPresent: () =>
        hasColumns('mcp_write_operations', ['last_error_code'])
    },
    {
      id: 'mcp_write_operations.invalidation_reason (23)',
      since: 23,
      isPresent: () =>
        hasColumns('mcp_write_operations', ['invalidation_reason'])
    },
    {
      id: 'mcp_write_operations.result_kind (24)',
      since: 24,
      isPresent: () => hasColumns('mcp_write_operations', ['result_kind'])
    },
    {
      id: 'mcp_ack_outbox table/unique index (25)',
      since: 25,
      isPresent: () =>
        hasColumns('mcp_ack_outbox', [
          'outbox_id',
          'lease_id',
          'proposal_id',
          'result',
          'operation_status',
          'created_at',
          'attempts',
          'next_attempt_at'
        ]) &&
        hasUniqueIndex('uq_ack_outbox_lease') &&
        hasIndexes(['idx_ack_outbox_due'])
    },
    {
      id: 'record_relations table/indexes/FKs (26)',
      since: 26,
      isPresent: () =>
        hasColumns('record_relations', [
          'id',
          'source_record_id',
          'target_record_id',
          'relationship_type',
          'status',
          'source',
          'reason',
          'evidence_json'
        ]) &&
        hasIndexes([
          'record_relations_source_idx',
          'record_relations_target_idx',
          'record_relations_status_idx'
        ]) &&
        hasUniqueIndex('record_relations_pair_type_uidx') &&
        foreignKeyTargets(sqlite, 'record_relations').filter((target) => target === 'records')
          .length >= 2
    },
    {
      id: 'canvas_nodes.is_position_manual (27)',
      since: 27,
      isPresent: () => hasColumns('canvas_nodes', ['is_position_manual'])
    },
    {
      id: 'canvas_journey_placements.is_position_manual (27)',
      since: 27,
      isPresent: () => hasColumns('canvas_journey_placements', ['is_position_manual'])
    }
  ]
}

function pendingVersionsFor(list: readonly Migration[], userVersion: number): number[] {
  return list.filter((migration) => migration.version > userVersion).map((migration) => migration.version)
}

function baseProbe(
  kind: MigrationDatabaseClass,
  userVersion: number,
  maxSupportedVersion: number,
  schema: string,
  reason: string
): MigrationProbe {
  return {
    kind,
    userVersion,
    maxSupportedVersion,
    isFresh: false,
    pendingVersions: [],
    schemaFingerprint: schema,
    reason,
    missingCoreTables: [],
    missingMarkers: [],
    aheadMarkers: []
  }
}

export function refusedProbe(reason: string, schema = ''): MigrationProbe {
  return baseProbe('C4', -1, migrations[migrations.length - 1]?.version ?? 0, schema, reason)
}

/**
 * 只读探测：只执行 SELECT / PRAGMA 查询，绝不写入或执行 DDL。
 * `user_version` 必须与本版本应有的表/列/索引/外键标记同时吻合。
 */
export function probeMigrationState(
  sqlite: SqliteDatabase,
  list: readonly Migration[] = migrations
): MigrationProbe {
  assertValidMigrationRegistry(list)
  const maxSupportedVersion = list[list.length - 1].version
  let userVersion = 0
  let schema = ''
  try {
    userVersion = Number(sqlite.pragma('user_version', { simple: true }) ?? 0)
    const tables = tableNames(sqlite)
    schema = schemaFingerprint(sqlite)

    if (userVersion === 0) {
      if (tables.size === 0) {
        return {
          ...baseProbe('C1', 0, maxSupportedVersion, schema, 'fresh database'),
          isFresh: true,
          pendingVersions: pendingVersionsFor(list, 0)
        }
      }
      return {
        ...baseProbe('C4', userVersion, maxSupportedVersion, schema, 'user_version is 0 but tables already exist'),
        pendingVersions: []
      }
    }
    if (userVersion > maxSupportedVersion) {
      return baseProbe(
        'C4',
        userVersion,
        maxSupportedVersion,
        schema,
        `database version ${userVersion} is newer than supported ${maxSupportedVersion}`
      )
    }

    const missingCoreTables = CORE_TABLES.filter((table) => !tables.has(table))
    if (missingCoreTables.length > 0) {
      return {
        ...baseProbe('C4', userVersion, maxSupportedVersion, schema, 'core tables are missing'),
        missingCoreTables: [...missingCoreTables]
      }
    }

    const markers = buildMarkers(sqlite)
    const missingMarkers = markers
      .filter((marker) => marker.since <= userVersion && !marker.isPresent())
      .map((marker) => marker.id)
    const aheadMarkers = markers
      .filter((marker) => marker.since > userVersion && marker.isPresent())
      .map((marker) => marker.id)

    if (missingMarkers.length > 0 || aheadMarkers.length > 0) {
      return {
        ...baseProbe(
          'C3',
          userVersion,
          maxSupportedVersion,
          schema,
          'schema markers do not match user_version (forked or partially migrated database)'
        ),
        missingMarkers,
        aheadMarkers
      }
    }

    const pendingVersions = pendingVersionsFor(list, userVersion)
    const kind: MigrationDatabaseClass = userVersion >= BASELINE_SCHEMA_VERSION ? 'C2' : 'C1'
    return {
      ...baseProbe(
        kind,
        userVersion,
        maxSupportedVersion,
        schema,
        kind === 'C2'
          ? `baseline v${BASELINE_SCHEMA_VERSION} schema verified`
          : `upgradeable prefix v${userVersion} verified`
      ),
      pendingVersions
    }
  } catch (error) {
    return baseProbe(
      'C4',
      -1,
      maxSupportedVersion,
      schema,
      `schema probe failed: ${(error as Error).message}`
    )
  }
}

/** 迁移完成后校验实际 Schema 与目标版本一致（版本号 + 标记 + 核心表）。 */
export function verifyPostMigrationSchema(
  sqlite: SqliteDatabase,
  expectedVersion: number
): void {
  const userVersion = Number(sqlite.pragma('user_version', { simple: true }) ?? 0)
  if (userVersion !== expectedVersion) {
    throw new Error(
      `migration verification failed: user_version ${userVersion} !== expected ${expectedVersion}`
    )
  }
  const tables = tableNames(sqlite)
  const missingCoreTables = CORE_TABLES.filter((table) => !tables.has(table))
  if (missingCoreTables.length > 0) {
    throw new Error(
      `migration verification failed: missing core tables ${missingCoreTables.join(', ')}`
    )
  }
  const markers = buildMarkers(sqlite)
  const missingMarkers = markers
    .filter((marker) => marker.since <= expectedVersion && !marker.isPresent())
    .map((marker) => marker.id)
  const aheadMarkers = markers
    .filter((marker) => marker.since > expectedVersion && marker.isPresent())
    .map((marker) => marker.id)
  if (missingMarkers.length > 0 || aheadMarkers.length > 0) {
    const parts: string[] = []
    if (missingMarkers.length > 0) parts.push(`missing ${missingMarkers.join(', ')}`)
    if (aheadMarkers.length > 0) parts.push(`unexpected ${aheadMarkers.join(', ')}`)
    throw new Error(`migration verification failed: ${parts.join('; ')}`)
  }
}

// ================================================================
// 安全备份（SQLite 一致性快照 VACUUM INTO，带完整性与身份校验）
// ================================================================

function backupMetaPath(backupFile: string): string {
  return backupFile.replace(/\.bak$/, '.meta.json')
}

export type BackupVerification = {
  valid: boolean
  userVersion: number
  schemaFingerprint: string
  reason: string | null
}

/**
 * 以只读连接校验备份文件：`integrity_check`、`user_version`、Schema 指纹。
 * 与 `expected` 任一不匹配都返回 `valid: false` 并给出可诊断原因。
 */
export function verifyBackupFile(
  filePath: string,
  expected?: { userVersion?: number; schemaFingerprint?: string }
): BackupVerification {
  let conn: SqliteDatabase | null = null
  try {
    conn = new Database(filePath, { readonly: true, fileMustExist: true })
    const integrity = conn.pragma('integrity_check', { simple: true })
    if (integrity !== 'ok') {
      return {
        valid: false,
        userVersion: -1,
        schemaFingerprint: '',
        reason: `integrity_check=${String(integrity)}`
      }
    }
    const userVersion = Number(conn.pragma('user_version', { simple: true }) ?? 0)
    const fingerprint = schemaFingerprint(conn)
    if (expected?.userVersion !== undefined && userVersion !== expected.userVersion) {
      return {
        valid: false,
        userVersion,
        schemaFingerprint: fingerprint,
        reason: `user_version ${userVersion} !== expected ${expected.userVersion}`
      }
    }
    if (expected?.schemaFingerprint !== undefined && fingerprint !== expected.schemaFingerprint) {
      return {
        valid: false,
        userVersion,
        schemaFingerprint: fingerprint,
        reason: 'schema fingerprint mismatch'
      }
    }
    return { valid: true, userVersion, schemaFingerprint: fingerprint, reason: null }
  } catch (error) {
    return {
      valid: false,
      userVersion: -1,
      schemaFingerprint: '',
      reason: (error as Error).message
    }
  } finally {
    conn?.close()
  }
}

/** `PRAGMA data_version`：仅在其他连接提交时变化（本连接写入不变），用于检测并发提交。 */
export function readDataVersion(sqlite: SqliteDatabase): number {
  return Number(sqlite.pragma('data_version', { simple: true }) ?? 0)
}

/**
 * 升级前在线备份（Phase 3 Batch 0 Safety）：SQLite 一致性快照 `VACUUM INTO`。
 *
 * 相比旧的 `wal_checkpoint(TRUNCATE) + copyFileSync`：
 * - `VACUUM INTO` 在源库上开启一致性读快照（WAL 模式下包含尚未 checkpoint 的
 *   已提交帧），由 SQLite 自身保证备份文件是某一时刻的完整一致状态；
 * - 不需要截断 WAL（其他连接持读事务时旧方案会 `busy: 1` 误阻断升级），也
 *   不存在「checkpoint 之后到复制之间另一连接又提交 / 触发 checkpoint」而把
 *   主库复制成撕裂状态的 TOCTOU 窗口；
 * - 同步执行，不依赖事件循环/异步 API，适用于同步的 `openDatabase()`；
 * - 其他连接的并发写入不阻塞快照、也不影响快照一致性（备份是开始读事务时
 *   的已提交状态）；若备份期间有并发提交，由 `runGuardedMigrations` 通过
 *   `PRAGMA data_version` 检测并中止迁移（宁可拒绝升级）。
 *
 * 生成后以只读连接校验 `integrity_check` / `user_version` / Schema 指纹，
 * 任一不符立即清理本次备份并抛错——调用方据此中止迁移。
 */
export function backupBeforeMigration(
  sqlite: SqliteDatabase,
  input: { dbFile: string; probe?: MigrationProbe; now?: number; keep?: number }
): BackupRecord | null {
  if (input.dbFile === ':memory:') return null
  const now = input.now ?? Date.now()
  const sourceVersion =
    input.probe?.userVersion ?? Number(sqlite.pragma('user_version', { simple: true }) ?? 0)
  const sourceFingerprint = input.probe?.schemaFingerprint ?? schemaFingerprint(sqlite)

  const dir = dirname(input.dbFile)
  const base = basename(input.dbFile)
  let backupPath = join(dir, `${base}.pre-v${sourceVersion}-${now}.bak`)
  let suffix = 1
  while (existsSync(backupPath)) {
    backupPath = join(dir, `${base}.pre-v${sourceVersion}-${now}-${suffix}.bak`)
    suffix += 1
  }

  try {
    sqlite.prepare('VACUUM INTO ?').run(backupPath)
    const check = verifyBackupFile(backupPath, {
      userVersion: sourceVersion,
      schemaFingerprint: sourceFingerprint
    })
    if (!check.valid) {
      throw new Error(`backup verification failed: ${check.reason ?? 'unknown reason'}`)
    }
    const metaPath = backupMetaPath(backupPath)
    writeFileSync(
      metaPath,
      JSON.stringify(
        {
          format: 1,
          method: 'vacuum-into',
          createdAt: now,
          sourceDbPath: input.dbFile,
          sourceVersion,
          schemaFingerprint: sourceFingerprint,
          integrity: 'ok',
          backupFile: backupPath
        },
        null,
        2
      ),
      'utf8'
    )
    const record: BackupRecord = {
      filePath: backupPath,
      metaPath,
      createdAt: now,
      sourceVersion,
      schemaFingerprint: sourceFingerprint,
      integrity: 'ok'
    }
    try {
      pruneBackups(input.dbFile, input.keep ?? 2)
    } catch {
      // 清理旧备份是尽力而为：不因为旧文件删不掉而否定已成功的新备份。
    }
    return record
  } catch (error) {
    try {
      if (existsSync(backupPath)) unlinkSync(backupPath)
      const metaPath = backupMetaPath(backupPath)
      if (existsSync(metaPath)) unlinkSync(metaPath)
    } catch {
      // 清理失败不覆盖原始备份错误
    }
    throw new Error(`backup failed: ${(error as Error).message}`)
  }
}

/** 只保留最近 `keep` 份有效备份；较旧的有效备份与 sidecar 一并删除。 */
export function pruneBackups(dbFile: string, keep = 2): string[] {
  const dir = dirname(dbFile)
  const base = basename(dbFile)
  const prefix = `${base}.pre-v`
  const candidates = readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.bak'))
    .map((name) => {
      const full = join(dir, name)
      return { full, mtime: statSync(full).mtimeMs }
    })
    .sort((a, b) => b.mtime - a.mtime || b.full.localeCompare(a.full))

  let kept = 0
  const removed: string[] = []
  for (const candidate of candidates) {
    const check = verifyBackupFile(candidate.full)
    if (!check.valid) continue
    if (kept < keep) {
      kept += 1
      continue
    }
    unlinkSync(candidate.full)
    const meta = backupMetaPath(candidate.full)
    if (existsSync(meta)) unlinkSync(meta)
    removed.push(candidate.full)
  }
  return removed
}

// ================================================================
// 守卫执行：探测 → 分类 →（备份 + 身份复检）→ 取写锁 → 迁移 → 事后校验
// ================================================================

/**
 * 在调用方已持有 SQLite 写锁（BEGIN IMMEDIATE）的事务内逐版本应用迁移。
 * 每个迁移用 SAVEPOINT 包裹：单版本失败时回滚到该保存点并抛出，由调用方
 * 回滚整个外层事务（整批待迁移版本要么全部生效，要么全部不生效）。
 */
function applyPendingMigrationsInLock(
  sqlite: SqliteDatabase,
  pending: readonly Migration[]
): void {
  for (const migration of pending) {
    const savepoint = `migration_${migration.version}`
    sqlite.exec(`SAVEPOINT ${savepoint}`)
    try {
      sqlite.exec(migration.sql)
      sqlite.pragma(`user_version = ${migration.version}`)
      sqlite.exec(`RELEASE ${savepoint}`)
    } catch (error) {
      try {
        sqlite.exec(`ROLLBACK TO ${savepoint}`)
        sqlite.exec(`RELEASE ${savepoint}`)
      } catch {
        // 外层事务整体回滚兜底
      }
      throw new Error(
        `migration ${migration.version} (${migration.name}) failed: ${(error as Error).message}`
      )
    }
  }
}

export function runGuardedMigrations(
  sqlite: SqliteDatabase,
  options: GuardedMigrationOptions = {}
): GuardedMigrationResult {
  const list = options.migrations ?? migrations
  assertValidMigrationRegistry(list)
  const maxVersion = list[list.length - 1].version

  const probe = probeMigrationState(sqlite, list)
  if (probe.kind === 'C3' || probe.kind === 'C4') {
    throw new MigrationStateError(probe)
  }
  if (options.expectedProbe) {
    if (
      options.expectedProbe.userVersion !== probe.userVersion ||
      options.expectedProbe.schemaFingerprint !== probe.schemaFingerprint ||
      options.expectedProbe.kind !== probe.kind
    ) {
      throw new Error('database identity changed before migration; aborted')
    }
  }

  // 并发提交检测基线：其他连接一旦提交（含数据写入）本连接的 data_version 就变化。
  const dataVersionBefore = readDataVersion(sqlite)

  const pending = list.filter((migration) => migration.version > probe.userVersion)
  if (pending.length === 0) {
    verifyPostMigrationSchema(sqlite, probe.userVersion)
    return {
      fromVersion: probe.userVersion,
      toVersion: probe.userVersion,
      appliedVersions: [],
      backup: null,
      probe,
      postProbe: probe
    }
  }

  let backup: BackupRecord | null = null
  if (!probe.isFresh && options.dbFile && options.dbFile !== ':memory:') {
    const createBackup =
      options.createBackup ??
      ((conn: SqliteDatabase, input: { dbFile: string; probe: MigrationProbe }) =>
        backupBeforeMigration(conn, { dbFile: input.dbFile, probe: input.probe, now: options.now?.() }))
    backup = createBackup(sqlite, { dbFile: options.dbFile, probe })
    if (!backup) throw new Error('migration aborted: backup was not created')

    // 备份完成后再次核对数据库身份，防止 Schema / 版本在备份期间被改写。
    const afterBackup = probeMigrationState(sqlite, list)
    if (
      afterBackup.userVersion !== probe.userVersion ||
      afterBackup.schemaFingerprint !== probe.schemaFingerprint ||
      afterBackup.kind !== probe.kind
    ) {
      throw new Error('database identity changed during backup; migration aborted')
    }
    // 其他连接在备份期间提交过数据（Schema 指纹不变，data_version 会变化）：
    // 备份只是较早时刻的快照，无法证明覆盖最新状态 → 中止本次迁移。
    if (readDataVersion(sqlite) !== dataVersionBefore) {
      throw new Error('database was modified by another connection during backup; migration aborted')
    }
  }

  options.afterBackupCheck?.()

  // 迁移窗口的并发边界：`BEGIN IMMEDIATE` 立即取得 SQLite 写锁，直到 COMMIT
  // 之前其他连接（含外部进程 / 另一个迁移者）都无法提交写入。拿到锁后先复核
  // Schema 身份与 data_version，封住「复核通过 → 第一条 Migration」之间的窗口；
  // 所有待迁移版本在同一写事务内原子生效（失败整批回滚）。
  sqlite.exec('BEGIN IMMEDIATE')
  try {
    const lockedProbe = probeMigrationState(sqlite, list)
    if (
      lockedProbe.userVersion !== probe.userVersion ||
      lockedProbe.schemaFingerprint !== probe.schemaFingerprint ||
      lockedProbe.kind !== probe.kind ||
      readDataVersion(sqlite) !== dataVersionBefore
    ) {
      throw new Error(
        'database was modified by another connection before migration started; migration aborted'
      )
    }
    applyPendingMigrationsInLock(sqlite, pending)
    verifyPostMigrationSchema(sqlite, maxVersion)
    sqlite.exec('COMMIT')
  } catch (error) {
    if (sqlite.inTransaction) {
      try {
        sqlite.exec('ROLLBACK')
      } catch {
        // 回滚失败时保留原始错误
      }
    }
    throw error
  }
  const postProbe = probeMigrationState(sqlite, list)
  return {
    fromVersion: probe.userVersion,
    toVersion: maxVersion,
    appliedVersions: pending.map((migration) => migration.version),
    backup,
    probe,
    postProbe
  }
}
