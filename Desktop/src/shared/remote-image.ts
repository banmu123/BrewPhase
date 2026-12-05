import { YOUTUBE_VIDEO_ID } from './link-embed'
import { parseLink } from './link-parser'

/**
 * 远程封面地址的统一规则（Records 列表/详情 与 Canvas 卡片共用）。
 *
 * 与播放地址同一条安全边界：**只接受 https**，地址里的协议部分会先归一
 * （http 升级 https），`data:` / `file:` / `javascript:` 一律拒绝。CSP 的
 * `img-src` 只放 https，升级后有图可用、站点不支持 https 时自然落 fallback。
 */
export function isSafeRemoteImage(raw: string | null | undefined): string | null {
  const text = (raw ?? '').trim()
  if (!text) return null
  try {
    const url = new URL(text)
    if (url.protocol === 'http:') url.protocol = 'https:'
    if (url.protocol !== 'https:') return null
    return url.toString()
  } catch {
    return null
  }
}

/** 记录里能用于封面的原始字段（record* 字段与 RecordItem 都能映射到这里）。 */
export type RecordCoverInput = {
  thumbnailUrl: string | null
  provider: string
  platformContentId: string | null
  urlString: string
}

/**
 * 记录的远程封面：
 * 1. 记录自带的 `thumbnail_url_string`（抓元数据时写入的官方封面）；
 * 2. YouTube 没有封面字段时用官方缩略图兜底——`i.ytimg.com/vi/<id>/hqdefault.jpg`，
 *    ID 必须过 11 位校验（记录字段优先，缺失/非法时用地址识别一次）。
 *
 * B 站封面需要调 API，没有「由 ID 拼地址」的稳定规则，所以只用记录字段。
 */
export function recordCoverURL(input: RecordCoverInput): string | null {
  const direct = isSafeRemoteImage(input.thumbnailUrl)
  if (direct) return direct

  if (input.provider === 'youtube') {
    const recorded = (input.platformContentId ?? '').trim()
    const videoId = YOUTUBE_VIDEO_ID.test(recorded)
      ? recorded
      : (() => {
          const parsed = parseLink(input.urlString)
          const fromURL = (parsed.valid ? parsed.contentId : null) ?? ''
          return YOUTUBE_VIDEO_ID.test(fromURL) ? fromURL : null
        })()
    if (videoId) {
      return `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg`
    }
  }

  return null
}
