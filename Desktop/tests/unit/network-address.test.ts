import { describe, expect, it } from 'vitest'
import { isUsableLanAddress, lanAddresses } from '../../src/main/sync/network-address'

/**
 * 发给手机的地址白名单：loopback / 链路本地 / 0.0.0.0 永远不出现在二维码里。
 * 真实网卡列表随环境变化，这里只守纯规则与「真实枚举结果不含坏地址」。
 */
describe('network-address', () => {
  it('拒绝 loopback / 链路本地 / 通配地址', () => {
    for (const bad of ['127.0.0.1', '127.1.2.3', '169.254.10.20', '0.0.0.0', '', '  ']) {
      expect(isUsableLanAddress(bad), bad).toBe(false)
    }
  })

  it('接受局域网与公网可路由地址', () => {
    for (const good of ['192.168.1.24', '10.0.0.5', '172.16.8.9', '203.0.113.7']) {
      expect(isUsableLanAddress(good), good).toBe(true)
    }
  })

  it('真实枚举结果不含坏地址且不重复', () => {
    const addresses = lanAddresses()
    expect(new Set(addresses).size).toBe(addresses.length)
    for (const address of addresses) {
      expect(isUsableLanAddress(address), address).toBe(true)
    }
  })
})
