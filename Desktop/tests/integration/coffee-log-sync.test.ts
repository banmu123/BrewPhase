import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrate } from '../../src/main/database/migrations'
import { schema } from '../../src/main/database/schema'
import {
  createCoffeeLog,
  deleteCoffeeLog,
  getCoffeeLog,
  updateCoffeeLog
} from '../../src/main/database/repositories/coffee-logs'
import {
  applyBatch,
  canonical,
  fingerprint,
  localFingerprint,
  type EntityType,
  type SyncBatch
} from '../../src/main/sync/snapshot-importer'

/**
 * CoffeeLog 的入站同步测试（协议级，不经过 HTTP 服务）。
 *
 * 覆盖：首次落库、重复推送幂等、更新、带基线删除、删除冲突保护。
 * 出站方向（Desktop → iOS）不在现有协议里，见交付报告。
 */
const DAY = 1_735_689_600_000
const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

let dir: string
let db: Database.Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-coffee-log-sync-'))
  db = new Database(join(dir, 'sync.db'))
  db.pragma('foreign_keys = ON')
  migrate(db)
})

afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: '拿铁',
    drinkType: 'latte',
    placeName: '街角咖啡',
    tastedAt: DAY,
    flavorNotes: '坚果、焦糖',
    notes: '',
    imagePath: null,
    createdAt: DAY,
    ...overrides
  }
}

function fpOf(value: Record<string, unknown>): string {
  return fingerprint(
    canonical([
      value.name as string,
      value.drinkType as string,
      value.placeName as string,
      value.tastedAt as number,
      value.flavorNotes as string,
      value.notes as string,
      (value.imagePath as string | null) ?? null
    ])
  )
}

function batch(
  upserts: Array<{ id: string; payload: Record<string, unknown> }> = [],
  deletes: Array<{ id: string; expectedFingerprint?: string }> = []
): SyncBatch {
  return {
    operations: [
      {
        entityType: 'coffeeLog' as EntityType,
        upserts: upserts.map((item) => ({
          id: item.id,
          fingerprint: fpOf(item.payload),
          payload: item.payload
        })),
        deletes
      }
    ]
  }
}

describe('CoffeeLog 入站同步', () => {
  it('首次推送落库，重复推送幂等', () => {
    const first = applyBatch(db, batch([{ id: ID, payload: payload() }]), 'ios-device')
    expect(first.appliedCount).toBe(1)
    expect(first.results[0]).toMatchObject({ entityType: 'coffeeLog', id: ID, status: 'applied' })

    const row = db.prepare('select * from coffee_logs where id = ?').get(ID) as Record<string, unknown>
    expect(row.name).toBe('拿铁')
    expect(row.drink_type).toBe('latte')
    expect(row.place_name).toBe('街角咖啡')

    const second = applyBatch(db, batch([{ id: ID, payload: payload() }]), 'ios-device')
    expect(second.appliedCount).toBe(0)
    expect(second.skippedCount).toBe(1)
  })

  it('更新推送覆盖字段，删除必须带基线指纹', () => {
    applyBatch(db, batch([{ id: ID, payload: payload() }]), 'ios-device')
    const updated = payload({ name: '冰拿铁', drinkType: 'coldBrew' })
    const update = applyBatch(db, batch([{ id: ID, payload: updated }]), 'ios-device')
    expect(update.appliedCount).toBe(1)

    const row = db.prepare('select * from coffee_logs where id = ?').get(ID) as Record<string, unknown>
    expect(row.name).toBe('冰拿铁')
    expect(localFingerprint('coffeeLog', row)).toBe(fpOf(updated))

    // 没有基线的删除：保留数据并报冲突，绝不静默删。
    const unsafe = applyBatch(db, batch([], [{ id: ID }]), 'ios-device')
    expect(unsafe.conflictCount).toBe(1)
    expect(db.prepare('select 1 from coffee_logs where id = ?').get(ID)).toBeTruthy()

    // 带正确基线的删除：真正删除。
    const safe = applyBatch(db, batch([], [{ id: ID, expectedFingerprint: fpOf(updated) }]), 'ios-device')
    expect(safe.appliedCount).toBe(1)
    expect(db.prepare('select 1 from coffee_logs where id = ?').get(ID)).toBeUndefined()
  })

  it('空名称的远端记录明确 failed，不落库', () => {
    const outcome = applyBatch(db, batch([{ id: ID, payload: payload({ name: '  ' }) }]), 'ios-device')
    expect(outcome.failedItems).toHaveLength(1)
    expect(outcome.failedItems[0].reason).toContain('name is required')
    expect(db.prepare('select 1 from coffee_logs where id = ?').get(ID)).toBeUndefined()
  })

  it('同步失败不影响本地 CRUD', () => {
    // 先制造一次远端失败
    const failed = applyBatch(db, batch([{ id: ID, payload: payload({ name: '   ' }) }]), 'ios-device')
    expect(failed.failedItems).toHaveLength(1)

    // 本地写入仍然正常：创建 / 更新 / 删除都不依赖同步结果。
    const orm = drizzle(db, { schema })
    const local = createCoffeeLog(orm, 'desktop-device', {
      name: '本地拿铁',
      drinkType: 'latte',
      placeName: '',
      tastedAt: DAY,
      flavorNotes: '',
      notes: '',
      imagePath: null
    })
    expect(getCoffeeLog(orm, local.id)?.name).toBe('本地拿铁')
    expect(updateCoffeeLog(orm, 'desktop-device', local.id, { name: '本地改名' }).name).toBe('本地改名')
    deleteCoffeeLog(orm, 'desktop-device', local.id)
    expect(getCoffeeLog(orm, local.id)).toBeNull()
  })
})
