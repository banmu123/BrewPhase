import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { SyncTlsIdentity } from './tls-identity'
import type { Database } from 'better-sqlite3'
import { NonceStore, sha256, verifyRequest } from './auth'
import { PairingService } from './pairing-service'
import { applyBatch, type ApplyResult, type SyncBatch } from './snapshot-importer'
import {
  readCoffeeLogChanges,
  validatePullParams
} from './coffee-log-changes'
import { wipeSyncedData } from './wipe'
import { isSafeMediaName } from '../media/store'
import {
  checkManifest,
  finalizeMedia,
  receivedBytes,
  writeChunk,
  CHUNK_SIZE,
  type MediaManifestEntry
} from './media-transfer'

/**
 * 局域网同步服务（HTTP，沿用 BrewPing 已验证的安全模型）。
 *
 * - 只在用户启用同步时启动；stop 后句柄全部释放。
 * - 请求体限幅：JSON 批 8MB、媒体块 256KB，超限直接 413。
 * - 路由面固定：status / pair / unpair / sync manifest / sync apply / media 三件套。
 *   不存在任何「远程下发 SQL」或命令执行面。
 * - **TLS（协议 v2）**：只监听 HTTPS（自签 ECDSA 证书），证书指纹经配对
 *   二维码交付给 iOS 做 SPKI pinning；指纹不匹配的连接在 TLS 层拒绝，
 *   **不存在明文回退**。TLS 之上保留一次性配对码 + 每设备独立 token +
 *   时间戳/nonce/HMAC（纵深防御：应用层重放防护不依赖 TLS 信任）。
 */

import { SYNC_PROTOCOL_VERSION } from '../../shared/contracts/version'
const MAX_JSON_BODY = 8 * 1024 * 1024
const MAX_CHUNK_BODY = CHUNK_SIZE + 64 * 1024

/** 探测一个当前空闲的端口（绑定 0 由 OS 分配后释放）。 */
function probeFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('no free port'))))
    })
    server.on('error', reject)
  })
}

export type BindFailure = {
  address: string
  reason: string
}

/** 同一地址可能在不同候选端口上各失败一次，只保留最后一次原因。 */
function dedupeFailures(failures: BindFailure[]): BindFailure[] {
  const byAddress = new Map<string, string>()
  for (const failure of failures) byAddress.set(failure.address, failure.reason)
  return [...byAddress.entries()].map(([address, reason]) => ({ address, reason }))
}

/** 给用户/日志看的一句话；逐地址明细保留在 failedAddresses。 */
function summariseStartError(failures: BindFailure[]): string {
  if (failures.length === 0) return '同步服务无法绑定任何局域网地址'
  const detail = failures.map((item) => `${item.address}（${item.reason}）`).join('；')
  return `同步服务无法绑定任何局域网地址：${detail}`
}

export type SyncServerState = {
  running: boolean
  port: number | null
  /** 实际监听成功的地址（不是「尝试过」的地址）。 */
  addresses: string[]
  /** 本次启动绑定失败的地址与原因；全部成功时为空。 */
  failedAddresses: BindFailure[]
  /** 启动失败时的可诊断原因；正常运行为 null。 */
  startError: string | null
}

export class SyncServer {
  /** 实际在监听的实例与它绑定的地址（成对保存，避免地址列表与实际句柄错位）。 */
  private entries: Array<{ server: HttpsServer; address: string }> = []
  private readonly pairing = new PairingService()
  private readonly nonces = new NonceStore()
  private activePort: number | null = null
  private lastFailures: BindFailure[] = []
  private lastStartError: string | null = null

  constructor(
    private readonly sqlite: Database,
    private readonly desktopDeviceId: string,
    private readonly desktopDeviceName: string,
    private readonly onChanged: () => void,
    /**
     * `applyBatch()` 已经提交（事务结束）之后回调，用于安排本地元数据补全。
     * **绝不能**在事务里发起网络请求——这里只是同步入队。
     */
    private readonly onApplied: ((outcome: ApplyResult) => void) | undefined,
    /** TLS 证书身份（协议 v2）：服务端只监听 HTTPS，无明文回退。 */
    private readonly tls: SyncTlsIdentity
  ) {}

  pairingPayload(): { code: string; expiresAt: number } {
    return this.pairing.issue()
  }

  /**
   * 启动监听。
   *
   * 关键契约（2026-12-01 修复）：**多网卡互不拖累**。只要有一个地址在同一个
   * 端口上监听成功，服务就算运行；其余地址的失败原因如实记在
   * `failedAddresses` 里。以前任一网卡失败会让整个服务起不来——一块 Docker
   * 或 VPN 网卡就能把 Wi-Fi 一起拖死。
   *
   * 端口仍要求全地址统一（§10）：先试首选端口，失败再探测空闲端口；
   * 每个候选端口只做一次真实绑定尝试，观察到的失败原因累计返回。
   */
  start(addresses: string[], preferredPort: number): Promise<SyncServerState> {
    if (this.entries.length > 0) return Promise.resolve(this.stateFor())
    const targets = [...new Set(addresses.filter((address) => address.trim().length > 0))]
    if (targets.length === 0) {
      this.lastStartError = '没有可绑定的局域网地址'
      return Promise.reject(new Error(this.lastStartError))
    }
    type Attempt = { kind: 'fixed'; port: number } | { kind: 'probe' }
    const attempts: Attempt[] = []
    if (preferredPort > 0) attempts.push({ kind: 'fixed', port: preferredPort })
    for (let index = 0; index < 5; index += 1) attempts.push({ kind: 'probe' })

    const attemptStart = async (): Promise<SyncServerState> => {
      let lastError: Error | null = null
      const failureHistory: BindFailure[] = []
      for (const attempt of attempts) {
        const port = attempt.kind === 'fixed' ? attempt.port : await probeFreePort()
        try {
          const { entries, actualPort, failures } = await this.bindAll(port, targets)
          this.entries = entries
          this.activePort = actualPort
          this.lastFailures = failures
          this.lastStartError = null
          this.onChanged()
          return this.stateFor()
        } catch (error) {
          lastError = error as Error
          failureHistory.push(...this.lastFailures)
        }
      }
      this.lastFailures = failureHistory.length > 0
        ? dedupeFailures(failureHistory)
        : targets.map((address) => ({ address, reason: lastError?.message ?? '绑定失败' }))
      this.lastStartError = summariseStartError(this.lastFailures)
      throw new Error(this.lastStartError)
    }
    return attemptStart()
  }

  /**
   * 把地址绑到同一个端口，**允许部分成功**。
   *
   * - 每台实例独立结算：成功进 `entries`，失败进 `failures`，互不影响；
   * - 至少一台成功就 resolve；一台都没有才 reject（带逐地址原因）；
   * - 端口以第一台成功的实际端口为准，端口不一致的实例关闭（正常不会发生，
   *   `port === 0` 的极端调用下才会，宁可少一台也不给手机发错端口）；
   * - 超时、错误、全部失败三种路径都释放已创建的句柄，不留半启动状态。
   */
  private bindAll(
    port: number,
    targets: string[]
  ): Promise<{
    entries: Array<{ server: HttpsServer; address: string }>
    actualPort: number
    failures: BindFailure[]
  }> {
    return new Promise((resolve, reject) => {
      const entries: Array<{ server: HttpsServer; address: string }> = []
      const failures: BindFailure[] = []
      let pending = targets.length
      let settled = false

      const settleIfDone = (): void => {
        pending -= 1
        if (pending > 0 || settled) return
        settled = true
        if (entries.length === 0) {
          this.lastFailures = failures
          reject(new Error(summariseStartError(failures)))
          return
        }
        // 统一端口：以第一台的实际端口为准。
        const first = entries[0]!.server.address()
        const actualPort = typeof first === 'object' && first ? first.port : port
        const consistent: Array<{ server: HttpsServer; address: string }> = []
        for (const entry of entries) {
          const address = entry.server.address()
          const entryPort = typeof address === 'object' && address ? address.port : actualPort
          if (entryPort === actualPort) {
            consistent.push(entry)
          } else {
            entry.server.close()
            failures.push({ address: entry.address, reason: `端口不一致（${entryPort} ≠ ${actualPort}）` })
          }
        }
        resolve({ entries: consistent, actualPort, failures })
      }

      for (const address of targets) {
        const server = createHttpsServer(
          { key: this.tls.keyPem, cert: this.tls.certPem },
          (request, response) => {
            void this.handle(request, response)
          }
        )
        let finished = false
        const timer = setTimeout(() => {
          if (finished) return
          finished = true
          failures.push({ address, reason: `绑定 ${port} 超时` })
          try {
            server.close()
          } catch {
            // 未进入监听状态的 close 会报 ERR_SERVER_NOT_RUNNING，忽略。
          }
          settleIfDone()
        }, 2500)

        server.once('error', (error: NodeJS.ErrnoException) => {
          if (finished) return
          finished = true
          clearTimeout(timer)
          failures.push({ address, reason: error.code ? `${error.code}: ${error.message}` : error.message })
          try {
            server.close()
          } catch {
            // 同上：没监听成功的实例不需要（也无法）优雅关闭。
          }
          settleIfDone()
        })

        server.listen(port, address, () => {
          if (finished) {
            // 超时后才成功的实例：立刻关掉，不纳入本次结果。
            server.close()
            return
          }
          finished = true
          clearTimeout(timer)
          entries.push({ server, address })
          settleIfDone()
        })
      }
    })
  }

  stop(): void {
    for (const entry of this.entries) entry.server.close()
    this.entries = []
    this.activePort = null
    // 主动停止不是失败：残留的失败原因不能在关闭后继续显示给用户。
    this.lastFailures = []
    this.lastStartError = null
    this.onChanged()
  }

  stateFor(): SyncServerState {
    return {
      running: this.entries.length > 0,
      port: this.activePort,
      addresses: this.entries.map((entry) => entry.address),
      failedAddresses: this.lastFailures,
      startError: this.lastStartError
    }
  }

  /** 证书指纹（hex）：配对二维码交付给 iOS 做配对前校验。 */
  tlsFingerprint(): string {
    return this.tls.fingerprintHex
  }

  /** 证书 PEM：iOS 配对后存 Keychain 作为唯一信任锚（SecTrustSetAnchorCertificates）。 */
  tlsCertPem(): string {
    return this.tls.certPem
  }

  // MARK: - 路由

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? '/', 'http://local')
      const route = `${request.method} ${url.pathname}`
      const source = request.socket.remoteAddress ?? null

      if (route === 'GET /api/status') {
        return this.json(response, 200, {
          service: 'brewphase-sync',
          protocolVersion: SYNC_PROTOCOL_VERSION,
          tls: true
        })
      }

      if (route === 'POST /api/pair') {
        const bodyResult = await this.readBody(request, MAX_JSON_BODY)
        if (!bodyResult.ok) return this.json(response, bodyResult.status, { error: bodyResult.error })
        // 字段名与 iOS 客户端、QR 深链对齐（协议真相见 docs/SYNC_PROTOCOL.md §1）：
        // `pairingCode` 是主字段；`code` 仅作为旧客户端兜底。
        const payload = JSON.parse(bodyResult.body.toString('utf8') || '{}') as {
          pairingCode?: string
          code?: string
          deviceName?: string
        }
        const outcome = this.pairing.exchange(
          String(payload.pairingCode ?? payload.code ?? ''),
          source,
          String(payload.deviceName ?? ''),
          this.sqlite
        )
        if (!outcome.ok) return this.json(response, outcome.status, { error: outcome.error })
        this.onChanged()
        return this.json(response, 200, {
          token: outcome.token,
          deviceId: outcome.deviceId,
          desktopDeviceId: this.desktopDeviceId,
          desktopDeviceName: this.desktopDeviceName,
          protocolVersion: SYNC_PROTOCOL_VERSION
        })
      }

      // 解除配对（撤销这台设备的授权）。放在通用 authorize 之前：
      // 请求重试时 token 已经撤销，仍要能拿到 200（幂等），而不是 401。
      if (route === 'POST /api/unpair') {
        const bodyResult = await this.readBody(request, 64 * 1024)
        if (!bodyResult.ok) return this.json(response, bodyResult.status, { error: bodyResult.error })
        const header = (request.headers.authorization ?? '').trim()
        const rawToken = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : ''
        if (!rawToken) return this.json(response, 401, { error: 'unauthorized' })
        const row = this.sqlite
          .prepare('select id, revoked_at from devices where token_hash = ?')
          .get(sha256(rawToken)) as { id: string; revoked_at: number | null } | undefined
        if (!row) return this.json(response, 401, { error: 'unauthorized' })
        if (row.revoked_at !== null) {
          // 已经撤销过：重试（例如上次响应丢了）不该报错。
          return this.json(response, 200, { revoked: true, already: true })
        }
        const auth = this.verifyWrite(request, rawToken, bodyResult.body)
        if (!auth.ok) return this.json(response, auth.status, { error: auth.error })
        this.sqlite.prepare('update devices set revoked_at = ? where id = ?').run(Date.now(), row.id)
        this.onChanged()
        return this.json(response, 200, { revoked: true })
      }

      // 以下全部要求已配对设备。
      const device = this.authorize(request)
      if (!device) {
        return this.json(response, 401, { error: 'unauthorized' })
      }

      if (route === 'GET /api/sync/manifest') {
        // iOS 只用它做连通性/版本探针（结果整个丢弃），不给逐表 COUNT。
        // capabilities 是可选扩展：旧 iOS 客户端解码时忽略未知字段，主版本不变。
        this.touchDevice(device.id)
        return this.json(response, 200, {
          protocolVersion: SYNC_PROTOCOL_VERSION,
          desktopDeviceId: this.desktopDeviceId,
          capabilities: { coffeeLogPull: true }
        })
      }

      if (route === 'GET /api/sync/changes') {
        // Desktop → iOS 的可选拉取能力：只返回 coffeeLog，协议主版本仍为 v2。
        // GET 读路径沿用 Bearer 鉴权（§2：读仅 Bearer），无需 HMAC 写签名。
        const params = validatePullParams(
          url.searchParams.get('since'),
          url.searchParams.get('limit')
        )
        if (!params.ok) return this.json(response, 400, { error: params.error })
        const outcome = readCoffeeLogChanges(this.sqlite, params)
        this.touchDevice(device.id)
        return this.json(response, 200, outcome)
      }

      if (route === 'POST /api/sync/apply') {
        const bodyResult = await this.readBody(request, MAX_JSON_BODY)
        if (!bodyResult.ok) return this.json(response, bodyResult.status, { error: bodyResult.error })
        const auth = this.verifyWrite(request, device.token ?? '', bodyResult.body)
        if (!auth.ok) return this.json(response, auth.status, { error: auth.error })
        const batch = JSON.parse(bodyResult.body.toString('utf8')) as SyncBatch
        const outcome = applyBatch(this.sqlite, batch, device.id)
        if (outcome.failedItems.length > 0) {
          // 排障取证：真机同步失败时把请求体前段与失败原因打进主进程日志。
          console.error(
            `[sync] apply ${outcome.failedItems.length} failed; body head: ${bodyResult.body.toString('utf8').slice(0, 600)}`
          )
        }
        this.touchDevice(device.id, true)
        this.onChanged()
        // 事务已提交：把新建 / URL 变更的链接交给后台队列（不阻塞本次响应）
        try {
          this.onApplied?.(outcome)
        } catch (error) {
          console.error('[sync] metadata scheduling failed', error)
        }
        return this.json(response, 200, outcome)
      }

      if (route === 'POST /api/sync/wipe') {
        const bodyResult = await this.readBody(request, 64 * 1024)
        if (!bodyResult.ok) return this.json(response, bodyResult.status, { error: bodyResult.error })
        const auth = this.verifyWrite(request, device.token ?? '', bodyResult.body)
        if (!auth.ok) return this.json(response, auth.status, { error: auth.error })
        // 显式确认串：清空不可逆，空 body 或手滑的请求绝不能删数据。
        const payload = JSON.parse(bodyResult.body.toString('utf8') || '{}') as { confirm?: string }
        if (payload.confirm !== 'DELETE_SYNCED_CONTENT') {
          return this.json(response, 400, { error: 'confirm required' })
        }
        const outcome = await wipeSyncedData(this.sqlite)
        this.onChanged()
        return this.json(response, 200, outcome)
      }

      if (route === 'POST /api/sync/media/manifest') {
        const bodyResult = await this.readBody(request, MAX_JSON_BODY)
        if (!bodyResult.ok) return this.json(response, bodyResult.status, { error: bodyResult.error })
        const auth = this.verifyWrite(request, device.token ?? '', bodyResult.body)
        if (!auth.ok) return this.json(response, auth.status, { error: auth.error })
        const entries = JSON.parse(bodyResult.body.toString('utf8')).media as MediaManifestEntry[]
        const outcome = await checkManifest(Array.isArray(entries) ? entries : [])
        return this.json(response, 200, outcome)
      }

      if (route === 'POST /api/sync/media/chunk') {
        const name = String(url.searchParams.get('name') ?? '')
        const offset = Number(url.searchParams.get('offset') ?? '-1')
        const bodyResult = await this.readBody(request, MAX_CHUNK_BODY)
        if (!bodyResult.ok) return this.json(response, bodyResult.status, { error: bodyResult.error })
        const auth = this.verifyWrite(request, device.token ?? '', bodyResult.body)
        if (!auth.ok) return this.json(response, auth.status, { error: auth.error })
        const outcome = await writeChunk(name, offset, bodyResult.body)
        if (!outcome.ok) return this.json(response, 400, { error: outcome.reason })
        return this.json(response, 200, { received: outcome.received, chunkSize: CHUNK_SIZE })
      }

      if (route === 'POST /api/sync/media/finalize') {
        const bodyResult = await this.readBody(request, 64 * 1024)
        if (!bodyResult.ok) return this.json(response, bodyResult.status, { error: bodyResult.error })
        const auth = this.verifyWrite(request, device.token ?? '', bodyResult.body)
        if (!auth.ok) return this.json(response, auth.status, { error: auth.error })
        const payload = JSON.parse(bodyResult.body.toString('utf8')) as {
          name?: string
          sha256?: string
          byteSize?: number
        }
        const outcome = await finalizeMedia(
          String(payload.name ?? ''),
          String(payload.sha256 ?? ''),
          Number(payload.byteSize ?? 0)
        )
        if (!outcome.ok) return this.json(response, 400, { error: outcome.reason })
        this.onChanged()
        return this.json(response, 200, { stored: payload.name })
      }

      if (route === 'GET /api/sync/media/offset') {
        const name = String(url.searchParams.get('name') ?? '')
        // 文件名先过白名单再进路径计算（防 query 参数路径穿越）。
        if (!isSafeMediaName(name)) return this.json(response, 400, { error: 'unsafe media name' })
        return this.json(response, 200, { received: await receivedBytes(name) })
      }

      return this.json(response, 404, { error: 'not found' })
    } catch (error) {
      return this.json(response, 500, { error: (error as Error).message })
    }
  }

  // MARK: - 鉴权与工具

  private authorize(request: IncomingMessage): { id: string; token: string | null } | null {
    const header = (request.headers.authorization ?? '').trim()
    if (!header.toLowerCase().startsWith('bearer ')) return null
    const token = header.slice(7).trim()
    if (!token) return null
    const row = this.sqlite
      .prepare('select id, token_hash, revoked_at from devices where token_hash = ?')
      .get(sha256(token)) as { id: string; token_hash: string; revoked_at: number | null } | undefined
    if (!row || row.revoked_at !== null) return null
    // verifyRequest 需要明文 token 做恒定时间比较；这里从请求头取回。
    return { id: row.id, token }
  }

  /** 写请求验签：必须拿**真实 body** 计算 HMAC（签名覆盖 body 哈希）。 */
  private verifyWrite(
    request: IncomingMessage,
    token: string,
    body: Buffer
  ): { ok: true } | { ok: false; status: number; error: string } {
    const result = verifyRequest(
      {
        method: request.method ?? 'GET',
        token: request.headers.authorization?.slice(7).trim() ?? null,
        timestamp: (request.headers['x-bp-timestamp'] as string | undefined) ?? null,
        nonce: (request.headers['x-bp-nonce'] as string | undefined) ?? null,
        signature: (request.headers['x-bp-signature'] as string | undefined) ?? null,
        body,
        nonceStore: this.nonces
      },
      token
    )
    return result.ok ? { ok: true } : { ok: false, status: result.status, error: result.error }
  }

  private readBody(
    request: IncomingMessage,
    limit: number
  ): Promise<{ ok: true; body: Buffer } | { ok: false; status: number; error: string }> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = []
      let size = 0
      request.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > limit) {
          resolve({ ok: false, status: 413, error: 'payload too large' })
          request.destroy()
          return
        }
        chunks.push(chunk)
      })
      request.on('end', () => resolve({ ok: true, body: Buffer.concat(chunks) }))
      request.on('error', () => resolve({ ok: false, status: 400, error: 'read error' }))
    })
  }

  private touchDevice(id: string, synced = false): void {
    if (synced) {
      this.sqlite.prepare('update devices set last_seen_at = ?, last_sync_at = ? where id = ?').run(
        Date.now(), Date.now(), id
      )
      return
    }
    this.sqlite.prepare('update devices set last_seen_at = ? where id = ?').run(Date.now(), id)
  }

  private json(response: ServerResponse, status: number, payload: unknown): void {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(payload))
  }
}
