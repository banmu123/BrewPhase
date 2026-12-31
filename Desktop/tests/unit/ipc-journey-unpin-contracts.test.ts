import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { IPC, ipcRequestSchemas } from '../../src/shared/contracts/validation/ipc'

/**
 * Phase 3 Batch 6.2：Journey Manual Unpin 的 IPC 契约边界测试。
 *
 * 两个新通道（`canvas:journey:event:unpin` / `canvas:journey:unpin`）必须：
 * - 在 IPC 常量表与 `ipcRequestSchemas` 同时存在；
 * - 全部对象 `.strict()`：Renderer 不能注入 manual / isPositionManual 目标值、
 *   目标坐标（positionX/targetX/x ...）或任何多余字段；
 * - preload 逐条暴露、register.ts 走带可信发送者校验的 `handle` 助手注册、
 *   RendererApi 类型可调用。
 */

const SINGLE = IPC.canvasJourneyEventUnpin
const GROUP = IPC.canvasJourneyUnpin

function schemaFor(channel: string) {
  return (ipcRequestSchemas as Record<string, unknown>)[channel] as
    | { safeParse: (value: unknown) => { success: boolean; data?: unknown } }
    | undefined
}

function parse(channel: string, payload: unknown) {
  const schema = schemaFor(channel)
  if (!schema) throw new Error(`missing schema for ${channel}`)
  return schema.safeParse(payload)
}

function singleBase() {
  return {
    canvasId: crypto.randomUUID(),
    journeyId: crypto.randomUUID(),
    eventId: crypto.randomUUID()
  }
}

function expectedPlacement() {
  return { positionX: 120, positionY: 240, updatedAt: 1_900_000_000_000 }
}

function expectedGroup() {
  return {
    group: expectedPlacement(),
    events: [
      { eventId: crypto.randomUUID(), ...expectedPlacement() },
      { eventId: crypto.randomUUID(), ...expectedPlacement() }
    ]
  }
}

function groupBase() {
  return { canvasId: crypto.randomUUID(), journeyId: crypto.randomUUID() }
}

describe('Batch 6.2：Unpin 通道注册与命名空间', () => {
  it('两个通道使用约定命名并同时存在于 IPC 表与 schema 表', () => {
    expect(SINGLE).toBe('canvas:journey:event:unpin')
    expect(GROUP).toBe('canvas:journey:unpin')
    expect(schemaFor(SINGLE)).toBeDefined()
    expect(schemaFor(GROUP)).toBeDefined()
  })

  it('IPC 常量表与 ipcRequestSchemas 键仍然完全一致', () => {
    const ipcChannels = new Set(Object.values(IPC) as string[])
    const schemaChannels = new Set(Object.keys(ipcRequestSchemas))
    const missing = [...ipcChannels].filter((channel) => !schemaChannels.has(channel))
    const extra = [...schemaChannels].filter((channel) => !ipcChannels.has(channel))
    expect(missing, '有通道没 schema').toEqual([])
    expect(extra, '有 schema 没通道').toEqual([])
  })
})

describe('Batch 6.2：合法请求', () => {
  it('单 Event：最小请求（无 expected）与带 expected 均合法', () => {
    expect(parse(SINGLE, singleBase()).success).toBe(true)
    expect(parse(SINGLE, { ...singleBase(), expected: expectedPlacement() }).success).toBe(true)
  })

  it('整组：无 expected 与带完整 expected 均合法（events 可为空数组）', () => {
    expect(parse(GROUP, groupBase()).success).toBe(true)
    expect(parse(GROUP, { ...groupBase(), expected: expectedGroup() }).success).toBe(true)
    expect(
      parse(GROUP, {
        ...groupBase(),
        expected: { group: expectedPlacement(), events: [] }
      }).success
    ).toBe(true)
  })

  it('合法请求经过解析后不携带任何未声明字段', () => {
    const result = parse(SINGLE, { ...singleBase(), expected: expectedPlacement() })
    expect(result.success).toBe(true)
    expect(Object.keys(result.data as object).sort()).toEqual([
      'canvasId',
      'eventId',
      'expected',
      'journeyId'
    ])
    expect(Object.keys((result.data as { expected: object }).expected).sort()).toEqual([
      'positionX',
      'positionY',
      'updatedAt'
    ])
  })
})

describe('Batch 6.2：身份字段校验', () => {
  it('单 Event：缺少 canvasId 被拒', () => {
    const payload: Record<string, unknown> = { ...singleBase() }
    delete payload.canvasId
    expect(parse(SINGLE, payload).success).toBe(false)
  })

  it('单 Event：缺少 journeyId 被拒', () => {
    const payload: Record<string, unknown> = { ...singleBase() }
    delete payload.journeyId
    expect(parse(SINGLE, payload).success).toBe(false)
  })

  it('单 Event：缺少 eventId 被拒', () => {
    const payload: Record<string, unknown> = { ...singleBase() }
    delete payload.eventId
    expect(parse(SINGLE, payload).success).toBe(false)
  })

  it('整组：缺少 canvasId / journeyId 被拒', () => {
    expect(parse(GROUP, { journeyId: crypto.randomUUID() }).success).toBe(false)
    expect(parse(GROUP, { canvasId: crypto.randomUUID() }).success).toBe(false)
  })

  it('非 UUID 的 Canvas / Journey / Event ID 一律被拒', () => {
    const base = singleBase()
    expect(parse(SINGLE, { ...base, canvasId: 'bad' }).success).toBe(false)
    expect(parse(SINGLE, { ...base, journeyId: '' }).success).toBe(false)
    expect(parse(SINGLE, { ...base, eventId: 'not-uuid' }).success).toBe(false)
    expect(parse(GROUP, { canvasId: 'bad', journeyId: base.journeyId }).success).toBe(false)
    expect(parse(GROUP, { canvasId: base.canvasId, journeyId: 'bad' }).success).toBe(false)
  })
})

describe('Batch 6.2：expected 数值与时间戳校验', () => {
  it('单 Event：非有限坐标（NaN / Infinity / 字符串）被拒', () => {
    const base = singleBase()
    expect(parse(SINGLE, { ...base, expected: { ...expectedPlacement(), positionX: NaN } }).success).toBe(false)
    expect(
      parse(SINGLE, { ...base, expected: { ...expectedPlacement(), positionX: Infinity } }).success
    ).toBe(false)
    expect(
      parse(SINGLE, { ...base, expected: { ...expectedPlacement(), positionY: -Infinity } }).success
    ).toBe(false)
    expect(
      parse(SINGLE, { ...base, expected: { ...expectedPlacement(), positionY: '1' } }).success
    ).toBe(false)
  })

  it('整组：Group 与 Event 内非有限坐标被拒', () => {
    const base = groupBase()
    const expected = expectedGroup()
    expect(
      parse(GROUP, {
        ...base,
        expected: { ...expected, group: { ...expected.group, positionX: NaN } }
      }).success
    ).toBe(false)
    const events = [
      { ...expected.events[0], positionY: Infinity },
      expected.events[1]
    ]
    expect(parse(GROUP, { ...base, expected: { ...expected, events } }).success).toBe(false)
  })

  it('updatedAt 非法（小数 / 负数 / 字符串 / NaN / 缺失）被拒', () => {
    const base = singleBase()
    for (const updatedAt of [1.5, -1, '1900000000000', NaN, undefined]) {
      expect(
        parse(SINGLE, { ...base, expected: { ...expectedPlacement(), updatedAt } }).success,
        `updatedAt=${String(updatedAt)}`
      ).toBe(false)
    }
    const groupBaseValue = groupBase()
    const expected = expectedGroup()
    const badEvents = [{ ...expected.events[0], updatedAt: 1.2 }, expected.events[1]]
    expect(
      parse(GROUP, { ...groupBaseValue, expected: { ...expected, events: badEvents } }).success
    ).toBe(false)
  })

  it('单 Event：expected 缺少任一字段被拒', () => {
    const base = singleBase()
    expect(parse(SINGLE, { ...base, expected: { positionX: 1, positionY: 2 } }).success).toBe(false)
    expect(parse(SINGLE, { ...base, expected: { positionX: 1, updatedAt: 1000 } }).success).toBe(false)
  })
})

describe('Batch 6.2：expected 集合结构校验', () => {
  it('重复 expected Event ID 被拒', () => {
    const base = groupBase()
    const duplicate = { eventId: crypto.randomUUID(), ...expectedPlacement() }
    expect(
      parse(GROUP, {
        ...base,
        expected: { group: expectedPlacement(), events: [duplicate, { ...duplicate }] }
      }).success
    ).toBe(false)
  })

  it('非法 expected 集合（缺 group / 缺 events / events 非数组 / 事件缺字段 / 事件多余字段）被拒', () => {
    const base = groupBase()
    expect(parse(GROUP, { ...base, expected: { events: [] } }).success).toBe(false)
    expect(parse(GROUP, { ...base, expected: { group: expectedPlacement() } }).success).toBe(false)
    expect(
      parse(GROUP, { ...base, expected: { group: expectedPlacement(), events: 'none' } }).success
    ).toBe(false)
    expect(
      parse(GROUP, {
        ...base,
        expected: {
          group: expectedPlacement(),
          events: [{ positionX: 0, positionY: 0, updatedAt: 1000 }]
        }
      }).success
    ).toBe(false)
    expect(
      parse(GROUP, {
        ...base,
        expected: {
          group: expectedPlacement(),
          events: [{ eventId: crypto.randomUUID(), positionX: 0, positionY: 0 }]
        }
      }).success
    ).toBe(false)
    expect(
      parse(GROUP, {
        ...base,
        expected: {
          group: expectedPlacement(),
          events: [{ eventId: crypto.randomUUID(), ...expectedPlacement(), extra: 1 }]
        }
      }).success
    ).toBe(false)
  })

  it('expected 类型错误（数组 / null / 字符串）被拒', () => {
    expect(parse(SINGLE, { ...singleBase(), expected: [] }).success).toBe(false)
    expect(parse(SINGLE, { ...singleBase(), expected: null }).success).toBe(false)
    expect(parse(SINGLE, { ...singleBase(), expected: 'x' }).success).toBe(false)
    expect(parse(GROUP, { ...groupBase(), expected: [] }).success).toBe(false)
    expect(parse(GROUP, { ...groupBase(), expected: null }).success).toBe(false)
  })
})

describe('Batch 6.2：注入 manual / 目标坐标字段必须被拒', () => {
  it('单 Event：顶层注入 manual / isPositionManual 被拒', () => {
    const base = singleBase()
    expect(parse(SINGLE, { ...base, manual: true }).success).toBe(false)
    expect(parse(SINGLE, { ...base, isPositionManual: false }).success).toBe(false)
    expect(
      parse(SINGLE, { ...base, expected: expectedPlacement(), manual: false }).success
    ).toBe(false)
  })

  it('单 Event：expected 内注入 manual / isPositionManual 被拒', () => {
    const base = singleBase()
    expect(
      parse(SINGLE, { ...base, expected: { ...expectedPlacement(), manual: true } }).success
    ).toBe(false)
    expect(
      parse(SINGLE, { ...base, expected: { ...expectedPlacement(), isPositionManual: true } }).success
    ).toBe(false)
  })

  it('整组：顶层与 expected / 事件项内注入 manual 目标值均被拒', () => {
    const base = groupBase()
    const expected = expectedGroup()
    expect(parse(GROUP, { ...base, manual: true }).success).toBe(false)
    expect(
      parse(GROUP, { ...base, expected: { ...expected, manual: true } }).success
    ).toBe(false)
    expect(
      parse(GROUP, {
        ...base,
        expected: { ...expected, group: { ...expected.group, isPositionManual: false } }
      }).success
    ).toBe(false)
    const events = [{ ...expected.events[0], isPositionManual: true }, expected.events[1]]
    expect(parse(GROUP, { ...base, expected: { ...expected, events } }).success).toBe(false)
  })

  it('单 Event：顶层注入目标坐标 / 尺寸 / 自造快照字段被拒', () => {
    const base = singleBase()
    for (const injected of [
      { positionX: 10 },
      { positionY: 20 },
      { targetX: 10 },
      { targetY: 20 },
      { x: 10 },
      { y: 20 },
      { width: 240 },
      { height: 160 },
      { collapsed: true },
      { before: {} },
      { after: {} },
      { snapshot: {} }
    ]) {
      expect(parse(SINGLE, { ...base, ...injected }).success, JSON.stringify(injected)).toBe(false)
    }
  })

  it('单 Event：expected 内注入 group / events / targetX 等字段被拒（事件与整组基线不混用）', () => {
    const base = singleBase()
    for (const injected of [
      { targetX: 1 },
      { targetY: 1 },
      { width: 1 },
      { collapsed: true },
      { group: expectedPlacement() },
      { events: [] }
    ]) {
      expect(
        parse(SINGLE, { ...base, expected: { ...expectedPlacement(), ...injected } }).success,
        JSON.stringify(injected)
      ).toBe(false)
    }
  })

  it('整组：expected.group 与事件项注入目标坐标字段被拒', () => {
    const base = groupBase()
    const expected = expectedGroup()
    expect(
      parse(GROUP, {
        ...base,
        expected: { ...expected, group: { ...expected.group, targetX: 1 } }
      }).success
    ).toBe(false)
    const events = [{ ...expected.events[0], targetY: 1 }, expected.events[1]]
    expect(parse(GROUP, { ...base, expected: { ...expected, events } }).success).toBe(false)
    expect(parse(GROUP, { ...base, targetX: 1 }).success).toBe(false)
  })
})

describe('Batch 6.2：preload / register / RendererApi 接线', () => {
  const preload = readFileSync('src/preload/index.ts', 'utf8')
  const register = readFileSync('src/main/ipc/register.ts', 'utf8')
  const contracts = readFileSync('src/shared/contracts/index.ts', 'utf8')

  it('preload 逐条暴露两个通道', () => {
    expect(preload).toContain('IPC.canvasJourneyEventUnpin')
    expect(preload).toContain('IPC.canvasJourneyUnpin')
    expect(preload).toMatch(/unpinJourneyEvent:\s*\(input\)\s*=>\s*invoke\(IPC\.canvasJourneyEventUnpin, input\)/)
    expect(preload).toMatch(/unpinJourney:\s*\(input\)\s*=>\s*invoke\(IPC\.canvasJourneyUnpin, input\)/)
  })

  it('register 走带可信发送者校验的 handle 助手并调用同一个 CanvasService 实例', () => {
    expect(register).toMatch(/handle\(IPC\.canvasJourneyEventUnpin,\s*\(input\)\s*=>/)
    expect(register).toMatch(/handle\(IPC\.canvasJourneyUnpin,\s*\(input\)\s*=>/)
    expect(register).toContain('services.canvas.unpinJourneyEventOnCanvas(')
    expect(register).toContain('services.canvas.unpinJourneyOnCanvas(')
    expect(register).not.toMatch(/new\s+CanvasService\s*\(/)
    // 两个通道不绕过 handle 助手（否则会跳过 assertTrustedSender 与 schema.parse）
    expect(register).not.toMatch(/ipcMain\.handle\(\s*IPC\.canvasJourneyEventUnpin/)
    expect(register).not.toMatch(/ipcMain\.handle\(\s*IPC\.canvasJourneyUnpin\b/)
    expect(register).toContain('assertTrustedSender(event, devServerUrl)')
  })

  it('RendererApi 暴露可调用类型', () => {
    expect(contracts).toMatch(/unpinJourneyEvent:\s*\(input:\s*CanvasJourneyEventUnpinInput\)\s*=>\s*Promise<CanvasJourneyEventUnpinResult>/)
    expect(contracts).toMatch(/unpinJourney:\s*\(input:\s*CanvasJourneyUnpinInput\)\s*=>\s*Promise<CanvasJourneyGroupUnpinResult>/)
  })
})
