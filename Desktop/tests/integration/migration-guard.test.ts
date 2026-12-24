import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../../src/main/database/client'
import {
  BASELINE_SCHEMA_VERSION,
  MigrationStateError,
  backupBeforeMigration,
  probeMigrationState,
  readDataVersion,
  runGuardedMigrations,
  schemaFingerprint,
  verifyBackupFile,
  verifyPostMigrationSchema
} from '../../src/main/database/migration-guard'
import {
  LATEST_MIGRATION_VERSION,
  assertValidMigrationRegistry,
  migrate,
  migrations,
  type Migration
} from '../../src/main/database/migrations'

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bp-migration-guard-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tableNames(sqlite: Database.Database): string[] {
  return (
    sqlite
      .prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name")
      .all() as Array<{ name: string }>
  ).map((row) => row.name)
}

function tableExists(sqlite: Database.Database, name: string): boolean {
  return Boolean(
    sqlite.prepare("select name from sqlite_master where type = 'table' and name = ?").get(name)
  )
}

function tableHasColumn(sqlite: Database.Database, table: string, column: string): boolean {
  return (
    sqlite.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>
  ).some((item) => item.name === column)
}

function applyToVersion(
  sqlite: Database.Database,
  version: number,
  list: readonly Migration[] = migrations
): void {
  for (const migration of list) {
    if (migration.version > version) break
    sqlite.exec('BEGIN')
    sqlite.exec(migration.sql)
    sqlite.pragma(`user_version = ${migration.version}`)
    sqlite.exec('COMMIT')
  }
}

function createDbAtVersion(file: string, version: number): Database.Database {
  const sqlite = new Database(file)
  sqlite.pragma('foreign_keys = ON')
  applyToVersion(sqlite, version)
  return sqlite
}

function fileHash(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

const NEXT_VERSION = LATEST_MIGRATION_VERSION + 1
const NEXT_MIGRATION: Migration = {
  version: NEXT_VERSION,
  name: 'guard-test-next',
  sql: 'create table if not exists migration_guard_next_marker (id text primary key not null);'
}
const NEXT_LIST: Migration[] = [...migrations, NEXT_MIGRATION]

describe('迁移注册表不变量', () => {
  it('1–27 连续、唯一、count === lastVersion，21–27 名称与内容一致', () => {
    assertValidMigrationRegistry(migrations)
    expect(migrations).toHaveLength(27)
    expect(LATEST_MIGRATION_VERSION).toBe(27)
    expect(migrations.length).toBe(LATEST_MIGRATION_VERSION)
    expect(BASELINE_SCHEMA_VERSION).toBe(27)
    expect(migrations.map((m) => m.version)).toEqual(
      Array.from({ length: 27 }, (_, index) => index + 1)
    )
    expect(migrations[0]).toMatchObject({ version: 1, name: 'init' })
    expect(migrations[18]).toMatchObject({ version: 19, name: 'canvas-edges' })
    expect(migrations[19]).toMatchObject({ version: 20, name: 'coffee-logs' })
    expect(migrations[20]).toMatchObject({ version: 21, name: 'mcp-write-operations' })
    expect(migrations[21]).toMatchObject({ version: 22, name: 'mcp-write-operations-error-code' })
    expect(migrations[22]).toMatchObject({ version: 23, name: 'mcp-write-operations-invalidation' })
    expect(migrations[23]).toMatchObject({ version: 24, name: 'mcp-write-operations-result-kind' })
    expect(migrations[24]).toMatchObject({ version: 25, name: 'mcp-ack-outbox' })
    expect(migrations[25]).toMatchObject({ version: 26, name: 'record-relations' })
    expect(migrations[26]).toMatchObject({ version: 27, name: 'canvas-manual-pins' })
    expect(migrations[20].sql).toContain('mcp_write_operations')
    expect(migrations[21].sql).toContain('last_error_code')
    expect(migrations[22].sql).toContain('invalidation_reason')
    expect(migrations[23].sql).toContain('result_kind')
    expect(migrations[24].sql).toContain('mcp_ack_outbox')
    expect(migrations[25].sql).toContain('record_relations')
    expect(migrations[26].sql).toContain('canvas_nodes add column is_position_manual')
    expect(migrations[26].sql).toContain('canvas_journey_placements add column is_position_manual')
  })

  it('跳号/重复/不从 1 开始的注册表被拒绝', () => {
    expect(() => assertValidMigrationRegistry([])).toThrow('migration registry is empty')
    expect(() =>
      assertValidMigrationRegistry([{ version: 1, name: 'a', sql: '' }, { version: 3, name: 'c', sql: '' }])
    ).toThrow('expected version 2')
    expect(() =>
      assertValidMigrationRegistry([{ version: 1, name: 'a', sql: '' }, { version: 1, name: 'b', sql: '' }])
    ).toThrow('expected version 2')
  })
})

describe('只读 Schema 探测与四类数据库分类', () => {
  it('全新空库 → C1 fresh，可升级到最终版本', () => {
    const sqlite = new Database(':memory:')
    try {
      const probe = probeMigrationState(sqlite)
      expect(probe.kind).toBe('C1')
      expect(probe.isFresh).toBe(true)
      expect(probe.userVersion).toBe(0)
      expect(probe.pendingVersions).toEqual(migrations.map((m) => m.version))
    } finally {
      sqlite.close()
    }
  })

  it('C1：v20 与 v21–25 合法前缀均通过，pending 指向后续版本', () => {
    const dir = tempDir()
    const file = join(dir, 'v20.db')
    const v20 = createDbAtVersion(file, 20)
    const probe20 = probeMigrationState(v20)
    v20.close()
    expect(probe20.kind).toBe('C1')
    expect(probe20.isFresh).toBe(false)
    expect(probe20.pendingVersions).toEqual([21, 22, 23, 24, 25, 26, 27])
    expect(probe20.missingMarkers).toEqual([])
    expect(probe20.aheadMarkers).toEqual([])

    for (let version = 21; version <= 25; version += 1) {
      const sqlite = new Database(':memory:')
      try {
        applyToVersion(sqlite, version)
        const probe = probeMigrationState(sqlite)
        expect(probe.kind, `v${version}`).toBe('C1')
        expect(probe.pendingVersions).toEqual(
          Array.from({ length: LATEST_MIGRATION_VERSION - version }, (_, index) => version + 1 + index)
        )
        expect(probe.missingMarkers, `v${version}`).toEqual([])
        expect(probe.aheadMarkers, `v${version}`).toEqual([])
      } finally {
        sqlite.close()
      }
    }
  })

  it('C1：v20 与 v21–25 前缀可实际迁移到最新基线 v27', () => {
    for (const start of [20, 21, 22, 23, 24, 25]) {
      const sqlite = new Database(':memory:')
      try {
        applyToVersion(sqlite, start)
        const result = runGuardedMigrations(sqlite)
        expect(result.fromVersion, `v${start}`).toBe(start)
        expect(result.toVersion).toBe(LATEST_MIGRATION_VERSION)
        expect(result.appliedVersions).toEqual(
          Array.from({ length: LATEST_MIGRATION_VERSION - start }, (_, index) => start + 1 + index)
        )
        expect(result.postProbe.kind).toBe('C2')
        expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(LATEST_MIGRATION_VERSION)
        expect(tableExists(sqlite, 'mcp_write_operations')).toBe(true)
        expect(tableExists(sqlite, 'mcp_ack_outbox')).toBe(true)
        expect(tableExists(sqlite, 'record_relations')).toBe(true)
        expect(tableHasColumn(sqlite, 'canvas_nodes', 'is_position_manual')).toBe(true)
        expect(tableHasColumn(sqlite, 'canvas_journey_placements', 'is_position_manual')).toBe(true)
      } finally {
        sqlite.close()
      }
    }
  })

  it('C2：正确 v27 → 只执行下一条迁移（不重跑 1–27）', () => {
    const dir = tempDir()
    const file = join(dir, 'v27.db')
    const sqlite = createDbAtVersion(file, LATEST_MIGRATION_VERSION)
    try {
      sqlite
        .prepare(
          `insert into records (id, carrier, title, note, url_string, provider, source_name, author_name, summary, is_sample, created_at, updated_at)
           values ('r1', 'text', '保留的数据', '', '', 'generic', '', '', '', 0, 1, 1)`
        )
        .run()
      const probe = probeMigrationState(sqlite, NEXT_LIST)
      expect(probe.kind).toBe('C2')
      expect(probe.pendingVersions).toEqual([NEXT_VERSION])

      const result = runGuardedMigrations(sqlite, {
        dbFile: file,
        migrations: NEXT_LIST,
        now: () => 1_800_000_000_000
      })
      expect(result.fromVersion).toBe(LATEST_MIGRATION_VERSION)
      expect(result.toVersion).toBe(NEXT_VERSION)
      expect(result.appliedVersions).toEqual([NEXT_VERSION])
      expect(result.backup?.sourceVersion).toBe(LATEST_MIGRATION_VERSION)
      expect(tableExists(sqlite, 'migration_guard_next_marker')).toBe(true)
      expect(
        (sqlite.prepare('select title from records where id = ?').get('r1') as { title: string }).title
      ).toBe('保留的数据')
      expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(NEXT_VERSION)
      expect(result.postProbe.kind).toBe('C2')
      expect(result.postProbe.pendingVersions).toEqual([])
    } finally {
      sqlite.close()
    }
  })

  it('C3：knowledge-network 分叉库（v21 + record_relations，缺 mcp 对象）拒绝且零写入', () => {
    const dir = tempDir()
    const file = join(dir, 'fork.db')
    const sqlite = createDbAtVersion(file, 20)
    sqlite.exec(migrations[25].sql) // test 26 的 record_relations，被 knowledge-network 放在 21
    sqlite.pragma('user_version = 21')
    const beforeTables = tableNames(sqlite)
    sqlite.pragma('wal_checkpoint(TRUNCATE)')
    sqlite.close()
    const beforeHash = fileHash(file)

    const ro = new Database(file, { readonly: true })
    try {
      const probe = probeMigrationState(ro)
      expect(probe.kind).toBe('C3')
      expect(probe.userVersion).toBe(21)
      expect(probe.missingMarkers.some((item) => item.includes('mcp_write_operations'))).toBe(true)
      expect(probe.aheadMarkers.some((item) => item.includes('record_relations'))).toBe(true)
    } finally {
      ro.close()
    }

    let thrown: unknown
    try {
      openDatabase(file)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(MigrationStateError)
    expect((thrown as MigrationStateError).probe.kind).toBe('C3')
    expect(fileHash(file)).toBe(beforeHash)

    const after = new Database(file, { readonly: true })
    try {
      expect(Number(after.pragma('user_version', { simple: true }))).toBe(21)
      expect(tableNames(after)).toEqual(beforeTables)
      expect(tableExists(after, 'mcp_write_operations')).toBe(false)
      expect(tableExists(after, 'record_relations')).toBe(true)
    } finally {
      after.close()
    }
  })

  it('C3：标称 v26 但缺少 mcp_ack_outbox → 拒绝且零 DDL', () => {
    const sqlite = createDbAtVersion(':memory:', 26)
    try {
      sqlite.exec('drop table mcp_ack_outbox')
      const probe = probeMigrationState(sqlite)
      expect(probe.kind).toBe('C3')
      expect(probe.missingMarkers.some((item) => item.includes('mcp_ack_outbox'))).toBe(true)
      const before = sqlite.pragma('user_version', { simple: true })
      expect(() => runGuardedMigrations(sqlite)).toThrow(MigrationStateError)
      expect(sqlite.pragma('user_version', { simple: true })).toBe(before)
    } finally {
      sqlite.close()
    }
  })

  it('C4：版本高于支持上限 / 缺核心表 / v0 但有表 / 探测失败均拒绝', () => {
    const newer = new Database(':memory:')
    try {
      applyToVersion(newer, LATEST_MIGRATION_VERSION)
      newer.pragma(`user_version = ${LATEST_MIGRATION_VERSION + 1}`)
      const probe = probeMigrationState(newer)
      expect(probe.kind).toBe('C4')
      expect(probe.reason).toContain('newer than supported')
      expect(() => runGuardedMigrations(newer)).toThrow(MigrationStateError)
    } finally {
      newer.close()
    }

    const missingCore = new Database(':memory:')
    try {
      missingCore.exec('create table beans (id text primary key)')
      missingCore.pragma('user_version = 1')
      const probe = probeMigrationState(missingCore)
      expect(probe.kind).toBe('C4')
      expect(probe.missingCoreTables).toContain('records')
    } finally {
      missingCore.close()
    }

    const zeroWithTables = new Database(':memory:')
    try {
      zeroWithTables.exec('create table unexpected (id text)')
      expect(probeMigrationState(zeroWithTables).kind).toBe('C4')
    } finally {
      zeroWithTables.close()
    }

    const dir = tempDir()
    const corrupt = join(dir, 'corrupt.db')
    writeFileSync(corrupt, Buffer.from('not a sqlite database'))
    const before = fileHash(corrupt)
    expect(() => openDatabase(corrupt)).toThrow(MigrationStateError)
    expect(fileHash(corrupt)).toBe(before)
  })

  it('verifyPostMigrationSchema 检查版本、核心表与 Schema 标记', () => {
    const sqlite = createDbAtVersion(':memory:', LATEST_MIGRATION_VERSION)
    try {
      expect(() => verifyPostMigrationSchema(sqlite, LATEST_MIGRATION_VERSION)).not.toThrow()
      expect(() => verifyPostMigrationSchema(sqlite, LATEST_MIGRATION_VERSION - 1)).toThrow('user_version')
      sqlite.exec('drop table mcp_ack_outbox')
      expect(() => verifyPostMigrationSchema(sqlite, LATEST_MIGRATION_VERSION)).toThrow('missing')
    } finally {
      sqlite.close()
    }
  })
})

describe('备份与升级流程', () => {
  it('backupBeforeMigration：VACUUM INTO 快照包含未 checkpoint 的 WAL 数据；版本/指纹/完整性/meta 正确', () => {
    const dir = tempDir()
    const file = join(dir, 'brewphase.db')
    const sqlite = createDbAtVersion(file, 20)
    sqlite.pragma('journal_mode = WAL')
    sqlite.pragma('wal_autocheckpoint = 0')
    const writer = new Database(file)
    writer.pragma('wal_autocheckpoint = 0')
    try {
      // 由第二个连接写入并提交，但不 checkpoint：数据只在 WAL 中，主 .db 文件里还没有。
      writer
        .prepare(
          `insert into canvases (id, name, note, is_sample, created_at, updated_at)
           values ('wal-only', '尚未 checkpoint', '', 0, 1, 1)`
        )
        .run()
      const walPath = `${file}-wal`
      expect(existsSync(walPath)).toBe(true)
      expect(statSync(walPath).size).toBeGreaterThan(0)
      expect(readFileSync(file).includes(Buffer.from('尚未 checkpoint'))).toBe(false)

      const probe = probeMigrationState(sqlite)
      const backup = backupBeforeMigration(sqlite, { dbFile: file, probe, now: 1_800_000_000_123 })
      expect(backup).not.toBeNull()
      expect(existsSync(backup!.filePath)).toBe(true)
      expect(backup!.filePath).toMatch(/brewphase\.db\.pre-v20-1800000000123\.bak$/)
      expect(backup!.sourceVersion).toBe(20)
      expect(backup!.schemaFingerprint).toBe(probe.schemaFingerprint)
      expect(backup!.integrity).toBe('ok')

      const meta = JSON.parse(readFileSync(backup!.metaPath, 'utf8')) as Record<string, unknown>
      expect(meta).toMatchObject({
        format: 1,
        method: 'vacuum-into',
        createdAt: 1_800_000_000_123,
        sourceVersion: 20,
        schemaFingerprint: probe.schemaFingerprint,
        integrity: 'ok'
      })
      expect(typeof meta.sourceDbPath).toBe('string')

      const copy = new Database(backup!.filePath, { readonly: true, fileMustExist: true })
      try {
        expect(copy.pragma('integrity_check', { simple: true })).toBe('ok')
        expect(Number(copy.pragma('user_version', { simple: true }))).toBe(20)
        expect(schemaFingerprint(copy)).toBe(probe.schemaFingerprint)
        expect(tableExists(copy, 'mcp_write_operations')).toBe(false)
        expect(tableExists(copy, 'coffee_logs')).toBe(true)
        // 关键：WAL 中尚未落主库的已提交行进入了快照（旧 copyFileSync 会漏掉它）
        const row = copy.prepare("select name from canvases where id = 'wal-only'").get() as
          | { name: string }
          | undefined
        expect(row?.name).toBe('尚未 checkpoint')
      } finally {
        copy.close()
      }
    } finally {
      writer.close()
      sqlite.close()
    }
  })

  it('其他连接持有读事务（旧 checkpoint(TRUNCATE) 会 busy）时快照备份仍成功', () => {
    const dir = tempDir()
    const file = join(dir, 'brewphase.db')
    const sqlite = createDbAtVersion(file, 20)
    sqlite.pragma('journal_mode = WAL')
    sqlite
      .prepare(
        `insert into canvases (id, name, note, is_sample, created_at, updated_at)
         values ('wal-frame', '占位', '', 0, 1, 1)`
      )
      .run()
    const reader = new Database(file)
    try {
      reader.exec('BEGIN')
      reader.prepare('select count(*) as c from canvases').get()
      // 旧实现会在这里 busy: 1 中止升级（误阻断）；用短超时避免测试等满 5s
      sqlite.pragma('busy_timeout = 50')
      const checkpoint = sqlite.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>
      expect(checkpoint[0]?.busy).toBe(1)
      sqlite.pragma('busy_timeout = 5000')

      const probe = probeMigrationState(sqlite)
      const backup = backupBeforeMigration(sqlite, { dbFile: file, probe, now: 1_800_000_000_130 })
      expect(backup).not.toBeNull()
      const check = verifyBackupFile(backup!.filePath, {
        userVersion: 20,
        schemaFingerprint: probe.schemaFingerprint
      })
      expect(check.valid, check.reason ?? '').toBe(true)
    } finally {
      reader.exec('ROLLBACK')
      reader.close()
      sqlite.close()
    }
  })

  it('其他连接存在未提交写事务：快照只含已提交状态，不含未提交行', () => {
    const dir = tempDir()
    const file = join(dir, 'brewphase.db')
    const sqlite = createDbAtVersion(file, 20)
    sqlite.pragma('journal_mode = WAL')
    sqlite
      .prepare(
        `insert into canvases (id, name, note, is_sample, created_at, updated_at)
         values ('committed', '已提交', '', 0, 1, 1)`
      )
      .run()
    const writer = new Database(file)
    try {
      writer.exec('BEGIN IMMEDIATE')
      writer
        .prepare(
          `insert into canvases (id, name, note, is_sample, created_at, updated_at)
           values ('uncommitted', '未提交', '', 0, 1, 1)`
        )
        .run()
      const probe = probeMigrationState(sqlite)
      const backup = backupBeforeMigration(sqlite, { dbFile: file, probe, now: 1_800_000_000_140 })
      const copy = new Database(backup!.filePath, { readonly: true, fileMustExist: true })
      try {
        expect((copy.prepare("select count(*) as c from canvases where id = 'committed'").get() as { c: number }).c).toBe(1)
        expect((copy.prepare("select count(*) as c from canvases where id = 'uncommitted'").get() as { c: number }).c).toBe(0)
      } finally {
        copy.close()
      }
    } finally {
      writer.exec('ROLLBACK')
      writer.close()
      sqlite.close()
    }
  })

  it('备份期间另一进程持续写入：所有快照仍完整一致，备份不失败', async () => {
    const dir = tempDir()
    const file = join(dir, 'brewphase.db')
    const sqlite = createDbAtVersion(file, 20)
    sqlite.pragma('journal_mode = WAL')
    sqlite.pragma('busy_timeout = 5000')
    sqlite.exec(
      'create table if not exists safety_stress (id integer primary key autoincrement, payload text)'
    )
    const insert = sqlite.prepare('insert into safety_stress (payload) values (?)')
    const fill = sqlite.transaction((rows: number) => {
      for (let i = 0; i < rows; i += 1) insert.run('x'.repeat(180))
    })
    fill(4000)
    const probe = probeMigrationState(sqlite)

    const betterSqlitePath = createRequire(import.meta.url).resolve('better-sqlite3')
    const writerScript = `
const Database = require(${JSON.stringify(betterSqlitePath)})
const db = new Database(process.argv[1])
db.pragma('busy_timeout = 5000')
const insert = db.prepare('insert into safety_stress (payload) values (?)')
let written = 0
process.on('SIGTERM', () => {
  process.stdout.write('WROTE ' + written + '\\n')
  process.exit(0)
})
process.stdout.write('READY\\n')
const until = Date.now() + Number(process.argv[2] || 2000)
while (Date.now() < until) {
  try {
    insert.run('w'.repeat(180))
    written += 1
  } catch (error) {
    if (!String(error && error.message).includes('locked')) throw error
  }
}
process.stdout.write('WROTE ' + written + '\\n')
db.close()
`
    const child = spawn(process.execPath, ['-e', writerScript, file, '2500'], {
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    const waitReadyUntil = Date.now() + 8000
    while (!stdout.includes('READY') && Date.now() < waitReadyUntil) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(stdout).toContain('READY')

    const backups: string[] = []
    try {
      for (let i = 0; i < 8; i += 1) {
        const backup = backupBeforeMigration(sqlite, {
          dbFile: file,
          probe,
          now: 1_800_000_000_200 + i,
          keep: 50
        })
        expect(backup, `backup #${i}`).not.toBeNull()
        backups.push(backup!.filePath)
      }
    } finally {
      child.kill('SIGTERM')
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL')
          resolve()
        }, 3000)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    // 子进程确实在备份窗口内写入成功过
    const wrote = Number(/WROTE (\d+)/.exec(stdout)?.[1] ?? 0)
    expect(wrote).toBeGreaterThan(0)
    expect(backups).toHaveLength(8)
    for (const backupPath of backups) {
      const check = verifyBackupFile(backupPath, {
        userVersion: 20,
        schemaFingerprint: probe.schemaFingerprint
      })
      expect(check.valid, `${backupPath}: ${check.reason ?? ''}`).toBe(true)
      const copy = new Database(backupPath, { readonly: true })
      try {
        const count = (copy.prepare('select count(*) as c from safety_stress').get() as { c: number }).c
        expect(count).toBeGreaterThanOrEqual(4000)
      } finally {
        copy.close()
      }
    }
    sqlite.close()
  }, 60_000)

  it('备份期间另一连接提交 → data_version 变化，迁移中止且零 DDL', () => {
    const dir = tempDir()
    const file = join(dir, 'brewphase.db')
    const sqlite = createDbAtVersion(file, 20)
    sqlite.pragma('journal_mode = WAL')
    const other = new Database(file)
    try {
      const beforeVersion = readDataVersion(sqlite)
      expect(() =>
        runGuardedMigrations(sqlite, {
          dbFile: file,
          createBackup: (conn, input) => {
            const backup = backupBeforeMigration(conn, {
              dbFile: input.dbFile,
              probe: input.probe
            })
            // 备份完成后、身份复检前：另一连接提交了一行数据（Schema 指纹不变）
            other
              .prepare(
                `insert into canvases (id, name, note, is_sample, created_at, updated_at)
                 values ('concurrent', '并发提交', '', 0, 1, 1)`
              )
              .run()
            return backup
          }
        })
      ).toThrow('database was modified by another connection during backup')
      expect(readDataVersion(sqlite)).not.toBe(beforeVersion)
      expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(20)
      expect(tableExists(sqlite, 'mcp_write_operations')).toBe(false)
    } finally {
      other.close()
      sqlite.close()
    }
  })

  it('真实备份失败（目标目录不存在）→ 无残留事务/锁，库仍可立即写入，随后可正常升级', () => {
    const dir = tempDir()
    const file = join(dir, 'brewphase.db')
    const sqlite = createDbAtVersion(file, 20)
    sqlite.pragma('journal_mode = WAL')
    try {
      expect(() =>
        backupBeforeMigration(sqlite, {
          dbFile: join(dir, 'missing-dir', 'brewphase.db'),
          probe: probeMigrationState(sqlite)
        })
      ).toThrow(/backup failed/)
      expect(sqlite.inTransaction).toBe(false)
      // 备份失败后任何连接都能立即写：没有写入屏障残留，也没有悬空锁
      const other = new Database(file)
      try {
        other
          .prepare(
            `insert into canvases (id, name, note, is_sample, created_at, updated_at)
             values ('after-fail', '失败后仍可写', '', 0, 1, 1)`
          )
          .run()
      } finally {
        other.close()
      }
      sqlite
        .prepare(
          `insert into canvases (id, name, note, is_sample, created_at, updated_at)
           values ('own-after-fail', '本连接仍可写', '', 0, 1, 1)`
        )
        .run()

      const result = runGuardedMigrations(sqlite, { dbFile: file, now: () => 1_800_000_000_700 })
      expect(result.appliedVersions).toEqual(migrations.filter((m) => m.version >= 21).map((m) => m.version))
      expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(LATEST_MIGRATION_VERSION)
    } finally {
      sqlite.close()
    }
  })
})

describe('备份校验 verifyBackupFile', () => {
  it('正常备份通过；user_version 不匹配、Schema 指纹不匹配、文件损坏均拒绝并给出原因', () => {
    const dir = tempDir()
    const file = join(dir, 'brewphase.db')
    const sqlite = createDbAtVersion(file, 20)
    try {
      const probe = probeMigrationState(sqlite)
      const backup = backupBeforeMigration(sqlite, { dbFile: file, probe, now: 1_800_000_000_500 })!
      expect(
        verifyBackupFile(backup.filePath, {
          userVersion: 20,
          schemaFingerprint: probe.schemaFingerprint
        })
      ).toMatchObject({ valid: true, reason: null })

      const versionMismatch = verifyBackupFile(backup.filePath, { userVersion: 21 })
      expect(versionMismatch.valid).toBe(false)
      expect(versionMismatch.reason).toContain('user_version')

      const fingerprintMismatch = verifyBackupFile(backup.filePath, { schemaFingerprint: 'deadbeef' })
      expect(fingerprintMismatch.valid).toBe(false)
      expect(fingerprintMismatch.reason).toContain('fingerprint')

      const corrupt = join(dir, 'corrupt.bak')
      writeFileSync(corrupt, Buffer.from('definitely not a sqlite database'))
      const corrupted = verifyBackupFile(corrupt)
      expect(corrupted.valid).toBe(false)
      expect(corrupted.reason).toBeTruthy()
    } finally {
      sqlite.close()
    }
  })
})

describe('备份与升级流程（保留/失败/幂等/兼容）', () => {
  it('只保留最近两份有效备份（含 meta 清理）', () => {
    const dir = tempDir()
    const file = join(dir, 'brewphase.db')
    const sqlite = createDbAtVersion(file, 20)
    try {
      const base = 1_800_000_000_000
      for (let i = 0; i < 3; i += 1) {
        backupBeforeMigration(sqlite, {
          dbFile: file,
          probe: probeMigrationState(sqlite),
          now: base + i
        })
      }
      const files = readdirSync(dir).filter((name) => name.endsWith('.bak')).sort()
      expect(files).toHaveLength(2)
      expect(files).toContain(`brewphase.db.pre-v20-${base + 1}.bak`)
      expect(files).toContain(`brewphase.db.pre-v20-${base + 2}.bak`)
      expect(files).not.toContain(`brewphase.db.pre-v20-${base}.bak`)
      const metas = readdirSync(dir).filter((name) => name.endsWith('.meta.json'))
      expect(metas).toHaveLength(2)
      expect(metas.some((name) => name.includes(`${base}.bak`))).toBe(false)
    } finally {
      sqlite.close()
    }
  })

  it('备份失败时迁移不会开始', () => {
    const dir = tempDir()
    const file = join(dir, 'brewphase.db')
    const sqlite = createDbAtVersion(file, 20)
    try {
      expect(() =>
        runGuardedMigrations(sqlite, {
          dbFile: file,
          createBackup: () => {
            throw new Error('backup disk full')
          }
        })
      ).toThrow('backup disk full')
      expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(20)
      expect(tableExists(sqlite, 'mcp_write_operations')).toBe(false)
      expect(readdirSync(dir).filter((name) => name.endsWith('.bak'))).toHaveLength(0)
    } finally {
      sqlite.close()
    }
  })

  it('备份后数据库身份变化时中止迁移（不执行任何 DDL）', () => {
    const dir = tempDir()
    const file = join(dir, 'brewphase.db')
    const sqlite = createDbAtVersion(file, 20)
    try {
      expect(() =>
        runGuardedMigrations(sqlite, {
          dbFile: file,
          createBackup: (conn, input) => {
            const backup = backupBeforeMigration(conn, {
              dbFile: input.dbFile,
              probe: input.probe
            })
            conn.pragma('user_version = 21')
            return backup
          }
        })
      ).toThrow('database identity changed')
      expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(21)
      expect(tableExists(sqlite, 'mcp_write_operations')).toBe(false)
    } finally {
      sqlite.close()
    }
  })

  it('迁移失败时不报告成功：失败迁移整体回滚，版本与数据不变，并可随后正常升级', () => {
    const dir = tempDir()
    const file = join(dir, 'brewphase.db')
    const sqlite = createDbAtVersion(file, 26)
    try {
      const broken: Migration[] = [
        ...migrations,
        {
          version: NEXT_VERSION,
          name: 'guard-test-broken',
          sql: 'create table migration_guard_partial_marker (id text); alter table missing_table add column x text;'
        }
      ]
      expect(() =>
        runGuardedMigrations(sqlite, { dbFile: file, migrations: broken, now: () => 1_800_000_000_100 })
      ).toThrow(new RegExp(`migration ${NEXT_VERSION} .*failed`))
      expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(26)
      expect(tableExists(sqlite, 'migration_guard_partial_marker')).toBe(false)

      const ok = runGuardedMigrations(sqlite, {
        dbFile: file,
        migrations: NEXT_LIST,
        now: () => 1_800_000_000_200
      })
      expect(ok.appliedVersions).toEqual([27, NEXT_VERSION])
      expect(tableExists(sqlite, 'migration_guard_next_marker')).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  it('重复 migrate 幂等：v26 升级到最新后再次 migrate 不报错、不重复写版本', () => {
    const sqlite = createDbAtVersion(':memory:', 26)
    try {
      expect(() => migrate(sqlite)).not.toThrow()
      expect(() => migrate(sqlite)).not.toThrow()
      expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(LATEST_MIGRATION_VERSION)
    } finally {
      sqlite.close()
    }
  })

  it('openDatabase：v20 文件升级到最新基线 v27，自动备份、数据保留；再次打开不重复备份', () => {
    const dir = tempDir()
    const file = join(dir, 'brewphase.db')
    const fixture = createDbAtVersion(file, 20)
    fixture
      .prepare(
        `insert into canvases (id, name, note, is_sample, created_at, updated_at)
         values ('c1', '旧画布', '', 0, 1, 1)`
      )
      .run()
    fixture.close()

    const handle = openDatabase(file)
    try {
      expect(Number(handle.sqlite.pragma('user_version', { simple: true }))).toBe(LATEST_MIGRATION_VERSION)
      expect(tableExists(handle.sqlite, 'mcp_write_operations')).toBe(true)
      expect(tableExists(handle.sqlite, 'record_relations')).toBe(true)
      expect(tableHasColumn(handle.sqlite, 'canvas_nodes', 'is_position_manual')).toBe(true)
      expect(tableHasColumn(handle.sqlite, 'canvas_journey_placements', 'is_position_manual')).toBe(true)
      expect(
        (handle.sqlite.prepare('select name from canvases where id = ?').get('c1') as { name: string }).name
      ).toBe('旧画布')
    } finally {
      handle.close()
    }

    const backupsAfterUpgrade = readdirSync(dir).filter((name) => name.endsWith('.bak'))
    expect(backupsAfterUpgrade).toHaveLength(1)
    expect(backupsAfterUpgrade[0]).toMatch(/brewphase\.db\.pre-v20-/)

    const reopened = openDatabase(file)
    try {
      expect(Number(reopened.sqlite.pragma('user_version', { simple: true }))).toBe(LATEST_MIGRATION_VERSION)
    } finally {
      reopened.close()
    }
    expect(readdirSync(dir).filter((name) => name.endsWith('.bak'))).toHaveLength(1)
  })
})

describe('C3 人工修复与 v26 完整性判定', () => {
  it('迁移 21–26 全部语句均为纯 DDL（无 INSERT/UPDATE/DELETE 数据迁移逻辑）', () => {
    for (const migration of migrations.slice(20)) {
      const statements = migration.sql
        .split(';')
        .map((statement) => statement.trim())
        .filter(Boolean)
      expect(statements.length, `migration ${migration.version} statements`).toBeGreaterThan(0)
      for (const statement of statements) {
        expect(
          statement,
          `migration ${migration.version}: ${statement.slice(0, 60)}`
        ).toMatch(/^(create|alter)\s/i)
      }
    }
  })

  it('v26 缺关键索引 / 缺关键列 → C3，拒绝且零 DDL', () => {
    const dir = tempDir()
    const indexFile = join(dir, 'no-index.db')
    const withIndex = createDbAtVersion(indexFile, 26)
    withIndex.exec('drop index mcp_write_ops_status_idx')
    withIndex.pragma('wal_checkpoint(TRUNCATE)')
    withIndex.close()
    const beforeHash = fileHash(indexFile)
    expect(() => openDatabase(indexFile)).toThrow(MigrationStateError)
    expect(fileHash(indexFile)).toBe(beforeHash)
    const ro = new Database(indexFile, { readonly: true })
    try {
      const probe = probeMigrationState(ro)
      expect(probe.kind).toBe('C3')
      expect(probe.missingMarkers.some((item) => item.includes('mcp_write_operations'))).toBe(true)
    } finally {
      ro.close()
    }

    const columnFile = join(dir, 'no-column.db')
    const withColumn = createDbAtVersion(columnFile, 20)
    withColumn.exec(migrations[20].sql) // 21 mcp_write_operations（缺 22–24 的列）
    withColumn.exec(migrations[24].sql) // 25 mcp_ack_outbox
    withColumn.exec(migrations[25].sql) // 26 record_relations
    withColumn.pragma('user_version = 26')
    try {
      const probe = probeMigrationState(withColumn)
      expect(probe.kind).toBe('C3')
      expect(probe.missingMarkers.some((item) => item.includes('last_error_code'))).toBe(true)
      expect(probe.missingMarkers.some((item) => item.includes('invalidation_reason'))).toBe(true)
      expect(probe.missingMarkers.some((item) => item.includes('result_kind'))).toBe(true)
      expect(() => runGuardedMigrations(withColumn)).toThrow(MigrationStateError)
    } finally {
      withColumn.close()
    }
  })

  it('v26 record_relations 缺少外键结构 → C3（仅建表+索引不足以成为 C2）', () => {
    const sqlite = createDbAtVersion(':memory:', 26)
    try {
      sqlite.pragma('foreign_keys = OFF')
      sqlite.exec(`
        alter table record_relations rename to record_relations_old;
        create table record_relations (
          id text primary key not null,
          source_record_id text not null,
          target_record_id text not null,
          relationship_type text not null,
          status text not null default 'proposed',
          source text not null,
          reason text not null,
          evidence_json text,
          created_by_client_id text,
          created_at integer not null,
          updated_at integer not null,
          reviewed_at integer
        );
        drop table record_relations_old;
        create index record_relations_source_idx on record_relations (source_record_id);
        create index record_relations_target_idx on record_relations (target_record_id);
        create index record_relations_status_idx on record_relations (status);
        create unique index record_relations_pair_type_uidx
          on record_relations (source_record_id, target_record_id, relationship_type);
      `)
      const probe = probeMigrationState(sqlite)
      expect(probe.kind).toBe('C3')
      expect(probe.missingMarkers.some((item) => item.includes('record_relations'))).toBe(true)
      expect(() => runGuardedMigrations(sqlite)).toThrow(MigrationStateError)
      expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(26)
      expect(tableExists(sqlite, 'mcp_write_operations')).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  it('分叉库在副本补齐 21–25 与 27 后经探测为 C2，且只执行下一迁移（人工修复闭环）', () => {
    const dir = tempDir()
    const file = join(dir, 'fork.db')
    const fork = createDbAtVersion(file, 20)
    fork.exec(migrations[25].sql) // knowledge-network 把 record_relations 放在 21
    fork.pragma('user_version = 21')
    fork.close()

    const ro = new Database(file, { readonly: true })
    try {
      expect(probeMigrationState(ro).kind).toBe('C3')
    } finally {
      ro.close()
    }

    const repaired = new Database(file)
    try {
      // 人工修复：按 21→25 顺序原样执行对应迁移 SQL（含所有 CHECK/索引）
      for (const migration of migrations.slice(20, 25)) {
        repaired.exec('BEGIN')
        repaired.exec(migration.sql)
        repaired.pragma(`user_version = ${migration.version}`)
        repaired.exec('COMMIT')
      }
      // record_relations 已由分叉迁移创建，补齐 21–25 后再补 27（加 manual 列）并置为基线版本 27
      repaired.exec(migrations[26].sql)
      repaired.pragma('user_version = 27')

      const probe = probeMigrationState(repaired, NEXT_LIST)
      expect(probe.kind).toBe('C2')
      expect(probe.missingMarkers).toEqual([])
      expect(probe.aheadMarkers).toEqual([])
      expect(probe.pendingVersions).toEqual([NEXT_VERSION])
      expect(() => verifyPostMigrationSchema(repaired, 27)).not.toThrow()

      const result = runGuardedMigrations(repaired, {
        dbFile: file,
        migrations: NEXT_LIST,
        now: () => 1_800_000_000_900
      })
      expect(result.fromVersion).toBe(27)
      expect(result.appliedVersions).toEqual([NEXT_VERSION])
      expect(tableExists(repaired, 'migration_guard_next_marker')).toBe(true)
    } finally {
      repaired.close()
    }
  })
})

describe('迁移窗口并发边界（BEGIN IMMEDIATE + 锁内复核 + 整批原子）', () => {
  it('data_version 复核之后、取得迁移写锁之前另一连接提交 → 锁内复核拒绝，零 DDL', () => {
    const dir = tempDir()
    const file = join(dir, 'brewphase.db')
    const sqlite = createDbAtVersion(file, 20)
    sqlite.pragma('journal_mode = WAL')
    const other = new Database(file)
    try {
      expect(() =>
        runGuardedMigrations(sqlite, {
          dbFile: file,
          afterBackupCheck: () => {
            other
              .prepare(
                `insert into canvases (id, name, note, is_sample, created_at, updated_at)
                 values ('window', '窗口期提交', '', 0, 1, 1)`
              )
              .run()
          }
        })
      ).toThrow('database was modified by another connection before migration started')
      expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(20)
      expect(tableExists(sqlite, 'mcp_write_operations')).toBe(false)
      expect(tableExists(sqlite, 'record_relations')).toBe(false)
    } finally {
      other.close()
      sqlite.close()
    }
  })

  it('外部连接持有未提交写事务时：迁移在取写锁处失败（fail-closed、零 DDL），释放后可正常升级', () => {
    const dir = tempDir()
    const file = join(dir, 'brewphase.db')
    const sqlite = createDbAtVersion(file, 20)
    sqlite.pragma('journal_mode = WAL')
    sqlite.pragma('busy_timeout = 100')
    const blocker = new Database(file)
    blocker.exec('BEGIN IMMEDIATE')
    blocker
      .prepare(
        `insert into canvases (id, name, note, is_sample, created_at, updated_at)
         values ('blocker', '占位', '', 0, 1, 1)`
      )
      .run()
    try {
      expect(() =>
        runGuardedMigrations(sqlite, { dbFile: file, now: () => 1_800_000_000_400 })
      ).toThrow(/database is locked/i)
      expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(20)
      expect(tableExists(sqlite, 'mcp_write_operations')).toBe(false)
      expect(tableExists(sqlite, 'record_relations')).toBe(false)
      expect(sqlite.inTransaction).toBe(false)
    } finally {
      blocker.exec('ROLLBACK')
    }
    const ok = runGuardedMigrations(sqlite, { dbFile: file, now: () => 1_800_000_000_401 })
    expect(ok.appliedVersions).toEqual(migrations.filter((m) => m.version >= 21).map((m) => m.version))
    expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(LATEST_MIGRATION_VERSION)
    blocker.close()
    sqlite.close()
  })

  it('多个待迁移版本中途失败：整批原子回滚（不留半迁移版本 21），随后可正常升级', () => {
    const dir = tempDir()
    const file = join(dir, 'brewphase.db')
    const sqlite = createDbAtVersion(file, 20)
    try {
      const broken: Migration[] = [
        ...migrations.slice(0, 21),
        { version: 22, name: 'broken-22', sql: 'alter table no_such_table add column x text;' },
        ...migrations.slice(22)
      ]
      assertValidMigrationRegistry(broken)
      expect(() =>
        runGuardedMigrations(sqlite, {
          dbFile: file,
          migrations: broken,
          now: () => 1_800_000_000_300
        })
      ).toThrow(/migration 22 \(broken-22\) failed/)
      expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(20)
      expect(tableExists(sqlite, 'mcp_write_operations')).toBe(false)
      expect(tableExists(sqlite, 'mcp_ack_outbox')).toBe(false)
      expect(tableExists(sqlite, 'record_relations')).toBe(false)

      const ok = runGuardedMigrations(sqlite, { dbFile: file, now: () => 1_800_000_000_301 })
      expect(ok.appliedVersions).toEqual(migrations.filter((m) => m.version >= 21).map((m) => m.version))
      expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(LATEST_MIGRATION_VERSION)
    } finally {
      sqlite.close()
    }
  })
})

describe('历史升级路径（单外层事务 + SAVEPOINT 兼容性）', () => {
  it('v0 全新库（fresh 路径，无备份）→ 最新基线：全部迁移在单个写事务内应用', () => {
    const dir = tempDir()
    const file = join(dir, 'fresh.db')
    const sqlite = new Database(file)
    try {
      const result = runGuardedMigrations(sqlite, { dbFile: file, now: () => 1_800_000_001_000 })
      expect(result.probe.isFresh).toBe(true)
      expect(result.backup).toBeNull()
      expect(result.fromVersion).toBe(0)
      expect(result.toVersion).toBe(LATEST_MIGRATION_VERSION)
      expect(result.appliedVersions).toEqual(migrations.map((migration) => migration.version))
      expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(LATEST_MIGRATION_VERSION)
      expect(() => verifyPostMigrationSchema(sqlite, LATEST_MIGRATION_VERSION)).not.toThrow()
      expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
      expect(sqlite.pragma('foreign_key_check')).toEqual([])
      expect(probeMigrationState(sqlite).kind).toBe('C2')
      expect(tableExists(sqlite, 'mcp_write_operations')).toBe(true)
      expect(tableExists(sqlite, 'record_relations')).toBe(true)
      expect(tableHasColumn(sqlite, 'canvas_nodes', 'is_position_manual')).toBe(true)
      expect(readdirSync(dir).filter((name) => name.endsWith('.bak'))).toHaveLength(0)
    } finally {
      sqlite.close()
    }
  })

  it.each([1, 10, 19, 20, 25])(
    'v%i → 最新基线 v27 升级成功、数据保留、完整性与外键检查通过',
    (start) => {
      const dir = tempDir()
      const file = join(dir, `v${start}.db`)
      const setup = createDbAtVersion(file, start)
      setup
        .prepare("insert into local_state (key, value) values ('path-marker', ?)")
        .run(`v${start}`)
      setup.close()
      const sqlite = new Database(file)
      try {
        const result = runGuardedMigrations(sqlite, {
          dbFile: file,
          now: () => 1_800_000_001_000 + start
        })
        expect(result.fromVersion).toBe(start)
        expect(result.toVersion).toBe(LATEST_MIGRATION_VERSION)
        expect(result.appliedVersions).toEqual(
          Array.from({ length: LATEST_MIGRATION_VERSION - start }, (_, index) => start + 1 + index)
        )
        expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(LATEST_MIGRATION_VERSION)
        expect(() => verifyPostMigrationSchema(sqlite, LATEST_MIGRATION_VERSION)).not.toThrow()
        expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
        expect(sqlite.pragma('foreign_key_check')).toEqual([])
        const marker = sqlite
          .prepare("select value from local_state where key = 'path-marker'")
          .get() as { value: string }
        expect(marker.value).toBe(`v${start}`)
        expect(probeMigrationState(sqlite).kind).toBe('C2')
        expect(tableExists(sqlite, 'mcp_write_operations')).toBe(true)
        expect(tableExists(sqlite, 'record_relations')).toBe(true)
      } finally {
        sqlite.close()
      }
    }
  )

  it('当前最新 → 再跑：不重复执行任何迁移、不新建备份、库文件不被改写', () => {
    const dir = tempDir()
    const file = join(dir, 'latest.db')
    const setup = createDbAtVersion(file, LATEST_MIGRATION_VERSION)
    setup
      .prepare("insert into local_state (key, value) values ('latest-marker', 'ok')")
      .run()
    setup.close()
    const beforeHash = fileHash(file)
    const sqlite = new Database(file)
    try {
      const result = runGuardedMigrations(sqlite, { dbFile: file, now: () => 1_800_000_001_500 })
      expect(result.fromVersion).toBe(LATEST_MIGRATION_VERSION)
      expect(result.toVersion).toBe(LATEST_MIGRATION_VERSION)
      expect(result.appliedVersions).toEqual([])
      expect(result.backup).toBeNull()
      expect(() => verifyPostMigrationSchema(sqlite, LATEST_MIGRATION_VERSION)).not.toThrow()
      expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
      expect(sqlite.pragma('foreign_key_check')).toEqual([])
      expect(readdirSync(dir).filter((name) => name.endsWith('.bak'))).toHaveLength(0)
    } finally {
      sqlite.close()
    }
    expect(fileHash(file)).toBe(beforeHash)
  })

  it.each([0, 1, 10, 19, 20, 25])(
    'v%i 升级中途失败（26 破坏）→ 整批回滚到迁移前状态，随后正常升级成功',
    (start) => {
      const dir = tempDir()
      const file = join(dir, `fail-v${start}.db`)
      if (start === 0) {
        new Database(file).close()
      } else {
        const setup = createDbAtVersion(file, start)
        setup
          .prepare("insert into local_state (key, value) values ('rollback-marker', ?)")
          .run(`keep-${start}`)
        setup.close()
      }
      const sqlite = new Database(file)
      try {
        const broken: Migration[] = [
          ...migrations.slice(0, 25),
          { version: 26, name: 'broken-26', sql: 'alter table no_such_table add column x text;' }
        ]
        assertValidMigrationRegistry(broken)
        expect(() =>
          runGuardedMigrations(sqlite, {
            dbFile: file,
            migrations: broken,
            now: () => 1_800_000_001_600 + start
          })
        ).toThrow(/migration 26 \(broken-26\) failed/)
        expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(start)
        expect(tableExists(sqlite, 'record_relations')).toBe(false)
        if (start === 0) {
          expect(tableNames(sqlite)).toEqual([])
          expect(probeMigrationState(sqlite).isFresh).toBe(true)
        } else {
          expect(tableExists(sqlite, 'mcp_write_operations')).toBe(start >= 21)
          const marker = sqlite
            .prepare("select value from local_state where key = 'rollback-marker'")
            .get() as { value: string } | undefined
          expect(marker?.value).toBe(`keep-${start}`)
          expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
        }

        const ok = runGuardedMigrations(sqlite, {
          dbFile: file,
          now: () => 1_800_000_001_700 + start
        })
        expect(ok.appliedVersions).toEqual(
          Array.from({ length: LATEST_MIGRATION_VERSION - start }, (_, index) => start + 1 + index)
        )
        expect(Number(sqlite.pragma('user_version', { simple: true }))).toBe(LATEST_MIGRATION_VERSION)
        expect(() => verifyPostMigrationSchema(sqlite, LATEST_MIGRATION_VERSION)).not.toThrow()
        expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
        expect(sqlite.pragma('foreign_key_check')).toEqual([])
        expect(probeMigrationState(sqlite).kind).toBe('C2')
      } finally {
        sqlite.close()
      }
    }
  )
})

describe('foreign_keys=ON 下的历史迁移语义（openDatabase 真实路径）', () => {
  it('v15（已有 agent_journeys 行）→ 最新：Migration 16 的 ADD COLUMN ... REFERENCES 在外键开启下成功', () => {
    const dir = tempDir()
    const file = join(dir, 'v15-with-rows.db')
    const setup = createDbAtVersion(file, 15)
    setup.pragma('foreign_keys = ON')
    setup
      .prepare(
        `insert into agent_journeys (id, title, goal, status, source_client_id, created_at, updated_at)
         values ('j-existing', '历史 Journey', '', 'created', 'client-1', 1, 1)`
      )
      .run()
    setup.close()

    const handle = openDatabase(file)
    try {
      expect(handle.sqlite.pragma('foreign_keys', { simple: true })).toBe(1)
      expect(Number(handle.sqlite.pragma('user_version', { simple: true }))).toBe(LATEST_MIGRATION_VERSION)
      expect(handle.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
      expect(handle.sqlite.pragma('foreign_key_check')).toEqual([])
      const journey = handle.sqlite
        .prepare("select title, workspace_id from agent_journeys where id = 'j-existing'")
        .get() as { title: string; workspace_id: string | null } | undefined
      expect(journey).toEqual({ title: '历史 Journey', workspace_id: null })
      expect(tableExists(handle.sqlite, 'mcp_write_operations')).toBe(true)
      expect(tableExists(handle.sqlite, 'record_relations')).toBe(true)
    } finally {
      handle.close()
    }
  })

  it('v21（mcp_write_operations 已有行）→ 最新：Migration 22–24 ADD COLUMN CHECK 对历史行生效且不违反约束', () => {
    const dir = tempDir()
    const file = join(dir, 'v21-with-rows.db')
    const setup = createDbAtVersion(file, 21)
    setup
      .prepare(
        `insert into mcp_write_operations
           (proposal_id, grant_id, client_id, tool_name, params_digest, status, created_at, updated_at)
         values ('p-existing', 'g1', 'c1', 'arrange_canvas_nodes', 'digest', 'approved', 1, 1)`
      )
      .run()
    setup.close()

    const handle = openDatabase(file)
    try {
      expect(Number(handle.sqlite.pragma('user_version', { simple: true }))).toBe(LATEST_MIGRATION_VERSION)
      expect(handle.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
      expect(handle.sqlite.pragma('foreign_key_check')).toEqual([])
      const row = handle.sqlite
        .prepare(
          `select status, last_error_code, invalidation_reason, result_kind
             from mcp_write_operations where proposal_id = 'p-existing'`
        )
        .get() as Record<string, unknown>
      expect(row).toEqual({
        status: 'approved',
        last_error_code: null,
        invalidation_reason: null,
        result_kind: null
      })
    } finally {
      handle.close()
    }
  })
})
