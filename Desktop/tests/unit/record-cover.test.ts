import { describe, expect, it } from 'vitest'
import { isSafeRemoteImage, recordCoverURL, type RecordCoverInput } from '../../src/shared/remote-image'

/**
 * 记录封面解析（Canvas 卡片与 Records 列表共用）：
 *
 * 安全边界与播放地址一致——远程图只接受 https，`data:` / `file:` /
 * `javascript:` 一律拒绝；YouTube 在没有封面字段时才用官方缩略图兜底，
 * ID 必须过 11 位校验（记录字段优先，缺失时用地址识别一次）。
 */

const base: RecordCoverInput = {
  thumbnailUrl: null,
  provider: 'generic',
  platformContentId: null,
  urlString: ''
}

function input(overrides: Partial<RecordCoverInput>): RecordCoverInput {
  return { ...base, ...overrides }
}

describe('isSafeRemoteImage', () => {
  it('https 原样放行，http 升级为 https', () => {
    expect(isSafeRemoteImage('https://img.example.com/a.jpg')).toBe('https://img.example.com/a.jpg')
    expect(isSafeRemoteImage('http://img.example.com/a.jpg')).toBe('https://img.example.com/a.jpg')
  })

  it('data: / file: / javascript: 与空值一律拒绝', () => {
    expect(isSafeRemoteImage('data:image/png;base64,AAAA')).toBeNull()
    expect(isSafeRemoteImage('file:///etc/passwd')).toBeNull()
    expect(isSafeRemoteImage('javascript:alert(1)')).toBeNull()
    expect(isSafeRemoteImage('')).toBeNull()
    expect(isSafeRemoteImage(null)).toBeNull()
  })
})

describe('recordCoverURL', () => {
  it('记录自带封面优先（含尾部查询串保持原样）', () => {
    expect(
      recordCoverURL(
        input({
          provider: 'youtube',
          platformContentId: 'dQw4w9WgXcQ',
          thumbnailUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg?sqp=abc'
        })
      )
    ).toBe('https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg?sqp=abc')
  })

  it('记录封面是 http 时升级为 https 再用', () => {
    expect(
      recordCoverURL(input({ thumbnailUrl: 'http://cdn.example.com/cover.png' }))
    ).toBe('https://cdn.example.com/cover.png')
  })

  it('YouTube 没有封面字段：用官方缩略图兜底', () => {
    expect(
      recordCoverURL(input({ provider: 'youtube', platformContentId: 'dQw4w9WgXcQ' }))
    ).toBe('https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg')
  })

  it('YouTube 缺 platformContentID：按合法 URL 识别后兜底', () => {
    for (const urlString of [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtu.be/dQw4w9WgXcQ'
    ]) {
      expect(recordCoverURL(input({ provider: 'youtube', urlString })), urlString).toBe(
        'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg'
      )
    }
  })

  it('YouTube ID 与 URL 都不合法：不伪造封面', () => {
    expect(
      recordCoverURL(
        input({ provider: 'youtube', platformContentId: 'short', urlString: 'https://example.com/x' })
      )
    ).toBeNull()
    expect(
      recordCoverURL(
        input({ provider: 'youtube', platformContentId: null, urlString: 'https://youtu.be/x' })
      )
    ).toBeNull()
  })

  it('非法记录封面 + 合法 YouTube ID：跳过非法值，仍用官方缩略图', () => {
    expect(
      recordCoverURL(
        input({
          provider: 'youtube',
          platformContentId: 'dQw4w9WgXcQ',
          thumbnailUrl: 'javascript:alert(1)'
        })
      )
    ).toBe('https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg')
  })

  it('B 站没有「由 ID 拼封面」的稳定规则：只用记录字段', () => {
    expect(
      recordCoverURL(input({ provider: 'bilibili', platformContentId: 'BV1xx411c7mD' }))
    ).toBeNull()
    expect(
      recordCoverURL(
        input({ provider: 'bilibili', thumbnailUrl: 'https://i0.hdslb.com/bfs/archive/a.jpg' })
      )
    ).toBe('https://i0.hdslb.com/bfs/archive/a.jpg')
  })

  it('其他平台 / 无封面：返回 null（卡片落平台占位）', () => {
    for (const provider of ['github', 'x', 'generic']) {
      expect(recordCoverURL(input({ provider })), provider).toBeNull()
    }
  })
})
