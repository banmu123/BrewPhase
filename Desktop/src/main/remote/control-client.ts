import type {
  RemoteWriteControlResult,
  RemoteWriteControlSnapshot,
  RemoteWriteControlState
} from '../../shared/contracts/remote-write'

/**
 * P2-B2B-5.3C.1：读取 Cloud 的远程写入控制面状态。
 *
 * 只走已认证的 device_token HTTPS 通道。**任何失败都不返回 disabled**：
 * 网络断、超时、401、字段缺失分别给出结构化原因，界面据此显示 UNKNOWN。
 */

const TIMEOUT_MS = 3_000
const STATES: readonly RemoteWriteControlState[] = ['enabled', 'draining', 'disabled']

function parse(payload: unknown, syncedAtMs: number): RemoteWriteControlSnapshot | null {
  if (typeof payload !== 'object' || payload === null) return null
  const record = payload as Record<string, unknown>
  const status = record.status
  if (typeof status !== 'string' || !STATES.includes(status as RemoteWriteControlState)) return null
  const generation = record.generation
  const outstanding = record.outstanding
  if (typeof generation !== 'number' || !Number.isInteger(generation) || generation < 0) return null
  if (typeof outstanding !== 'number' || !Number.isInteger(outstanding) || outstanding < 0) return null
  return {
    state: status as RemoteWriteControlState,
    generation,
    outstanding,
    activatedAtMs: typeof record.activated_at_ms === 'number' ? record.activated_at_ms : null,
    drainedAtMs: typeof record.drained_at_ms === 'number' ? record.drained_at_ms : null,
    syncedAtMs
  }
}

export async function fetchRemoteWriteControl(
  origin: string,
  deviceToken: string | null
): Promise<RemoteWriteControlResult> {
  if (!origin || !deviceToken) return { ok: false, reason: 'unavailable' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const response = await fetch(`${origin.replace(/\/$/, '')}/device/remote-write/status`, {
      headers: { authorization: `Bearer ${deviceToken}` },
      signal: controller.signal
    })
    if (response.status === 401 || response.status === 403) return { ok: false, reason: 'unauthorized' }
    if (!response.ok) return { ok: false, reason: 'unavailable' }
    const parsed = parse(await response.json().catch(() => null), Date.now())
    // 字段缺失 / 未知状态值一律 malformed：不能把“看不懂”当成“已关闭”。
    return parsed ? { ok: true, control: parsed } : { ok: false, reason: 'malformed' }
  } catch (error) {
    return { ok: false, reason: error instanceof Error && error.name === 'AbortError' ? 'timeout' : 'unavailable' }
  } finally {
    clearTimeout(timer)
  }
}
