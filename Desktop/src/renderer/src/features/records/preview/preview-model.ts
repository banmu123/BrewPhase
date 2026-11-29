import type { RecordItem } from '@shared/contracts'
import { detectPlatform, type PlatformView } from './platform'

/**
 * 平台预览视图模型：把记录库内**已有的**同步元数据（provider/thumbnail/
 * platformContentID/repository*）归一成各平台卡片要渲染的形状。
 *
 * 原则（§统一预览数据模型）：
 * - 原始记录是权威数据，这里只是**展示视图**，不回写、不缓存；
 * - 缺什么就缺什么——绝不伪造 stars/时长/作者/正文；
 * - 远程图一律过 `isSafeRemoteImage`（http 升级为 https，data:/file: 一律拒绝）；
 *   加载失败由组件落到平台 fallback，不影响记录本身。
 */

export type RecordPreview = {
  platform: PlatformView
  title: string
  /** 卡片媒体区的渲染形态 */
  kind: 'remote-image' | 'local-media' | 'repo-card' | 'platform-card' | 'text'
  /** 已校验的 https 远程图（og:image / 官方缩略图） */
  remoteImage: string | null
  /** 本地媒体文件名（配合 mediaUrl 转 bpmedia://） */
  localMedia: string | null
  /** 本地媒体是否带播放语义（video 载体） */
  playable: boolean
  /** GitHub：owner/repository */
  repositoryName: string | null
  language: string | null
  stars: number | null
  forks: number | null
  /** 视频平台：能可靠构造缩略图时的视频 id（YouTube） */
  videoId: string | null
  /** 作者行（频道 / UP 主 / @handle） */
  author: string | null
  /** X 动态正文（summary 承载） */
  body: string | null
  /** 元信息行（域名等） */
  meta: string | null
  /** 站点名（og:site_name / sourceName）：无图时站点卡的主标签 */
  siteName: string | null
  /** 站点图标（按 detailUrl 推导的 favicon，已升级 https）：无图时站点卡的图形 */
  siteIcon: string | null
  /** 摘要：记录 summary 优先，本地派生 description 补空 */
  description: string | null
  detailUrl: string | null
}

/**
 * 记录在详情页顶部显示的标题：用户标题 → 本地派生标题 → 摘要首行。
 * 空字符串表示两条来源都没有（调用方自己给 fallback）。
 */
export function recordDisplayTitle(item: RecordItem): string {
  const local = item.metadata
  return pick(item.title, local?.title) || pick(item.summary, local?.description).split('\n')[0] || ''
}

/**
 * 远程图片地址归一：http 升级为 https（CSP img-src 只放 https，升级后
 * 有图可用；站点不支持 https 时加载失败自然落 fallback），
 * 其余协议（data:/file:/javascript:）一律拒绝。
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

/** 按记录地址推导站点 favicon（根路径 /favicon.ico，http 升级 https）；推不出返回 null。 */
function faviconOf(raw: string | null): string | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    url.protocol = 'https:'
    url.pathname = '/favicon.ico'
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return null
  }
}

/** GitHub og:title 通常是 "owner/repo: description"；platformContentID 是 "owner/repo"。 */
function splitRepository(item: RecordItem, identityOverride: string): { name: string; description: string } {
  const identity = identityOverride.trim()
  if (identity.includes('/')) {
    const description = item.title.startsWith(identity)
      ? item.title.slice(identity.length).replace(/^[:：\s-]+/, '')
      : item.summary || item.title
    return { name: identity, description }
  }
  const title = item.title.trim()
  const match = title.match(/^([\w.-]+\/[\w.-]+)[:：\s]\s*(.+)$/u)
  if (match) return { name: match[1], description: match[2] }
  return { name: title, description: item.summary }
}

/** 记录字段优先，本地派生元数据补空（Phase 3.1 的所有权规则）。 */
function pick(...values: Array<string | null | undefined>): string {
  for (const value of values) {
    const text = (value ?? '').trim()
    if (text) return text
  }
  return ''
}

function pickNumber(...values: Array<number | null | undefined>): number | null {
  for (const value of values) if (typeof value === 'number') return value
  return null
}

/** 数字格式化：1_234 → 1.2k；与 iOS Fmt.starCount 同量级，不伪造精度。 */
export function formatCount(value: number): string {
  if (value < 0) return '0'
  if (value < 1000) return String(value)
  if (value < 1_000_000) return `${Math.round((value / 1000) * 10) / 10}k`
  return `${Math.round((value / 1_000_000) * 10) / 10}m`
}

/** 预览视图里需要按当前语言显示的固定文案（来自 i18n，避免纯逻辑层硬编码）。 */
export type PreviewCopy = {
  /** 网页平台没有域名可显示时的名称 */
  webPlatform: string
  /** X 动态没有标题时的占位名 */
  socialPost: string
}

const DEFAULT_PREVIEW_COPY: PreviewCopy = {
  webPlatform: '网页',
  socialPost: '社交动态'
}

/** 记录 → 平台预览视图。mediaUrl 由调用方注入（bpmedia:// 文件名转换）。 */
export function buildPreview(
  item: RecordItem,
  mediaUrl: (name: string) => string,
  copy: PreviewCopy = DEFAULT_PREVIEW_COPY
): RecordPreview {
  const platform = detectPlatform(item, copy.webPlatform)
  // 记录字段 = iOS 同步数据 / 桌面用户编辑；metadata = Desktop 单方抓取。
  // 一律「记录优先、本地派生补空」，两边都不伪造。
  const local = item.metadata
  const summary = pick(item.summary, local?.description)
  const title = pick(item.title, local?.title) || summary.split('\n')[0] || platform.label
  const author = pick(item.authorName, local?.authorName) || null
  const detailUrl = pick(item.canonicalURL, local?.canonicalUrl, item.urlString) || null
  // 站点身份：记录字段优先，本地派生补空（与 Records 详情头同优先级）。
  const siteName = pick(item.sourceName, local?.sourceName) || null

  // 本地媒体与文字：不需要平台识别。
  if (item.carrier === 'image' || item.carrier === 'video') {
    const media = item.previewPath ?? item.mediaPath
    return {
      platform: { platform: 'web', label: platform.label, accent: platform.accent },
      title,
      kind: media ? 'local-media' : 'platform-card',
      remoteImage: null,
      localMedia: media,
      playable: item.carrier === 'video',
      repositoryName: null,
      language: null,
      stars: null,
      forks: null,
      videoId: null,
      author,
      body: null,
      meta: null,
      siteName,
      siteIcon: null,
      description: summary || null,
      detailUrl: null
    }
  }
  if (item.carrier === 'text') {
    return {
      platform: { platform: 'web', label: platform.label, accent: platform.accent },
      title,
      kind: 'text',
      remoteImage: null,
      localMedia: null,
      playable: false,
      repositoryName: null,
      language: null,
      stars: null,
      forks: null,
      videoId: null,
      author,
      body: item.note || null,
      meta: null,
      siteName,
      siteIcon: null,
      description: null,
      detailUrl: null
    }
  }

  // 链接：按平台归一。
  const remoteImage = isSafeRemoteImage(pick(item.thumbnailURLString, local?.thumbnailUrl))
  const base: RecordPreview = {
    platform,
    title,
    remoteImage,
    localMedia: null,
    playable: false,
    repositoryName: null,
    language: null,
    stars: null,
    forks: null,
    videoId: null,
    author,
    body: null,
    meta: platform.label,
    siteName,
    siteIcon: faviconOf(detailUrl),
    description: summary || null,
    detailUrl,
    kind: 'platform-card'
  }
  const contentId = pick(item.platformContentID, local?.contentId)

  switch (platform.platform) {
    case 'github': {
      const repo = splitRepository(item, contentId)
      return {
        ...base,
        kind: remoteImage ? 'remote-image' : 'repo-card',
        repositoryName: repo.name || null,
        language: pick(item.repositoryLanguage, local?.repositoryLanguage) || null,
        stars: pickNumber(item.repositoryStars, local?.repositoryStars),
        forks: pickNumber(item.repositoryForks, local?.repositoryForks),
        videoId: null,
        title: pick(repo.description, summary) || repo.name,
        body: null
      }
    }
    case 'youtube': {
      const videoId = contentId || null
      const thumbnail = remoteImage ?? (videoId ? `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg` : null)
      return {
        ...base,
        kind: thumbnail ? 'remote-image' : 'platform-card',
        remoteImage: thumbnail,
        videoId,
        playable: true
      }
    }
    case 'bilibili': {
      return {
        ...base,
        kind: remoteImage ? 'remote-image' : 'platform-card',
        videoId: contentId || null,
        playable: true
      }
    }
    case 'x': {
      return {
        ...base,
        kind: remoteImage ? 'remote-image' : 'text',
        videoId: null,
        body: pick(item.summary, local?.description, item.note) || null,
        title: item.title.trim() || (summary ? '' : copy.socialPost)
      }
    }
    default: {
      return {
        ...base,
        kind: remoteImage ? 'remote-image' : 'platform-card',
        videoId: null,
        meta: hostOf(detailUrl) ?? platform.label
      }
    }
  }
}

function hostOf(raw: string | null): string | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.hostname.replace(/^www\./, '')
  } catch {
    return null
  }
}
