import { describe, expect, it } from 'vitest'
import {
  canvasPlaybackSource,
  resolveCanvasPlayback,
  type CanvasPlaybackInput,
  type CanvasPlaybackPlan
} from '../../src/shared/canvas-playback'

/**
 * Canvas 播放源解析（P0）：Records 与 Canvas 共用的唯一判定。
 *
 * 每条用例都在验证同一条安全边界：**播放地址只由通过平台格式校验的内容 ID
 * 拼出**，原始 URL 只用来识别 ID、不进 iframe。
 */

const EMBED_ORIGIN = 'http://127.0.0.1:33445'

const base: CanvasPlaybackInput = {
  carrier: 'link',
  mediaPath: null,
  provider: 'youtube',
  platformContentId: null,
  urlString: ''
}

function input(overrides: Partial<CanvasPlaybackInput>): CanvasPlaybackInput {
  return { ...base, ...overrides }
}

describe('resolveCanvasPlayback', () => {
  it('合法 YouTube ID：记录字段优先，经 EmbedHost 构造包装页地址', () => {
    const plan = resolveCanvasPlayback(input({ platformContentId: 'dQw4w9WgXcQ' }))
    expect(plan).toMatchObject({
      kind: 'embed',
      provider: 'youtube',
      contentId: 'dQw4w9WgXcQ',
      contentIdSource: 'record'
    })
    const source = canvasPlaybackSource(plan, EMBED_ORIGIN)
    expect(source).toEqual({
      src: `${EMBED_ORIGIN}/youtube/dQw4w9WgXcQ`,
      viaEmbedHost: true
    })
  })

  it('缺少 platformContentID 时按合法 URL 兜底识别（watch / youtu.be / shorts）', () => {
    const urls = [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s',
      'https://youtu.be/dQw4w9WgXcQ',
      'https://www.youtube.com/shorts/dQw4w9WgXcQ'
    ]
    for (const urlString of urls) {
      const plan = resolveCanvasPlayback(input({ platformContentId: null, urlString }))
      expect(plan, urlString).toMatchObject({
        kind: 'embed',
        contentId: 'dQw4w9WgXcQ',
        contentIdSource: 'url'
      })
    }
  })

  it('不合法 YouTube ID 不产生播放地址（记录与 URL 都不合格 → none）', () => {
    const cases = [
      { platformContentId: 'short', urlString: '' },
      { platformContentId: 'this-is-not-a-video-id', urlString: '' },
      // 地址本身合法但路径里没有视频 ID
      { platformContentId: null, urlString: 'https://www.youtube.com/watch?v=nope' },
      // 非 YouTube 域名不能当 YouTube 播放源
      { platformContentId: null, urlString: 'https://example.com/watch?v=dQw4w9WgXcQ' }
    ]
    for (const overrides of cases) {
      const plan = resolveCanvasPlayback(input(overrides))
      expect(plan, JSON.stringify(overrides)).toMatchObject({ kind: 'none' })
      expect(canvasPlaybackSource(plan, EMBED_ORIGIN)).toBeNull()
    }
  })

  it('记录 ID 非法但 URL 合法：用 URL 兜底（早期同步记录）', () => {
    const plan = resolveCanvasPlayback(
      input({ platformContentId: 'bad', urlString: 'https://youtu.be/dQw4w9WgXcQ' })
    )
    expect(plan).toMatchObject({ kind: 'embed', contentId: 'dQw4w9WgXcQ', contentIdSource: 'url' })
  })

  it('合法 B 站 BV 号：官方播放器地址（不经过 EmbedHost）', () => {
    const plan = resolveCanvasPlayback(
      input({ provider: 'bilibili', platformContentId: 'BV1xx411c7mD' })
    )
    expect(plan).toMatchObject({ kind: 'embed', provider: 'bilibili', contentIdSource: 'record' })
    expect(canvasPlaybackSource(plan, EMBED_ORIGIN)).toEqual({
      src: 'https://player.bilibili.com/player.html?bvid=BV1xx411c7mD&page=1&high_quality=1&danmaku=0',
      viaEmbedHost: false
    })
  })

  it('B 站 av 号与非法 B 站 ID', () => {
    const av = resolveCanvasPlayback(input({ provider: 'bilibili', platformContentId: 'av170001' }))
    expect(canvasPlaybackSource(av, null)?.src).toContain('aid=170001')

    const bad = resolveCanvasPlayback(input({ provider: 'bilibili', platformContentId: 'not-an-id' }))
    expect(bad.kind).toBe('none')
  })

  it('非视频平台不产生播放地址，但保留原始来源入口', () => {
    for (const provider of ['github', 'x', 'generic']) {
      const plan = resolveCanvasPlayback(
        input({ provider, urlString: 'https://example.com/article' })
      )
      expect(plan, provider).toEqual({
        kind: 'none',
        provider,
        openURL: 'https://example.com/article'
      })
    }
  })

  it('image / text 载体即使带视频链接也不播（封面不是视频）', () => {
    for (const carrier of ['image', 'text']) {
      const plan = resolveCanvasPlayback(
        input({ carrier, platformContentId: 'dQw4w9WgXcQ' })
      )
      expect(plan, carrier).toMatchObject({ kind: 'none' })
    }
  })

  it('本地视频优先于远程 Embed', () => {
    const plan = resolveCanvasPlayback(
      input({ carrier: 'video', mediaPath: 'media/clip.mp4', platformContentId: 'dQw4w9WgXcQ' })
    )
    expect(plan).toEqual({ kind: 'local', mediaPath: 'media/clip.mp4' })
    expect(canvasPlaybackSource(plan, EMBED_ORIGIN)).toBeNull()
  })

  it('本地视频加载失败：skipLocal 回退到合法远程 Embed', () => {
    const plan = resolveCanvasPlayback(
      input({ carrier: 'video', mediaPath: 'media/broken.mp4', platformContentId: 'dQw4w9WgXcQ' }),
      { skipLocal: true }
    )
    expect(plan).toMatchObject({ kind: 'embed', contentId: 'dQw4w9WgXcQ' })

    // 没有远程后备时回退后仍是 none（显示错误 + 打开来源，而不是黑框）
    const noFallback = resolveCanvasPlayback(
      input({ carrier: 'video', mediaPath: 'media/broken.mp4', urlString: 'https://example.com/v' }),
      { skipLocal: true }
    )
    expect(noFallback).toEqual({
      kind: 'none',
      provider: 'youtube',
      openURL: 'https://example.com/v'
    })
  })

  it('EmbedHost 不可用：回退官方直链且如实标记 viaEmbedHost=false', () => {
    const plan = resolveCanvasPlayback(input({ platformContentId: 'dQw4w9WgXcQ' }))
    expect(canvasPlaybackSource(plan, null)).toEqual({
      src: 'https://www.youtube.com/embed/dQw4w9WgXcQ?rel=0&playsinline=1',
      viaEmbedHost: false
    })
    // 空串 / 纯空白同样视为不可用
    expect(canvasPlaybackSource(plan, '   ')).toMatchObject({ viaEmbedHost: false })
  })

  it('EmbedHost origin 带尾斜杠不会拼出双斜杠', () => {
    const plan = resolveCanvasPlayback(input({ platformContentId: 'dQw4w9WgXcQ' }))
    expect(canvasPlaybackSource(plan, 'http://127.0.0.1:9/')?.src).toBe(
      'http://127.0.0.1:9/youtube/dQw4w9WgXcQ'
    )
  })

  it('本地 / none 计划永不产生 iframe 地址', () => {
    const plans: CanvasPlaybackPlan[] = [
      { kind: 'local', mediaPath: 'media/a.mp4' },
      { kind: 'none', provider: 'github', openURL: null }
    ]
    for (const plan of plans) {
      expect(canvasPlaybackSource(plan, EMBED_ORIGIN)).toBeNull()
    }
  })
})
