import { describe, expect, it } from 'vitest'
import { coffeeLogDraftSchema, coffeeLogSchema } from '../../src/shared/contracts/entities/coffee'
import { IPC, ipcRequestSchemas } from '../../src/shared/contracts/validation/ipc'

/**
 * CoffeeLog 的 IPC / 契约边界：通道必须登记 schema，名称 trim 后不能为空。
 */
describe('CoffeeLog IPC 契约', () => {
  const channels = [
    'coffeeLogsList',
    'coffeeLogCreate',
    'coffeeLogUpdate',
    'coffeeLogDelete'
  ] as const

  it('四个通道都在常量表里且带 coffee 命名空间', () => {
    for (const key of channels) {
      expect(IPC[key], `IPC.${key}`).toBeTruthy()
      expect((IPC[key] as string).startsWith('coffee:'), `${key} 不是 coffee 命名空间`).toBe(true)
    }
  })

  it('每个通道都有请求体 schema', () => {
    for (const key of channels) {
      const channel = IPC[key] as string
      expect((ipcRequestSchemas as Record<string, unknown>)[channel], `${channel} 缺 schema`).toBeDefined()
    }
  })
})

describe('CoffeeLog schema', () => {
  it('名称 trim 后为空时拒绝', () => {
    expect(() => coffeeLogDraftSchema.parse({ name: '   ' })).toThrow()
  })

  it('名称前后空白被 trim，其余字段可省略', () => {
    const parsed = coffeeLogDraftSchema.parse({ name: '  手冲  ' })
    expect(parsed.name).toBe('手冲')
    expect(parsed.drinkType).toBe('')
    expect(parsed.placeName).toBe('')
    expect(parsed.flavorNotes).toBe('')
    expect(parsed.notes).toBe('')
    expect(parsed.imagePath).toBeNull()
    expect(parsed.tastedAt).toBeUndefined()
  })

  it('未知饮品类型被拒绝', () => {
    expect(() => coffeeLogDraftSchema.parse({ name: '拿铁', drinkType: 'mocha' })).toThrow()
  })

  it('完整实体要求 id 与时间戳', () => {
    expect(() =>
      coffeeLogSchema.parse({
        id: 'not-a-uuid',
        name: '拿铁',
        tastedAt: Date.now(),
        createdAt: Date.now(),
        updatedAt: Date.now()
      })
    ).toThrow()
  })
})
