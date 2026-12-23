import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import {
  MigrationStateError,
  probeMigrationState,
  refusedProbe,
  runGuardedMigrations,
  type MigrationProbe
} from './migration-guard'
import { localState, schema } from './schema'

export type Db = BetterSQLite3Database<typeof schema>

export type DatabaseHandle = {
  sqlite: Database.Database
  db: Db
  /** 本机设备 id：写 change log 时标记「这条是谁改的」。 */
  deviceId: string
  close: () => void
}

/**
 * 只读探测已存在的数据库文件（C3/C4 在打开可写连接前就拒绝，保证零 DDL/零写入）。
 * 空文件或 `:memory:` 视为全新库，不在这里探测。
 */
function probeExistingFileReadonly(file: string): MigrationProbe | null {
  if (file === ':memory:') return null
  if (!existsSync(file)) return null
  if (statSync(file).size === 0) return null

  let probeConnection: Database.Database | null = null
  try {
    probeConnection = new Database(file, { readonly: true, fileMustExist: true })
    const probe = probeMigrationState(probeConnection)
    if (probe.kind === 'C3' || probe.kind === 'C4') {
      throw new MigrationStateError(probe)
    }
    return probe
  } catch (error) {
    if (error instanceof MigrationStateError) throw error
    throw new MigrationStateError(refusedProbe(`unable to inspect database: ${(error as Error).message}`))
  } finally {
    probeConnection?.close()
  }
}

/**
 * 打开本地库。
 *
 * 顺序：只读探测现有库 → 打开连接设置 pragma → 守卫迁移（分类/备份/身份复检/
 * 迁移/校验）→ 确保有 deviceId。**不做任何「打不开就重建」的兜底**——那会把
 * 用户数据当成可以随手丢弃的缓存（iOS 端同一个决定，见 BrewPhaseApp）。
 */
export function openDatabase(file: string): DatabaseHandle {
  const initialProbe = probeExistingFileReadonly(file)
  const sqlite = new Database(file)
  try {
    sqlite.pragma('journal_mode = WAL')
    sqlite.pragma('synchronous = NORMAL')
    sqlite.pragma('foreign_keys = ON')
    sqlite.pragma('busy_timeout = 5000')
    sqlite.pragma('temp_store = MEMORY')

    const migrationResult = runGuardedMigrations(sqlite, {
      dbFile: file,
      expectedProbe: initialProbe ?? undefined
    })
    if (migrationResult.appliedVersions.length > 0 && migrationResult.fromVersion > 0) {
      const backupSuffix = migrationResult.backup
        ? ` backup=${migrationResult.backup.filePath}`
        : ''
      console.info(
        `[migration] upgraded v${migrationResult.fromVersion} -> v${migrationResult.toVersion} ` +
          `(applied ${migrationResult.appliedVersions.join(',')})${backupSuffix}`
      )
    }
    const db = drizzle(sqlite, { schema })

    let deviceId = readState(db, 'deviceId')
    if (!deviceId) {
      deviceId = randomUUID()
      db.insert(localState).values({ key: 'deviceId', value: deviceId }).run()
    }

    return { sqlite, db, deviceId, close: () => sqlite.close() }
  } catch (error) {
    sqlite.close()
    throw error
  }
}

export function readState(db: Db, key: string): string | null {
  const row = db.select().from(localState).where(eq(localState.key, key)).get()
  return row?.value ?? null
}

export function writeState(db: Db, key: string, value: string): void {
  db.insert(localState)
    .values({ key, value })
    .onConflictDoUpdate({ target: localState.key, set: { value } })
    .run()
}
