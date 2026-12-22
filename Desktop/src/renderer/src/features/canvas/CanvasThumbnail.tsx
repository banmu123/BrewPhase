import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type { Canvas, CanvasStroke } from '@shared/contracts'
import { api } from '../../shared/api'
import { useI18n } from '../../i18n'
import { selectThumbnailItems, type ThumbnailItem } from './canvas-thumbnail-model'

/**
 * 画布缩略图：展示的是画布的**真实空间构成**，不是图片宫格（对标 iOS
 * `CanvasThumbnailPreview`）。选点算法在 `canvas-thumbnail-model.ts`；
 * 这里只负责渲染：
 *
 * - **真实容器尺寸**做等比装入（ResizeObserver 测量）——x/y/width/height 用
 *   同一个局部坐标系，横向与纵向映射一致，窗口变化自动重算；
 * - 记录卡、Journey 分组、便签、笔迹都参与，避免「只有 Journey 的画布被画成
 *   空封面」；卡片里显示真实标题/远程封面，一眼能看出画布装了什么；
 * - 只读 `previewFileFor` 给出的预览文件或记录的 https 远程封面，不创建播放器、
 *   不建 iframe；图片加载失败自动退回标题；
 * - 读失败保留上一张缩略图——清空会让人以为画布空了；
 * - 缓存 key = `canvas.updatedAt` + 源记录最新 `recordUpdatedAt`：媒体或预览
 *   变化时画布自身 updatedAt 不动，也要能刷新。
 */

type ThumbData = {
  items: ThumbnailItem[]
  bounds: { minX: number; minY: number; width: number; height: number }
  total: number
  strokes: CanvasStroke[]
  maxRecordUpdatedAt: number
}

type CacheEntry = { canvasUpdatedAt: number; maxRecordUpdatedAt: number; data: ThumbData | null }

/** 模块级缓存：Gallery 重渲染不重复查询；画布或源记录任一变化即失效。 */
const cache = new Map<string, CacheEntry>()

const THUMB_PADDING = 10

const CARRIER_SYMBOL: Record<string, string> = {
  text: '≡',
  link: '↗',
  video: '▶',
  image: '▣',
  note: '✎',
  journey: '◈'
}

/** 本地预览优先，其次记录自带的 https 远程封面；破图退回标题文字。 */
function ThumbCover(props: { item: ThumbnailItem }) {
  const [failed, setFailed] = useState(false)
  const { item } = props
  const src = item.previewPath ? api.records.mediaUrl(item.previewPath) : item.coverURL
  if (!src || failed) return null
  return (
    <img
      className="canvas-thumb__cover"
      src={src}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
    />
  )
}

function thumbFontSize(width: number): number {
  return Math.max(6, Math.min(10, Math.round(width / 16)))
}

export function CanvasThumbnail(props: { canvas: Canvas; height?: number | 'fluid' }) {
  const { canvas } = props
  const { t } = useI18n()
  // 132px 在 300–370px 宽的卡片里过于扁平（≈2.4:1），缩略图里的节点小到看不清；
  // 168px 接近 16:9，仍完整保持「等比装入包围盒」的算法。
  //
  // 'fluid' 用于 Studio Home：高度交给 CSS（`.canvas-deck` 里的 16:10），
  // 真实高度由 ResizeObserver 量——这样稿纸跟着列宽缩放，不会比旁边两栏高出一截。
  const height = props.height === 'fluid' ? 168 : (props.height ?? 168)
  const fluid = props.height === 'fluid'
  const [data, setData] = useState<ThumbData | null>(() => {
    const hit = cache.get(canvas.id)
    return hit && hit.canvasUpdatedAt === canvas.updatedAt ? hit.data : null
  })
  const containerRef = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: fluid ? 0 : height })

  // 真实容器尺寸：等比装入的唯一依据（窗口变化自动重算，不重复读节点）。
  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return
      setSize({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const hit = cache.get(canvas.id)
    if (hit && hit.canvasUpdatedAt === canvas.updatedAt) {
      setData(hit.data)
      return
    }
    let alive = true
    Promise.all([
      api.canvas.nodes(canvas.id),
      // 附加内容缺省降级：旧数据或损坏的 Journey 不应让整张缩略图变空白。
      api.canvas.journeys(canvas.id).catch(() => []),
      api.canvas.notes(canvas.id).catch(() => []),
      api.canvas.strokes(canvas.id).catch(() => [])
    ])
      .then(([nodes, journeys, notes, strokes]) => {
        if (!alive) return
        const picked = selectThumbnailItems(nodes, undefined, { journeys, notes, strokes })
        const next: ThumbData | null = picked
          ? {
              items: picked.items,
              bounds: picked.bounds,
              total: picked.total,
              strokes: picked.strokes,
              maxRecordUpdatedAt: picked.maxRecordUpdatedAt
            }
          : null
        cache.set(canvas.id, {
          canvasUpdatedAt: canvas.updatedAt,
          maxRecordUpdatedAt: next?.maxRecordUpdatedAt ?? 0,
          data: next
        })
        setData(next)
      })
      .catch(() => {
        // 读失败保留上一张：清空会让人以为画布空了。
      })
    return () => {
      alive = false
    }
  }, [canvas.id, canvas.updatedAt])

  // 源记录变化（媒体/预览更新）时画布 updatedAt 不动：单独失效缓存并重算。
  useEffect(() => {
    if (!data) return
    const hit = cache.get(canvas.id)
    if (hit && hit.maxRecordUpdatedAt !== data.maxRecordUpdatedAt) {
      cache.delete(canvas.id)
      setData(null)
    }
  }, [data, canvas.id])

  if (!data || (data.items.length === 0 && data.strokes.length === 0)) {
    return (
      <div
        ref={containerRef}
        className="canvas-thumb canvas-thumb--empty"
        style={fluid ? undefined : { height }}
      >
        <span className="canvas-thumb__brand">◈</span>
        <span className="canvas-thumb__brand-name">{canvas.name || t.canvas.untitledCanvas}</span>
      </div>
    )
  }

  const containerWidth = size.width > 0 ? size.width : 300
  const containerHeight = size.height > 0 ? size.height : height
  const scale = Math.min(
    (containerWidth - THUMB_PADDING * 2) / data.bounds.width,
    (containerHeight - THUMB_PADDING * 2) / data.bounds.height
  )
  const originX = (containerWidth - data.bounds.width * scale) / 2
  const originY = (containerHeight - data.bounds.height * scale) / 2
  const strokeLayerStyle: CSSProperties = {
    left: originX,
    top: originY,
    width: data.bounds.width * scale,
    height: data.bounds.height * scale
  }

  return (
    <div ref={containerRef} className="canvas-thumb" style={fluid ? undefined : { height }}>
      {data.strokes.length > 0 && (
        <svg
          className="canvas-thumb__strokes"
          style={strokeLayerStyle}
          viewBox={`${data.bounds.minX} ${data.bounds.minY} ${data.bounds.width} ${data.bounds.height}`}
          preserveAspectRatio="none"
        >
          {data.strokes.map((stroke) => {
            const points: string[] = []
            for (let i = 0; i + 1 < stroke.points.length; i += 2) {
              points.push(`${stroke.points[i]},${stroke.points[i + 1]}`)
            }
            if (points.length < 2) return null
            return (
              <polyline
                key={stroke.id}
                points={points.join(' ')}
                fill="none"
                stroke={stroke.color}
                strokeWidth={Math.max(0.8, stroke.width * scale * 1.5)}
                strokeLinecap="round"
                strokeLinejoin="round"
                opacity={stroke.opacity}
              />
            )
          })}
        </svg>
      )}
      {data.items.map((item) => {
        const w = Math.max(10, item.frame.width * scale)
        const h = Math.max(8, item.frame.height * scale)
        const left = originX + (item.frame.x - data.bounds.minX) * scale
        const top = originY + (item.frame.y - data.bounds.minY) * scale
        const fs = thumbFontSize(w)
        const style = { left, top, width: w, height: h, '--thumb-fs': `${fs}px` } as CSSProperties
        const symbol = CARRIER_SYMBOL[item.carrier] ?? '▣'

        if (item.kind === 'journey') {
          return (
            <span
              key={item.id}
              className="canvas-thumb__journey"
              style={style}
              title={item.title}
            >
              <span className="canvas-thumb__journey-head">
                <i>◈</i>
                <span>{item.title || t.canvas.untitledCanvas}</span>
              </span>
              {item.eventTitles && item.eventTitles.length > 0 && (
                <span className="canvas-thumb__events">
                  {item.eventTitles.map((title, index) => (
                    <span key={index} className="canvas-thumb__event" title={title}>
                      {title}
                    </span>
                  ))}
                </span>
              )}
            </span>
          )
        }

        const cover = item.previewPath || item.coverURL ? <ThumbCover item={item} /> : null
        return (
          <span
            key={item.id}
            className={`canvas-thumb__node canvas-thumb__node--${item.carrier}`}
            style={style}
            title={item.title}
          >
            {cover ?? (
              <span className="canvas-thumb__content">
                <span className="canvas-thumb__badge">{symbol}</span>
                <span className="canvas-thumb__label">{item.title || symbol}</span>
              </span>
            )}
          </span>
        )
      })}
      {data.total > data.items.length && (
        <span className="canvas-thumb__more">+{data.total - data.items.length}</span>
      )}
    </div>
  )
}
