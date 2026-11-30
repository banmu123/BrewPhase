import { useEffect, useState } from 'react'
import { api } from './api'

/**
 * 主进程回环 EmbedHost 的 origin（YouTube 错误 153 修复用的包装页）。
 *
 * 两个调用方（Records 详情 LinkPlayer、Canvas 节点播放器）共用：
 * - **模块级缓存**：多个节点同时挂载时只发一次 IPC，不是每个组件问一次；
 * - **null 不缓存**：dev / 慢启动时 embed host 可能稍后才就绪，下次挂载重试；
 * - 异步结果回来前组件已卸载 → 丢弃，不 setState（避免警告与陈旧地址）。
 *
 * 返回 `null` 表示包装页不可用，调用方按直链回退并显示明确提示。
 */
let inflight: Promise<string | null> | null = null

function loadEmbedHostOrigin(): Promise<string | null> {
  if (!inflight) {
    inflight = api.app
      .info()
      .then((info) => info.embedHostOrigin ?? null)
      .catch(() => null)
      .then((origin) => {
        if (!origin) inflight = null
        return origin
      })
  }
  return inflight
}

/** 仅供测试：重置模块级缓存。 */
export function resetEmbedHostOriginCache(): void {
  inflight = null
}

export function useEmbedHostOrigin(): string | null {
  const [origin, setOrigin] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void loadEmbedHostOrigin().then((value) => {
      if (!cancelled) setOrigin(value)
    })
    return () => {
      cancelled = true
    }
  }, [])

  return origin
}
