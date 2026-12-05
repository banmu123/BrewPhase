import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CoffeeLogDraft } from '@shared/contracts'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import * as coffee from '../../src/main/database/repositories/coffee'
import * as coffeeLogs from '../../src/main/database/repositories/coffee-logs'
import { CoffeeLogService } from '../../src/main/application/coffee/coffee-log-service'

/**
 * CoffeeLog 的真实 SQLite 集成测试：迁移、CRUD、持久化、与旧咖啡业务解耦。
 * 每个用例一个临时库，不触碰用户数据。
 */
let dir: string
let handle: DatabaseHandle

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-coffee-log-test-'))
  handle = openDatabase(join(dir, 'test.db'))
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

function draft(overrides: Partial<CoffeeLogDraft> = {}): CoffeeLogDraft {
  return {
    name: '埃塞俄比亚 手冲',
    drinkType: 'pourOver',
    placeName: '街角咖啡',
    tastedAt: 1_735_689_600_000,
    flavorNotes: '花香、柑橘',
    notes: '适合慢慢喝',
    imagePath: null,
    ...overrides
  }
}

describe('CoffeeLog repository', () => {
  it('创建 / 读取 / 更新 / 删除', () => {
    const service = new CoffeeLogService(handle.db, handle.deviceId)
    const created = service.create(draft())

    expect(created.name).toBe('埃塞俄比亚 手冲')
    expect(service.list()).toHaveLength(1)
    expect(service.get(created.id)?.placeName).toBe('街角咖啡')

    const updated = service.update(created.id, draft({ name: '  改过的名字  ', placeName: '' }))
    expect(updated.name).toBe('改过的名字')
    expect(updated.placeName).toBe('')
    expect(updated.updatedAt).toBeGreaterThanOrEqual(created.updatedAt)

    service.remove(created.id)
    expect(service.list()).toHaveLength(0)
    expect(service.get(created.id)).toBeNull()
  })

  it('不存在的记录：更新明确报错，删除幂等', () => {
    const missing = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    expect(() => coffeeLogs.updateCoffeeLog(handle.db, handle.deviceId, missing, draft())).toThrow(
      'coffee log not found'
    )
    expect(() => coffeeLogs.deleteCoffeeLog(handle.db, handle.deviceId, missing)).not.toThrow()
  })

  it('名称 trim 后为空时拒绝创建与更新', () => {
    expect(() => coffeeLogs.createCoffeeLog(handle.db, handle.deviceId, draft({ name: '   ' }))).toThrow(
      'coffee log name is required'
    )

    const created = coffeeLogs.createCoffeeLog(handle.db, handle.deviceId, draft())
    expect(() =>
      coffeeLogs.updateCoffeeLog(handle.db, handle.deviceId, created.id, draft({ name: '\n\t' }))
    ).toThrow('coffee log name is required')
  })

  it('除名称外全部留空也能创建', () => {
    const log = coffeeLogs.createCoffeeLog(handle.db, handle.deviceId, {
      name: '  美式  ',
      drinkType: '',
      placeName: '',
      flavorNotes: '',
      notes: '',
      imagePath: null
    })
    expect(log.name).toBe('美式')
    expect(log.tastedAt).toBeGreaterThan(0) // 未传时间时落当前时间
    expect(log.placeName).toBe('')
    expect(log.imagePath).toBeNull()
  })

  it('重启数据库后记录仍在', () => {
    const created = coffeeLogs.createCoffeeLog(handle.db, handle.deviceId, draft())
    handle.close()

    handle = openDatabase(join(dir, 'test.db'))
    const reopened = coffeeLogs.getCoffeeLog(handle.db, created.id)
    expect(reopened?.name).toBe(created.name)
    expect(reopened?.tastedAt).toBe(created.tastedAt)
  })

  it('删除豆子 / 冲煮不影响 CoffeeLog，也不改旧品鉴', () => {
    const bean = coffee.createBean(handle.db, handle.deviceId, {
      name: '豆子',
      roastDate: Date.now() - 6 * 86_400_000
    })
    const brew = coffee.createBrew(handle.db, handle.deviceId, {
      beanId: bean.id,
      date: Date.now(),
      method: 'V60',
      grinder: '',
      grindSize: '',
      waterTemp: 92,
      coffeeG: 15,
      waterG: 250,
      timeSeconds: 150,
      score: 80,
      acidity: 0,
      sweetness: 0,
      bitterness: 0,
      body: 0,
      aftertaste: 0,
      flavorTags: [],
      notes: ''
    })
    const log = coffeeLogs.createCoffeeLog(handle.db, handle.deviceId, draft())
    const tastingCount = coffee.listTastings(handle.db, bean.id).length

    coffee.deleteBrew(handle.db, handle.deviceId, brew.id)
    expect(coffeeLogs.getCoffeeLog(handle.db, log.id)).not.toBeNull()

    coffee.deleteBean(handle.db, handle.deviceId, bean.id)
    expect(coffeeLogs.getCoffeeLog(handle.db, log.id)).not.toBeNull()
    expect(coffee.listTastings(handle.db, bean.id)).toHaveLength(0)
    expect(tastingCount).toBeGreaterThan(0) // 删豆子只带走它自己的品鉴
  })

  it('创建 / 更新 / 删除都写 change_log，删除保留墓碑', () => {
    const log = coffeeLogs.createCoffeeLog(handle.db, handle.deviceId, draft())
    coffeeLogs.updateCoffeeLog(handle.db, handle.deviceId, log.id, draft({ name: '改名' }))
    coffeeLogs.deleteCoffeeLog(handle.db, handle.deviceId, log.id)

    const rows = handle.sqlite
      .prepare("select operation from change_log where entity_type = 'coffeeLog' and entity_id = ? order by seq")
      .all(log.id) as Array<{ operation: string }>
    expect(rows.map((row) => row.operation)).toEqual(['create', 'update', 'delete'])

    const meta = handle.sqlite
      .prepare("select deleted_at from sync_meta where entity_type = 'coffeeLog' and entity_id = ?")
      .get(log.id) as { deleted_at: number | null } | undefined
    expect(meta?.deleted_at).toBeTypeOf('number')
  })
})
