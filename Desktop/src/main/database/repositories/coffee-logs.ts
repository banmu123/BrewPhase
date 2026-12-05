import { desc, eq } from 'drizzle-orm'
import type { CoffeeLog, CoffeeLogDraft } from '../../../shared/contracts'
import type { Db } from '../client'
import { coffeeLogs } from '../schema'
import { recordChange } from './sync-log'

/**
 * CoffeeLog 的本地读写。
 *
 * 与 Bean/Brew/Tasting 完全解耦：没有 beanId / brewId 外键，删豆子或删冲煮
 * 都不会碰到它。每次写操作与 change_log 在同一个事务里——同步链路靠它
 * 知道「这条是新记录还是刚改过」。
 */

export function listCoffeeLogs(db: Db): CoffeeLog[] {
  return db
    .select()
    .from(coffeeLogs)
    .orderBy(desc(coffeeLogs.tastedAt), desc(coffeeLogs.createdAt))
    .all()
    .map(toCoffeeLog)
}

export function getCoffeeLog(db: Db, id: string): CoffeeLog | null {
  const row = db.select().from(coffeeLogs).where(eq(coffeeLogs.id, id)).get()
  return row ? toCoffeeLog(row) : null
}

export function createCoffeeLog(db: Db, deviceId: string, draft: CoffeeLogDraft): CoffeeLog {
  const name = requireName(draft.name)
  const at = Date.now()
  const id = crypto.randomUUID()

  db.transaction((tx) => {
    const scoped = tx as unknown as Db
    scoped
      .insert(coffeeLogs)
      .values({
        id,
        name,
        drinkType: draft.drinkType ?? '',
        placeName: draft.placeName?.trim() ?? '',
        tastedAt: draft.tastedAt ?? at,
        flavorNotes: draft.flavorNotes ?? '',
        notes: draft.notes ?? '',
        imagePath: draft.imagePath?.trim() || null,
        createdAt: at,
        updatedAt: at
      })
      .run()
    recordChange(scoped, { deviceId, entityType: 'coffeeLog', entityId: id, operation: 'create' })
  })

  return getCoffeeLog(db, id)!
}

export function updateCoffeeLog(
  db: Db,
  deviceId: string,
  id: string,
  draft: CoffeeLogDraft
): CoffeeLog {
  const existing = getCoffeeLog(db, id)
  if (!existing) throw new Error('coffee log not found')
  const name = requireName(draft.name)
  const at = Date.now()

  db.transaction((tx) => {
    const scoped = tx as unknown as Db
    scoped
      .update(coffeeLogs)
      .set({
        name,
        drinkType: draft.drinkType ?? existing.drinkType,
        placeName: draft.placeName === undefined ? existing.placeName : draft.placeName.trim(),
        tastedAt: draft.tastedAt ?? existing.tastedAt,
        flavorNotes: draft.flavorNotes ?? existing.flavorNotes,
        notes: draft.notes ?? existing.notes,
        imagePath:
          draft.imagePath === undefined ? existing.imagePath : draft.imagePath?.trim() || null,
        updatedAt: at
      })
      .where(eq(coffeeLogs.id, id))
      .run()
    recordChange(scoped, { deviceId, entityType: 'coffeeLog', entityId: id, operation: 'update' })
  })

  return getCoffeeLog(db, id)!
}

export function deleteCoffeeLog(db: Db, deviceId: string, id: string): void {
  const existing = getCoffeeLog(db, id)
  if (!existing) return
  db.transaction((tx) => {
    const scoped = tx as unknown as Db
    scoped.delete(coffeeLogs).where(eq(coffeeLogs.id, id)).run()
    // 与 Bean/Brew 同一套墓碑协议：数据行删除，但 sync_meta/change_log 保留
    // 一条 delete，下一次同步才有「这条被删了」可发。
    recordChange(scoped, { deviceId, entityType: 'coffeeLog', entityId: id, operation: 'delete' })
  })
}

function requireName(raw: string): string {
  const name = raw.trim()
  if (!name) throw new Error('coffee log name is required')
  return name
}

type CoffeeLogRow = typeof coffeeLogs.$inferSelect

function toCoffeeLog(row: CoffeeLogRow): CoffeeLog {
  return {
    id: row.id,
    name: row.name,
    drinkType: row.drinkType as CoffeeLog['drinkType'],
    placeName: row.placeName,
    tastedAt: row.tastedAt,
    flavorNotes: row.flavorNotes,
    notes: row.notes,
    imagePath: row.imagePath,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}
