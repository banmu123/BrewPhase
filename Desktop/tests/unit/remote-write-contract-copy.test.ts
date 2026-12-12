import { describe, expect, it } from 'vitest'
import { settings as zh } from '../../src/renderer/src/i18n/messages/zh-CN/settings'
import { settings as en } from '../../src/renderer/src/i18n/messages/en-US/settings'

/**
 * P2-B2B-5.5A：撤销语义文案的**契约测试**。
 *
 * 这组断言不测组件渲染，测的是「文案不能倒退」——5.4 已实测：Cloud 进入
 * DISABLED 之后，Desktop 仍可能完成一个此前通过授权检查的 COMMIT。
 * 任何把 DISABLED 说成「已完全停止 / 此后绝不写入」的文案都是错的事实陈述。
 *
 * 权威定义见 `Desktop/docs/REMOTE_MCP_WRITE_REVOCATION_CONTRACT.md`。
 */
describe('远程写入四态文案（契约一致性）', () => {
  /** 中英各一组禁止表述。命中任意一条即失败，并打印命中的词。 */
  const forbiddenZh = ['完全停止', '立即撤销', '即时撤销', '绝不写入', '全部结束', '精确一次']
  const forbiddenEn = [
    'fully stopped',
    'all writes stopped',
    'no further commits',
    'instant revocation',
    'immediate revocation',
    'exactly-once',
    'exactly once',
    'all outstanding transactions completed'
  ]

  const controlCopy = (copy: typeof zh.remote): string =>
    [
      copy.controlEnabled,
      copy.controlDraining,
      copy.controlDrainingNote,
      copy.controlDisabled,
      copy.controlDisabledNote,
      copy.controlUnknown
    ].join('\n')

  it('中文四态不含任何禁止表述', () => {
    const text = controlCopy(zh.remote)
    for (const word of forbiddenZh) {
      expect(text, `禁用词命中：${word}`).not.toContain(word)
    }
  })

  it('英文四态不含任何禁止表述', () => {
    const text = controlCopy(en.remote)
    for (const word of forbiddenEn) {
      expect(text.toLowerCase(), `forbidden phrase: ${word}`).not.toContain(word)
    }
  })

  it('DRAINING 说明「已取得授权的操作仍可能完成」', () => {
    expect(zh.remote.controlDraining).toContain('仍可能完成')
    expect(zh.remote.controlDraining).toContain('停止')
    expect(en.remote.controlDraining.toLowerCase()).toContain('may still complete')
  })

  it('DISABLED 主文案只说「停止签发新授权」，不说写入已停止', () => {
    expect(zh.remote.controlDisabled).toBe('已停止签发新的写入授权。')
    expect(en.remote.controlDisabled.toLowerCase()).toContain('new write authorizations')
    // 主文案本身不能出现「写入」被停止的表述
    expect(zh.remote.controlDisabled).not.toContain('远程写入已')
  })

  it('DISABLED 必须附带「旧事务仍可能提交」的说明', () => {
    expect(zh.remote.controlDisabledNote).toContain('仍可能在设备恢复后完成提交')
    expect(en.remote.controlDisabledNote.toLowerCase()).toContain('may still commit')
    expect(en.remote.controlDisabledNote.toLowerCase()).toContain('lease window')
  })

  it('DRAINING 必须提示离线和进程暂停会延迟确认', () => {
    expect(zh.remote.controlDrainingNote).toContain('离线')
    expect(zh.remote.controlDrainingNote).toContain('暂停')
    expect(en.remote.controlDrainingNote.toLowerCase()).toContain('offline')
  })

  it('UNKNOWN 明确「不代表已关闭」', () => {
    expect(zh.remote.controlUnknown).toContain('不代表远程写入已关闭')
    expect(en.remote.controlUnknown.toLowerCase()).toContain('does not mean')
  })

  it('确认弹窗覆盖契约要求的六条限制', () => {
    const pointsZh = [
      zh.remote.contractPoint1,
      zh.remote.contractPoint2,
      zh.remote.contractPoint3,
      zh.remote.contractPoint4,
      zh.remote.contractPoint5,
      zh.remote.contractPoint6
    ].join('\n')
    // 1 Lease / 2 只阻新租约 / 3 进程暂停 / 4 DISABLED 后仍可能提交 /
    // 5 不提供绝对保证 / 6 超时先查状态
    expect(pointsZh).toContain('租约')
    expect(pointsZh).toContain('新的')
    expect(pointsZh).toContain('暂停')
    expect(pointsZh).toContain('DISABLED')
    expect(pointsZh).toContain('绝对')
    expect(pointsZh).toContain('get_write_status')

    const pointsEn = [
      en.remote.contractPoint1,
      en.remote.contractPoint2,
      en.remote.contractPoint3,
      en.remote.contractPoint4,
      en.remote.contractPoint5,
      en.remote.contractPoint6
    ].join('\n')
    expect(pointsEn.toLowerCase()).toContain('lease')
    expect(pointsEn).toContain('DISABLED')
    expect(pointsEn).toContain('get_write_status')
  })

  it('确认必须由用户主动勾选（存在独立勾选项与确认按钮）', () => {
    expect(zh.remote.contractCheckbox.length).toBeGreaterThan(0)
    expect(zh.remote.contractAccept.length).toBeGreaterThan(0)
    expect(en.remote.contractCheckbox.toLowerCase()).toContain('read')
    expect(en.remote.contractAccept.toLowerCase()).toContain('accept')
  })
})
