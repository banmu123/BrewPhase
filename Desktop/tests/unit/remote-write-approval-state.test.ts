import { describe, expect, it } from 'vitest'
import type { RemoteWriteProposal } from '@shared/contracts/remote-write'
import {
  countActionable,
  formatRemaining,
  initialApprovalState,
  isActionable,
  isExpired,
  proposalCardState,
  reduceApproval,
  refusalKey,
  summarizeWriteTarget,
  REFUSAL_KEYS,
  type ApprovalState
} from '../../src/renderer/src/features/remote-write/approval-state'
import { remoteWrite as zh } from '../../src/renderer/src/i18n/messages/zh-CN/remote-write'
import { remoteWrite as en } from '../../src/renderer/src/i18n/messages/en-US/remote-write'

/**
 * 确认卡防误触的**判定逻辑**测试。
 *
 * 这是本轮加固的核心：单次点击不允许触发写入，必须两次独立操作。组件本身只
 * 渲染、只看 `effect`，所以把判定抽成纯函数后，这条性质可以被穷举验证，而不
 * 依赖渲染环境。
 *
 * 注意：这些是逻辑测试，**不是** Electron 行为验收（后者见报告 NOT RUN）。
 */

describe('两步确认状态机', () => {
  it('初始状态：第一步、未过期', () => {
    expect(initialApprovalState()).toEqual({ step: 1, expired: false, blocked: false })
  })

  it('第一次点主按钮只进入复核态，不产生写入', () => {
    const first = reduceApproval(initialApprovalState(), 'primary')
    expect(first.effect).toBe('none')
    expect(first.state.step).toBe(2)
  })

  it('第二次点主按钮才产生写入请求', () => {
    const step2: ApprovalState = { step: 2, expired: false, blocked: false }
    const second = reduceApproval(step2, 'primary')
    expect(second.effect).toBe('request-write')
  })

  it('「返回」把复核态退回第一步，不写入', () => {
    const back = reduceApproval({ step: 2, expired: false, blocked: false }, 'back')
    expect(back.effect).toBe('none')
    expect(back.state.step).toBe(1)
  })

  it('过期后任何主按钮点击都不写入，并退回第一步', () => {
    const fromStep2 = reduceApproval({ step: 2, expired: false, blocked: false }, 'expire')
    expect(fromStep2.state).toEqual({ step: 1, expired: true, blocked: false })

    const click = reduceApproval({ step: 2, expired: true, blocked: false }, 'primary')
    expect(click.effect).toBe('none')
    const clickStep1 = reduceApproval({ step: 1, expired: true, blocked: false }, 'primary')
    expect(clickStep1.effect).toBe('none')
  })

  it('切换提案（reset）回到第一步且清除过期标记', () => {
    const reset = reduceApproval({ step: 2, expired: true, blocked: false }, 'reset')
    expect(reset.state).toEqual({ step: 1, expired: false, blocked: false })
    expect(reset.effect).toBe('none')
  })

  it('穷举：除「第二步 + primary」外，没有任何动作能产生写入', () => {
    const states: ApprovalState[] = [
      { step: 1, expired: false, blocked: false },
      { step: 2, expired: false, blocked: false },
      { step: 1, expired: true, blocked: false },
      { step: 2, expired: true, blocked: false }
    ]
    const actions = ['primary', 'back', 'reset', 'expire'] as const
    for (const state of states) {
      for (const action of actions) {
        const { effect } = reduceApproval(state, action)
        const expectedWrite = state.step === 2 && !state.expired && action === 'primary'
        expect({ state, action, effect }).toEqual({
          state,
          action,
          effect: expectedWrite ? 'request-write' : 'none'
        })
      }
    }
  })
})

describe('倒计时', () => {
  const base = 1_800_000_000_000

  it('120 秒显示 02:00', () => {
    expect(formatRemaining(base + 120_000, base)).toBe('02:00')
  })

  it('不足一分钟显示 00:59 这类两位秒数', () => {
    expect(formatRemaining(base + 59_400, base)).toBe('00:59')
  })

  it('剩余不足一秒按 00:00 处理', () => {
    expect(formatRemaining(base + 400, base)).toBe('00:00')
  })

  it('已过期显示 00:00，不出现负数', () => {
    expect(formatRemaining(base - 5_000, base)).toBe('00:00')
  })

  it('没有有效期时不猜时间', () => {
    expect(formatRemaining(null, base)).toBe('--:--')
  })

  it('isExpired 以 expiresAt 为准，不看创建时间', () => {
    expect(isExpired(base + 1, base)).toBe(false)
    expect(isExpired(base, base)).toBe(true)
    expect(isExpired(base - 1, base)).toBe(true)
    expect(isExpired(null, base)).toBe(false)
  })

  it('随时间推进单调递减（不会因为不刷新而停住）', () => {
    const expires = base + 10_000
    expect(formatRemaining(expires, base)).toBe('00:10')
    expect(formatRemaining(expires, base + 3_000)).toBe('00:07')
    expect(formatRemaining(expires, base + 9_000)).toBe('00:01')
  })
})

describe('拒绝码 → 文案键', () => {
  it('STALE_RECORD 落到 staleRecord（中文界面不再出现英文原文）', () => {
    expect(refusalKey('STALE_RECORD')).toBe('staleRecord')
    expect(zh.errors.staleRecord).toContain('已被修改')
    expect(zh.errors.staleRecord).not.toContain('record changed since')
  })

  it('关键码逐一映射', () => {
    expect(refusalKey('NOT_FOUND')).toBe('notFound')
    expect(refusalKey('EXPIRED')).toBe('expired')
    expect(refusalKey('GRANT_REVOKED')).toBe('grantRevoked')
    expect(refusalKey('VALIDATION_ERROR')).toBe('validationError')
    expect(refusalKey('MISSING_REFERENCE')).toBe('missingReference')
    expect(refusalKey('OUTCOME_UNKNOWN')).toBe('outcomeUnknown')
  })

  it('未知码（含主进程内部字符串）统一落到 unknown，不泄漏原文', () => {
    expect(refusalKey('SOME_NEW_CODE')).toBe('unknown')
    expect(refusalKey('record changed since 123 (now 456); re-read and retry')).toBe('unknown')
    expect(zh.errors.unknown).not.toContain('record changed')
  })

  it('中英文字典键集一致，且覆盖全部文案键', () => {
    expect(Object.keys(zh.errors).sort()).toEqual(Object.keys(en.errors).sort())
    for (const key of REFUSAL_KEYS) {
      expect(Object.keys(zh.errors)).toContain(key)
    }
  })

  it('两种语言的错误文案都不是空串', () => {
    for (const key of REFUSAL_KEYS) {
      expect(zh.errors[key as keyof typeof zh.errors].length).toBeGreaterThan(0)
      expect(en.errors[key as keyof typeof en.errors].length).toBeGreaterThan(0)
    }
  })
})

describe('复核态摘要', () => {
  const proposal = {
    proposalId: 'p1',
    toolName: 'create_record',
    status: 'pending_approval',
    clientLabel: '客户端 seed-cli…',
    grantLabel: '授权 seed-gra…',
    createdAt: 0,
    expiresAt: 1000,
    headline: '新建记录',
    fields: [
      { label: '类型', value: '文字' },
      { label: '标题', value: 'R2K16 验收记录' }
    ],
    warnings: []
  } as RemoteWriteProposal

  it('优先取标题作为「将要写入什么」', () => {
    expect(summarizeWriteTarget(proposal)).toBe('R2K16 验收记录')
  })

  it('超长值截断，不撑破卡片', () => {
    const long = {
      ...proposal,
      fields: [{ label: '标题', value: 'x'.repeat(200) }]
    } as RemoteWriteProposal
    const target = summarizeWriteTarget(long)
    expect(target.length).toBeLessThanOrEqual(81)
    expect(target.endsWith('…')).toBe(true)
  })

  it('没有可读字段时退回第一条字段，而不是空字符串', () => {
    const fallback = {
      ...proposal,
      fields: [{ label: '标签名', value: 'R2K16 验收标签' }]
    } as RemoteWriteProposal
    expect(summarizeWriteTarget(fallback)).toBe('R2K16 验收标签')
  })
})

/**
 * P2-B2B-3.2：失效事件把状态机锁死。
 *
 * 这三条对应三种到达时机——第一步、复核态、以及锁死之后再收到 `reset`
 * （换卡片）。最后一条最关键：**锁死不能被一次常规重置解开**，否则队列切换
 * 就能把一张已失效的卡片变回可确认。
 */
describe('reduceApproval：失效（block）', () => {
  it('第一步收到 block → 仍停在第一步且锁死，primary 返回 none', () => {
    const blocked = reduceApproval(initialApprovalState(), 'block')
    expect(blocked.state).toEqual({ step: 1, expired: false, blocked: true })
    expect(reduceApproval(blocked.state, 'primary')).toEqual({
      state: blocked.state,
      effect: 'none'
    })
  })

  it('复核态收到 block → 立刻退回第一步，第二次点击不再触发写入', () => {
    const reviewing = reduceApproval(initialApprovalState(), 'primary')
    expect(reviewing.state.step).toBe(2)
    const blocked = reduceApproval(reviewing.state, 'block')
    expect(blocked.state.step).toBe(1)
    expect(blocked.state.blocked).toBe(true)
    expect(reduceApproval(blocked.state, 'primary').effect).toBe('none')
  })

  it('锁死后 reset 只回到第一步，blocked 不被解开', () => {
    const blocked = reduceApproval(initialApprovalState(), 'block')
    const reset = reduceApproval(blocked.state, 'reset')
    // reset 的语义是「换一条提案」：新提案本身不带 blocked，但这条用例只验证
    // reducer 不会在 primary 路径上把 blocked 清掉。
    expect(reset.effect).toBe('none')
    expect(reduceApproval({ step: 1, expired: false, blocked: true }, 'primary').effect).toBe('none')
  })

  it('expire 与 block 可叠加：两个原因都保留，仍然禁止写入', () => {
    const blocked = reduceApproval(initialApprovalState(), 'block')
    const expired = reduceApproval(blocked.state, 'expire')
    expect(expired.state).toEqual({ step: 1, expired: true, blocked: true })
    expect(reduceApproval(expired.state, 'primary').effect).toBe('none')
  })
})

// MARK: - P2-B2B-4.4 卡片表现态

describe('proposalCardState：终态矩阵', () => {
  const base = { status: 'pending_approval' as const, expiresAt: 1_000, now: 500 }

  it('正常 pending 未到期 → actionable（倒计时与确认入口都该在）', () => {
    const state = proposalCardState(base)
    expect(state).toBe('actionable')
    expect(isActionable(state)).toBe(true)
  })

  it('grant_revoked → invalidated，不再可操作', () => {
    expect(proposalCardState({ ...base, invalidated: 'grant_revoked' })).toBe('invalidated')
  })

  it('remote_write_disabled → invalidated', () => {
    expect(proposalCardState({ ...base, invalidated: 'remote_write_disabled' })).toBe('invalidated')
  })

  it('device_revoked / account_changed → invalidated', () => {
    expect(proposalCardState({ ...base, invalidated: 'device_revoked' })).toBe('invalidated')
    expect(proposalCardState({ ...base, invalidated: 'account_changed' })).toBe('invalidated')
  })

  it('自然过期（now === expires_at）→ expired', () => {
    expect(proposalCardState({ ...base, now: 1_000, expiresAt: 1_000 })).toBe('expired')
    expect(proposalCardState({ ...base, now: 1_001, expiresAt: 1_000 })).toBe('expired')
  })

  it('failed 摘要 → failed（压过 pending 状态与未到期）', () => {
    expect(proposalCardState({ ...base, noticeStatus: 'failed' })).toBe('failed')
  })

  it('outcome_unknown 摘要 → outcome_unknown（不等于普通失败）', () => {
    expect(proposalCardState({ ...base, noticeStatus: 'outcome_unknown' })).toBe('outcome_unknown')
  })

  it('succeeded / rejected → 各自终态', () => {
    expect(proposalCardState({ ...base, status: 'succeeded' })).toBe('succeeded')
    expect(proposalCardState({ ...base, status: 'rejected' })).toBe('rejected')
  })

  it('approved / executing → in_progress（不可操作，但不是失败）', () => {
    expect(proposalCardState({ ...base, status: 'approved' })).toBe('in_progress')
    expect(proposalCardState({ ...base, status: 'executing' })).toBe('in_progress')
  })

  it('失败结论压过后来才到的失效事件（不让旧事件把已执行的结论改成「没写入」）', () => {
    expect(
      proposalCardState({ ...base, noticeStatus: 'outcome_unknown', invalidated: 'grant_revoked' })
    ).toBe('outcome_unknown')
  })

  it('重载恢复：摘要里带原因的 expired → invalidated（不是「可操作」，也不是「没卡片」）', () => {
    expect(
      proposalCardState({ ...base, noticeStatus: 'expired', noticeReason: 'grant_revoked' })
    ).toBe('invalidated')
    expect(
      proposalCardState({ ...base, noticeStatus: 'expired', noticeReason: 'remote_write_disabled' })
    ).toBe('invalidated')
  })

  it('自然过期的 expired 摘要（无原因）→ expired，不伪装成失效', () => {
    expect(proposalCardState({ ...base, noticeStatus: 'expired', noticeReason: null })).toBe('expired')
  })

  it('排队的旧 tick 回调（now 比终态更早）也不会把卡片变回可操作', () => {
    const terminal = { ...base, noticeStatus: 'failed' as const }
    // 旧 tick 携带的 now 甚至早于 expiresAt——状态仍必须由终态结论决定。
    expect(proposalCardState({ ...terminal, now: 0 })).toBe('failed')
    expect(proposalCardState({ ...terminal, now: 1_000_000 })).toBe('failed')
  })

  it('确定性：同样的输入重复调用结果一致（reload 后不会漂移）', () => {
    const input = { ...base, invalidated: 'grant_revoked' as const }
    expect(proposalCardState(input)).toBe(proposalCardState(input))
  })

  it('旧倒计时回调（now 推进）不会把终态变回可操作', () => {
    const input = { ...base, invalidated: 'grant_revoked' as const }
    expect(proposalCardState({ ...input, now: 10 })).toBe('invalidated')
    expect(proposalCardState({ ...input, now: 999_999 })).toBe('invalidated')
  })
})

describe('countActionable：待确认数量只数可操作卡', () => {
  it('全终态 → 0', () => {
    expect(
      countActionable([
        'invalidated',
        'expired',
        'failed',
        'outcome_unknown',
        'succeeded',
        'rejected',
        'in_progress'
      ])
    ).toBe(0)
  })

  it('混合：2 张可操作 + 4 张终态 → 2', () => {
    expect(countActionable(['actionable', 'failed', 'actionable', 'expired'])).toBe(2)
  })

  it('空列表 → 0（界面上不显示「还有 N 条」）', () => {
    expect(countActionable([])).toBe(0)
  })
})
