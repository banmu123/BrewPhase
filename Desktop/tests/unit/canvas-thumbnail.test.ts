import { describe, expect, it } from 'vitest'
import {
  pickerCoverURL,
  previewFileFor,
  selectThumbnailItems
} from '../../src/renderer/src/features/canvas/canvas-thumbnail-model'
import type { CanvasJourney, CanvasNodeWithRecord, CanvasNote, CanvasStroke } from '../../src/shared/contracts'
import { JOURNEY_GROUP_INSET } from '../../src/shared/domain/journey-layout'

/** 复刻 iOS CanvasThumbnailDataTests 的验收口径：选点确定性、包围盒、载体覆盖。 */

function node(partial: Partial<CanvasNodeWithRecord> & { id: string; recordCarrier: string }): CanvasNodeWithRecord {
  const { id, ...rest } = partial
  return {
    canvasID: '00000000-0000-4000-8000-000000000000',
    recordID: id,
    positionX: 0,
    positionY: 0,
    width: 200,
    height: 150,
    zIndex: 0,
    annotation: '',
    createdAt: 1_000,
    updatedAt: 1_000,
    recordTitle: `标题 ${id.slice(-2)}`,
    recordMediaPath: null,
    recordPreviewPath: null,
    recordNote: '',
    recordSourceName: '',
    recordSummary: '',
    recordProvider: 'generic',
    recordPlatformContentID: null,
    recordURLString: '',
    recordUpdatedAt: 1_000,
    ...rest,
    id
  } as CanvasNodeWithRecord
}

describe('selectThumbnailItems（对标 iOS CanvasThumbnailData.make）', () => {
  it('包围盒包含全部节点（不只是被选中的 8 个）', () => {
    const nodes = [
      node({ id: 'n1', recordCarrier: 'text', positionX: 0, positionY: 0 }),
      node({ id: 'n2', recordCarrier: 'text', positionX: 5_000, positionY: 4_000 })
    ]
    const result = selectThumbnailItems(nodes)!
    expect(result.bounds.minX).toBe(0)
    expect(result.bounds.minY).toBe(0)
    expect(result.bounds.width).toBeGreaterThanOrEqual(5_200)
    expect(result.bounds.height).toBeGreaterThanOrEqual(4_150)
  })

  it('四种载体各先来一个：一眼看出画布装了什么', () => {
    const nodes = [
      node({ id: 't1', recordCarrier: 'text' }),
      node({ id: 't2', recordCarrier: 'text' }),
      node({ id: 'i1', recordCarrier: 'image', positionX: 300 }),
      node({ id: 'v1', recordCarrier: 'video', positionX: 600 }),
      node({ id: 'l1', recordCarrier: 'link', positionX: 900 })
    ]
    const items = selectThumbnailItems(nodes)!.items
    const carriers = items.map((item) => item.carrier)
    expect(carriers).toContain('text')
    expect(carriers).toContain('image')
    expect(carriers).toContain('video')
    expect(carriers).toContain('link')
  })

  it('超过 8 个节点时只选 8 个，且剩余名额偏向远离已选节点（空间分布）', () => {
    const nodes: CanvasNodeWithRecord[] = []
    // 8 个挤在左上角 + 1 个远在右下角
    for (let i = 0; i < 8; i += 1) {
      nodes.push(node({ id: `c${i}`, recordCarrier: 'text', positionX: i * 10, positionY: 0, createdAt: 1_000 + i }))
    }
    nodes.push(node({ id: 'far', recordCarrier: 'text', positionX: 8_000, positionY: 6_000, createdAt: 900 }))
    const items = selectThumbnailItems(nodes)!.items
    expect(items).toHaveLength(8)
    // 右下角那个必须入选（离已选节点最远）
    expect(items.some((item) => item.id === 'far')).toBe(true)
  })

  it('同一份数据选点完全确定（排序 + 打分无随机）', () => {
    const nodes = Array.from({ length: 20 }, (_, i) =>
      node({ id: `n${i}`, recordCarrier: i % 2 ? 'text' : 'image', positionX: i * 130, positionY: (i % 5) * 100 })
    )
    const first = selectThumbnailItems(nodes)!
    const second = selectThumbnailItems(nodes)!
    expect(first.items.map((item) => item.id)).toEqual(second.items.map((item) => item.id))
    expect(first.bounds).toEqual(second.bounds)
  })

  it('空画布返回 null（Gallery 显示品牌封面）', () => {
    expect(selectThumbnailItems([])).toBeNull()
  })
})

describe('previewFileFor（按载体选预览文件）', () => {
  it('image：优先 previewPath，缺省回退 mediaPath', () => {
    expect(previewFileFor('image', 'thumb.jpg', 'full.jpg')).toBe('thumb.jpg')
    expect(previewFileFor('image', null, 'full.jpg')).toBe('full.jpg')
  })
  it('video / link：只用 previewPath，绝不把视频本体当图片', () => {
    expect(previewFileFor('video', 'cover.jpg', 'movie.mov')).toBe('cover.jpg')
    expect(previewFileFor('video', null, 'movie.mov')).toBeNull()
    expect(previewFileFor('link', 'shot.jpg', null)).toBe('shot.jpg')
    expect(previewFileFor('link', null, null)).toBeNull()
  })
  it('text：不加载图片', () => {
    expect(previewFileFor('text', 'x.jpg', 'y.jpg')).toBeNull()
  })
})

describe('pickerCoverURL（添加记录列表的远程封面）', () => {
  type Input = Parameters<typeof pickerCoverURL>[0]
  const input = (partial: Partial<Input> = {}): Input => ({
    thumbnailURLString: null,
    provider: 'generic',
    platformContentID: null,
    urlString: '',
    metadata: null,
    ...partial
  })

  it('记录字段优先于本地抓取的 metadata', () => {
    expect(
      pickerCoverURL(
        input({
          thumbnailURLString: 'https://record.example/og.png',
          metadata: { thumbnailUrl: 'https://local.example/og.png' } as Input['metadata']
        })
      )
    ).toBe('https://record.example/og.png')
  })

  it('记录字段为空时用本地 metadata 的 og:image（GitHub 链接的实测场景）', () => {
    expect(
      pickerCoverURL(input({ metadata: { thumbnailUrl: 'https://opengraph.githubassets.com/1/owner/repo' } as Input['metadata'] }))
    ).toBe('https://opengraph.githubassets.com/1/owner/repo')
  })

  it('YouTube 没有封面字段时用官方缩略图兜底', () => {
    expect(
      pickerCoverURL(input({ provider: 'youtube', platformContentID: 'xIGCEKtobd4', urlString: '' }))
    ).toBe('https://i.ytimg.com/vi/xIGCEKtobd4/hqdefault.jpg')
  })

  it('http 封面升级 https，非 http(s) 一律拒绝', () => {
    expect(pickerCoverURL(input({ thumbnailURLString: 'http://img.example/a.jpg' }))).toBe(
      'https://img.example/a.jpg'
    )
    expect(pickerCoverURL(input({ thumbnailURLString: 'data:image/png;base64,AAAA' }))).toBeNull()
  })

  it('既没有封面字段也不是 YouTube 时返回 null（列表落文字占位）', () => {
    expect(pickerCoverURL(input({ urlString: 'https://example.com/post' }))).toBeNull()
  })
})

function journey(partial: {
  id: string
  title: string
  x: number
  y: number
  eventTitles?: string[]
}): CanvasJourney {
  const placement = {
    id: `11111111-1111-4111-8111-${partial.id.padStart(12, '0')}`,
    canvas_id: '00000000-0000-4000-8000-000000000000',
    journey_id: partial.id,
    event_id: null,
    position_x: partial.x,
    position_y: partial.y,
    width: 240,
    height: 140,
    z_index: 0,
    collapsed: false,
    updated_at: 2_000
  }
  return {
    placement,
    journey: {
      id: partial.id,
      title: partial.title,
      goal: '',
      status: 'completed',
      source_agent: 'codex',
      model: 'gpt-5',
      created_at: 1_000,
      updated_at: 2_000,
      completed_at: 2_000
    },
    events: (partial.eventTitles ?? []).map((title, index) => ({
      id: `22222222-2222-4222-8222-${partial.id.slice(-8)}${index}`,
      journey_id: partial.id,
      sequence: index + 1,
      title,
      summary: '',
      content: '',
      reason: '',
      event_type: 'execution',
      role: 'agent',
      status: 'completed',
      evidence_level: 'agent_reported',
      source_agent: 'codex',
      model: 'gpt-5',
      occurred_at: 2_000,
      updated_at: 2_000,
      metadata: null
    })) as CanvasJourney['events'],
    edges: [],
    nodes: [placement],
    links: []
  }
}

describe('selectThumbnailItems 内容可见性（Journey / 便签 / 封面 / 笔迹）', () => {
  it('只有 Journey 的画布也能出缩略图，且包围盒含分组标题条', () => {
    const j1 = journey({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001', title: '画布证据任务', x: 200, y: 100, eventTitles: ['执行并生成证据'] })
    const result = selectThumbnailItems([], undefined, { journeys: [j1] })!
    expect(result.items).toHaveLength(1)
    expect(result.items[0].kind).toBe('journey')
    expect(result.items[0].title).toBe('画布证据任务')
    expect(result.items[0].eventTitles).toEqual(['执行并生成证据'])
    expect(result.total).toBe(1)
    expect(result.bounds.minX).toBe(200 - JOURNEY_GROUP_INSET.x - 6)
    expect(result.bounds.minY).toBe(100 - JOURNEY_GROUP_INSET.y - 6)
  })

  it('Journey 与记录卡混合时分组优先入选，total 统计全部内容', () => {
    const nodes = Array.from({ length: 10 }, (_, i) =>
      node({ id: `n${i}`, recordCarrier: 'text', positionX: i * 40, positionY: 0, createdAt: 1_000 + i })
    )
    const j1 = journey({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002', title: '证据分组', x: 600, y: 300 })
    const result = selectThumbnailItems(nodes, 8, { journeys: [j1] })!
    expect(result.items.some((item) => item.kind === 'journey')).toBe(true)
    expect(result.items).toHaveLength(8)
    expect(result.total).toBe(11)
  })

  it('记录卡保留真实标题与 https 远程封面（无本地预览时不再只剩空图标）', () => {
    const nodes = [
      node({
        id: 'cover-1',
        recordCarrier: 'link',
        recordTitle: '澎湃｜大模型行业三类玩家定型',
        recordThumbnailURL: 'https://img.example/og.png'
      }),
      node({
        id: 'youtube-1',
        recordCarrier: 'video',
        recordTitle: '演示视频',
        recordProvider: 'youtube',
        recordPlatformContentID: 'xIGCEKtobd4'
      })
    ]
    const items = selectThumbnailItems(nodes)!.items
    const link = items.find((item) => item.id === 'cover-1')!
    const video = items.find((item) => item.id === 'youtube-1')!
    expect(link.title).toBe('澎湃｜大模型行业三类玩家定型')
    expect(link.coverURL).toBe('https://img.example/og.png')
    expect(video.title).toBe('演示视频')
    expect(video.coverURL).toBe('https://i.ytimg.com/vi/xIGCEKtobd4/hqdefault.jpg')
  })

  it('便签与纯笔迹画布不返回空封面', () => {
    const note: CanvasNote = {
      id: '33333333-3333-4333-8333-000000000001',
      canvasID: '00000000-0000-4000-8000-000000000000',
      title: '灵感便签',
      body: '正文',
      color: '#f6f2df',
      positionX: 120,
      positionY: 80,
      width: 180,
      height: 140,
      createdAt: 1_000,
      updatedAt: 1_000
    }
    const withNote = selectThumbnailItems([], undefined, { notes: [note] })!
    expect(withNote.items[0].kind).toBe('note')
    expect(withNote.items[0].title).toBe('灵感便签')

    const stroke = {
      id: '44444444-4444-4444-8444-000000000001',
      canvasID: '00000000-0000-4000-8000-000000000000',
      toolType: 'pen',
      points: [10, 20, 80, 120],
      color: '#30372f',
      width: 2,
      opacity: 1,
      zIndex: 0,
      createdAt: 1_000,
      updatedAt: 1_000
    } as CanvasStroke
    const pureStroke = selectThumbnailItems([], undefined, { strokes: [stroke] })!
    expect(pureStroke.items).toHaveLength(0)
    expect(pureStroke.strokes).toEqual([stroke])
    expect(pureStroke.bounds.width).toBe(70)
    expect(pureStroke.bounds.height).toBe(100)
  })
})
