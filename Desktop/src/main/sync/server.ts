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

export type SyncServerState = {
  running: boolean
  port: number | null
  addresses: string[]
}

export class SyncServer {
  private servers: HttpsServer[] = []
  private readonly pairing = new PairingService()
  private readonly nonces = new NonceStore()
  private activePort: number | null = null
  private boundAddresses: string[] = []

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

  start(addresses: string[], preferredPort: number): Promise<SyncServerState> {
    if (this.servers.length > 0) return Promise.resolve(this.stateFor())
    // 所有发布地址必须共用**同一个端口**（§10）：多网卡各自回落 listen(0)
    // 会让二维码里的 host/port 组合对不上一部分地址。
    const targets = addresses.filter((address) => address.length > 0)
    if (targets.length === 0) {
      return Promise.reject(new Error('没有可绑定的局域网地址'))
    }
    type Attempt = { kind: 'fixed'; port: number } | { kind: 'probe' }
    const attempts: Attempt[] = [{ kind: 'fixed', port: preferredPort }]
    for (let index = 0; index < 5; index += 1) attempts.push({ kind: 'probe' })

    const attemptStart = async (): Promise<SyncServerState> => {
      let lastError: Error | null = null
      for (const attempt of attempts) {
        const port = attempt.kind === 'fixed' ? attempt.port : await probeFreePort()
        try {
          const { servers, actualPort } = await this.bindAll(port, targets)
          this.servers = servers
          this.activePort = actualPort
          this.boundAddresses = targets
          this.onChanged()
          return this.stateFor()
        } catch (error) {
          lastError = error as Error
        }
      }
      throw lastError ?? new Error('无法绑定同步服务端口')
    }
    return attemptStart()
  }

  /**
   * 把全部地址绑到同一个端口；任何一个失败就整体回滚（不留半启动状态）。
   * 返回实际端口——`preferredPort=0`（OS 分配）场景下 `state.port` 必须是
   * 内核分配的那个端口，而不是 0。
   */
  private bindAll(port: number, targets: string[]): Promise<{ servers: HttpsServer[]; actualPort: number }> {
    return new Promise((resolve, reject) => {
      const opened: HttpsServer[] = []
      let settled = false
      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        for (const server of opened) server.close()
        reject(error)
      }
      const actualPort = (): number => {
        const address = opened[0]?.address()
        return typeof address === 'object' && address ? address.port : port
      }
      targets.forEach((address, index) => {
        const server = createHttpsServer(
          { key: this.tls.keyPem, cert: this.tls.certPem },
          (request, response) => {
            void this.handle(request, response)
          }
        )
        opened.push(server)
        server.on('error', fail)
        server.listen(port, address, () => {
          if (settled) return
          if (opened.every((item) => item.listening)) {
            settled = true
            resolve({ servers: opened, actualPort: actualPort() })
          }
        })
        if (index === targets.length - 1) {
          // 兜底： listen 回调都可能不来（极端系统状态），超时判负。
          setTimeout(() => {
            if (settled) return
            if (opened.every((item) => item.listening)) {
              settled = true
              resolve({ servers: opened, actualPort: actualPort() })
            } else {
              fail(new Error(`部分地址绑定 ${port} 超时`))
            }
          }, 1500)
        }
      })
    })
  }

  stop(): void {
    for (const server of this.servers) server.close()
    this.servers = []
    this.activePort = null
    this.onChanged()
  }

  stateFor(): SyncServerState {
    return {
      running: this.servers.length > 0,
      port: this.activePort,
      addresses: this.boundAddresses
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
