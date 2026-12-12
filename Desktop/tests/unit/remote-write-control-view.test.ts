import { describe, expect, it } from 'vitest'
import {
  EMPTY_CONTROL_VIEW,
  mergeControlView,
  viewFromResult,
  type ControlView
} from '../../src/renderer/src/features/settings/remote-write-control-view'

/**
 * P2-B2B-5.3C.1：UI 四态的纯函数判据。
 *
 * 这里刻意覆盖「不许把无法确认当成已关闭」的每一种来路：网络失败、401、
 * 字段缺失、未知状态值、旧代数响应。
 */

const snapshot = (over: Partial<{ state: ControlView['state']; generation: number; outstanding: number; syncedAtMs: number }> = {}) => ({
  ok: true as const,
  control: {
    state: over.state ?? ('enabled' as const),
    generation: over.generation ?? 3,
    outstanding: over.outstanding ?? 0,
    activatedAtMs: null,
    drainedAtMs: null,
    syncedAtMs: over.syncedAtMs ?? 1_000
  }
})

describe('控制面视图', () => {
  it('ENABLED 正常展示', () => {
    expect(viewFromResult(snapshot())).toMatchObject({ state: 'enabled', generation: 3, outstanding: 0 })
  })

  it('DRAINING 带 outstanding，且不等于 DISABLED', () => {
    const view = viewFromResult(snapshot({ state: 'draining', outstanding: 2 }))
    expect(view.state).toBe('draining')
    expect(view.outstanding).toBe(2)
    expect(view.state).not.toBe('disabled')
  })

  it('DISABLED 正常展示', () => {
    const view = viewFromResult(snapshot({ state: 'disabled', generation: 9 }))
    expect(view).toMatchObject({ state: 'disabled', generation: 9 })
  })

  it('网络失败 → unknown（绝不映射为 disabled）', () => {
    const view = viewFromResult({ ok: false, reason: 'unavailable' })
    expect(view.state).toBe('unknown')
    expect(view.reasonKey).toBe('unavailable')
  })

  it('401 / 超时 / 字段缺失 → unknown，并保留各自原因', () => {
    expect(viewFromResult({ ok: false, reason: 'unauthorized' }).state).toBe('unknown')
    expect(viewFromResult({ ok: false, reason: 'timeout' }).reasonKey).toBe('timeout')
    expect(viewFromResult(null).state).toBe('unknown')
    // 运行时字段缺失（类型说非空，网络不一定）
    const incomplete = { ok: true as const, control: { ...snapshot().control, generation: null } }
    expect(viewFromResult(incomplete as never)).toMatchObject({ state: 'unknown', reasonKey: 'malformed' })
  })

  it('未知状态值 → unknown', () => {
    const weird = { ok: true as const, control: { ...snapshot().control, state: 'paused' } }
    expect(viewFromResult(weird as never).state).toBe('unknown')
  })

  it('旧 generation 响应不会覆盖新状态', () => {
    const newer = viewFromResult(snapshot({ state: 'disabled', generation: 5 }))
    const stale = viewFromResult(snapshot({ state: 'enabled', generation: 4 }))
    expect(mergeControlView(newer, stale)).toBe(newer)
    const fresh = viewFromResult(snapshot({ state: 'draining', generation: 6, outstanding: 1 }))
    expect(mergeControlView(newer, fresh).state).toBe('draining')
  })

  it('断网后保留「最后成功同步时间」，但不保留旧状态', () => {
    const before: ControlView = { ...EMPTY_CONTROL_VIEW, state: 'disabled', generation: 7, syncedAtMs: 5_000 }
    const merged = mergeControlView(before, viewFromResult({ ok: false, reason: 'unavailable' }))
    expect(merged.state).toBe('unknown')
    expect(merged.syncedAtMs).toBe(5_000)
  })
})
