import { embedURL, youtubeEmbedHostPath } from './link-embed'
import { parseLink } from './link-parser'

/**
 * Canvas 节点「能不能播 / 播什么 / 地址从哪来」的唯一判定入口（纯函数）。
 *
 * 为什么必须共享：Records 详情（LinkPlayer）与 Canvas 节点播放器如果各写一份
 * 判定，迟早出现「列表显示能播、点开是黑框」或者「Canvas 绕过了 EmbedHost
 * 包装页被 YouTube 拒播（错误 153）」。这里把两条链路收敛成一份规则：
 *
 * 1. **本地视频优先**：`carrier === 'video'` 且有 `mediaPath` 时走本地媒体，
 *    不产生 iframe；本地文件加载失败由调用方用 `{ skipLocal: true }` 再解一次，
 *    回退到合法的远程 Embed。
 * 2. **内容 ID 只认记录字段或 parseLink 的结果**：绝不读记录里的原始 URL 拼
 *    播放器地址（`link-embed` 的同一条规矩）；URL 只用来**识别** ID，识别完
 *    仍然交给 `embedURL` 做平台格式校验。
 * 3. **EmbedHost 包装页优先**（YouTube）：打包版渲染进程是 `file://`（null
 *    origin），YouTube 直接拒播；主进程起了回环包装页。只有拿到 origin 才走
 *    包装页，拿不到退回官方直链，并由调用方显示「可能无法播放」的明确提示，
 *    不允许静默黑框。
 * 4. 其他平台没有稳定官方嵌入页 → `none`，调用方只给「打开原始来源」。
 */

/** 有稳定官方嵌入页的平台（与 `link-embed.EMBED_FRAME_ORIGINS` 一一对应）。 */
export type EmbeddableProvider = 'youtube' | 'bilibili'

export function isEmbeddableProvider(provider: string): provider is EmbeddableProvider {
  return provider === 'youtube' || provider === 'bilibili'
}

/** 解析播放计划的最小输入（来自 CanvasNodeWithRecord 的 record* 字段）。 */
export type CanvasPlaybackInput = {
  carrier: string
  mediaPath: string | null
  provider: string
  platformContentId: string | null
  urlString: string
}

export type CanvasPlaybackPlan =
  | { kind: 'local'; mediaPath: string }
  | {
      kind: 'embed'
      provider: EmbeddableProvider
      contentId: string
      /**
       * 内容 ID 的来源：`record` = 记录字段（权威），`url` = 记录缺字段 /
       * 字段非法时用地址兜底识别出来的。UI 可据此提示「已从链接识别」。
       */
      contentIdSource: 'record' | 'url'
    }
  | { kind: 'none'; provider: string; openURL: string | null }

export type CanvasPlaybackOptions = {
  /** 跳过本地媒体（本地视频加载失败后的回退解析）。 */
  skipLocal?: boolean
}

/**
 * 记录 → 播放计划。不能播返回 `{ kind: 'none' }`，调用方据此不渲染播放按钮。
 */
export function resolveCanvasPlayback(
  input: CanvasPlaybackInput,
  options: CanvasPlaybackOptions = {}
): CanvasPlaybackPlan {
  const openURL = input.urlString.trim() ? input.urlString.trim() : null

  // 1) 本地视频：只在 video 载体上成立（image 的 mediaPath 是封面，不是视频）
  if (!options.skipLocal && input.carrier === 'video' && input.mediaPath) {
    return { kind: 'local', mediaPath: input.mediaPath }
  }

  // 2) 平台官方嵌入：只有 video / link 载体可以播（text / image 带视频链接不播）
  const carrierAllowsEmbed = input.carrier === 'video' || input.carrier === 'link'
  if (carrierAllowsEmbed && isEmbeddableProvider(input.provider)) {
    const recorded = input.platformContentId?.trim() ?? ''
    // 记录字段是权威值：只要过了平台格式校验就用它
    if (recorded && embedURL(input.provider, recorded)) {
      return { kind: 'embed', provider: input.provider, contentId: recorded, contentIdSource: 'record' }
    }
    // 早期同步过来的记录可能没有 platformContentID：按地址现认一次。
    // parseLink 只做识别，产物仍要过 embedURL 的格式校验。
    const parsed = parseLink(input.urlString)
    if (parsed.valid && parsed.provider === input.provider) {
      const fromURL = parsed.contentId?.trim() ?? ''
      if (fromURL && embedURL(input.provider, fromURL)) {
        return { kind: 'embed', provider: input.provider, contentId: fromURL, contentIdSource: 'url' }
      }
    }
  }

  return { kind: 'none', provider: input.provider, openURL }
}

export type CanvasPlaybackSource = {
  src: string
  /** true = 经主进程回环包装页（YouTube 错误 153 修复）；false = 官方直链。 */
  viaEmbedHost: boolean
}

/**
 * 播放计划 → iframe src。本地与不可播返回 null（它们不产生 iframe）。
 *
 * `embedHostOrigin` 来自 `api.app.info()`（异步），未就绪时按直链回退——
 * 调用方在 `file://` 下需要提示「可能无法播放」并提供打开来源。
 */
export function canvasPlaybackSource(
  plan: CanvasPlaybackPlan,
  embedHostOrigin: string | null | undefined
): CanvasPlaybackSource | null {
  if (plan.kind !== 'embed') return null

  if (plan.provider === 'youtube') {
    const path = youtubeEmbedHostPath(plan.contentId)
    // origin 由主进程给（new URL().origin，本不带尾斜杠）；这里再兜一次，
    // 免得拼出 `http://host//youtube/<id>` 这种双斜杠地址。
    const origin = (embedHostOrigin ?? '').trim().replace(/\/+$/, '')
    if (path && origin) return { src: `${origin}${path}`, viaEmbedHost: true }
  }

  const direct = embedURL(plan.provider, plan.contentId)
  return direct ? { src: direct, viaEmbedHost: false } : null
}
