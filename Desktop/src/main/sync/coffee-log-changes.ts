import type { Database } from 'better-sqlite3'
import { localFingerprint } from './snapshot-importer'

/**
 * Desktop → iOS 的 CoffeeLog 出站变更读取（协议 v2 可选能力 `coffeeLogPull`）。
 *
 * 边界（与 docs/SYNC_PROTOCOL.md §CoffeeLog 一致）：
 * - **只返回 coffeeLog**：change_log 是全局流水，SQL 层先按 entity_type 过滤，
 *   其他实体不会占用分页名额，也不会被回推。
 * - **只返回 Desktop 本地产生的变更**：按 `device_id = local_state.deviceId`
 *   过滤。iOS → Desktop 的 apply 用 `logChange(..., sourceDeviceId)` 写流水，
 *   那台设备的 id 与本机 UUID 不同，因此天然被排除；不要把
 *   `sync.desktopDeviceId`（bp_desk_*）当成本机来源 id——两者不是一回事。
 * - **不传图片**：本阶段 payload 的 imagePath 恒为 null，指纹按同投影计算，
 *   两端不会因「iOS 上没有那张图」产生假冲突。
 *
 * 游标用 change_log.seq（全局）；分页 limit+1 判 hasMore；同页同一 entityId
 * 的连续变更合并成最后一条（保留最新操作），nextSeq 取本页原始变更的最后 seq。
 */
export const COFFEE_LOG_PULL_DEFAULT_LIMIT = 50
export const COFFEE_LOG_PULL_MAX_LIMIT = 200

export type CoffeeLogPullChange = {
  seq: number
  entityType: 'coffeeLog'
  entityId: string
  operation: 'upsert' | 'delete'
  revision: number
  /** upsert 的规范指纹（imagePath 投影为 null）；delete 为 null。 */
  fingerprint: string | null
  /** delete 为 null。 */
  payload: Record<string, unknown> | null
}

export type CoffeeLogPullResult = {
  changes: CoffeeLogPullChange[]
  nextSeq: number
  hasMore: boolean
}

type ChangeRow = {
  seq: number
  entity_id: string
  operation: string
  revision: number
}

/** 本机写入流水的 device_id = openDatabase 生成的随机 UUID，不是同步服务 id。 */
export function localChangeLogDeviceId(sqlite: Database): string | null {
  const row = sqlite
    .prepare("select value from local_state where key = 'deviceId'")
    .get() as { value: string } | undefined
  return row?.value ?? null
}

/**
 * 校验 since/limit。非法值返回错误串；调用方据此回 400，不静默纠偏。
 * since 缺省 0（首次拉全量），limit 缺省 50、上限 200。
 */
export function validatePullParams(
  rawSince: string | null,
  rawLimit: string | null
): { ok: true; since: number; limit: number } | { ok: false; error: string } {
  const parseNonNegativeInt = (value: string, label: string): number | null => {
    if (!/^\d+$/.test(value)) return null
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  }
  let since = 0
  if (rawSince !== null) {
    const parsed = parseNonNegativeInt(rawSince, 'since')
    if (parsed === null) return { ok: false, error: 'invalid since' }
    since = parsed
  }
  let limit = COFFEE_LOG_PULL_DEFAULT_LIMIT
  if (rawLimit !== null) {
    const parsed = parseNonNegativeInt(rawLimit, 'limit')
    if (parsed === null || parsed < 1 || parsed > COFFEE_LOG_PULL_MAX_LIMIT) {
      return { ok: false, error: 'invalid limit' }
    }
    limit = parsed
  }
  return { ok: true, since, limit }
}

export function readCoffeeLogChanges(
  sqlite: Database,
  options: { since: number; limit: number }
): CoffeeLogPullResult {
  const { since, limit } = options
  const localDeviceId = localChangeLogDeviceId(sqlite)
  if (!localDeviceId) return { changes: [], nextSeq: since, hasMore: false }

  // limit + 1：多取一条只用于判断是否还有下一页，不返回给客户端。
  const rows = sqlite
    .prepare(
      `select seq, entity_id, operation, revision
         from change_log
        where seq > ? and entity_type = 'coffeeLog' and device_id = ?
        order by seq asc limit ?`
    )
    .all(since, localDeviceId, limit + 1) as ChangeRow[]

  const hasMore = rows.length > limit
  const page = rows.slice(0, limit)

  // 同页重复实体合并：保留最后一条（最新操作），但 nextSeq 走原始最后 seq，
  // 保证被合并掉的那几条不会被再次拉取。
  const lastByEntity = new Map<string, ChangeRow>()
  for (const row of page) lastByEntity.set(row.entity_id, row)

  const changes: CoffeeLogPullChange[] = []
  for (const row of lastByEntity.values()) {
    if (row.operation === 'delete') {
      changes.push({
        seq: row.seq,
        entityType: 'coffeeLog',
        entityId: row.entity_id,
        operation: 'delete',
        revision: row.revision,
        fingerprint: null,
        payload: null
      })
      continue
    }
    // upsert / create：回查当前行。行已不存在说明随后被删（下一条 delete 会
    // 在同一页覆盖它），此处跳过，避免用空数据制造假 upsert。
    const current = sqlite
      .prepare('select * from coffee_logs where id = ?')
      .get(row.entity_id) as Record<string, unknown> | undefined
    if (!current) continue
    const projected = { ...current, image_path: null }
    changes.push({
      seq: row.seq,
      entityType: 'coffeeLog',
      entityId: row.entity_id,
      operation: 'upsert',
      revision: row.revision,
      fingerprint: localFingerprint('coffeeLog', projected),
      payload: {
        id: String(current.id),
        name: String(current.name),
        drinkType: String(current.drink_type ?? ''),
        placeName: String(current.place_name ?? ''),
        tastedAt: Number(current.tasted_at),
        flavorNotes: String(current.flavor_notes ?? ''),
        notes: String(current.notes ?? ''),
        // 第一阶段不反向传图片：明确给 null，iOS 不保存任何 Desktop 本地路径。
        imagePath: null,
        createdAt: Number(current.created_at)
      }
    })
  }

  let nextSeq = page.length > 0 ? page[page.length - 1].seq : since
  if (!hasMore) {
    // 当前游标之后已经没有 coffeeLog 变更：把游标推进到全局最大 seq，
    // 让夹在中间的其他实体流水不再被反复扫描（不跳过任何 coffeeLog）。
    const maxRow = sqlite.prepare('select max(seq) as n from change_log').get() as { n: number | null }
    nextSeq = Math.max(nextSeq, maxRow.n ?? 0)
  }
  return { changes, nextSeq, hasMore }
}
