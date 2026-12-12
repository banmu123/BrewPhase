import { describe, expect, it } from 'vitest'
/**
 * 真实 MCP Result 包装函数（生产代码，非 mock）：
 * cloud/src/mcp-http/handler.ts 的工具回调就是通过 okResult/errorResult
 * 把 res.data / res.error 转成 MCP content + structuredContent。
 */
import { errorResult, okResult } from '../../../cloud/src/mcp-http/result'
import { failureClassFor } from '../../src/main/application/remote-write/remote-write-service'
import type { RemoteWriteRefusalCode } from '../../src/shared/contracts/remote-write'

/** 模拟一次 JSON-RPC 结果序列化（SDK 最终对 result 做 JSON.stringify）。 */
function serialized(result: unknown): string {
  return JSON.stringify(result)
}

describe('MCP Result 序列化边界（P2-B2B-2.1）', () => {
  it('pending proposal：okResult 双通道，status/pending 与 executed:false 可见', () => {
    const data = {
      status: 'pending_approval',
      proposal_id: 'op-1',
      tool: 'create_record',
      expires_at: new Date('2026-12-10T08:00:00.000Z').toISOString(),
      executed: false,
      next_action: 'confirm_in_desktop',
      deduped: false
    }
    const result = okResult(data)
    expect(result.structuredContent).toEqual(data)
    expect((result as Record<string, unknown>).isError).toBeUndefined()
    const text = serialized(result)
    expect(text).toContain('"status":"pending_approval"')
    expect(text).toContain('"executed":false')
    expect(text).toContain('structuredContent')
  })

  it('真正参数错误：errorResult 走 isError:true，code=INVALID_ARGUMENTS', () => {
    const result = errorResult({
      code: 'INVALID_ARGUMENTS',
      message: 'carrier: invalid_enum_value',
      retryable: false
    })
    expect(result.isError).toBe(true)
    const text = serialized(result)
    expect(text).toContain('INVALID_ARGUMENTS')
    expect(text).not.toContain('outcome_unknown')
    expect((result as { structuredContent?: unknown }).structuredContent).toBeUndefined()
  })

  it('outcome_unknown：okResult 状态语义可见 may_have_committed / retryable:false，不含 executed:false', () => {
    const data = {
      status: 'outcome_unknown',
      proposal_id: 'op-old',
      tool: 'create_record',
      may_have_committed: true,
      retryable: false,
      next_action: 'verify_business_state',
      message: 'the business state may have been committed — verify it before any retry'
    }
    const result = okResult(data)
    expect((result as Record<string, unknown>).isError).toBeUndefined()
    expect(result.structuredContent).toEqual(data)
    const text = serialized(result)
    expect(text).toContain('"status":"outcome_unknown"')
    expect(text).toContain('"may_have_committed":true')
    expect(text).toContain('"retryable":false')
    expect(text).toContain('"next_action":"verify_business_state"')
    // 关键回归：绝不能出现误导性的「未执行」或「参数错误」语义。
    expect(text).not.toContain('"executed":false')
    expect(text).not.toContain('INVALID_ARGUMENTS')
  })

  it('failed 且确定未提交：状态语义保留 error_code / failure_class', () => {
    const data = {
      status: 'failed',
      proposal_id: 'op-f',
      tool: 'update_record',
      finished_at: 1_700_000_000_000,
      error_code: 'STALE_RECORD',
      failure_class: failureClassFor('STALE_RECORD')
    }
    const result = okResult(data)
    expect(result.structuredContent).toMatchObject({
      error_code: 'STALE_RECORD',
      failure_class: 'validation_failed'
    })
    expect(serialized(result)).not.toContain('may_have_committed')
  })

  it('重复查询状态（已 succeeded）：replayed 语义不变，不触发新执行', () => {
    const data = {
      status: 'succeeded',
      proposal_id: 'op-s',
      tool: 'create_tag',
      entity_type: 'tag',
      entity_id: 'tag-1',
      finished_at: 1_700_000_000_000,
      replayable: true
    }
    const result = okResult(data)
    expect(serialized(result)).toContain('"replayable":true')
    expect((result as Record<string, unknown>).isError).toBeUndefined()
  })

  it('13 个错误码的 failureClassFor 全量矩阵：未知码保守为 outcome_unknown', () => {
    const matrix: Array<[RemoteWriteRefusalCode, string]> = [
      ['VALIDATION_ERROR', 'validation_failed'],
      ['STALE_RECORD', 'validation_failed'],
      ['MISSING_REFERENCE', 'validation_failed'],
      ['GRANT_REVOKED', 'rejected_before_execution'],
      ['NOT_FOUND', 'rejected_before_execution'],
      ['NOT_PENDING', 'rejected_before_execution'],
      ['EXPIRED', 'rejected_before_execution'],
      ['REJECTED', 'rejected_before_execution'],
      ['PAYLOAD_UNAVAILABLE', 'rejected_before_execution'],
      ['ALREADY_EXECUTING', 'rejected_before_execution'],
      ['PROPOSAL_CONFLICT', 'rejected_before_execution'],
      ['EXECUTION_FAILED', 'execution_failed_no_commit'],
      ['OUTCOME_UNKNOWN', 'outcome_unknown']
    ]
    for (const [code, expected] of matrix) {
      expect(failureClassFor(code), code).toBe(expected)
    }
    // 未识别的新码（类型强转模拟未来新增）→ 保守，不能落入可重试类。
    expect(failureClassFor('FUTURE_CODE' as RemoteWriteRefusalCode)).toBe('outcome_unknown')
  })
})
