import { describe, expect, it } from 'vitest'
import {
  REMOTE_WRITE_STRICT_INPUTS,
  TOOL_DEFINITIONS
} from '../../src/shared/mcp/tool-schemas'

const createParams = {
  carrier: 'text' as const,
  title: '正常标题',
  note: '正文',
  idempotency_key: 'key-1'
}

describe('Remote Write Strict Schema（P2-B2B-2，契约冻结 §2.4）', () => {
  it('正常参数通过三个工具', () => {
    expect(REMOTE_WRITE_STRICT_INPUTS.create_record.safeParse(createParams).success).toBe(true)
    expect(
      REMOTE_WRITE_STRICT_INPUTS.update_record.safeParse({
        record_id: '11111111-1111-4111-8111-111111111111',
        expected_updated_at: 1,
        patch: { title: '新标题' }
      }).success
    ).toBe(true)
    expect(REMOTE_WRITE_STRICT_INPUTS.create_tag.safeParse({ name: '标签' }).success).toBe(true)
  })

  it('空 patch 仍被拒绝（refine 随 strict 派生保留）', () => {
    expect(
      REMOTE_WRITE_STRICT_INPUTS.update_record.safeParse({
        record_id: '11111111-1111-4111-8111-111111111111',
        expected_updated_at: 1,
        patch: {}
      }).success
    ).toBe(false)
  })

  const forbidden = [
    { approved: true },
    { confirm: true },
    { grant_id: 'forged-grant' },
    { user_id: 'forged-user' },
    { device_id: 'forged-device' },
    { auto_approve: true }
  ]

  for (const extra of forbidden) {
    it(`伪造字段 ${Object.keys(extra)[0]} 在 Remote 边界被拒绝`, () => {
      const result = REMOTE_WRITE_STRICT_INPUTS.create_record.safeParse({
        ...createParams,
        ...extra
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        // Zod 的 unrecognized_keys 把键名放在 issue.keys（path 为空）。
        expect(
          result.error.issues.some(
            (issue) =>
              issue.code === 'unrecognized_keys' &&
              'keys' in issue &&
              (issue.keys as string[]).includes(Object.keys(extra)[0])
          )
        ).toBe(true)
      }
    })
  }

  it('Local schema 仍是 strip 语义：未知键被剥离，不报错（原有兼容行为不变）', () => {
    const parsed = TOOL_DEFINITIONS.create_record.input.safeParse({
      ...createParams,
      approved: true
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect('approved' in parsed.data).toBe(false)
    }
  })

  it('Remote strict 与 Local 共用同一 shape：合法参数的解析结果逐字段一致', () => {
    const local = TOOL_DEFINITIONS.create_record.input.parse(createParams)
    const remote = REMOTE_WRITE_STRICT_INPUTS.create_record.parse(createParams)
    expect(remote).toEqual(local)
  })
})
