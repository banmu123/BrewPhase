import { networkInterfaces } from 'node:os'

/**
 * 本机真实局域网 IPv4 地址（§3 多 IP 连接能力）：
 * - 排除 loopback 与链路本地（169.254.*）；
 * - **按接口类型排序**：物理网卡（en*）优先，iPhone USB/桥接其次，
 *   VPN（utun/tun/tap）与容器虚拟网卡（docker/veth）排最后——它们通常
 *   不是手机可达的网段；
 * - `0.0.0.0` 只是监听地址，绝不把它当「局域网地址」发给手机。
 *
 * 排序只是**建议顺序**，不是可用性判断：一个地址到底能不能监听，由
 * `SyncServer` 的真实绑定结果决定（网卡名可以骗人，bind 不会）。
 */

export type LanAddressEntry = {
  name: string
  address: string
  /** 小者优先；仅用于排序，不参与可用性判断。 */
  rank: number
}

/** 是否是可展示给手机的局域网地址（排除 loopback / 链路本地 / 空值）。 */
export function isUsableLanAddress(address: string): boolean {
  const value = address.trim()
  if (!value || value === '0.0.0.0') return false
  if (value.startsWith('127.')) return false // 整个 loopback /8 都不发给手机
  if (value.startsWith('169.254.')) return false
  return true
}

/** 带接口名的局域网地址条目（诊断与去重都用它）。 */
export function lanAddressEntries(): LanAddressEntry[] {
  const seen = new Set<string>()
  const entries: LanAddressEntry[] = []
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.internal || address.family !== 'IPv4') continue
      if (!isUsableLanAddress(address.address)) continue
      // 同一 IP 出现在多张网卡上（bridge 常见）只保留优先级最高的那条。
      if (seen.has(address.address)) continue
      seen.add(address.address)
      entries.push({ name, address: address.address, rank: rank(name) })
    }
  }
  return entries.sort((a, b) => a.rank - b.rank)
}

export function lanAddresses(): string[] {
  return lanAddressEntries().map((entry) => entry.address)
}

/** 接口名 → 优先级（小者靠前）。 */
function rank(name: string): number {
  const lower = name.toLowerCase()
  if (lower.startsWith('en')) return 0 // 物理网卡（en0 通常是 Wi-Fi）
  if (lower.startsWith('ap')) return 1 // iPhone USB / 接入点
  if (lower.startsWith('bridge') || lower.startsWith('eth')) return 2
  if (lower.startsWith('docker') || lower.startsWith('veth')) return 6
  if (lower.startsWith('utun') || lower.startsWith('tun') || lower.startsWith('tap')) return 7 // VPN
  return 5 // 其余虚拟网卡
}

/** 服务器要监听的地址集合；一个都没有时回落到全部接口。 */
export function listenAddresses(): string[] {
  const list = lanAddresses()
  return list.length > 0 ? list : ['0.0.0.0']
}
