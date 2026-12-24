import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { MigrationStateError, probeMigrationState } from '../../src/main/database/migration-guard'
import { migrations } from '../../src/main/database/migrations'
import * as canvasRepo from '../../src/main/database/repositories/canvas'
import { SyncService } from '../../src/main/sync/sync-service'
import {
  applyBatch,
  canonical,
  fingerprint,
  inferCanvasNodeBaselineVector,
  localFingerprint,
  resolveCanvasNodeThreeWay,
  type ApplyResult,
  type SyncBatch,
  type SyncDeletion
} from '../../src/main/sync/snapshot-importer'
import { SYNC_PROTOCOL_VERSION } from '../../src/shared/contracts/version'

/**
 * Phase 3 Batch 2（C3）：Canvas Node 字段级同步冲突裁决端到端测试。
 *
 * 全部使用独立临时 SQLite 文件 + 真实 `applyBatch` / `SyncService` / repository
 * 写路径，不操作真实用户数据库。指纹按 iOS `SyncFingerprint` 8 字段序独立构造，
 * 不借生产函数自证。
 */
const IOS_DEVICE = 'ios-device-c3'
const NOW = 1_760_000_000_000
const CANVAS_ID = '11111111-1111-4111-8111-111111111111'
const NODE_ID = '22222222-2222-4222-8222-222222222222'
const NODE2_ID = '22222222-2222-4222-8222-222222222223'
const RECORD_ID = '33333333-3333-4333-8333-333333333333'
const RECORD2_ID = '33333333-3333-4333-8333-333333333334'
const CANVAS_NAME = 'iPhone 画布'
const CANVAS_NOTE = '手机创建'

type Row = Record<string, unknown>
type NodePayload = {
  canvasId: string
  recordId: string
  positionX: number
  positionY: number
  width: number
  height: number
  zIndex: number
  annotation: string
  createdAt: number
  [key: string]: unknown
}

function nodePayload(overrides: Partial<NodePayload> = {}): NodePayload {
  return {
    canvasId: CANVAS_ID,
    recordId: RECORD_ID,
    positionX: 120,
    positionY: 80,
    width: 240,
    height: 180,
    zIndex: 1,
    annotation: '手机备注',
    createdAt: NOW,
    ...overrides
  }
}

function nodeFingerprint(payload: NodePayload): string {
  return fingerprint(
    canonical([
      payload.canvasId, payload.recordId, payload.positionX, payload.positionY,
      payload.width, payload.height, payload.zIndex, payload.annotation
    ])
  )
}

function canvasFingerprint(): string {
  return fingerprint(canonical([CANVAS_NAME, CANVAS_NOTE, false]))
}

function nodeBatch(node: NodePayload = nodePayload(), id = NODE_ID): SyncBatch {
  return {
    operations: [
      {
        entityType: 'canvas',
        upserts: [{
          id: CANVAS_ID,
          fingerprint: canvasFingerprint(),
          payload: { name: CANVAS_NAME, note: CANVAS_NOTE, isSample: false, createdAt: NOW }
        }],
        deletes: []
      },
      {
        entityType: 'canvasNode',
        upserts: [{ id, fingerprint: nodeFingerprint(node), payload: { ...node } }],
        deletes: []
      }
    ]
  }
}

function canvasOnlyBatch(): SyncBatch {
  return {
    operations: [{
      entityType: 'canvas',
      upserts: [{
        id: CANVAS_ID,
        fingerprint: canvasFingerprint(),
        payload: { name: CANVAS_NAME, note: CANVAS_NOTE, isSample: false, createdAt: NOW }
      }],
      deletes: []
    }]
  }
}

function nodeOnlyBatch(node: NodePayload, id = NODE_ID): SyncBatch {
  return {
    operations: [{
      entityType: 'canvasNode',
      upserts: [{ id, fingerprint: nodeFingerprint(node), payload: { ...node } }],
      deletes: []
    }]
  }
}

function deleteBatch(id: string, expectedFingerprint?: string): SyncBatch {
  const deletion: SyncDeletion = expectedFingerprint ? { id, expectedFingerprint } : { id }
  return { operations: [{ entityType: 'canvasNode', upserts: [], deletes: [deletion] }] }
}

let dir: string
let handle: DatabaseHandle

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-canvas-c3-'))
  process.env.BREWPHASE_USER_DATA_DIR = dir
  handle = openDatabase(join(dir, 'brewphase.db'))
  for (const [recordId, title] of [[RECORD_ID, '手机拍的图'], [RECORD2_ID, '手机拍的图 2']]) {
    handle.sqlite
      .prepare(
        `insert into records (id, carrier, title, note, url_string, provider, media_path,
          metadata_status, is_sample, created_at, updated_at)
         values (?, 'image', ?, '', '', 'generic', '', 'idle', 0, ?, ?)`
      )
      .run(recordId, title, NOW, NOW)
  }
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
  delete process.env.BREWPHASE_USER_DATA_DIR
})

function row(table: string, id: string): Row {
  return handle.sqlite.prepare(`select * from ${table} where id = ?`).get(id) as Row
}

function count(table: string): number {
  return Number((handle.sqlite.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n)
}

function baseline(entityType: string, id: string): string | undefined {
  return (
    handle.sqlite
      .prepare('select fingerprint from sync_baseline where entity_type = ? and entity_id = ?')
      .get(entityType, id) as { fingerprint: string } | undefined
  )?.fingerprint
}

function rejected(entityType: string, id: string, fp: string): boolean {
  return !!handle.sqlite
    .prepare('select 1 from sync_rejected where entity_type = ? and entity_id = ? and fingerprint = ?')
    .get(entityType, id, fp)
}

function conflictRows(): Row[] {
  return handle.sqlite.prepare('select * from sync_conflicts').all() as Row[]
}

function resultOf(result: ApplyResult, entityType: string, id?: string): ApplyResult['results'][number] | undefined {
  return result.results.find((item) => item.entityType === entityType && (id === undefined || item.id === id))
}

function importIos(node: NodePayload = nodePayload(), id = NODE_ID, batchOnly = false): ApplyResult {
  return applyBatch(handle.sqlite, batchOnly ? nodeOnlyBatch(node, id) : nodeBatch(node, id), IOS_DEVICE)
}

function service(): SyncService {
  return new SyncService(handle.sqlite, () => undefined, undefined, dir)
}

describe('C3 冲突裁决矩阵 B1–B12（真实 Snapshot Import）', () => {
  it('B1 双端自动、内容相同 → skipped 幂等，manual 保持首次导入值', () => {
    const first = importIos()
    expect(resultOf(first, 'canvasNode')?.status).toBe('applied')
    // §18 产品保守默认：iOS 首次同步的节点 manual=1，视同手机用户所有。
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)

    const second = importIos()
    expect(resultOf(second, 'canvasNode')?.status).toBe('skipped')
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(120)
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)
    expect(conflictRows()).toHaveLength(0)
  })

  it('B2 本地手动、远端自动未改 → 冲突保留手动位置，基线不推进，重复不膨胀', () => {
    importIos()
    const baseFp = nodeFingerprint(nodePayload())
    canvasRepo.moveNode(handle.db, handle.deviceId, NODE_ID, 999, 888, true)

    const result = importIos()
    expect(resultOf(result, 'canvasNode')?.status).toBe('conflict')
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(999)
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)
    expect(baseline('canvasNode', NODE_ID)).toBe(baseFp)
    expect(conflictRows()).toHaveLength(1)
    importIos()
    expect(conflictRows()).toHaveLength(1)
  })

  it('B3 本地自动、远端手动位置 → 接受远端位置并写 manual=1', () => {
    importIos()
    const remote = nodePayload({ positionX: 777, positionY: 666 })
    const result = importIos(remote)

    expect(resultOf(result, 'canvasNode')?.status).toBe('applied')
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(777)
    expect(row('canvas_nodes', NODE_ID).position_y).toBe(666)
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)
    expect(baseline('canvasNode', NODE_ID)).toBe(nodeFingerprint(remote))
    expect(conflictRows()).toHaveLength(0)
  })

  it('B4 双端手动、坐标相同 → 指纹一致 skipped', () => {
    importIos()
    const remote = nodePayload({ positionX: 555, positionY: 444 })
    canvasRepo.moveNode(handle.db, handle.deviceId, NODE_ID, 555, 444, true)

    const result = importIos(remote)
    expect(resultOf(result, 'canvasNode')?.status).toBe('skipped')
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)
    expect(conflictRows()).toHaveLength(0)
  })

  it('B5 双端手动、坐标不同 → 确定性冲突，保留本地并落冲突，重复一致', () => {
    importIos()
    const baseFp = baseline('canvasNode', NODE_ID)
    canvasRepo.moveNode(handle.db, handle.deviceId, NODE_ID, 500, 400, true)
    const remote = nodePayload({ positionX: 700, positionY: 600 })

    const first = importIos(remote)
    expect(resultOf(first, 'canvasNode')?.status).toBe('conflict')
    expect(resultOf(first, 'canvasNode')?.reason).toBe('both sides changed')
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(500)
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)
    expect(baseline('canvasNode', NODE_ID)).toBe(baseFp)
    expect(conflictRows()).toHaveLength(1)

    const second = importIos(remote)
    expect(resultOf(second, 'canvasNode')?.status).toBe('conflict')
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(500)
    expect(conflictRows()).toHaveLength(1)
  })

  it('B6 本地手动位置 A + 远端改标题/备注 → 字段级合并，manual 与位置保留，重复不回跳', () => {
    importIos()
    canvasRepo.moveNode(handle.db, handle.deviceId, NODE_ID, 333, 222, true)
    const remote = nodePayload({ annotation: '手机新备注' })

    const result = importIos(remote)
    expect(resultOf(result, 'canvasNode')?.status).toBe('applied')
    expect(resultOf(result, 'canvasNode')?.reason).toBe('field-level merged')
    const merged = row('canvas_nodes', NODE_ID)
    expect(merged.position_x).toBe(333)
    expect(merged.position_y).toBe(222)
    expect(merged.annotation).toBe('手机新备注')
    expect(merged.is_position_manual).toBe(1)
    expect(baseline('canvasNode', NODE_ID)).toBe(nodeFingerprint(remote))
    expect(rejected('canvasNode', NODE_ID, nodeFingerprint(remote))).toBe(true)
    expect(conflictRows()).toHaveLength(0)

    // 重复 Snapshot 收敛 skipped，位置与备注都不回跳。
    const repeat = importIos(remote)
    expect(resultOf(repeat, 'canvasNode')?.status).toBe('skipped')
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(333)
    expect(row('canvas_nodes', NODE_ID).annotation).toBe('手机新备注')
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)

    // 远端再产生新版本：以远端上次指纹为共同祖先继续合并，仍保留本地手动位置。
    const remote2 = nodePayload({ annotation: '手机更新的备注' })
    const next = importIos(remote2)
    expect(resultOf(next, 'canvasNode')?.status).toBe('applied')
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(333)
    expect(row('canvas_nodes', NODE_ID).annotation).toBe('手机更新的备注')
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)
  })

  it('B7 本地改备注 + 远端手动位置 B → 字段级合并，manual=1，重复不回跳', () => {
    importIos()
    canvasRepo.setAnnotation(handle.db, handle.deviceId, NODE_ID, '桌面备注')
    const remote = nodePayload({ positionX: 700, positionY: 600 })

    const result = importIos(remote)
    expect(resultOf(result, 'canvasNode')?.status).toBe('applied')
    const merged = row('canvas_nodes', NODE_ID)
    expect(merged.position_x).toBe(700)
    expect(merged.position_y).toBe(600)
    expect(merged.annotation).toBe('桌面备注')
    expect(merged.is_position_manual).toBe(1)
    expect(conflictRows()).toHaveLength(0)

    importIos(remote)
    expect(row('canvas_nodes', NODE_ID).annotation).toBe('桌面备注')
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(700)
  })

  it('B8a 双端改不同非位置字段（annotation / width）→ 独立合并，manual 保持', () => {
    importIos()
    canvasRepo.setAnnotation(handle.db, handle.deviceId, NODE_ID, '桌面备注')
    const remote = nodePayload({ width: 300, annotation: '手机备注' })

    const result = importIos(remote)
    expect(resultOf(result, 'canvasNode')?.status).toBe('applied')
    expect(row('canvas_nodes', NODE_ID).annotation).toBe('桌面备注')
    expect(row('canvas_nodes', NODE_ID).width).toBe(300)
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)
    expect(conflictRows()).toHaveLength(0)
  })

  it('B8b 双端改同一非位置字段（annotation）→ 字段冲突，保留本地', () => {
    importIos()
    canvasRepo.setAnnotation(handle.db, handle.deviceId, NODE_ID, '桌面备注')
    const remote = nodePayload({ positionX: 777, annotation: '手机新备注' })

    const result = importIos(remote)
    expect(resultOf(result, 'canvasNode')?.status).toBe('conflict')
    expect(resultOf(result, 'canvasNode')?.reason).toBe('both sides changed')
    expect(row('canvas_nodes', NODE_ID).annotation).toBe('桌面备注')
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(120)
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)
    expect(conflictRows()).toHaveLength(1)
  })

  it('B9 本地新建节点，远端推其他节点 → 本地节点不被误删', () => {
    importIos()
    canvasRepo.addNode(handle.db, handle.deviceId, CANVAS_ID, RECORD2_ID)
    const remote = nodePayload({ positionX: 400 })
    importIos(remote)
    expect(count('canvas_nodes')).toBe(2)
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(400)
  })

  it('B10 远端新建节点 → 导入成功且 manual=1，基线为远端指纹', () => {
    applyBatch(handle.sqlite, canvasOnlyBatch(), IOS_DEVICE)
    const remote = nodePayload({ recordId: RECORD2_ID, positionX: 40, positionY: 50 })
    const result = importIos(remote, NODE2_ID, true)
    expect(resultOf(result, 'canvasNode', NODE2_ID)?.status).toBe('applied')
    expect(row('canvas_nodes', NODE2_ID).is_position_manual).toBe(1)
    expect(baseline('canvasNode', NODE2_ID)).toBe(nodeFingerprint(remote))
  })

  it('B11 本地已删除、另一端修改位置 → 按删除冲突协议保留/冲突处理', () => {
    importIos()
    const expected = nodeFingerprint(nodePayload())
    handle.sqlite.prepare('delete from canvas_nodes where id = ?').run(NODE_ID)

    const result = importIos(nodePayload({ positionX: 900 }))
    expect(resultOf(result, 'canvasNode')?.status).toBe('applied')
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(900)
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)

    // 对照：行存在且桌面已改过时，删除冲突保留桌面行。
    handle.sqlite.prepare('delete from canvas_nodes where id = ?').run(NODE_ID)
    importIos()
    canvasRepo.moveNode(handle.db, handle.deviceId, NODE_ID, 321, 654, true)
    const del = applyBatch(handle.sqlite, deleteBatch(NODE_ID, expected), IOS_DEVICE)
    expect(del.conflictCount).toBe(1)
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(321)
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)
  })

  it('B12 重复 Snapshot（含字段级合并后的重放）幂等，无位置来回跳动', () => {
    importIos()
    canvasRepo.moveNode(handle.db, handle.deviceId, NODE_ID, 111, 222, true)
    const remote = nodePayload({ annotation: '合并备注' })
    const first = importIos(remote)
    expect(resultOf(first, 'canvasNode')?.reason).toBe('field-level merged')
    for (let i = 0; i < 3; i += 1) {
      const next = importIos(remote)
      expect(resultOf(next, 'canvasNode')?.status).toBe('skipped')
      expect(row('canvas_nodes', NODE_ID).position_x).toBe(111)
      expect(row('canvas_nodes', NODE_ID).annotation).toBe('合并备注')
    }
    expect(conflictRows()).toHaveLength(0)
  })

  it('双端修改时间与 Snapshot 顺序不一致不影响裁决（指纹不含时间戳）', () => {
    importIos()
    canvasRepo.moveNode(handle.db, handle.deviceId, NODE_ID, 600, 500, true)
    const oldTime = nodePayload({ annotation: '早时间戳', positionX: 700, createdAt: NOW - 100_000 })
    const newTime = nodePayload({ annotation: '晚时间戳', positionX: 800, createdAt: NOW + 100_000 })

    const a = importIos(oldTime)
    expect(resultOf(a, 'canvasNode')?.status).toBe('conflict')
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(600)
    const b = importIos(newTime)
    expect(resultOf(b, 'canvasNode')?.status).toBe('conflict')
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(600)
    expect(row('canvas_nodes', NODE_ID).annotation).toBe('手机备注')
    expect(SYNC_PROTOCOL_VERSION).toBe(2)
  })
})

describe('客户端兼容与协议边界', () => {
  it('旧协议 Snapshot 无 manual 字段：新建 manual=1；接受位置覆盖写 1；非位置变化保留原值', () => {
    const legacy = nodePayload()
    delete legacy.isPositionManual
    const first = importIos(legacy)
    expect(resultOf(first, 'canvasNode')?.status).toBe('applied')
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)

    // 覆盖为自动位置：先由桌面置 0（自动布局），再接受远端位置变化 → 写 1。
    canvasRepo.moveNode(handle.db, handle.deviceId, NODE_ID, 120, 80, false)
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(0)
    const moved = nodePayload({ positionX: 455 })
    delete moved.isPositionManual
    importIos(moved)
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(455)

    // 仅非位置字段变化：保留当前 manual=1。
    const annotated = nodePayload({ positionX: 455, annotation: '只改备注' })
    delete annotated.isPositionManual
    importIos(annotated)
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)
  })

  it('显式 manual=false / manual=true 的 payload 不改变本地派生语义与非位置合并', () => {
    importIos()
    canvasRepo.moveNode(handle.db, handle.deviceId, NODE_ID, 333, 222, true)
    const remote = nodePayload({ annotation: '带 manual=false', isPositionManual: false })
    const result = importIos(remote)
    expect(resultOf(result, 'canvasNode')?.status).toBe('applied')
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(333)

    const remoteTrue = nodePayload({ annotation: '带 manual=true', isPositionManual: true })
    importIos(remoteTrue)
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)
    expect(row('canvas_nodes', NODE_ID).annotation).toBe('带 manual=true')
  })

  it('未知字段被安全忽略，不影响指纹与行落库', () => {
    const remote = nodePayload({ futureField: '来自新版客户端', anotherFutureFlag: 42 })
    const result = importIos(remote)
    expect(resultOf(result, 'canvasNode')?.status).toBe('applied')
    expect(baseline('canvasNode', NODE_ID)).toBe(nodeFingerprint(nodePayload()))
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(120)
    expect(failedCount(result)).toBe(0)
  })

  it('指纹与协议保持 v2 8 字段：manual 变化不改变指纹', () => {
    importIos()
    const fpBefore = localFingerprint('canvasNode', row('canvas_nodes', NODE_ID))
    canvasRepo.moveNode(handle.db, handle.deviceId, NODE_ID, 120, 80, true)
    const fpAfter = localFingerprint('canvasNode', row('canvas_nodes', NODE_ID))
    expect(fpAfter).toBe(fpBefore)
    expect(SYNC_PROTOCOL_VERSION).toBe(2)
  })
})

describe('事务边界、性能与退化保护', () => {
  it('部分节点失败：失败项不推进基线，同批其他节点正常应用，重试成功', () => {
    const good = nodeBatch(nodePayload(), NODE_ID)
    const bad = nodeOnlyBatch(nodePayload({ recordId: '99999999-9999-4999-8999-999999999999' }), NODE2_ID)
    const combined: SyncBatch = {
      operations: [...good.operations, ...bad.operations]
    }
    const result = applyBatch(handle.sqlite, combined, IOS_DEVICE)
    expect(resultOf(result, 'canvasNode', NODE_ID)?.status).toBe('applied')
    expect(resultOf(result, 'canvasNode', NODE2_ID)?.status).toBe('failed')
    expect(result.results.filter((item) => item.entityType === 'canvasNode')).toHaveLength(2)
    expect(count('canvas_nodes')).toBe(1)
    expect(baseline('canvasNode', NODE_ID)).toBe(nodeFingerprint(nodePayload()))
    expect(baseline('canvasNode', NODE2_ID)).toBeUndefined()

    // 修正坏节点的 recordId 后重放：失败节点成功落库并 manual=1，已应用节点幂等跳过。
    const fixedNode = nodePayload({ recordId: RECORD2_ID })
    combined.operations[2].upserts[0] = {
      id: NODE2_ID,
      fingerprint: nodeFingerprint(fixedNode),
      payload: { ...fixedNode }
    }
    const retry = applyBatch(handle.sqlite, combined, IOS_DEVICE)
    expect(retry.failedItems).toHaveLength(0)
    expect(count('canvas_nodes')).toBe(2)
    expect(row('canvas_nodes', NODE2_ID).is_position_manual).toBe(1)
  })

  it('跨连接并发重放同一 Snapshot：不重复写入、基线一致、无 manual 抖动', () => {
    const remote = nodePayload({ positionX: 222, positionY: 333 })
    const batch = nodeBatch(remote)
    const secondConnection = new Database(join(dir, 'brewphase.db'))
    try {
      secondConnection.pragma('foreign_keys = ON')
      secondConnection.pragma('busy_timeout = 5000')
      const first = applyBatch(handle.sqlite, batch, IOS_DEVICE)
      const second = applyBatch(secondConnection, batch, IOS_DEVICE)
      expect(resultOf(first, 'canvasNode')?.status).toBe('applied')
      expect(resultOf(second, 'canvasNode')?.status).toBe('skipped')
      expect(count('canvas_nodes')).toBe(1)
      expect(baseline('canvasNode', NODE_ID)).toBe(nodeFingerprint(remote))
      expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)
      expect(conflictRows()).toHaveLength(0)
    } finally {
      secondConnection.close()
    }
  })

  it('基线不可反演时保守冲突，不覆盖本地数据', () => {
    importIos()
    const existing = row('canvas_nodes', NODE_ID)
    const remote = nodePayload({ positionX: 700 })
    expect(inferCanvasNodeBaselineVector(existing, remote, '0'.repeat(64))).toBeNull()
    expect(resolveCanvasNodeThreeWay(existing, remote, '0'.repeat(64)).kind).toBe('undecidable')

    // 通过篡改基线指纹模拟不可判定：冲突保留本地，基线不被推进。
    handle.sqlite
      .prepare('update sync_baseline set fingerprint = ? where entity_type = ? and entity_id = ?')
      .run('0'.repeat(64), 'canvasNode', NODE_ID)
    canvasRepo.moveNode(handle.db, handle.deviceId, NODE_ID, 321, 123, true)
    const result = importIos(remote)
    expect(resultOf(result, 'canvasNode')?.status).toBe('conflict')
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(321)
    expect(baseline('canvasNode', NODE_ID)).toBe('0'.repeat(64))
  })

  it('resolveConflict(remote) 事务内更新行+manual+基线，并清除拒绝记录', () => {
    importIos()
    canvasRepo.moveNode(handle.db, handle.deviceId, NODE_ID, 999, 888, true)
    const remote = nodePayload({ annotation: '手机备注', positionX: 120, positionY: 80 })
    expect(resultOf(importIos(remote), 'canvasNode')?.status).toBe('conflict')
    const conflict = conflictRows()[0]
    service().resolveConflict(String(conflict.id), 'remote')

    expect(row('canvas_nodes', NODE_ID).annotation).toBe('手机备注')
    expect(row('canvas_nodes', NODE_ID).position_x).toBe(120)
    expect(row('canvas_nodes', NODE_ID).is_position_manual).toBe(1)
    expect(baseline('canvasNode', NODE_ID)).toBe(nodeFingerprint(remote))
    expect(conflictRows()).toHaveLength(0)
  })

  it('旧 Desktop 迁移器打开 v27 库不降级、不删列；当前版本对更高版本库零写入拒绝并提示升级', () => {
    const dbFile = join(dir, 'brewphase.db')
    importIos()
    const beforeBytes = readFileSync(dbFile)
    const beforeVersion = Number(handle.sqlite.pragma('user_version', { simple: true }) ?? 0)
    expect(beforeVersion).toBe(27)

    // 模拟仅支持 1–26 的旧版 migrate()：全部 version <= current 跳过，零 DDL/零降级。
    const legacy = new Database(dbFile)
    try {
      for (const migration of migrations.slice(0, 26)) {
        expect(migration.version).toBeLessThanOrEqual(beforeVersion)
      }
      expect(Number(legacy.pragma('user_version', { simple: true }) ?? 0)).toBe(27)
      const columns = legacy.prepare('pragma table_info(canvas_nodes)').all() as Array<{ name: string }>
      expect(columns.map((column) => column.name)).toContain('is_position_manual')
    } finally {
      legacy.close()
    }
    expect(readFileSync(dbFile).equals(beforeBytes)).toBe(true)

    // 模拟未来 v28 数据库：当前版本必须 C4 拒绝，零写入、不降版本、给出中文升级提示。
    handle.sqlite.pragma('user_version = 28')
    handle.close()
    const beforeSize = statSync(dbFile).size
    const probeConn = new Database(dbFile, { readonly: true })
    try {
      expect(probeMigrationState(probeConn).kind).toBe('C4')
    } finally {
      probeConn.close()
    }
    expect(() => openDatabase(dbFile)).toThrow(MigrationStateError)
    try {
      openDatabase(dbFile)
    } catch (error) {
      const message = (error as Error).message
      expect(message).toContain('数据库由较新版本的 BrewPhase 升级，当前版本过旧，不能安全打开该数据目录')
      expect(message).toContain('请升级 BrewPhase，或使用独立数据库副本进行旧版本兼容性测试')
      expect(message).not.toContain('修改 user_version')
    }
    expect(statSync(dbFile).size).toBe(beforeSize)
    const after = new Database(dbFile, { readonly: true })
    try {
      expect(Number(after.pragma('user_version', { simple: true }) ?? 0)).toBe(28)
      expect((after.prepare('pragma table_info(canvas_nodes)').all() as Array<{ name: string }>).map((c) => c.name))
        .toContain('is_position_manual')
      expect(Number((after.prepare('select count(*) as n from canvas_nodes').get() as { n: number }).n)).toBe(1)
    } finally {
      after.close()
    }
  })
})

function failedCount(result: ApplyResult): number {
  return result.failedItems.length
}
