import { hostname } from 'node:os'
import QRCode from 'qrcode'
import type { Database } from 'better-sqlite3'
import { SyncServer } from './server'
import { loadOrCreateIdentity, type SyncTlsIdentity } from './tls-identity'
import { isUsableLanAddress, lanAddresses } from './network-address'
import { wipeSyncedData } from './wipe'
import {
  canvasNodePositionChanged,
  filterKnownColumns,
  localFingerprint as fingerprintOf,
  setBaseline,
  TABLE_FOR_ENTITY,
  toColumns,
  updateRow,
  type EntityType
} from './snapshot-importer'
import { SYNC_PROTOCOL_VERSION } from '../../shared/contracts/version'
import type { SyncConflictItem, SyncStatus, WipeResult } from '../../shared/contracts'

/**
 * 同步服务门面：Electron Main 进程持有，renderer 只能通过白名单 IPC 触达。
 *
 * 状态持久化在 `local_state`：sync.enabled / sync.desktopDeviceId。
 * 服务端口首选 47821，被占时由 server 自动回落并回填实际端口。
 * Bonjour 增强后置：二维码携带 host 直连信息（见 BREWPING_REUSE_AUDIT.md §1.3）。
 */

export const SYNC_PORT = 47821

type Row = Record<string, unknown>

export class SyncService {
  private server: SyncServer | null = null
  private pairing: { qrText: string; qrDataUrl: string; expiresAt: number } | null = null
  private readonly desktopDeviceId: string
  private readonly desktopDeviceName: string

  private readonly tls: SyncTlsIdentity
  /** 最近一次启动失败的可诊断原因；成功启动后清空。 */
  private startError: string | null = null

  constructor(
    private readonly sqlite: Database,
    private readonly onEvent: (event: { type: string }) => void,
    /** 同步落库之后的本地元数据调度（见 index.ts 的 ResolveQueue） */
    private readonly onApplied: ((outcome: import('./snapshot-importer').ApplyResult) => void) | undefined,
    /** 证书身份目录（userData）：sync-cert.pem / sync-key.pem 的持久化位置 */
    private readonly tlsDataDir: string,
    /**
     * 地址来源，默认读真实网卡。测试注入假地址以复现「部分网卡失败」
     * 与「Wi-Fi 切换」；生产路径永远是 `lanAddresses`。
     */
    private readonly addressProvider: () => string[] = lanAddresses
  ) {
    this.desktopDeviceId = this.loadOrCreateDesktopDeviceId()
    this.desktopDeviceName = `BrewPhase · ${hostname()}`
    this.tls = loadOrCreateIdentity(tlsDataDir)
  }

  private loadOrCreateDesktopDeviceId(): string {
    const existing = this.sqlite
      .prepare("select value from local_state where key = 'sync.desktopDeviceId'")
      .get() as { value: string } | undefined
    if (existing) return existing.value
    const id = `bp_desk_${Math.random().toString(36).slice(2, 10)}`
    this.sqlite
      .prepare("insert or replace into local_state (key, value) values ('sync.desktopDeviceId', ?)")
      .run(id)
    return id
  }

  private get enabled(): boolean {
    const row = this.sqlite
      .prepare("select value from local_state where key = 'sync.enabled'")
      .get() as { value: string } | undefined
    return row?.value === '1'
  }

  private setEnabled(value: boolean): void {
    this.sqlite
      .prepare("insert or replace into local_state (key, value) values ('sync.enabled', ?)")
      .run(value ? '1' : '0')
  }

  /** 启动应用时调用：按持久化的开关恢复服务。 */
  async restore(): Promise<void> {
    if (this.enabled) await this.enable()
  }

  async enable(enabled = true): Promise<SyncStatus> {
    if (!enabled) return this.disable()
    this.setEnabled(true)
    this.startError = null
    if (!this.server) {
      this.server = new SyncServer(
        this.sqlite,
        this.desktopDeviceId,
        this.desktopDeviceName,
        () => this.onEvent({ type: 'state-changed' }),
        this.onApplied,
        this.tls
      )
    }
    await this.startServer()
    return this.status()
  }

  async disable(): Promise<SyncStatus> {
    this.setEnabled(false)
    this.server?.stop()
    this.server = null
    this.pairing = null
    this.startError = null
    this.onEvent({ type: 'state-changed' })
    return this.status()
  }

  /** 用当前网卡地址启动；失败**不再吞掉**，原因进 `startError` 与状态。 */
  private async startServer(): Promise<void> {
    if (!this.server) return
    try {
      await this.server.start(this.addressProvider(), SYNC_PORT)
      this.startError = null
    } catch (error) {
      this.startError = (error as Error).message
      this.onEvent({ type: 'state-changed' })
    }
  }

  /**
   * 网络地址变化后的自愈：当前网卡集合与「实际监听集合」不一致时安全重绑。
   *
   * 只在**确实变化**时重启，避免每次生成二维码都抖动；重启会换一份
   * `PairingService`，旧配对码随之作废（一次性语义不变）。
   */
  private async refreshBindingIfNeeded(): Promise<void> {
    if (!this.server) return
    const state = this.server.stateFor()
    const desired = [...new Set(this.addressProvider().filter(isUsableLanAddress))]
    const bound = new Set(state.addresses)
    const sameSet = desired.length === bound.size && desired.every((address) => bound.has(address))
    if (state.running && sameSet) return
    this.server.stop()
    await this.startServer()
  }

  /** 当前真实可发给手机的地址：既在监听集合里，也仍是本机当前网卡地址。 */
  private currentReachableAddresses(): string[] {
    const state = this.server?.stateFor()
    if (!state || !state.running) return []
    const bound = new Set(state.addresses)
    // 顺序沿用地址源的优先级（生产 = 网卡排序），只保留「当前存在且实际监听」
    // 的交集——旧地址既不在 bound 里、也不在当前地址源里，自然被剔除。
    return [...new Set(this.addressProvider().filter(isUsableLanAddress))]
      .filter((address) => bound.has(address))
  }

  private requireServer(): SyncServer {
    if (!this.server || !this.server.stateFor().running) {
      throw new Error(this.startError ?? '同步服务未运行')
    }
    return this.server
  }

  /** 连接手机：生成配对码 + 二维码（brewphase://pair 深链 + PNG dataURL）。 */
  async startPairing(): Promise<SyncStatus> {
    // 二维码必须基于**当前真实监听**的地址：Wi-Fi 切换 / 睡眠恢复后旧地址
    // 可能已经失效，先自愈再出码。
    await this.refreshBindingIfNeeded()
    const server = this.requireServer()
    const state = server.stateFor()
    const addresses = this.currentReachableAddresses()
    if (addresses.length === 0) {
      throw new Error(
        this.startError
          ?? '未检测到可用的局域网地址：请确认这台 Mac 已连接 Wi-Fi 或网线，然后重新点「连接新手机」。'
      )
    }
    const { code, expiresAt } = server.pairingPayload()
    const params = new URLSearchParams({
      host: addresses[0],
      hosts: addresses.join(','),
      port: String(state.port ?? SYNC_PORT),
      deviceId: this.desktopDeviceId,
      deviceName: this.desktopDeviceName,
      pairingCode: code,
      protocolVersion: String(SYNC_PROTOCOL_VERSION),
      // TLS 证书指纹（hex）：iOS 扫码后存 Keychain，并对每次连接做 SPKI
      // pinning——二维码是「面对面」的带外信任通道。
      certFingerprint: this.tls.fingerprintHex,
      expiresAt: String(expiresAt)
    })
    const qrText = `brewphase://pair?${params.toString()}`
    const qrDataUrl = await QRCode.toDataURL(qrText, {
      width: 320,
      margin: 1,
      color: { dark: '#2a211a', light: '#ffffff' }
    })
    this.pairing = { qrText, qrDataUrl, expiresAt }
    return this.status()
  }

  async revokeDevice(id: string): Promise<SyncStatus> {
    this.sqlite.prepare('update devices set revoked_at = ? where id = ?').run(Date.now(), id)
    this.onEvent({ type: 'state-changed' })
    return this.status()
  }

  /**
   * 清空同步内容（记录 / 标签 / 画布 / 媒体，含全部咖啡数据）。
   *
   * 撤销配对时按用户选择调用。清完广播一次状态变化：打开的 Records / Coffee
   * 页面都会自己刷新成空列表。
   */
  async wipeSyncedContent(): Promise<WipeResult> {
    const result = await wipeSyncedData(this.sqlite)
    this.onEvent({ type: 'state-changed' })
    return result
  }

  /** 冲突列表（含摘要与操作类型），供设置页展示。 */
  conflicts(): Array<SyncConflictItem> {
    const rows = this.sqlite
      .prepare('select * from sync_conflicts order by created_at desc limit 100')
      .all() as Array<Row>
    return rows.map((row) => ({
      id: String(row.id),
      entityType: String(row.entity_type),
      entityId: String(row.entity_id),
      localFingerprint: String(row.local_fingerprint),
      remoteFingerprint: String(row.remote_fingerprint),
      remoteOperation: String(row.remote_operation ?? 'upsert') === 'delete' ? 'delete' : 'upsert',
      createdAt: Number(row.created_at),
      remoteSummary:
        String(row.remote_operation ?? 'upsert') === 'delete'
          ? '(手机端删除了这条记录)'
          : summarize(row.remote_payload as string)
    }))
  }

  /**
   * 冲突裁决：`local` 删除冲突记录并把本地版本记为新基线（手机下次同步会
   * 收到冲突/重发）；`remote` 接受手机版本。删除冲突的 `remote` 意味着
   * **删除电脑端这条记录**并清基线（§6.3）。
   */
  resolveConflict(id: string, resolution: 'local' | 'remote'): SyncStatus {
    const row = this.sqlite
      .prepare('select * from sync_conflicts where id = ?')
      .get(id) as Row | undefined
    if (!row) return this.status()

    const entityType = String(row.entity_type) as EntityType
    const entityId = String(row.entity_id)
    const isDelete = String(row.remote_operation ?? 'upsert') === 'delete'

    if (resolution === 'remote') {
      if (isDelete) {
        const name = TABLE_FOR_ENTITY[entityType]
        if (name) {
          this.sqlite.prepare(`delete from ${name} where id = ?`).run(entityId)
          this.sqlite
            .prepare('delete from sync_baseline where entity_type = ? and entity_id = ?')
            .run(entityType, entityId)
        }
      } else {
        const payload = JSON.parse(String(row.remote_payload)) as Record<string, unknown>
        this.applySingle(entityType, entityId, payload)
      }
      // 接受手机版本：撤销该实体旧的「保留电脑版本」拒绝记录。
      this.sqlite
        .prepare('delete from sync_rejected where entity_type = ? and entity_id = ?')
        .run(entityType, entityId)
    } else {
      // 持久化「保留电脑版本」：记下被拒的远端指纹（§7），**不改写基线**——
      // 基线保持原值，iOS 端相同内容再推被 rejected skipped（其基线自行收敛），
      // 远端真实变化（新指纹）时重新进入合并（可能产生新冲突，绝不静默覆盖）。
      this.sqlite
        .prepare(
          `insert into sync_rejected (entity_type, entity_id, fingerprint, decided_at)
           values (?, ?, ?, ?)
           on conflict (entity_type, entity_id, fingerprint) do update set decided_at = excluded.decided_at`
        )
        .run(String(row.entity_type), String(row.entity_id), String(row.remote_fingerprint), Date.now())
    }
    this.sqlite.prepare('delete from sync_conflicts where id = ?').run(id)
    this.onEvent({ type: 'state-changed' })
    return this.status()
  }

  /**
   * 冲突裁决「接受手机版本」的单条应用（§18）：
   * - canvasNode：仅当 payload 坐标相对当前行变化时写 `is_position_manual=1`；
   *   仅 annotation/width/height/zIndex 变化保留原 manual 值；
   * - 其余实体保持既有语义；
   * - 行更新与基线推进在同一事务内。
   */
  private applySingle(entityType: EntityType, id: string, payload: Record<string, unknown>): void {
    const name = TABLE_FOR_ENTITY[entityType]
    if (!name) return
    const columns = filterKnownColumns(this.sqlite, name, toColumns(payload))
    this.sqlite.transaction(() => {
      if (entityType === 'canvasNode') {
        const existing = this.sqlite
          .prepare(`select * from ${name} where id = ?`)
          .get(id) as Row | undefined
        const updateColumns =
          existing && canvasNodePositionChanged(existing, columns)
            ? { ...columns, is_position_manual: 1 }
            : columns
        updateRow(this.sqlite, name, id, updateColumns)
      } else {
        updateRow(this.sqlite, name, id, columns)
      }
      // 接受远端后，本地行内容 === 远端指纹，写基线防再次冲突。
      const row = this.sqlite.prepare(`select * from ${name} where id = ?`).get(id) as Row | undefined
      if (row) {
        const fp = fingerprintOf(entityType, row)
        if (fp) setBaseline(this.sqlite, entityType, id, fp)
      }
    })()
  }

  status(): SyncStatus {
    const devices = (
      this.sqlite
        .prepare('select id, name, paired_at, last_sync_at from devices where revoked_at is null order by paired_at desc')
        .all() as Array<Row>
    ).map((row) => ({
      id: String(row.id),
      name: String(row.name),
      pairedAt: Number(row.paired_at),
      lastSyncAt: row.last_sync_at === null ? null : Number(row.last_sync_at)
    }))
    const conflicts = Number(
      (this.sqlite.prepare('select count(*) as n from sync_conflicts').get() as { n: number }).n
    )
    const state = this.server?.stateFor()
    return {
      enabled: this.enabled,
      running: state?.running ?? false,
      port: state?.port ?? null,
      // 未启动时不要把「候选地址」伪装成「正在监听的地址」。
      addresses: state?.addresses ?? [],
      failedAddresses: state?.failedAddresses ?? [],
      startError: this.startError ?? state?.startError ?? null,
      desktopDeviceId: this.desktopDeviceId,
      desktopDeviceName: this.desktopDeviceName,
      pairing: this.pairing?.expiresAt && this.pairing.expiresAt > Date.now() ? this.pairing : null,
      devices,
      conflicts
    }
  }
}

function summarize(remotePayload: string): string {
  try {
    const payload = JSON.parse(remotePayload) as Record<string, unknown>
    const parts: string[] = []
    for (const key of ['title', 'name', 'method', 'note']) {
      const value = payload[key]
      if (typeof value === 'string' && value.trim().length > 0) {
        parts.push(value.trim().slice(0, 40))
      }
    }
    return parts.join(' · ') || '(无摘要字段)'
  } catch {
    return '(无法解析)'
  }
}
