import type {
  CanvasJourney,
  CanvasNodeWithRecord,
  CanvasNote,
  CanvasStroke,
  RecordItem
} from '@shared/contracts'
import { JOURNEY_GROUP_INSET } from '@shared/domain/journey-layout'
import { recordCoverURL } from '@shared/remote-image'

/**
 * 缩略图选点算法（对标 iOS `CanvasThumbnailData.make`，纯函数、无 DOM 依赖，
 * 组件渲染与单元测试共用同一份实现）。
 *
 * 1. **全部内容**（记录卡 + Journey 分组 + 便签）参与世界坐标包围盒计算——
 *    缩略图看的是整块画布的分布，不是内容合集；纯笔迹画布才用笔迹点算包围盒；
 * 2. 最多选 8 个代表性元素：Journey 分组优先入画（否则只放记录卡的画布会被
 *    误显示成空封面），四种载体各先来一个，其余按「离已选节点最远」补齐，
 *    让名额覆盖整块画布而不是全堆在左上角；
 * 3. 排序与打分全部确定性：同一份数据每次选出的点完全一样。
 */

export const THUMBNAIL_LIMIT = 8

export type ThumbnailKind = 'node' | 'journey' | 'note'

export type ThumbnailItem = {
  id: string
  kind: ThumbnailKind
  carrier: string
  title: string
  previewPath: string | null
  /** 远程封面（og:image / YouTube 官方图），与画布节点卡片同一判定。 */
  coverURL: string | null
  frame: { x: number; y: number; width: number; height: number }
  /** 源记录更新时间：与画布 updatedAt 一起构成缓存失效依据。 */
  recordUpdatedAt: number
  /** Journey 分组内可见的事件标题（缩略图里画成小卡片）。 */
  eventTitles?: string[]
}

export type ThumbnailExtras = {
  journeys?: CanvasJourney[]
  notes?: CanvasNote[]
  strokes?: CanvasStroke[]
}

/**
 * 按载体选择预览文件（视频文件不能当图片加载）：
 * - image：优先 previewPath，缺省回退 mediaPath；
 * - video / link：只用 previewPath（视频本体不是图片）；
 * - text：不加载图片。
 */
export function previewFileFor(carrier: string, previewPath: string | null, mediaPath: string | null): string | null {
  if (carrier === 'text') return null
  if (carrier === 'image') return previewPath ?? mediaPath
  return previewPath
}

/**
 * 添加记录列表的远程封面（与 Records 卡片/画布节点同一判定）：
 * 记录字段优先，本地抓取的 og:image 补空，YouTube 无字段时用官方缩略图兜底。
 * 只返回 https 地址，CSP 之外的内容不会进入 `<img>`。
 */
export function pickerCoverURL(
  record: Pick<RecordItem, 'thumbnailURLString' | 'provider' | 'platformContentID' | 'urlString' | 'metadata'>
): string | null {
  return recordCoverURL({
    thumbnailUrl: record.thumbnailURLString ?? record.metadata?.thumbnailUrl ?? null,
    provider: record.provider,
    platformContentId: record.platformContentID,
    urlString: record.urlString
  })
}

export type ThumbnailSelection = {
  items: ThumbnailItem[]
  bounds: { minX: number; minY: number; width: number; height: number }
  /** 全部内容元素数量（用于 +N 溢出角标）。 */
  total: number
  /** 笔迹按同一坐标系叠画在缩略图上（纯笔迹画布据此算包围盒）。 */
  strokes: CanvasStroke[]
  /** 源记录最新更新时间：缓存失效要用（媒体/预览变化时画布 updatedAt 不变）。 */
  maxRecordUpdatedAt: number
}

/** Journey 分组盒：内容原点加上 GROUP_INSET 与呼吸位，和 contentRects 同一几何。 */
function journeyFrame(journey: CanvasJourney): ThumbnailItem['frame'] {
  const p = journey.placement
  return {
    x: p.position_x - JOURNEY_GROUP_INSET.x - 6,
    y: p.position_y - JOURNEY_GROUP_INSET.y - 6,
    width: p.width + 12,
    height: p.height + 12
  }
}

export function selectThumbnailItems(
  nodes: CanvasNodeWithRecord[],
  limit = THUMBNAIL_LIMIT,
  extras: ThumbnailExtras = {}
): ThumbnailSelection | null {
  const journeys = extras.journeys ?? []
  const notes = extras.notes ?? []
  const strokes = extras.strokes ?? []

  const toThumb = (node: CanvasNodeWithRecord): ThumbnailItem => ({
    id: node.id,
    kind: 'node',
    carrier: node.recordCarrier,
    title: node.recordTitle,
    previewPath: previewFileFor(node.recordCarrier, node.recordPreviewPath, node.recordMediaPath),
    coverURL: recordCoverURL({
      thumbnailUrl: node.recordThumbnailURL,
      provider: node.recordProvider,
      platformContentId: node.recordPlatformContentID,
      urlString: node.recordURLString
    }),
    frame: { x: node.positionX, y: node.positionY, width: node.width, height: node.height },
    recordUpdatedAt: node.recordUpdatedAt
  })

  // 确定性排序：创建时间，同分用 id。
  const ordered = [...nodes].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
    return a.id < b.id ? -1 : 1
  })
  const nodeItems = ordered.map(toThumb)
  const journeyItems: ThumbnailItem[] = journeys.map((journey) => ({
    id: `journey:${journey.placement.id}`,
    kind: 'journey',
    carrier: 'journey',
    title: journey.journey?.title ?? '',
    previewPath: null,
    coverURL: null,
    frame: journeyFrame(journey),
    recordUpdatedAt: Math.max(journey.placement.updated_at, journey.journey?.updated_at ?? 0),
    eventTitles: [...journey.events]
      .sort((a, b) => a.sequence - b.sequence)
      .slice(0, 6)
      .map((event) => event.title || event.summary)
  }))
  const noteItems: ThumbnailItem[] = [...notes]
    .sort((a, b) => (a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id < b.id ? -1 : 1))
    .map((note) => ({
      id: `note:${note.id}`,
      kind: 'note',
      carrier: 'note',
      title: note.title || note.body,
      previewPath: null,
      coverURL: null,
      frame: { x: note.positionX, y: note.positionY, width: note.width, height: note.height },
      recordUpdatedAt: note.updatedAt
    }))

  const allItems = [...nodeItems, ...journeyItems, ...noteItems]
  if (allItems.length === 0 && strokes.length === 0) return null

  // 全部内容算包围盒；纯笔迹画布才用笔迹点算（避免几笔涂鸦把记录卡的缩放压扁）。
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  const include = (x: number, y: number, w: number, h: number) => {
    minX = Math.min(minX, x)
    minY = Math.min(minY, y)
    maxX = Math.max(maxX, x + w)
    maxY = Math.max(maxY, y + h)
  }
  if (allItems.length > 0) {
    for (const item of allItems) {
      include(item.frame.x, item.frame.y, item.frame.width, item.frame.height)
    }
  } else {
    for (const stroke of strokes) {
      for (let i = 0; i + 1 < stroke.points.length; i += 2) {
        include(stroke.points[i], stroke.points[i + 1], 0, 0)
      }
    }
    if (!Number.isFinite(minX)) {
      minX = 0
      minY = 0
      maxX = 1
      maxY = 1
    }
  }
  const bounds = { minX, minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) }

  const selected: ThumbnailItem[] = []
  const used = new Set<string>()
  const push = (item: ThumbnailItem) => {
    if (used.has(item.id) || selected.length >= limit) return
    selected.push(item)
    used.add(item.id)
  }

  const spreadScore = (item: ThumbnailItem): number => {
    if (selected.length === 0) return Number.POSITIVE_INFINITY
    const cx = item.frame.x + item.frame.width / 2
    const cy = item.frame.y + item.frame.height / 2
    let best = Number.POSITIVE_INFINITY
    for (const other of selected) {
      const dx = cx - (other.frame.x + other.frame.width / 2)
      const dy = cy - (other.frame.y + other.frame.height / 2)
      best = Math.min(best, Math.sqrt(dx * dx + dy * dy))
    }
    return best
  }
  const pickFarthest = (pool: ThumbnailItem[], count: number) => {
    for (let i = 0; i < count; i += 1) {
      let chosen: ThumbnailItem | null = null
      let chosenScore = -1
      for (const candidate of pool) {
        if (used.has(candidate.id)) continue
        const score = spreadScore(candidate)
        if (score > chosenScore) {
          chosenScore = score
          chosen = candidate
        }
      }
      if (!chosen) break
      push(chosen)
    }
  }

  // 1. Journey 分组先入画：它们是画布骨架，漏掉就会把非空画布画成空封面。
  pickFarthest(journeyItems, Math.min(3, limit))
  // 2. 四种载体各先来一个：一眼看出这块画布装了什么。
  for (const carrier of ['image', 'video', 'link', 'text']) {
    const match = nodeItems.find((item) => !used.has(item.id) && item.carrier === carrier)
    if (match) push(match)
  }
  // 3. 剩余名额按「离已选节点最近有多远」最大者补（iOS spreadScore 同语义）。
  pickFarthest(allItems, limit)

  const maxRecordUpdatedAt = allItems.reduce((max, item) => Math.max(max, item.recordUpdatedAt), 0)
  return { items: selected, bounds, total: allItems.length, strokes, maxRecordUpdatedAt }
}
